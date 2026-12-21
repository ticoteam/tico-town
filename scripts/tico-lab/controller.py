"""Town-side process. Run inside the dedicated simulation network, never on a Tico worker."""

from pathlib import Path
import json
import urllib.request as u
import sys
import os
from shift import work, decision

os.umask(0o077)
D = Path(os.getenv("TOWN_DATA", "data"))
base = os.getenv("TOWN_URL", "http://127.0.0.1:18987").rstrip("/")
tokens = json.loads((D / "tokens").read_text())
admin = (D / "tokens.admin").read_text().strip()


def http(path, body=None, token=admin):
    r = u.Request(
        base + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    return json.load(u.urlopen(r, timeout=80))


def call(b, name, args=None):
    r = http(
        "/mcp",
        dict(
            jsonrpc="2.0",
            method="tools/call",
            id=1,
            params=dict(name=name, arguments=args or {}),
        ),
        tokens[b],
    )
    if "error" in r:
        return dict(ok=False, error=r["error"]["message"])
    return json.loads(r["result"]["content"][0]["text"])


def active(items):
    return [
        x
        for x in items
        if x.get("status", "open")
        in ("open", "pending", "late", "overdue", "offered", "due", "unpaid")
    ]


def snapshot(b, triage=False):
    s = call(b, "get_my_business")["result"]
    o = http("/api/my-business", None, json.loads((D / "tokens.owners").read_text())[b])
    summary = {
        k: s.get(k)
        for k in [
            "name",
            "status",
            "cash",
            "standingBudget",
            "payrollReserveUsd",
            "nextPayrollDay",
            "reputation",
            "customerConfidence",
            "stock",
            "incomingTrucks",
            "equipment",
            "standingPolicy",
            "activeOwnerRules",
            "recalledLots",
            "last7Days",
        ]
    }
    notices = []
    seq = 0
    for _ in range(20):
        page = call(b, "get_inbox", dict(sinceSeq=seq, limit=40))["result"]["notices"]
        if not page:
            break
        notices.extend(page)
        seq = page[-1]["seq"]
        if len(page) < 40:
            break
    # Route outcomes with the game state, even when dispatch runs elsewhere.
    feedback = []
    for f in sorted(
        D.glob("*-batch.json"), key=lambda path: int(path.name.split("-")[0])
    )[-3:]:
        for a in json.loads(f.read_text()):
            if not a["ok"] and list(tokens)[(a["agent"] - 1) % 2] == b:
                feedback.append(
                    dict(
                        day=int(f.name.split("-")[0]),
                        tool=a["tool"],
                        reason=a["reason"]
                        .split("', 'result':")[0]
                        .removeprefix("{'ok': False, 'error': '"),
                    )
                )
    summary["previousRejections"] = feedback[-10:]
    summary["notices"] = [
        {"day": x["minute"] // 1440, "kind": x["kind"], "text": x["text"][:450]}
        for x in notices
        if x["kind"]
        in ("vendor_notice", "lease_renewal", "chargeback", "recall", "insurance_claim")
    ][-20:]
    summary["bills"] = sorted(o["openBills"], key=lambda bill: bill["dueDay"])[:15]
    summary["moreBills"] = max(0, len(o["openBills"]) - len(summary["bills"]))
    summary["receipts"] = [
        x
        for x in s["receipts"]
        if x["orderId"] in {y.get("refOrderId") for y in summary["bills"]}
    ]
    for k in [
        "leaseRenewals",
        "supplyLockOffers",
        "contractOffers",
        "chargebacks",
        "insuranceClaims",
        "hrRequests",
        "activeCitations",
        "activeAuctions",
    ]:
        summary[k] = active(o.get(k, []))[:10]
    # A short prompt should not bury an expiring complaint below routine praise.
    threads = sorted(
        active(o.get("customerThreads", [])),
        key=lambda t: (
            t["kind"] == "review" and (t.get("stars") or 0) >= 4,
            t["expiresDay"],
        ),
    )
    if triage:
        summary["customerThreads"] = threads[:15]
        summary["moreCustomerThreads"] = max(0, len(threads) - 15)
    else:
        summary["customerThreads"] = active(o.get("customerThreads", []))[:10]
    summary["skus"] = [
        {
            k: x.get(k)
            for k in (
                "sku",
                "price",
                "stock",
                "maxStock",
                "oldestStockDays",
                "spoilageDays",
            )
        }
        for x in s["skus"]
    ]
    return summary


def save_state(label):
    if label not in ("start", "handoff", "final", "end", "decisions"):
        raise ValueError("Invalid checkpoint")
    state = http("/api/admin/stats")
    target = [b for b in state["businesses"] if b["id"] in tokens]
    (D / f"{state['day']}-{label}.json").write_text(json.dumps(target))


def run(inp):
    h = http("/health")
    day = h["day"]
    op = inp["op"]
    if op == "snapshot":
        save_state(inp.get("label", "start"))
        return dict(
            day=day, date=h["date"],
            businesses={b: snapshot(b, triage=inp.get("triage") is True) for b in tokens}
        )
    if inp["day"] != day:
        raise ValueError("stale request")
    if op == "tick":
        if type(inp["days"]) is not int or not 1 <= inp["days"] <= 365:
            raise ValueError("Invalid day count")
        save_state("end")
        http("/api/tick", dict(days=inp["days"]))
        return http("/health")
    if op in ("act", "partial"):
        turns = inp["turns"]
        seats = inp["seats"] if op == "partial" else len(turns)
        if type(seats) is not int or seats not in (2, 6, 12) or not turns:
            raise ValueError("Unexpected number of turns")
        missing = inp["missing"] if op == "partial" else []
        if (
            not isinstance(missing, list)
            or any(type(i) is not int or not 1 <= i <= seats for i in missing)
            or len(set(missing)) != len(missing)
            or len(missing) + len(turns) != seats
            or (op == "partial" and not missing)
        ):
            raise ValueError("Every missing seat must be declared exactly once")
        available = [i for i in range(1, seats + 1) if i not in missing]
        roster = dict(
            day=day, date=h["date"], businesses={b: dict(name=b) for b in tokens}
        )
        for i, t in zip(available, turns, strict=True):
            job = work(i, seats, roster, "Validate", 1)
            expected = decision(job, json.dumps(t), t["ms"])
            if t != expected:
                raise ValueError("Check role, turn order and business scope")
        receipt = D / f"{day}-batch.json"
        if receipt.exists():
            raise ValueError("already submitted")
        # One controller per town. A partial receipt blocks all accidental retries.
        with receipt.open("x") as out:
            out.write("[]")
        if missing:
            (D / f"{day}-missing.json").write_text(json.dumps(missing))
        results = []
        for turn in inp["turns"]:
            b = turn["businessId"]
            good = []
            for action in turn["actions"]:
                result = call(b, action["name"], action["arguments"])
                ok = result.get("ok") is True
                if ok:
                    good.append(action["name"])
                results.append(
                    dict(
                        agent=turn["agent"],
                        tool=action["name"],
                        ok=ok,
                        reason="" if ok else str(result.get("error", "Rejected"))[:220],
                    )
                )
                pending = receipt.with_suffix(".tmp")
                pending.write_text(json.dumps(results))
                pending.replace(receipt)
            count = len(turn["actions"])
            rejected = count - len(good)
            prefix = f"{len(good)} applied" if count else "No action"
            if rejected:
                prefix += f" · {rejected} rejected"
            share = inp.get("handoff") is True and seats > 2
            note = f'{prefix}. Operator plan from day {day + 1} — {turn["summary"][:180]}'
            telemetry = dict(
                mutationCalls=count,
                rejectedToolCalls=rejected,
                duplicateActions=0,
                handoffsShared=int(share),
                briefingReads=1,
                costUsd=0,
            )
            http(
                "/api/org-activity",
                dict(
                    businessId=b,
                    model=os.environ.get("TOWN_MODEL", "gpt-6.2-sol"),
                    role=turn["role"],
                    orgChart=turn["chart"],
                    latencyMs=turn["ms"],
                    summary=(prefix + ". " + turn["summary"])[:235],
                    toolsCalled=good,
                    absoluteMinute=h["absoluteMinute"],
                    telemetry=telemetry,
                    **({"handoff": note} if share else {}),
                ),
            )

        save_state("decisions")
        return results
    raise ValueError("unknown action")


if __name__ == "__main__":
    print(json.dumps(run(json.load(sys.stdin))))
