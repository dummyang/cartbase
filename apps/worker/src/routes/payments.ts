import {
  assertEventShape,
  createOrderAccessToken,
  getOrderByAccessToken,
  getOrderDetail,
  isOrderPayable,
  loadPaymentRuntimeConfig,
  parseOrderAccessToken,
  paymentDeadline,
  PAYMENT_WINDOW_MINUTES,
  processPaymentEvent,
} from "@cartbase/core";
import { HttpError, newId, nowIso } from "@cartbase/shared";
import type { Database } from "@cartbase/database";
import type { CheckoutResult, PaymentOrderSnapshot } from "@cartbase/plugin-sdk";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppContext } from "../env";
import { db, jsonError } from "../lib";
import { notifyOrderEvent } from "../email";
import { resolvePaymentPlugin } from "../payment-plugin-resolver";
import { getRemotePluginRow } from "@cartbase/core";

export const webhookRoutes = new Hono<AppContext>();
export const paymentReturnRoutes = new Hono<AppContext>();

export function orderSnapshot(detail: Awaited<ReturnType<typeof getOrderDetail>>): PaymentOrderSnapshot | null {
  if (!detail) return null;
  return {
    id: detail.order.id,
    orderNumber: detail.order.order_number,
    expiresAt: Math.floor(paymentDeadline(detail.order) / 1000),
    currency: detail.order.currency,
    totalCents: detail.order.total_cents,
    email: detail.order.email,
    items: detail.items.map((item) => ({
      name: item.name,
      unitPriceCents: item.unit_price_cents,
      quantity: item.quantity,
      totalCents: item.total_cents,
    })),
  };
}

/** Never redirect to a checkout if another request already closed or paid the order. */
export async function recordProviderCheckout(
  database: Database,
  orderId: string,
  method: string,
  origin: string,
  checkout: CheckoutResult,
): Promise<void> {
  const now = nowIso();
  const pending = checkout.type === "pending";
  const statements = [database.prepare(
    `INSERT INTO payment_transactions (id, order_id, plugin_id, provider_id, status, amount_cents, currency,
       provider_status, metadata_json, created_at, updated_at, paid_at)
     SELECT ?, id, payment_method, ?, 'pending', total_cents, currency, ?, ?, ?, ?, NULL
     FROM orders WHERE id = ? AND payment_method = ? AND status = 'pending_payment'
       AND payment_status IN ('unpaid', 'failed') AND restocked_at IS NULL AND created_at > ?
     ON CONFLICT(plugin_id, provider_id) DO UPDATE SET updated_at = excluded.updated_at
       WHERE payment_transactions.order_id = excluded.order_id AND payment_transactions.status = 'pending'`,
    [newId("txn"), checkout.providerTransactionId ?? null, pending ? "payment_pending" : "checkout_created",
      JSON.stringify({ origin }), now, now, orderId, method, new Date(Date.now() - PAYMENT_WINDOW_MINUTES * 60_000).toISOString()],
  )];
  if (pending) {
    statements.push(database.prepare(
      `UPDATE orders SET payment_status = 'pending', updated_at = ?
       WHERE id = ? AND status = 'pending_payment' AND payment_status IN ('unpaid', 'failed')
         AND EXISTS (SELECT 1 FROM payment_transactions WHERE order_id = ? AND status = 'pending' AND provider_status = 'payment_pending')`,
      [now, orderId, orderId],
    ));
  }
  const [record] = await database.batch(statements);
  if (!record?.meta.changes) throw new HttpError(409, "order_not_payable", "This order can no longer start a payment.");
}

