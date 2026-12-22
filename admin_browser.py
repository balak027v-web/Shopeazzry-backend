"""Run with Playwright and Chromium. Optional argument is a screenshot directory."""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

fixture = """
const {app}=require('./server')({identify:()=>({id:'operator-fixture',role:'admin'})});
const server=app.listen(0,'127.0.0.1',()=>console.log(server.address().port));
"""
with tempfile.TemporaryDirectory() as tmp:
    env = dict(PATH=os.environ["PATH"], NODE_ENV="development", CHECKOUT_MODE="disabled",
               ORDER_DB_PATH=str(Path(tmp)/"fixture.sqlite"))
    server = subprocess.Popen(["node","-e",fixture], cwd=Path(__file__).parent,
                              env=env, stdout=subprocess.PIPE, text=True)
    try:
        base = "http://127.0.0.1:" + str(int(server.stdout.readline()))
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
            for device, width, amount in [("desktop",1280,148),("mobile",390,147)]:
                page = browser.new_page(viewport={"width":width,"height":844})
                page.set_default_timeout(4000)
                page.goto(base+"/admin/")
                edit = page.get_by_role("button",name="Edit stock for Vine Tomatoes")
                expect(edit).to_be_visible()
                if len(sys.argv)>1:
                    page.screenshot(path=Path(sys.argv[1])/f"ShopEazzy-admin-{device}.png")
                page.fill("#search","Tomatoes")
                edit.click()
                page.fill("#amount",str(amount))
                page.fill("#reason","Test recount")
                page.click("#save")
                expect(page.locator("#status")).to_have_text("Change saved.")
                assert page.request.get(base+"/api/products/1").json()["stock"] == amount
                for view in ["Inventory","Activity","Orders","Windows"]:
                    page.click(f'[data-view="{view}"]')
                    expect(page.locator("#rows")).to_contain_text(
                        {"Windows":"Delivery windows unavailable","Activity":"Test recount","Inventory":"Vine Tomatoes"}.get(view,"No matching records."))
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                page.close()
                print(device,"passed")
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)
