"""Turn local controller receipts into small, shareable load-test measurements.

No provider calls. No user names, business messages, tool arguments, access tokens,
billing identifiers, raw run identifiers or disk paths enter the output.
"""

from collections import Counter
from datetime import datetime
from math import ceil
from pathlib import Path
import argparse
import json

from paired import DEFAULT_MODEL, resolve_seat_config, validate_seat_config


def read(path):
    return json.loads(path.read_text())


def percentile(items, pct):
    values = sorted(x for x in items if x is not None)
    return values[max(0, ceil(len(values) * pct / 100) - 1)] if values else None


def time_ms(stamp):
    return round(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)


def peak(rows):
    # Half-open run intervals. An end at the same instant as a start is not overlap.
    events = sorted(
        event for row in rows
        for event in [(row["started"], 1), (row["finished"], -1)]
        if row["started"] < row["finished"]
    )
    active = high = 0
    for _, delta in events:
        active += delta
        high = max(high, active)
    return high


def latency(rows):
    def stats(key):
        values = [r[key] for r in rows if r[key] is not None]
        return dict(n=len(values), p50=percentile(values, 50), p95=percentile(values, 95),
                    max=max(values) if values else None)

    return dict(
        turns=len(rows),
        overlap=peak(rows),
        sessions=dict(Counter(r["session"] for r in rows)),
        owners=sum(r["owner"] for r in rows),
        calls=sum(r["calls"] or 0 for r in rows),
        inputTokens=sum(r["inputTokens"] or 0 for r in rows),
        cachedTokens=sum(r["cachedTokens"] or 0 for r in rows),
        outputTokens=sum(r["outputTokens"] or 0 for r in rows),
        elapsedMs=max((r["finished"] for r in rows), default=0)
        - min((r["sent"] for r in rows), default=0),
        reply=stats("replyMs"), claim=stats("claimMs"), harness=stats("harnessMs"),
    )


