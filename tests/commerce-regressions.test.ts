import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { Database, type OrderRow, type OrderItemRow } from "@cartbase/database";
import { createOrderReturn, expireStaleOrders, getCustomer, getDashboardStats, listCustomers, processPaymentEvent } from "@cartbase/core";
import { addToCart, checkoutForm, createClient, createProduct } from "./support";

const d1 = (env as unknown as { DB: D1Database }).DB;
const db = new Database(d1);

async function placeOrder(label: string, withVariant = false, quantity = 1, couponCode?: string) {
  const client = createClient();
  await client.ensureSession();
  const email = label + "@example.com";
  const productId = await createProduct(client, {
    name: "Review Shirt", slug: "review-" + label, stock: 10, sku: "TS-" + label,
    type: withVariant ? "variable" : "simple",
    variants: withVariant ? [{
      title: "Navy / XL", price: "32.00", stock: 3, sku: "TS-NAVY-XL-" + label,
      options: { Color: "Navy", Size: "XL" },
    }] : [],
  });
  if (withVariant) {
    const variant = await db.first<{ id: string }>(
      "SELECT id FROM product_variants WHERE product_id = ?", [productId],
    );
    const response = await client.json("/api/cart/items", "POST", {
      productId, quantity, variantId: variant!.id,
    });
    expect(response.status).toBe(200);
  } else {
    await addToCart(client, productId, quantity);
  }
  if (couponCode) {
    expect((await client.json("/api/admin/coupons", "POST", {
      code: couponCode, type: "percent", value: 10, maxUses: 1,
    }, client.csrfHeaders())).status).toBe(201);
    expect((await client.json("/api/cart/coupon", "POST", { code: couponCode })).status).toBe(200);
  }
  const checkout = await client.request("/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: checkoutForm({ email }).toString(),
  });
  expect(checkout.status).toBe(303);
  const order = (await db.first<OrderRow>("SELECT * FROM orders WHERE email = ?", [email]))!;
  const item = (await db.first<OrderItemRow>("SELECT * FROM order_items WHERE order_id = ?", [order.id]))!;
  const stock = async () => (await db.first<{ stock: number }>(
    "SELECT stock FROM products WHERE id = ?", [productId],
  ))!.stock;
  const action = (name: string, payload: unknown = {}) =>
    client.json("/api/admin/orders/" + order.id + "/" + name, "POST", payload, client.csrfHeaders());
  return { client, order, item, stock, action, productId, orderPath: checkout.headers.get("location")! };
}

it("removes transfer instructions from a cancelled order even with an old payment link", async () => {
  const { client, action, orderPath } = await placeOrder("closed-manual");
  const open = await (await client.request(orderPath)).text();
  expect(open).toContain('<div class="cc-manual-payment">');
  expect(open).toContain("Amount due:");
  expect((await action("cancel")).status).toBe(200);
  const html = await (await client.request(orderPath + "?payment=success")).text();
  expect(html).toContain("Order cancelled");
  expect(html).not.toContain('<div class="cc-manual-payment">');
  expect(html).not.toContain("Amount due:");
  expect(html).not.toContain("Payment received. Thank you!");
  expect(html).not.toContain("Retry payment");
});

it("cannot restore more units than were reserved across returns and cancellation", async () => {
  const { item, stock, action } = await placeOrder("restock");
  expect(await stock()).toBe(9);
  const returned = await action("returns", { items: [{ orderItemId: item.id, quantity: 1 }], restock: true });
  expect(returned.status).toBe(409);
  const cancelled = await action("cancel");
  expect(cancelled.status).toBe(200);
  expect((await action("returns", { items: [{ orderItemId: item.id, quantity: 1 }], restock: true })).status).toBe(409);
  expect(await stock()).toBe(10);
});

it("does not count unpaid cancelled orders as customer spend", async () => {
  const { order, action } = await placeOrder("spend");
  expect((await action("cancel")).status).toBe(200);
  const customer = await db.first<{ total_spent_cents: number }>(
    "SELECT total_spent_cents FROM customers WHERE id = ?", [order.customer_id],
  );
  expect(customer?.total_spent_cents).toBe(0);
});

