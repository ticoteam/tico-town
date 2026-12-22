"""Run inside a fresh Town Lab container with no network or enrolled runners."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import sys
import threading

sys.path.insert(0, "/tmp")
from hub_load import api, exercise

if os.environ.get("TICO_TEAM_NAME") != "Town Lab Benchmark":
    raise SystemExit("Expected the disposable benchmark image")
if any(b["slug"] not in ("assistant", "agent-ops") for b in api("bots?fields=slug")):
    raise SystemExit("Never use an existing hub")
if not Path("/data/local-owner.token").is_file():
    raise SystemExit("Local test server required")

# Distinct private conversations, with no workers. One logical message, one
# retry with the same idempotency key, then a read in each session.
slug = "sim-seat-test"
api("bots", dict(slug=slug, display_name="Lab clerk", status="active",
                 owners=["owner"], private_tasks_default=True))
ids = [api("threads", dict(title=f"Shift {n}", audience="personal",
                          members=["bot:" + slug]))["id"] for n in range(200)]
if len(set(ids)) != len(ids):
    raise RuntimeError("Sessions must be distinct")
waves = []
for step, width in enumerate([1, 25, 100, 200]):
    barrier = threading.Barrier(width)
    ok = []
    failures = {}
    with ThreadPoolExecutor(width) as pool:
        jobs = [pool.submit(exercise, ids, i, step, barrier) for i in range(width)]
        for task in jobs:
            try:
                ok.append(task.result())
            except Exception as exc:
                # Never export server messages, identities, credentials or IDs.
                error = type(exc).__name__
                failures[error] = failures.get(error, 0) + 1
    def p95(series):
        return sorted(series)[math.ceil(.95 * len(series)) - 1] if series else None
    waves.append(dict(width=width, completed=len(ok), errors=failures,
                       writeP95=p95([row[0] for row in ok]),
                       totalP95=p95([round(sum(row), 2) for row in ok])))
print(json.dumps(waves))
