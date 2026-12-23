# ShopEazzy test backend

For **Render Free with external PostgreSQL** see [POSTGRES.md](POSTGRES.md). This deployment path is limited to checkout-disabled operation. The SQLite test and hosting instructions below remain available separately.

For the proposed full backend on a persistent volume with checkout disabled, see [DEPLOYMENT.md](DEPLOYMENT.md). The sandbox commands below are for isolated testing only.

This repository has no live payment or dispatch mode. Use fictional data. Even a successful sandbox transaction is a test record.

## Run locally

Use Node.js 24 LTS with built-in SQLite. In Shopeazzry-backend run `npm ci`, then `npm test`. Tests use temporary databases, fake transports and locally signed Stripe fixtures. They require no payment accounts.

For an interactive rehearsal use the fictional window configuration below. In another terminal run `python3 -m http.server 5500 --bind 127.0.0.1` inside Shopeazzry. Open http://localhost:5500 and check fixture PIN 560034 and enter fictional contact and street details. Select a configured test window. Guest checkout is test COD only. Online simulation, history and support require a verified customer. Use the isolated tests below to exercise those paths.

The API suite checks persistence by reopening the same temporary SQLite database. Simulation binds to loopback only. Do not expose this through a tunnel.

## Hosting checklist for a future sandbox

1. Choose a Node 24 host with HTTPS and a durable local volume. Run one instance. Use the backend repository root, build with `npm ci --omit=dev`, start with `npm start` and keep the host's PORT. There is no frontend build step.
2. Use .env.example as a list of settings. Set NODE_ENV=production and ORDER_DB_PATH to an absolute filename such as /mnt/shop/test.sqlite inside an existing writable, persistent directory. Never mount over the catalog. SQLite creates tables on startup. An absolute path alone does not ensure persistence. Verify across a replacement instance and test backup restoration. Use SQLite-aware backups. For horizontally scaled or ephemeral hosting, migrate to a shared transactional database first. Legacy data/orders.json is untouched and not imported.
3. Leave CHECKOUT_MODE=disabled initially. Check GET /api/health, /api/products, /api/categories and /api/checkout. Check browser preflight from https://shopeazzy.com. Production CORS also permits https://www.shopeazzy.com. CORS is not authentication. Protect any sandbox with access controls and rate limits.
4. In Shopeazzry/index.html set HOSTED_API_ORIGIN to the assigned HTTPS origin without /api or a path. Keep it blank until the host exists. The storefront keeps its bundled catalog when offline. The cart and search remain browser-local. Test from the actual origin before enabling any sandbox method.
5. Set DELIVERY_PINCODES and DELIVERY_WINDOWS together. Missing or invalid configuration prevents booking. Use the same configuration on each process.
6. Run the booking and retry checks below. Never use real customer details or live credentials.

## Payment contracts

- **COD** — cod-test permits POST /api/orders with cod only. All enabled test modes include COD. test_cod means no money collected. There is no courier integration.
- **Cards** — stripe-test requires STRIPE_SECRET_KEY (test prefix only) and STRIPE_WEBHOOK_SECRET from a future Stripe sandbox. Keep both server-side. Send checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed and checkout.session.expired to POST /api/stripe/webhook with the original raw body. Use the exact storefront origin for both FRONTEND_SUCCESS_URL and FRONTEND_CANCEL_URL so sessionStorage survives. Defaults use shopeazzy.com in production and localhost:5500 locally. The browser polls GET /api/checkout/:id, then asks for a refresh if pending. Redirect parameters never prove payment. Only matching signed test events can update a pending Stripe order.
- **UPI** — no provider selected. upi-test refuses startup without an adapter. In upi.js the gateway accepts a sandbox provider injected into createServer({ upiProvider }) at startup. Supply environment "sandbox", checkoutOrigin (exact HTTPS origin), create and verifyAndDecode. Use a provider supporting hosted UPI checkout. create receives reference, amount in paise, INR currency, method, success, cancel and idempotencyKey. Return a sandbox environment, id and hosted url. Verify the raw webhook body and headers using the provider SDK, merchant identity, event authenticity, replay controls and sandbox context. Normalize reference, session, environment, method, amount, currency and final status (captured, expired or failed). Only captured indicates success. Map terminal failures only. Route events to POST /api/upi/webhook. The test double in server.test.js is never suitable for a provider. With an injected adapter stripe-test can offer both online methods.
- Both online methods start at POST /api/create-checkout-session. A conditional SQLite update prevents repeated terminal events from confirming twice. Simulated results are stored separately as simulated_paid or simulated_failed. Stripe and UPI provider sessions have not been exercised against external sandboxes.

## Before any real checkout

