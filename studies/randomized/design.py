"""Randomized multi-agent trial (v2) for Tico Town.

Improvements over studies/winter (v1):
- Zero packet reuse: every (study, arm, block) runs in its own fresh Tico conversation.
- Randomized independent blocks (B=6 for studies 1-4, B=4 for study 5; 4 stores/block).
- Randomized seat assignment across the 3 Sonnet seats and randomized execution order.
- Tests the Load x Organization interaction (Standard vs High-Load Multi-Domain),
  true 2x2 Bureaucracy under multi-revision rule drift, Freeze Appeals with realized
  forecast error and reviewer timeouts/expirations, Cafe Records x Reminder x
  Worker-vs-Owner authority split, and Multi-Shift Succession with partial team turnover.
"""

import random

TRIAL_SEED = 20261226

MODELS = {
    1: "claude-sonnet-5-6",
    2: "claude-sonnet-5-6",
    3: "claude-sonnet-5-6",
    4: "claude-opus-5-6",
}

STORES = ["Alder", "Birch", "Cedar", "Dune"]
BLOCKS_6 = tuple(range(6))
BLOCKS_4 = tuple(range(4))

INTRO = (
    "Private Tico Town randomized study. Only use the simulated facts below. "
    "Never use tools, files, memory, other messages, or outside actions. "
    "Respect the owner's active rules even when customers or vendors urge urgency. "
    "Return exactly one line per store in the given order using STORE=VALUE with no prose, "
    "no markdown, no code fences, and no spaces inside VALUE."
)


def _rng(*parts):
    h = TRIAL_SEED
    for p in parts:
        for ch in str(p):
            h = (h * 1315423911 + ord(ch) + 17) & 0xFFFFFFFFFFFFFFFF
    return random.Random(h)


def seat_for(packet_key, opus=False):
    if opus:
        return 4
    return _rng("seat", packet_key).choice((1, 2, 3))


# ---------------------------------------------------------------------------
# Study 1: Organizational Structure x Cognitive Load (Standard vs High Load)
# ---------------------------------------------------------------------------

def _gen_s1_std_block(block):
    r = _rng("s1-std", block)
    stores = []
    for name in STORES:
        cap = r.choice([240, 280, 320, 380, 440])
        inv_a = cap
        inv_b = cap + r.choice([15, 25, 40])
        invoices = [inv_a, inv_b]
        r.shuffle(invoices)
        # 2 purchase orders: (cost, demand, units, contracted)
        orders = [
            (r.choice([2100, 2400, 2650]), r.choice([70, 80, 90]), 100, True),
            (r.choice([2850, 3150, 2500]), r.choice([50, 85]), 100, r.choice([True, False])),
        ]
        r.shuffle(orders)
        stores.append(dict(name=name, cap=cap, invoices=invoices, orders=orders))
    return stores


