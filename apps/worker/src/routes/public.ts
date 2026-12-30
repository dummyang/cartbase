import {
  addCartItem,
  applyCouponToCart,
  cartItemCount,
  findCartByToken,
  getOrCreateCart,
  getShippingOptions,
  loadCart,
  removeCartItem,
  resolveTaxRate,
  subscribeToNewsletter,
  updateCartItem,
} from "@cartbase/core";
import { formatMoney, HttpError, nowIso } from "@cartbase/shared";
import { getAdminI18nState } from "@cartbase/plugin-admin-i18n";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppContext } from "../env";
import {
  cartTokenFromRequest,
  db,
  jsonError,
  readJson,
  setCartCookie,
} from "../lib";

export const publicRoutes = new Hono<AppContext>();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, "invalid_input", result.error.issues[0]?.message ?? "Invalid input.", result.error.issues);
  }
  return result.data;
}

function handleError(c: Context<AppContext>, error: unknown) {
  if (error instanceof HttpError) {
    return jsonError(c, error.status, error.code, error.message, error.details);
  }
  console.error(JSON.stringify({ level: "error", message: error instanceof Error ? error.message : String(error) }));
  return jsonError(c, 500, "internal_error", "Something went wrong. Please try again.");
}

async function storeCurrency(c: Context<AppContext>): Promise<string> {
  const row = await db(c).first<{ value: string }>("SELECT value FROM store_settings WHERE key = 'store.currency'");
  return (row?.value || c.env.STORE_CURRENCY || "USD").toUpperCase();
}

const addItemSchema = z.object({
  productId: z.string().min(1).max(120),
  variantId: z.string().max(120).nullable().optional(),
  quantity: z.coerce.number().int().min(1).max(9999).default(1),
});

const quantitySchema = z.object({
  quantity: z.coerce.number().int().min(0).max(9999),
});

const couponSchema = z.object({
  code: z.string().trim().max(60),
});

const newsletterSchema = z.object({
  email: z.string().trim().max(254),
});

const checkoutSummarySchema = z.object({
  country: z.string().trim().length(2).regex(/^[A-Za-z]{2}$/).transform((value) => value.toUpperCase()),
  state: z.string().trim().max(120).optional().default(""),
  shippingRateId: z.string().trim().max(120).optional().default(""),
});

async function currentCart(c: Context<AppContext>) {
  const currency = await storeCurrency(c);
  const { cart, newToken } = await getOrCreateCart(db(c), cartTokenFromRequest(c.req.raw), currency);
  return { cart, newToken };
}

/**
 * Public, read-only admin language pack. Needed before sign-in so the login
 * and setup screens can be shown in the configured default language. The
 * payload contains UI strings only — never settings or secrets.
 */
