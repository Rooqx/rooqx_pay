"""Actual ReturnPanel DOM against separately isolated merchant-boundary
fixtures. The page/assets are the real built app; only /api/shop is intercepted.
Positive receipt/refund DTOs never enter the installed engine or app server.
Run alongside browser.py, not instead of installed verification.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import sync_playwright, expect

from browser import local_browser

origin = os.environ["RQXP042_ORIGIN"]
assert re.fullmatch(r"http://127\.0\.0\.1:3042[0-9]", origin)
out = Path(os.environ["RQXP042_EVIDENCE"])
out.mkdir(parents=True, exist_ok=True)


class MerchantFixture:
    """Fresh actual merchant SQLite store in a separately cleaned stdio child."""
    def __init__(self):
        self.child = subprocess.Popen(
            ["node", str(Path(__file__).with_name("return-ui-fixture.ts"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        self.attempts = []
        self.next_result = {"status": "succeeded", "drop": True}

    def rpc(self, payload):
        assert self.child.stdin and self.child.stdout
        self.child.stdin.write(json.dumps(payload) + "\n")
        self.child.stdin.flush()
        response = self.child.stdout.readline()
        assert response, "merchant fixture stopped"
        return json.loads(response)

    def shop(self, route):
        if route.request.url != origin + "/api/shop":
            if route.request.url.startswith(origin + "/"):
                route.continue_()
            else:
                route.abort()
            return
        if route.request.method == "GET":
            response = self.rpc({"kind": "get"})
        else:
            body = route.request.post_data_json
            assert body["action"] == "return", "Unexpected fixture action"
            intent = {"orderId": body["orderId"], "id": body["returnId"], "previousId": body["previousId"],
                      "items": body["items"], "shippingMinor": body["shippingMinor"]}
            self.attempts.append(intent)
            response = self.rpc({"kind": "return", "intent": intent, **self.next_result})
        if response.get("drop"):
            route.abort()
        else:
            route.fulfill(status=response["status"], json=response["data"], headers={"Cache-Control": "no-store"})

    def rows(self):
        result = self.rpc({"kind": "counts"})
        assert result["status"] == 200
        return result["data"]

    def close(self):
        if self.child.stdin:
            self.child.stdin.close()
        try:
            assert self.child.wait(timeout=10) == 0
        except subprocess.TimeoutExpired:
            self.child.terminate()
            self.child.wait(timeout=10)
            raise


@contextmanager
def fixture():
    run = MerchantFixture()
    try:
        yield run
    finally:
        run.close()


def choose(page, first=False, over_limit=None):
    page.get_by_role("button", name="Start a return" if first else "Start another return", exact=True).click()
    # Item is a native select: match its exact accessible role/name, not the
    # label-text locator that includes all the nested option text.
    item = page.get_by_role("combobox", name="Item", exact=True)
    expect(item).to_be_visible()
    item.select_option("field-notes")
    quantity = page.get_by_label("Quantity", exact=True)
    button = page.get_by_role("button", name="Record new return request", exact=True)
    if over_limit is not None:
        quantity.fill(str(over_limit))
        expect(button).to_be_disabled()
    quantity.fill("1")
    expect(button).to_be_enabled()
    return button


def lifecycle(browser):
    with fixture() as f:
        context = browser.new_context(viewport={"width": 1440, "height": 1000}, service_workers="block")
        context.route("**/*", f.shop)
        try:
            page = context.new_page()
            page.goto(origin)
            button = choose(page, True)
            # Synchronous duplicate click before React has re-rendered.
            button.evaluate("(b) => { b.click(); b.click(); }")
            expect(page.get_by_text("Saved request reconciled with server record: Refund confirmed.", exact=True)).to_be_visible()
            assert f.rows()["rows"] == 1 and len(f.attempts) == 1
            assert f.rows()["book"]["rows"][0]["amount"] == 1613
            page.reload()
            expect(page.get_by_role("button", name="Start another return")).to_be_enabled()
            assert f.rows()["rows"] == 1
            # Another tab opens the exact same generation. Its stale draft cannot
            # admit a second command even if the browser had not refreshed yet.
            tab = context.new_page()
            tab.goto(origin)
            stale = choose(tab)
            f.next_result.update(status="failed", drop=False)
            choose(page).click()
            expect(page.get_by_text("Definitive failure · allocation released", exact=False).first).to_be_visible()
            assert f.rows()["rows"] == 2 and f.rows()["book"]["rows"][1]["amount"] == 1612
            assert f.attempts[0]["id"] != f.attempts[1]["id"]
            # Storage reconciliation is asynchronous; either suppress the stale
            # draft locally or the authoritative generation returns an exact replay.
            if stale.is_visible() and stale.is_enabled():
                stale.click()
            tab.get_by_role("button", name="Reload orders").click()
            expect(tab.get_by_text("Definitive failure · allocation released", exact=False).first).to_be_visible()
            assert f.rows()["rows"] == 2
            tab.close()
            f.next_result.update(status="pending", drop=False, approve=False)
            choose(page).click()
            expect(page.get_by_text("Awaiting merchant approval; no refund has been confirmed.", exact=False).first).to_be_visible()
            assert f.rows()["rows"] == 3 and f.rows()["book"]["rows"][2]["state"] == "reserved"
            expect(page.get_by_role("button", name="Start another return")).to_have_count(0)
            page.reload()
            retry = page.get_by_role("button", name="Retry recorded request")
            expect(retry).to_be_enabled()
            f.next_result.update(approve=True, status="pending")
            retry.click()
            expect(page.get_by_text("Existing request replayed.", exact=False)).to_be_visible()
            assert f.rows()["rows"] == 3 and f.attempts[-1] == f.attempts[-2]
            current = f.rows()["book"]["rows"][-1]
            assert current["state"] == "pending"
            assert f.rpc({"kind": "observe", "id": current["id"], "status": "reversed"})["status"] == 200
            page.get_by_role("button", name="Reload orders").click()
            expect(page.get_by_text("Reversed · independent review required", exact=False).first).to_be_visible()
            expect(page.get_by_role("button", name="Start another return")).to_have_count(0)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=str(out / "return-desktop-fixture.png"), full_page=True)
            # Same authenticated fixture on a new context with no localStorage:
            # the server's durable exact request/quantity is sufficient.
            mobile = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
                                         service_workers="block")
            try:
                mobile.route("**/*", f.shop)
                m = mobile.new_page()
                m.goto(origin)
                expect(m.get_by_text("Reversed · independent review required", exact=False).first).to_be_visible()
                expect(m.get_by_role("button", name="Start another return")).to_have_count(0)
                assert m.evaluate("document.documentElement.scrollWidth <= innerWidth")
                m.screenshot(path=str(out / "return-mobile-fixture.png"), full_page=True)
            finally:
                mobile.close()
            print("Actual ReturnPanel DOM desktop/mobile; duplicate click, lost reply, reload, stale tab, failed/new intent, no approval, retry and reversed. Merchant fixture rows:", f.rows()["rows"])
        finally:
            context.close()


def exhaustion(browser):
    # Separate merchant-only fixture: reversal fences must not be mistaken for
    # quantity exhaustion. Here all three one-unit allocations genuinely exhaust
    # the fixture's original approved quantity and exact minor-unit budget.
    with fixture() as f:
        f.next_result.update(drop=False)
        context = browser.new_context(viewport={"width": 1440, "height": 1000}, service_workers="block")
        context.route("**/*", f.shop)
        try:
            page = context.new_page()
            page.goto(origin)
            final_tab = None
            stale = None
            for i, amount in enumerate((1613, 1612, 1613)):
                if i == 2:
                    final_tab = context.new_page()
                    final_tab.goto(origin)
                    stale = choose(final_tab, over_limit=2)
                button = choose(page, first=i == 0, over_limit=4 - i)
                button.evaluate("(b) => { b.click(); b.click(); }")
                expect(page.get_by_text("Saved request reconciled with server record: Refund confirmed.", exact=True)).to_be_visible()
                book = f.rows()["book"]
                assert len(book["rows"]) == i + 1 and book["rows"][i]["amount"] == amount
                assert len({row["id"] for row in book["rows"]}) == i + 1
                assert book["remaining"] == [{"lineId": "field-notes", "quantity": 2 - i}]
            assert final_tab is not None and stale is not None
            if stale.is_visible() and stale.is_enabled():
                stale.click()
            final_tab.get_by_role("button", name="Reload orders").click()
            expect(final_tab.get_by_text("No further eligible item quantity remains.", exact=True)).to_be_visible()
            expect(final_tab.get_by_role("button", name="Start another return")).to_have_count(0)
            book = f.rows()["book"]
            assert f.rows()["rows"] == 3 and book["next"] is None
            assert sum(row["amount"] for row in book["rows"]) == 4838
            assert book["remaining"] == [{"lineId": "field-notes", "quantity": 0}]
            assert len({attempt["id"] for attempt in f.attempts}) == 3, "Final unit admitted under a new request ID"
            page.reload()
            expect(page.get_by_text("No further eligible item quantity remains.", exact=True)).to_be_visible()
            expect(page.get_by_role("button", name="Start another return")).to_have_count(0)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=str(out / "return-exhausted.png"), full_page=True)
            print("PASS exact merchant fixture exhaustion: 1613 + 1612 + 1613 = 4838, final unit not requested twice, stale tab and reload blocked")
        finally:
            context.close()


with sync_playwright() as pw, local_browser(pw, origin) as browser:
    lifecycle(browser)
    exhaustion(browser)