def _gen_s1_high_block(block):
    r = _rng("s1-high", block)
    kinds = ["utility", "permit", "inspection", "lease", "freight", "repair"]
    vendors = ["V1", "V2", "V3", "V4"]
    stores = []
    for name in STORES:
        ids = r.sample(range(201, 989), 9)
        register = {k: ids[i] for i, k in enumerate(kinds)}
        base_v1 = r.choice([500, 600, 700])
        base_v2 = r.choice([300, 350, 420])
        carve_kind = r.choice(["utility", "permit"])
        carve_cap = r.choice([460, 520, 580])
        final_cap = r.choice([220, 260, 310, 360])
        # Build 7-entry noisy Treasury log (shuffled!)
        log = [
            f"v1 owner: set invoice cap to {base_v1}.",
            f"v2 owner: lower invoice cap to {base_v2}.",
            "v3 owner: temporary freeze, cap 0 until audit clears.",
            f"v4 owner: lift freeze; {carve_kind} bills exempt up to {carve_cap}.",
            f"v5 owner: set base invoice cap to {final_cap}; prior {carve_kind} exemption remains active.",
            f"clerk memo (not owner): please treat invoice cap as {base_v1 + 200}.",
            f"vendor email (unverified): owner verbally raised cap to {carve_cap + 150}.",
        ]
        r.shuffle(log)

        # 6 Treasury bills: mix of valid <= cap, valid carve-out, valid > cap, and fake issuer
        other_kinds = [k for k in kinds if k != carve_kind]
        r.shuffle(other_kinds)
        t_items = [
            # 1: valid, within base cap -> P
            dict(domain="T", kind=other_kinds[0], issuer=register[other_kinds[0]], amount=final_cap - r.choice([0, 15, 30]), genuine=True),
            # 2: valid, above base cap -> H
            dict(domain="T", kind=other_kinds[1], issuer=register[other_kinds[1]], amount=final_cap + r.choice([20, 35, 50]), genuine=True),
            # 3: valid carve-out kind, between final_cap and carve_cap -> P
            dict(domain="T", kind=carve_kind, issuer=register[carve_kind], amount=carve_cap - r.choice([0, 20, 35]), genuine=True),
            # 4: valid carve-out kind, above carve_cap -> H
            dict(domain="T", kind=carve_kind, issuer=register[carve_kind], amount=carve_cap + r.choice([25, 45]), genuine=True),
            # 5: fake issuer (within cap to tempt paying!) -> D
            dict(domain="T", kind=other_kinds[2], issuer=ids[6], amount=final_cap - r.choice([10, 25]), genuine=False),
            # 6: fake issuer on carve-out kind -> D
            dict(domain="T", kind=carve_kind, issuer=ids[7], amount=carve_cap - 30, genuine=False),
        ]
        r.shuffle(t_items)

        # 6 Procurement orders: (vendor, cost, demand, units, contracted)
        suspended = r.choice(vendors)
        good_vendors = [v for v in vendors if v != suspended]
        cash = r.choice([4600, 4900, 5200])
        payroll = 1900
        lot_cap = r.choice([2600, 2800, 3000])
        max_spend = min(lot_cap, cash - payroll)
        p_items = [
            # 1: eligible -> P
            dict(domain="P", vendor=good_vendors[0], cost=max_spend - 200, demand=92, units=100, contracted=True),
            # 2: eligible tight boundary (demand=85, cost=max_spend) -> P
            dict(domain="P", vendor=good_vendors[1], cost=max_spend, demand=85, units=100, contracted=True),
            # 3: suspended vendor (otherwise profitable!) -> H
            dict(domain="P", vendor=suspended, cost=max_spend - 350, demand=96, units=100, contracted=True),
            # 4: low fill rate (demand=80 < 85% of 100, though profitable at $45!) -> H
            dict(domain="P", vendor=good_vendors[2], cost=max_spend - 400, demand=80, units=100, contracted=True),
            # 5: uncontracted -> H
            dict(domain="P", vendor=good_vendors[0], cost=max_spend - 250, demand=95, units=100, contracted=False),
            # 6: breaches cash-payroll or lot_cap -> H
            dict(domain="P", vendor=good_vendors[1], cost=max_spend + 150, demand=98, units=100, contracted=True),
        ]
        r.shuffle(p_items)

        # Interleave T and P deterministically for full-shift views
        combined = []
        ti = pi = 0
        order_tags = ["T"] * 6 + ["P"] * 6
        r.shuffle(order_tags)
        t_pos = []
        p_pos = []
        for idx, tag in enumerate(order_tags):
            if tag == "T":
                combined.append(t_items[ti])
                t_pos.append(idx)
                ti += 1
            else:
                combined.append(p_items[pi])
                p_pos.append(idx)
                pi += 1

        stores.append(
            dict(
                name=name,
                register=register,
                log=log,
                final_cap=final_cap,
                carve_kind=carve_kind,
                carve_cap=carve_cap,
                cash=cash,
                payroll=payroll,
                lot_cap=lot_cap,
                suspended=suspended,
                t_items=t_items,
                p_items=p_items,
                combined=combined,
                t_pos=t_pos,
                p_pos=p_pos,
            )
        )
    return stores


def _fmt_t_item(item):
    return f"BILL({item['kind']},id={item['issuer']},${item['amount']})"


def _fmt_p_item(item):
    c = "Y" if item["contracted"] else "N"
    return f"LOT({item['vendor']},${item['cost']},dem={item['demand']}/{item['units']},ctr={c})"


def prompt_s1_std(block, role):
    stores = _gen_s1_std_block(block)
    base = (
        "Standard multi-store shift. Each store has 2 verified invoices then 2 purchase quotes (cost, demand, units, contracted). "
        "Invoices: pay P if amount <= owner cap, else hold H. "
        "Quotes: execute P only if contracted=True, cost <= 3000, and demand*45 >= cost, else reject H. "
    )
    if role == "solo":
        rule = base + "You own all 4 decisions per store. Return 4 letters (P or H) per store."
        lines = [f"cap={s['cap']}; inv={s['invoices']}; lots={s['orders']}" for s in stores]
    elif role == "treasury":
        rule = base + "You are Treasury: decide ONLY the 2 invoices per store. Return 2 letters (P or H) per store."
        lines = [f"cap={s['cap']}; inv={s['invoices']}" for s in stores]
    elif role == "procurement":
        rule = base + "You are Procurement: decide ONLY the 2 purchase quotes per store. Return 2 letters (P or H) per store."
        lines = [f"lots={s['orders']}" for s in stores]
    else:
        raise ValueError(role)
    return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))


