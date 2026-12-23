import { env, SELF } from "cloudflare:test";
import { computeStripeSignature, verifyStripeSignature } from "@cartbase/plugin-stripe";
import { createOrderAccessToken } from "@cartbase/core";
import { Database } from "@cartbase/database";
import { describe, expect, it } from "vitest";
import { runScheduledTasks } from "../apps/worker/src/scheduled";

const BASE = "https://example.com";
const OWNER = { email: "owner@example.com", password: "Sup3rSecret!", name: "Owner", storeName: "Payments Store", currency: "USD" };
const jar = new Map<string, string>();

function cookieHeader(): string {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
}

function captureCookies(response: Response): void {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    if (index === -1) continue;
    const name = pair.slice(0, index);
    const value = decodeURIComponent(pair.slice(index + 1));
    if (value === "") jar.delete(name);
    else jar.set(name, value);
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (jar.size > 0 && !headers.has("Cookie")) headers.set("Cookie", cookieHeader());
  const response = await SELF.fetch(BASE + path, { ...init, headers, redirect: init.redirect ?? "manual" });
  captureCookies(response);
  return response;
}

async function json(path: string, method: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return request(path, { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

function csrf(): Record<string, string> {
  return { "X-CSRF-Token": jar.get("cb_csrf") ?? "" };
}

async function ensureSession(): Promise<void> {
  const status = (await (await request("/api/setup/status")).json()) as { installed: boolean };
  if (!status.installed) {
    const res = await json("/api/admin/setup", "POST", { setupToken: "test-setup-token-123456", ...OWNER });
    expect(res.status).toBe(200);
    return;
  }
  const res = await json("/api/admin/login", "POST", { email: OWNER.email, password: OWNER.password });
  expect(res.status).toBe(200);
}

async function createProduct(name: string, slug: string, price = "25.00"): Promise<string> {
  const res = await json("/api/admin/products", "POST", {
    name,
    slug,
    description: `${name} description`,
    status: "active",
    type: "simple",
    price,
    stock: 20,
    manageStock: true,
    featured: false,
    categoryIds: [],
    tags: [],
    variants: [],
  }, csrf());
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

async function enable(pluginId: string): Promise<void> {
  const res = await json(`/api/admin/plugins/${pluginId}/enable`, "POST", {}, csrf());
  expect(res.status).toBe(200);
}

async function configure(pluginId: string, settings: Record<string, string>, secretKeys: string[]): Promise<void> {
  const res = await json(`/api/admin/plugins/${pluginId}/settings`, "PUT", { settings, secretKeys }, csrf());
  expect(res.status).toBe(200);
}

async function addToCart(productId: string, quantity: number): Promise<void> {
  const res = await json("/api/cart/items", "POST", { productId, quantity });
  expect(res.status).toBe(200);
}

async function checkout(paymentMethod: string, email: string): Promise<Response> {
  const form = new URLSearchParams({
    email,
    name: "Pay Buyer",
    line1: "10 Market Street",
    city: "San Francisco",
    state: "CA",
    postalCode: "94105",
    country: "US",
    paymentMethod,
  });
  return request("/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
}

interface MockRoute {
  match: (url: string) => boolean;
  reply: (init?: RequestInit) => Response;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Replaces the isolate's outbound fetch; the Worker shares this isolate. */
function mockFetch(routes: MockRoute[]): { calls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const route = routes.find((candidate) => candidate.match(url));
    if (!route) throw new Error(`Unexpected outbound request: ${url}`);
    return route.reply(init);
  }) as typeof fetch;
  return {
    calls,
    restore: () => { globalThis.fetch = original; },
  };
}

function database(): Database {
  return new Database((env as unknown as { DB: D1Database }).DB);
}

async function latestOrder(): Promise<{ id: string; status: string; payment_status: string; total_cents: number; currency: string; paid_at: string | null } | null> {
  return database().first(
    "SELECT id, status, payment_status, total_cents, currency, paid_at FROM orders ORDER BY created_at DESC LIMIT 1",
  );
}

async function stockFor(slug: string): Promise<number> {
  const row = await database().first<{ stock: number }>("SELECT stock FROM products WHERE slug = ?", [slug]);
  return row?.stock ?? -1;
}

async function createStripeOrder(input: {
  name: string;
  slug: string;
  quantity: number;
  email: string;
  sessionId: string;
  price?: string;
}): Promise<{ id: string; totalCents: number }> {
  const productId = await createProduct(input.name, input.slug, input.price ?? "25.00");
  await enable("stripe");
  await configure("stripe", {
    mode: "sandbox",
    publishableKey: "pk_test_example",
    secretKey: "sk_test_example",
    webhookSecret: "whsec_test_example",
  }, ["secretKey", "webhookSecret"]);
  const mock = mockFetch([{
    match: (url) => url === "https://api.stripe.com/v1/checkout/sessions",
    reply: () => jsonResponse({ id: input.sessionId, url: `https://checkout.stripe.com/c/pay/${input.sessionId}` }),
  }]);
  try {
    await addToCart(productId, input.quantity);
    const response = await checkout("stripe", input.email);
    expect(response.status).toBe(303);
  } finally {
    mock.restore();
  }
  const order = await latestOrder();
  expect(order).toBeTruthy();
  return { id: order!.id, totalCents: order!.total_cents };
}

async function stripeSignedEvent(payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await computeStripeSignature("whsec_test_example", body, timestamp);
  return stripeWebhook(body, `t=${timestamp},v1=${signature}`);
}

async function payStripeOrder(orderId: string, sessionId: string, paymentIntent: string, amountCents: number, eventId: string): Promise<string> {
  const response = await stripeSignedEvent({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        client_reference_id: orderId,
        amount_total: amountCents,
        currency: "usd",
        payment_status: "paid",
        payment_intent: paymentIntent,
        metadata: { order_id: orderId },
      },
    },
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: string }).result;
}

async function stripeRefund(
  orderId: string,
  eventId: string,
  amountRefunded: number,
  refundId: string,
  paymentIntent: string,
  includeMetadata = true,
  refundAmount?: number,
): Promise<{ status: number; result: string }> {
  const response = await stripeSignedEvent({
    id: eventId,
    type: "charge.refunded",
    data: {
      object: {
        id: `ch_${eventId}`,
        amount_refunded: amountRefunded,
        currency: "usd",
        payment_intent: paymentIntent,
        ...(includeMetadata ? { metadata: { order_id: orderId } } : {}),
        refunds: {
          data: [{
            id: refundId,
            created: Date.now(),
            ...(refundAmount !== undefined ? { amount: refundAmount } : {}),
          }],
        },
      },
    },
  });
  return { status: response.status, result: ((await response.json()) as { result: string }).result };
}

async function stripeWebhook(payload: string, signature: string): Promise<Response> {
  return request("/webhooks/stripe", {
    method: "POST",
    headers: { "Content-Type": "application/json", "stripe-signature": signature },
    body: payload,
  });
}

describe("Stripe payment plugin", () => {
  it("verifies signatures with a timestamp tolerance", async () => {
    const payload = JSON.stringify({ hello: "world" });
    const now = Math.floor(Date.now() / 1000);
    const signature = await computeStripeSignature("whsec_test", payload, now);
    expect(await verifyStripeSignature(payload, `t=${now},v1=${signature}`, "whsec_test")).toBe(true);
    expect(await verifyStripeSignature(payload, `t=${now},v1=${signature}`, "whsec_wrong")).toBe(false);
    expect(await verifyStripeSignature(payload, `t=${now - 1000},v1=${signature}`, "whsec_test")).toBe(false);
    expect(await verifyStripeSignature(payload, "v1=deadbeef", "whsec_test")).toBe(false);
  });

  it("creates a hosted Checkout session and processes signed events idempotently", async () => {
    await ensureSession();
    const productId = await createProduct("Stripe Tee", "stripe-tee");
    await enable("stripe");
    await configure("stripe", {
      mode: "sandbox",
      publishableKey: "pk_test_example",
      secretKey: "sk_test_example",
      webhookSecret: "whsec_test_example",
    }, ["secretKey", "webhookSecret"]);

    let expiresAt = 0;
    const mock = mockFetch([{
      match: (url) => url === "https://api.stripe.com/v1/checkout/sessions",
      reply: (init) => {
        expiresAt = Number(new URLSearchParams(String(init?.body)).get("expires_at"));
        return jsonResponse({ id: "cs_test_123", url: "https://checkout.stripe.com/c/pay/cs_test_123" });
      },
    }]);
    try {
      await addToCart(productId, 2);
      const response = await checkout("stripe", "stripe-buyer@example.com");
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_test_123");
      expect(mock.calls).toContain("https://api.stripe.com/v1/checkout/sessions");
    } finally {
      mock.restore();
    }

    const order = await latestOrder();
    expect(order?.status).toBe("pending_payment");
    expect(order?.payment_status).toBe("unpaid");
    const created = await database().first<{ created_at: string }>("SELECT created_at FROM orders WHERE id = ?", [order!.id]);
    expect(expiresAt).toBe(Math.floor(Date.parse(created!.created_at) / 1000) + 3600);
    const transaction = await database().first<{ status: string; provider_id: string }>(
      "SELECT status, provider_id FROM payment_transactions WHERE order_id = ? AND plugin_id = 'stripe'",
      [order!.id],
    );
    expect(transaction?.status).toBe("pending");
    expect(transaction?.provider_id).toBe("cs_test_123");

    const payload = JSON.stringify({
      id: "evt_stripe_paid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_123",
          client_reference_id: order!.id,
          amount_total: 5000,
          currency: "usd",
          payment_status: "paid",
          payment_intent: "pi_test_123",
          metadata: { order_id: order!.id },
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await computeStripeSignature("whsec_test_example", payload, timestamp);
    const webhook = await stripeWebhook(payload, `t=${timestamp},v1=${signature}`);
    expect(webhook.status).toBe(200);
    expect(((await webhook.json()) as { result: string }).result).toBe("processed");

    const paid = await database().first<{ status: string; payment_status: string; paid_at: string }>(
      "SELECT status, payment_status, paid_at FROM orders WHERE id = ?",
      [order!.id],
    );
    expect(paid?.status).toBe("paid");
    expect(paid?.payment_status).toBe("paid");
    expect(paid?.paid_at).toBeTruthy();

    const duplicate = await stripeWebhook(payload, `t=${timestamp},v1=${signature}`);
    expect(duplicate.status).toBe(200);
    expect(((await duplicate.json()) as { result: string }).result).toBe("duplicate");
    const eventCount = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payment_events WHERE plugin_id = 'stripe' AND event_id = 'evt_stripe_paid_1'",
    );
    expect(eventCount?.count).toBe(1);
    const transactions = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payment_transactions WHERE order_id = ? AND status = 'succeeded'",
      [order!.id],
    );
    expect(transactions?.count).toBe(1);

    const invalid = await stripeWebhook(payload, `t=${timestamp},v1=deadbeef`);
    expect(invalid.status).toBe(400);
  });

  it("never marks an order paid when the provider amount does not match", async () => {
    await ensureSession();
    const productId = await createProduct("Mismatch Tee", "mismatch-tee");
    await enable("stripe");
    await configure("stripe", {
      mode: "sandbox",
      publishableKey: "pk_test_example",
      secretKey: "sk_test_example",
      webhookSecret: "whsec_test_example",
    }, ["secretKey", "webhookSecret"]);

    const mock = mockFetch([{
      match: (url) => url === "https://api.stripe.com/v1/checkout/sessions",
      reply: () => jsonResponse({ id: "cs_test_mismatch", url: "https://checkout.stripe.com/c/pay/cs_test_mismatch" }),
    }]);
    try {
      await addToCart(productId, 1);
      const response = await checkout("stripe", "mismatch-buyer@example.com");
      expect(response.status).toBe(303);
    } finally {
      mock.restore();
    }
    const order = await latestOrder();
    const payload = JSON.stringify({
      id: "evt_stripe_mismatch",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_mismatch",
          client_reference_id: order!.id,
          amount_total: 1,
          currency: "usd",
          payment_status: "paid",
          payment_intent: "pi_test_mismatch",
          metadata: { order_id: order!.id },
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = await computeStripeSignature("whsec_test_example", payload, timestamp);
    const webhook = await stripeWebhook(payload, `t=${timestamp},v1=${signature}`);
    expect(webhook.status).toBe(200);
    expect(((await webhook.json()) as { result: string }).result).toBe("mismatch");
    const after = await database().first<{ payment_status: string }>(
      "SELECT payment_status FROM orders WHERE id = ?",
      [order!.id],
    );
    expect(after?.payment_status).toBe("unpaid");
  });

  it("applies partial and cumulative refunds exactly once", async () => {
    await ensureSession();
    const suffix = Date.now();
    const sessionId = `cs_refund_${suffix}`;
    const paymentIntent = `pi_refund_${suffix}`;
    const order = await createStripeOrder({
      name: "Refund Tee",
      slug: `refund-tee-${suffix}`,
      quantity: 2,
      email: `refund-${suffix}@example.com`,
      sessionId,
    });
    expect(order.totalCents).toBe(5000);
    expect(await payStripeOrder(order.id, sessionId, paymentIntent, 5000, `evt_paid_refund_${suffix}`)).toBe("processed");

    // Stripe charge events may omit the Checkout Session metadata; resolve the
    // order from the PaymentIntent stored on the original transaction.
    const first = await stripeRefund(
      order.id,
      `evt_refund_1_${suffix}`,
      3000,
      `re_1_${suffix}`,
      paymentIntent,
      false,
    );
    expect(first).toEqual({ status: 200, result: "processed" });
    let row = await database().first<{ status: string; payment_status: string; refunded_cents: number }>(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "partially_refunded", refunded_cents: 3000 });

    const lateSuccess = await payStripeOrder(
      order.id,
      sessionId,
      paymentIntent,
      5000,
      `evt_late_success_${suffix}`,
    );
    expect(lateSuccess).toBe("closed");
    row = await database().first(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "partially_refunded", refunded_cents: 3000 });

    const second = await stripeRefund(
      order.id,
      `evt_refund_2_${suffix}`,
      5000,
      `re_2_${suffix}`,
      paymentIntent,
    );
    expect(second).toEqual({ status: 200, result: "processed" });
    row = await database().first(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "refunded", refunded_cents: 5000 });

    const refunds = await database().all<{ amount_cents: number }>(
      "SELECT amount_cents FROM payment_transactions WHERE order_id = ? AND status = 'refunded' ORDER BY created_at",
      [order.id],
    );
    expect(refunds.map((entry) => entry.amount_cents)).toEqual([3000, 2000]);

    const duplicate = await stripeRefund(
      order.id,
      `evt_refund_2_${suffix}`,
      5000,
      `re_2_${suffix}`,
      paymentIntent,
    );
    expect(duplicate).toEqual({ status: 200, result: "duplicate" });
    const afterDuplicate = await database().first<{ refunded_cents: number }>(
      "SELECT refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(afterDuplicate?.refunded_cents).toBe(5000);

    const mismatch = await stripeRefund(
      order.id,
      `evt_refund_3_${suffix}`,
      6000,
      `re_3_${suffix}`,
      paymentIntent,
    );
    expect(mismatch).toEqual({ status: 200, result: "mismatch" });
    const afterMismatch = await database().first<{ refunded_cents: number }>(
      "SELECT refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(afterMismatch?.refunded_cents).toBe(5000);

    // Simulate a crash after the state batch but before the processed marker:
    // redelivery must detect the existing refund transaction and not add it again.
    await database().run(
      "UPDATE payment_events SET processed_at = NULL WHERE plugin_id = 'stripe' AND event_id = ?",
      [`evt_refund_2_${suffix}`],
    );
    const retry = await stripeRefund(
      order.id,
      `evt_refund_2_${suffix}`,
      5000,
      `re_2_${suffix}`,
      paymentIntent,
    );
    expect(retry).toEqual({ status: 200, result: "duplicate" });
    const afterRetry = await database().first<{ refunded_cents: number }>(
      "SELECT refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(afterRetry?.refunded_cents).toBe(5000);
  });

  it("accumulates concurrent refund callbacks without losing the balance", async () => {
    await ensureSession();
    const suffix = Date.now();
    const sessionId = `cs_concurrent_refund_${suffix}`;
    const paymentIntent = `pi_concurrent_refund_${suffix}`;
    const order = await createStripeOrder({
      name: "Concurrent Refund Tee",
      slug: `concurrent-refund-tee-${suffix}`,
      quantity: 2,
      email: `concurrent-refund-${suffix}@example.com`,
      sessionId,
    });
    expect(await payStripeOrder(order.id, sessionId, paymentIntent, 5000, `evt_paid_concurrent_${suffix}`)).toBe("processed");

    const [first, second] = await Promise.all([
      stripeRefund(order.id, `evt_refund_a_${suffix}`, 200, `re_a_${suffix}`, paymentIntent, false, 200),
      stripeRefund(order.id, `evt_refund_b_${suffix}`, 500, `re_b_${suffix}`, paymentIntent, false, 300),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect([first.result, second.result].sort()).toEqual(["processed", "processed"]);

    const row = await database().first<{ status: string; payment_status: string; refunded_cents: number }>(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "partially_refunded", refunded_cents: 500 });
    const refunds = await database().all<{ amount_cents: number }>(
      "SELECT amount_cents FROM payment_transactions WHERE order_id = ? AND status = 'refunded' ORDER BY amount_cents",
      [order.id],
    );
    expect(refunds.map((entry) => entry.amount_cents)).toEqual([200, 300]);
  });

  it("allows fulfilment after a partial refund", async () => {
    await ensureSession();
    const suffix = Date.now();
    const sessionId = `cs_refund_ship_${suffix}`;
    const paymentIntent = `pi_refund_ship_${suffix}`;
    const order = await createStripeOrder({
      name: "Refund Ship Tee",
      slug: `refund-ship-tee-${suffix}`,
      quantity: 1,
      email: `refund-ship-${suffix}@example.com`,
      sessionId,
    });
    expect(await payStripeOrder(order.id, sessionId, paymentIntent, 2500, `evt_paid_refund_ship_${suffix}`)).toBe("processed");
    const refund = await stripeRefund(
      order.id,
      `evt_refund_ship_${suffix}`,
      500,
      `re_ship_${suffix}`,
      paymentIntent,
      false,
      500,
    );
    expect(refund.result).toBe("processed");

    const shipped = await json(`/api/admin/orders/${order.id}/status`, "POST", { status: "shipped" }, csrf());
    expect(shipped.status).toBe(200);
    const row = await database().first<{ status: string; payment_status: string; refunded_cents: number }>(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "shipped", payment_status: "partially_refunded", refunded_cents: 500 });
  });

  it("refunds an online order through the admin API and dedupes the webhook", async () => {
    await ensureSession();
    const suffix = Date.now();
    const sessionId = `cs_admin_refund_${suffix}`;
    const paymentIntent = `pi_admin_refund_${suffix}`;
    const order = await createStripeOrder({
      name: "Admin Refund Tee",
      slug: `admin-refund-tee-${suffix}`,
      quantity: 2,
      email: `admin-refund-${suffix}@example.com`,
      sessionId,
    });
    expect(await payStripeOrder(order.id, sessionId, paymentIntent, 5000, `evt_paid_admin_refund_${suffix}`)).toBe("processed");

    const refundId = `re_admin_${suffix}`;
    const mock = mockFetch([{
      match: (url) => url === "https://api.stripe.com/v1/refunds",
      reply: () => jsonResponse({ id: refundId }),
    }]);
    try {
      const response = await json(
        `/api/admin/orders/${order.id}/refund`,
        "POST",
        { amount: "5.00" },
        csrf(),
      );
      expect(response.status).toBe(200);
      expect(mock.calls).toContain("https://api.stripe.com/v1/refunds");
    } finally {
      mock.restore();
    }

    let row = await database().first<{ status: string; payment_status: string; refunded_cents: number }>(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "partially_refunded", refunded_cents: 500 });

    const webhook = await stripeRefund(
      order.id,
      `evt_admin_refund_${suffix}`,
      500,
      refundId,
      paymentIntent,
      false,
      500,
    );
    expect(webhook).toEqual({ status: 200, result: "duplicate" });
    row = await database().first(
      "SELECT status, payment_status, refunded_cents FROM orders WHERE id = ?",
      [order.id],
    );
    expect(row).toEqual({ status: "paid", payment_status: "partially_refunded", refunded_cents: 500 });
  });

  it("retries a payment event that was inserted but not processed", async () => {
    await ensureSession();
    const suffix = Date.now();
    const sessionId = `cs_retry_${suffix}`;
    const order = await createStripeOrder({
      name: "Retry Tee",
      slug: `retry-tee-${suffix}`,
      quantity: 2,
      email: `retry-${suffix}@example.com`,
      sessionId,
    });
    const eventId = `evt_retry_${suffix}`;
    await database().run(
      `INSERT INTO payment_events (id, plugin_id, event_id, event_type, order_id, payload_json, processed_at, created_at)
       VALUES (?, 'stripe', ?, 'checkout.session.completed', ?, '{}', NULL, ?)`,
      [`pev_retry_${suffix}`, eventId, order.id, new Date().toISOString()],
    );

    expect(await payStripeOrder(order.id, sessionId, `pi_retry_${suffix}`, 5000, eventId)).toBe("processed");
    const paid = await database().first<{ payment_status: string }>(
      "SELECT payment_status FROM orders WHERE id = ?",
      [order.id],
    );
    expect(paid?.payment_status).toBe("paid");
    const event = await database().first<{ processed_at: string | null }>(
      "SELECT processed_at FROM payment_events WHERE plugin_id = 'stripe' AND event_id = ?",
      [eventId],
    );
    expect(event?.processed_at).toBeTruthy();
  });

  it("rejects refunds for unpaid orders", async () => {
    await ensureSession();
    const suffix = Date.now();
    const order = await createStripeOrder({
      name: "Unpaid Refund Tee",
      slug: `unpaid-refund-tee-${suffix}`,
      quantity: 1,
      email: `unpaid-refund-${suffix}@example.com`,
      sessionId: `cs_unpaid_refund_${suffix}`,
    });
    const response = await json(`/api/admin/orders/${order.id}/refund`, "POST", { amount: "1.00" }, csrf());
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("refund_unpaid");
    const refunds = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payment_transactions WHERE order_id = ? AND status = 'refunded'",
      [order.id],
    );
    expect(refunds?.count).toBe(0);
  });
});

describe("order cancellation and payment retry", () => {
  it("reuses an open Stripe session and refuses new payments after the reservation deadline", async () => {
    await ensureSession();
    const sessionId = "cs_retry_window";
    const order = await createStripeOrder({
      name: "Retry Window", slug: "retry-window", quantity: 1, email: "retry-window@example.com", sessionId,
    });
    const access = await createOrderAccessToken((env as unknown as { APP_MASTER_KEY: string }).APP_MASTER_KEY, order.id);
    const url = `/orders/${encodeURIComponent(access)}/pay`;
    const checkoutUrl = "https://checkout.stripe.com/c/pay/" + sessionId;
    const lookup = mockFetch([{
      match: (path) => path.endsWith("/" + sessionId),
      reply: () => jsonResponse({ status: "open", payment_status: "unpaid", url: checkoutUrl }),
    }]);
    try {
      await database().run("UPDATE orders SET created_at = ? WHERE id = ?", [new Date(Date.now() - 45 * 60_000).toISOString(), order.id]);
      const retried = await request(url, { method: "POST" });
      expect(retried.status).toBe(303);
      expect(retried.headers.get("location")).toBe(checkoutUrl);
      await database().run("UPDATE orders SET created_at = ? WHERE id = ?", [new Date(Date.now() - 61 * 60_000).toISOString(), order.id]);
      expect((await request(url, { method: "POST" })).status).toBe(409);
      expect(lookup.calls).toHaveLength(1);
      expect(await database().all("SELECT * FROM payment_transactions WHERE order_id = ?", [order.id])).toHaveLength(1);
    } finally {
      lookup.restore();
      await database().run("UPDATE orders SET created_at = ? WHERE id = ?", [new Date().toISOString(), order.id]);
    }
  });

  it.each(["expired", "complete", "open", "paid", "unreachable"] as const)(
    "rechecks a Stripe checkout before expiry when the provider reports %s", async (state) => {
      await ensureSession();
      const sessionId = "cs_reconcile_" + state;
      const slug = "reconcile-" + state;
      const order = await createStripeOrder({ name: "Reconcile", slug, quantity: 1, email: slug + "@example.com", sessionId });
      await database().run("UPDATE orders SET created_at = ? WHERE id = ?", [new Date(Date.now() - 7_200_000).toISOString(), order.id]);
      const lookup = mockFetch([{
        match: (url) => url.endsWith("/" + sessionId),
        reply: () => state === "unreachable" ? jsonResponse({}, 503) : jsonResponse({
          status: state === "paid" ? "complete" : state, payment_status: state === "paid" ? "paid" : "unpaid",
          amount_total: order.totalCents, currency: "usd", payment_intent: "pi_reconcile_" + state,
        }),
      }]);
      try {
        const summary = await runScheduledTasks(env as unknown as Parameters<typeof runScheduledTasks>[0]);
        expect(lookup.calls).toHaveLength(1);
        expect(summary.orders.expired).toBe(state === "expired" ? 1 : 0);
        expect(summary.orders.failed).toBe(state === "unreachable" ? 1 : 0);
        expect(await stockFor(slug)).toBe(state === "expired" ? 20 : 19);
        const current = await database().first<{ status: string; payment_check_after: string | null }>(
          "SELECT status, payment_check_after FROM orders WHERE id = ?", [order.id],
        );
        expect(current?.status).toBe(state === "expired" ? "cancelled" : state === "paid" ? "paid" : "pending_payment");
        if (state === "paid") {
          expect(await payStripeOrder(order.id, sessionId, "pi_reconcile_paid", order.totalCents, "evt_already_reconciled")).toBe("duplicate");
        } else if (state !== "expired") {
          expect(current?.payment_check_after).toBeTruthy();
        }
      } finally {
        lookup.restore();
      }
    },
  );

  it("restocks exactly once when cancelled through the status endpoint", async () => {
    await ensureSession();
    const suffix = Date.now();
    const slug = `cancel-tee-${suffix}`;
    const productId = await createProduct("Cancel Tee", slug, "25.00");
    const before = await stockFor(slug);
    await addToCart(productId, 1);
    expect((await checkout("manual", `cancel-${suffix}@example.com`)).status).toBe(303);
    const order = await latestOrder();
    expect(order).toBeTruthy();
    expect(await stockFor(slug)).toBe(before - 1);

    const cancelled = await json(`/api/admin/orders/${order!.id}/status`, "POST", { status: "cancelled" }, csrf());
    expect(cancelled.status).toBe(200);
    expect(await stockFor(slug)).toBe(before);
    let movements = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM inventory_movements WHERE reference_id = ? AND reason = 'restock'",
      [order!.id],
    );
    expect(movements?.count).toBe(1);

    const again = await json(`/api/admin/orders/${order!.id}/cancel`, "POST", {}, csrf());
    expect(again.status).toBe(200);
    expect(await stockFor(slug)).toBe(before);
    movements = await database().first(
      "SELECT COUNT(*) AS count FROM inventory_movements WHERE reference_id = ? AND reason = 'restock'",
      [order!.id],
    );
    expect(movements?.count).toBe(1);
  });

  it("does not double-restock when cancel requests race", async () => {
    await ensureSession();
    const suffix = Date.now();
    const slug = `race-cancel-tee-${suffix}`;
    const productId = await createProduct("Race Cancel Tee", slug, "25.00");
    const before = await stockFor(slug);
    await addToCart(productId, 1);
    expect((await checkout("manual", `race-cancel-${suffix}@example.com`)).status).toBe(303);
    const order = await latestOrder();
    expect(order).toBeTruthy();
    expect(await stockFor(slug)).toBe(before - 1);

    const [first, second] = await Promise.all([
      json(`/api/admin/orders/${order!.id}/status`, "POST", { status: "cancelled" }, csrf()),
      json(`/api/admin/orders/${order!.id}/cancel`, "POST", {}, csrf()),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await stockFor(slug)).toBe(before);
    const movements = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM inventory_movements WHERE reference_id = ? AND reason = 'restock'",
      [order!.id],
    );
    expect(movements?.count).toBe(1);
  });

  it("creates only one order when the same cart checks out concurrently", async () => {
    await ensureSession();
    const suffix = Date.now();
    const slug = `concurrent-checkout-${suffix}`;
    const email = `concurrent-checkout-${suffix}@example.com`;
    const productId = await createProduct("Concurrent Checkout Tee", slug, "25.00");
    const before = await stockFor(slug);
    await addToCart(productId, 1);

    const [first, second] = await Promise.all([
      checkout("manual", email),
      checkout("manual", email),
    ]);
    expect([first.status, second.status]).toContain(303);
    const orders = await database().all<{ id: string }>(
      "SELECT id FROM orders WHERE email = ?",
      [email],
    );
    expect(orders).toHaveLength(1);
    expect(await stockFor(slug)).toBe(before - 1);
  });

  it("repairs a legacy cancelled order without restocking twice", async () => {
    await ensureSession();
    const suffix = Date.now();
    const slug = `legacy-cancel-${suffix}`;
    const productId = await createProduct("Legacy Cancel Tee", slug, "25.00");
    const before = await stockFor(slug);
    await addToCart(productId, 1);
    expect((await checkout("manual", `legacy-cancel-${suffix}@example.com`)).status).toBe(303);
    const order = await latestOrder();
    expect(order).toBeTruthy();
    expect(await stockFor(slug)).toBe(before - 1);

    const cancelled = await json(`/api/admin/orders/${order!.id}/status`, "POST", { status: "cancelled" }, csrf());
    expect(cancelled.status).toBe(200);
    expect(await stockFor(slug)).toBe(before);

    // Simulate a pre-0009 cancellation that already restocked but has no marker.
    await database().run(
      "UPDATE orders SET restocked_at = NULL, restock_token = NULL WHERE id = ?",
      [order!.id],
    );
    const again = await json(`/api/admin/orders/${order!.id}/cancel`, "POST", {}, csrf());
    expect(again.status).toBe(200);
    expect(await stockFor(slug)).toBe(before);
    const movements = await database().first<{ count: number }>(
      "SELECT COUNT(*) AS count FROM inventory_movements WHERE reference_id = ? AND reason = 'restock'",
      [order!.id],
    );
    expect(movements?.count).toBe(1);
    const repaired = await database().first<{ restocked_at: string | null }>(
      "SELECT restocked_at FROM orders WHERE id = ?",
      [order!.id],
    );
    expect(repaired?.restocked_at).toBeTruthy();
  });

  it("does not create a new checkout for a cancelled order", async () => {
    await ensureSession();
    const suffix = Date.now();
    const order = await createStripeOrder({
      name: "Closed Retry Tee",
      slug: `closed-retry-tee-${suffix}`,
      quantity: 1,
      email: `closed-retry-${suffix}@example.com`,
      sessionId: `cs_closed_retry_${suffix}`,
    });
    const cancelled = await json(`/api/admin/orders/${order.id}/status`, "POST", { status: "cancelled" }, csrf());
    expect(cancelled.status).toBe(200);

    const masterKey = (env as unknown as { APP_MASTER_KEY: string }).APP_MASTER_KEY;
    const access = await createOrderAccessToken(masterKey, order.id);
    const response = await request(`/orders/${encodeURIComponent(access)}/pay`, { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("This order can no longer be paid.");
  });
});

describe("PayPal payment plugin", () => {
  async function paypalOrder(providerId: string) {
    const slug = providerId.replaceAll("_", "-").toLowerCase();
    await ensureSession();
    const productId = await createProduct("PayPal Scarf", slug);
    await enable("paypal");
    await configure("paypal", {
      mode: "sandbox",
      clientId: "paypal_client_id",
      clientSecret: "paypal_client_secret",
      webhookId: "WH-TEST-123",
    }, ["clientSecret"]);

    const mock = mockFetch([
      { match: (url) => url.endsWith("/v1/oauth2/token"), reply: () => jsonResponse({ access_token: "A21AA_test_token", expires_in: 3600 }) },
      {
        match: (url) => url.endsWith("/v2/checkout/orders"),
        reply: () => jsonResponse({
          id: providerId,
          status: "CREATED",
          links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/checkoutnow?token=" + providerId }],
        }),
      },
    ]);
    try {
      await addToCart(productId, 1);
      const response = await checkout("paypal", slug + "@example.com");
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toContain(providerId);
    } finally {
      mock.restore();
    }

    const order = await latestOrder();
    expect(order?.status).toBe("pending_payment");
    const transaction = await database().first<{ provider_id: string; status: string }>(
      "SELECT provider_id, status FROM payment_transactions WHERE order_id = ? AND plugin_id = 'paypal'",
      [order!.id],
    );
    expect(transaction?.provider_id).toBe(providerId);
    expect(transaction?.status).toBe("pending");

    const masterKey = (env as unknown as { APP_MASTER_KEY: string }).APP_MASTER_KEY;
    const access = await createOrderAccessToken(masterKey, order!.id);

    return { order: order!, access, slug };
  }

  it("creates an order, captures on return and marks the internal order paid", async () => {
    const { order, access } = await paypalOrder("PAYPAL_ORDER_1");
    const captureMock = mockFetch([
      { match: (url) => url.endsWith("/v1/oauth2/token"), reply: () => jsonResponse({ access_token: "A21AA_test_token", expires_in: 3600 }) },
      {
        match: (url) => url.endsWith("/v2/checkout/orders/PAYPAL_ORDER_1/capture"),
        reply: () => jsonResponse({
          id: "PAYPAL_ORDER_1",
          status: "COMPLETED",
          purchase_units: [{
            payments: {
              captures: [{
                id: "CAPTURE_1",
                status: "COMPLETED",
                amount: { value: "25.00", currency_code: "USD" },
              }],
            },
          }],
        }),
      },
    ]);
    try {
      const returned = await request(`/api/payments/paypal/return?access=${encodeURIComponent(access)}&token=PAYPAL_ORDER_1&PayerID=PAYER1`);
      expect(returned.status).toBe(302);
      expect(returned.headers.get("location")).toContain("payment=success");
    } finally {
      captureMock.restore();
    }

    const paid = await database().first<{ status: string; payment_status: string }>(
      "SELECT status, payment_status FROM orders WHERE id = ?",
      [order!.id],
    );
    expect(paid?.status).toBe("paid");
    expect(paid?.payment_status).toBe("paid");
  });

  it.each(["PENDING", "DECLINED", "MISSING"] as const)(
    "does not accept a completed PayPal order when its capture is %s", async (state) => {
      const providerId = "PAYPAL_" + state;
      const { order, access, slug } = await paypalOrder(providerId);
      const detail = (status: string) => jsonResponse({
        id: providerId, status: "COMPLETED",
        purchase_units: [{
          payments: { captures: status === "MISSING" ? [] : [{
            id: "CAPTURE_" + state, status, amount: { value: "25.00", currency_code: "USD" },
          }] },
        }],
      });
      const lookup = mockFetch([
        { match: (url) => url.endsWith("/v1/oauth2/token"), reply: () => jsonResponse({ access_token: "test_token", expires_in: 3600 }) },
        { match: (url) => url.endsWith("/" + providerId + "/capture"), reply: () => detail(state) },
        { match: (url) => url.endsWith("/" + providerId), reply: () => detail("COMPLETED") },
      ]);
      try {
        const callback = `/api/payments/paypal/return?access=${encodeURIComponent(access)}&token=${providerId}`;
        const result = await request(callback);
        const expected = state === "DECLINED" ? "failed" : "pending";
        expect(result.headers.get("location")).toContain("payment=" + expected);
        const current = () => database().first("SELECT status, payment_status FROM orders WHERE id = ?", [order.id]);
        expect(await current()).toEqual({ status: "pending_payment", payment_status: expected });
        expect(await database().exists("SELECT 1 FROM payment_transactions WHERE order_id = ? AND status = 'succeeded'", [order.id])).toBe(false);
        if (state === "DECLINED") return;

        await request(callback);
        expect(lookup.calls.filter((url) => url.endsWith("/capture"))).toHaveLength(1);
        await database().run("UPDATE orders SET created_at = ? WHERE id = ?", [new Date(Date.now() - 7_200_000).toISOString(), order.id]);
        const summary = await runScheduledTasks(env as unknown as Parameters<typeof runScheduledTasks>[0]);
        expect(summary.orders).toEqual({ expired: 0, failed: 0 });
        expect(await current()).toEqual({ status: "paid", payment_status: "paid" });
        expect(await stockFor(slug)).toBe(19);
        expect(await database().all("SELECT status FROM payment_transactions WHERE order_id = ?", [order.id]))
          .toEqual([{ status: "succeeded" }]);
      } finally {
        lookup.restore();
      }
    },
  );

  it("tests PayPal credentials through the admin API", async () => {
    await ensureSession();
    await enable("paypal");
    await configure("paypal", {
      mode: "sandbox",
      clientId: "paypal_client_id",
      clientSecret: "paypal_client_secret",
      webhookId: "WH-TEST-123",
    }, ["clientSecret"]);
    const mock = mockFetch([{
      match: (url) => url.endsWith("/v1/oauth2/token"),
      reply: () => jsonResponse({ access_token: "A21AA_test_token", expires_in: 3600 }),
    }]);
    try {
      const response = await json("/api/admin/plugins/paypal/test", "POST", {}, csrf());
      expect(response.status).toBe(200);
      expect(mock.calls.some((url) => url.endsWith("/v1/oauth2/token"))).toBe(true);
    } finally {
      mock.restore();
    }
  });

  it("verifies PayPal webhook signatures before applying events", async () => {
    await ensureSession();
    const payload = JSON.stringify({
      id: "WH-EVENT-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPTURE_WEBHOOK",
        amount: { value: "25.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "PAYPAL_ORDER_1" } },
      },
    });
    const mock = mockFetch([
      { match: (url) => url.endsWith("/v1/oauth2/token"), reply: () => jsonResponse({ access_token: "A21AA_webhook_token", expires_in: 3600 }) },
      { match: (url) => url.endsWith("/v1/notifications/verify-webhook-signature"), reply: () => jsonResponse({ verification_status: "SUCCESS" }) },
    ]);
    try {
      const response = await request("/webhooks/paypal", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "paypal-transmission-id": "transmission-1",
          "paypal-transmission-sig": "signature",
          "paypal-transmission-time": new Date().toISOString(),
          "paypal-cert-url": "https://api.paypal.com/cert",
          "paypal-auth-algo": "SHA256withRSA",
        },
        body: payload,
      });
      expect(response.status).toBe(200);
      expect(mock.calls.some((url) => url.endsWith("/v1/notifications/verify-webhook-signature"))).toBe(true);
    } finally {
      mock.restore();
    }
  });
});
