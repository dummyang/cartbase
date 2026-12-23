import type { Database } from "@cartbase/database";
import { cancelOrderAndRestock, OVERDUE_ORDER_WHERE, PAYMENT_WINDOW_MINUTES } from "./orders";

// Pending captures can be reconciled, but can never claim stock release.
const CHECK_ORDER_WHERE = `${OVERDUE_ORDER_WHERE} AND (
  payment_status IN ('unpaid', 'failed') OR (
    payment_status = 'pending' AND payment_method IN ('stripe','paypal')
    AND EXISTS (SELECT 1 FROM payment_transactions t WHERE t.order_id = orders.id AND t.status = 'pending')
  )
)`;

export interface ExpireOrdersSummary {
  expired: number;
  failed: number;
}

export interface PendingCheckout {
  id: string;
  orderId: string;
  method: string;
  providerId: string | null;
  origin: string | null;
}

/**
 * Cancels online orders that were never paid, restoring stock and releasing
 * coupon usage. Run from the Worker cron trigger; manual-payment orders are
 * deliberately left alone because the customer may still be paying offline.
 */
export async function expireStaleOrders(
  db: Database,
  options: {
    olderThanMinutes?: number;
    limit?: number;
    /** Stop before starting another order or provider lookup if the invocation is nearly full. */
    canContinue?: () => boolean;
    canRelease?: (checkout: PendingCheckout) => Promise<boolean>;
  } = {},
): Promise<ExpireOrdersSummary> {
  const minutes = Math.max(1, Math.trunc(options.olderThanMinutes ?? PAYMENT_WINDOW_MINUTES));
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const cutoff = new Date(Date.now() - minutes * 60_000).toISOString();
  const rows = await db.all<{ id: string; payment_status: string; checkouts: string }>(
    `SELECT id, payment_status, (SELECT json_group_array(json_object(
         'id', t.id, 'orderId', t.order_id, 'method', t.plugin_id, 'providerId', t.provider_id,
         'origin', json_extract(t.metadata_json, '$.origin')))
       FROM payment_transactions t WHERE t.order_id = orders.id AND t.status = 'pending') AS checkouts
     FROM orders WHERE ${CHECK_ORDER_WHERE}
     ORDER BY payment_check_after, created_at
     LIMIT ?`,
    [cutoff, limit],
  );

  let expired = 0;
  let failed = 0;
  for (const row of rows) {
    if (options.canContinue && !options.canContinue()) break;
    try {
      const checkouts = JSON.parse(row.checkouts) as PendingCheckout[];
      const verifiedTransactions: string[] = [];
      for (const checkout of checkouts) {
        if (options.canContinue && !options.canContinue()) break;
        if (!options.canRelease || !(await options.canRelease(checkout))) break;
        verifiedTransactions.push(checkout.id);
      }
      if (row.payment_status === "pending" || verifiedTransactions.length !== checkouts.length) {
        await deferCheck(db, row.id, cutoff);
        continue;
      }
      const result = await cancelOrderAndRestock(db, row.id, { cutoff, olderThanMinutes: minutes, verifiedTransactions });
      if (!result.ok) failed += 1;
      else if (result.changed) expired += 1;
    } catch {
      failed += 1;
      await deferCheck(db, row.id, cutoff);
    }
  }
  return { expired, failed };
}

async function deferCheck(db: Database, orderId: string, cutoff: string): Promise<void> {
  await db.run(
    `UPDATE orders SET payment_check_after = ? WHERE id = ? AND ${CHECK_ORDER_WHERE}`,
    [new Date(Date.now() + 15 * 60_000).toISOString(), orderId, cutoff],
  );
}