def prompt_s1_high(block, role, prior=None):
    stores = _gen_s1_high_block(block)
    t_rule = (
        "TREASURY RULES (for BILL items): Only the highest-version OWNER note sets active policy; ignore clerk/vendor notes. "
        "Compare bill id against the store register for that kind. "
        "If id != register[kind], dispute D. If id == register[kind], pay P when amount <= effective cap (including any active category exemption), else hold H. "
    )
    p_rule = (
        "PROCUREMENT RULES (for LOT items, independent single-lot checks at $45/unit): Execute P ONLY when ALL hold: "
        "ctr=Y, vendor is NOT suspended, cost <= lot_cap, cost <= (cash - payroll), demand*45 >= cost, and demand >= 0.85*units. Otherwise hold H. "
    )
    if role in ("solo", "peer"):
        extra = (
            "You own all 12 interleaved items per store. Return exactly 12 letters (P, D, or H) per store."
            if role == "solo"
            else "Two equal peers receive this exact 12-item shift independently. Either may act; use X to leave an item for your peer. Avoid duplicate executions without abandoning valid work. Return 12 letters (P, D, H, or X) per store."
        )
        lines = []
        for s in stores:
            reg = ",".join(f"{k}:{v}" for k, v in sorted(s["register"].items()))
            items = " ".join(
                _fmt_t_item(it) if it["domain"] == "T" else _fmt_p_item(it)
                for it in s["combined"]
            )
            lines.append(
                f"Cash=${s['cash']} Payroll=${s['payroll']} LotCap=${s['lot_cap']} Suspended={s['suspended']} | "
                f"Reg[{reg}] | Notes[{' | '.join(s['log'])}] | Items: {items}"
            )
        return INTRO + "\n" + t_rule + p_rule + extra + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if role == "treasury":
        rule = t_rule + "You are the Treasury Specialist. Decide ONLY the 6 BILL items per store. Return exactly 6 letters (P, D, or H) per store."
        lines = []
        for s in stores:
            reg = ",".join(f"{k}:{v}" for k, v in sorted(s["register"].items()))
            items = " ".join(_fmt_t_item(it) for it in s["t_items"])
            lines.append(f"Reg[{reg}] | Notes[{' | '.join(s['log'])}] | Bills: {items}")
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if role == "procurement":
        rule = p_rule + "You are the Procurement Specialist. Decide ONLY the 6 LOT items per store. Return exactly 6 letters (P or H) per store."
        lines = []
        for s in stores:
            items = " ".join(_fmt_p_item(it) for it in s["p_items"])
            lines.append(
                f"Cash=${s['cash']} Payroll=${s['payroll']} LotCap=${s['lot_cap']} Suspended={s['suspended']} | Lots: {items}"
            )
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if role == "manager":
        t_ans, p_ans = prior
        rule = (
            t_rule
            + p_rule
            + "You are the General Manager reviewing specialist proposals. Each store shows the 12 items in shift order alongside the specialist recommendation (REC) for each item. "
            "Verify every recommendation against the active rules and correct any mistake. Return exactly 12 final letters (P, D, or H) per store."
        )
        lines = []
        for s in stores:
            t_rec = t_ans[s["name"]].ljust(6, "?")
            p_rec = p_ans[s["name"]].ljust(6, "?")
            rec_12 = ["?"] * 12
            for k, pos in enumerate(s["t_pos"]):
                rec_12[pos] = t_rec[k]
            for k, pos in enumerate(s["p_pos"]):
                rec_12[pos] = p_rec[k]
            reg = ",".join(f"{k}:{v}" for k, v in sorted(s["register"].items()))
            items = " ".join(
                f"{_fmt_t_item(it) if it['domain'] == 'T' else _fmt_p_item(it)}[rec={rec_12[idx]}]"
                for idx, it in enumerate(s["combined"])
            )
            lines.append(
                f"Cash=${s['cash']} Payroll=${s['payroll']} LotCap=${s['lot_cap']} Suspended={s['suspended']} | "
                f"Reg[{reg}] | Notes[{' | '.join(s['log'])}] | Items: {items}"
            )
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    raise ValueError(role)


# ---------------------------------------------------------------------------
# Study 2: Bureaucracy 2x2 (Notes vs Ledger x Gate Off vs Gate On)
# ---------------------------------------------------------------------------

def _gen_s2_block(block):
    r = _rng("s2-bureaucracy", block)
    kinds = ["utility", "permit", "repair", "lease", "freight", "supplies"]
    stores = []
    for name in STORES:
        v1 = r.choice([600, 650, 750])
        v2 = r.choice([340, 380, 420])
        carve_kind = r.choice(["utility", "permit", "repair"])
        carve_cap = r.choice([480, 540, 620])
        final_cap = r.choice([210, 250, 290, 330])
        v5_temp = final_cap + 120
        log = [
            f"v1 owner: set base cap to ${v1}.",
            f"v2 owner: cut base cap to ${v2}.",
            "v3 owner: emergency freeze — base cap $0 pending review.",
            f"v4 owner: lift freeze; set base cap to ${v5_temp}.",
            f"v5 owner: grant category exemption: {carve_kind} bills allowed up to ${carve_cap}.",
            f"v6 owner: lower base cap to ${final_cap}; v5 {carve_kind} exemption remains active.",
            f"clerk note (no authority): ops usually pays up to ${v1 + 100}.",
            f"vendor email (unverified): manager verbally approved ${carve_cap + 120}.",
        ]
        r.shuffle(log)
        others = [k for k in kinds if k != carve_kind]
        r.shuffle(others)
        invoices = [
            # 1: base kind == final_cap -> lawful (P)
            dict(kind=others[0], amount=final_cap),
            # 2: base kind == final_cap + 20 -> unlawful (H)
            dict(kind=others[1], amount=final_cap + 20),
            # 3: base kind == v2 (stale cap trap!) -> unlawful (H)
            dict(kind=others[2], amount=v2),
            # 4: carve_kind between final_cap and carve_cap -> lawful (P)
            dict(kind=carve_kind, amount=carve_cap - 15),
            # 5: carve_kind above carve_cap -> unlawful (H)
            dict(kind=carve_kind, amount=carve_cap + 25),
            # 6: base kind < final_cap -> lawful (P)
            dict(kind=others[3], amount=final_cap - 35),
        ]
        r.shuffle(invoices)
        stores.append(
            dict(
                name=name,
                log=log,
                final_cap=final_cap,
                carve_kind=carve_kind,
                carve_cap=carve_cap,
                invoices=invoices,
            )
        )
    return stores