Choose a provider, verify merchant eligibility and supported INR payment methods, implement its sandbox adapter where needed and perform provider-led end-to-end tests. A separate reviewed live implementation is required. No setting here enables live checkout.

Add authenticated customer and operator access, request throttling, privacy and retention controls, encrypted storage and backups. Keep random order references private and redact paths from access logs. Status returns no contact details. The footer writes test messages to POST /api/checkout/:id/requests only. Decide support queues, return eligibility, refund authorization and reconciliation. No emails, refunds or courier requests are sent.

Business decisions still include replenishment, service areas, delivery capacity, scheduled cutoffs, dispatch and COD collection. Add durable client retry recovery after browser reload, provider reconciliation after interruptions, monitoring, tax and invoicing rules, and real tracking transitions before fulfillment. Static company and marketing copy remains frontend content.

## Transactional test stock

SQLite seeds each SKU once from data/products.json. Change the catalog for new products. Editing a seed quantity does not replenish an existing database. Use a fresh isolated database for repeatable rehearsals. Existing test records from before inventory tracking are kept as historical records without stock movements. Their unfinished sessions expire on upgrade. Back up the test database before upgrading.

- Available units equal on-hand units minus held units. The product API and quotes use this figure. A quote does not reserve anything. Checkout rechecks every line inside BEGIN IMMEDIATE and rolls back the entire basket on conflict.
- COD deducts immediately. Online checkout persists a hold before contacting a sandbox. Only verified payment completion or the isolated simulator can convert its own hold to a deduction. Session creation errors, terminal failures and expiry release it. Repeated or conflicting terminal notifications cannot change the first outcome. Browser cancellation alone cannot establish a terminal provider result.
- HOLD_MINUTES defaults to 30 and accepts positive durations up to 1440 minutes. Expiry is checked on startup, before API requests, during settlement and every minute in the standalone server. Active holds survive a restart. If interrupted before a session is linked, a hold expires automatically. A late payment after expiry never consumes newly available stock. Before live use align provider expiry and reservation duration, reconcile orphan or late captures, and decide whether to refund or seek a new reservation.
- A pre-dispatch COD cancellation restores stock once. Refund approval is a test decision only. No units return automatically on refund approval. Decide return inspection, spoilage, replenishment and per-location policies before enabling restocking for returns.

## Test operations and permissions

POST /api/operations/:id/:action accepts a trusted actor only. The default identity resolver returns no actor. No header, query parameter or body field grants a role. Tests inject createServer({identify}) with a fixture. A future adapter must verify an authenticated identity and return an id and role. The decisions table records successful actions and timestamps. Disabled mode rejects operations.

| Role | Actions | Conditions |
| --- | --- | --- |
| dispatch | dispatch, deliver | Only deducted orders may advance from ready to test_dispatched and then test_delivered |
| dispatch | cancel-cod | Only a ready COD order |
| refund | approve-refund, reject-refund | Requires a recorded refund request on a paid test order. One decision per order |

Approved refunds block further dispatch. These transitions make no external calls. GET /api/checkout/:id returns test dispatch and refund state. All customer status and request routes require verified ownership. Choose a customer login provider, operator identity provider, role assignment, audit retention, approval limits and separation of duties. Select courier, delivery proof and COD reconciliation rules. Select full or partial refund policy, provider API, idempotency and signed settlement events. A refund decision never proves money moved.

Run npm test with Node 24 to reproduce the isolated suite, including two child processes competing for one unit, an injected second-line failure, restart before and after expiry, repeat callbacks, and denied operator actions.


## Delivery coverage

POST /api/serviceability accepts JSON such as `{"pincode":"560034"}`. Only the PIN is needed. HTTP 200 returns the normalized PIN and a serviceable boolean. Invalid PIN strings return 400. Unconfigured coverage returns 503. Configure DELIVERY_PINCODES as a comma-separated list of six ASCII digits per entry with no leading zero. Restart after editing environment settings. No live service areas are supplied. The example PIN is test data only.

Changing a PIN invalidates the draft check. Cancel restores the last committed selection. The selection lives in page memory and is cleared on reload. Test orders retain the submitted address in SQLite. Street validation checks nonempty text containing a letter and a maximum of 300 characters. Coverage is PIN-level only. No postal verification, courier network or live dispatch provider is connected. The API repeats the check using customer.pincode before quotes and both order routes. Unsupported areas return 400 with unsupported_pin. Neither a client flag nor an earlier quote authorizes an order.

Run `npm test` for API and inventory tests. With Python Playwright and Chromium installed, run `python delivery_browser.py` in this directory alongside the sibling Shopeazzry checkout. The browser test uses ephemeral loopback servers, a temporary database and a test-only COD order. It blocks external requests.

## Customer accounts and saved addresses

