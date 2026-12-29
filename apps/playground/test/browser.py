"""Real Chromium verification against a local app; never contact providers.

Installed checkout goes through the real protected forms. A loopback-only
CONNECT proxy supplies a disposable HTTPS sentinel, not a provider service.
Only the exact local app bypasses the proxy; all other traffic is refused
except the synthetic host tunnel, which can only reach our loopback listener.
"""
import base64
from contextlib import ExitStack, closing, contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import pathlib
import re
import select
import socket
import sqlite3
import ssl
import subprocess
import tempfile
import threading
from urllib.parse import parse_qs, urljoin

from playwright.sync_api import sync_playwright, expect

SENTINEL_HOST = "checkout.synthetic.test"
SENTINEL_ORIGIN = "https://" + SENTINEL_HOST


def sends(journal):
    # Independent committed synthetic transport journal; never write to it or
    # use private engine state to infer a payment. Read only these three fields.
    with closing(sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True)) as db:
        return db.execute(
            "SELECT reference, amount, currency FROM sends ORDER BY reference"
        ).fetchall()


@contextmanager
def serving(handler, tls=None):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    if tls:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_port
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        assert not thread.is_alive()


@contextmanager
def local_browser(pw, origin, journal=None):
    """Network fence for all Chromium navigation, including redirects that
    Playwright's route callback cannot see. No destination DNS resolver or
    generic proxy forwarding exists; the synthetic tunnel's target is fixed.
    """
    assert re.fullmatch(r"http://127\.0\.0\.1:3042[0-9]", origin)
    pin = None
    landing_port = None

    class QuietHandler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            # Do not record checkout capabilities or synthetic references.
            pass

    class Landing(QuietHandler):
        def do_GET(self):
            known = {"/pay/" + reference for reference, _, _ in sends(journal)}
            if (self.headers.get("Host") != SENTINEL_HOST or self.path not in known
                    or self.headers.get("Cookie") or self.headers.get("Referer")):
                self.send_error(403)
                return
            body = b"<h1>Synthetic handoff only</h1><p>No payment was captured.</p>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Security-Policy", "default-src 'none'")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class Proxy(QuietHandler):
        def do_CONNECT(self):
            if self.path != SENTINEL_HOST + ":443" or landing_port is None:
                self.send_error(403)
                return
            # Fixed numeric loopback endpoint, not the CONNECT authority.
            with socket.create_connection(("127.0.0.1", landing_port), timeout=5) as upstream:
                self.send_response(200, "Connection Established")
                self.end_headers()
                self.wfile.flush()
                peers = (self.connection, upstream)
                try:
                    while True:
                        readable, _, _ = select.select(peers, (), (), 10)
                        if not readable:
                            return
                        for source in readable:
                            data = source.recv(65536)
                            if not data:
                                return
                            (upstream if source is self.connection else self.connection).sendall(data)
                except (ConnectionResetError, BrokenPipeError):
                    # Browser closes its isolated TLS tunnel at context teardown.
                    return

        def do_GET(self):
            self.send_error(403)

        do_POST = do_GET

    with ExitStack() as stack:
        if journal is not None:
            # Trust just this disposable fixture's SPKI, never disable
            # certificate verification globally or change an OS trust store.
            directory = pathlib.Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="rqxp042_tls_")))
            key, cert = directory / "key.pem", directory / "cert.pem"
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                 "-keyout", str(key), "-out", str(cert), "-days", "1",
                 "-subj", "/CN=" + SENTINEL_HOST,
                 "-addext", "subjectAltName=DNS:" + SENTINEL_HOST],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            pubkey = subprocess.check_output(["openssl", "x509", "-in", str(cert), "-pubkey", "-noout"])
            der = subprocess.check_output(["openssl", "pkey", "-pubin", "-outform", "DER"], input=pubkey)
            pin = base64.b64encode(hashlib.sha256(der).digest()).decode("ascii")
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            landing_port = stack.enter_context(serving(Landing, tls))
        proxy_port = stack.enter_context(serving(Proxy))
        args = [
            "--proxy-server=http://127.0.0.1:" + str(proxy_port),
            # Remove implicit loopback bypasses; only the app's exact host:port
            # is direct. No external DNS, direct QUIC or mDNS.
            "--proxy-bypass-list=<-loopback>;" + origin.removeprefix("http://"),
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--disable-quic",
        ]
        if pin:
            args.append("--ignore-certificate-errors-spki-list=" + pin)
        launch = {"headless": True, "chromium_sandbox": True, "args": args}
        if os.getenv("RQXP042_BROWSER_EXECUTABLE"):
            launch["executable_path"] = os.environ["RQXP042_BROWSER_EXECUTABLE"]
        browser = pw.chromium.launch(**launch)
        try:
            yield browser
        finally:
            browser.close()


def restrict(origin):
    def handle(route):
        url = route.request.url
        if url.startswith(origin + "/") or re.fullmatch(
            r"https://checkout\.synthetic\.test/pay/[A-Za-z0-9_-]+", url
        ):
            route.continue_()
        else:
            route.abort()
    return handle


