---
title: CLI deploy
description: Deploy CartBase entirely from your local command line, with the setup page opened automatically when deployment finishes.
---

If you want the store/setup page to **open automatically** after deployment, CLI deployment is recommended.

```bash
git clone https://github.com/shuo-huge/cartbase.git
cd cartbase
pnpm install
pnpm run deploy:cloudflare -- --new-store --name my-store --check
pnpm run deploy:cloudflare -- --new-store --name my-store
```

Use Node.js 24 and choose an unused Worker name. The first command checks the account and previews resource and secret operations without changing anything. The second builds the storefront and admin, creates a separate D1 database, applies migrations and deploys the Worker with new secrets.

The new configuration is `wrangler.cartbase-my-store.jsonc`. Back it up along with the private `.cartbase/deploy-my-store.json`. Custom routes, R2 buckets and other bindings must be set up separately for the new store.

## Updating a store

```bash
pnpm run deploy:cloudflare -- --name my-store --check
pnpm run deploy:cloudflare -- --name my-store --no-open
```

For the primary store configured by `wrangler.jsonc`, omit `--name`. Existing Worker secrets and custom bindings are preserved. Check the account and database ID if the script stops. Restore a missing master key from the original backup. Replacing it would prevent the store from reading existing encrypted payment settings.

The installer keeps the original setup link until the first administrator is created. Use `--refresh-setup-token` only to replace a lost link on an uninstalled store.

## Manual login

If the script reports that you are not signed in:

```bash
npx wrangler login
```

Sign in, then run the deployment command again.

## Differences from one-click deploy

| | One-click deploy button | CLI |
|---|---|---|
| Runs on | Cloudflare's infrastructure | Your computer |
| Opens a browser automatically | No | Yes |
| Requires local Node/pnpm | No | Yes |
| Best for | Getting online quickly | Automatic opening, custom names and repeated deployments |