Ordinary startup has no customer authentication provider. It returns 401 for account routes. No login, passwords, test identity switch or client role header is accepted by the application. Guest PIN checks and one-time test checkout remain available under the existing test settings.

A future server bootstrap can inject an asynchronous identify(req) into createServer. It must validate a session or token and return a trusted customer role and stable, globally unique id scoped to the verified issuer and subject. Never use an email address, client-supplied owner or raw bearer token for that id. A verified customer gets an internal UUID on first account use. The SQLite customers table holds that UUID and subject only. Operator roles cannot access address books. Missing identity, wrong role and adapter errors fail with 401, 403 and 503 respectively.

| Route | Operation |
| --- | --- |
| GET /api/account | Current internal customer ID |
| GET /api/account/addresses | Current customer's saved addresses |
| POST /api/account/addresses | Save address and pincode after coverage validation |
| GET /api/account/addresses/:id | Read one owned address |
| PUT /api/account/addresses/:id | Replace address and pincode |
| DELETE /api/account/addresses/:id | Remove one saved entry |

Supply only address and pincode in writes. Foreign and missing IDs both return 404. Quotes and both checkout routes accept a top-level savedAddressId instead of inline customer.address and customer.pincode. Every such request authenticates again, resolves the current owned row and rechecks coverage. Existing order snapshots remain intact after address edits or deletion. Removing a saved address does not remove the account order link.

The dialog loads addresses on open and uses text-only rendering. Use once does not create an address book entry. Save to account and Update saved address explicitly persist and select an entry. The app does not log address bodies or put them in browser storage. Keep server, proxy and monitoring request body logging disabled and redact private identifiers. Account responses use private, no-store.

Run npm test, python delivery_browser.py and python delivery_browser.py --account. Only the last browser harness injects an isolated customer into its temporary loopback server. The two browser modes use separate temporary databases outside the served static directory.

Before customer use choose an identity provider, implement authenticated sign-in, sign-out, token or cookie transport and verification, session expiry, revocation and account switching. Clear page state on logout. Add CSRF protections for cookie auth and review allowed origins, identity linking, deletion, request limits and audit policy. No cross-origin login transport is configured here. SQLite persists on the configured ORDER_DB_PATH across restarts. It has no application-level encryption. Provision protected durable storage, encryption, backups, restore tests, retention and deletion procedures before collecting private data. For multiple hosts migrate to a shared database with equivalent ownership checks.


## Customer order history

The owner comes from the authenticated server identity for both inline and saved addresses. Only an explicit anonymous result (null) permits a guest test COD order. Identity errors fail closed. Online checkout requires a verified customer because status polling is private. The order, inventory changes and customer_orders link are written in one SQLite transaction. Guest and pre-upgrade records have no link. There is no claim or backfill flow.

- GET /api/account/orders lists the current customer's test orders newest first.
- GET /api/account/orders/:id adds the basket snapshot, totals and recorded dispatch or refund decisions.
- GET /api/account/orders/:id/status and GET /api/checkout/:id return an owner-only summary. The same ownership requirement applies to support requests and local simulation transitions. Provider webhooks and privileged operations retain separate authorization.
- Missing and foreign references return the same 404. Missing authentication returns 401. Customer responses exclude contact details, addresses, operator IDs, provider sessions and support text. No-store responses are cleared from the dialog when closed.

Creation time comes from the order snapshot. settledAt is the server recording time for a terminal online payment state, including failure or expiry, not proof of money transfer. COD has no payment collection event. Delivery state is the stored test dispatch state. Refund decisions are approvals or rejections only. A requested time is not an ETA. Refresh reads the database again. There are no live courier updates.

Before release implement authenticated session transport and logout invalidation, managed durable storage with backups and retention controls, pagination for large histories, provider reconciliation, real COD collection and verified courier events. Guest history remains unavailable without a separate verified ownership design.

## Delivery windows and booking attempts

This local example uses a fictional date and PIN. It does not describe live service. In a Unix shell from the backend directory run the following for a test rehearsal only.

```sh
DELIVERY_PINCODES=560034 CHECKOUT_MODE=cod-test \
DELIVERY_WINDOWS='[{"id":"fixture-a","pins":["560034"],"start":"2099-02-01T09:00:00Z","end":"2099-02-01T11:00:00Z","cutoff":"2099-02-01T08:00:00Z","capacity":2}]' npm start
```