def post(context, origin, payload, expected=200, headers=None):
    response = context.request.post(origin + "/api/shop", data=payload,
        headers={"origin": origin, "sec-fetch-site": "same-origin", **(headers or {})},
        max_redirects=0)
    assert response.status == expected, (response.status, payload.get("action"))
    return response.json()


def form(page, label, origin):
    expect(page.get_by_role("button", name=label, exact=True)).to_be_visible()
    assert page.locator("script").count() == 0
    form = page.locator("form")
    assert form.count() == 1 and form.get_attribute("method") == "post"
    action = urljoin(origin, form.get_attribute("action"))
    assert re.fullmatch(re.escape(origin) + r"/api/pay/checkout/[A-Za-z0-9_-]{43}/start", action)
    proof = form.locator('input[name="proof"]').get_attribute("value")
    assert proof and re.fullmatch(r"[0-9]{1,16}\.[A-Za-z0-9_-]{43}", proof), "Missing protected proof"
    return action, proof


def submit(page, label, origin, journal, previous, order, expected_proof=None):
    action, proof = form(page, label, origin)
    if expected_proof is not None:
        assert proof == expected_proof, "Replay did not preserve the original proof"
    with page.expect_response(lambda r: r.request.method == "POST" and r.url == action) as event:
        page.get_by_role("button", name=label, exact=True).click()
    response = event.value
    assert response.status == 303, "Protected browser submission did not redirect"
    assert parse_qs(response.request.post_data, strict_parsing=True) == {"proof": [proof]}, "Unexpected form terms"
    assert response.headers.get("referrer-policy") == "no-referrer"
    committed = sends(journal)
    if expected_proof is None:
        added = set(committed) - set(previous)
        assert len(added) == 1 and len(committed) == len(previous) + 1, "Expected one committed send"
        reference, amount, currency = added.pop()
        assert amount == str(order["quote"]["totalMinor"]) and currency == order["quote"]["currency"]
    else:
        assert committed == previous, "Replay committed another send"
        reference = next(ref for ref, amount, currency in committed
                         if amount == str(order["quote"]["totalMinor"]) and currency == order["quote"]["currency"])
    location = SENTINEL_ORIGIN + "/pay/" + reference
    assert response.headers.get("location") == location, "Redirect mismatched exact approved synthetic destination"
    # Actual local TLS fixture, reached through the closed CONNECT tunnel.
    page.wait_for_url(location)
    expect(page.get_by_role("heading", name="Synthetic handoff only", exact=True)).to_be_visible()
    expect(page.get_by_text("No payment was captured.", exact=True)).to_be_visible()
    assert page.url == location
    return location, proof, committed


