import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { Database } from "@cartbase/database";
import {
  couponInputSchema, createCoupon, createProduct, deleteCoupon, getSetting,
  productInputSchema, setSetting, SETTING_KEYS,
} from "@cartbase/core";

const d1 = (env as unknown as { DB: D1Database }).DB;
const db = new Database(d1);
const setCurrency = (currency: string) => setSetting(db, SETTING_KEYS.storeCurrency, currency);

it("protects fixed discounts and monetary thresholds but allows percent-only coupons", async () => {
  const percent = await createCoupon(db, couponInputSchema.parse({ code: "SAVE", type: "percent", value: 5 }), "USD");
  await setCurrency(" jpy ");
  expect(await getSetting(db, SETTING_KEYS.storeCurrency)).toBe("JPY");
  await deleteCoupon(db, percent);
  for (const input of [
    { code: "AMOUNT", type: "fixed", value: 10 },
    { code: "MINIMUM", type: "percent", value: 5, minSubtotal: "100" },
  ]) {
    const id = await createCoupon(db, couponInputSchema.parse(input), "JPY");
    await expect(setCurrency("USD")).rejects.toMatchObject({ status: 409, code: "currency_in_use" });
    await deleteCoupon(db, id);
  }
  await setCurrency("USD");
  await expect(setCurrency("not-a-code")).rejects.toMatchObject({ status: 400, code: "invalid_currency" });
});

it("rolls back a first product parsed in USD if another request switches to JPY before commit", async () => {
  const writer = new Database(d1);
  const batch = writer.batch.bind(writer);
  writer.batch = async (statements) => {
    await setCurrency("JPY");
    return batch(statements);
  };
  const product = productInputSchema.parse({
    name: "Concurrent edit", price: "25.00", stock: 10, tags: ["sale"],
  });
  await expect(createProduct(writer, product, "USD", "admin", null))
    .rejects.toMatchObject({ status: 409, code: "currency_mismatch" });
  expect(await db.exists("SELECT 1 FROM products")).toBe(false);
  expect(await db.exists("SELECT 1 FROM inventory_movements")).toBe(false);
  expect(await db.exists("SELECT 1 FROM product_tags")).toBe(false);
  expect(await getSetting(db, SETTING_KEYS.storeCurrency)).toBe("JPY");
  await setCurrency("USD");
});
