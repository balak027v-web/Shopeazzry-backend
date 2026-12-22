# ShopEazzy on Render Free with external PostgreSQL

Use the existing shopeazzy-api service. A diskless instance can run the locked API with a separate persistent PostgreSQL database. Check current free allowances, suspension, retention, backup and billing terms first. Sleeping services and databases can delay requests. This change creates no hosted database.

## Before replacing an instance

Confirm the Render repository, live revision and auto-deploy state. Restrict access to the old API if it still exposes orders. Preserve any authorized legacy records before changing settings or restarting. The old JSON store has no automatic migration. Keep the storefront disconnected until verified. Never put database URLs, dumps or customer data in the frontend, Git, logs or chat.

## One-time setup

1. Choose a dedicated PostgreSQL database in a suitable region, with a **direct or session-mode** connection reachable from Render. Transaction pooling is unsupported because each connection sets a private search path. Use a trusted TLS certificate. Keep the shopeazzy schema private, outside any publicly exposed data API. Use a separate migration role with schema creation permission.
2. In a trusted backend checkout use Node 24 and run `npm ci --omit=dev`. Provide the provider-issued connection URL through the secret environment variable `DATABASE_URL`. Use percent-encoded credentials and a database name. Only sslmode=require or verify-full and optional channel_binding are accepted as URL options. Certificate and hostname checks remain on. No database setup runs during build.
3. Choose **one** command for a fresh database without a shopeazzy schema.
   - For an empty store run `node postgres.js init`. This seeds the bundled inventory once.
   - To transfer an existing current SQLite store, stop writes, resolve all active holds, make and verify a SQLite-native backup as described in DEPLOYMENT.md, then run `node postgres.js import /absolute/path/to/backup.sqlite`. Use a standalone offline backup. Pending orders and active holds block import. All tables copy in one transaction with row-count checks. Review source and destination totals, owners and history privately before switching. Do not run init first.
4. Use a limited runtime role with schema USAGE, table SELECT, INSERT on customers, saved_addresses, window_identity and slot_config, UPDATE on slot_config and saved_addresses, DELETE on saved_addresses and sequence USAGE for saved address row IDs. Do not grant public access. Restrict network access where available.

## Render settings

- Backend main, repository root, one Node 24 instance. Build with `npm ci --omit=dev`, start with `npm run start:disabled`. Use health path `/api/health` and Render's PORT.
- Set NODE_ENV=production, CHECKOUT_MODE=disabled and secret DATABASE_URL for the initialized database. Remove ORDER_DB_PATH, REQUIRE_EXISTING_DB and payment secrets. Leave Firebase, PINs and windows unset until individually approved. Never substitute ephemeral SQLite. An invalid DATABASE_URL stops startup.
- Manually deploy the reviewed revision. Verify HTTPS health 200, products and categories, GET /api/checkout mode disabled, blocked private routes and persistence after restart. Review CORS before connecting the frontend. Follow DEPLOYMENT.md for optional verified Firebase identity. A missing schema, blocked IPv6-only endpoint, TLS error, missing permissions or suspended database can prevent startup.
- Supported here are inventory and price reads, PIN checks, configured window availability, verified accounts, address CRUD and owner-scoped order history. Existing test checkout, reservation writes, settlement, staff actions and dashboard editing remain SQLite-only and are blocked in this deployment. Do not enable payments.

## Recovery and local verification

Schedule encrypted off-site native PostgreSQL backups using provider tooling or pg_dump in custom format against a direct connection. Use protected connection settings, check retention and rehearse pg_restore into a separate empty database. Verify ownership, permissions, counts, inventory and health before cutover. Keep the original snapshot. Switching back to SQLite after new writes requires reconciliation.

Run `npm test`. The PostgreSQL integration test additionally requires SHOP_TEST_PG_SOCKET pointing at a private disposable local Unix socket with a fixture role allowed to create databases and PGPORT set if nonstandard. It creates and removes a randomly named test database. It never uses the hosted URL.