publicRoutes.get("/i18n", async (c) => {
  try {
    const state = await getAdminI18nState(db(c));
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, ...state });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.get("/cart", async (c) => {
  try {
    const { cart, newToken } = await currentCart(c);
    const view = await loadCart(db(c), cart);
    if (newToken) setCartCookie(c, newToken);
    return c.json({ ok: true, cart: view });
  } catch (error) {
    return handleError(c, error);
  }
});

/**
 * Read-only checkout summary for the shopper's own cart. Lets the checkout
 * page refresh shipping options, tax and totals when the country, state or
 * shipping method changes, instead of showing the values rendered for the
 * default country. All amounts are calculated here (loadCart /
 * getShippingOptions); the client only renders text. No personal data is
 * accepted or returned — country and state only.
 */
publicRoutes.get("/checkout/summary", async (c) => {
  try {
    const query = parse(checkoutSummarySchema, {
      country: c.req.query("country") ?? "",
      state: c.req.query("state") ?? "",
      shippingRateId: c.req.query("shippingRateId") ?? "",
    });
    const database = db(c);
    const storeCurr = await storeCurrency(c);
    const existingCart = await findCartByToken(database, cartTokenFromRequest(c.req.raw));
    const isStaleEmptyCart = existingCart !== null &&
      existingCart.currency !== storeCurr &&
      existingCart.checkout_order_id === null &&
      (await cartItemCount(database, existingCart.id)) === 0;
    let view: {
      currency: string;
      itemCount: number;
      subtotalCents: number;
      discountCents: number;
      shippingCents: number;
      taxCents: number;
      taxName: string | null;
      taxIncluded: boolean;
      totalCents: number;
    };
    if (existingCart && !isStaleEmptyCart) {
      // loadCart keeps the requested rate when it is still offered for this
      // country and falls back to the first option otherwise, so a country
      // change never errors mid-checkout. Resolve the same selection here to
      // report it back to the client.
      view = await loadCart(database, existingCart, {
        country: query.country,
        region: query.state,
        shippingRateId: query.shippingRateId || null,
      });
    } else {
      // Stay strictly read-only: never create or mutate a cart row on GET when
      // the request has no active cart.
      const taxRate = await resolveTaxRate(database, query.country, query.state);
      view = {
        currency: storeCurr,
        itemCount: 0,
        subtotalCents: 0,
        discountCents: 0,
        shippingCents: 0,
        taxCents: 0,
        taxName: taxRate.rateBps > 0 ? taxRate.name : null,
        taxIncluded: taxRate.included,
        totalCents: 0,
      };
    }
    const options = await getShippingOptions(database, query.country, view.subtotalCents);
    const selected = options.find((option) => option.id === query.shippingRateId) ?? options[0] ?? null;
    const shippingAvailable = options.length > 0;
    const currency = view.currency;
    const taxLabel = view.taxIncluded
      ? view.taxCents > 0
        ? `${view.taxName ?? "Tax"} (included)`
        : "Tax"
      : view.taxName ?? "Tax";
    const taxValue = view.taxIncluded && view.taxCents === 0
      ? "Included in prices"
      : formatMoney(view.taxCents, currency);
    c.header("Cache-Control", "no-store");
    return c.json({
      ok: true,
      shippingAvailable,
      selectedShippingRateId: selected?.id ?? null,
      shippingRates: options.map((option) => ({
        id: option.id,
        name: option.name,
        priceCents: option.priceCents,
        formattedPrice: option.priceCents === 0 ? "Free" : formatMoney(option.priceCents, currency),
      })),
      itemCount: view.itemCount,
      summary: {
        currency,
        subtotalCents: view.subtotalCents,
        discountCents: view.discountCents,
        shippingCents: shippingAvailable ? view.shippingCents : null,
        taxCents: view.taxCents,
        taxName: view.taxName,
        taxIncluded: view.taxIncluded,
        taxLabel,
        taxValue,
        totalCents: shippingAvailable ? view.totalCents : null,
        formatted: {
          subtotal: formatMoney(view.subtotalCents, currency),
          discount: formatMoney(view.discountCents, currency),
          shipping: shippingAvailable ? formatMoney(view.shippingCents, currency) : null,
          tax: taxValue,
          total: shippingAvailable ? formatMoney(view.totalCents, currency) : null,
        },
      },
    });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.post("/cart/items", async (c) => {
  try {
    const body = parse(addItemSchema, await readJson(c));
    const { cart, newToken } = await currentCart(c);
    await addCartItem(db(c), cart, {
      productId: body.productId,
      variantId: body.variantId ?? null,
      quantity: body.quantity,
    });
    const view = await loadCart(db(c), cart);
    if (newToken) setCartCookie(c, newToken);
    return c.json({ ok: true, cart: view });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.patch("/cart/items/:itemId", async (c) => {
  try {
    const body = parse(quantitySchema, await readJson(c));
    const { cart } = await currentCart(c);
    await updateCartItem(db(c), cart, c.req.param("itemId"), body.quantity);
    const view = await loadCart(db(c), cart);
    return c.json({ ok: true, cart: view });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.delete("/cart/items/:itemId", async (c) => {
  try {
    const { cart } = await currentCart(c);
    await removeCartItem(db(c), cart, c.req.param("itemId"));
    const view = await loadCart(db(c), cart);
    return c.json({ ok: true, cart: view });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.post("/cart/coupon", async (c) => {
  try {
    const body = parse(couponSchema, await readJson(c));
    const { cart } = await currentCart(c);
    await applyCouponToCart(db(c), cart, body.code || null);
    const view = await loadCart(db(c), cart);
    return c.json({ ok: true, cart: view });
  } catch (error) {
    return handleError(c, error);
  }
});

publicRoutes.post("/newsletter", async (c) => {
  try {
    const body = parse(newsletterSchema, await readJson(c));
    const result = await subscribeToNewsletter(db(c), body.email, c.req.path);
    return c.json({ ok: true, subscribed: true, created: result.created, time: nowIso() });
  } catch (error) {
    return handleError(c, error);
  }
});
