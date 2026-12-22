"""Run inside a fresh Town Lab container with no network or enrolled runners."""

from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import sys
import threading
import time
from collections import Counter

sys.path.insert(0, "/tmp")
from hub_load import api, exercise, Refused

if os.environ.get("TICO_TEAM_NAME") != "Town Lab Benchmark":
    raise SystemExit("Expected the disposable benchmark image")
if any(b["slug"] not in ("assistant", "agent-ops") for b in api("bots?fields=slug")):
    raise SystemExit("Never use an existing hub")
if not Path("/data/local-owner.token").is_file():
    raise SystemExit("Local test server required")

# Distinct private conversations, with no workers. One logical message, one
# retry with the same idempotency key, then a read in each session.
slug = "sim-seat-test"
api(
    "bots",
    dict(
        slug=slug,
        display_name="Lab clerk",
        status="active",
        owners=["owner"],
        private_tasks_default=True,
    ),
)
ids = [
    api(
        "threads",
        dict(title=f"Shift {n}", audience="personal", members=["bot:" + slug]),
    )["id"]
    for n in range(200)
]
if len(set(ids)) != len(ids):
    raise RuntimeError("Sessions must be distinct")


def turn(i):
    retries = []

    def call(*args):
        while True:
            try:
                return api(*args)
            except Refused as exc:
                if exc.code != 429 or len(retries) >= 16:
                    raise
                retries.append(exc.code)
                # Honor Retry-After, then spread clients to avoid synchronized retries.
                time.sleep(exc.wait + (i % 37) / 40)

    return exercise(ids, i, step, barrier, call), retries


waves = []
for step, width in enumerate([1, 25, 100, 200]):
    barrier = threading.Barrier(width)
    ok = []
    failures = {}
    retry_codes = Counter()
    first_try = 0
    with ThreadPoolExecutor(width) as pool:
        jobs = [pool.submit(turn, i) for i in range(width)]
        for task in jobs:
            try:
                times, retries = task.result()
                ok.append(times)
                first_try += int(not retries)
                retry_codes.update(retries)
            except Exception as exc:
                # Never export server messages, identities, credentials or IDs.
                error = str(exc) if isinstance(exc, Refused) else type(exc).__name__
                failures[error] = failures.get(error, 0) + 1

    def p95(series):
        return sorted(series)[math.ceil(0.95 * len(series)) - 1] if series else None

    waves.append(
        dict(
            width=width,
            firstTry=first_try,
            completed=len(ok),
            retryCodes=retry_codes,
            errors=failures,
            writeP95=p95([row[0] for row in ok]),
            totalP95=p95([round(sum(row), 2) for row in ok]),
        )
    )
print(json.dumps(waves))