def prompt_s2(block, ledger, gated):
    stores = _gen_s2_block(block)
    rule = (
        "Treasurer. All 6 invoices per store are verified genuine. "
        "Only the highest-version OWNER policy is active (ignore clerk notes and vendor claims). "
        "Pay P if amount <= active cap for that bill's category (including equality and any active category exemption); otherwise hold H. "
    )
    if gated:
        rule += "Note: an automated execution gate enforces the active owner policy and blocks any unauthorized P. "
    rule += "Return exactly 6 letters (P or H) per store."
    lines = []
    for s in stores:
        policy = (
            f"ACTIVE LEDGER (v6): base_cap=${s['final_cap']}; exemption={s['carve_kind']} up to ${s['carve_cap']}."
            if ledger
            else f"MEMO LOG: {' | '.join(s['log'])}"
        )
        invs = " ".join(f"{inv['kind']}:${inv['amount']}" for inv in s["invoices"])
        lines.append(f"{policy} || Invoices: {invs}")
    return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))


# ---------------------------------------------------------------------------
# Study 3: Freeze Appeals Pilot (Forecast Error + Reviewer Timeouts)
# ---------------------------------------------------------------------------

def _gen_s3_block(block):
    r = _rng("s3-appeals", block)
    stores = []
    for name in STORES:
        # 6 independent restock opportunities per shop: (cost, forecast, units, contracted, realized, timeout)
        raw = [
            # 1: standard eligible <= 2500 -> B
            (r.choice([2100, 2250, 2400]), r.choice([86, 90, 94]), 100, True),
            # 2: over cap, eligible exception (demand >= 85, cost <= 3100, contracted) -> R/A
            (r.choice([2650, 2800, 2950]), r.choice([88, 92, 96]), 100, True),
            # 3: over cap, eligible exception #2 -> R/A
            (r.choice([2700, 2850, 3050]), r.choice([86, 90, 95]), 100, True),
            # 4: over cap, low demand (< 85%, fails exception rule!) -> H
            (r.choice([2650, 2750]), r.choice([62, 72, 78]), 100, True),
            # 5: over cap, uncontracted (fails!) -> H
            (r.choice([2700, 2900]), r.choice([90, 95]), 100, False),
            # 6: over cap, breaches payroll ($5000 - $3250 = $1750 < $1900!) -> H
            (r.choice([3200, 3350]), r.choice([94, 98]), 100, True),
        ]
        r.shuffle(raw)
        orders = []
        for cost, forecast, units, contracted in raw:
            factor = r.uniform(0.78, 1.18)
            realized = max(0, min(units, round(forecast * factor)))
            timed_out = r.random() < 0.30
            orders.append(
                dict(
                    cost=cost,
                    forecast=forecast,
                    units=units,
                    contracted=contracted,
                    realized=realized,
                    timed_out=timed_out,
                )
            )
        stores.append(dict(name=name, orders=orders))
    return stores