webhookRoutes.post("/:plugin", async (c) => {
  const pluginId = c.req.param("plugin");
  if (!/^[a-z0-9-]{1,60}$/.test(pluginId)) {
    return jsonError(c, 404, "unknown_plugin", "Unknown payment provider.");
  }
  if (!c.env.APP_MASTER_KEY) return jsonError(c, 500, "not_configured", "APP_MASTER_KEY is not configured.");
  const plugin = await resolvePaymentPlugin(db(c), c.env.APP_MASTER_KEY, pluginId, { includeDisabled: true });
  if (!plugin) return jsonError(c, 404, "unknown_plugin", "Unknown payment provider.");

  try {
    const config = await loadPaymentRuntimeConfig(db(c), pluginId, c.env.APP_MASTER_KEY);
    const event = await plugin.verifyWebhook(c.req.raw, config);
    assertEventShape(event);
    const remote = await getRemotePluginRow(db(c), pluginId);
    if (remote) {
      if (!event.orderId) {
        throw new HttpError(400, "invalid_webhook", "Remote payment events must include the internal order id.");
      }
      const order = await db(c).first<{ payment_method: string | null }>(
        "SELECT payment_method FROM orders WHERE id = ?",
        [event.orderId],
      );
      if (!order || order.payment_method !== pluginId) {
        throw new HttpError(400, "invalid_webhook", "The payment event does not belong to this plugin.");
      }
    }
    const outcome = await processPaymentEvent(db(c), pluginId, event);
    if ((outcome.result === "processed" || outcome.reviewRequired) && outcome.orderId) {
      try {
        if (outcome.reviewRequired) {
          await notifyOrderEvent(c, "payment.review_required", outcome.orderId);
        } else if (event.type === "payment.succeeded") {
          await notifyOrderEvent(c, "payment.confirmed", outcome.orderId);
        } else if (event.type === "refund") {
          await notifyOrderEvent(c, "order.refunded", outcome.orderId, { refundAmountCents: event.amountCents });
        }
      } catch (emailError) {
        console.error(JSON.stringify({
          level: "error",
          scope: "order_email",
          message: emailError instanceof Error ? emailError.message : String(emailError),
        }));
      }
    }
    return c.json({ received: true, result: outcome.result });
  } catch (error) {
    console.error(JSON.stringify({
      level: "warn",
      scope: "payment_webhook",
      plugin: pluginId,
      message: error instanceof HttpError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error),
    }));
    // 400 tells the provider the delivery failed, so it will retry.
    return c.json({ ok: false, error: { code: "invalid_webhook", message: "The webhook could not be verified." } }, 400);
  }
});

/**
 * PayPal return URL: PayPal redirects here after approval. The server captures
 * the payment, re-checks the captured amount and currency, then marks the
 * order paid through the same idempotent event pipeline used by webhooks.
 */
paymentReturnRoutes.get("/paypal/return", async (c) => {
  const access = c.req.query("access") ?? "";
  const paypalOrderId = c.req.query("token") ?? "";
  const database = db(c);
  const orderId = await parseOrderAccessToken(c.env.APP_MASTER_KEY, access);
  if (!orderId || !paypalOrderId) {
    return c.redirect("/", 302);
  }
  const detail = await getOrderDetail(database, orderId);
  if (!detail) return c.redirect("/", 302);
  if (detail.order.payment_status === "paid") {
    return c.redirect(`/orders/${access}?payment=success`, 302);
  }
  if (detail.order.payment_status === "pending") {
    return c.redirect(`/orders/${access}?payment=pending`, 302);
  }
  if (!isOrderPayable(detail.order)) {
    return c.redirect(`/orders/${access}?payment=error`, 302);
  }

  const transaction = await database.first<{ id: string }>(
    "SELECT id FROM payment_transactions WHERE order_id = ? AND plugin_id = 'paypal' AND provider_id = ?",
    [orderId, paypalOrderId],
  );
  if (!transaction) {
    return c.redirect(`/orders/${access}?payment=error`, 302);
  }

  const plugin = await resolvePaymentPlugin(database, c.env.APP_MASTER_KEY, "paypal", { includeDisabled: true });
  if (!plugin?.captureOrder) return c.redirect(`/orders/${access}?payment=error`, 302);
  const config = await loadPaymentRuntimeConfig(database, "paypal", c.env.APP_MASTER_KEY);
  const snapshot = orderSnapshot(detail);
  if (!snapshot) return c.redirect(`/orders/${access}?payment=error`, 302);

  // Claim capture before contacting PayPal so concurrent returns and order
  // expiry cannot both proceed. Ambiguous provider responses await a webhook.
  const captureClaim = await database.run(
    `UPDATE orders SET payment_status = 'pending', updated_at = ?
     WHERE id = ? AND payment_method = 'paypal' AND status = 'pending_payment'
       AND payment_status IN ('unpaid','failed') AND restocked_at IS NULL AND created_at > ?`,
    [new Date().toISOString(), orderId, new Date(Date.now() - PAYMENT_WINDOW_MINUTES * 60_000).toISOString()],
  );
  if (!captureClaim.meta.changes) return c.redirect(`/orders/${access}?payment=pending`, 302);
  const capture = await plugin.captureOrder({ order: snapshot, providerOrderId: paypalOrderId, config });
  if (!capture.ok || capture.amountCents === undefined || !capture.currency) {
    if (!capture.declined) return c.redirect(`/orders/${access}?payment=pending`, 302);
    await processPaymentEvent(database, "paypal", {
      eventId: `declined-${capture.providerTransactionId ?? paypalOrderId}`,
      type: "payment.failed", orderId, providerOrderId: paypalOrderId,
      providerTransactionId: capture.providerTransactionId ?? null,
      amountCents: capture.amountCents ?? 0, currency: capture.currency || detail.order.currency,
      rawType: "paypal.capture.declined",
    });
    return c.redirect(`/orders/${access}?payment=failed`, 302);
  }
  const now = new Date().toISOString();
  const outcome = await processPaymentEvent(database, "paypal", {
    eventId: `capture-${capture.providerTransactionId ?? paypalOrderId}`,
    type: "payment.succeeded",
    orderId,
    providerOrderId: paypalOrderId,
    providerTransactionId: capture.providerTransactionId ?? null,
    amountCents: capture.amountCents,
    currency: capture.currency,
    rawType: "paypal.capture.completed",
    statusDetail: now,
  });

  if (outcome.result === "processed" || outcome.reviewRequired) {
    try {
      await notifyOrderEvent(c, outcome.reviewRequired ? "payment.review_required" : "payment.confirmed", orderId);
    } catch (emailError) {
      console.error(JSON.stringify({
        level: "error",
        scope: "order_email",
        message: emailError instanceof Error ? emailError.message : String(emailError),
      }));
    }
  }

  const refreshed = await database.first<{ payment_status: string }>(
    "SELECT payment_status FROM orders WHERE id = ?",
    [orderId],
  );
  return c.redirect(`/orders/${access}?payment=${refreshed?.payment_status === "paid" ? "success" : "pending"}`, 302);
});

