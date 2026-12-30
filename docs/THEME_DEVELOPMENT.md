# Theme Development

Themes are bundled at build time. The admin can activate a bundled theme and change its design
tokens; it cannot upload or execute theme JavaScript at runtime.

## 1. Layout

```
themes/example/
  theme.json        legacy metadata copy (not loaded at runtime)
  package.json
  src/index.ts      runtime ThemeDefinition, including manifest.previewImage
```

`themes/*/src/index.ts` is the authoritative manifest. `theme.json` is kept for documentation and
tooling and is not imported by the Worker. Update both when changing preview metadata.

Preview images are cropped from one 4×2 WebP atlas at
`apps/storefront/public/themes/theme-previews-atlas.webp`; `apps/admin/src/admin.css` uses
`background-position` per theme id. The admin opens a full-size modal with the same atlas tile.

## 2. ThemeDefinition

```ts
interface ThemeDefinition {
  manifest: ThemeManifest;
  css: string;
  renderHome(ctx, data): string;
  renderProduct(ctx, data): string;
  renderCollection(ctx, data): string;
  renderCart(ctx, data): string;
  renderCheckout(ctx, data): string;
  renderContent(ctx, data): string;
  renderNotFound?(ctx): string;
}
```

All methods return body HTML. Core’s `renderDocument` adds `<head>` metadata, JSON-LD, token CSS,
theme CSS and the hashed script/stylesheet.

## 3. Use the Theme Kit (recommended)

`createTheme` in `@cartbase/theme-sdk` provides a complete accessible storefront with structural
variants:

```ts
import { createTheme, type ThemeManifest } from "@cartbase/theme-sdk";

export const theme = createTheme({
  manifest,
  css: ".tk-brand { letter-spacing: .2em; }",
  header: "centered",      // split | centered | minimal
  hero: "offset",          // full | split | offset | minimal | stacked
  card: "tall",            // tall | portrait | wide | minimal | overlay
  columns: 3,              // 2 | 3 | 4
  productLayout: "editorial", // split | stacked | editorial
  collectionLayout: "sidebar", // toolbar | sidebar | editorial
  footer: "statement",     // columns | minimal | statement
});
```

The kit exposes CSS variables (`--tk-bg`, `--tk-text`, `--tk-accent`, `--tk-font`,
`--tk-heading-font`, `--tk-radius`, `--tk-container`, …). Theme CSS overrides them and adds
brand-specific rules; structural differences come from the variants above, not only colour swaps.

### Responsive storefront baseline

Every theme created with `createTheme` receives the shared responsive layer before its own CSS.
The Default theme has the equivalent baseline in its own stylesheet. Theme-specific CSS should
refine the brand at each breakpoint rather than reimplement the core layout.

The shared baseline includes:
- accessible skip link and a touch-sized mobile navigation drawer;
- compact mobile header that preserves the brand, menu and cart entry points;
- two-column mobile product grids, horizontally scrollable collection chips and touch-friendly
  filter/search controls;
- responsive product galleries with selectable thumbnails and swipeable thumbnail rails;
- a sticky mobile add-to-cart bar after the primary product CTA scrolls out of view;
- a sticky mobile checkout action on non-empty carts;
- safe-area insets, visible keyboard focus, reduced-motion support and 44–52px primary controls.

Keep desktop and mobile navigation labels identical, use semantic buttons for gallery controls,
and avoid fixed-width content that can cause horizontal overflow at 320px.

## 4. Design tokens

Manifest tokens are editable in the admin and emitted as `--t-<key>` on `:root` (values are
sanitised, no `;{}<>`). Token types: `color`, `font`, `length`, `number`, `select`.

## 5. Supported blocks

The page builder’s block types: announcement bar, hero, image banner, product grid, featured
collection, category grid, image with text, rich text, video embed, testimonials, FAQ, trust badges,
logo list, newsletter, spacer, divider, custom HTML.