it("keeps the actual variant SKU and options on the order", async () => {
  const { item } = await placeOrder("variant", true);
  expect(item.unit_price_cents).toBe(3200);
  expect(item.sku).toBe("TS-NAVY-XL-variant");
  expect(item.variant_title).toBe("Navy / XL");
  expect.soft(JSON.parse(item.options_json)).toEqual({ Color: "Navy", Size: "XL" });
});

it("requires one payment transaction when a manual order is marked paid", async () => {
  const { order, action } = await placeOrder("manual");
  const responses = await Promise.all([action("status", { status: "paid" }), action("confirm-payment")]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  expect((await action("confirm-payment")).status).toBe(200);
  const logs = await db.all("SELECT * FROM audit_logs WHERE entity_id = ? AND action = 'order.payment_confirmed'", [order.id]);
  expect(logs).toHaveLength(1);
  const tx = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM payment_transactions WHERE order_id = ? AND status = 'succeeded'", [order.id],
  );
  expect(tx?.n).toBe(1);
});

it("does not auto-cancel an order paid between candidate selection and expiry", async () => {
  const { order, stock } = await placeOrder("paid-during-expiry", false, 1, "PAID_FIRST");
  expect(order.total_cents).toBe(2250);
  await db.run(
    `UPDATE orders SET status = 'pending_payment', payment_status = 'unpaid',
       payment_method = 'stripe', created_at = ? WHERE id = ?`,
    [new Date(Date.now() - 2 * 3600_000).toISOString(), order.id],
  );
  // Control the interleaving explicitly, without relying on timing or a live provider.
  const expirer = new Database(d1);
  const read = expirer.all.bind(expirer);
  let delivered = false;
  expirer.all = async <T>(sql: string, params: Array<string | number | null> = []) => {
    const rows = await read<T>(sql, params);
    if (!delivered && sql.includes("FROM orders")) {
      delivered = true;
      const event = await processPaymentEvent(db, "stripe", {
        eventId: "review-event", orderId: order.id, rawType: "checkout.session.completed",
        type: "payment.succeeded", amountCents: order.total_cents, currency: order.currency,
        providerTransactionId: "pi_review", providerOrderId: "cs_review",
      });
      expect(event.result).toBe("processed");
    }
    return rows;
  };
  const outcome = await expireStaleOrders(expirer);
  expect(delivered).toBe(true);
  const current = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [order.id]);
  expect.soft(current?.status).toBe("paid");
  expect.soft(current?.payment_status).toBe("paid");
  expect.soft(await stock()).toBe(9);
  expect(outcome).toEqual({ expired: 0, failed: 0 });
  expect(await db.first("SELECT used_count FROM coupons WHERE code = 'PAID_FIRST'")).toEqual({ used_count: 1 });
  expect(await db.exists("SELECT 1 FROM coupon_redemptions WHERE order_id = ?", [order.id])).toBe(true);
  expect(await db.exists("SELECT 1 FROM audit_logs WHERE entity_id = ? AND action = 'order.expired'", [order.id])).toBe(false);
  expect(await db.exists("SELECT 1 FROM inventory_movements WHERE reference_id = ? AND reason = 'restock'", [order.id])).toBe(false);
});

it("enables purchasing a stocked variant even if the parent stock is zero", async () => {
  const client = createClient();
  await client.ensureSession();
  const productId = await createProduct(client, {
    name: "Shirt", slug: "shirt-stock", type: "variable", stock: 0, manageStock: true,
    variants: [{ title: "Blue XL", stock: 5, price: "25.00", sku: "BLUE-XL" }],
  });
  const html = await (await client.request("/products/shirt-stock")).text();
  const buttons = html.match(/<button[^>]*data-add-to-cart[^>]*>/g) ?? [];
  const variant = await db.first<{ id: string }>(
    "SELECT id FROM product_variants WHERE product_id = ?", [productId],
  );
  const added = await client.json("/api/cart/items", "POST", { productId, variantId: variant!.id, quantity: 1 });
  expect(added.status).toBe(200);
  expect(buttons.length).toBeGreaterThan(0);
  expect(buttons.every(button => !button.includes("disabled"))).toBe(true);
});

