# ShopEazzy full backend with checkout disabled

These instructions target the existing shopeazzy-api Render web service in Singapore after review and approval. The storefront ships with a blank HOSTED_API_ORIGIN and Firebase disabled.

For Render Free with external PostgreSQL follow [POSTGRES.md](POSTGRES.md). The disk and backup instructions below cover SQLite only.

## Before changing the service

1. Verify the live commit, auto-deploy policy, public hostname, recent logs, runtime and plan in Render. The reported live revision 97c03bc includes unauthenticated order creation and reads and a Stripe checkout route. Do not direct shoppers to it. Restrict ingress and arrange a maintenance window with the service owner. Avoid retrieving customer records to test the issue.
2. Before any restart, resize or redeploy, establish whether the old instance has records requiring authorized preservation. Its data/orders.json may be ephemeral. Never commit or expose that file. The new service does not import it. Resolve retention or migration separately. A platform change can replace the old instance.
3. Control automatic deployment before a future push. Confirm the paid instance and persistent disk cost, backup destination, region, retention, access and downtime before approval. Do not fall back to an ephemeral absolute path. These disk requirements apply to SQLite. For the checkout-disabled service on a diskless plan see POSTGRES.md.
4. Use one instance and one Node process with a dedicated local SQLite-compatible persistent volume. No cluster, replicas, shared network filesystem or autoscaling. Account for disk-related deployment downtime. Size for the database, journals, backup staging, free space and recovery copies. Never mount over the repository or data/products.json.

## SQLite Render settings

| Field | Value |
| --- | --- |
| Repository and branch | balak027v-web/Shopeazzry-backend, main after reviewed changes |
| Root | Repository root |
| Runtime | Native Node.js 24 LTS on Linux. Tested with 24.22.3. Use a supported patched 24.x release and confirm node:sqlite is available |
| Build | npm ci --omit=dev |
| Start | npm run start:disabled |
| Direct equivalent | node server.js --checkout-disabled |
| Bind | 0.0.0.0 on Render's injected PORT. Do not hardcode an external port |
| Health check | GET /api/health |
| Example persistent mount | /var/data |
| NODE_VERSION | 24.22.3 for exact test parity if available, otherwise select a supported patched 24.x version and retest |
| NODE_ENV | production |
| CHECKOUT_MODE | disabled |
| ORDER_DB_PATH | /var/data/shopeazzy.sqlite on the verified mount |
| REQUIRE_EXISTING_DB | Omit for an approved first empty initialization only. Set to 1 after validating the first database and for restores |
| HOLD_MINUTES | Omit to retain the 30-minute test default |
| DELIVERY_PINCODES and DELIVERY_WINDOWS | Leave unset until coverage and capacity are approved |
| Payment secrets and redirect overrides | Leave unset. The locked entry rejects Stripe secrets and skips dotenv |

Run the server only at runtime. The mounted disk must be attached and the parent directory writable then. Startup initializes the schema, seeds inventory once from the tracked catalog, maintains booking configuration and recovers expired holds. Never point an experiment at an existing production file. Opening a database can change it. Missing window settings disable new bookings and change the database configuration revision. Use a dedicated database. Absolute-path validation alone cannot prove durability.

The locked entry uses the full application and persistent SQLite state. It limits public routes before parsing request bodies. It is not an in-memory catalog server. Do not substitute the normal sandbox command for the locked command. Never set checkout to a test or payment mode on the public service.

## Exposure and verification

- Use Render-managed HTTPS with a valid certificate on the verified hostname. Terminate TLS at the platform and forward HTTP only internally to PORT. Redirect HTTP to HTTPS at the edge. Add rate limits and request size limits, avoid logging bodies, cookies, authorization headers, retry keys, personal data or private references. Confirm limits and log retention with the host. CORS is a browser policy, not access control.
- Public GET/HEAD routes are /api/health, /api/products, /api/products/:numericId, /api/categories and /api/checkout. The catalog includes prices and available quantities. Review that data for public release. The frontend renders trusted product fields as HTML, so keep the tracked catalog reviewed and disallow untrusted edits.
- POST /api/serviceability and /api/delivery-slots accept PIN inquiries. Both should remain unconfigured until approved. Missing configuration returns 503 for syntactically valid PINs. Invalid input returns 400. If no PIN collection is approved, block these routes at ingress and keep the frontend disconnected. OPTIONS is available for preflight. Production CORS permits https://shopeazzy.com and https://www.shopeazzy.com without credentials.
- With FIREBASE_PROJECT_ID unset, checkout, quotes, payment sessions, webhooks, accounts, history, operations, support requests and simulations cannot be used through the locked entry. No real authentication, payments, refunds, courier dispatch or ETA provider is configured.
- Verify the exact release and mount in Render. Require HTTP 200 with status ok at /api/health and mode disabled at /api/checkout. Health requires a readable, nonempty inventory and returns 503 when unavailable. It does not verify future writes, disk durability, backups or business readiness. Verify approved catalog responses, CORS and rejection of private routes using no customer input. Monitor uptime, restarts, lock errors, volume capacity, backup age and failed checks.
- Verify persistence after restart and replacement using a private rehearsal database on the mounted volume. Check the backup and perform an isolated restore before opening traffic. If checks fail, keep traffic restricted. Do not roll back to the legacy open order routes.
- Only after approval and a successful HTTPS check should a separate frontend change set HOSTED_API_ORIGIN in Shopeazzry/index.html to the exact HTTPS origin without /api, credentials, path or query parameters. Review disabled-state messaging first. The current frontend can suggest a PIN check even with coverage unavailable. Pushing frontend main can automatically publish GitHub Pages.

