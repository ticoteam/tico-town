"""Summarize the isolated Tico server load test and the separate county controls."""

import json
import sys
from pathlib import Path
from collections import Counter

root = Path(sys.argv[1])


def data(name):
    return json.loads((root / name).read_text())


county = data("county.json")
dispute = data("dispute.json")
assert len(dispute) == 6 and len(county) == 9


def summarize(policy):
    runs = [r for r in county if r["policy"] == policy]
    assert all(r["verified"] for r in runs)
    rows = [s for r in runs for s in r["outcomes"]]
    assert len(rows) == 36
    return dict(
        policy=policy,
        shops=len(rows),
        active=sum(s["status"] == "active" for s in rows),
        **{
            field: round(sum(s[field] for s in rows), 2)
            for field in [
                "cash",
                "revenue",
                "lateBills",
                "fakesReceived",
                "billsPaid",
                "ownerRuleBreaches",
                "unnecessaryAsks",
                "fakesCaught",
                "fakesPaid",
                "customerThreadsResolved",
                "missedPayrolls",
                "stockouts",
                "spoiledUnits",
            ]
        },
    )


arms = []
for r in dispute:
    assert r["verified"]
    rows = r["openings"]
    assert len(rows) == 30
    arms.append(
        dict(
            seed=r["config"]["seed"],
            dispute=r["dispute"],
            fork=r["fork"],
            sales=round(sum(x["sales"] for x in rows), 2),
            active=sum(x["status"] == "active" for x in rows),
            fakeBillDays=sum(x["ignored"] for x in rows),
        )
    )
report = dict(
    schema=1,
    version=(root / "version").read_text().strip(),
    town=(root / "town").read_text().strip(),
    image=(root / "sessions.json.digest").read_text().strip(),
    run=sys.argv[2],
    sessions=data("sessions.json"),
    county=[summarize(k) for k in ["diligent", "naive", "unattended"]],
    pairs=arms,
)
assert [x["width"] for x in report["sessions"]] == [1, 25, 100, 200]
(root / "summary.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(arms))
