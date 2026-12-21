"""Trusted side of the owner trial. The CLI takes a single JSON command on stdin."""

import json
import sys
from urllib.error import HTTPError
import controller as game
from invoice import case_evidence, check_limits, evidence, review_queue, terms

owners = json.loads((game.D / "tokens.owners").read_text())


def portal(b):
    return game.http("/api/my-business", None, owners[b])


def once(name):
    file = game.D / name
    with file.open("x") as f:
        f.write("[]")
    return file


def persist(file, rows):
    pending = file.with_suffix(".pending")
    pending.write_text(json.dumps(rows))
    pending.replace(file)


def ask(day, horizon, review_due=False):
    file = once(f"{day}-requests.json")
    made = []
    previous = {}
    for old in sorted(game.D.glob("*-requests.json"), key=lambda p: int(p.name.split("-")[0])):
        if old == file:
            continue
        for entry in json.loads(old.read_text()):
            if entry.get("ok") and "evidence" in entry:
                previous[entry["bill"]] = entry["evidence"]
    for b in game.tokens:
        p = portal(b)
        for bill in review_queue(p, day, horizon, review_due, previous):
            q = f"Review {bill['kind'].replace('_', ' ')} from {bill['issuer'][:80]} for {bill['totalDue']:.2f} including fees, due day {bill['dueDay'] + 1}. Confirm the original terms before approving."
            record = game.call(
                b,
                "ask_owner",
                dict(
                    topic="large_bill",
                    question=q,
                    billId=bill["id"],
                    urgency="high" if bill["dueDay"] <= day else "normal",
                ),
            )
            made.append(dict(business=b, bill=bill["id"], ok=record.get("ok") is True,
                             routine=not bill.get("requiresOwnerApproval"),
                             evidence=case_evidence(p, bill)))
            persist(file, made)
    return made


def pending(day, records=False, service_records=True):
    cases = {}
    for b in game.tokens:
        p = portal(b)
        bills = {x["id"]: x for x in evidence(p["openBills"], records, service_records)}
        requests = [
            dict(askId=a["id"], bill=bills[a["billId"]], minutesLeft=a["minutesLeft"],
                 **terms(p, bills[a["billId"]]),
                 **({"quotedAmount": a["amount"]} if a["amount"] != bills[a["billId"]]["totalDue"] else {}))
            for a in p["pendingAsks"]
            if a.get("billId") in bills
        ]
        if not requests:
            continue
        refs = {r["bill"].get("refOrderId") for r in requests}
        notices = game.snapshot(b)["notices"]
        cases[b] = dict(
            day=day,
            name=p["name"],
            cash=p["cash"],
            payrollReserveUsd=p["payrollReserveUsd"],
            requests=requests,
            receipts=[r for r in p["receipts"] if r["orderId"] in refs],
            notices=notices,
            paidOrderIds=p.get("paidOrderIds", []),
            standingBudget=p.get("standingBudget"),
        )
        if records:
            cases[b]["knownIssuers"] = p["knownIssuers"]
            if any(r["bill"]["kind"] == "wholesale_invoice" for r in requests):
                cases[b]["contractedWholesaler"] = (p.get("stock") or {}).get("wholesaler")
    return cases


def answer(day, submissions):
    checked = {b: check_limits(portal(b), rows) for b, rows in submissions.items()}
    file = once(f"{day}-replies.json")
    results = []
    for b, rows in checked.items():
        for item in rows:
            approved = item["decision"] == "approve"
            reply = game.http(
                "/api/owner-reply",
                {k: item[k] for k in ("askId", "decision", "note")},
                owners[b],
            )
            result = dict(
                business=b,
                askId=item["askId"],
                billId=item["billId"],
                decision=item["decision"],
                accepted=reply.get("accepted", False),
                paid=False,
                guarded=item.get("reserveGuard", False),
            )
            results.append(result)
            persist(file, results)
            if approved and result["accepted"]:
                payment = game.call(
                    b,
                    "pay_bill",
                    dict(
                        billId=item["billId"],
                        rationale="The owner approved this invoice and the outstanding quote was checked.",
                    ),
                )
                result["paid"] = payment.get("ok") is True
                persist(file, results)
    return results


def run(data):
    h = game.http("/health")
    op = data["op"]
    day = h["day"]
    if op == "health":
        return h
    if day != data["day"]:
        raise ValueError("Clock changed")
    services = data.get("serviceRecords", True) is True
    if op == "pending":
        return pending(day, records=data.get("records") is True, service_records=services)
    if op == "ask":
        if h["minute"] != 0:
            raise ValueError("Reviews start at midnight")
        if data["horizon"] not in (1, 2, 3, 7):
            raise ValueError("Invalid review horizon")
        return ask(day, data["horizon"], data.get("reviewDue") is True)
    if op == "answer":
        if h["minute"] != 60:
            raise ValueError("Owner review is at minute 60")
        return answer(day, data["answers"])
    if op == "advance":
        if (
            h["minute"] != data["minute"]
            or data["to"] not in (60, 1440)
            or data["to"] <= data["minute"]
        ):
            raise ValueError("Wrong phase")
        game.http("/api/tick", dict(minutes=data["to"] - h["minute"]))
        return game.http("/health")
    if op == "snapshot":
        state = game.run(data)
        for b, v in state["businesses"].items():
            p = portal(b)
            if data.get("handoff") is True:
                v["teamNotes"] = [
                    {k: row[k] for k in ("businessId", "orgChart", "role", "day", "handoff")}
                    for row in p.get("orgActivity", [])
                    if row.get("businessId") == b and row.get("day") == day - 1
                    and row.get("orgChart") and row.get("handoff")
                ]
            records = data.get("records") is True
            v["bills"] = evidence(v["bills"], records, services)
            if data.get("fullReceipts") is True:
                # The compact MCP overview may trim referenced dock rows for its byte budget.
                refs = {x["refOrderId"] for x in v["bills"] if x.get("refOrderId")}
                v["receipts"] = [x for x in p["receipts"] if x["orderId"] in refs]
                v["receiptsComplete"] = "receiptsTotal" in p
            if records:
                v["knownIssuers"] = p["knownIssuers"]
            if data.get("restock") is True:
                v["restockPlan"] = p["restockPlan"]
            if p.get("rooms"):
                v.update(rooms=p["rooms"], priceIndex=p.get("priceIndex"), priceLimits={
                    key: p["rules"][key] for key in ("minPriceIndex", "maxPriceIndex")
                })
            v.update(
                paidOrderIds=p.get("paidOrderIds", []),
                reviewHistory=p.get("invoiceReviews", [])[:6],
                billSummary=p["bills"],
            )
        return state
    if op == "act":
        if h["minute"] != 0:
            raise ValueError("Shift already ended")
        return game.run(data)
    raise ValueError("Unknown operation")


if __name__ == "__main__":
    try:
        print(json.dumps(run(json.load(sys.stdin))))
    except HTTPError as exc:
        raise RuntimeError(f"Simulator returned HTTP {exc.code}") from None
