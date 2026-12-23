import type { Database } from "@cartbase/database";
import type {
  CartRow,
  OrderAddressRow,
  OrderItemRow,
  OrderRow,
  PaymentTransactionRow,
} from "@cartbase/database";
import { constantTimeEqual, hmacSha256Base64Url, utf8 } from "@cartbase/security";
import {
  HttpError,
  fromBase64Url,
  newId,
  newOrderNumber,
  nowIso,
  ORDER_STATUSES,
  toBase64Url,
  type OrderStatus,
} from "@cartbase/shared";
import { z } from "zod";
import { loadCart } from "./cart";
import { applyRefund } from "./refunds";
import { resolveShippingRate } from "./shipping";
import { orderTotalWithTax, resolveTaxRate, taxAmountCents, taxableBaseCents } from "./tax";

export const checkoutSchema = z.object({
  email: z.string().trim().email().max(254),
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().max(40).optional().default(""),
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional().default(""),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().max(120).optional().default(""),
  postalCode: z.string().trim().min(1).max(30),
  country: z.string().trim().length(2).transform((v) => v.toUpperCase()),
  shippingRateId: z.string().trim().max(120).optional().nullable(),
  paymentMethod: z.string().trim().max(60).default("manual"),
  couponCode: z.string().trim().max(60).optional().default(""),
  customerNote: z.string().trim().max(2000).optional().default(""),
});

export type CheckoutInput = z.infer<typeof checkoutSchema>;

export interface CreatedOrder {
  order: OrderRow;
  accessToken: string;
  redirectUrl: string;
}

// Order status tracks fulfilment. Refund state lives in payment_status and
// refunded_cents so a partially refunded order can still be shipped.
const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ["pending_payment", "awaiting_manual_payment", "cancelled"],
  pending_payment: ["paid", "awaiting_manual_payment", "cancelled"],
  awaiting_manual_payment: ["paid", "cancelled"],
  paid: ["processing", "shipped", "completed", "cancelled"],
  processing: ["shipped", "completed", "cancelled"],
  shipped: ["completed"],
  completed: [],
  cancelled: [],
  refunded: [],
  partially_refunded: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export const PAYMENT_WINDOW_MINUTES = 60;

/** Fixed at order creation. A checkout retry never extends the inventory hold. */
export function paymentDeadline(order: Pick<OrderRow, "created_at">): number {
  return Date.parse(order.created_at) + PAYMENT_WINDOW_MINUTES * 60_000;
}

/**
 * Orders that may still start or retry a payment. Closed, fulfilled and
 * already-paid orders must not create a new provider checkout.
 */
export function isOrderPayable(
  order: Pick<OrderRow, "status" | "payment_status" | "created_at">,
): boolean {
  return ["draft", "pending_payment"].includes(order.status) &&
    ["unpaid", "failed"].includes(order.payment_status) && Date.now() < paymentDeadline(order);
}

export async function createOrderAccessToken(masterKey: string, orderId: string): Promise<string> {
  const encoded = toBase64Url(utf8(orderId));
  // Legacy signature domain: changing it invalidates order links already sent
  // to customers by email.
  const signature = await hmacSha256Base64Url(masterKey, orderId, "cloudcart:order-access:v1");
  return `${encoded}.${signature}`;
}

export async function parseOrderAccessToken(masterKey: string, token: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  let orderId: string;
  try {
    orderId = new TextDecoder().decode(fromBase64Url(parts[0]!));
  } catch {
    return null;
  }
  const expected = await hmacSha256Base64Url(masterKey, orderId, "cloudcart:order-access:v1");
  return constantTimeEqual(expected, parts[1]!) ? orderId : null;
}

interface CheckoutContext {
  db: Database;
  cart: CartRow;
  input: CheckoutInput;
  masterKey: string;
  ip: string | null;
  userAgent: string | null;
}

interface StockUpdate {
  productId: string;
  variantId: string | null;
  quantity: number;
  name: string;
  statement: D1PreparedStatement;
}

