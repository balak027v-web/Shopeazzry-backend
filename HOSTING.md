# ShopEazzy Admin on Render

Separate Node web service from the backend admin-hosting branch. Keep the customer API and local launcher separate. Use Node 24, build `npm ci --omit=dev`, start `npm run start:admin`, health path `/health`. Use one instance, Singapore, manual deployments. The service binds to PORT. Use only an approved plan.

## Before deployment

1. Confirm the existing PostgreSQL database and verify a database-native backup and restore on an isolated copy. Never initialize the live schema again. Rehearse admin-migration.sql against the copy first. It adds a product table and unique index. Apply once with a migration role after approval.
2. Use TLS and a dedicated PostgreSQL role with schema usage, SELECT on inventory, product_prices, admin_products and admin_changes, INSERT on those tables, UPDATE on inventory.on_hand and product_prices.price, and sequence usage for the audit log. No customer or order table access required. Give the storefront role SELECT on admin_products. Confirm the TLS hostname and certificate chain.
3. Set NODE_ENV=production and CHECKOUT_MODE=disabled. Set DATABASE_URL privately in Render. Set FIREBASE_PROJECT_ID and FIREBASE_WEB_API_KEY for the same Firebase project. Set ADMIN_FIREBASE_UID to the exact approved staff UID only. Do not use an email, display name or a customer role. Never put secrets in source control. Omit Stripe settings and ORDER_DB_PATH.
4. Use an individually approved, verified Firebase email/password account. Google-only and phone sign-in are unsupported here. Add admin.shopeazzy.com to Firebase authorized domains and review key restrictions. The operator signs in directly through Firebase. Only fresh, verified ID tokens from that project and UID may establish a single 15-minute session. Restart and remove or rotate the UID to revoke access immediately. Use a dedicated staff identity and review MFA and rate limiting before granting production writes.
5. Add admin.shopeazzy.com in Render Custom Domains. Use the exact CNAME target Render gives you. Confirm HTTPS and the forwarded protocol, then verify /health, sign-in and sign-out. Anonymous /admin/state must return 401 on the custom domain. The Render hostname intentionally accepts health checks only.

## Release coordination

Admin inventory and price changes affect shared products immediately. The customer service needs the updated postgres.js and admin-store.js and ADMIN_CATALOG=enabled to display new SKUs. Leave its start command npm run start:disabled. Test this separately before rollout. Keep the local access-code server off the internet. Hosted admin currently supports inventory, product creation, changes and audit history only. No order data, delivery controls or payments are exposed.

Rollback by stopping admin writes and reverting the customer service setting and release. Preserve the added table and audit data. Do not drop inventory rows. Use the verified backup under a separate recovery plan if needed.
