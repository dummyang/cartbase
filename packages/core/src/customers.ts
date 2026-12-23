import type { Database } from "@cartbase/database";
import type { CustomerAddressRow, CustomerRow, OrderRow } from "@cartbase/database";
import { HttpError, nowIso } from "@cartbase/shared";

type CustomerWithSpend = CustomerRow & { spend_by_currency: Record<string, number> };
type CustomerResult = CustomerRow & { spend_json: string };

const CUSTOMER_COLUMNS = `customers.*,
  (SELECT json_group_object(currency, total) FROM (
    SELECT currency, SUM(net_cents) AS total FROM customer_receipts
    WHERE customer_id = customers.id GROUP BY currency
  )) AS spend_json`;

function withSpend({ spend_json, ...customer }: CustomerResult): CustomerWithSpend {
  return { ...customer, spend_by_currency: JSON.parse(spend_json) as Record<string, number> };
}

export async function listCustomers(
  db: Database,
  query: { page: number; perPage: number; search?: string },
): Promise<{ items: CustomerWithSpend[]; total: number }> {
  const params: Array<string | number> = [];
  let where = "";
  if (query.search) {
    where = "WHERE email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\'";
    const pattern = `%${query.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(pattern, pattern);
  }
  const [count, list] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS count FROM customers ${where}`, params),
    db.prepare(
      `SELECT ${CUSTOMER_COLUMNS} FROM customers ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, query.perPage, (query.page - 1) * query.perPage],
    ),
  ]);
  return {
    items: ((list?.results ?? []) as unknown as CustomerResult[]).map(withSpend),
    total: Number((count?.results?.[0] as { count?: number } | undefined)?.count ?? 0),
  };
}

export async function getCustomer(db: Database, id: string) {
  const customer = await db.first<CustomerResult>(`SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ?`, [id]);
  if (!customer) return null;
  const [orders, addresses] = await db.batch([
    db.prepare("SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50", [id]),
    db.prepare("SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC", [id]),
  ]);
  return {
    customer: withSpend(customer),
    orders: (orders?.results ?? []) as unknown as OrderRow[],
    addresses: (addresses?.results ?? []) as unknown as CustomerAddressRow[],
  };
}

export async function updateCustomerNotes(db: Database, id: string, notes: string): Promise<void> {
  const result = await db.run(
    "UPDATE customers SET notes = ?, updated_at = ? WHERE id = ?",
    [notes.slice(0, 10_000), nowIso(), id],
  );
  if (!result.meta.changes) throw new HttpError(404, "customer_not_found", "Customer not found.");
}
