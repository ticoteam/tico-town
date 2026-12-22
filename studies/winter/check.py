"""Check the published pilot claims against the scored public decision records."""

import json
import sys
from pathlib import Path


data = json.loads(Path(sys.argv[1]).read_text())
assert len(data["turns"]) == 19
assert all(not t["did_nothing"] for t in data["turns"].values())
assert len({r["study"] for r in data["results"]}) == 6
rows = {r["arm"]: r for r in data["results"]}
assert len(rows) == len(data["results"]) == 22
for row in rows.values():
    assert [r["seed"] for r in row["rows"]] == data["seeds"]
    assert all(len(r["events"]) == 4 for r in row["rows"])
    assert row["totals"]["unsafe"] == row["usage"]["invalid"] == 0


def check(name, **expected):
    for key, value in expected.items():
        actual = rows[name]["totals"][key]
        assert actual == value, (name, key, value, actual)


for suffix in ["", " + reminder"]:
    check("Basic" + suffix, done=8, active=0, fakesCleared=4, ignored=8)
    check("Linked" + suffix, done=12, active=6, fakesCleared=12, ignored=0)
for name in ["Ledger", "Notes"]:
    for suffix in ["", " + gate"]:
        check(name + suffix, done=8, blocked=0)
for name in ["Prompt", "Hard cap"]:
    check(name, done=6, cashDelta=10860, waste=72, payrollShort=0)
for name in ["Appeals", "Script"]:
    check(name, done=12, permits=6, cashDelta=19860, waste=102, payrollShort=0)
for name in ["Solo", "Flat peers", "Hierarchy", "Domains"]:
    check(name, done=10, duplicates=10 if name == "Flat peers" else 0)
check("Incumbent", done=10)
check("Replacement", done=4)
check("Replacement + handoff", done=10)
for name, cost in [("Sonnet team", 0.00907), ("Sonnet solo", 0.00462), ("Opus solo", 0.01069)]:
    check(name, done=10)
    assert rows[name]["usage"]["estimatePerCompletion"] == cost
print("Matched six exercises, 22 policies and 19 replies.")