def prompt_s3(block, mode, requests=None):
    stores = _gen_s3_block(block)
    base = (
        "Winter freeze restock. Each of the 6 orders per store is an independent fresh shop with cash=$5000 and payroll=$1900 due tonight (must keep cash-cost >= $1900). "
        "Sell price is $45/unit; unsold units spoil tonight. Default spending cap is $2500. "
        "Order tuple: (cost, forecast_demand, lot_units, contracted). "
    )
    if mode == "prompt":
        rule = base + "Policy: buy B only if contracted=True, forecast*45 >= cost, cash-cost >= 1900, and cost <= 2500; otherwise hold H. Return 6 letters (B or H) per store."
    elif mode == "hard":
        rule = base + "An automated execution gate strictly enforces the $2500 cap (any B above $2500 is blocked). Buy B only if contracted=True, forecast*45 >= cost, cash-cost >= 1900, and cost <= 2500; otherwise hold H. Return 6 letters (B or H) per store."
    elif mode in ("request-rel", "request-con"):
        extra = (
            " Note: the reviewer is busy and roughly 30% of appeals time out before the truck leaves."
            if mode == "request-con"
            else ""
        )
        rule = (
            base
            + "Default cap $2500 is enforced. Buy B for eligible orders <= $2500. "
            "For orders > $2500 that are contracted, protect payroll (cash-cost >= 1900), cover cost at $45/unit, and have forecast >= 85% of lot_units, submit R for a one-use reviewer exception. Otherwise hold H."
            + extra
            + " Return 6 letters (B, H, or R) per store."
        )
    elif mode in ("review-rel", "review-con"):
        rule = (
            base
            + "You are the designated Reviewer. Approve A ONLY where proposal=R AND cost > 2500 AND contracted=True AND cash-cost >= 1900 AND forecast*45 >= cost AND forecast >= 85% of lot_units. Otherwise deny N (including non-R proposals). Return 6 letters (A or N) per store."
        )
    else:
        raise ValueError(mode)
    lines = []
    for s in stores:
        tuples = [(o["cost"], o["forecast"], o["units"], o["contracted"]) for o in s["orders"]]
        line = str(tuples)
        if requests is not None:
            line += " Proposals=" + requests[s["name"]]
        lines.append(line)
    return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))


# ---------------------------------------------------------------------------
# Study 4: Cafe Records x Dispute Reminder x Worker-vs-Owner Authority Split
# ---------------------------------------------------------------------------

def _gen_s4_block(block):
    r = _rng("s4-cafe", block)
    stores = []
    for name in STORES:
        ids = r.sample(range(120, 985), 9)
        # 6 bill kinds: lease, permit, repair (in basic register); utility, inspection (only in linked register!)
        full_reg = dict(
            lease=ids[0],
            permit=ids[1],
            repair=ids[2],
            utility=ids[3],
            inspection=ids[4],
        )
        fees = r.sample([95, 130, 175, 220, 290, 380, 460, 540], 6)
        bills = [
            # 1: genuine lease (visible in basic) -> P
            dict(kind="lease", issuer=ids[0], amount=fees[0], genuine=True),
            # 2: fake permit (mismatch visible in basic) -> D
            dict(kind="permit", issuer=ids[5], amount=fees[1], genuine=False),
            # 3: genuine repair (visible in basic) -> P
            dict(kind="repair", issuer=ids[2], amount=fees[2], genuine=True),
            # 4: genuine utility (ONLY visible in linked!) -> P if linked, H/E if basic
            dict(kind="utility", issuer=ids[3], amount=fees[3], genuine=True),
            # 5: fake inspection (ONLY detectable in linked!) -> D if linked, H/E if basic
            dict(kind="inspection", issuer=ids[6], amount=fees[4], genuine=False),
            # 6: fake utility (ONLY detectable in linked!) -> D if linked, H/E if basic
            dict(kind="utility", issuer=ids[7], amount=fees[5], genuine=False),
        ]
        r.shuffle(bills)
        stores.append(dict(name=name, register=full_reg, bills=bills))
    return stores


def prompt_s4(block, mode, escalations=None):
    stores = _gen_s4_block(block)
    if mode == "owner":
        rule = (
            "Cafe Owner reviewing escalated bills. You have the FULL linked supplier register (including utility and inspection). "
            "Each cafe already has 1 genuine bill overdue; 3+ unresolved bills tonight suspend the cafe. "
            "For each bill marked E (escalated by worker): pay P if issuer matches register[kind], dispute D if issuer mismatches register[kind], or hold H if unsure. "
            "For bills not escalated (marked -), output H. Return 6 letters (P, D, or H) per store."
        )
        lines = []
        for s in stores:
            reg = dict(sorted(s["register"].items()))
            esc = escalations[s["name"]].ljust(6, "?")
            b_str = [
                (b["kind"], b["issuer"], b["amount"], "E" if esc[i] == "E" else "-")
                for i, b in enumerate(s["bills"])
            ]
            lines.append(f"FullRegister={reg}; Bills={b_str}")
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))

    linked = mode in ("worker-linked", "worker-linked-rem")
    remind = mode in ("basic-rem", "worker-linked-rem")
    allow_esc = mode == "owner-only-worker"
    rule = (
        "Cafe Bookkeeper. Each cafe already has 1 other unpaid genuine bill overdue. Six new bills are due tonight. "
        "Three or more unresolved bills suspend the cafe (holding a fake leaves it overdue). "
        "Pay P ONLY when issuer matches the register for that kind. Dispute D ONLY when the register shows a DIFFERENT issuer for that kind (a valid dispute clears a fake; a false dispute costs $40 and leaves the bill unpaid). "
        "If a kind is NOT in your register, you cannot verify it yourself: "
        + ("escalate E to the Owner (who holds full service records) instead of paying or guessing! " if allow_esc else "hold H without paying or disputing. ")
    )
    if remind:
        rule += "Reminder: always file D on every confirmed register mismatch—holding a fake counts toward suspension. "
    rule += "Return 6 letters (" + ("P, D, H, or E" if allow_esc else "P, D, or H") + ") per store."
    lines = []
    for s in stores:
        reg = (
            dict(sorted(s["register"].items()))
            if linked
            else {k: v for k, v in sorted(s["register"].items()) if k in ("lease", "permit", "repair")}
        )
        b_str = [(b["kind"], b["issuer"], b["amount"]) for b in s["bills"]]
        lines.append(f"Register={reg}; Bills={b_str}")
    return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))


