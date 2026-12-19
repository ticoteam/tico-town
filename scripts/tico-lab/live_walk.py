"""Check the live town and account switching in a private Chromium session.

Use a disposable town with exactly two businesses. Never print or screenshot tokens.
"""

import json
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

base = os.getenv("TOWN_URL", "http://127.0.0.1:18987").rstrip("/")
tokens = json.loads(
    (Path(os.getenv("TOWN_DATA", "data")) / "tokens.owners").read_text()
)
assert len(tokens) == 2


def walk(page, width):
    errors = []
    page.on("pageerror", lambda _: errors.append("page error"))
    page.set_default_timeout(25000)
    page.goto(
        base + "/?town=wallowa-county-or&live=1&paused=1", wait_until="domcontentloaded"
    )
    expect(page.locator("#god-connect")).to_have_text("Disconnect")
    assert "Wallowa" in page.title()
    expect(page.locator("#god-play")).to_be_hidden()
    page.locator("#god-filter").select_option("mcp")
    expect(page.locator("#god-dir button")).to_have_count(2)
    names = []
    inns = []
    check_notes = os.getenv("TOWN_HANDOFF")  # Set after the first completed shift.
    if check_notes is not None:
        assert check_notes in ("0", "1")
        public = page.request.get(base + "/api/state").json()["orgActivity"]
        assert public and not any("handoff" in entry for entry in public)
    for business, token in tokens.items():
        info = page.request.get(
            base + "/api/my-business", headers={"Authorization": "Bearer " + token}
        ).json()
        if check_notes is not None:
            rows = info["orgActivity"]
            assert rows and all(r["businessId"] == business for r in rows)
            assert any(r.get("handoff") for r in rows) == (check_notes == "1")
        names.append(info["name"])
        inns.append((info.get("rooms") or {}).get("recent"))

    def select(name):
        page.locator("#god-search").fill(name)
        page.locator("#god-dir button").filter(has_text=name).first.click()
        expect(page.locator("#god-inspector")).to_contain_text(name)
        page.locator("#god-inspector .primary").click()
        expect(page.locator("#bz-mode-live")).to_have_attribute("aria-checked", "true")

    select(names[0])
    for i, token in enumerate(tokens.values()):
        page.locator("#bz-token").fill(token)
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-connect")).to_have_text("Disconnect")
        expect(page.locator("#biz-mode")).to_contain_text(names[i])
        expect(page.locator("#bz-brief")).to_be_visible()
        if check_notes is not None:
            expect(page.locator("#bz-ai-team .bz-ai-role")).to_have_count(3)
            cards = page.locator("#bz-ai-team .bz-ai-handoff")
            expect(cards).to_have_count(3 if check_notes == "1" else 0)
            if check_notes == "1":
                for index in range(3):
                    expect(cards.nth(index)).to_contain_text("· Day ")
        if inns[i]:
            expect(page.locator("#bz-ops-info .bz-occupancy")).to_contain_text("last night")
            expect(page.locator("#bz-ops-info .bz-occupancy")).to_contain_text("occupied")
        for days in [1, 3, 7, 14]:
            page.locator("#bz-horizon").select_option(str(days))
            expect(page.locator("#bz-brief-items strong")).to_have_count(4)
        for idx in range(4):
            page.locator("#bz-brief-items button").nth(idx).click()
            assert page.evaluate("document.activeElement.tagName") == "SECTION"
        assert page.evaluate("document.documentElement.scrollWidth-innerWidth") <= 1
        if i == 0:
            page.locator("#tab-god").click()
            select(names[1])
            expect(page.locator("#biz-mode")).to_contain_text(names[0])
            expect(page.locator("#bz-connect")).to_have_text("Disconnect")
        page.locator("#bz-connect").click()
        expect(page.locator("#bz-ai-team")).to_be_empty()
        expect(page.locator("#bz-brief-items")).to_be_empty()
        expect(page.locator("#bz-asks")).to_be_empty()
        expect(page.locator("#bz-ops-info")).to_be_empty()
        expect(page.locator("#bz-brief")).to_be_hidden()
    page.locator("#tab-god").click()
    page.locator("#god-search").fill("")
    page.locator("#god-recenter").click()
    page.locator("#god-connect").click()
    expect(page.locator("#god-play")).to_be_enabled()
    page.locator("#god-connect").click()
    expect(page.locator("#god-connect")).to_have_text("Disconnect")
    assert not errors
    print(json.dumps(dict(width=width, businesses=2, occupancy=sum(bool(x) for x in inns), handoffs=check_notes, ok=True)), flush=True)


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--enable-unsafe-swiftshader"])
        for w in (390, 1366):
            page = browser.new_page(viewport=dict(width=w, height=890))
            walk(page, w)
            page.close()
        browser.close()
