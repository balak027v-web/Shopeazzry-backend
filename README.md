# ShopEazzy test backend

This repository has no live payment or dispatch mode. Use fictional data. Even a successful sandbox transaction is a test record.

## Run locally

Use Node.js 24 LTS with built-in SQLite. In Shopeazzry-backend run `npm ci`, then `npm test`. Tests use temporary databases, fake transports and locally signed Stripe fixtures. They require no payment accounts.

For an interactive rehearsal on a Unix shell run `CHECKOUT_MODE=simulate npm start`. In another terminal run `python3 -m http.server 5500 --bind 127.0.0.1` inside Shopeazzry. Open http://localhost:5500 and use the sample address. Choose express or a future local date and time. Card and UPI show a local confirmation dialog. Cancel it to test failure and cart preservation. COD records only a test order. Use the reference in the footer to check status or record a test support request.

To verify persistence restart the API with the same database path and look up that reference again. Simulation binds to loopback only. Do not expose this through a tunnel.

## Hosting checklist for a future sandbox

1. Choose a Node 24 host with HTTPS and a durable local volume. Run one instance. Use the backend repository root, build with `npm ci --omit=dev`, start with `npm start` and keep the host's PORT. There is no frontend build step.
2. Use .env.example as a list of settings. Set NODE_ENV=production and ORDER_DB_PATH to an absolute filename such as /mnt/shop/test.sqlite inside an existing writable, persistent directory. Never mount over the catalog. SQLite creates tables on startup. An absolute path alone does not ensure persistence. Verify across a replacement instance and test backup restoration. Use SQLite-aware backups. For horizontally scaled or ephemeral hosting, migrate to a shared transactional database first. Legacy data/orders.json is untouched and not imported.
3. Leave CHECKOUT_MODE=disabled initially. Check GET /api/health, /api/products, /api/categories and /api/checkout. Check browser preflight from https://shopeazzy.com. Production CORS also permits https://www.shopeazzy.com. CORS is not authentication. Protect any sandbox with access controls and rate limits.
4. In Shopeazzry/index.html set HOSTED_API_ORIGIN to the assigned HTTPS origin without /api or a path. Keep it blank until the host exists. The storefront keeps its bundled catalog when offline. The cart and search remain browser-local. Test from the actual origin before enabling any sandbox method.
5. Restrict DELIVERY_PINCODES to approved comma-separated codes. Empty allows any syntactically valid Indian pincode for testing. Confirm prices, stock and delivery rules. POST /api/quote accepts items with id and qty, customer with name, phone, pincode and address, slot (express or scheduled) and scheduledFor (ISO timestamp for scheduled). It returns itemTotal, savings, deliveryFee, grandTotal and eta. Amounts are INR, with ₹15 delivery below ₹199. The test estimate is 10 minutes or a selected time 30 minutes to 24 hours ahead. The browser converts its local time to UTC.
6. Use the same payload with expectedTotal and paymentMethod for checkout. Rehearse success, cancellation, delayed events, duplicates, failures and restarts. Never use real customer details or live credentials.

## Payment contracts

- **COD** — cod-test permits POST /api/orders with cod only. All enabled test modes include COD. test_cod means no money collected. There is no courier integration.
- **Cards** — stripe-test requires STRIPE_SECRET_KEY (test prefix only) and STRIPE_WEBHOOK_SECRET from a future Stripe sandbox. Keep both server-side. Send checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed and checkout.session.expired to POST /api/stripe/webhook with the original raw body. Use the exact storefront origin for both FRONTEND_SUCCESS_URL and FRONTEND_CANCEL_URL so sessionStorage survives. Defaults use shopeazzy.com in production and localhost:5500 locally. The browser polls GET /api/checkout/:id, then asks for a refresh if pending. Redirect parameters never prove payment. Only matching signed test events can update a pending Stripe order.
- **UPI** — no provider selected. upi-test refuses startup without an adapter. In upi.js the gateway accepts a sandbox provider injected into createServer({ upiProvider }) at startup. Supply environment "sandbox", checkoutOrigin (exact HTTPS origin), create and verifyAndDecode. Use a provider supporting hosted UPI checkout. create receives reference, amount in paise, INR currency, method, success, cancel and idempotencyKey. Return a sandbox environment, id and hosted url. Verify the raw webhook body and headers using the provider SDK, merchant identity, event authenticity, replay controls and sandbox context. Normalize reference, session, environment, method, amount, currency and final status (captured, expired or failed). Only captured indicates success. Map terminal failures only. Route events to POST /api/upi/webhook. The test double in server.test.js is never suitable for a provider. With an injected adapter stripe-test can offer both online methods.
- Both online methods start at POST /api/create-checkout-session. A conditional SQLite update prevents repeated terminal events from confirming twice. Simulated results are stored separately as simulated_paid or simulated_failed. Stripe and UPI provider sessions have not been exercised against external sandboxes.

## Before any real checkout

Choose a provider, verify merchant eligibility and supported INR payment methods, implement its sandbox adapter where needed and perform provider-led end-to-end tests. A separate reviewed live implementation is required. No setting here enables live checkout.

Add authenticated customer and operator access, request throttling, privacy and retention controls, encrypted storage and backups. Keep random order references private and redact paths from access logs. Status returns no contact details. The footer writes test messages to POST /api/checkout/:id/requests only. Decide support queues, return eligibility, refund authorization and reconciliation. No emails, refunds or courier requests are sent.

Business decisions still include replenishment, service areas, delivery capacity, scheduled cutoffs, dispatch and COD collection. Add retry-safe checkout creation across client retries, provider reconciliation after interruptions, monitoring, tax and invoicing rules, and real tracking transitions before fulfillment. Static company and marketing copy remains frontend content.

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

Approved refunds block further dispatch. These transitions make no external calls. GET /api/checkout/:id returns test dispatch and refund state. The private random reference still grants limited tracking and request submission. Choose customer login and ownership checks, operator identity provider, role assignment, audit retention, approval limits and separation of duties. Select courier, delivery proof and COD reconciliation rules. Select full or partial refund policy, provider API, idempotency and signed settlement events. A refund decision never proves money moved.

Run npm test with Node 24 to reproduce the isolated suite, including two child processes competing for one unit, an injected second-line failure, restart before and after expiry, repeat callbacks, and denied operator actions.
