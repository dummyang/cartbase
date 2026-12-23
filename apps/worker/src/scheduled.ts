import { Database } from "@cartbase/database";
import {
  enqueueOrderEventEmails,
  expireStaleOrders,
  loadPaymentRuntimeConfig,
  processPaymentEvent,
  type PendingCheckout,
  type DispatchSummary,
  type ExpireOrdersSummary,
} from "@cartbase/core";
import type { Env } from "./env";
import { processEmailQueueForEnv } from "./email";
import { resolvePaymentPlugin } from "./payment-plugin-resolver";

export interface ScheduledRunSummary {
  orders: ExpireOrdersSummary;
  email: DispatchSummary;
}

/** Unconfirmed provider sessions retain their reservation until a later check. */
async function canRelease(db: Database, env: Env, checkout: PendingCheckout): Promise<boolean> {
  const { method, orderId, providerId, origin } = checkout;
  if (!providerId) return false;
  const plugin = await resolvePaymentPlugin(db, env.APP_MASTER_KEY, method, { includeDisabled: true });
  if (!plugin) return false;
  const config = await loadPaymentRuntimeConfig(db, method, env.APP_MASTER_KEY);
  const status = await plugin.getPaymentStatus(providerId, config);
  if (status.paid) {
    // Use only a confirmed PaymentIntent or PayPal capture. Both identify
    // the settlement if a signed webhook arrives after this lookup.
    if ((method === "stripe" || method === "paypal") && status.providerTransactionId) {
      const outcome = await processPaymentEvent(db, method, {
        eventId: `reconcile-${checkout.id}`,
        type: "payment.succeeded",
        rawType: method === "stripe" ? "checkout.session.reconciled" : "paypal.capture.reconciled",
        orderId, providerOrderId: providerId, providerTransactionId: status.providerTransactionId,
        amountCents: status.amountCents, currency: status.currency,
      });
      if (origin && (outcome.result === "processed" || outcome.reviewRequired)) {
        await enqueueOrderEventEmails(db, outcome.reviewRequired ? "payment.review_required" : "payment.confirmed",
          orderId, { masterKey: env.APP_MASTER_KEY, origin });
      }
    }
    return false;
  }
  // PayPal capture must first claim the local order, which is impossible
  // past its deadline. Approval alone does not capture funds.
  if (method === "paypal") {
    if (["DECLINED", "DENIED", "FAILED"].includes(status.status)) {
      await processPaymentEvent(db, method, {
        eventId: `declined-${status.providerTransactionId ?? providerId}`,
        type: "payment.failed", rawType: "paypal.capture.declined",
        orderId, providerOrderId: providerId, providerTransactionId: status.providerTransactionId ?? null,
        amountCents: status.amountCents, currency: status.currency,
      });
      return false;
    }
    return ["CREATED", "APPROVED", "VOIDED", "PAYER_ACTION_REQUIRED"].includes(status.status);
  }
  return status.status === "expired" || status.status === "failed" || status.status === "cancelled";
}

/** Keep the email and order budgets independent. Reserve room above the
 * cutoff for the last reconciliation, its notifications and a defer write. */
export async function runScheduledTasks(env: Env): Promise<ScheduledRunSummary> {
  const database = new Database(env.DB);
  const [orders, email] = await Promise.allSettled([
    expireStaleOrders(database, {
      limit: 16,
      canContinue: () => database.requestCount < 18,
      canRelease: (checkout) => canRelease(database, env, checkout),
    }),
    processEmailQueueForEnv(new Database(env.DB), env, { limit: 5 }),
  ]);

  const orderSummary = orders.status === "fulfilled"
    ? orders.value
    : { expired: 0, failed: 0 };
  const emailSummary = email.status === "fulfilled"
    ? email.value
    : { sent: 0, failed: 0, skipped: true };

  if (orders.status === "rejected") {
    console.error(JSON.stringify({
      level: "error",
      scope: "scheduled.orders",
      message: orders.reason instanceof Error ? orders.reason.message : String(orders.reason),
    }));
  }
  if (email.status === "rejected") {
    console.error(JSON.stringify({
      level: "error",
      scope: "scheduled.email",
      message: email.reason instanceof Error ? email.reason.message : String(email.reason),
    }));
  }
  return { orders: orderSummary, email: emailSummary };
}