def portfolio(seats, ordinal, owner):
    if owner:
        return "Owner"
    return {
        2: ["Generalist"],
        6: ["Management & customers", "Invoices & staffing", "Stock & claims"],
        12: ["Management", "Invoices", "Operations", "Customers", "Staffing", "Claims"],
    }[seats][ordinal // 2]


def measure(settings, partial=False):
    validate_seat_config(settings)
    root = Path(settings["directory"])
    rows, days = [], []
    totals = {}
    roster = settings["roster"]
    for day in range(settings["start"], settings["end"]):
        folder = root / str(day)
        file = folder / "complete.json"
        if partial and not file.exists():
            break
        complete = read(file)
        shifts = {}
        for arm in ("a", "b"):
            invalid = complete[arm].get("invalid", [])
            actions = read(folder / f"batch-{arm}.json")
            requests = read(folder / f"asked-{arm}.json")
            reviews = folder / f"reviews-{arm}.json"
            replies = read(reviews) if reviews.exists() else []
            if len(actions) != complete[arm]["actions"] or sum(x["ok"] for x in actions) != complete[arm]["applied"]:
                raise ValueError("Inconsistent action receipts")
            shifts[arm] = dict(
                peerNotes=complete[arm].get("peerNotes", 0),
                actions=len(actions), applied=sum(x["ok"] for x in actions),
                invalid=len(invalid), requests=sum(x["ok"] for x in requests),
                requestErrors=sum(not x["ok"] for x in requests),
                routine=sum(x["ok"] and x.get("routine", False) for x in requests),
                answers=len(replies), paid=sum(x["paid"] for x in replies),
                guarded=sum(x["guarded"] for x in replies),
                tools=dict(Counter(x["tool"] for x in actions if x["ok"])),
                rejected=dict(Counter(x["tool"] for x in actions if not x["ok"])),
            )
            businesses = list(read(folder / f"state-{arm}.json")["businesses"])
            if len(businesses) != 2:
                raise ValueError("Expected exactly two trial businesses")
            for owner in (False, True):
                path = folder / ("owners" if owner else "operators")
                seats = roster.get(arm + ("-owners" if owner else ""), [])
                for ordinal, seat in enumerate(seats):
                    sent = path / f"sent-{seat}.json"
                    if owner and not sent.exists():
                        continue
                    response = read(path / f"reply-{seat}.json")
                    cfg = resolve_seat_config(settings, seat)
                    if (
                        response["model"] != cfg["model"]
                        or response["billing"] != "subscription"
                        or response.get("fallback") is not None
                        or (
                            response.get("harness") is not None
                            and response.get("harness") != cfg["harness"]
                        )
                        or read(sent)["sent"] != response["sent"]
                    ):
                        raise ValueError("Unverified receipt")
                    timing = response.get("timings") or {}
                    phases = timing.get("phases") or {}
                    rows.append(dict(
                        day=day, arm=arm, owner=owner,
                        business=businesses[ordinal % 2],
                        portfolio=portfolio(len(roster[arm]), ordinal, owner),
                        model=response["model"],
                        harness=response.get("harness") or cfg["harness"],
                        session=response["session_kind"],
                        replyMs=response["ms"], claimMs=timing.get("send_to_claim_ms"),
                        harnessMs=phases.get("harness_started"),
                        sent=time_ms(response["sent"]),
                        started=time_ms(response["started_at"]),
                        finished=time_ms(response["finished_at"]),
                        calls=timing.get("model_calls"),
                        inputTokens=response["input_tokens"],
                        cachedTokens=response["cached_tokens"],
                        outputTokens=response["output_tokens"],
                    ))
        turns = [r for r in rows if r["day"] == day]
        days.append(dict(day=day, shifts=shifts, latency=latency(turns)))
    for arm in ("a", "b"):
        shifts = [d["shifts"][arm] for d in days]
        op_seats = list(roster[arm])
        owner_seats = (
            list(roster.get(arm + "-owners", []))
            if settings.get("reviewed") in (arm, "both")
            else []
        )
        arm_seats = op_seats + owner_seats
        op_models = sorted({resolve_seat_config(settings, s)["model"] for s in op_seats})
        owner_models = sorted({resolve_seat_config(settings, s)["model"] for s in owner_seats})
        arm_models = sorted({resolve_seat_config(settings, s)["model"] for s in arm_seats})
        arm_harnesses = sorted({resolve_seat_config(settings, s)["harness"] for s in arm_seats})
        totals[arm] = dict(
            seats=len(roster[arm]),
            model=arm_models[0] if len(arm_models) == 1 else "mixed",
            harness=arm_harnesses[0] if len(arm_harnesses) == 1 else "mixed",
            models=arm_models,
            harnesses=arm_harnesses,
            operatorModels=op_models,
            ownerModels=owner_models,
            latency=latency([r for r in rows if r["arm"] == arm]),
            **{k: sum(s[k] for s in shifts) for k in (
                "actions", "applied", "invalid", "requests", "requestErrors",
                "answers", "paid", "guarded", "peerNotes", "routine",
            )},
            **{k: dict(sum((Counter(s[k]) for s in shifts), Counter())) for k in ("tools", "rejected")},
        )
    all_models = sorted({m for arm in ("a", "b") for m in totals[arm]["models"]})
    all_harnesses = sorted({h for arm in ("a", "b") for h in totals[arm]["harnesses"]})
    top_model = (
        all_models[0] if len(all_models) == 1 else ("mixed" if all_models else DEFAULT_MODEL)
    )
    top_harness = all_harnesses[0] if len(all_harnesses) == 1 else "mixed"
    return dict(
        model=top_model, harness=top_harness, models=all_models, harnesses=all_harnesses,
        billing="subscription", reviewed=settings["reviewed"],
        restock=settings.get("restock", "neither"),
        handoff=settings.get("handoff", "neither"),
        records=settings.get("records", "neither"),
        serviceRecords=settings.get("serviceRecords"),
        ownerServiceRecords=settings.get("ownerServiceRecords", settings.get("serviceRecords")),
        disputeReminder=settings.get("disputeReminder", "neither"),
        reviewDue=settings.get("reviewDue", "neither"),
        demand=settings.get("demand", "neither"), pricing=settings.get("pricing", "neither"),
        cadence=settings["cadence"], days=days, arms=totals, latency=latency(rows), timings=rows,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("settings", type=Path)
    parser.add_argument("--partial", action="store_true")
    args = parser.parse_args()
    print(json.dumps(measure(read(args.settings), args.partial)))
