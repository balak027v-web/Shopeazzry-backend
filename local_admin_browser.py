"""Local sign-in and product creation using a temporary database."""
import os, shutil, subprocess, tempfile, sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
    env = dict(PATH=os.environ["PATH"],NODE_ENV="development")
    command = """const server=require('./local-admin')({
      file:process.argv[1],issue:code=>console.log(code)
    });"""
    proc = subprocess.Popen(["node","-e",command,str(Path(tmp)/"fixture.sqlite")],
        cwd=Path(__file__).parent,env=env,stdout=subprocess.PIPE,text=True)
    try:
        code=proc.stdout.readline().strip()
        assert code
        browser=pw.chromium.launch(executable_path=shutil.which("chromium"))
        base="http://127.0.0.1:4000"
        for width in (1280,390):
            page=browser.new_page(viewport={"width":width,"height":844})
            page.set_default_timeout(8000)
            assert page.request.get(base+"/admin/state").status==401
            page.goto(base+"/admin/")
            page.fill("#code",code)
            page.click("form button")
            page.click("#create")
            name="Sample Oats "+str(width)
            for key,val in dict(name=name,unit="100 g",price="40",mrp="35",onHand="3").items():
                page.fill(f'#newForm [name="{key}"]',val)
            page.select_option('#newForm [name="cat"]',"snacks")
            page.click("#publish")
            expect(page.locator("#newError")).to_contain_text("MRP")
            page.fill('#newForm [name="mrp"]',"50")
            page.click("#publish")
            expect(page.locator("#status")).to_contain_text("Product saved")
            expect(page.locator("article").first).to_contain_text("Low stock")
            assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
            if len(sys.argv)>1:
                page.screenshot(path=Path(sys.argv[1])/f"ShopEazzy-local-{width}.png")
            page.select_option("#availability","low")
            expect(page.locator("article").first).to_contain_text(name)
            page.click("#logout")
            expect(page.locator("#code")).to_be_visible()
            assert page.request.get(base+"/admin/state").status==401
            assert page.request.get(base+"/api/checkout").json()["mode"]=="disabled"
            page.goto(base)
            page.fill("#searchInput",name)
            expect(page.locator(".card")).to_have_count(1)
            expect(page.locator(".card")).to_contain_text(name)
            page.close()
            print(width,"passed")
            code=proc.stdout.readline().strip()
        browser.close()
    finally:
        proc.terminate()
        proc.wait(timeout=5)
