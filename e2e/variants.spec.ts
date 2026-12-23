import { expect, test } from "@playwright/test";

test("preserves option details and buys the selected in-stock variant", async ({ page }) => {
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === "cb_csrf")?.value;
  const response = await page.request.post("/api/admin/products", {
    headers: { "X-CSRF-Token": csrf! },
    data: {
      name: "Variant Shirt", slug: "e2e-variant-shirt", type: "variable", status: "active",
      stock: 0, manageStock: true, price: "20.00",
      variants: [
        { title: "White / M", stock: 0, price: "21.00" },
        { title: "Navy / L", stock: 4, price: "30.00" },
        { title: "Black / XL", sku: "BL-XL", stock: 2, price: "36.00", compareAtPrice: "42.00", options: { Size: "XL" } },
      ],
    },
  });
  expect(response.status()).toBe(201);
  const { data } = await response.json();
  await page.goto(`/admin/products/${data.id}`);
  await expect(page.locator(".variant-row")).toHaveCount(3);
  await page.getByRole("button", { name: "Save product" }).click();
  await expect(page.locator(".toast").last()).toContainText("Product saved.");
  const saved = await (await page.request.get(`/api/admin/products/${data.id}`)).json();
  const variant = saved.data.variants[2];
  expect(JSON.parse(variant.options_json)).toEqual({ Size: "XL" });
  expect(variant.compare_at_price_cents).toBe(4200);

  await page.goto("/products/e2e-variant-shirt");
  const select = page.locator("[data-variant-select]");
  await expect(select.locator("option").first()).toBeDisabled();
  await expect(select).toHaveValue(saved.data.variants[1].id);
  await expect(page.locator("[data-variant-price]")).toHaveText(["$30.00", "$30.00"]);
  await expect(page.locator("[data-add-to-cart]").first()).toBeEnabled();
  await page.locator("[data-quantity-input]").fill("4");
  await page.setViewportSize({ width: 390, height: 844 });
  await select.selectOption(variant.id);
  await expect(page.locator("[data-variant-price]")).toHaveText(["$36.00", "$36.00"]);
  await expect(page.locator("[data-variant-compare]")).toHaveText("$42.00");
  await expect(page.locator("[data-quantity-input]")).toHaveValue("2");
  await expect(page.locator("[data-sticky-add-to-cart]")).toBeEnabled();
  await page.locator("[data-add-to-cart]").first().click();
  await expect(page.locator("[data-cart-message]")).toContainText("Added to cart");
  await page.goto("/cart");
  await expect(page.locator("body")).toContainText("Black / XL");
  await expect(page.locator("body")).toContainText("$72.00");
});