Each block reads `section.settings`:
- text/URLs are escaped;
- rich text / custom HTML pass through the allow-list sanitiser;
- video embeds accept only YouTube/Vimeo URLs;
- presentation settings are applied by `frameSection` (allow-listed colours, numeric spacing,
  alignment, max-width, font).

## 6. Register a theme

1. Add the package dependency to `apps/worker`.
2. Import and `register(...)` it in `apps/worker/src/theme-registry.ts`.
3. Rebuild/deploy.
4. The dark “not in build” badges disappear; the theme can be activated.

Theme rows are upserted from bundled definitions when the admin opens the Themes screen.

## 7. Adding a block

1. Extend `BLOCK_TYPES` in `packages/theme-sdk/src/manifest.ts`.
2. Add a renderer in the kit and in the default theme.
3. Add the field schema to `apps/admin/src/editor/blocks.ts`.
4. Page JSON remains validated by `packages/core/src/pages.ts`.

## 8. Bundled themes

1. **Default** — warm editorial, offset hero, serif headings.
2. **Fashion** — oversized uppercase type, hairline rules, offset imagery, statement footer.
3. **Beauty** — blush palette, centred header, rounded imagery, split hero.
4. **Electronics** — dark technical, cyan accents, condensed uppercase, image-overlay-free minimal
   cards, sidebar filters.
5. **Jewelry** — ivory and gold, centred wordmark, full-bleed hero, editorial product page.
6. **Home** — warm natural palette, stacked story hero, wide cards.
7. **Sports** — black/safety-yellow, condensed uppercase, overlay cards, thick rules, statement footer.
8. **Single Product** — minimal monochrome, type-only hero, square imagery, narrow measure.

The Vitest suite activates several themes and verifies distinct markup plus unchanged catalog data
after switching. Playwright covers the theme gallery preview modal and the responsive admin layout.

## 9. Checkout refresh hooks

The checkout form is server-rendered, and the storefront script progressively
enhances it: changing the country, state or shipping method refreshes the
shipping options, tax and totals from `GET /api/checkout/summary` without a
page reload. Custom `renderCheckout` implementations must keep these hooks
(the default theme and the theme kit already emit them):

- `<form data-checkout-form data-checkout-item-count="N">` — N is the total
  item quantity; if the cart changes in another tab the page reloads instead
  of showing totals that no longer match the rendered lines.
- The shipping radio container carries `data-shipping-options` and
  `data-shipping-radio-class="<radio label class>"`. Options are rebuilt with
  DOM APIs from the API response (`name="shippingRateId"`, `required`, the
  selected rate checked). When the country has no shipping options the
  container shows “We don't ship to this country yet. Please choose another
  country.” — render the same message server-side when `shippingRates` is
  empty so the no-JS path is covered too.
- `<p data-checkout-status aria-live="polite" hidden>` next to the shipping
  options announces “Updating shipping and taxes…” and refresh failures.
- The submit button carries `data-checkout-submit`; the script disables it on
  load if no shipping options are rendered, while a refresh is in flight, and
  while the selected country is unsupported. Leave it enabled in the server
  HTML so visitors without JavaScript can still switch to a supported country
  and submit.
- Summary rows carry `data-summary-row`, a `data-summary-label` span and a
  value span named `data-summary-subtotal`, `data-summary-discount`,
  `data-summary-shipping`, `data-summary-tax` or `data-summary-total`.
  Discount and tax rows are always rendered and toggled with `hidden`
  (add a `[hidden] { display: none; }` rule if the row uses flex layout).
  Tax visibility matches the server render: tax-inclusive stores always
  show the row (“Included in prices” when the extracted tax is zero),
  otherwise it shows only when tax is greater than zero. Unsupported
  countries show “—” for shipping and total rather than a partial total.

Amounts are always calculated by the server; themes and scripts only render
the formatted strings the API returns. Without JavaScript the form keeps the
server-rendered values and shipping/tax are re-validated on submit.