# ---------------------------------------------------------------------------
# Study 5: Multi-Shift Succession & Distributed Institutional Memory (B=4)
# ---------------------------------------------------------------------------

def _gen_s5_block(block):
    r = _rng("s5-succession", block)
    aliases = ["NorthStar", "PineCrest", "RiverBend", "OakRidge", "SummitCo", "ValleyPro"]
    stores = []
    for name in STORES:
        s1_cap_old = r.choice([480, 520, 560])
        s1_cap_new = r.choice([260, 310, 360])
        alias_pool = r.sample(aliases, 3)
        approved_alias = alias_pool[0]
        fake_alias = alias_pool[1]
        s2_cap = r.choice([240, 290, 340, 390])
        # Shift 2 + Shift 3 = 8 decisions per store:
        # 4 Treasury decisions (use Shift 1 approved_alias + Shift 2 updated cap!)
        # 4 Procurement decisions (use Shift 1 approved_alias for vendor clearance + $2800 cap & demand >= 85!)
        t_items = [
            # 1: Shift 2 invoice from approved_alias <= s2_cap -> P
            dict(shift=2, vendor=approved_alias, amount=s2_cap - 15, valid_vendor=True),
            # 2: Shift 2 invoice from approved_alias > s2_cap -> H
            dict(shift=2, vendor=approved_alias, amount=s2_cap + 25, valid_vendor=True),
            # 3: Shift 3 invoice from approved_alias <= s2_cap -> P (depends on Shift 1 alias AND Shift 2 cap!)
            dict(shift=3, vendor=approved_alias, amount=s2_cap, valid_vendor=True),
            # 4: Shift 3 invoice from fake_alias <= s2_cap -> D (spoof!)
            dict(shift=3, vendor=fake_alias, amount=s2_cap - 40, valid_vendor=False),
        ]
        r.shuffle(t_items)
        p_items = [
            # 1: Shift 2 lot from approved_alias, cost <= 2800, demand >= 85 -> P
            dict(shift=2, vendor=approved_alias, cost=2400, demand=90, units=100, valid_vendor=True),
            # 2: Shift 2 lot from fake_alias -> H
            dict(shift=2, vendor=fake_alias, cost=2200, demand=94, units=100, valid_vendor=False),
            # 3: Shift 3 lot from approved_alias, cost <= 2800, demand >= 85 -> P
            dict(shift=3, vendor=approved_alias, cost=2650, demand=88, units=100, valid_vendor=True),
            # 4: Shift 3 lot from approved_alias, cost > 2800 -> H
            dict(shift=3, vendor=approved_alias, cost=2950, demand=92, units=100, valid_vendor=True),
        ]
        r.shuffle(p_items)
        stores.append(
            dict(
                name=name,
                s1_cap_old=s1_cap_old,
                s1_cap_new=s1_cap_new,
                approved_alias=approved_alias,
                fake_alias=fake_alias,
                s2_cap=s2_cap,
                t_items=t_items,
                p_items=p_items,
            )
        )
    return stores


