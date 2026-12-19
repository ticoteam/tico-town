"""Exercise the real invoice buttons on an isolated, disposable winter fork only."""

import json
import os
from urllib.error import HTTPError

from playwright.sync_api import expect, sync_playwright
import controller as game
import review_controller as rc


def run():
    assert os.getenv("DISPOSABLE_WINTER_FORK") == "yes"
    health = game.http("/health")
    assert health["town"] == "wallowa-county-or" and health["day"] in (330, 335)
    assert health["minute"] == 0
    if health["day"] == 330:
        for _ in range(5):
            game.http("/api/tick", dict(minutes=1440))
    business = "cheyenne-cafe"
    other = "old-towns-cafe"
    p = rc.portal(business)
    rent = next(b for b in p["openBills"] if b["kind"] == "rent" and b["requiresOwnerApproval"])
    invoice = next(b for b in p["openBills"] if b.get("refOrderId"))
    for bill in (rent, invoice):
        if any(a.get("billId") == bill["id"] for a in p["pendingAsks"]):
            continue
        r = game.call(business, "ask_owner", dict(topic="large_bill", billId=bill["id"],
                      question="Review the invoice. <b>Check terms</b>"))
        assert r["ok"]
    assert not game.call(business, "pay_bill", dict(billId=rent["id"]))["ok"]
    pending = rc.portal(business)["pendingAsks"]
    rent_id = next(a["id"] for a in pending if a["billId"] == rent["id"])
    reply = dict(askId=rent_id, decision="approve", note="Lease confirmed")
    def expect_refused(identity):
        try:
            game.http("/api/owner-reply", reply, rc.owners[identity])
        except HTTPError as exc:
            assert exc.code == 409
        else:
            raise AssertionError("Unexpected approval")
    expect_refused(other)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(args=["--enable-unsafe-swiftshader"])
        page = browser.new_page(viewport=dict(width=390, height=890))
        page.set_default_timeout(30000)
        errors = []
        page.on("pageerror", lambda _: errors.append("page"))
        page.goto(game.base + "/?town=wallowa-county-or&live=1&paused=1", wait_until="domcontentloaded")
        expect(page.locator("#god-connect")).to_have_text("Disconnect")
        page.locator("#god-search").fill(p["name"])
        page.locator("#god-dir button").filter(has_text=p["name"]).first.click()
        page.locator("#god-inspector .primary").click()
        page.locator("#bz-token").fill(rc.owners[business])
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-connect")).to_have_text("Disconnect")
        page.locator("#bz-brief-items button").last.click()
        cards = page.locator("#bz-asks .bz-ask")
        expect(cards).to_have_count(2)
        rent_card = cards.filter(has_text=rent["id"])
        supplier_card = cards.filter(has_text=invoice["id"])
        expect(cards.locator("b")).to_have_count(0)
        expect(rent_card).to_contain_text(rent["issuer"])
        expect(rent_card).to_contain_text("due in 4d")
        expect(rent_card.locator(".bz-record")).to_contain_text("Matches business record")
        expect(rent_card).not_to_contain_text("[object Object]")
        expect(supplier_card).to_contain_text(invoice["refOrderId"])
        assert page.evaluate("document.documentElement.scrollWidth-innerWidth") <= 1
        rent_card.locator("input").fill(reply["note"])
        game.http("/api/tick", dict(minutes=60))
        expect(rent_card).to_contain_text("60 sim min left")
        expect(rent_card.locator("input")).to_have_value(reply["note"])
        supplier_card.locator(".deny").click()
        expect(cards).to_have_count(1)
        expect(rent_card.locator("input")).to_have_value(reply["note"])
        page.set_viewport_size(dict(width=1366, height=900))
        rent_card.locator(".ok").click()
        expect(cards).to_have_count(0)
        expect_refused(business)
        history = page.locator("#bz-asks details")
        history.locator("summary").click()
        expect(history).to_contain_text("Approval unused")
        expect(history).to_contain_text("Denied")
        expect(history).to_contain_text(reply["note"])
        assert game.call(business, "pay_bill", dict(billId=rent["id"]))["ok"]
        assert not game.call(business, "pay_bill", dict(billId=rent["id"]))["ok"]
        expect(history).to_contain_text("Paid using approval")
        assert history.evaluate("e => e.open")
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-asks")).to_be_empty()
        assert not errors
        browser.close()
    print(json.dumps(dict(widths=[390,1366], approved=1, denied=1, paid=1,
                          duplicateRefused=True, wrongOwnerRefused=True, cleared=True)), flush=True)


if __name__ == "__main__":
    run()
