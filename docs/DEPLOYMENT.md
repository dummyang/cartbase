# Deployment

## 1. Prerequisites

- A Cloudflare account on the **Free** plan.
- Node.js 24 recommended. Use the pnpm version pinned in `package.json`.
- Wrangler authenticated: `npx wrangler login`.
- Permission to create Workers and D1 resources. R2 is optional.

## 2. One-click deployment (Cloudflare button)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shuo-huge/cartbase)

Cloudflare clones the repository into your account, provisions the D1 database declared in `wrangler.jsonc`, then runs the build and deploy commands. R2 is optional. **You do not need to create or paste any secrets.**

The installer verifies the Worker, D1 binding, installation state and secret names before applying migrations. On first installation it creates `APP_MASTER_KEY` and a one-time `SETUP_TOKEN` together with the Worker. Keep the first **Setup link** private. The page asks for your administrator name, email and password. Set your currency before adding products, priced shipping rates or amount-based coupons.

## 3. CLI deployment

Choose an unused Worker name for a new independent store. Preview the target before creating it.

```bash
pnpm install
pnpm run deploy:cloudflare -- --new-store --name fashion --check
pnpm run deploy:cloudflare -- --new-store --name fashion
```

- `--check` and `--dry-run` show the Worker, database, R2 bindings and planned secret operations without applying changes.
- The new store gets a separate D1 and `wrangler.cartbase-fashion.jsonc`. Set up custom routing and additional bindings such as R2 in that file. The original shop retains its configuration.
- For subsequent updates use `--name fashion` alone. Omit `--name` for the primary store defined by `wrangler.jsonc`. Clear any `CARTBASE_NAME` override when targeting the primary store.
- `--skip-build` reuses an existing build. `--no-open` disables the automatic browser launch.

**Back up the configuration and private deployment state together.** Named stores use `.cartbase/deploy-fashion.json` and the primary store uses `.cartbase/deploy.json`. Keep a separate secure backup of the original master key. A deployment from another machine cannot retrieve secret values from Cloudflare. Replacing the master key invalidates sessions and makes previously encrypted payment credentials unreadable.

### Scheduled maintenance

The Worker runs every five minutes. It checks unpaid online orders after 60 minutes and releases stock and coupons only if the order is still eligible and pending provider sessions can be closed safely. It leaves manual payments alone. Unknown provider states are retried later. A late payment for a cancelled order appears in Admin → Orders for manual reconciliation. If email is enabled and the store contact address is configured, CartBase queues a merchant alert. Verify the capture with the payment provider before deciding on fulfilment or a refund.

Each run checks up to 16 overdue orders, stops early when the D1 request budget runs low and dispatches up to five due emails with retry backoff. Monitor pending payments and the email queue during busy periods.

No separate cron service, queue, or paid plan is required. Deploying the Worker with `wrangler deploy`
registers or updates the trigger.

### What “one-time setup link” means

The deployment log prints a private URL such as `https://<worker>/setup?token=<one-time-token>`. Open that link directly. CartBase fills the hidden setup token automatically, so the installer only enters the administrator name, email and password. The token is never displayed as a separate field.

Creating the first owner permanently closes setup. Redeploying an uninstalled store preserves the existing token. To replace a lost link, add `--refresh-setup-token` to that store's deployment command once, then remove it.

## 4. Local development

For local development, `pnpm run dev` creates local-only `.dev.vars` values automatically. The generated file is gitignored and is never uploaded to GitHub.

## 5. Custom domain

1. Cloudflare Dashboard → Workers & Pages → your Worker → **Settings → Domains & Routes**.
2. **Add custom domain**, choose a zone in the same account, and confirm.
3. Cloudflare creates the DNS record and certificate.

Update payment provider webhook URLs and the store’s canonical URLs after the domain is active.

## 5.1 Documentation site

The public manual in `apps/docs` is an Astro Starlight static site. Deploy it as a separate
Cloudflare project, never inside the store Worker.

```bash
DOCS_SITE_URL=https://docs.example.com pnpm docs:deploy
```

This builds `apps/docs/dist` and deploys the static-assets Worker defined by `wrangler.docs.jsonc`
(`cartbase-docs`). Alternatively, connect the repository to Cloudflare Pages with:

- Build command: `pnpm --filter @cartbase/docs build`
- Output directory: `apps/docs/dist`

Set `DOCS_SITE_URL` in CI when using a custom domain so canonical URLs and the sitemap are correct.

## 6. Updating

```bash
git pull
pnpm install
# Append --name fashion to both commands for the named store above.
pnpm run deploy:cloudflare -- --check
pnpm run deploy:cloudflare
```

Back up D1 first. Verify the account, database ID and secret permissions if the check fails. Restore any missing master key from backup. The script preserves existing bindings and applies remote migrations before publishing the Worker.

Migration `0012_commerce_integrity.sql` is required by this Worker. It recalculates customer spending from payments minus refunds in the store currency and retains separate order currencies. It cannot reconstruct missing historical variant details or correct earlier stock discrepancies. Reconcile affected orders and inventory against your own records.

## 7. Backup

```bash
# Database
npx wrangler d1 export DB --remote --output backup-YYYYMMDD.sql
```

For a named store, append `--config wrangler.cartbase-fashion.jsonc` to both export and restore commands. Verify the target before restoring. Securely back up the matching private state file separately.

## 8. Restore

```bash
npx wrangler d1 execute DB --remote --file backup-YYYYMMDD.sql
```

R2 is optional. If you enable it later, back up and restore its objects separately.

Email notifications are also optional and disabled by default. The Resend backend only needs an
API key entered in **Admin → Emails**. The Cloudflare Email Workers backend additionally requires
Email Routing on your domain and an `EMAIL` `send_email` binding in `wrangler.jsonc`:

```jsonc
"send_email": [{ "name": "EMAIL" }]
```

Without either configuration, orders still work and the outbox remains empty.

## 9. Multiple independent stores

Each deployment should use distinct resource names, e.g.:
- Worker `cartbase-fashion`
- D1 `cartbase-fashion`

R2 can be added later for direct file uploads; alternatively configure a public GitHub repository and
PAT in **Settings → Media storage** to upload through jsDelivr. Never point two stores at the same D1
database in the default deployment model.

## 10. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Admin shows “UI has not been built” | Run `pnpm build` before `wrangler dev`/deploy |
| Setup page says to open the deployment link | Use the private setup URL printed by the first successful deployment log |
| Setup returns “already installed” | The store has an owner; use `/admin` |
| Cannot find the site URL after one-click deploy | Open **Workers & Pages → your project → Visit**, or check the latest **Build logs** for the `Website / 网站` line. The Cloudflare build runs remotely and cannot open your browser |
| Lost the one-time setup link | Check the first deployment log or use `--refresh-setup-token` once before creating the administrator |
| `wrangler` says not authenticated | `npx wrangler login` |
| Deployment fails on missing `database_id` | Verify the target account and restore its DB binding. To create an independent store use `--new-store --name <unused-name>` |
| Webhook signature failures | Verify the exact webhook secret and endpoint URL; Stripe requires the raw body |
| Image upload unavailable | Configure R2 (`MEDIA` binding) or jsDelivr in **Settings → Media storage**. External HTTPS URLs remain available as an advanced option |
| Email queue stays empty | Enable the Email Notifications plugin and save a From address plus a Resend key or the `EMAIL` binding |
| Email shows “binding is not configured” | Add the `send_email` binding and redeploy, or switch the backend to Resend |
| Old asset hashes after deploy | Assets are rebuilt by the script; ensure `dist/` is regenerated |