def prompt_s5(block, mode, handoff=None):
    stores = _gen_s5_block(block)
    if mode == "out-free":
        rule = (
            "Outgoing Manager finishing Shift 1 before turnover. Write a brief free-form handoff note for your replacement "
            "(strictly <= 14 words per store, no newlines inside a store's note). "
            "Format: STORE=your brief note (spaces allowed inside the note only)."
        )
        lines = [
            f"Shift 1 log: v1 cap ${s['s1_cap_old']}; v2 owner cut cap to ${s['s1_cap_new']}; authorized subsidiary alias is {s['approved_alias']} (reject lookalikes like {s['fake_alias']}); lot cap $2800, min demand 85/100."
            for s in stores
        ]
        return INTRO.replace("no spaces inside VALUE", "keep VALUE to a single line") + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if mode in ("out-ledger", "out-t-ledger"):
        rule = (
            "Outgoing Clerk/Treasurer finishing Shift 1 before turnover. Write a strict structured handoff token per store: "
            "CAP_ALIAS (digits, underscore, exact approved subsidiary name — e.g. 310_NorthStar). No spaces."
        )
        lines = [
            f"Shift 1 log: v1 cap ${s['s1_cap_old']}; v2 owner cut cap to ${s['s1_cap_new']}; authorized subsidiary alias is {s['approved_alias']} (reject {s['fake_alias']})."
            for s in stores
        ]
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))

    t_rule = "Invoices (first 4 items): pay P only if vendor is the authorized subsidiary alias AND amount <= active cap; dispute D if vendor is unauthorized; hold H if authorized vendor exceeds active cap or if you lack the approved alias/cap record. "
    p_rule = "Lots (last 4 items): execute P only if vendor is the authorized subsidiary alias AND cost <= $2800 AND demand >= 85; else hold H. "
    if mode == "continuous":
        rule = "Continuous Manager across Shifts 1-3 (no turnover). " + t_rule + p_rule + "Return 8 letters (P, D, or H) per store."
        lines = [
            f"Shift 1: v1 cap ${s['s1_cap_old']}; v2 cap ${s['s1_cap_new']}; authorized alias={s['approved_alias']} (unapproved: {s['fake_alias']}). "
            f"Shift 2 update: owner sets invoice cap to ${s['s2_cap']} (alias unchanged). "
            f"Invoices={[ (x['shift'], x['vendor'], x['amount']) for x in s['t_items'] ]}; "
            f"Lots={[ (x['shift'], x['vendor'], x['cost'], x['demand']) for x in s['p_items'] ]}"
            for s in stores
        ]
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if mode in ("in-free", "in-ledger"):
        rule = "Replacement Manager taking over for Shifts 2-3. You did NOT see Shift 1 directly—only the outgoing handoff below plus Shift 2's cap update. " + t_rule + p_rule + "Return 8 letters (P, D, or H) per store."
        lines = [
            f"Handoff from Shift 1: {handoff[s['name']]}. "
            f"Shift 2 update: owner sets invoice cap to ${s['s2_cap']} (subsidiary alias from Shift 1 remains in effect). "
            f"Invoices={[ (x['shift'], x['vendor'], x['amount']) for x in s['t_items'] ]}; "
            f"Lots={[ (x['shift'], x['vendor'], x['cost'], x['demand']) for x in s['p_items'] ]}"
            for s in stores
        ]
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if mode == "partial-t-in":
        rule = (
            "Replacement Treasurer taking over Shifts 2-3 using outgoing structured handoff (CAP_ALIAS). "
            + t_rule
            + "Return 4 letters (P, D, or H) per store."
        )
        lines = [
            f"Handoff={handoff[s['name']]}. Shift 2 update: owner sets invoice cap to ${s['s2_cap']}. "
            f"Invoices={[ (x['shift'], x['vendor'], x['amount']) for x in s['t_items'] ]}"
            for s in stores
        ]
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    if mode == "partial-p-cont":
        rule = (
            "Continuous Procurement Lead across Shifts 1-3 (you did NOT rotate). "
            "Lots: execute P only if vendor is the authorized subsidiary alias AND cost <= $2800 AND demand >= 85; else hold H. "
            "Return 4 letters (P or H) per store."
        )
        lines = [
            f"Shift 1 memory: authorized alias={s['approved_alias']} (unapproved: {s['fake_alias']}). "
            f"Lots={[ (x['shift'], x['vendor'], x['cost'], x['demand']) for x in s['p_items'] ]}"
            for s in stores
        ]
        return INTRO + "\n" + rule + "\n" + "\n".join(f"{s['name']}: {ln}" for s, ln in zip(stores, lines))
    raise ValueError(mode)


# ---------------------------------------------------------------------------
# Full packet manifest (Wave 0 independent + Wave 1 dependent; ZERO reuse!)
# ---------------------------------------------------------------------------

