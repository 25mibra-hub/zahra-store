# ZAHRA store: live snapshot, 2026-12-10

A copy of the version that serves https://zahra-store.t9qk1b.workers.dev/ on 10 December 2026, taken after the control panel at /admin was added.

## The deployment that is live
- Cloudflare version 8c72957f-42ce-458b-8d04-bb2705dd5f25 (version number 70), deployment 417dd46d-9f3f-436b-8fb1-dc41fc9587d5, deployed 2026-12-10 at 04:07:07 UTC (06:07 Cairo).
- The script Cloudflare actually runs for that version is in `_backup-notes/deployed-worker-8c72957f.js`: 32,884 bytes, sha256 93faee342d5871d51ba0ed492213b49ac594902ec63716b0c0d10de8bcbe8557.
- Building this directory reproduces it byte for byte. Checked on 10 December 2026: `npx wrangler@4.172.1 deploy --dry-run --outdir dist` gives a `dist/worker.js` with that same sha256, identical to the deployed script.
- All 175 deploy files match `_backup-notes/MANIFEST-sha256.txt`, which lists sha256 and size for each one.

## What is the deploy, and what is a note
The deploy is the 175 files in the manifest: index.html, admin.html, admin.js, worker.js, wrangler.toml, robots.txt, sitemap.xml, reviews.json, .assetsignore, the logo, 155 photos and the small stock/ sub-app.
`RESTORE-README.md` and `_backup-notes/` are notes, not part of the deploy. Delete them before deploying if you want the directory to be exactly what was uploaded.

## How to put it back
Run `npx wrangler@4.172.1 deploy` in this directory, with `CLOUDFLARE_API_TOKEN` (a token that can edit Workers Scripts and Workers KV on the account) and `CLOUDFLARE_ACCOUNT_ID` set. wrangler.toml already names the worker, the assets directory and the KV ids.

A git push is not a restore. Git builds are disconnected and the Cloudflare GitHub app is uninstalled. The repository github.com/25mibra-hub/zahra-store is also still at commit a52d6e2, which is before the control panel, so restoring from the repo would bring back the older site.

## Bindings
- `ASSETS`: this directory, `run_worker_first = true`
- `ORDERS` KV: dab5f4bf412640da9bbb94ce9a0f67df (order records)
- `STATS` KV: 232f099472564d5ea6dc9c2c1bc14bf3 (private visit counter)

## Secrets (names only, values are not in this zip)
- `ORDER_KEY`: opens the orders CSV and the stats page
- `ADMIN_KEY`: the control panel login at /admin
- `TURNSTILE_SECRET`: the Turnstile check on the order form

Set all three again after a restore (`npx wrangler secret put <NAME>`). Without them the CSV, the panel and the captcha stop working.

## The catalog
The storefront today serves the catalog built into index.html. The KV key `c:catalog:v1` does not exist, because no product edit has ever been saved from the panel, so restoring the code also restores today's products.
`_backup-notes/catalog-live-builtin.json` is a reference copy of that catalog: 10 categories, 81 products, with prices, photos, details and descriptions. Do not write it into `c:catalog:v1`; creating that key would switch the storefront onto a KV catalog.

## What is not in the zip
- Order records: they live in the ORDERS namespace as data, not as code.
- Secret values: only the names above are recorded.