export async function createOrderFromCart(ctx: CheckoutContext): Promise<CreatedOrder> {
  const { db, cart, input } = ctx;
  const view = await loadCart(db, cart, {
    country: input.country,
    region: input.state,
    shippingRateId: input.shippingRateId ?? cart.shipping_rate_id,
    includeShipping: true,
  });

  if (view.lines.length === 0) {
    throw new HttpError(400, "empty_cart", "Your cart is empty.");
  }
  const unavailable = view.lines.find((line) => !line.available);
  if (unavailable) {
    throw new HttpError(409, "line_unavailable", `${unavailable.name}: ${unavailable.error ?? "not available"}`);
  }
  if (view.couponError) {
    throw new HttpError(400, "invalid_coupon", view.couponError);
  }

  const shipping = await resolveShippingRate(
    db,
    input.shippingRateId ?? cart.shipping_rate_id,
    input.country,
    view.subtotalCents,
  );
  const taxRate = await resolveTaxRate(db, input.country, input.state);
  const taxCents = taxAmountCents(
    taxableBaseCents(view.subtotalCents, view.discountCents, shipping.priceCents),
    taxRate.rateBps,
    taxRate.included,
  );
  const totalCents = orderTotalWithTax(
    view.subtotalCents,
    view.discountCents,
    shipping.priceCents,
    taxCents,
    taxRate.included,
  );
  const metadataJson = JSON.stringify({
    tax: { name: taxRate.name, rateBps: taxRate.rateBps, included: taxRate.included },
  });

  const now = nowIso();
  const customerId = await upsertCustomer(db, input, now);
  const orderId = newId("ord");
  const orderNumber = newOrderNumber();
  const isManual = input.paymentMethod === "manual";
  const status: OrderStatus = isManual ? "awaiting_manual_payment" : "pending_payment";
  const paymentStatus = isManual ? "pending" : "unpaid";

  // Atomically claim the cart. Without this, two concurrent checkouts can
  // both read the same cart, reserve stock and create two orders.
  const staleClaimBefore = new Date(Date.now() - 5 * 60_000).toISOString();
  const claimed = await db.run(
    `UPDATE carts SET checkout_order_id = ?, checkout_started_at = ?, updated_at = ?
     WHERE id = ?
       AND (checkout_order_id IS NULL OR checkout_started_at IS NULL OR checkout_started_at < ?)`,
    [orderId, now, now, cart.id, staleClaimBefore],
  );
  if (!Number(claimed.meta.changes ?? 0)) {
    throw new HttpError(409, "checkout_in_progress", "This cart is already being checked out.");
  }
  const releaseCheckoutClaim = async (): Promise<void> => {
    await db.run(
      "UPDATE carts SET checkout_order_id = NULL, checkout_started_at = NULL, updated_at = ? WHERE id = ? AND checkout_order_id = ?",
      [nowIso(), cart.id, orderId],
    );
  };

  // Reserve the coupon first so a race cannot exceed max_uses. The reservation
  // is released if stock reservation or order persistence fails.
  let coupon: { id: string } | null = null;
  if (view.couponCode) {
    coupon = await db.first<{ id: string }>(
      "SELECT id FROM coupons WHERE code = ? COLLATE NOCASE",
      [view.couponCode],
    );
    if (!coupon) {
      await releaseCheckoutClaim();
      throw new HttpError(400, "invalid_coupon", "This coupon is no longer valid.");
    }
    const reserved = await db.run(
      `UPDATE coupons SET used_count = used_count + 1, updated_at = ?
       WHERE id = ? AND status = 'active' AND (max_uses IS NULL OR used_count < max_uses)`,
      [now, coupon.id],
    );
    if (!reserved.meta.changes) {
      await releaseCheckoutClaim();
      throw new HttpError(409, "coupon_exhausted", "This coupon has reached its usage limit.");
    }
  }

  const releaseCoupon = async (): Promise<void> => {
    if (!coupon) return;
    await db.run("UPDATE coupons SET used_count = MAX(0, used_count - 1), updated_at = ? WHERE id = ?", [nowIso(), coupon.id]);
  };

  // Phase 1: reserve stock. Only products with stock management enabled are
  // decremented; conditional updates prevent overselling across requests.
  const stockUpdates: StockUpdate[] = [];
  for (const line of view.lines) {
    if (!line.managedStock) continue;
    stockUpdates.push({
      statement: line.variantId
        ? db.prepare(
          "UPDATE product_variants SET stock = stock - ?, updated_at = ? WHERE id = ? AND product_id = ? AND active = 1 AND stock >= ?",
          [line.quantity, now, line.variantId, line.productId, line.quantity],
        )
        : db.prepare(
          "UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ? AND manage_stock = 1 AND stock >= ?",
          [line.quantity, now, line.productId, line.quantity],
        ),
      productId: line.productId,
      variantId: line.variantId,
      quantity: line.quantity,
      name: line.name,
    });
  }

  let stockResults: D1Result<unknown>[];
  try {
    stockResults = await db.batch(stockUpdates.map((update) => update.statement));
  } catch {
    await releaseCoupon();
    await releaseCheckoutClaim();
    throw new HttpError(500, "checkout_failed", "Stock could not be reserved. Please try again.");
  }
  const failedIndex = stockResults.findIndex((result) => Number(result.meta.changes ?? 0) < 1);
  if (failedIndex !== -1) {
    const succeeded = stockUpdates.filter((_, index) => Number(stockResults[index]?.meta.changes ?? 0) > 0);
    await compensateStock(db, succeeded, nowIso());
    await releaseCoupon();
    await releaseCheckoutClaim();
    throw new HttpError(
      409,
      "out_of_stock",
      `${stockUpdates[failedIndex]!.name} does not have enough stock. Please update your cart.`,
    );
  }

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO orders (id, order_number, status, payment_status, customer_id, email, phone, currency,
         subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, refunded_cents,
         coupon_code, payment_method, shipping_method, shipping_rate_id, customer_note, internal_note,
         ip, user_agent, metadata_json, created_at, updated_at, paid_at, cancelled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL)`,
      [
        orderId, orderNumber, status, paymentStatus, customerId, input.email.toLowerCase(), input.phone || null,
        view.currency, view.subtotalCents, view.discountCents, shipping.priceCents, taxCents, totalCents,
        view.couponCode, input.paymentMethod, shipping.name, shipping.id,
        input.customerNote || null, ctx.ip, ctx.userAgent, metadataJson, now, now,
      ],
    ),
  ];

  for (const line of view.lines) {
    statements.push(db.prepare(
      `INSERT INTO order_items (id, order_id, product_id, variant_id, variant_title, name, sku, unit_price_cents, quantity,
         total_cents, options_json, image_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId("oi"), orderId, line.productId, line.variantId, line.variantTitle, line.name, line.sku,
        line.unitPriceCents, line.quantity, line.totalCents, line.optionsJson, line.imageKey, now,
      ],
    ));
    if (line.managedStock) {
      statements.push(db.prepare(
        `INSERT INTO inventory_movements (id, product_id, variant_id, delta, reason, reference_type, reference_id, created_by, created_at)
         VALUES (?, ?, ?, ?, 'sale', 'order', ?, NULL, ?)`,
        [newId("inv"), line.productId, line.variantId, -line.quantity, orderId, now],
      ));
    }
  }

  statements.push(db.prepare(
    `INSERT INTO order_addresses (id, order_id, type, name, line1, line2, city, state, postal_code, country, phone, email)
     VALUES (?, ?, 'shipping', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId("addr"), orderId, input.name, input.line1, input.line2 || null, input.city,
      input.state || null, input.postalCode, input.country, input.phone || null, input.email.toLowerCase(),
    ],
  ));
  statements.push(db.prepare(
    `INSERT INTO order_addresses (id, order_id, type, name, line1, line2, city, state, postal_code, country, phone, email)
     VALUES (?, ?, 'billing', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId("addr"), orderId, input.name, input.line1, input.line2 || null, input.city,
      input.state || null, input.postalCode, input.country, input.phone || null, input.email.toLowerCase(),
    ],
  ));

  if (coupon) {
    statements.push(db.prepare(
      `INSERT INTO coupon_redemptions (id, coupon_id, order_id, customer_email, amount_cents, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [newId("red"), coupon.id, orderId, input.email.toLowerCase(), view.discountCents, now],
    ));
  }

  statements.push(db.prepare(
    "UPDATE customers SET orders_count = orders_count + 1, updated_at = ? WHERE id = ?",
    [now, customerId],
  ));
  statements.push(db.prepare("DELETE FROM cart_items WHERE cart_id = ?", [cart.id]));
  statements.push(db.prepare("DELETE FROM carts WHERE id = ?", [cart.id]));

  try {
    await db.batch(statements);
  } catch {
    await compensateStock(db, stockUpdates, nowIso());
    await releaseCoupon();
    await releaseCheckoutClaim();
    throw new HttpError(500, "order_failed", "The order could not be created. Please try again.");
  }

  const accessToken = await createOrderAccessToken(ctx.masterKey, orderId);
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new HttpError(500, "order_failed", "The order could not be created.");
  return { order, accessToken, redirectUrl: `/orders/${accessToken}` };
}

async function compensateStock(db: Database, updates: StockUpdate[], now: string): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const update of updates) {
    if (update.variantId) {
      statements.push(db.prepare(
        "UPDATE product_variants SET stock = stock + ?, updated_at = ? WHERE id = ?",
        [update.quantity, now, update.variantId],
      ));
    } else {
      statements.push(db.prepare(
        "UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ? AND manage_stock = 1",
        [update.quantity, now, update.productId],
      ));
    }
  }
  if (statements.length > 0) await db.batch(statements);
}

async function upsertCustomer(db: Database, input: CheckoutInput, now: string): Promise<string> {
  const email = input.email.toLowerCase();
  const customer = await db.first<{ id: string }>(
    `INSERT INTO customers (id, email, name, phone, notes, orders_count, total_spent_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', 0, 0, ?, ?)
     ON CONFLICT(email) DO UPDATE SET name = excluded.name, phone = excluded.phone, updated_at = excluded.updated_at
     RETURNING id`,
    [newId("cus"), email, input.name, input.phone || null, now, now],
  );
  if (!customer) throw new HttpError(500, "customer_failed", "The customer could not be saved.");
  await db.run(
    `INSERT INTO customer_addresses (id, customer_id, name, line1, line2, city, state, postal_code, country, phone, is_default, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM customer_addresses WHERE customer_id = ?), ?
     WHERE NOT EXISTS (SELECT 1 FROM customer_addresses WHERE customer_id = ? AND line1 = ? AND city = ? AND postal_code = ?)`,
    [newId("caddr"), customer.id, input.name, input.line1, input.line2 || null, input.city,
      input.state || null, input.postalCode, input.country, input.phone || null, customer.id, now,
      customer.id, input.line1, input.city, input.postalCode],
  );
  return customer.id;
}

export interface OrderDetail {
  order: OrderRow;
  items: OrderItemRow[];
  addresses: OrderAddressRow[];
  transactions: PaymentTransactionRow[];
}

export async function getOrderDetail(db: Database, orderId: string): Promise<OrderDetail | null> {
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) return null;
  const [items, addresses, transactions] = await db.batch([
    db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at, id", [orderId]),
    db.prepare("SELECT * FROM order_addresses WHERE order_id = ?", [orderId]),
    db.prepare("SELECT * FROM payment_transactions WHERE order_id = ? ORDER BY created_at DESC", [orderId]),
  ]);
  return {
    order,
    items: (items?.results ?? []) as unknown as OrderItemRow[],
    addresses: (addresses?.results ?? []) as unknown as OrderAddressRow[],
    transactions: (transactions?.results ?? []) as unknown as PaymentTransactionRow[],
  };
}

export async function getOrderDetailByNumber(db: Database, orderNumber: string): Promise<OrderDetail | null> {
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE order_number = ?", [orderNumber]);
  if (!order) return null;
  return getOrderDetail(db, order.id);
}

export async function getOrderByAccessToken(
  db: Database,
  masterKey: string,
  token: string,
): Promise<OrderDetail | null> {
  const orderId = await parseOrderAccessToken(masterKey, token);
  if (!orderId) return null;
  return getOrderDetail(db, orderId);
}

export async function listOrders(
  db: Database,
  query: { page: number; perPage: number; status?: string; search?: string; paymentStatus?: string },
): Promise<{ items: Array<OrderRow & { customer_name: string | null }>; total: number }> {
  const conditions: string[] = [];
  const params: Array<string | number | null> = [];
  if (query.status && query.status !== "all") {
    conditions.push("o.status = ?");
    params.push(query.status);
  }
  if (query.paymentStatus && query.paymentStatus !== "all") {
    conditions.push("o.payment_status = ?");
    params.push(query.paymentStatus);
  }
  if (query.search) {
    conditions.push("(o.order_number LIKE ? ESCAPE '\\' OR o.email LIKE ? ESCAPE '\\')");
    const pattern = `%${query.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(pattern, pattern);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const [count, list] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS count FROM orders o ${where}`, params),
    db.prepare(
      `SELECT o.*, c.name AS customer_name,
              EXISTS (SELECT 1 FROM payment_transactions t WHERE t.order_id = o.id AND t.status = 'requires_review') AS payment_review
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       ${where} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
      [...params, query.perPage, (query.page - 1) * query.perPage],
    ),
  ]);
  return {
    items: (list?.results ?? []) as unknown as Array<OrderRow & { customer_name: string | null }>,
    total: Number((count?.results?.[0] as { count?: number } | undefined)?.count ?? 0),
  };
}

export async function updateOrderStatus(
  db: Database,
  orderId: string,
  nextStatus: OrderStatus,
): Promise<OrderChange> {
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new HttpError(404, "order_not_found", "Order not found.");
  if (nextStatus === "cancelled") return cancelOrderAndRestock(db, orderId);
  if (order.status === nextStatus) return { ok: true, changed: false };
  if (!(ORDER_STATUSES as readonly string[]).includes(nextStatus)) {
    return { ok: false, message: "Unknown order status." };
  }
  if (nextStatus === "paid") {
    return { ok: false, message: "Use payment confirmation or a verified payment webhook to record payment." };
  }
  if (nextStatus === "awaiting_manual_payment" && order.payment_method !== "manual") {
    return { ok: false, message: "An online payment cannot be converted to a manual payment." };
  }
  if (!canTransition(order.status, nextStatus)) {
    return { ok: false, message: `Cannot change an order from ${order.status} to ${nextStatus}.` };
  }
  const result = await db.run(
    "UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ? AND restocked_at IS NULL",
    [nextStatus, nowIso(), orderId, order.status],
  );
  return result.meta.changes
    ? { ok: true, changed: true }
    : { ok: false, message: "The order changed. Refresh it before trying again." };
}

export async function confirmManualPayment(
  db: Database,
  orderId: string,
  adminId: string,
  note: string | null,
): Promise<OrderChange> {
  const now = nowIso();
  const transactionId = newId("txn");
  const [insert] = await db.batch([
    db.prepare(
      `INSERT INTO payment_transactions (id, order_id, plugin_id, provider_id, status, amount_cents, currency,
         provider_status, metadata_json, created_at, updated_at, paid_at)
       SELECT ?, id, 'manual', 'manual-' || id, 'succeeded', total_cents, currency,
              'manually_confirmed', ?, ?, ?, ?
       FROM orders WHERE id = ? AND payment_method = 'manual'
         AND status IN ('awaiting_manual_payment', 'pending_payment')
         AND payment_status IN ('unpaid', 'pending', 'failed')
         AND refunded_cents = 0 AND restocked_at IS NULL AND paid_at IS NULL`,
      [transactionId, JSON.stringify({ confirmedBy: adminId, note: note ?? "" }), now, now, now, orderId],
    ),
    db.prepare(
      `UPDATE orders SET payment_status = 'paid', status = 'paid', paid_at = ?, updated_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM payment_transactions WHERE id = ?)`,
      [now, now, orderId, transactionId],
    ),
  ]);
  if (insert?.meta.changes) return { ok: true, changed: true };
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new HttpError(404, "order_not_found", "Order not found.");
  if (order.payment_method !== "manual") {
    return { ok: false, message: "Only manual payments can be confirmed by an administrator." };
  }
  if (order.payment_status === "paid") return { ok: true, changed: false };
  return { ok: false, message: "This order can no longer accept payment." };
}

export async function addOrderInternalNote(db: Database, orderId: string, note: string): Promise<void> {
  const order = await db.first<{ internal_note: string | null }>("SELECT internal_note FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new HttpError(404, "order_not_found", "Order not found.");
  const timestamp = nowIso();
  const line = `[${timestamp}] ${note.trim()}`;
  const combined = order.internal_note ? `${order.internal_note}\n${line}` : line;
  await db.run("UPDATE orders SET internal_note = ?, updated_at = ? WHERE id = ?", [combined, timestamp, orderId]);
}

// Recheck eligibility inside the write transaction. The cron's candidate list
// can be stale by the time a webhook, a shipment or another cron has committed.
export const OVERDUE_ORDER_WHERE = `status = 'pending_payment'
  AND payment_method <> 'manual'
  AND paid_at IS NULL AND refunded_cents = 0 AND restocked_at IS NULL
  AND (payment_check_after IS NULL OR payment_check_after <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  AND NOT EXISTS (SELECT 1 FROM payment_transactions t
                  WHERE t.order_id = orders.id AND t.status IN ('succeeded','requires_review'))
  AND created_at < ?`;

const EXPIRED_ORDER_WHERE = `${OVERDUE_ORDER_WHERE} AND payment_status IN ('unpaid', 'failed')`;

interface ExpiryClaim {
  cutoff: string;
  olderThanMinutes: number;
  verifiedTransactions: string[];
}

type OrderChange = { ok: true; changed: boolean } | { ok: false; message: string };

export async function cancelOrderAndRestock(
  db: Database,
  orderId: string,
  expiry?: ExpiryClaim,
): Promise<OrderChange> {
  const now = nowIso();
  const token = newId("rst");
  const claimed = "EXISTS (SELECT 1 FROM orders WHERE id = ? AND restock_token = ?)";
  const condition = expiry ? `${EXPIRED_ORDER_WHERE}
    AND NOT EXISTS (SELECT 1 FROM payment_transactions t
                    WHERE t.order_id = orders.id AND t.status = 'pending'
                      AND t.id NOT IN (SELECT value FROM json_each(?)))` : `restocked_at IS NULL
    AND status IN ('draft','pending_payment','awaiting_manual_payment','paid','processing','cancelled')
    AND payment_status <> 'refunded'`;

  // A fresh token identifies precisely the movements inserted by this claim.
  // Legacy cancellations with movements but no marker only need the marker
  // and coupon repair. Older pre-shipment returns may cover part of a line.
  const movements = `SELECT product_id, variant_id, SUM(delta) AS quantity
    FROM inventory_movements
    WHERE reference_type = 'order' AND reference_id = ? AND reason = 'restock'
      AND id GLOB ?
    GROUP BY product_id, variant_id`;
  const movementPrefix = `inv_${token}_`;
  const statements = [
    db.prepare(
      `UPDATE orders SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, ?),
         restock_token = ?, restocked_at = ?, updated_at = ?
       WHERE id = ? AND ${condition}`,
      [now, token, now, now, orderId, ...(expiry ? [expiry.cutoff, JSON.stringify(expiry.verifiedTransactions)] : [])],
    ),
    db.prepare(
      `INSERT INTO inventory_movements
         (id, product_id, variant_id, delta, reason, reference_type, reference_id, created_by, created_at)
       SELECT ? || line.id, line.product_id, line.variant_id, line.remaining, 'restock', 'order', ?, NULL, ?
       FROM (
         SELECT oi.*, oi.quantity - COALESCE((
           SELECT SUM(ri.quantity) FROM order_return_items ri
           JOIN order_returns r ON r.id = ri.return_id
           WHERE ri.order_item_id = oi.id AND r.restock = 1
         ), 0) AS remaining
         FROM order_items oi WHERE oi.order_id = ?
       ) line
       WHERE ${claimed} AND line.remaining > 0
         AND NOT EXISTS (SELECT 1 FROM inventory_movements
                         WHERE reference_type = 'order' AND reference_id = ? AND reason = 'restock')
         AND EXISTS (SELECT 1 FROM inventory_movements m
                     WHERE m.reference_type = 'order' AND m.reference_id = line.order_id AND m.reason = 'sale'
                       AND m.product_id = line.product_id AND m.variant_id IS line.variant_id)
         AND (line.variant_id IS NULL OR EXISTS (
           SELECT 1 FROM product_variants v WHERE v.id = line.variant_id AND v.product_id = line.product_id
         ))`,
      [movementPrefix, orderId, now, orderId, orderId, token, orderId],
    ),
    db.prepare(
      `UPDATE products SET stock = products.stock + m.quantity, updated_at = ?
       FROM (${movements}) m WHERE m.variant_id IS NULL AND products.id = m.product_id`,
      [now, orderId, movementPrefix + "*"],
    ),
    db.prepare(
      `UPDATE product_variants SET stock = product_variants.stock + m.quantity, updated_at = ?
       FROM (${movements}) m WHERE product_variants.id = m.variant_id AND product_variants.product_id = m.product_id`,
      [now, orderId, movementPrefix + "*"],
    ),
    db.prepare(
      `UPDATE coupons SET used_count = MAX(0, used_count - 1), updated_at = ?
       WHERE id = (SELECT coupon_id FROM coupon_redemptions WHERE order_id = ?) AND ${claimed}`,
      [now, orderId, orderId, token],
    ),
    db.prepare(
      `DELETE FROM coupon_redemptions WHERE order_id = ? AND ${claimed}`,
      [orderId, orderId, token],
    ),
  ];
  if (expiry) {
    statements.push(db.prepare(
      `INSERT INTO audit_logs (id, action, entity_type, entity_id, details_json, created_at)
       SELECT ?, 'order.expired', 'order', id,
         json_object('orderNumber', order_number, 'olderThanMinutes', ?, 'expiredAt', ?), ?
       FROM orders WHERE id = ? AND restock_token = ?`,
      [newId("aud"), expiry.olderThanMinutes, now, now, orderId, token],
    ));
  }
  const [claim] = await db.batch(statements);
  if (claim?.meta.changes) return { ok: true, changed: true };
  if (expiry) return { ok: true, changed: false };
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new HttpError(404, "order_not_found", "Order not found.");
  if (order.status === "cancelled") return { ok: true, changed: false };
  return { ok: false, message: "A fulfilled or fully refunded order cannot be cancelled." };
}

export async function recordManualRefund(
  db: Database,
  orderId: string,
  amountCents: number,
  adminId: string,
  options: { providerRefundId?: string | null; previousRefundedCents?: number } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) return { ok: false, message: "Order not found." };

  // A provider webhook may have recorded the same refund while the admin
  // request was in flight. Do not add it twice.
  if (options.previousRefundedCents !== undefined &&
      order.refunded_cents >= options.previousRefundedCents + amountCents) {
    return { ok: true };
  }

  const result = await applyRefund(db, {
    orderId,
    pluginId: order.payment_method ?? "manual",
    amountCents,
    providerRefundId: options.providerRefundId,
    providerStatus: "manual_refund",
    metadata: { refundedBy: adminId },
  });
  return result.ok ? { ok: true } : { ok: false, message: result.message };
}
