"""Verify fill, edit, order and disconnect on a disposable county. Never run on a scored arm."""

import json
import os
from playwright.sync_api import expect, sync_playwright
import controller as game
import review_controller as rc


def choose():
    for _ in range(5):
        for b in game.tokens:
            p = rc.portal(b)
            if (p.get("restockPlan") or {}).get("suggestedUnits", 0) > 1:
                return b, p
        game.http("/api/tick", dict(minutes=1440))
    raise RuntimeError("No billable restock available")


def main():
    assert os.environ.get("DISPOSABLE_RESTOCK_FORK") == "yes"
    assert game.http("/health")["day"] in (206, 330)
    b, portal = choose()
    plan = portal["restockPlan"]
    qty = plan["suggestedUnits"]
    submitted = qty - 1
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--enable-unsafe-swiftshader"])
        page = browser.new_page(viewport=dict(width=390, height=920))
        errors = []
        page.on("pageerror", lambda _: errors.append("page error"))
        page.set_default_timeout(35000)
        page.goto(game.base + "/?town=wallowa-county-or&live=1&paused=1", wait_until="domcontentloaded")
        expect(page.locator("#god-connect")).to_have_text("Disconnect")
        page.locator("#god-search").fill(portal["name"])
        page.locator("#god-dir button").filter(has_text=portal["name"]).first.click()
        page.locator("#god-inspector .primary").click()
        page.locator("#bz-token").fill(rc.owners[b])
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-connect")).to_have_text("Disconnect")
        page.locator("#bz-brief-items button").first.click()
        preview = page.locator(".bz-restock-preview")
        expect(preview).to_contain_text("10 am")
        if plan["event"]:
            expect(preview).to_contain_text(plan["event"])
        expect(preview).to_contain_text(f"{qty} units")
        assert page.evaluate("document.documentElement.scrollWidth-innerWidth") <= 1
        page.locator(".bz-use-order").click()
        field = page.locator("#bz-order-units")
        expect(field).to_have_value(str(qty))
        expect(field).to_be_focused()
        assert rc.portal(b)["incomingTrucks"] == portal["incomingTrucks"]
        field.fill(str(submitted))
        page.set_viewport_size(dict(width=1366, height=960))
        with page.expect_response(lambda r: r.url.endswith("/api/my-business/action")) as response:
            page.locator("#bz-order").click()
        assert response.value.ok
        updated = rc.portal(b)
        assert len(updated["incomingTrucks"]) == len(portal["incomingTrucks"]) + 1
        assert updated["incomingTrucks"][-1]["units"] == submitted
        assert updated["restockPlan"]["suggestedUnits"] <= 1
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-ops-info")).to_be_empty()
        expect(field).to_have_value("100")
        assert not errors
        browser.close()
    print(json.dumps(dict(quoted=qty, ordered=submitted, draftDidNotBuy=True,
                          recalculated=True, cleared=True)), flush=True)


if __name__ == "__main__":
    main()
