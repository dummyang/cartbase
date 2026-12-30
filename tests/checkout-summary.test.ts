import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { addToCart, createClient, createProduct, type TestClient } from "./support";

interface SummaryBody {
  ok: boolean;
  shippingAvailable: boolean;
  selectedShippingRateId: string | null;
  shippingRates: Array<{ id: string; name: string; priceCents: number; formattedPrice: string }>;
  itemCount: number;
  summary: {
    currency: string;
    subtotalCents: number;
    discountCents: number;
    shippingCents: number | null;
    taxCents: number;
    taxName: string | null;
    taxIncluded: boolean;
    taxLabel: string;
    taxValue: string;
    totalCents: number | null;
    formatted: {
      subtotal: string;
      discount: string;
      shipping: string | null;
      tax: string;
      total: string | null;
    };
  };
}

const admin = createClient();
let productId = "";
const rateIds: Record<string, string> = {};

async function createZone(name: string, countries: string[]): Promise<string> {
  const response = await admin.json("/api/admin/shipping/zones", "POST", {
    name,
    countries,
    isDefault: false,
  }, admin.csrfHeaders());
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function createRate(
  zoneId: string,
  name: string,
  price: string,
  position: number,
  freeOver: string | null = null,
): Promise<string> {
  const response = await admin.json("/api/admin/shipping/rates", "POST", {
    zoneId,
    name,
    price,
    minOrder: "0",
    maxOrder: null,
    freeOver,
    isActive: true,
    position,
  }, admin.csrfHeaders());
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function summary(
  client: TestClient,
  country: string,
  extra: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: SummaryBody }> {
  const params = new URLSearchParams({ country, ...extra });
  const response = await client.request(`/api/checkout/summary?${params.toString()}`);
  return { status: response.status, headers: response.headers, body: (await response.json()) as SummaryBody };
}

async function cartWith(quantity: number): Promise<TestClient> {
  const client = createClient();
  await addToCart(client, productId, quantity);
  return client;
}

beforeAll(async () => {
  await admin.ensureSession();
  const settings = await admin.json("/api/admin/settings", "PUT", {
    settings: { "tax.default_rate_bps": "0", "tax.default_name": "Tax", "tax.included": "0" },
  }, admin.csrfHeaders());
  expect(settings.status).toBe(200);

  // Remove the seeded "Rest of World" default zone so unsupported
  // countries really have no shipping options.
  const existing = await admin.request("/api/admin/shipping");
  const zones = ((await existing.json()) as { data: Array<{ id: string; is_default: number }> }).data;
  for (const zone of zones.filter((entry) => entry.is_default === 1)) {
    const removed = await admin.request(`/api/admin/shipping/zones/${zone.id}`, {
      method: "DELETE",
      headers: admin.csrfHeaders(),
    });
    expect(removed.status).toBe(200);
  }

  // Zone 1 (DE/FR): Standard free, Express $20.
  // Zone 2 (US/CA): Standard $15 (free over $100), Express $35.
  const zone1 = await createZone("Zone 1", ["DE", "FR"]);
  rateIds.deStandard = await createRate(zone1, "Standard", "0", 0);
  rateIds.deExpress = await createRate(zone1, "Express", "20.00", 1);
  const zone2 = await createZone("Zone 2", ["US", "CA"]);
  rateIds.usStandard = await createRate(zone2, "Standard", "15.00", 0, "100.00");
  rateIds.usExpress = await createRate(zone2, "Express", "35.00", 1);

  productId = await createProduct(admin, { name: "Summary Item", slug: "summary-item", price: "60.00", stock: 50 });
});

describe("checkout summary", () => {
  it("returns Zone 1 rates and totals for Germany", async () => {
    const client = await cartWith(1);
    const { status, headers, body } = await summary(client, "DE");
    expect(status).toBe(200);
    expect(headers.get("cache-control")).toBe("no-store");
    expect(body.shippingAvailable).toBe(true);
    expect(body.selectedShippingRateId).toBe(rateIds.deStandard);
    expect(body.shippingRates).toMatchObject([
      { name: "Standard", priceCents: 0, formattedPrice: "Free" },
      { name: "Express", priceCents: 2000, formattedPrice: "$20.00" },
    ]);
    expect(body.itemCount).toBe(1);
    expect(body.summary).toMatchObject({
      currency: "USD",
      subtotalCents: 6000,
      shippingCents: 0,
      taxCents: 0,
      totalCents: 6000,
    });
    expect(body.summary.formatted.total).toBe("$60.00");
  });

  it("returns Zone 2 rates and totals for the United States", async () => {
    const client = await cartWith(1);
    const { body } = await summary(client, "us");
    expect(body.selectedShippingRateId).toBe(rateIds.usStandard);
    expect(body.shippingRates.map((rate) => rate.priceCents)).toEqual([1500, 3500]);
    expect(body.summary.shippingCents).toBe(1500);
    expect(body.summary.totalCents).toBe(7500);
  });

  it("reports unsupported countries without inventing a total", async () => {
    const client = await cartWith(1);
    const { status, body } = await summary(client, "CN");
    expect(status).toBe(200);
    expect(body.shippingAvailable).toBe(false);
    expect(body.shippingRates).toEqual([]);
    expect(body.selectedShippingRateId).toBeNull();
    expect(body.summary.shippingCents).toBeNull();
    expect(body.summary.totalCents).toBeNull();
    expect(body.summary.formatted.shipping).toBeNull();
    expect(body.summary.formatted.total).toBeNull();
  });

  it("applies free-over-$100 to Standard only", async () => {
    const client = await cartWith(2);
    const standard = await summary(client, "US");
    expect(standard.body.summary.subtotalCents).toBe(12000);
    expect(standard.body.shippingRates.map((rate) => rate.priceCents)).toEqual([0, 3500]);
    expect(standard.body.summary.shippingCents).toBe(0);
    expect(standard.body.summary.totalCents).toBe(12000);

    const express = await summary(client, "US", { shippingRateId: rateIds.usExpress! });
    expect(express.body.selectedShippingRateId).toBe(rateIds.usExpress);
    expect(express.body.summary.shippingCents).toBe(3500);
    expect(express.body.summary.totalCents).toBe(15500);
  });

  it("rejects invalid country codes", async () => {
    const client = await cartWith(1);
    for (const country of ["USA", "D1", ""]) {
      const { status } = await summary(client, country);
      expect(status).toBe(400);
    }
  });

  it("falls back to the first rate for an unknown or foreign rate id", async () => {
    const client = await cartWith(1);
    const unknown = await summary(client, "DE", { shippingRateId: "rate_missing" });
    expect(unknown.body.selectedShippingRateId).toBe(rateIds.deStandard);
    expect(unknown.body.summary.totalCents).toBe(6000);

    // A US rate id submitted after switching to Germany must not stick.
    const foreign = await summary(client, "DE", { shippingRateId: rateIds.usExpress! });
    expect(foreign.body.selectedShippingRateId).toBe(rateIds.deStandard);
    expect(foreign.body.summary.shippingCents).toBe(0);
  });

  it("handles an empty cart without creating a cart row or cookie", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const before = await db.prepare("SELECT COUNT(*) AS count FROM carts").first<{ count: number }>();
    const client = createClient();
    const { status, headers, body } = await summary(client, "DE");
    const after = await db.prepare("SELECT COUNT(*) AS count FROM carts").first<{ count: number }>();
    expect(status).toBe(200);
    expect(headers.getSetCookie()).toEqual([]);
    expect(client.cookie("cb_cart")).toBeUndefined();
    expect(after?.count).toBe(before?.count);
    expect(body.itemCount).toBe(0);
    expect(body.summary.subtotalCents).toBe(0);
    expect(body.summary.shippingCents).toBe(0);
    expect(body.summary.totalCents).toBe(0);
    expect(body.shippingRates).toHaveLength(2);
  });

  it("keeps the server-rendered submit button enabled when the default country has no shipping", async () => {
    const zonesRes = await admin.request("/api/admin/shipping");
    const zones = ((await zonesRes.json()) as { data: Array<{ id: string; name: string }> }).data;
    const zone2 = zones.find((z) => z.name === "Zone 2");
    expect(zone2).toBeTruthy();

    // Temporarily remove US from Zone 2 so the default country (US) has no shipping.
    const update = await admin.json(`/api/admin/shipping/zones/${zone2!.id}`, "PUT", {
      name: "Zone 2",
      countries: ["CA"],
      isDefault: false,
    }, admin.csrfHeaders());
    expect(update.status).toBe(200);

    try {
      const client = await cartWith(1);
      const res = await client.request("/checkout");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("We don't ship to this country yet.");
      expect(html).toContain('type="submit" data-checkout-submit>');
      expect(html).not.toContain("data-checkout-submit disabled");
    } finally {
      const restore = await admin.json(`/api/admin/shipping/zones/${zone2!.id}`, "PUT", {
        name: "Zone 2",
        countries: ["US", "CA"],
        isDefault: false,
      }, admin.csrfHeaders());
      expect(restore.status).toBe(200);
    }
  });

  it("keeps separate carts separate", async () => {
    const one = await cartWith(1);
    const three = await cartWith(3);
    const first = await summary(one, "US");
    const second = await summary(three, "US");
    expect(first.body.itemCount).toBe(1);
    expect(first.body.summary.subtotalCents).toBe(6000);
    expect(second.body.itemCount).toBe(3);
    expect(second.body.summary.subtotalCents).toBe(18000);
  });

  it("recalculates exclusive tax per country, including shipping in the base", async () => {
    for (const [name, country, rateBps] of [["German VAT", "DE", 1900], ["French VAT", "FR", 2000]] as const) {
      const response = await admin.json("/api/admin/tax-rates", "POST", {
        name,
        country,
        region: "",
        rateBps,
        active: true,
      }, admin.csrfHeaders());
      expect(response.status).toBe(201);
    }

    const client = await cartWith(1);
    const germany = await summary(client, "DE");
    expect(germany.body.summary.taxCents).toBe(1140);
    expect(germany.body.summary.taxLabel).toBe("German VAT");
    expect(germany.body.summary.totalCents).toBe(7140);

    const france = await summary(client, "FR");
    expect(france.body.summary.taxCents).toBe(1200);
    expect(france.body.summary.totalCents).toBe(7200);

    // Express shipping is part of the taxable base: (60 + 20) * 19%.
    const express = await summary(client, "DE", { shippingRateId: rateIds.deExpress! });
    expect(express.body.summary.shippingCents).toBe(2000);
    expect(express.body.summary.taxCents).toBe(1520);
    expect(express.body.summary.totalCents).toBe(9520);
  });

  it("extracts inclusive tax without changing the total", async () => {
    const settings = await admin.json("/api/admin/settings", "PUT", {
      settings: { "tax.included": "1" },
    }, admin.csrfHeaders());
    expect(settings.status).toBe(200);

    const client = await cartWith(1);
    const { body } = await summary(client, "DE");
    expect(body.summary.taxIncluded).toBe(true);
    expect(body.summary.taxCents).toBe(958);
    expect(body.summary.taxLabel).toBe("German VAT (included)");
    expect(body.summary.totalCents).toBe(6000);
  });
});
