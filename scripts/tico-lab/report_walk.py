"""Run an offline Playwright walkthrough of every trial and business selection."""

from pathlib import Path
import json
import sys
from playwright.sync_api import expect, sync_playwright


def check(path, width, browser):
    page = browser.new_page(viewport=dict(width=width, height=1000), offline=True)
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)[:100]))
    page.goto(path.resolve().as_uri())
    expect(page.locator("#score .card")).to_have_count(3)
    count = page.locator("#trial option").count()
    if width in (390, 1280):
        page.screenshot(path=str(path.parent / f"preview-{width}.png"))
    turns = int(page.locator("#total dd").nth(1).inner_text().replace(",", ""))
    for key in ("portfolio", "session", "concurrency"):
        page.select_option("#groupBy", key)
        totals = page.locator("#groups tbody td:first-of-type").all_text_contents()
        assert sum(int(v.replace(",", "")) for v in totals) == turns
        assert page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 1
        assert "NaN" not in page.locator("#groups").inner_text()
    checks = 0
    for i in range(count):
        page.select_option("#trial", index=i)
        page.locator("#tracePanel summary").click()
        for scope in ("peak", "slow", "day"):
            page.select_option("#scope", scope)
            total = page.locator("#trace .turn-line").count()
            assert total >= 1
            if scope == "peak":
                assert total == page.locator(".turn-rail i").count()
                assert total == int(page.locator("#total dd").nth(2).inner_text())
            if scope == "slow":
                expect(page.locator(".turn-line.slow")).to_have_count(1)
            if scope == "day":
                assert str(total) + " turns" in page.locator("#loadDay").inner_text()
            assert page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 1
        page.locator("#tracePanel summary").click()
        page.locator("#prev").click()
        page.locator("#next").click()
        expect(page.locator("#next")).to_be_disabled()
        for k in range(3):
            page.select_option("#store", index=k)
            expect(page.locator("#summary tbody tr")).to_have_count(
                18 + int(k == 0) + int(page.locator('#metric option[value="booked"]').count() > 0)
            )
            for j in range(page.locator("#metric option").count()):
                page.select_option("#metric", index=j)
                expect(page.locator("#daily strong")).to_have_count(3)
                assert page.locator("#chart rect").count() > 3
                checks += 1
            page.locator("#auditPanel summary").click()
            expect(page.locator("#audit tbody tr")).to_have_count(6 if k == 0 else 3)
            if page.locator("#issue").is_enabled():
                before = page.locator("#auditDay").inner_text()
                page.locator("#issue").click()
                assert page.locator("#auditDay").inner_text() != before
            page.locator("#auditPanel summary").click()
            page.locator("#runs button").first.click()
            expect(page.locator("#prev")).to_be_disabled()
            expect(page.locator("#date")).to_contain_text("Shift 1 of")
            page.locator("#chart").click()
            expect(page.locator("#prev")).to_be_enabled()
            for section in page.locator("summary").all():
                section.click()
                assert page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 1
                section.click()
            assert not errors, errors
            body = page.locator("body").inner_text()
            for invalid in ("[object Object]", "undefined", "NaN"):
                assert invalid not in body
    scenarios = page.locator("#scenario option").count()
    for i in range(scenarios):
        page.select_option("#scenario", index=i)
        for j in range(4):
            page.locator("#drillGrid button").nth(j).click()
            expect(page.locator("#drillStats strong")).to_have_count(3)
            expect(page.locator("#drillResults tbody tr").nth(j)).to_have_attribute("aria-current", "true")
            assert page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 1
            assert "NaN" not in page.locator("#drill").inner_text()
            assert not errors
    page.close()
    print(json.dumps(dict(width=width, trials=count, views=checks, policies=scenarios * 4, passed=True)), flush=True)


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for width in (390, 1280):
            check(Path(sys.argv[1]), width, browser)
        browser.close()
