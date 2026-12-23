# ShopEazzy Admin · local edition

Use Node.js 24 and an interactive terminal on a trusted computer. Keep both extracted folders side by side. From the project folder run

    cd Shopeazzry-backend
    npm ci
    npm run admin

Open http://127.0.0.1:4000/admin/ on the same computer. Paste the single-use code from that terminal. Keep the terminal private. The session lasts 30 minutes. Signing out or returning after expiry issues a replacement code in the terminal. Stop with Ctrl+C. Restart to invalidate the session and get a fresh code.

## Try it with fictional data

1. Click Add product. Use a unique name and pack size. Select a category, enter whole-rupee MRP and selling price, then opening stock. A numerical SKU is assigned on save.
2. Check the Inventory tab. Low stock means 1–5 available units. Zero available is sold out. Stock on hold is excluded from availability.
3. Open Local storefront and search for the name. Refresh any existing storefront tab after changes. New items have a package placeholder. Custom photo uploads are pending.
4. Edit stock or price with a reason. Refresh after concurrent changes. Activity lists the latest 50 adjustments. Orders and Windows display only existing test records and configured schedules.

## Scope and safety

This launcher binds to loopback only, uses one local operator and stores changes in data/local-admin.sqlite. Keep that file private. Keep a database-native backup before replacing the project folder. No real orders, payments, hosted stock updates, cloud credentials or customer sign-in are required. Keep this on a trusted computer. Never tunnel it, expose the terminal or deploy this launcher.

Production requires separately authorized staff identities, revocable roles, PostgreSQL product and audit migrations, verified backups and a protected HTTPS admin deployment. Review any catalogue changes before release. Local data does not sync automatically.

## Tests

Use npm test and Python Playwright with Chromium. Run python admin_browser.py for existing inventory operations and python local_admin_browser.py for sign-in, creation, filters, sign-out and storefront search. Stop the local server before testing so port 4000 is available.