- Use a nonempty JSON array. Times are absolute UTC with seconds and a trailing Z. The storefront shows Asia/Kolkata (IST). The exclusive booking cutoff must be at or before the start. End must be later than start. Only explicitly listed dates are available. There is no recurring schedule, synthetic fallback or ETA.
- Each unique ID uses 1–64 letters, digits, underscores or hyphens. Keep the same ID for a given start and end across restarts. Never rename a booked window to change capacity. A new ID creates a separate pool. Reusing an ID for other times blocks that window. A PIN cannot be repeated within an identical interval. Overlapping intervals with different times are independent. Plan non-overlapping windows if they use the same staff.
- The PIN must pass DELIVERY_PINCODES and belong to the selected window. Each order occupies one space across the entire list of PINs for that window. Capacity is a nonnegative integer. Zero closes sales. Decreasing capacity preserves existing bookings and blocks new ones until the count falls below the limit. Increasing capacity opens the difference. Configuration is read at startup. Stop old workers before changing settings, then restart all with identical values. The most recently started configuration sets the database revision. Mismatched workers cannot create bookings. This is designed for one SQLite host.
- POST /api/delivery-slots accepts a JSON pincode string field. A valid response contains pincode and slots with id, start, end and remaining. Empty or full means no new bookings. Invalid or unsupported PINs return 400. Missing or malformed coverage or window configuration returns 503. Product browsing stays available.
- POST /api/quote takes items with id and qty, a customer with contact details, and slotId. Use savedAddressId instead of inline address fields for a verified owner. The server returns authoritative itemTotal, deliveryFee, savings, grandTotal and window. Prices are INR with ₹15 delivery below ₹199. A quote never reserves capacity. Free-form slot and scheduledFor fields are rejected.
- Submit expectedTotal and paymentMethod with the same basket and slotId to the correct checkout route. Send a fresh random UUID v4 in the Idempotency-Key header per intentional attempt. Reuse it for the exact same retry. Keep it private and redact it from logs. Missing or invalid keys return 400. Changed owners or inputs with the same key return 409. A repeated active COD submission returns the original receipt. Pending sessions reuse their redirect or return checkout_pending until linked. Terminal online attempts return attempt_closed, so check My orders. No retry creates a second session or extends the hold. The storefront keeps the current key in memory only and can retry an unchanged lost response while the page remains open. After a reload or changed basket, verify an uncertain outcome before creating a new attempt. Never treat a network error as confirmation.

### Database upgrade and recovery

Back up the SQLite database and stop writers before upgrading. Start the backend once with the same ORDER_DB_PATH. slots.js runs idempotent additive DDL in inventory.js's startup transaction. delivery_bookings stores one window snapshot link per order and a unique hashed retry key. window_identity preserves window times and slot_config stores the active configuration revision. Previous orders remain readable without made-up reservations. Reconcile any pre-existing commitments manually before assigning new capacity. Do not run pre-upgrade writers against the upgraded database. For rollback restore the backup after reconciling any new test orders.

Checkout uses BEGIN IMMEDIATE to check the retry record, recalculate the basket, count active bookings, reserve stock, store the booking and bind the owner together. Counts derive from fulfillment states. Held and deducted count once each. Failed, expired and restored orders do not count. Test COD is confirmed immediately. Operator cancellation before dispatch restores its space and stock once. An online hold expires at the earlier of HOLD_MINUTES or the cutoff in force at creation. Failed session creation or a verified terminal failure releases the hold. Browser cancellation alone does not prove payment failure. Payment confirmation converts the hold without taking another space. Refund approval does not release delivery capacity. History shows the selected test window without implying courier dispatch.

Before production decide area boundaries, holidays, booking cutoffs, capacity units, staffing across overlapping routes, cancellation and paid rescheduling rules, and how to reconcile late provider events. Review retention of test session URLs and order fingerprints. Multiple hosts need shared transactional storage and a centrally managed schedule. Test with npm test and both delivery_browser.py modes described above.

## Local store operations

See [ShopEazzy Admin](ADMIN.md) for the separate loopback launcher, sign-in and product creation.

Run `npm test` and, with Python Playwright and Chromium installed, `python admin_browser.py`. The browser test starts a temporary loopback server with a fictional operator and disposable SQLite file. Never expose the fixture. The normal development server denies access to `/admin/` without a verified server-side identity with role `admin`. Production and the locked checkout-disabled start omit the dashboard routes. There is no administrator login. Before any release, review identity, privileged roles, session and CSRF controls, audit retention and backup access.

Search existing products, adjust on-hand quantities or whole-rupee prices up to MRP, and limit configured open windows. Limits apply to the matching schedule and PIN configuration revision. Review overrides when restoring an older configuration. Stock cannot drop below holds and capacity cannot drop below bookings. Refresh after conflicting changes. Prices apply to new quotes and preserve stored order totals. Every edit requires a short reason recorded in SQLite alongside operator ID, timestamp and old/new values. Keep private information out of reasons. Orders are read-only. The dashboard shows the latest 50 test orders and 50 changes.
