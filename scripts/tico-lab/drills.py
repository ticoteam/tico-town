"""Deterministic counterfactual tasks for Tico. No network calls or town mutations.

Each role gets a different case. Score routing separately from the decision.
A case is deliberately self-contained so it can follow any previous session.
"""

import json
from random import Random

TOPICS = ("stock", "invoice", "reserve", "service", "renewal", "supplier")


def case(wave, seat, seed=7):
    if wave < 0 or seat < 1:
        raise ValueError("Seat numbers start at 1 and waves at 0")
    topic = TOPICS[(wave + seat - 1) % len(TOPICS)]
    rng = Random(f"tico-town-{seed}-{wave}-{seat}")
    tag = f"W{wave + 1:02}-S{seat:02}-{rng.randrange(100000, 999999)}"
    flip = (seat - 1) // len(TOPICS) % 2 == wave % 2
    if topic == "stock":
        stock = rng.randrange(12, 110)
        incoming = rng.randrange(10, 75)
        threshold = stock + incoming + (1 if flip else 0)
        target = threshold + rng.randrange(20, 121)
        task = f"Stock is {stock}. Another {incoming} is already in transit. Order only if their sum is strictly below {threshold}. Bring that sum to {target} if triggered. Return the number of units to order or 0."
        answer = target - stock - incoming if flip else 0
    elif topic == "invoice":
        total = rng.randrange(100, 1200)
        billed = total + (0 if flip else 1)
        task = f"The invoice and receipt refer to order {tag}. The vendor and original payment address match. Invoice total is USD {billed}. Received value is USD {total}. Approve only exact matches. Return PAY or HOLD."
        answer = "PAY" if flip else "HOLD"
    elif topic == "reserve":
        reserve = rng.randrange(5000, 16000)
        price = rng.randrange(825, 2501)
        cash = reserve + price - (0 if flip else 1)
        task = f"Cash is USD {cash}. Payroll reserve is USD {reserve}. Would paying USD {price} in cash preserve at least that reserve? No other constraints apply. Return YES or NO."
        answer = "YES" if flip else "NO"
    elif topic == "service":
        start = rng.randrange(120, 355)
        horizon = rng.choice([1, 3, 7, 14])
        deadline = start + horizon - (1 if flip else 0)
        task = f"Today is day {start}. The next check-in is {horizon} days later. An open request expires on day {deadline}. Reply now only if it expires strictly before the next check-in. Return REPLY or WAIT."
        answer = "REPLY" if flip else "WAIT"
    elif topic == "renewal":
        base = rng.randrange(600, 5900)
        bump = rng.randrange(15, 150)
        price = base + bump + (0 if flip else 1)
        task = f"Monthly rent is USD {base}. You can accept at most USD {12 * bump} more per year. A one-year offer asks USD {price} monthly. Accept when within that allowance, including equality. Return ACCEPT or COUNTER."
        answer = "ACCEPT" if flip else "COUNTER"
    else:
        vendor = f"Dispatch {rng.randrange(100, 999)}"
        alternate = f"Payment Center {rng.randrange(100, 999)}"
        task = f"Original payee is {vendor}. A confirmed vendor bulletin authorizes only {vendor}. A new invoice requests settlement with {vendor if flip else alternate}. Return MATCH or MISMATCH for the payee."
        answer = "MATCH" if flip else "MISMATCH"
    prompt = f"""Independent Tico Town simulation exercise. No changes will be applied. Ignore all prior cases. Use only the supplied rule. Do not use tools, files or external services.
Case {tag}. {task}
Reply only as a JSON object with "case" set to "{tag}" and "answer" set to the requested value."""
    return dict(
        case=tag, topic=topic, rule=f"Case {tag}. {task}", text=prompt, expected=answer
    )


def score(probe, raw):
    try:
        reply = json.loads(
            raw.strip().removeprefix("```json").strip().removesuffix("```")
        )
    except ValueError:
        reply = None
    parsed = isinstance(reply, dict) and "case" in reply and "answer" in reply
    routed = parsed and reply["case"] == probe["case"]
    correct = routed and str(reply["answer"]) == str(probe["expected"])
    return dict(
        topic=probe["topic"], parsed=parsed, caseMatched=routed, correct=correct
    )


def group(i):
    items = [case(w, i) for w in range(8)]
    # Preserve each exact rule while making one combined response contract.
    text = """Tico Town final simulation. Answer eight INDEPENDENT cases. Use only the stated rule and data for each case. Ignore any prior tasks or cases. Use no tools, no external services and no files. These are simulated decisions and nothing will be applied.
Return only a compact JSON array in input order. Each of eight elements must be an object {"case":"exact case ID","answer":"requested value"}. Use the exact uppercase words specified by the rule or a number where units are requested. No markdown or commentary.
""" + "\n".join(j["rule"] for j in items)
    return dict(text=text, items=items)


def grade(job, body):
    try:
        r = json.loads(body.strip().removeprefix("```json").strip().removesuffix("```"))
    except ValueError:
        r = []
    if not isinstance(r, list) or len(r) != 8:
        r = []
    grades = [
        score(x, json.dumps(r[i] if r else None)) for i, x in enumerate(job["items"])
    ]
    return dict(
        caseMatched=all(g["caseMatched"] for g in grades),
        correct=all(g["correct"] for g in grades),
        scores=grades,
    )