def main():
    origin = os.environ["RQXP042_ORIGIN"]
    assert re.fullmatch(r"http://127\.0\.0\.1:3042[0-9]", origin)
    out = pathlib.Path(os.environ["RQXP042_EVIDENCE"])
    out.mkdir(exist_ok=True, parents=True)
    authority = os.getenv("RQXP042_TEST_AUTHORITY_DIR") if os.getenv("RQXP042_INSTALLATION_MODULE") else None
    journal = None
    if authority:
        directory = pathlib.Path(authority)
        assert directory.is_absolute() and directory.name.startswith("rqxp042_authority_")
        journal = directory / "authority.sqlite"
    errors = []
    with sync_playwright() as pw, local_browser(pw, origin, journal) as browser:
        desktop = browser.new_context(viewport={"width": 1440, "height": 1000}, service_workers="block")
        desktop.route("**/*", restrict(origin))
        page = desktop.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(origin)
        expect(page.get_by_role("heading", name="Objects & editions")).to_be_visible()
        page.keyboard.press("Tab")
        expect(page.get_by_role("link", name="Skip to products")).to_be_focused()
        page.keyboard.press("Enter")
        page.get_by_role("button", name="Add Field Notes to bag").click()
        page.get_by_role("button", name="Approve basket").click()
        expect(page.get_by_text("Approved total", exact=True)).to_be_visible()
        expect(page.get_by_text("No verified receipt.", exact=False)).to_be_visible()
        page.screenshot(path=str(out / "desktop-approved.png"), full_page=True)
        state = desktop.request.get(origin + "/api/shop").json()
        order = state["orders"][0]
        assert order["receipt"] is None
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.reload()
        expect(page.get_by_text("Approved total", exact=True)).to_be_visible()
        expect(page.get_by_text("No verified receipt.", exact=False)).to_be_visible()
        post(desktop, origin, {"action": "refresh", "orderId": order["id"], "receipt": "fake"}, 400)
        post(desktop, origin, {"action": "refresh", "orderId": order["id"]}, 403, {"origin": "http://wrong.invalid"})
        mobile = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
                                     service_workers="block")
        mobile.route("**/*", restrict(origin))
        m = mobile.new_page()
        m.on("pageerror", lambda e: errors.append(str(e)))
        m.goto(origin)
        expect(m.get_by_role("heading", name="Objects & editions")).to_be_visible()
        expect(m.get_by_role("heading", name="No orders yet")).to_be_visible()
        assert m.evaluate("document.documentElement.scrollWidth <= innerWidth")
        # Explicit mobile guest/session, independent of the desktop cookie.
        post(mobile, origin, {"action": "guest"}, 201)
        post(mobile, origin, {"action": "refresh", "orderId": order["id"]}, 404)
        m.screenshot(path=str(out / "mobile-isolated.png"), full_page=True)
        cookies = desktop.cookies()
        guest = [c for c in cookies if c["name"] == "rqxp042_guest"]
        assert len(guest) == 1 and guest[0]["httpOnly"] and guest[0]["sameSite"] == "Strict"
        assert guest[0]["value"] not in page.content()
        assert guest[0]["value"] not in m.content()
        if state["enabled"]:
            assert journal is not None and sends(journal) == [], "Installed browser needs a fresh synthetic send journal"
            page.get_by_role("button", name="Continue to checkout").click()
            expect(page.get_by_role("button", name="Continue to payment")).to_be_visible()
            hosted = page.url
            assert page.locator("script").count() == 0
            assert mobile.request.get(hosted, max_redirects=0).status == 404
            nojs = browser.new_context(java_script_enabled=False, service_workers="block")
            nojs.add_cookies(cookies)
            nojs.route("**/*", restrict(origin))
            h = nojs.new_page()
            h.on("pageerror", lambda e: errors.append(str(e)))
            real_get = h.goto(hosted)
            assert real_get.status == 200
            _, original_proof = form(h, "Continue to payment", origin)
            # Replay the exact previously received document, not a freshly
            # generated time-bound proof. Keep all security headers and HTML;
            # only remove HTTP transfer encodings already decoded by Playwright.
            prior_html = real_get.body()
            prior_headers = {k: v for k, v in real_get.headers.items()
                             if k not in {"content-length", "content-encoding", "transfer-encoding", "connection"}}
            h.screenshot(path=str(out / "hosted-no-js.png"))
            location, actual_proof, committed = submit(h, "Continue to payment", origin, journal, [], order)
            assert actual_proof == original_proof and len(committed) == 1
            h.screenshot(path=str(out / "hosted-synthetic-landing.png"))
            replay = nojs.new_page()
            replay.on("pageerror", lambda e: errors.append(str(e)))
            replay.route(hosted, lambda route: route.fulfill(status=200, headers=prior_headers, body=prior_html),
                         times=1)
            assert replay.goto(hosted).status == 200
            same_location, same_proof, again = submit(
                replay, "Continue to payment", origin, journal, committed, order, expected_proof=original_proof
            )
            assert same_location == location and same_proof == original_proof and again == committed
            print("PASS hosted protected browser POST: exact 303, local TLS landing, same proof and Location on replay, one committed send")
            nojs.close()
            # Custom has its own authenticated narrow mobile presentation and
            # real no-script protected form, not a desktop capability replay.
            post(mobile, origin, {"action": "approve", "basket": [{"sku": "studio-atlas", "quantity": 1}],
                                  "command": "browser-custom", "presentation": "custom"})
            mobile_order = mobile.request.get(origin + "/api/shop").json()["orders"][0]
            assert mobile_order["id"] != order["id"] and mobile_order["receipt"] is None
            url = post(mobile, origin, {"action": "checkout", "orderId": mobile_order["id"]})["url"]
            assert re.fullmatch(r"/custom/[A-Za-z0-9_-]{43}", url)
            assert desktop.request.get(origin + url, max_redirects=0).status == 404
            m.goto(origin + url)
            expect(m.get_by_role("button", name="Continue to synthetic provider", exact=True)).to_be_visible()
            assert m.locator("script").count() == 0
            assert m.evaluate("document.documentElement.scrollWidth <= innerWidth")
            m.screenshot(path=str(out / "custom-mobile.png"))
            custom_location, _, final_sends = submit(
                m, "Continue to synthetic provider", origin, journal, committed, mobile_order
            )
            assert custom_location != location and len(final_sends) == 2
            m.screenshot(path=str(out / "custom-synthetic-landing.png"))
            for context in (desktop, mobile):
                final = context.request.get(origin + "/api/shop").json()
                assert len(final["orders"]) == 1 and final["orders"][0]["receipt"] is None
                assert context.request.get(origin + "/api/download/studio-atlas", max_redirects=0).status == 404
            print("PASS mobile custom protected browser POST: exact distinct 303, local TLS landing, two total committed sends, no receipt/access")
        else:
            expect(page.get_by_role("button", name="Continue to checkout")).to_be_disabled()
            expect(m.get_by_text("Catalog & approval mode")).to_be_visible()
        assert not errors, "Browser page errors: " + str(len(errors))
        print("Chromium", browser.version, "desktop + mobile, keyboard, reload, owner isolation, tampering; mode:",
              "qualified synthetic" if state["enabled"] else "production catalog-only")
        desktop.close()
        mobile.close()


if __name__ == "__main__":
    main()