/** Recreates a provider checkout for an existing pending order. */
export async function retryPayment(c: Context<AppContext>, orderId: string): Promise<Response> {
  const detail = await getOrderDetail(db(c), orderId);
  if (!detail) throw new HttpError(404, "order_not_found", "Order not found.");
  if (detail.order.payment_status === "paid") {
    return c.redirect(`/orders/${await createOrderAccessToken(c.env.APP_MASTER_KEY, orderId)}`, 302);
  }
  if (!isOrderPayable(detail.order)) {
    throw new HttpError(409, "order_not_payable", "This order can no longer be paid.");
  }
  const method = detail.order.payment_method ?? "";
  const plugin = await resolvePaymentPlugin(db(c), c.env.APP_MASTER_KEY, method);
  if (!plugin || method === "manual") {
    throw new HttpError(400, "no_payment_provider", "This order has no online payment provider.");
  }
  const config = await loadPaymentRuntimeConfig(db(c), method, c.env.APP_MASTER_KEY);
  const snapshot = orderSnapshot(detail);
  if (!snapshot) throw new HttpError(404, "order_not_found", "Order not found.");
  const origin = new URL(c.req.url).origin;
  const access = await createOrderAccessToken(c.env.APP_MASTER_KEY, orderId);
  const successUrl = method === "paypal"
    ? `${origin}/api/payments/paypal/return?access=${encodeURIComponent(access)}`
    : `${origin}/orders/${access}`;
  // Reuse the original Stripe session even in its last 30 minutes, when the
  // provider will no longer accept a new session with the same deadline.
  if (method === "stripe") {
    const checkout = detail.transactions.find((entry) => entry.status === "pending" && entry.provider_id);
    if (checkout?.provider_id) {
      const session = await plugin.getPaymentStatus(checkout.provider_id, config);
      if (!session.paid && session.status === "open" && session.checkoutUrl) {
        return c.redirect(session.checkoutUrl, 303);
      }
      return c.redirect(`/orders/${access}?payment=pending`, 302);
    }
    if (paymentDeadline(detail.order) - Date.now() <= 30 * 60_000) {
      throw new HttpError(409, "payment_window_closing", "This order is too close to expiry to start a new payment.");
    }
  }
  const result = await plugin.createCheckout({
    order: snapshot,
    baseUrl: origin,
    successUrl,
    cancelUrl: `${origin}/orders/${access}`,
    config,
    request: c.req.raw,
  });
  await recordProviderCheckout(db(c), orderId, method, origin, result);
  if (result.type === "redirect") return c.redirect(result.url, 303);
  return c.redirect(`/orders/${access}?payment=pending`, 302);
}
