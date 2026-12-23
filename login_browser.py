"""Offline browser checks. Mock SDK and API only, no real provider access."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import shutil
import sys

web = Path(__file__).resolve().parent.parent / "Shopeazzry"
mock = """
const user = {uid:"buyer",displayName:"Sam Rivers",email:"buyer@example.invalid",getIdToken:async()=>"fixture"};
let changed;
export const initializeAuth=()=>({currentUser:sessionStorage.fixture?user:null,authStateReady:async()=>{}});
export const onAuthStateChanged=(auth,fn)=>changed=fn;
export const signOut=async()=>{delete sessionStorage.fixture;changed(null)};
export const signInWithPopup=async()=>{sessionStorage.fixture="1";changed(user)};
export const createUserWithEmailAndPassword=signInWithPopup;
export const signInWithEmailAndPassword=signInWithPopup;
export const sendPasswordResetEmail=async()=>{};
export const updateProfile=async()=>{};
export class GoogleAuthProvider {}
export class RecaptchaVerifier {clear(){}}
export const signInWithPhoneNumber=async()=>({confirm:signInWithPopup});
"""
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    for width in [390,1280]:
        page = browser.new_page(viewport={"width":width,"height":844})
        page.emulate_media(color_scheme="dark" if width==390 else "light")
        def capture(name,selector):
            panel = page.locator(selector)
            assert panel.evaluate("e=>e.scrollWidth<=e.clientWidth")
            if len(sys.argv)>1:
                page.screenshot(path=Path(sys.argv[1])/f"{name}-{width}.png")
        page.set_default_timeout(4000)
        test_phone = False
        tokens = []
        def route(r):
            url = r.request.url
            if "firebase-auth.js" in url or "firebase-app.js" in url:
                return r.fulfill(body=mock if "firebase-auth" in url else "export const initializeApp=()=>({});",
                                 content_type="text/javascript",headers={"Access-Control-Allow-Origin":"*"})
            if "/api/account/orders" in url:
                tokens.append(r.request.headers.get("authorization"))
                return r.fulfill(json={"orders":[]})
            if url.endswith("/api/products"):
                return r.fulfill(json=[])
            name = url.split("/")[-1] or "index.html"
            if name not in ["index.html","styles.css","login.js"]:
                return r.abort()
            text = (web/name).read_text().replace("https://shopeazzry-api.onrender.com","https://shopeazzy.com")
            if test_phone:
                text = text.replace("const phoneEnabled = false","const phoneEnabled = true")
            r.fulfill(body=text,content_type={"index.html":"text/html","styles.css":"text/css","login.js":"text/javascript"}[name])
        page.route("**/*",route)
        page.goto("https://store.invalid/")
        page.click("#openLogin")
        expect(page.locator("#loginMessage")).to_contain_text("not configured")
        expect(page.locator("#loginPassword")).to_be_hidden()
        page.click("#guestBrowse")
        page.goto("https://shopeazzy.com/")
        page.click("#openLogin")
        expect(page.locator("#googleLogin")).to_be_visible()
        expect(page.locator("#phoneLogin")).to_be_hidden()
        capture("login","#loginBox")
        page.click("#showPass")
        expect(page.locator("#loginPassword")).to_have_attribute("type","text")
        page.click("#guestBrowse")
        for method in ["email","register","google","phone"]:
            if method=="phone":
                test_phone = True
                page.reload()
            page.click("#openLogin")
            if method=="phone":
                page.click("#phoneLogin")
                page.fill("#mobileNumber","9000000000")
                page.click("#sendCode")
                page.fill("#otpCode","123456")
                page.click("#sendCode")
            elif method=="google":
                page.click("#googleLogin")
            else:
                page.fill("#loginEmail","buyer@example.invalid")
                page.click("#resetPassword")
                expect(page.locator("#loginMessage")).to_contain_text("inbox")
                if method=="register":
                    page.click("#register")
                page.fill("#loginPassword","fixture-only")
                page.click("#emailForm .primary")
            expect(page.locator("#openLogin")).to_have_text("My account")
            page.click("#openLogin")
            expect(page.locator("#avatar")).to_have_text("SR")
            if method=="email":
                capture("account","#loginBox")
            page.fill("#profileName","Fixture")
            page.click("#profileForm button")
            expect(page.locator("#loginMessage")).to_have_text("Name saved.")
            page.click("#profileOrders")
            expect(page.locator("#historyStatus")).to_contain_text("No orders")
            assert tokens[-1]=="Bearer fixture"
            if method=="email":
                capture("orders","#orderHistory")
                page.click("#browseOrders")
                expect(page.locator("#orderHistory")).to_be_hidden()
            else:
                page.click("#closeHistory")
            page.click("#openLogin")
            page.click("#logout")
            expect(page.locator("#openLogin")).to_have_text("Sign in")
            page.click(".hero [data-orders]")
            expect(page.locator("#historyStatus")).to_contain_text("No orders")
            assert tokens[-1] is None
            page.click("#closeHistory")
        page.close()
        print(width,"passed")
    browser.close()
