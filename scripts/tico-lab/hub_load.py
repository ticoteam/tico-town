"""Exercise only a disposable, loopback Tico server with no enrolled computers.
Run inside its container. No provider requests. Results are NDJSON on stdout.
"""

import concurrent.futures
import datetime
import json
import os
from pathlib import Path
import threading
import time
import urllib.error
import urllib.request
import uuid

URL = "http://127.0.0.1:8765/api/v2/"
TOKEN = Path("/data/local-owner.token").read_text().strip()


class Refused(RuntimeError):
    def __init__(self, error):
        self.code = error.code
        self.wait = max(1, min(120, int(error.headers.get("Retry-After", "1"))))
        super().__init__(f"HTTP {error.code}")


def api(path, body=None, key=None):
    request = urllib.request.Request(
        URL + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + TOKEN,
            "Idempotency-Key": key or str(uuid.uuid4()),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as err:
        raise Refused(err) from None


def seats():
    roster = {b["slug"] for b in api("bots?fields=slug")}
    if not all(
        s in {"assistant", "agent-ops"} or s.startswith("sim-seat-") for s in roster
    ):
        raise RuntimeError("Unexpected roster")
    for n in range(1, 13):
        slug = f"sim-seat-active-{n:02d}"
        if slug not in roster:
            api(
                "bots",
                dict(
                    slug=slug,
                    display_name=f"Active simulation seat {n}",
                    status="active",
                    owners=["owner"],
                    private_tasks_default=True,
                ),
            )
        yield api("threads/dm", {"members": ["bot:" + slug]})["id"]


def exercise(ids, index, wave, barrier, request=api):
    path = "conversations/" + ids[index] + "/messages"
    tag = f"{index + 1:02d}/{wave}/{uuid.uuid4().hex[:8]}"
    message = {
        "text": "Private simulation shift "
        + tag
        + ". Reconcile deliveries against invoices and report exceptions."
    }
    key = str(uuid.uuid4())
    barrier.wait(timeout=30)
    start = time.monotonic()
    first = request(path, message, key)["message"]
    wrote = time.monotonic()
    again = request(path, message, key)["message"]
    retried = time.monotonic()
    page = request(path)["messages"]
    read = time.monotonic()
    assert first["id"] == again["id"], "Retry created another message"
    assert sum(tag in m["body"] for m in page) == 1, "Write not visible exactly once"
    assert all(m["conversation_id"] == ids[index] for m in page), "Wrong thread"
    return [
        round(1000 * (b - a), 2)
        for a, b in [(start, wrote), (wrote, retried), (retried, read)]
    ]


def run():
    if os.environ.get("TICO_TEAM_NAME", "").split()[:2] != ["Town", "Lab"]:
        raise RuntimeError("Requires an isolated Town Lab")
    ids = list(seats())
    if len(set(ids)) != 12:
        raise RuntimeError("Expected twelve separate threads")
    for wave in range(int(os.environ.get("WAVES", "12"))):
        width = (2, 6, 12)[wave % 3]
        barrier = threading.Barrier(width)
        with concurrent.futures.ThreadPoolExecutor(width) as pool:
            results = [
                pool.submit(exercise, ids, i, wave, barrier) for i in range(width)
            ]
            errors = [str(f.exception())[:180] for f in results if f.exception()]
            timings = [f.result() for f in results if not f.exception()]
        print(
            json.dumps(
                dict(
                    at=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    wave=wave,
                    concurrency=width,
                    timings=timings,
                    errors=errors,
                )
            ),
            flush=True,
        )
        if errors:
            raise RuntimeError("Check failed, stopping before next wave")
        if wave + 1 < int(os.environ.get("WAVES", "12")):
            time.sleep(float(os.environ.get("DELAY", "5")))


if __name__ == "__main__":
    run()
