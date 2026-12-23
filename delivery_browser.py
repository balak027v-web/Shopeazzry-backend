"""Isolated browser smoke test. Requires sibling Shopeazzry, Python Playwright and Chromium."""
import os
import json
import sys
import shutil
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

account_test = "--account" in sys.argv
root = Path(__file__).resolve().parent
web = root.parent / "Shopeazzry"
with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
    env = dict(os.environ, CHECKOUT_MODE="cod-test", NODE_ENV="development",
               ORDER_DB_PATH=str(Path(temp)/"test.sqlite"), DELIVERY_PINCODES="560034,110001",
               STRIPE_SECRET_KEY="", STRIPE_WEBHOOK_SECRET="", FRONTEND_SUCCESS_URL="", FRONTEND_CANCEL_URL="")
    env["BROWSER_FIXTURE"] = "account" if account_test else "guest"
    env["DELIVERY_WINDOWS"] = json.dumps([
        dict(id=code, pins=[pin], capacity=1, cutoff="2099-01-01T06:00:00Z",
             start="2099-01-01T07:00:00Z",end="2099-01-01T08:00:00Z")
        for code,pin in [("north","110001"),("south","560034")]
    ])
    api = subprocess.Popen(["node", "-e", """
      const options = process.env.BROWSER_FIXTURE === 'account'
        ? {identify:()=>({id:'isolated-browser-fixture',role:'customer'})} : {};
      const {app}=require('./server')(options);
      const s=app.listen(0,'127.0.0.1',()=>console.log(s.address().port));
    """], cwd=root, env=env, stdout=subprocess.PIPE, text=True)
    try:
        port = int(api.stdout.readline())
        # Substitute the ephemeral loopback port only in the temporary copy.
        html = (web/"index.html").read_text(encoding="utf8")
        public = Path(temp)/"public"
        public.mkdir()
        (public/"index.html").write_text(html.replace("localhost:4000",f"127.0.0.1:{port}"),encoding="utf8")
        shutil.copy(web/"styles.css",public)
        shutil.copy(web/"login.js",public)
        for folder in ("images", "fonts"):
            shutil.copytree(web/folder, public/folder)
        with ThreadingHTTPServer(("127.0.0.1",0),partial(SimpleHTTPRequestHandler,directory=public)) as site:
            threading.Thread(target=site.serve_forever,daemon=True).start()
            browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
            page = browser.new_page()
            page.set_default_timeout(4000)
            errors = []
            page.on("pageerror",lambda e: errors.append(str(e)))
            page.route("**/*",lambda route: route.continue_() if route.request.url.startswith(
                "http://127.0.0.1:") else route.abort())
            page.goto(f"http://127.0.0.1:{site.server_port}")
            loc = page.locator

            def verify_brand():
                expect(page).to_have_title("ShopEazzy — groceries for your home")
                for selector in ['meta[name="application-name"]', 'meta[property="og:site_name"]']:
                    expect(loc(selector)).to_have_attribute("content", "ShopEazzy")
                expect(page.get_by_role("img", name="ShopEazzy", exact=True)).to_have_count(2)
                for selector in [".brand", ".fbrand"]:
                    logo = loc(selector)
                    expect(logo).to_be_visible()
                    assert logo.locator(".word").inner_text() == "ShopEazzy"
                    assert logo.aria_snapshot() == '- img "ShopEazzy"'
                    box = logo.bounding_box()
                    assert box["x"] >= 0 and box["x"] + box["width"] <= page.viewport_size["width"]

            def verify_history(order=None):
                trigger = loc(".hero [data-orders]")
                trigger.click()
                expect(loc("#historyTitle")).to_be_focused()
                status = loc("#historyStatus")
                if not account_test:
                    expect(status).to_contain_text("verified customer")
                    expect(loc("#historyContent")).to_be_empty()
                elif not order:
                    expect(status).to_contain_text("No orders saved")
                else:
                    expect(loc("#historyContent")).to_contain_text(order)
                    page.get_by_role("button",name="View details for order "+order).click()
                    expect(status).to_contain_text("details loaded")
                    content = loc("#historyContent")
                    expect(content).to_contain_text("Payment · Cash on delivery")
                    expect(content).to_contain_text("Fulfillment · Ready")
                    expect(content).to_contain_text("No dispatch or refund decisions recorded")
                    expect(content).to_contain_text("Delivery fee")
                    expect(content).to_contain_text("Selected test window (IST)")
                    assert "Fixture City" not in content.inner_text()
                    assert loc("#orderHistory").evaluate("el=>el.scrollWidth <= el.clientWidth")
                    loc(".again").first.click()
                    expect(loc("#detailName")).to_have_text("Vine Tomatoes")
                    expect(loc("#details .add-btn")).to_be_visible()
                    loc("#detailClose").click()
                    expect(loc("#orderHistory")).to_be_visible()
                    loc("#backHistory").click()
                    expect(status).to_contain_text("Newest first")
                    route = "**/api/account/orders"
                    page.route(route,lambda r:r.abort())
                    loc("#reloadHistory").click()
                    expect(status).to_contain_text("unavailable")
                    expect(content).to_be_empty()
                    page.unroute(route)
                    loc("#reloadHistory").click()
                    expect(content).to_contain_text(order)
                page.keyboard.press("Escape")
                expect(trigger).to_be_focused()
                expect(loc("#historyContent")).to_be_empty()

            verify_history()
            verify_brand()
            def check(pin, text):
                page.fill("#fPin",pin)
                page.click("#checkPin")
                expect(loc("#areaStatus")).to_contain_text(text)
            page.click(".locrow")
            expect(loc("#fPin")).to_be_focused()
            check("012345","6-digit")
            check("123456","do not deliver")
            expect(loc("#saveAddress")).to_be_disabled()
            path = "**/api/serviceability"
            page.route(path, lambda r:r.abort())
            check("560034","unavailable")
            page.unroute(path)
            page.route(path,lambda r:r.fulfill(status=503,json={"error":"coverage_unconfigured"},
                       headers={"Access-Control-Allow-Origin":"*"}))
            check("560034","not been configured")
            page.unroute(path)
            check("560034","is covered")
            page.fill("#fPin","110001")
            expect(loc("#saveAddress")).to_be_disabled()
            check("110001","is covered")
            page.click("#saveAddress")
            expect(loc("#addressError")).to_contain_text("street address")
            page.fill("#fAddr","Test Street, Fixture City")
            if account_test:
                page.click("#storeAddress")
                expect(loc("#addressDialog")).not_to_be_visible()
                page.reload()
                page.click(".locrow")
                page.get_by_role("button",name="Edit address 1").click()
                expect(loc("#fAddr")).to_have_value("Test Street, Fixture City")
                check("110001","is covered")
                page.fill("#fAddr","Edited Fixture Street")
                page.click("#storeAddress")
                expect(loc("#addressDialog")).not_to_be_visible()
                page.click(".locrow")
                expect(loc("#bookRows")).to_contain_text("Edited Fixture Street")
                page.click("#bookRows .preference")
                expect(loc("#bookRows strong")).to_be_visible()
                page.click("#bookRows .preference")
                expect(loc("#bookRows strong")).to_be_hidden()
                page.click("#bookRows .preference")
                page.route("**/api/serviceability",lambda r:r.fulfill(json={"pincode":"110001","serviceable":False}))
                with page.expect_response("**/api/serviceability"):
                    page.reload()
                expect(loc(".locrow")).to_contain_text("Check your PIN code")
                page.unroute("**/api/serviceability")
                page.reload()
                expect(loc(".locrow")).to_contain_text("110001")
                page.click(".locrow")
                page.once("dialog",lambda d:d.accept())
                page.get_by_role("button",name="Delete address 1").click()
                expect(loc("#bookStatus")).to_contain_text("deleted")
                expect(loc("#bookRows")).to_be_empty()
                assert not page.evaluate("Object.keys(localStorage).some(k=>k.startsWith('shopeazzy.default.'))")
                check("110001","is covered")
                page.fill("#fAddr","Test Street, Fixture City")
            else:
                expect(loc("#bookStatus")).to_contain_text("No signed-in account")
                expect(loc("#storeAddress")).not_to_be_visible()
            page.click("#saveAddress")
            expect(loc(".locrow")).to_contain_text("110001")
            loc(".inspect").first.click()
            expect(loc("#detailName")).to_have_text("Vine Tomatoes")
            loc("#detailPhoto").click()
            expect(loc("#detailPhoto")).to_have_attribute("aria-pressed","true")
            loc("#related button").first.click()
            expect(loc("#detailName")).not_to_have_text("Vine Tomatoes")
            page.keyboard.press("Escape")
            loc(".inspect").first.click()
            loc("#details .add-btn").click()
            expect(loc("#details .qv")).to_have_text("1")
            loc("#detailClose").click()
            expect(loc(".card .qv").first).to_have_text("1")
            expect(loc("#cartSummary")).to_contain_text("estimate")
            loc(".heart").nth(1).click()
            page.click("#openCartBtn")
            expect(loc(".extra").first).to_contain_text("Wishlist on this browser")
            expect(loc(".extra").last).to_contain_text("Pairs with Vine Tomatoes")
            loc(".extra button").first.click()
            expect(loc(".cart-row")).to_have_count(2)
            expect(loc(".extra").first).not_to_contain_text("Wishlist on this browser")
            page.click("#checkoutBtn")
            expect(loc("#reviewLines .reviewLine")).to_have_count(3)
            page.click("#reviewEdit")
            loc(".cart-row").nth(1).locator(".stepper button").first.click()
            page.click("#checkoutBtn")
            expect(loc("#reviewLines .reviewLine")).to_have_count(2)
            expect(loc("#reviewLines")).to_contain_text("Vine Tomatoes")
            expect(loc("#coTotal")).to_have_text("₹47")
            north = loc('#slotOptions input[value="north"]')
            north.check()
            expect(north).to_be_checked()
            assert loc("#deliveryWindows").evaluate("el=>el.scrollWidth <= el.clientWidth")
            page.click("#closeCheckoutBtn")
            page.set_viewport_size({"width":390,"height":844})
            verify_brand()
            page.click(".mob-loc")
            expect(loc("#fAddr")).to_have_value("Test Street, Fixture City")
            page.keyboard.press("Escape")
            expect(loc(".mob-loc")).to_be_focused()
            page.click("#openCartBtn")
            page.click("#checkoutBtn")
            north.check()
            stale = []
            page.route("**/api/delivery-slots",lambda route:stale.append(route),times=1)
            page.click("#reloadSlots")
            page.click("#editAddress")
            check("560034","is covered")
            page.fill("#fAddr","Changed Test Street, Fixture City")
            page.click("#saveAddress")
            expect(loc("#selectedAddress")).to_contain_text("Changed Test Street")
            south = loc('#slotOptions input[value="south"]')
            expect(south).to_be_visible()
            assert len(stale) == 1
            with page.expect_response("**/api/delivery-slots"):
                stale[0].fulfill(response=stale[0].fetch())
            expect(north).to_have_count(0)
            expect(south).not_to_be_checked()
            expect(loc("#placeOrderBtn")).to_be_disabled()
            assert loc("#deliveryWindows").evaluate("el=>el.scrollWidth <= el.clientWidth")
            windows = "**/api/delivery-slots"
            for fixture, expected in [(None,"Could not load"),({"error":"slots_unconfigured"},"not configured"),
                                      ({"pincode":"560034","slots":[]},"No windows available")]:
                def respond(route):
                    if not fixture:
                        return route.abort()
                    route.fulfill(status=503 if "error" in fixture else 200,json=fixture,
                                  headers={"Access-Control-Allow-Origin":"*"})
                page.route(windows,respond)
                page.click("#reloadSlots")
                expect(loc("#slotStatus")).to_contain_text(expected)
                expect(loc("#placeOrderBtn")).to_be_disabled()
                page.unroute(windows)
            page.click("#reloadSlots")
            south.focus()
            page.keyboard.press("Space")
            expect(south).to_be_checked()
            page.fill("#fName","Test Fixture")
            page.fill("#fPhone","9000000000")
            page.route("**/api/quote",lambda r:r.abort())
            page.click("#placeOrderBtn")
            expect(loc("#testNotice")).to_contain_text("unconfirmed")
            expect(loc("#successView")).not_to_have_class("success show")
            page.unroute("**/api/quote")
            if account_test:
                page.click("#editAddress")
                check("560034","is covered")
                page.click("#storeAddress")
                expect(loc("#addressDialog")).not_to_be_visible()
                page.click("#editAddress")
                page.get_by_role("button",name="Use address 1").click()
                expect(loc("#addressDialog")).not_to_be_visible()
            south.check()
            # Drop a committed response and retry against the last slot.
            keys = []
            def drop(route):
                keys.append(route.request.headers["idempotency-key"])
                result = route.fetch()
                assert result.status == 201
                route.abort()
            page.route("**/api/orders",drop)
            page.click("#placeOrderBtn")
            expect(loc("#placeOrderBtn")).to_be_enabled()
            assert len(keys) == 1
            expect(loc("#testNotice")).to_contain_text("unconfirmed")
            page.unroute("**/api/orders")
            with page.expect_response("**/api/orders") as response:
                page.click("#placeOrderBtn")
            assert response.value.status == 200
            assert response.value.request.headers["idempotency-key"] == keys[0]
            payload = response.value.request.post_data_json
            assert payload["slotId"] == "south"
            if account_test:
                assert payload["savedAddressId"] and "address" not in payload["customer"]
                assert "pincode" not in payload["customer"]
            else:
                assert payload["customer"]["pincode"] == "560034"
            expect(loc("#orderNo")).to_have_text(response.value.json()["orderNumber"])
            page.click("#continueShoppingBtn")
            verify_history(response.value.json()["orderNumber"])
            page.set_viewport_size({"width":1280,"height":800})
            page.reload()
            verify_history(response.value.json()["orderNumber"])
            # Synthetic hosted page with no backend URL. Intercept before any DNS request.
            page.route("https://store.invalid/",lambda r:r.fulfill(content_type="text/html",body=html.replace('https://shopeazzry-api.onrender.com','')))
            page.set_viewport_size({"width":390,"height":844})
            page.goto("https://store.invalid/")
            loc(".hero [data-orders]").click()
            expect(loc("#historyStatus")).to_contain_text("not configured")
            loc("#closeHistory").click()
            page.click(".mob-loc")
            check("560034","not configured")
            expect(loc("#saveAddress")).to_be_disabled()
            expect(loc("#placeOrderBtn")).to_be_disabled()
            assert not errors, errors
            browser.close()
            site.shutdown()
            print("Desktop and mobile delivery flow passed")
    finally:
        api.terminate()
        api.wait()
