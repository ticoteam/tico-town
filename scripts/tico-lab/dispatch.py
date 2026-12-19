"""Dispatch one frozen simulation snapshot to existing private Tico lab bots.

Dry-run by default. No bot provisioning, model changes, token copying or town writes.
The hub command must be a Tico scripts/hub executable or equivalent local wrapper.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from shift import decision, work

MODEL = "gpt-6.2-sol"


def check_update_schedule(hub, slug):
    """Only accept simulation workers with scheduled Tico updates disabled."""
    settings = hub("api", "GET", f"bots/{slug}/updates")
    hours = settings.get("every_hours")
    if type(hours) is not int or hours != 0:
        raise RuntimeError(
            f"Disable scheduled updates for the dedicated lab bot {slug} before dispatch"
        )


def checked(bot, plan, person, machines, resume=False):
    if (
        bot.get("harness") != "codex"
        or bot.get("model") != MODEL
        or bot.get("fallback")
        or plan.get("kind") != "plan"
        or plan.get("person") != person
        or (bot.get("assignment") or {}).get("label") not in machines
    ):
        raise RuntimeError(
            "Check Sol, subscription owner, fallback and cloud assignment"
        )
    if not resume and (
        not bot.get("online")
        or bot.get("state") != "active"
        or bot.get("queued") != 0
        or bot.get("wait")
        or bot.get("cant_run")
        or (bot.get("status") or {}).get("state", "idle") != "idle"
    ):
        raise RuntimeError("Lab agent is unavailable or busy")


def collect(job, message, reply, run):
    if (
        reply.get("sender_id") != message["bot"]
        or reply["seq"] <= message["seq"]
        or run.get("id") != reply["run"]["run_id"]
        or not run.get("finished_at")
        or run.get("model") != MODEL
        or run.get("billing") != "subscription"
        or run.get("state") != "completed"
    ):
        raise ValueError("Could not verify matching completed subscription turn")
    duration = datetime.fromisoformat(reply["created_at"]) - datetime.fromisoformat(
        message["created_at"]
    )
    return decision(job, reply["body"], round(duration.total_seconds() * 1000))


def run(args, snapshot):
    def hub(*params, body=None):
        proc = subprocess.run(
            [args.hub, "--profile", args.profile, *params, *(["-"] if body else [])],
            input=json.dumps(body) if body else None,
            timeout=45,
            capture_output=True,
            text=True,
        )
        if proc.returncode:
            raise RuntimeError(
                f"Check the selected Tico profile and command {params[0]}"
            )
        result = json.loads(proc.stdout)
        if isinstance(result, dict) and result.get("error"):
            raise RuntimeError("Hub command returned an error")
        return result

    jobs = [
        work(i, args.seats, snapshot, args.goal, args.days)
        for i in range(1, args.seats + 1)
    ]
    slugs = [f"town-sol-{j['i']:02d}" for j in jobs]

    def check(slug):
        bot = hub("api", "GET", "bots/" + slug)
        plan = hub("subscription", "show", slug)["subscriptions"]["codex"]
        checked(bot, plan, args.person, args.machine, args.resume)
        if not args.resume:
            check_update_schedule(hub, slug)
        # Use the actual Tico ID to match the reply.
        if not bot.get("id"):
            raise RuntimeError("Missing Tico bot identity")
        return "bot:" + bot["id"]

    with ThreadPoolExecutor(max_workers=3) as pool:
        ids = list(pool.map(check, slugs))
        if len(set(ids)) != args.seats:
            raise RuntimeError("Lab seats must be unique")
        if not args.send and not args.resume:
            return dict(ready=args.seats, day=snapshot["day"], sent=0)
        if not args.receipts:
            raise ValueError("Provide a receipts directory")
        folder = args.receipts
        manifest = folder / "manifest.json"
        identity = dict(profile=args.profile, person=args.person, ids=ids, jobs=jobs)
        if args.resume:
            if json.loads(manifest.read_text()) != identity:
                raise ValueError(
                    "Resume requires matching profile, agents and original jobs"
                )
        else:
            folder.mkdir(mode=0o700, exist_ok=False)
            manifest.write_text(json.dumps(identity))

        def post(i):
            dm = hub(
                "api", "POST", "threads/dm", body=dict(members=["bot:" + slugs[i]])
            )
            path = "conversations/" + dm["id"] + "/messages"
            m = hub("api", "POST", path, body=dict(text=jobs[i]["text"]))["message"]
            record = dict(
                bot=ids[i], path=path, seq=m["seq"], created_at=m["created_at"]
            )
            (folder / f"send-{i + 1}.json").write_text(json.dumps(record))
            return record

        if args.resume:
            sent = [
                json.loads((folder / f"send-{i + 1}.json").read_text())
                for i in range(args.seats)
            ]
            if [r["bot"] for r in sent] != ids:
                raise ValueError("Unexpected seat receipts")
        else:
            sent = list(pool.map(post, range(args.seats)))

        def read(i):
            msg = sent[i]
            data = hub("api", "GET", msg["path"])
            reply = next(
                (
                    m
                    for m in reversed(data["messages"])
                    if m["seq"] > msg["seq"]
                    and m["sender_id"] == msg["bot"]
                    and m.get("body")
                    and m.get("run")
                ),
                None,
            )
            if not reply:
                return None
            history = hub("run", "list", slugs[i])
            record = next(
                (r for r in history if r["id"] == reply["run"]["run_id"]), None
            )
            if not record or not record.get("finished_at"):
                return None
            turn = collect(jobs[i], msg, reply, record)
            receipt = {
                k: record.get(k)
                for k in (
                    "model",
                    "billing",
                    "session_kind",
                    "started_at",
                    "finished_at",
                    "input_tokens",
                    "cached_tokens",
                    "output_tokens",
                )
            }
            (folder / f"result-{i + 1}.json").write_text(
                json.dumps(dict(receipt=receipt, turn=turn))
            )
            return turn

        deadline = time.monotonic() + args.wait_seconds
        turns = {}
        while len(turns) < args.seats and time.monotonic() < deadline:
            # One readiness request per cycle avoids polling every conversation while
            # jobs wait for a plan slot. Only collect replies from idle seats.
            time.sleep(20)
            status = hub("bot", "status", "list")
            busy = {
                r["slug"]
                for r in status
                if r["slug"] in slugs
                and (
                    r.get("queued") or (r.get("status") or {}).get("state") == "running"
                )
            }
            missing = [
                i for i in range(args.seats) if i not in turns and slugs[i] not in busy
            ]
            for i, turn in zip(missing, pool.map(read, missing)):
                if turn:
                    turns[i] = turn
        if len(turns) != args.seats:
            raise TimeoutError("Review private receipts before sending any more turns")
        return dict(
            op="act", day=snapshot["day"], turns=[turns[i] for i in range(args.seats)]
        )


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("hub", "profile", "person", "goal"):
        parser.add_argument("--" + arg, required=True)
    parser.add_argument("--machine", action="append", required=True)
    parser.add_argument("--days", type=int, required=True)
    parser.add_argument("--seats", type=int, choices=(2, 6, 12), default=2)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--send", action="store_true")
    mode.add_argument("--resume", action="store_true")
    parser.add_argument("--wait-seconds", type=int, default=600)
    parser.add_argument("--receipts", type=Path)
    print(json.dumps(run(parser.parse_args(), json.load(sys.stdin))))