it("does not reinterpret USD prices as JPY after a settings change", async () => {
  const client = createClient();
  await client.ensureSession();
  const productId = await createProduct(client, { slug: "money-test", price: "25.00", stock: 5 });
  const change = await client.json("/api/admin/settings", "PUT", {
    settings: { "store.name": "Do not partially save", "store.currency": "JPY" },
  }, client.csrfHeaders());
  expect(change.status).toBe(409);
  expect(await change.json()).toMatchObject({ error: { code: "currency_in_use" } });
  const settings = await db.all("SELECT key,value FROM store_settings WHERE key IN ('store.currency', 'store.name') ORDER BY key");
  expect(settings).toEqual([{ key: "store.currency", value: "USD" }, { key: "store.name", value: "Test Store" }]);
  await addToCart(client, productId);
  // Simulate a legacy catalog from a store that switched currency before the guard existed.
  await db.run("UPDATE products SET currency = 'JPY' WHERE id = ?", [productId]);
  expect((await client.json("/api/cart/items", "POST", { productId, quantity: 1 })).status).toBe(409);
  expect((await client.request("/api/cart")).status).toBe(409);
  const checkout = await client.request("/checkout", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: checkoutForm({ email: "currency-check@example.com" }).toString(),
  });
  expect(checkout.status).toBe(409);
  expect(await db.exists("SELECT 1 FROM orders WHERE email = 'currency-check@example.com'")).toBe(false);
  expect(await db.first("SELECT stock FROM products WHERE id = ?", [productId])).toEqual({ stock: 5 });
});

it("counts confirmed receipts once and deducts partial and full refunds in each currency", async () => {
  const { action, order } = await placeOrder("net-spend");
  const customerId = order.customer_id!;
  const balance = () => db.first("SELECT orders_count, total_spent_cents FROM customers WHERE id = ?", [customerId]);
  expect(await balance()).toEqual({ orders_count: 1, total_spent_cents: 0 });
  expect((await action("confirm-payment")).status).toBe(200);
  expect(await balance()).toEqual({ orders_count: 1, total_spent_cents: 2500 });
  expect((await action("refund", { amount: "7.50" })).status).toBe(200);
  expect(await balance()).toEqual({ orders_count: 1, total_spent_cents: 1750 });
  // Simulate a historical receipt from an earlier currency without mixing units.
  await db.run(`INSERT INTO orders (id, order_number, status, payment_status, email, customer_id,
      currency, total_cents, created_at, updated_at)
    VALUES ('historical', 'historical', 'completed', 'paid', ?, ?, 'JPY', 900, ?, ?)`,
  [order.email, customerId, order.created_at, order.updated_at]);
  const lookup = await getCustomer(db, customerId);
  expect(lookup?.customer.spend_by_currency).toEqual({ USD: 1750, JPY: 900 });
  const list = await listCustomers(db, { page: 1, perPage: 10, search: order.email });
  expect(list.items[0]?.spend_by_currency).toEqual({ USD: 1750, JPY: 900 });
  expect((await getDashboardStats(db, "JPY")).salesTotalCents).toBe(900);
  expect((await action("refund", { amount: "17.50" })).status).toBe(200);
  expect(await balance()).toEqual({ orders_count: 1, total_spent_cents: 0 });
});

it("limits competing returns and rolls back an over-limit batch", async () => {
  const { action, item, order, stock } = await placeOrder("concurrent-return", false, 3);
  expect((await action("confirm-payment")).status).toBe(200);
  expect((await action("status", { status: "shipped" })).status).toBe(200);
  const input = { items: [{ orderItemId: item.id, quantity: 2 }], restock: true };
  const racing = new Database(d1);
  const batch = racing.batch.bind(racing);
  racing.batch = async (statements) => {
    await createOrderReturn(db, order.id, input, "other-admin");
    return batch(statements);
  };
  await expect(createOrderReturn(racing, order.id, input, "first-admin")).rejects.toMatchObject({
    code: "return_quantity_exceeded", status: 409,
  });
  expect(await db.all("SELECT id FROM order_returns WHERE order_id = ?", [order.id])).toHaveLength(1);
  expect(await stock()).toBe(9);
  expect((await action("cancel")).status).toBe(409);
  expect((await action("returns", { items: [{ orderItemId: item.id, quantity: 1 }], restock: true })).status).toBe(201);
  expect(await stock()).toBe(10);
  expect((await action("returns", input)).status).toBe(409);
});

