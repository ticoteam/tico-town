"""Check one day of routine owner review on a disposable summer fork.

Advance both businesses to day index 200, before the day's decisions. This
script consumes that shift. It never contacts a model or a real owner.
"""

import json
import os
from playwright.sync_api import sync_playwright, expect
import controller as game
import review_controller as rc


def run():
    if os.getenv("DISPOSABLE_DUE_FORK") != "yes":
        raise RuntimeError("Use a disposable summer checkpoint")
    state = game.http("/health")
    assert (state["day"], state["minute"]) == (200, 0)
    business = "old-towns-cafe"
    p = rc.portal(business)
    assert not rc.review_queue(p, 200, 1, False)
    proposed = rc.review_queue(p, 200, 1, True)
    assert len(proposed) == 2
    utility = next(bill for bill in proposed if bill["kind"] == "utilities")
    assert utility["record"]["source"] == "utility_account"
    submitted = rc.run(dict(op="ask", day=200, horizon=1, reviewDue=True))
    assert all(item["ok"] and item["routine"] for item in submitted)
    rc.run(dict(op="advance", day=200, minute=0, to=60))
    queries = rc.pending(200, True)
    checked = []
    for item in queries[business]["requests"]:
        amount = item["bill"]["totalDue"]
        verified = item["bill"]["id"] == utility["id"] and amount == utility["record"]["principal"]
        checked.append(dict(askId=item["askId"], billId=item["bill"]["id"],
                            decision="approve" if verified else "deny",
                            note="Utility account verified." if verified else "Missing original account."))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--enable-unsafe-swiftshader"])
        page = browser.new_page(viewport=dict(width=390, height=890))
        errors = []
        page.on("pageerror", lambda _: errors.append("error"))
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
        expect(cards.filter(has_text=utility["id"]).locator(".bz-record")).to_contain_text("Matches business record")
        result = rc.run(dict(op="answer", day=200, answers={business: checked}))
        assert sum(r["paid"] for r in result) == 1
        assert not game.call(business, "pay_bill", dict(billId=utility["id"]))["ok"]
        expect(cards).to_have_count(0, timeout=15000)
        history = page.locator("#bz-asks details")
        history.locator("summary").click()
        expect(history).to_contain_text("Paid at review")
        expect(history).to_contain_text("Denied")
        for width in (390, 1366):
            page.set_viewport_size(dict(width=width, height=890))
            assert page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 1
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-asks")).to_be_empty()
        assert not errors
        browser.close()
    print(json.dumps(dict(widths=[390, 1366], reviewed=2, paid=1, denied=1,
                          duplicateRefused=True, cleared=True)))


if __name__ == "__main__":
    run()
