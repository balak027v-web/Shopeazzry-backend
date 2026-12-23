"""Offline Chromium checks for recently viewed products and gallery fixtures."""
from pathlib import Path
import shutil
from playwright.sync_api import sync_playwright, expect

web = Path(__file__).resolve().parent.parent / "Shopeazzry"
origin = "https://shop.invalid/"
html = (web/"index.html").read_text().replace(
    'id:1, cat:"fruits"', 'id:1, images:["extra.webp","missing.webp","../blocked.webp"], cat:"fruits"')

def serve(route):
    url = route.request.url
    if url == origin:
        return route.fulfill(content_type="text/html",body=html)
    path = (web/url.removeprefix(origin)).resolve()
    if url == origin+"images/extra.webp":
        path = web/"images/item-6.webp"
    if url.startswith(origin) and path.is_relative_to(web) and path.is_file():
        return route.fulfill(path=path)
    route.abort()

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    for width in (390,1280):
        page = browser.new_page(viewport={"width":width,"height":844})
        page.set_default_timeout(3500)
        errors = []
        page.on("pageerror",lambda e: errors.append(str(e)))
        page.route("**/*",serve)
        page.goto(origin)
        find = page.locator
        expect(find("#recentTab")).to_be_hidden()
        for pid in [1,2,1]:
            find(f'.card[data-pid="{pid}"] .inspect').click()
            if pid == 1:
                expect(find("#gallery button:visible")).to_have_count(2)
                find("#gallery button").nth(1).click()
                expect(find("#detailPhoto img")).to_have_attribute("src","images/extra.webp")
            else:
                expect(find("#gallery")).to_be_hidden()
            page.keyboard.press("Escape")
        find("#recentTab").click()
        expect(find(".card")).to_have_count(2)
        expect(find(".card").first).to_have_attribute("data-pid","1")
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        find(".recentInfo button").click()
        expect(find("#recentTab")).to_be_hidden()
        find(".inspect").first.click()
        page.reload()
        expect(find("#recentTab")).to_be_hidden()
        assert not errors,errors
        page.close()
        print(width,"passed")