it("restores only the remainder of a legacy partial variant return, even on repeated cancellation", async () => {
  const { action, item, order, stock } = await placeOrder("legacy-partial", true, 3);
  const variant = () => db.first("SELECT stock FROM product_variants WHERE id = ?", [item.variant_id]);
  expect(await variant()).toEqual({ stock: 0 });
  expect((await action("confirm-payment")).status).toBe(200);
  expect((await action("status", { status: "completed" })).status).toBe(200);
  expect((await action("returns", { items: [{ orderItemId: item.id, quantity: 1 }], restock: true })).status).toBe(201);
  // Old releases could record a return while the order was still processing.
  await db.run("UPDATE orders SET status = 'processing' WHERE id = ?", [order.id]);
  expect(await variant()).toEqual({ stock: 1 });
  expect((await action("cancel")).status).toBe(200);
  expect((await action("cancel")).status).toBe(200);
  expect(await variant()).toEqual({ stock: 3 });
  expect(await stock()).toBe(10);
  expect(await db.all("SELECT delta FROM inventory_movements WHERE reason = 'restock' AND reference_id = ?", [order.id]))
    .toEqual([{ delta: 2 }]);
});

it("keeps a captured payment for review if expiry commits before the webhook's write", async () => {
  const { order, stock } = await placeOrder("expired-before-payment");
  await db.run(
    `UPDATE orders SET status = 'pending_payment', payment_method = 'stripe', payment_status = 'unpaid',
       created_at = ? WHERE id = ?`, [new Date(Date.now() - 7_200_000).toISOString(), order.id],
  );
  const delayed = new Database(d1);
  const batch = delayed.batch.bind(delayed);
  delayed.batch = async (statements) => {
    expect((await expireStaleOrders(db)).expired).toBe(1);
    return batch(statements);
  };
  const event = {
    eventId: "late-payment", orderId: order.id, rawType: "checkout.session.async_payment_succeeded",
    type: "payment.succeeded" as const, amountCents: order.total_cents, currency: order.currency,
    providerTransactionId: "pi_late", providerOrderId: "cs_late",
  };
  expect(await processPaymentEvent(delayed, "stripe", event)).toMatchObject({ result: "closed", reviewRequired: true });
  expect((await processPaymentEvent(db, "stripe", event)).result).toBe("duplicate");
  expect((await processPaymentEvent(db, "stripe", { ...event, eventId: "late-event-2" })).result).toBe("duplicate");
  expect(await db.first("SELECT status, payment_status FROM orders WHERE id = ?", [order.id]))
    .toEqual({ status: "cancelled", payment_status: "unpaid" });
  expect(await db.all("SELECT status, amount_cents FROM payment_transactions WHERE order_id = ?", [order.id]))
    .toEqual([{ status: "requires_review", amount_cents: 2500 }]);
  expect(await db.all("SELECT action FROM audit_logs WHERE entity_id = ? AND action LIKE 'payment.%'", [order.id]))
    .toEqual([{ action: "payment.review_required" }]);
  expect(await stock()).toBe(10);
});

it("never releases asynchronous payments in progress, and records a late settlement once", async () => {
  const { order, stock } = await placeOrder("async-payment");
  await db.run(
    `UPDATE orders SET status = 'pending_payment', payment_method = 'stripe', payment_status = 'unpaid',
       created_at = ? WHERE id = ?`, [new Date(Date.now() - 7_200_000).toISOString(), order.id],
  );
  const event = {
    eventId: "async-payment", orderId: order.id, rawType: "checkout.session.completed",
    type: "payment.succeeded" as const, amountCents: order.total_cents, currency: order.currency,
    providerTransactionId: "pi_async", providerOrderId: "cs_async",
  };
  await processPaymentEvent(db, "stripe", { ...event, eventId: "async-init", type: "payment.pending" });
  expect((await expireStaleOrders(db)).expired).toBe(0);
  const delivered = await Promise.all([
    processPaymentEvent(db, "stripe", event),
    processPaymentEvent(db, "stripe", { ...event, eventId: "async-payment-2" }),
  ]);
  expect(delivered.map(({ result }) => result).sort()).toEqual(["duplicate", "processed"]);
  await processPaymentEvent(db, "stripe", { ...event, eventId: "failure-after-success", type: "payment.failed" });
  expect(await db.first("SELECT status, payment_status FROM orders WHERE id = ?", [order.id]))
    .toEqual({ status: "paid", payment_status: "paid" });
  expect(await db.all("SELECT status FROM payment_transactions WHERE order_id = ?", [order.id]))
    .toEqual([{ status: "succeeded" }]);
  expect(await stock()).toBe(9);
});

