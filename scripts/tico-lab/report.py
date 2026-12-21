"""Build an offline comparison from sanitized compare.mjs and measure.py results.

Run with a directory containing trials.json and data/<name>-{load,measured}.json.
"""

from bisect import bisect_left, bisect_right
import csv
import json
import re
import sys
from pathlib import Path
from measure import latency, percentile, read


def load_groups(timeline):
    """Compare runs at the instant Tico starts them, including concurrent trials."""
    starts = sorted(t["started"] for t in timeline)
    ends = sorted(t["finished"] for t in timeline)
    sizes = ["One", "2–4", "5–8", "9–12", "13+"]
    groups = {"concurrency": {label: [] for label in sizes}, "session": {}, "portfolio": {}}
    for r in timeline:
        # Half-open intervals include every simultaneous start and exclude every simultaneous end.
        stamp = r["started"]
        active = bisect_right(starts, stamp) - bisect_right(ends, stamp)
        band = sizes[bisect_left([1, 4, 8, 12], active)] if active else "Zero"
        groups["concurrency"].setdefault(band, []).append(r)
        for key in ("session", "portfolio"):
            groups[key].setdefault(r[key], []).append(r)
    rows = []
    for dimension, buckets in groups.items():
        for group, members in buckets.items():
            if not members:
                continue
            claims = [r["claimMs"] for r in members if r["claimMs"] is not None]
            replies = [r["replyMs"] for r in members]
            durations = [r["finished"] - r["started"] for r in members]
            rows.append(dict(
                dimension=dimension, group=group, turns=len(members),
                claims=len(claims), claimsOver5s=sum(ms > 5000 for ms in claims),
                p95ClaimMs=percentile(claims, 95), p95RunMs=percentile(durations, 95),
                medianReplyMs=percentile(replies, 50), p95ReplyMs=percentile(replies, 95),
                maxReplyMs=max(replies),
            ))
    return rows


def assemble(directory):
    manifest = read(directory / "trials.json")
    if not manifest or len({x["name"] for x in manifest}) != len(manifest):
        raise ValueError("Expected a nonempty list with distinct trial names")
    runs, timeline, rows = [], [], []
    for meta in manifest:
        name = meta["name"]
        if not re.fullmatch(r"[a-z0-9-]+", name):
            raise ValueError("Use a simple trial name")
        measured = read(directory / "data" / f"{name}-measured.json")
        load = read(directory / "data" / f"{name}-load.json")
        if (not measured["verified"] or load["billing"] != "subscription"
                or load["model"] != "gpt-6.2-sol" or measured["days"] != len(load["days"])):
            raise ValueError("Expected a verified subscription trial with all receipts")
        for arm in ("a", "b", "scripted"):
            sim = measured[arm]
            if len(sim["daily"]) != measured["days"]:
                raise ValueError("Missing daily outcomes")
            if arm != "scripted":
                lab = load["arms"][arm]
                if (lab["requests"] != len(sim["reviews"])
                        or lab["paid"] != sum(x["used"] or x.get("paidAtReview", False) for x in sim["reviews"])):
                    raise ValueError("Invoice receipts disagree with replay")
            for row in sim["outcomes"]:
                days = [
                    next(b for b in s["businesses"] if b["id"] == row["id"])
                    for s in sim["daily"]
                ]
                if [s["day"] for s in sim["daily"]] != [s["day"] for s in load["days"]]:
                    raise ValueError("Shifts and simulator clocks disagree")
                for d in days:
                    audit = d["audit"]
                    if (sum(audit["byKind"].values()) != d["overdue"] or
                            not 0 <= audit["fake"] <= d["overdue"]):
                        raise ValueError("Inconsistent invoice audit")
                rows.append(dict(
                    trial=name, arm=arm, label=meta[arm] if arm != "scripted" else "Scripted",
                    start=measured["from"], endExclusive=measured["until"],
                    **row,
                    unfilledUnits=round(sum(d["lost"] for d in days), 2),
                    inactiveAtNextOpening=sum(d["status"] != "active" for d in days),
                    overdueAtEnd=days[-1]["overdue"], unpaidAtEnd=days[-1]["payable"],
                    fakeOverdueAtEnd=days[-1]["audit"]["fake"],
                    overdueFeesAtEnd=days[-1]["audit"]["lateFees"],
                    openingsWithBrokenEquipment=sum(d["audit"]["broken"] for d in days),
                    openingsOnHealthHold=sum(d["audit"]["inspectionDaysLeft"] > 0 for d in days),
                    bookedRoomNights=sum(d["booked"] for d in days) if "booked" in days[0] else "",
                    availableRoomNights=sum(d["rooms"] for d in days) if "rooms" in days[0] else "",
                    **{k: sum(d[k] for d in days) for k in (
                        "expiredPraise", "expiredComplaints", "expiredInquiries", "expiredLowReviews"
                    )},
                ))
        timing = load.pop("timings")
        if latency(timing) != load["latency"]:
            raise ValueError("Timing summary disagrees with receipts")
        known = {b["id"] for b in measured["a"]["outcomes"]}
        if any(r["business"] not in known or not r["sent"] <= r["started"] <= r["finished"]
               for r in timing):
            raise ValueError("Invalid shift assignment or run interval")
        load["intervals"] = [
            {k: row[k] for k in ("day", "arm", "business", "portfolio", "session",
                                  "sent", "started", "finished", "replyMs")}
            for row in timing
        ]
        timeline.extend(timing)
        runs.append(dict(meta=meta, sim=measured, load=load))
    path = directory / "data" / "sweeps.json"
    drills = read(path) if path.is_file() else []
    for drill in drills:
        variants = drill["outcomes"]
        if drill["days"] != 7 or [v["buffer"] for v in variants] != [0, 1, 2, "calendar"]:
            raise ValueError("Expected four inventory policies for a week")
        original = [(b["id"], b["start"]) for b in variants[0]["companies"]]
        for v in variants:
            if (not v["verified"] or len(original) != 2
                    or [(b["id"], b["start"]) for b in v["companies"]] != original):
                raise ValueError("Mismatched stock experiments")
    return dict(runs=runs, all=latency(timeline), drills=drills, groups=load_groups(timeline)), rows


def build(directory):
    payload, rows = assemble(directory)
    raw = json.dumps(payload, separators=(",", ":"), allow_nan=False).replace("<", "\\u003c")
    text = Path(__file__).with_name("report.html").read_text()
    (directory / "index.html").write_text(text.replace("/*INSERT_DATA*/null", raw))
    for name, records in [("outcomes", rows), ("cloud-load", payload["groups"])]:
        with (directory / f"{name}.csv").open("w", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=list(records[0]))
            writer.writeheader()
            writer.writerows(records)
    print(json.dumps(payload["all"]))


if __name__ == "__main__":
    build(Path(sys.argv[1]))