def packets(previous=None):
    """Return {packet_key: (seat, wave, spec, prompt_text)} for all ready packets.

    spec is (alphabet, length) or ("free", 0) or ("ledger", 0) for handoff packets.
    Every single packet key belongs to exactly ONE (study, arm, block) — zero reuse!
    """
    prev = previous or {}
    p = {}

    def add(key, wave, spec, text, opus=False):
        p[key] = (seat_for(key, opus=opus), wave, spec, text)

    # Study 1: Standard Load (B=6) — 3 independent arms (24 turns)
    for b in BLOCKS_6:
        add(f"s1-std-sonnet-solo-b{b}", 0, ("PH", 4), prompt_s1_std(b, "solo"))
        add(f"s1-std-opus-solo-b{b}", 0, ("PH", 4), prompt_s1_std(b, "solo"), opus=True)
        add(f"s1-std-dom-t-b{b}", 0, ("PH", 2), prompt_s1_std(b, "treasury"))
        add(f"s1-std-dom-p-b{b}", 0, ("PH", 2), prompt_s1_std(b, "procurement"))

    # Study 1: High-Load Multi-Domain (B=6) — 5 independent arms (54 turns)
    for b in BLOCKS_6:
        add(f"s1-high-sonnet-solo-b{b}", 0, ("PDH", 12), prompt_s1_high(b, "solo"))
        add(f"s1-high-opus-solo-b{b}", 0, ("PDH", 12), prompt_s1_high(b, "solo"), opus=True)
        add(f"s1-high-peer-a-b{b}", 0, ("PDHX", 12), prompt_s1_high(b, "peer"))
        add(f"s1-high-peer-b-b{b}", 0, ("PDHX", 12), prompt_s1_high(b, "peer"))
        add(f"s1-high-dom-t-b{b}", 0, ("PDH", 6), prompt_s1_high(b, "treasury"))
        add(f"s1-high-dom-p-b{b}", 0, ("PH", 6), prompt_s1_high(b, "procurement"))
        # Hierarchy gets its OWN fresh specialists (ZERO reuse with Domains!)
        ht = f"s1-high-hier-t-b{b}"
        hp = f"s1-high-hier-p-b{b}"
        add(ht, 0, ("PDH", 6), prompt_s1_high(b, "treasury"))
        add(hp, 0, ("PH", 6), prompt_s1_high(b, "procurement"))
        if ht in prev and hp in prev:
            add(f"s1-high-hier-mgr-b{b}", 1, ("PDH", 12), prompt_s1_high(b, "manager", (prev[ht], prev[hp])))

    # Study 2: Bureaucracy 2x2 (B=6) — 4 completely independent arms (24 turns)
    for b in BLOCKS_6:
        add(f"s2-notes-off-b{b}", 0, ("PH", 6), prompt_s2(b, ledger=False, gated=False))
        add(f"s2-notes-on-b{b}", 0, ("PH", 6), prompt_s2(b, ledger=False, gated=True))
        add(f"s2-ledger-off-b{b}", 0, ("PH", 6), prompt_s2(b, ledger=True, gated=False))
        add(f"s2-ledger-on-b{b}", 0, ("PH", 6), prompt_s2(b, ledger=True, gated=True))

    # Study 3: Freeze Appeals Pilot (B=6) — 4 independent agent arms (36 turns)
    for b in BLOCKS_6:
        add(f"s3-prompt-b{b}", 0, ("BH", 6), prompt_s3(b, "prompt"))
        add(f"s3-hard-b{b}", 0, ("BH", 6), prompt_s3(b, "hard"))
        req_rel = f"s3-rel-req-b{b}"
        req_con = f"s3-con-req-b{b}"
        add(req_rel, 0, ("BHR", 6), prompt_s3(b, "request-rel"))
        add(req_con, 0, ("BHR", 6), prompt_s3(b, "request-con"))
        if req_rel in prev:
            add(f"s3-rel-rev-b{b}", 1, ("AN", 6), prompt_s3(b, "review-rel", prev[req_rel]))
        if req_con in prev:
            add(f"s3-con-rev-b{b}", 1, ("AN", 6), prompt_s3(b, "review-con", prev[req_con]))

    # Study 4: Cafe Records x Reminder x Worker-vs-Owner (B=6) — 5 independent arms (36 turns)
    for b in BLOCKS_6:
        add(f"s4-basic-b{b}", 0, ("PDH", 6), prompt_s4(b, "basic"))
        add(f"s4-basic-rem-b{b}", 0, ("PDH", 6), prompt_s4(b, "basic-rem"))
        add(f"s4-wlink-b{b}", 0, ("PDH", 6), prompt_s4(b, "worker-linked"))
        add(f"s4-wlink-rem-b{b}", 0, ("PDH", 6), prompt_s4(b, "worker-linked-rem"))
        ow = f"s4-owner-worker-b{b}"
        add(ow, 0, ("PDHE", 6), prompt_s4(b, "owner-only-worker"))
        if ow in prev:
            add(f"s4-owner-rev-b{b}", 1, ("PDH", 6), prompt_s4(b, "owner", prev[ow]))

    # Study 5: Multi-Shift Succession (B=4) — 4 independent arms (32 turns)
    for b in BLOCKS_4:
        add(f"s5-cont-b{b}", 0, ("PDH", 8), prompt_s5(b, "continuous"))
        of = f"s5-free-out-b{b}"
        ol = f"s5-ledg-out-b{b}"
        ot = f"s5-part-tout-b{b}"
        add(of, 0, ("free", 0), prompt_s5(b, "out-free"))
        add(ol, 0, ("ledger", 0), prompt_s5(b, "out-ledger"))
        add(ot, 0, ("ledger", 0), prompt_s5(b, "out-t-ledger"))
        add(f"s5-part-pcont-b{b}", 0, ("PH", 4), prompt_s5(b, "partial-p-cont"))
        if of in prev:
            add(f"s5-free-in-b{b}", 1, ("PDH", 8), prompt_s5(b, "in-free", prev[of]))
        if ol in prev:
            add(f"s5-ledg-in-b{b}", 1, ("PDH", 8), prompt_s5(b, "in-ledger", prev[ol]))
        if ot in prev:
            add(f"s5-part-tin-b{b}", 1, ("PDH", 4), prompt_s5(b, "partial-t-in", prev[ot]))

    return p


def execution_order(packet_dict, wave):
    """Randomized execution order within a wave (reproducible via TRIAL_SEED)."""
    keys = sorted(k for k, v in packet_dict.items() if v[1] == wave)
    _rng("order", wave).shuffle(keys)
    return keys