it("cannot apply one provider capture to a second order during a competing write", async () => {
  const first = await placeOrder("provider-first");
  const second = await placeOrder("provider-second");
  await db.run(`UPDATE orders SET payment_method = 'stripe', status = 'pending_payment', payment_status = 'unpaid'
    WHERE id IN (?, ?)`, [first.order.id, second.order.id]);
  const event = {
    rawType: "checkout.session.completed", type: "payment.succeeded" as const,
    amountCents: 2500, currency: "USD", providerTransactionId: "pi_same_payment",
  };
  const delayed = new Database(d1);
  const batch = delayed.batch.bind(delayed);
  delayed.batch = async (statements) => {
    expect((await processPaymentEvent(db, "stripe", {
      ...event, orderId: first.order.id, providerOrderId: "cs_first", eventId: "evt_first",
    })).result).toBe("processed");
    return batch(statements);
  };
  const result = await processPaymentEvent(delayed, "stripe", {
    ...event, orderId: second.order.id, providerOrderId: "cs_second", eventId: "evt_second",
  });
  expect(result.result).toBe("mismatch");
  expect(await db.first("SELECT payment_status FROM orders WHERE id = ?", [second.order.id]))
    .toEqual({ payment_status: "unpaid" });
  expect(await db.exists("SELECT 1 FROM payment_transactions WHERE order_id = ?", [second.order.id])).toBe(false);
  expect((await second.action("status", { status: "awaiting_manual_payment" })).status).toBe(409);
  expect((await second.action("status", { status: "paid" })).status).toBe(409);
});

it("restores each reserved variant independently and skips lines without stock tracking", async () => {
  const client = createClient();
  await client.ensureSession();
  const productId = await createProduct(client, {
    slug: "two-options", type: "variable", stock: 0,
    variants: [
      { title: "Blue", stock: 2, price: "14.00" },
      { title: "Green", stock: 3, price: "16.00" },
    ],
  });
  const unmanaged = await createProduct(client, { slug: "no-tracking", stock: 0, manageStock: false });
  const options = () => db.all<{ id: string; stock: number }>(
    "SELECT id, stock FROM product_variants WHERE product_id = ? ORDER BY position", [productId],
  );
  const before = await options();
  for (const option of before) {
    expect((await client.json("/api/cart/items", "POST", {
      productId, variantId: option.id, quantity: option.stock,
    })).status).toBe(200);
  }
  await addToCart(client, unmanaged, 2);
  const response = await client.request("/checkout", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: checkoutForm({ email: "two-options@example.com" }).toString(),
  });
  expect(response.status).toBe(303);
  const order = await db.first<OrderRow>("SELECT * FROM orders WHERE email = 'two-options@example.com'");
  expect((await options()).map(item => item.stock)).toEqual([0, 0]);
  const html = await (await client.request("/products/two-options")).text();
  const buttons = html.match(/<button[^>]*data-add-to-cart[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(2);
  expect(buttons.every(button => button.includes("disabled"))).toBe(true);
  expect((await client.json(`/api/admin/orders/${order!.id}/cancel`, "POST", {}, client.csrfHeaders())).status).toBe(200);
  expect(await options()).toEqual(before);
  expect(await db.first("SELECT stock FROM products WHERE id = ?", [unmanaged])).toEqual({ stock: 0 });
  expect(await db.all("SELECT delta FROM inventory_movements WHERE reference_id = ? AND reason = 'restock' ORDER BY delta", [order!.id]))
    .toEqual([{ delta: 2 }, { delta: 3 }]);
});
