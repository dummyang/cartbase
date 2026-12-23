import type { Database } from "@cartbase/database";
import { HttpError, nowIso } from "@cartbase/shared";

export const SETTING_KEYS = {
  storeName: "store.name",
  storeCurrency: "store.currency",
  storeLocale: "store.locale",
  storeEmail: "store.email",
  storePhone: "store.phone",
  storeAddress: "store.address",
  storeLogo: "store.logo",
  announcement: "store.announcement",
  seoTitle: "seo.title",
  seoDescription: "seo.description",
  seoOgImage: "seo.og_image",
  shippingCurrency: "shipping.currency",
  taxIncluded: "tax.included",
  taxDefaultRateBps: "tax.default_rate_bps",
  taxDefaultName: "tax.default_name",
  maintenanceMessage: "store.maintenance_message",
} as const;

export async function getSetting(db: Database, key: string, fallback = ""): Promise<string> {
  const row = await db.first<{ value: string }>("SELECT value FROM store_settings WHERE key = ?", [key]);
  return row?.value ?? fallback;
}

export async function getSettings(db: Database): Promise<Record<string, string>> {
  const rows = await db.all<{ key: string; value: string }>("SELECT key, value FROM store_settings");
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await setSettings(db, { [key]: value });
}

export async function setSettings(db: Database, values: Record<string, string>, defaultCurrency = "USD"): Promise<void> {
  const now = nowIso();
  const currency = values[SETTING_KEYS.storeCurrency]?.trim().toUpperCase();
  if (currency !== undefined) {
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new HttpError(400, "invalid_currency", "Enter a three-letter currency code.");
    }
    values = { ...values, [SETTING_KEYS.storeCurrency]: currency };
  }
  const statements = Object.entries(values).map(([key, value]) =>
    db.prepare(
      `INSERT INTO store_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, now],
    ),
  );
  if (currency !== undefined) {
    // Materialise the fallback for older stores so even the first change goes
    // through the same transactional guard as every later update.
    statements.unshift(db.prepare(
      "INSERT OR IGNORE INTO store_settings (key, value, updated_at) VALUES ('store.currency', ?, ?)",
      [defaultCurrency.toUpperCase(), now],
    ));
  }
  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error).includes("currency_in_use")) {
      throw new HttpError(409, "currency_in_use",
        "Currency is locked while products, cart items, priced shipping rates or amount-based coupons exist. Changing currency requires repricing.");
    }
    throw error;
  }
}

/** Verify the currency used to parse prices inside the same transaction as the write. */
export async function savePricedData(db: Database, currency: string, statements: D1PreparedStatement[]) {
  try {
    const [, ...results] = await db.batch([
      db.prepare("INSERT INTO price_currency (currency) VALUES (?)", [currency]),
      ...statements,
    ]);
    return results;
  } catch (error) {
    if (String(error).includes("currency_mismatch")) {
      throw new HttpError(409, "currency_mismatch", "The store currency changed. Refresh the page and check all prices.");
    }
    throw error;
  }
}

export interface StoreConfig {
  name: string;
  currency: string;
  locale: string;
  email: string;
  phone: string;
  address: string;
  logo: string | null;
  announcement: string;
  seoTitle: string;
  seoDescription: string;
}

export async function loadStoreConfig(db: Database, env: { STORE_NAME?: string; STORE_CURRENCY?: string; STORE_TIMEZONE?: string }): Promise<StoreConfig> {
  const settings = await getSettings(db);
  return {
    name: settings[SETTING_KEYS.storeName] || env.STORE_NAME || "CartBase",
    currency: (settings[SETTING_KEYS.storeCurrency] || env.STORE_CURRENCY || "USD").toUpperCase(),
    locale: settings[SETTING_KEYS.storeLocale] || "en-US",
    email: settings[SETTING_KEYS.storeEmail] || "",
    phone: settings[SETTING_KEYS.storePhone] || "",
    address: settings[SETTING_KEYS.storeAddress] || "",
    logo: settings[SETTING_KEYS.storeLogo] || null,
    announcement: settings[SETTING_KEYS.announcement] || "",
    seoTitle: settings[SETTING_KEYS.seoTitle] || "",
    seoDescription: settings[SETTING_KEYS.seoDescription] || "",
  };
}