## SQLite backup and recovery

Use an authorized operator process with access to the mounted file, outside the HTTP API. A separate worker without the disk cannot back it up. Plan how to run and monitor backups on the disk-owning instance. No scheduler or remote backup is configured. Set recovery point and time targets, frequency, retention, encryption, access controls and restore-test cadence before storing data. Back up before every migration or deployment that changes state.

The bundled maintenance CLI uses node:sqlite online backup, checks integrity, foreign keys and required tables, then publishes a closed standalone file with restrictive permissions. Use absolute paths, a private existing destination directory, a new .sqlite filename per run and a filesystem supporting hard links. It reads ORDER_DB_PATH directly from the process environment. It never replaces an existing target.

Example for a future approved run on the host with the configured ORDER_DB_PATH:

```sh
set -eu
umask 077
backup_file="/var/data/shop-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
node sqlite-maintenance.js backup "$backup_file"
node sqlite-maintenance.js verify "$backup_file"
sha256sum "$backup_file"
```

Transfer only a successful verified backup to an approved encrypted independent store. Preserve and verify the checksum separately. Protect the database as sensitive, including order snapshots and any pending sandbox redirect URLs. Alert on errors. Remove staging copies only under the approved retention policy. A copy on the same volume is staging only. Never depend on Render disk snapshots as database recovery or copy a running SQLite main file without its journal state. Archive the matching code revision and nonsecret configuration separately.

For recovery isolate traffic, stop writers and preserve the existing database plus any sidecars. Retrieve a verified backup and validate its checksum. Run the following on a private recovery host or in an approved maintenance context with the volume attached. Use a fresh target, never an in-use file.

```sh
node sqlite-maintenance.js verify /private/recovered.sqlite
node sqlite-maintenance.js restore /private/recovered.sqlite /var/data/restored.sqlite
node sqlite-maintenance.js verify /var/data/restored.sqlite
```

Point ORDER_DB_PATH at the restored file with REQUIRE_EXISTING_DB=1. Start the matching locked version in isolation. Check schema, expected inventory, counts, ownership and reservation consistency, without printing personal data. Startup can expire old holds. Reconcile changes since the backup before restoring public traffic. Retain the previous file for rollback. An older schema needs its matching version and a rehearsed migration. Never switch to an empty store to hide a recovery failure.

## Local checks

Run npm ci --omit=dev and npm test from this repository. deployment.test.js uses temporary files and checks startup rejection, CORS, disabled routes, database health, clean shutdown, a concurrent uncommitted write, native backup, corrupt backup rejection and restoration. Use the two existing browser tests in README.md for isolated sandbox regressions. These checks do not validate Render, TLS, remote backup storage or a real disk attachment.

## Optional customer sign-in

Leave FIREBASE_PROJECT_ID unset for the initial locked deployment. After verifying storage, HTTPS, access policy and backup recovery, enabling this setting opens the authenticated /api/account routes including saved address writes and order history. Checkout and admin remain blocked. Use the exact Firebase project ID and keep it stable. The server verifies Firebase ID tokens via Google's public JWKS using jose. Allow outbound HTTPS to www.googleapis.com. No service account key is needed. Identity is project plus UID, never email or phone. Separate sign-in methods may produce separate accounts. Guest orders stay private.

After approval, enable Email/Password, Google and Phone in Firebase Authentication, authorize storefront domains and configure email templates, SMS regions, consent, quotas, abuse protection and billing. Test with fictional numbers and an isolated staging project first. In the storefront set HOSTED_API_ORIGIN in index.html to the dedicated HTTPS API origin and firebaseWebConfig in login.js to the matching Firebase public web configuration (apiKey, appId, projectId, authDomain). Never add private keys or tokens. Check SDK loading from www.gstatic.com, reCAPTCHA, popups and password reset links on both domains.

Session persistence is per browser tab. Sign-out clears the current client session. Offline token verification does not check revoked sessions or disabled users before token expiry. Email ownership is not enforced by this version. Review revocation, email verification, account linking, privacy, rate limits and deletion before real customer use. Keep authorization headers out of logs.

Run npm test on Node 24 and python login_browser.py with Chromium, Playwright and the sibling storefront. Browser tests intercept all traffic with simulated Firebase and API responses. They do not validate a live project or SMS delivery.
