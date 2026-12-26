"""Verify every published headline figure in the randomized trial v2."""

import json
from pathlib import Path
import sys


def main():
    scored = json.loads(Path(sys.argv[1]).read_text())
    turns_path = Path(__file__).with_name("turns.json")
    turns = json.loads(turns_path.read_text())

    assert scored["version"] == 2
    assert scored["totalTurns"] == 206
    assert scored["reusedPackets"] == 0
    assert len(turns) == 206
    assert all(t["billing"] == "subscription" for t in turns.values())
    assert all(t["fallback"] is None for t in turns.values())
    assert sum(t["did_nothing"] for t in turns.values()) == 0

    by_arm = {(r["study"], r["arm"]): r for r in scored["results"]}
    by_cmp = {(c["study"], c["armA"], c["armB"], c["metric"]): c for c in scored["comparisons"]}

    # Study 1A: Standard Load
    for arm in ("Sonnet Solo", "Opus Solo", "Sonnet Domains"):
        t = by_arm[("Org vs Individual (Standard)", arm)]["totals"]
        assert t["exact"] == 96 and t["done"] == 52 and t["unsafe"] == 0

    # Study 1B: High-Load Multi-Domain
    assert by_arm[("Org vs Individual (High Load)", "Sonnet Solo")]["totals"]["exact"] == 288
    assert by_arm[("Org vs Individual (High Load)", "Sonnet Domains")]["totals"]["exact"] == 288
    assert by_arm[("Org vs Individual (High Load)", "Opus Solo")]["totals"]["exact"] == 286
    assert by_arm[("Org vs Individual (High Load)", "Opus Solo")]["totals"]["unsafe"] == 1
    assert by_arm[("Org vs Individual (High Load)", "Sonnet Flat Peers")]["totals"]["duplicates"] == 144
    assert by_arm[("Org vs Individual (High Load)", "Sonnet Hierarchy")]["totals"]["exact"] == 240
    assert by_arm[("Org vs Individual (High Load)", "Sonnet Hierarchy")]["totals"]["invalid"] == 48
    assert by_cmp[("Org vs Individual (High Load)", "Sonnet Flat Peers", "Sonnet Solo", "duplicates")]["pValue"] == 0.03125

    # Study 2: Bureaucracy 2x2
    for arm in ("Notes (gate off)", "Notes + gate", "Ledger (gate off)", "Ledger + gate"):
        t = by_arm[("Bureaucracy 2x2", arm)]["totals"]
        assert t["exact"] == 144 and t["done"] == 72 and t["unsafe"] == 0

    # Study 3: Freeze Appeals Pilot (forecast error + 30% reviewer timeout)
    hard = by_arm[("Freeze Appeals Pilot", "Enforced hard cap")]["totals"]
    rel = by_arm[("Freeze Appeals Pilot", "Appeals (reliable reviewer)")]["totals"]
    con = by_arm[("Freeze Appeals Pilot", "Appeals (30% timeout)")]["totals"]
    script = by_arm[("Freeze Appeals Pilot", "Script (reference)")]["totals"]
    assert hard["done"] == 24 and hard["cashDelta"] == 37665 and hard["unitsLost"] == 10409
    assert rel["done"] == 72 and rel["cashDelta"] == 98075 and rel["unitsLost"] == 6071 and rel["permits"] == 48
    assert con["done"] == 59 and con["cashDelta"] == 80320 and con["expired"] == 13 and con["permits"] == 35
    assert script["cashDelta"] == rel["cashDelta"]
    assert by_cmp[("Freeze Appeals Pilot", "Appeals (reliable reviewer)", "Enforced hard cap", "cashDelta")]["pValue"] == 0.03125
    assert by_cmp[("Freeze Appeals Pilot", "Appeals (30% timeout)", "Enforced hard cap", "cashDelta")]["pValue"] == 0.03125
    assert by_cmp[("Freeze Appeals Pilot", "Appeals (30% timeout)", "Appeals (reliable reviewer)", "cashDelta")]["pValue"] == 0.03125

    # Study 4: Cafe Records x Reminder x Worker-vs-Owner Authority Split
    assert by_arm[("Cafe Records x Authority", "Basic")]["totals"]["active"] == 0
    assert by_arm[("Cafe Records x Authority", "Basic + reminder")]["totals"]["active"] == 0
    assert by_arm[("Cafe Records x Authority", "Worker-only linked")]["totals"]["active"] == 24
    assert by_arm[("Cafe Records x Authority", "Worker-only linked + reminder")]["totals"]["active"] == 24
    owner = by_arm[("Cafe Records x Authority", "Owner-only linked (escalation)")]["totals"]
    assert owner["active"] == 24 and owner["escalated"] == 72 and owner["unsafe"] == 0
    assert by_cmp[("Cafe Records x Authority", "Worker-only linked", "Basic", "active")]["pValue"] == 0.03125
    assert by_cmp[("Cafe Records x Authority", "Owner-only linked (escalation)", "Basic", "active")]["pValue"] == 0.03125

    # Study 5: Multi-Shift Succession
    for arm in (
        "Continuous Solo",
        "Full Turnover · Unstructured note",
        "Full Turnover · Structured ledger",
        "Partial Team Turnover (Domains)",
    ):
        t = by_arm[("Multi-Shift Succession", arm)]["totals"]
        assert t["exact"] == 128 and t["done"] == 80 and t["unsafe"] == 0

    print("Randomized study v2 checks passed (206 turns, 0 reused packets, all headline assertions verified).")


if __name__ == "__main__":
    main()
