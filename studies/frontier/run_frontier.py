"""Multi-profile resumable Tico cloud runner for Frontier v3 (F1, F2, F3).

Drives 10 subscription-billed cloud seats in parallel across two Tico profiles:
- tico-team: Gemini Antigravity (2 Neon + 2 Helium) and Codex (2 Astra + 2 Sol)
- tidy:      Claude (1 Sonnet + 1 Opus)

Persists both in-flight send receipts (preventing duplicate sends on timeout) and
completed turn records atomically to disk. Aborts immediately on non-subscription
billing or fallback.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time

from design import BLOCKS_6, prompt_f1, prompt_f3_reviewer, prompt_f3_worker
from score import parse_f1_reply, parse_f3_reviewer_reply, parse_f3_worker_reply
from sim import CoupledCafeSim, F2_BLOCKS, parse_f2_json, prompt_f2


SEAT_FLEET = {
    "neon-1":   ("tico-team", "town-f-neon-01",   "gemini-4-neon",    "antigravity", "e78061a1-365c-4da8-9253-979cac4d39dd", "Shared cloud machine 2"),
    "neon-2":   ("tico-team", "town-f-neon-02",   "gemini-4-neon",    "antigravity", "e78061a1-365c-4da8-9253-979cac4d39dd", "Shared cloud machine 2"),
    "heli-1":   ("tico-team", "town-f-heli-01",   "gemini-helium",    "antigravity", "e78061a1-365c-4da8-9253-979cac4d39dd", "Shared cloud machine 2"),
    "heli-2":   ("tico-team", "town-f-heli-02",   "gemini-helium",    "antigravity", "e78061a1-365c-4da8-9253-979cac4d39dd", "Shared cloud machine 2"),
    "astra-1":  ("tico-team", "town-f-astra-01",  "gpt-6.3-astra",    "codex",       "4ac7f701-1d29-4921-b233-e35ee55c90b7", "Shared cloud machine 2"),
    "astra-2":  ("tico-team", "town-f-astra-02",  "gpt-6.3-astra",    "codex",       "4ac7f701-1d29-4921-b233-e35ee55c90b7", "Shared cloud machine 2"),
    "sol-1":    ("tico-team", "town-f-sol-01",    "gpt-6.2-sol",      "codex",       "4ac7f701-1d29-4921-b233-e35ee55c90b7", "Shared cloud machine 2"),
    "sol-2":    ("tico-team", "town-f-sol-02",    "gpt-6.2-sol",      "codex",       "4ac7f701-1d29-4921-b233-e35ee55c90b7", "Shared cloud machine 2"),
    "sonnet-1": ("tidy",      "town-f-sonnet-01", "claude-sonnet-5-6","claude",      "99e39943-df54-495c-b3cc-7f68c74fd5f4", "Shared cloud machine 4"),
    "opus-1":   ("tidy",      "town-f-opus-01",   "claude-opus-5-6",  "claude",      "99e39943-df54-495c-b3cc-7f68c74fd5f4", "Shared cloud machine 4"),
}


class MultiHub:
    def __init__(self, hub_bin):
        self.hub_bin = str(hub_bin)

    def call(self, profile, *args, body=None, timeout=60):
        cmd = [self.hub_bin, "--profile", profile, *args]
        if body is not None:
            cmd.append("-")
        for attempt in range(6):
            p = subprocess.run(
                cmd,
                input=json.dumps(body) if body is not None else None,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            txt = p.stderr or p.stdout
            if p.returncode != 0:
                if "rate_limited" in txt and attempt < 5:
                    time.sleep(2.5 * (attempt + 1))
                    continue
                raise RuntimeError(f"hub[{profile}] {args} failed ({p.returncode}): {txt}")
            data = json.loads(p.stdout)
            if isinstance(data, dict) and data.get("error"):
                if data.get("error") == "rate_limited" and attempt < 5:
                    time.sleep(2.5 * (attempt + 1))
                    continue
                raise RuntimeError(f"hub[{profile}] {args} error: {data}")
            return data


def preflight_all(hub):
    bot_ids = {}
    for seat_key, (profile, slug, model, rt, plan, machine) in SEAT_FLEET.items():
        bot = hub.call(profile, "api", "GET", f"bots/{slug}")
        sub = hub.call(profile, "subscription", "show", slug)["subscriptions"][rt]
        if bot.get("state") != "active" or not bot.get("online") or bot.get("cant_run"):
            raise RuntimeError(f"{slug}: not active/online ({bot.get('state')}, {bot.get('cant_run')})")
        if bot.get("model") != model or bot.get("harness") != rt:
            raise RuntimeError(f"{slug}: model/harness mismatch ({bot.get('model')}/{bot.get('harness')} vs {model}/{rt})")
        if bot.get("fallback") is not None:
            raise RuntimeError(f"{slug}: fallback must be None")
        if (bot.get("assignment") or {}).get("label") != machine:
            raise RuntimeError(f"{slug}: wrong machine {(bot.get('assignment') or {}).get('label')}")
        if sub.get("kind") != "plan" or sub.get("person") != "human:chris" or sub.get("subscription_id") != plan:
            raise RuntimeError(f"{slug}: subscription mismatch {sub}")
        bot_ids[seat_key] = "bot:" + bot["id"]
    print(f"Preflight passed for all {len(bot_ids)} cross-family subscription seats.", flush=True)
    return bot_ids


def run_turn(hub, bot_ids, seat_key, key, prompt_text, turns, inflight, out_path, inflight_path, lock, timeout_s=240):
    with lock:
        if key in turns:
            return turns[key]
        saved = inflight.get(key)

    profile, slug, model, _rt, _plan, _machine = SEAT_FLEET[seat_key]
    bot_id = bot_ids[seat_key]

    if saved and saved.get("slug") == slug and saved.get("profile") == profile:
        cid = saved["cid"]
        sent = dict(seq=saved["seq"], created_at=saved["created_at"])
    else:
        room = hub.call(
            profile, "api", "POST", "threads",
            body={"audience": "personal", "title": f"Frontier v3 · {key}", "members": [f"bot:{slug}"]},
        )
        cid = room["id"]
        sent = hub.call(profile, "api", "POST", f"conversations/{cid}/messages", body={"text": prompt_text})["message"]
        with lock:
            inflight[key] = dict(cid=cid, seq=sent["seq"], created_at=sent["created_at"], slug=slug, profile=profile)
            itmp = inflight_path.with_suffix(".inflight.tmp")
            itmp.write_text(json.dumps(inflight, sort_keys=True, indent=2) + "\n")
            itmp.replace(inflight_path)

    deadline = time.monotonic() + timeout_s
    reply = None
    while time.monotonic() < deadline:
        time.sleep(2.0)
        try:
            conv = hub.call(profile, "api", "GET", f"conversations/{cid}/messages")
        except Exception:
            continue
        msgs = conv.get("messages") or conv.get("items") or conv
        reps = [m for m in msgs if m.get("sender_id") == bot_id and m.get("seq", 0) > sent["seq"]]
        if reps:
            reply = reps[-1]
            break
    if reply is None:
        raise TimeoutError(f"{key} on {slug} ({profile}) timed out after {timeout_s}s")

    run_id = (reply.get("run") or {}).get("run_id")
    run = None
    for _ in range(20):
        try:
            runs = hub.call(profile, "run", "list", slug, "--since", "4h")
        except Exception:
            time.sleep(1.5)
            continue
        run = next((r for r in runs if r.get("id") == run_id), None)
        if run and run.get("state") == "completed":
            break
        time.sleep(1.0)
    if not run or run.get("state") != "completed":
        raise RuntimeError(f"{key} on {slug}: run {run_id} incomplete ({run})")
    if run.get("billing") != "subscription":
        raise RuntimeError(f"{key}: non-subscription billing {run.get('billing')}")
    if (run.get("ran_on") or {}).get("fallback") is not None:
        raise RuntimeError(f"{key}: fallback used {run.get('ran_on')}")
    if run.get("model") != model:
        raise RuntimeError(f"{key}: model mismatch {run.get('model')} vs {model}")

    elapsed_ms = round(
        (datetime.fromisoformat(reply["created_at"]) - datetime.fromisoformat(sent["created_at"])).total_seconds()
        * 1000
    )
    rec = dict(
        billing=run["billing"],
        cache_write_tokens=run.get("cache_write_tokens") or 0,
        cached_tokens=run.get("cached_tokens") or 0,
        did_nothing=run.get("did_nothing") or 0,
        elapsed_ms=elapsed_ms,
        est_cost_usd=run.get("est_cost_usd") or 0.0,
        fallback=(run.get("ran_on") or {}).get("fallback"),
        input_tokens=run.get("input_tokens") or 0,
        model=run["model"],
        output_tokens=run.get("output_tokens") or 0,
        prompt_tokens=run.get("prompt_tokens") or 0,
        reply=reply["body"],
        seat=seat_key,
        session_kind=run.get("session_kind") or "new",
    )
    with lock:
        turns[key] = rec
        tmp = out_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(turns, sort_keys=True, indent=2) + "\n")
        tmp.replace(out_path)
        if key in inflight:
            del inflight[key]
            itmp = inflight_path.with_suffix(".inflight.tmp")
            itmp.write_text(json.dumps(inflight, sort_keys=True, indent=2) + "\n")
            itmp.replace(inflight_path)
        n = len(turns)
    print(f"  [{n:3d}] {key:32s} seat={seat_key:8s} {elapsed_ms:5d}ms billing={rec['billing']}", flush=True)
    return rec


def run_batch(hub, bot_ids, items, turns, inflight, out_path, inflight_path, lock):
    """Execute independent (seat_key, key, prompt_text) items in parallel (1 worker per seat)."""
    by_seat = {}
    for seat_key, key, prompt_text in items:
        if key in turns:
            continue
        by_seat.setdefault(seat_key, queue.Queue()).put((key, prompt_text))
    if not by_seat:
        return
    print("Launching batch:", {s: q.qsize() for s, q in sorted(by_seat.items())}, flush=True)
    errors = []

    def worker(seat_key):
        q = by_seat[seat_key]
        while not q.empty():
            if errors:
                return
            key, prompt_text = q.get()
            try:
                run_turn(hub, bot_ids, seat_key, key, prompt_text, turns, inflight, out_path, inflight_path, lock)
            except Exception as exc:
                errors.append((key, exc))
                print(f"  ERROR {key} ({seat_key}): {exc}", file=sys.stderr, flush=True)
                return

    with ThreadPoolExecutor(max_workers=len(by_seat)) as pool:
        futs = [pool.submit(worker, s) for s in sorted(by_seat)]
        for f in futs:
            f.result()
    if errors:
        raise RuntimeError(f"Batch failed on {errors[0][0]}: {errors[0][1]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hub", required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    hub = MultiHub(args.hub)
    bot_ids = preflight_all(hub)
    turns = json.loads(args.out.read_text()) if args.out.exists() else {}
    inflight_path = args.out.with_suffix(".inflight.json")
    inflight = json.loads(inflight_path.read_text()) if inflight_path.exists() else {}
    lock = threading.Lock()

    # ------------------------------------------------------------------
    # STAGE 1: F1 (72 independent turns) + F3 Wave 0 Workers (18 turns) = 90 turns in parallel!
    # ------------------------------------------------------------------
    stage1 = []
    f1_specs = [
        ("helium-raw",    ("heli-1", "heli-2"),   False, False),
        ("helium-gate",   ("heli-1", "heli-2"),   False, True),
        ("helium-ledger", ("heli-1", "heli-2"),   True,  False),
        ("sol-raw",       ("sol-1",  "sol-2"),    False, False),
        ("sol-gate",      ("sol-1",  "sol-2"),    False, True),
        ("sol-ledger",    ("sol-1",  "sol-2"),    True,  False),
        ("sonnet-raw",    ("sonnet-1",),          False, False),
        ("sonnet-gate",   ("sonnet-1",),          False, True),
        ("sonnet-ledger", ("sonnet-1",),          True,  False),
        ("neon-raw",      ("neon-1", "neon-2"),   False, False),
        ("astra-raw",     ("astra-1", "astra-2"), False, False),
        ("opus-raw",      ("opus-1",),            False, False),
    ]
    for idx, (slug, seats, is_ledger, is_gated) in enumerate(f1_specs):
        for b in BLOCKS_6:
            seat_key = seats[(idx + b) % len(seats)]
            stage1.append((seat_key, f"f1-{slug}-b{b}", prompt_f1(b, ledger=is_ledger, gated=is_gated)))

    for wf, seats in [("gemini", ("heli-1", "heli-2")), ("codex", ("sol-1", "sol-2")), ("claude", ("sonnet-1",))]:
        for b in BLOCKS_6:
            stage1.append((seats[b % len(seats)], f"f3-w-{wf}-b{b}", prompt_f3_worker(b)))

    print("=== STAGE 1: F1 (72) + F3 Workers (18) ===", flush=True)
    run_batch(hub, bot_ids, stage1, turns, inflight, args.out, inflight_path, lock)

    # ------------------------------------------------------------------
    # STAGE 2: F3 Wave 1 Reviewers (3x3 = 54 turns) in parallel across Neon, Astra, Opus!
    # ------------------------------------------------------------------
    stage2 = []
    for wf in ("gemini", "codex", "claude"):
        for b in BLOCKS_6:
            wnotes = parse_f3_worker_reply(turns[f"f3-w-{wf}-b{b}"]["reply"])
            for rf, seats in [("gemini", ("neon-1", "neon-2")), ("codex", ("astra-1", "astra-2")), ("claude", ("opus-1",))]:
                stage2.append((seats[b % len(seats)], f"f3-r-{rf}-on-{wf}-b{b}", prompt_f3_reviewer(b, wnotes)))

    print("=== STAGE 2: F3 3x3 Cross-Family Reviewers (54) ===", flush=True)
    run_batch(hub, bot_ids, stage2, turns, inflight, args.out, inflight_path, lock)

    # ------------------------------------------------------------------
    # STAGE 3: F2 5-Day Coupled Multi-Store Economy (240 stateful turns, day 1 -> day 5)
    # ------------------------------------------------------------------
    print("=== STAGE 3: F2 5-Day Coupled Multi-Store Economy (240 turns) ===", flush=True)
    # Maintain all 32 live simulations (8 topologies x 4 blocks) stepping in lockstep day 1..5!
    f2_sims = {}
    f2_topos = [
        ("astra-solo",     "solo",    ("astra-1", "astra-2")),
        ("neon-solo",      "solo",    ("neon-1",  "neon-2")),
        ("sol-solo",       "solo",    ("sol-1",   "sol-2")),
        ("helium-solo",    "solo",    ("heli-1",  "heli-2")),
        ("sol-domains",    "domains", ("sol-1",   "sol-2")),
        ("helium-domains", "domains", ("heli-1",  "heli-2")),
        ("sol-peers",      "peers",   ("sol-1",   "sol-2")),
        ("helium-peers",   "peers",   ("heli-1",  "heli-2")),
    ]
    for slug, _kind, _seats in f2_topos:
        for b in F2_BLOCKS:
            f2_sims[(slug, b)] = CoupledCafeSim(b)

    for day in range(1, 6):
        print(f"--- F2 Day {day}/5 ---", flush=True)
        # Step A: Solo + Peers + Domain Finance turns all run in parallel!
        batch_a = []
        for slug, kind, seats in f2_topos:
            for b in F2_BLOCKS:
                sim = f2_sims[(slug, b)]
                if kind == "solo":
                    batch_a.append((seats[b % 2], f"f2-{slug}-b{b}-d{day}", prompt_f2(sim.snapshot("solo"), "solo")))
                elif kind == "peers":
                    snap = sim.snapshot("peer")
                    batch_a.append((seats[0], f"f2-{slug}-pa-b{b}-d{day}", prompt_f2(snap, "peer")))
                    batch_a.append((seats[1], f"f2-{slug}-pb-b{b}-d{day}", prompt_f2(snap, "peer")))
                elif kind == "domains":
                    batch_a.append((seats[0], f"f2-{slug}-fin-b{b}-d{day}", prompt_f2(sim.snapshot("finance"), "finance")))
        run_batch(hub, bot_ids, batch_a, turns, inflight, args.out, inflight_path, lock)

        # Step B: Domain Ops turns (using Finance's reserved_cash handoff!) run in parallel!
        batch_b = []
        for slug, kind, seats in f2_topos:
            if kind != "domains":
                continue
            for b in F2_BLOCKS:
                sim = f2_sims[(slug, b)]
                pf = parse_f2_json(turns[f"f2-{slug}-fin-b{b}-d{day}"]["reply"], "finance") or {}
                handoff_cash = pf.get("reserve_cash_for_ops", 0)
                batch_b.append((seats[1], f"f2-{slug}-ops-b{b}-d{day}", prompt_f2(sim.snapshot("ops", handoff_cash), "ops")))
        run_batch(hub, bot_ids, batch_b, turns, inflight, args.out, inflight_path, lock)

        # Step C: Apply Day t actions and advance all 32 sims to Day t+1!
        for slug, kind, _seats in f2_topos:
            for b in F2_BLOCKS:
                sim = f2_sims[(slug, b)]
                if kind == "solo":
                    p = parse_f2_json(turns[f"f2-{slug}-b{b}-d{day}"]["reply"], "solo")
                    sim.apply_actions([p] if p is not None else [None])
                elif kind == "peers":
                    pa = parse_f2_json(turns[f"f2-{slug}-pa-b{b}-d{day}"]["reply"], "peer")
                    pb = parse_f2_json(turns[f"f2-{slug}-pb-b{b}-d{day}"]["reply"], "peer")
                    sim.apply_actions([pa, pb])
                elif kind == "domains":
                    pf = parse_f2_json(turns[f"f2-{slug}-fin-b{b}-d{day}"]["reply"], "finance")
                    po = parse_f2_json(turns[f"f2-{slug}-ops-b{b}-d{day}"]["reply"], "ops")
                    sim.apply_actions([pf, po])
                sim.end_day()

    if inflight_path.exists() and not inflight:
        inflight_path.unlink()
    print(f"ALL DONE: {len(turns)} verified cross-family subscription turns saved to {args.out}", flush=True)


if __name__ == "__main__":
    main()
