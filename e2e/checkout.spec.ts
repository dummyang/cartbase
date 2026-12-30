import { expect, test } from "@playwright/test";
import { loadFixtures } from "./fixtures";

test.use({ storageState: { cookies: [], origins: [] } });

test("guest checkout applies tax and shows the order confirmation", async ({ page }) => {
  const fixtures = loadFixtures();

  await page.goto(`/products/${fixtures.productSlug}`);
  await page.locator("[data-add-to-cart]:not([data-sticky-add-to-cart])").click();
  await expect(page.locator(".cc-cart-count").first()).toHaveText("1");

  await page.goto("/cart");
  await expect(page.locator("body")).toContainText("Calculated at checkout");

  await page.goto("/checkout");
  await page.locator('input[name="email"]').fill("e2e-buyer@example.com");
  await page.locator('input[name="name"]').fill("E2E Buyer");
  await page.locator('input[name="line1"]').fill("1 Market Street");
  await page.locator('input[name="city"]').fill("San Francisco");
  await page.locator('input[name="state"]').fill("CA");
  await page.locator('input[name="postalCode"]').fill("94105");
  await expect(page.locator('select[name="country"]')).toHaveValue("US");
  await page.getByRole("button", { name: "Place order" }).click();

  await expect(page).toHaveURL(/\/orders\//);
  await expect(page.locator("body")).toContainText("Thank you");
  await expect(page.locator("body")).toContainText("Sales tax");
  await expect(page.locator("body")).toContainText("$2.48");
  await expect(page.locator("body")).toContainText("$32.48");
});

async function ensureCheckoutZones(): Promise<void> {
  const fs = await import("node:fs");
  const { request: playwrightRequest } = await import("@playwright/test");
  const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${process.env.E2E_PORT ?? 8787}`;
  const state = JSON.parse(fs.readFileSync("e2e/.auth/admin.json", "utf8")) as {
    cookies: Array<{ name: string; value: string }>;
  };
  const csrf = state.cookies.find((cookie) => cookie.name === "cb_csrf")?.value ?? "";
  const api = await playwrightRequest.newContext({
    baseURL,
    storageState: "e2e/.auth/admin.json",
    extraHTTPHeaders: { "X-CSRF-Token": csrf },
  });
  try {
    interface Zone { id: string; countries_json: string; is_default: number; rates: Array<{ name: string }> }
    const list = async (): Promise<Zone[]> =>
      ((await (await api.get("/api/admin/shipping")).json()) as { data: Zone[] }).data;
    const post = async (path: string, data: unknown): Promise<{ id?: string }> => {
      const response = await api.post(path, { data });
      expect(response.ok(), `${path}: ${await response.text()}`).toBeTruthy();
      return ((await response.json()) as { data?: { id?: string } }).data ?? {};
    };
    const addRate = (zoneId: string, name: string, price: string, position: number) =>
      post("/api/admin/shipping/rates", {
        zoneId, name, price, minOrder: "0", maxOrder: null, freeOver: null, isActive: true, position,
      });

    let zones = await list();
    // Unsupported countries must really be unsupported in this test.
    for (const zone of zones.filter((entry) => entry.is_default === 1)) {
      const removed = await api.delete(`/api/admin/shipping/zones/${zone.id}`);
      expect(removed.ok(), await removed.text()).toBeTruthy();
    }
    zones = await list();
    if (!zones.some((zone) => zone.countries_json.includes('"DE"'))) {
      const zone = await post("/api/admin/shipping/zones", {
        name: "Europe", countries: ["DE", "FR"], isDefault: false,
      });
      await addRate(zone.id!, "Standard", "0", 0);
      await addRate(zone.id!, "Express", "20.00", 1);
    }
    zones = await list();
    const usZone = zones.find((zone) => zone.countries_json.includes('"US"'));
    expect(usZone).toBeTruthy();
    if (!usZone!.rates.some((rate) => rate.name === "Express")) {
      await addRate(usZone!.id, "Express", "35.00", 1);
    }
  } finally {
    await api.dispose();
  }
}

test("checkout refreshes shipping and totals when the country changes", async ({ page }) => {
  const fixtures = loadFixtures();
  await ensureCheckoutZones();

  await page.goto(`/products/${fixtures.productSlug}`);
  await page.locator("[data-add-to-cart]:not([data-sticky-add-to-cart])").click();
  await expect(page.locator(".cc-cart-count").first()).toHaveText("1");

  await page.goto("/checkout");
  await page.locator('input[name="email"]').fill("refresh-buyer@example.com");
  await page.locator('input[name="name"]').fill("Refresh Buyer");
  await page.locator('input[name="line1"]').fill("1 Market Street");
  await page.locator('input[name="city"]').fill("Berlin");
  await page.locator('input[name="postalCode"]').fill("10115");

  // Initial render is the US estimate: $25 + $5 shipping + 8.25% tax.
  await expect(page.locator("[data-summary-shipping]")).toHaveText("$5.00");
  await expect(page.locator("[data-summary-total]")).toHaveText("$32.48");

  // Germany: Standard is free, tax follows the new shipping amount.
  await page.locator('select[name="country"]').selectOption("DE");
  await expect(page.locator("[data-shipping-options]")).toContainText("Free");
  await expect(page.locator("[data-summary-shipping]")).toHaveText("$0.00");
  await expect(page.locator("[data-summary-total]")).toHaveText("$27.06");
  await expect(page.locator('input[name="name"]')).toHaveValue("Refresh Buyer");
  await expect(page.locator('input[name="line1"]')).toHaveValue("1 Market Street");

  // Switching to Express updates shipping, tax and total together.
  await page.locator("[data-shipping-options] label", { hasText: "Express" }).click();
  await expect(page.locator("[data-summary-shipping]")).toHaveText("$20.00");
  await expect(page.locator("[data-summary-total]")).toHaveText("$48.71");

  // Unsupported country: clear message, no invented total, submit disabled.
  await page.locator('select[name="country"]').selectOption("CN");
  await expect(page.locator("[data-shipping-options]")).toContainText("We don't ship to this country yet");
  await expect(page.locator("[data-summary-shipping]")).toHaveText("—");
  await expect(page.locator("[data-summary-total]")).toHaveText("—");
  await expect(page.locator("[data-checkout-submit]")).toBeDisabled();
  await expect(page.locator('input[name="name"]')).toHaveValue("Refresh Buyer");

  // Rapid switching: a slow Germany response must not overwrite the
  // later United States selection.
  await page.route("**/api/checkout/summary*", async (route) => {
    if (route.request().url().includes("country=DE")) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await route.continue().catch(() => undefined);
  });
  await page.locator('select[name="country"]').selectOption("DE");
  await page.locator('select[name="country"]').selectOption("US");
  await expect(page.locator("[data-summary-shipping]")).toHaveText("$5.00");
  await expect(page.locator("[data-summary-total]")).toHaveText("$32.48");
  await page.waitForTimeout(700);
  await expect(page.locator("[data-summary-total]")).toHaveText("$32.48");
  await page.unroute("**/api/checkout/summary*");
});
