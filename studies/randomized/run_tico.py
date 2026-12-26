"""Resumable Tico cloud runner for studies/randomized.

Executes Wave 0 (independent packets) then Wave 1 (dependent packets) in randomized
order across 4 restricted subscription-billed Tico seats (3 Sonnet + 1 Opus).
Every single packet gets its own fresh personal thread (session_kind='new').
Never uses paid API or Bedrock fallback; aborts immediately if any turn fails preflight
or billing verification.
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

from design import MODELS, execution_order, packets
from score import parse_reply


class HubClient:
    def __init__(self, hub_bin, profile):
        self.hub_bin = str(hub_bin)
        self.profile = profile

    def __call__(self, *args, body=None, timeout=60):
        cmd = [self.hub_bin, "--profile", self.profile, *args]
        if body is not None:
            cmd.append("-")
        proc = subprocess.run(
            cmd,
            input=json.dumps(body) if body is not None else None,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"hub {args} failed ({proc.returncode}): {proc.stderr or proc.stdout}")
        data = json.loads(proc.stdout)
        if isinstance(data, dict) and data.get("error"):
            raise RuntimeError(f"hub {args} error: {data}")
        return data


def preflight(hub, seat_slugs, expected_plan, expected_machine, expected_person):
    bot_ids = {}
    for seat, slug in seat_slugs.items():
        bot = hub("api", "GET", f"bots/{slug}")
        sub = hub("subscription", "show", slug)["subscriptions"]["claude"]
        upd = hub("api", "GET", f"bots/{slug}/updates")
        if bot.get("state") != "active" or not bot.get("online") or bot.get("cant_run"):
            raise RuntimeError(f"{slug}: not active/online ({bot.get('state')}, {bot.get('cant_run')})")
        if bot.get("model") != MODELS[seat] or bot.get("harness") != "claude":
            raise RuntimeError(f"{slug}: model mismatch ({bot.get('model')} vs {MODELS[seat]})")
        if bot.get("fallback") is not None:
            raise RuntimeError(f"{slug}: fallback must be None")
        if (bot.get("assignment") or {}).get("label") != expected_machine:
            raise RuntimeError(f"{slug}: unexpected machine {(bot.get('assignment') or {}).get('label')}")
        if sub.get("kind") != "plan" or sub.get("person") != expected_person or sub.get("subscription_id") != expected_plan:
            raise RuntimeError(f"{slug}: subscription mismatch {sub}")
        if upd.get("every_hours") != 0:
            raise RuntimeError(f"{slug}: scheduled updates must be 0, got {upd}")
        bot_ids[seat] = "bot:" + bot["id"]
    if len(set(bot_ids.values())) != len(seat_slugs):
        raise RuntimeError("Seat bot IDs must be unique")
    return bot_ids


def run_one_packet(
    hub, key, seat, slug, bot_id, spec, prompt_text, inflight, inflight_path, lock, timeout_s=180
):
    with lock:
        saved = inflight.get(key)
    if saved and saved.get("slug") == slug and saved.get("bot_id") == bot_id:
        cid = saved["cid"]
        sent = dict(seq=saved["seq"], created_at=saved["created_at"])
    else:
        room = hub(
            "api",
            "POST",
            "threads",
            body={
                "audience": "personal",
                "title": f"Tico Town Trial v2 · {key}",
                "members": [f"bot:{slug}"],
            },
        )
        cid = room["id"]
        sent = hub("api", "POST", f"conversations/{cid}/messages", body={"text": prompt_text})["message"]
        with lock:
            inflight[key] = dict(
                cid=cid, seq=sent["seq"], created_at=sent["created_at"], slug=slug, bot_id=bot_id
            )
            tmp = inflight_path.with_suffix(".inflight.tmp")
            tmp.write_text(json.dumps(inflight, sort_keys=True, indent=2) + "\n")
            tmp.replace(inflight_path)
    t0 = time.monotonic()
    deadline = t0 + timeout_s
    reply = None
    while time.monotonic() < deadline:
        time.sleep(2.0)
        try:
            conv = hub("api", "GET", f"conversations/{cid}/messages")
        except Exception:
            continue
        msgs = conv.get("messages") or conv.get("items") or conv
        replies = [m for m in msgs if m.get("sender_id") == bot_id and m.get("seq", 0) > sent["seq"]]
        if replies:
            reply = replies[-1]
            break
    if reply is None:
        raise TimeoutError(f"{key} on {slug} timed out after {timeout_s}s")

    run_id = (reply.get("run") or {}).get("run_id")
    run = None
    for _ in range(20):
        try:
            runs = hub("run", "list", slug, "--since", "2h")
        except Exception:
            time.sleep(1.5)
            continue
        run = next((r for r in runs if r.get("id") == run_id), None)
        if run and run.get("state") == "completed":
            break
        time.sleep(1.0)
    if not run or run.get("state") != "completed":
        raise RuntimeError(f"{key} on {slug}: run {run_id} did not complete cleanly ({run})")
    if run.get("billing") != "subscription":
        raise RuntimeError(f"{key}: non-subscription billing {run.get('billing')}")
    if (run.get("ran_on") or {}).get("fallback") is not None:
        raise RuntimeError(f"{key}: fallback used {run.get('ran_on')}")
    if run.get("model") != MODELS[seat]:
        raise RuntimeError(f"{key}: model mismatch {run.get('model')} vs {MODELS[seat]}")

    elapsed_ms = round(
        (datetime.fromisoformat(reply["created_at"]) - datetime.fromisoformat(sent["created_at"])).total_seconds()
        * 1000
    )
    timings = run.get("timings") or {}
    service_ms = timings.get("received_ms") or elapsed_ms
    body = reply["body"]
    answers = parse_reply(body, spec)
    return dict(
        answers=answers,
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
        reply=body,
        seat=seat,
        service_ms=service_ms,
        session_kind=run.get("session_kind") or "new",
    )


def run_wave(hub, seat_slugs, bot_ids, pkt_dict, wave, out_path, turns, inflight, inflight_path, lock):
    order = execution_order(pkt_dict, wave)
    pending = [k for k in order if k not in turns]
    if not pending:
        print(f"Wave {wave}: all {len(order)} packets already recorded.", flush=True)
        return

    # Group pending packets by assigned seat so each seat runs 1 turn at a time,
    # and all 4 seats run in parallel!
    by_seat = {seat: queue.Queue() for seat in seat_slugs}
    for k in pending:
        seat = pkt_dict[k][0]
        by_seat[seat].put(k)

    print(
        f"Wave {wave}: launching {len(pending)} packets across {len(seat_slugs)} seats "
        + str({s: by_seat[s].qsize() for s in sorted(by_seat)}),
        flush=True,
    )
    errors = []

    def worker(seat):
        slug = seat_slugs[seat]
        bid = bot_ids[seat]
        q = by_seat[seat]
        while not q.empty():
            if errors:
                return
            k = q.get()
            _seat, _wave, spec, prompt_text = pkt_dict[k]
            try:
                rec = run_one_packet(
                    hub, k, seat, slug, bid, spec, prompt_text, inflight, inflight_path, lock
                )
                with lock:
                    turns[k] = rec
                    tmp = out_path.with_suffix(".tmp")
                    tmp.write_text(json.dumps(turns, sort_keys=True, indent=2) + "\n")
                    tmp.replace(out_path)
                    if k in inflight:
                        del inflight[k]
                        itmp = inflight_path.with_suffix(".inflight.tmp")
                        itmp.write_text(json.dumps(inflight, sort_keys=True, indent=2) + "\n")
                        itmp.replace(inflight_path)
                    done_n = len(turns)
                    invalid_n = sum(v == "?" for v in rec["answers"].values())
                print(
                    f"  [{done_n:3d}] {k:28s} seat={seat} {rec['elapsed_ms']:5d}ms "
                    f"invalid={invalid_n} billing={rec['billing']}",
                    flush=True,
                )
            except Exception as exc:
                errors.append((k, exc))
                print(f"  ERROR {k} on {slug}: {exc}", file=sys.stderr, flush=True)
                return

    with ThreadPoolExecutor(max_workers=len(seat_slugs)) as pool:
        futs = [pool.submit(worker, seat) for seat in sorted(seat_slugs)]
        for f in futs:
            f.result()
    if errors:
        raise RuntimeError(f"Wave {wave} stopped on error: {errors[0][0]} -> {errors[0][1]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hub", required=True, help="Path to Tico scripts/hub")
    ap.add_argument("--profile", default="tidy")
    ap.add_argument("--plan", required=True, help="Expected Claude subscription plan UUID")
    ap.add_argument("--person", default="human:chris")
    ap.add_argument("--machine", default="Shared cloud machine 4")
    ap.add_argument("--out", type=Path, required=True, help="Path to resumable turns.json")
    ap.add_argument("--prefix", default="town-trial")
    args = ap.parse_args()

    seat_slugs = {i: f"{args.prefix}-{i:02d}" for i in (1, 2, 3, 4)}
    hub = HubClient(args.hub, args.profile)
    bot_ids = preflight(hub, seat_slugs, args.plan, args.machine, args.person)
    print("Preflight passed for all 4 seats:", seat_slugs, flush=True)

    turns = json.loads(args.out.read_text()) if args.out.exists() else {}
    inflight_path = args.out.with_suffix(".inflight.json")
    inflight = json.loads(inflight_path.read_text()) if inflight_path.exists() else {}
    lock = threading.Lock()

    # Wave 0 (independent packets)
    w0 = packets()
    run_wave(hub, seat_slugs, bot_ids, w0, 0, args.out, turns, inflight, inflight_path, lock)

    # Wave 1 (dependent packets built from Wave 0 parsed answers)
    prev = {k: v["answers"] for k, v in turns.items()}
    w1 = packets(prev)
    run_wave(hub, seat_slugs, bot_ids, w1, 1, args.out, turns, inflight, inflight_path, lock)
    if inflight_path.exists() and not inflight:
        inflight_path.unlink()

    print(f"ALL DONE: {len(turns)} verified subscription turns saved to {args.out}", flush=True)


if __name__ == "__main__":
    main()
