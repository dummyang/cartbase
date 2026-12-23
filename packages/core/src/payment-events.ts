import type { Database } from "@cartbase/database";
import type { OrderRow, PaymentTransactionRow } from "@cartbase/database";
import type { PaymentEvent } from "@cartbase/plugin-sdk";
import { HttpError, newId, nowIso } from "@cartbase/shared";
import { auditLogStatement } from "./audit";
import { applyRefund } from "./refunds";

export type PaymentEventResult = "processed" | "duplicate" | "ignored" | "mismatch" | "closed";

export interface PaymentEventOutcome {
  result: PaymentEventResult;
  orderId: string | null;
  message?: string;
  reviewRequired?: boolean;
}

/**
 * Applies a verified provider event exactly once.
 *
 * The event row is inserted first as an unprocessed marker. All state changes
 * and the processed marker are then written in one D1 batch, so a crash cannot
 * leave the event marked as processed without applying it. If an earlier
 * attempt only inserted the marker, the next delivery is retried instead of
 * being skipped as a duplicate.
 *
 * Refunds use the provider refund id when available, or an event-scoped id
 * otherwise, so repeated partial-refund callbacks cannot be applied twice.
 */
export async function processPaymentEvent(
  db: Database,
  pluginId: string,
  event: PaymentEvent,
): Promise<PaymentEventOutcome> {
  const order = await resolveOrder(db, pluginId, event);
  if (!order) {
    return { result: "ignored", orderId: null, message: "No matching order for this payment event." };
  }

  if (order.payment_method !== pluginId) {
    return { result: "mismatch", orderId: order.id, message: "The provider does not match this order." };
  }

  const eventKey = event.eventId.slice(0, 200);
  const existing = await db.first<{ processed_at: string | null }>(
    "SELECT processed_at FROM payment_events WHERE plugin_id = ? AND event_id = ?",
    [pluginId, eventKey],
  );
  if (existing?.processed_at) {
    return { result: "duplicate", orderId: order.id };
  }
  if (!existing) {
    const insert = await db.run(
      `INSERT OR IGNORE INTO payment_events
         (id, plugin_id, event_id, event_type, order_id, payload_json, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        newId("pev"),
        pluginId,
        eventKey,
        event.rawType.slice(0, 120),
        order.id,
        JSON.stringify(event).slice(0, 20_000),
        nowIso(),
      ],
    );
    if (Number(insert.meta.changes ?? 0) === 0) {
      const row = await db.first<{ processed_at: string | null }>(
        "SELECT processed_at FROM payment_events WHERE plugin_id = ? AND event_id = ?",
        [pluginId, eventKey],
      );
      if (row?.processed_at) return { result: "duplicate", orderId: order.id };
    }
  }

  const now = nowIso();
  const processedStatement = (detail: string): D1PreparedStatement => db.prepare(
    `UPDATE payment_events SET processed_at = ?, payload_json = ?
     WHERE plugin_id = ? AND event_id = ? AND processed_at IS NULL`,
    [
      now,
      JSON.stringify({ ...event, result: detail }).slice(0, 20_000),
      pluginId,
      eventKey,
    ],
  );

  const finish = async (
    detail: string,
    result: PaymentEventResult,
    message?: string,
  ): Promise<PaymentEventOutcome> => {
    const update = await processedStatement(detail).run();
    if (Number(update.meta.changes ?? 0) === 0) {
      return { result: "duplicate", orderId: order.id };
    }
    return { result, orderId: order.id, message };
  };

  const finalize = async (
    statements: D1PreparedStatement[],
    detail: string,
  ): Promise<PaymentEventOutcome> => {
    statements.push(processedStatement(detail));
    try {
      const results = await db.batch(statements);
      if (!results.at(-1)?.meta.changes) return { result: "duplicate", orderId: order.id };
    } catch (error) {
      // A concurrent delivery may have won the race. If it also marked the
      // event processed, this delivery is a duplicate rather than a failure.
      const row = await db.first<{ processed_at: string | null }>(
        "SELECT processed_at FROM payment_events WHERE plugin_id = ? AND event_id = ?",
        [pluginId, eventKey],
      );
      if (row?.processed_at) return { result: "duplicate", orderId: order.id };
      throw error;
    }
    return { result: "processed", orderId: order.id };
  };

  if (event.type === "payment.succeeded") {
    if (event.amountCents !== order.total_cents ||
        event.currency.toUpperCase() !== order.currency.toUpperCase()) {
      return finish("amount_mismatch", "mismatch", "The provider amount does not match the order total.");
    }
    const transaction = await findTransaction(db, pluginId, event, order.id);
    if (transaction && transaction.order_id !== order.id) {
      return finish("provider_mismatch", "mismatch", "The provider transaction belongs to a different order.");
    }
    if (transaction?.status === "succeeded" && order.refunded_cents > 0) {
      return finish("order_closed", "closed", "This payment has already been refunded in part or in full.");
    }
    const providerId = transaction?.provider_id ?? event.providerOrderId ?? event.providerTransactionId ?? null;
    const transactionId = transaction?.id ?? newId("txn");
    const auditId = newId("aud");
    const metadata = JSON.stringify({
      providerTransactionId: event.providerTransactionId,
      providerOrderId: event.providerOrderId,
    });

    // The audit row is the claim. Decide whether to fulfil or reconcile against
    // the current order inside the same transaction as the ledger and event.
    // A duplicate delivery (including a different event for the same capture)
    // cannot create another claim or send another confirmation.
    const [claim, , , marker] = await db.batch([
      db.prepare(
        `INSERT INTO audit_logs (id, action, entity_type, entity_id, details_json, created_at)
         SELECT ?, CASE WHEN EXISTS (
                    SELECT 1 FROM payment_transactions t WHERE t.plugin_id = ?
                      AND t.provider_id = ? AND t.order_id <> orders.id
                  ) OR EXISTS (
                    SELECT 1 FROM payment_transactions t WHERE t.plugin_id = ?
                      AND t.status IN ('succeeded', 'requires_review') AND json_valid(t.metadata_json)
                      AND json_extract(t.metadata_json, '$.providerTransactionId') = ? AND t.order_id <> orders.id
                  ) THEN 'payment.mismatch'
                  WHEN status IN ('draft','pending_payment')
                    AND payment_status IN ('unpaid','failed','pending')
                    AND paid_at IS NULL AND refunded_cents = 0 AND restocked_at IS NULL
                  THEN 'payment.received' ELSE 'payment.review_required' END,
                'order', id, ?, ?
         FROM orders WHERE id = ? AND payment_method = ?
           AND EXISTS (SELECT 1 FROM payment_events WHERE plugin_id = ? AND event_id = ? AND processed_at IS NULL)
           AND NOT EXISTS (
             SELECT 1 FROM payment_transactions t WHERE t.order_id = orders.id AND t.plugin_id = ?
               AND t.status NOT IN ('pending', 'failed')
               AND (t.id = ? OR t.provider_id IS ? OR json_extract(t.metadata_json, '$.providerTransactionId') = ?)
           )
         RETURNING action`,
        [
          auditId, pluginId, providerId, pluginId, event.providerTransactionId ?? null,
          JSON.stringify({ plugin: pluginId, eventId: event.eventId, amountCents: event.amountCents }),
          now, order.id, pluginId, pluginId, eventKey, pluginId, transactionId, providerId, event.providerTransactionId ?? null,
        ],
      ),
      db.prepare(
        `INSERT INTO payment_transactions (id, order_id, plugin_id, provider_id, status, amount_cents, currency,
           provider_status, metadata_json, created_at, updated_at, paid_at)
         SELECT ?, ?, ?, ?, CASE WHEN action = 'payment.received' THEN 'succeeded' ELSE 'requires_review' END,
                ?, ?, ?, ?, ?, ?, ? FROM audit_logs WHERE id = ? AND action IN ('payment.received','payment.review_required')
         ON CONFLICT DO UPDATE SET status = excluded.status, provider_status = excluded.provider_status,
           paid_at = excluded.paid_at, updated_at = excluded.updated_at, metadata_json = excluded.metadata_json
         WHERE payment_transactions.order_id = excluded.order_id AND payment_transactions.status IN ('pending', 'failed')`,
        [transactionId, order.id, pluginId, providerId, event.amountCents, order.currency,
          event.rawType.slice(0, 120), metadata, now, now, now, auditId],
      ),
      db.prepare(
        `UPDATE orders SET payment_status = 'paid', status = 'paid', paid_at = ?, updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ? AND action = 'payment.received')`,
        [now, now, order.id, auditId],
      ),
      db.prepare(
        `UPDATE payment_events SET processed_at = ?, payload_json = CASE
           (SELECT action FROM audit_logs WHERE id = ?)
           WHEN 'payment.received' THEN ?
           WHEN 'payment.review_required' THEN ?
            WHEN 'payment.mismatch' THEN ?
           ELSE ? END
         WHERE plugin_id = ? AND event_id = ? AND processed_at IS NULL`,
        [now, auditId, ...["processed", "review_required", "provider_mismatch", "duplicate"].map((result) =>
          JSON.stringify({ ...event, result }).slice(0, 20_000)), pluginId, eventKey],
      ),
    ]);
    const action = (claim?.results[0] as { action?: string } | undefined)?.action;
    if (!action || !marker?.meta.changes) return { result: "duplicate", orderId: order.id };
    if (action === "payment.mismatch") {
      return { result: "mismatch", orderId: order.id, message: "The provider transaction belongs to a different order." };
    }
    if (action === "payment.review_required") {
      return { result: "closed", orderId: order.id, reviewRequired: true, message: "Review this payment with the provider." };
    }
    return { result: "processed", orderId: order.id };
  }

  if (event.type === "payment.failed") {
    const transaction = await findTransaction(db, pluginId, event, order.id);
    if (transaction && transaction.order_id !== order.id) {
      return finish("provider_mismatch", "mismatch", "The provider transaction belongs to a different order.");
    }
    const statements: D1PreparedStatement[] = [
      ...(transaction ? [db.prepare(
        "UPDATE payment_transactions SET status = 'failed', provider_status = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        [event.rawType.slice(0, 120), now, transaction.id],
      )] : []),
      db.prepare(
        `UPDATE orders SET payment_status = 'failed', updated_at = ? WHERE id = ? AND status = 'pending_payment'
           AND payment_status IN ('pending','unpaid') AND paid_at IS NULL`,
        [now, order.id],
      ),
      db.prepare(
        `INSERT INTO audit_logs (id, action, entity_type, entity_id, details_json, created_at)
         SELECT ?, 'payment.failed', 'order', id, ?, ? FROM orders WHERE id = ?
           AND payment_status = 'failed' AND status = 'pending_payment'
           AND EXISTS (SELECT 1 FROM payment_events WHERE plugin_id = ? AND event_id = ? AND processed_at IS NULL)`,
        [newId("aud"), JSON.stringify({ plugin: pluginId, eventId: event.eventId, amountCents: event.amountCents }),
          now, order.id, pluginId, eventKey],
      ),
    ];
    return finalize(statements, "failed");
  }

  if (event.type === "refund") {
    if (event.currency.toUpperCase() !== order.currency.toUpperCase()) {
      return finish("refund_mismatch", "mismatch", "The refund currency does not match the order.");
    }
    if (event.refundedTotalCents !== undefined &&
        (!Number.isSafeInteger(event.refundedTotalCents) ||
         event.refundedTotalCents < 0 ||
         event.refundedTotalCents > order.total_cents)) {
      return finish("refund_mismatch", "mismatch", "The refund total does not match the order total.");
    }

    const delta = event.refundAmountCents !== undefined
      ? event.refundAmountCents
      : event.refundedTotalCents !== undefined
        ? Math.max(0, event.refundedTotalCents - order.refunded_cents)
        : event.amountCents;
    if (!Number.isSafeInteger(delta) || delta < 0) {
      return finish("refund_mismatch", "mismatch", "The refund event is invalid.");
    }
    if (delta === 0) {
      return finish("duplicate_refund", "duplicate");
    }

    const refundProviderId = event.providerRefundId || `refund-event:${event.eventId}`;
    const applied = await applyRefund(db, {
      orderId: order.id,
      pluginId,
      amountCents: delta,
      providerRefundId: refundProviderId,
      providerStatus: event.rawType.slice(0, 120),
      metadata: {
        eventId: event.eventId,
        providerTransactionId: event.providerTransactionId,
        providerOrderId: event.providerOrderId,
        cumulativeRefundedCents: event.refundedTotalCents ?? null,
      },
    });
    if (!applied.ok) {
      return finish("refund_mismatch", "mismatch", applied.message);
    }
    if (applied.duplicate) {
      return finish("duplicate_refund", "duplicate");
    }
    await auditLogStatement(db, {
      adminId: null,
      action: "payment.refunded",
      entityType: "order",
      entityId: order.id,
      details: {
        plugin: pluginId,
        eventId: event.eventId,
        amountCents: delta,
        refundedCents: applied.refundedCents,
      },
    }).run();
    return finish("refunded", "processed");
  }

  if (event.type === "payment.pending" && event.statusDetail !== "ignored") {
    return finalize([db.prepare(
      `UPDATE orders SET payment_status = 'pending', updated_at = ?
       WHERE id = ? AND status = 'pending_payment' AND payment_status = 'unpaid' AND paid_at IS NULL`,
      [now, order.id],
    )], "pending");
  }
  return finish("ignored", "ignored");
}

async function resolveOrder(db: Database, pluginId: string, event: PaymentEvent): Promise<OrderRow | null> {
  if (event.orderId) {
    const byId = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [event.orderId]);
    if (byId) return byId;
  }
  const identifiers = [event.providerOrderId, event.providerTransactionId].filter((value): value is string => Boolean(value));
  for (const identifier of identifiers) {
    const transaction = await db.first<PaymentTransactionRow>(
      "SELECT * FROM payment_transactions WHERE plugin_id = ? AND provider_id = ? LIMIT 1",
      [pluginId, identifier],
    );
    if (transaction) {
      const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [transaction.order_id]);
      if (order) return order;
    }
    // Stripe charge events carry the PaymentIntent in `payment_intent` and may
    // omit the Checkout Session metadata. The original transaction stores it
    // in metadata_json, so use that as a fallback rather than dropping the
    // refund event as an unknown order.
    const byMetadata = await db.first<PaymentTransactionRow>(
      `SELECT * FROM payment_transactions
       WHERE plugin_id = ?
         AND (json_extract(metadata_json, '$.providerTransactionId') = ?
              OR json_extract(metadata_json, '$.providerOrderId') = ?)
       ORDER BY created_at ASC LIMIT 1`,
      [pluginId, identifier, identifier],
    );
    if (byMetadata) {
      const order = await db.first<OrderRow>("SELECT * FROM orders WHERE id = ?", [byMetadata.order_id]);
      if (order) return order;
    }
  }
  return null;
}

async function findTransaction(
  db: Database,
  pluginId: string,
  event: PaymentEvent,
  orderId: string,
): Promise<PaymentTransactionRow | null> {
  const identifiers = [event.providerOrderId, event.providerTransactionId].filter((value): value is string => Boolean(value));
  for (const identifier of identifiers) {
    const row = await db.first<PaymentTransactionRow>(
      "SELECT * FROM payment_transactions WHERE plugin_id = ? AND provider_id = ? LIMIT 1",
      [pluginId, identifier],
    );
    if (row) return row;
  }
  if (identifiers.length > 0) {
    return db.first<PaymentTransactionRow>(
      `SELECT * FROM payment_transactions WHERE order_id = ? AND plugin_id = ?
         AND (json_extract(metadata_json, '$.providerTransactionId') = ?
              OR json_extract(metadata_json, '$.providerOrderId') = ?) LIMIT 1`,
      [orderId, pluginId, event.providerTransactionId ?? null, event.providerOrderId ?? null],
    );
  }
  return db.first<PaymentTransactionRow>(
    "SELECT * FROM payment_transactions WHERE order_id = ? AND plugin_id = ? AND status <> 'refunded' ORDER BY created_at DESC LIMIT 1",
    [orderId, pluginId],
  );
}

export function assertEventShape(event: PaymentEvent): void {
  if (!event.eventId || event.eventId.length > 200) {
    throw new HttpError(400, "invalid_event", "The payment event is missing a valid id.");
  }
  if (!Number.isSafeInteger(event.amountCents) || event.amountCents < 0) {
    throw new HttpError(400, "invalid_event", "The payment event amount is invalid.");
  }
}
