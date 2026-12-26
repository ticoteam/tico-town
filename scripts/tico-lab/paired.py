"""Run matched daily shifts in two private Tico Town instances.

The executable adapters are explicit. The Tico wrapper is pinned to a test team.
The town wrapper invokes review_controller.py over a private channel.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime as dt, timezone
from pathlib import Path
import argparse
import fcntl
import json
import os
import subprocess
import time
import re

from dispatch import check_update_schedule
from invoice import owner_job, validate
from shift import decision, work

VALID_HARNESSES = ("codex", "antigravity", "claude")
DEFAULT_HARNESS = "codex"
DEFAULT_MODEL = "gpt-6.2-sol"
SEAT_CONFIG_KEYS = frozenset(
    {"slug", "profile", "harness", "model", "payer", "plan", "machines"}
)
SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]*")
SEAT_KEY_RE = re.compile(r"[1-9][0-9]*")
UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _validate_seat_fields(entry, label, allow_none_profile=False):
    if type(entry) is not dict:
        raise ValueError(f"{label} must be a JSON object")
    unknown = set(entry) - SEAT_CONFIG_KEYS
    if unknown:
        raise ValueError(f"Unknown keys in {label}: {sorted(unknown)}")
    if "slug" in entry:
        slug = entry["slug"]
        if type(slug) is not str or not SLUG_RE.fullmatch(slug):
            raise ValueError(f"{label}.slug must be a non-empty lowercase slug")
    if "profile" in entry:
        profile = entry["profile"]
        if profile is None:
            if not allow_none_profile:
                raise ValueError(f"{label}.profile must be a non-empty string")
        elif (
            type(profile) is not str
            or not profile
            or profile.startswith("-")
            or any(ch.isspace() for ch in profile)
        ):
            raise ValueError(f"{label}.profile must be a valid CLI profile name")
    if "harness" in entry:
        harness = entry["harness"]
        if type(harness) is not str or harness not in VALID_HARNESSES:
            raise ValueError(
                f"{label}.harness must be one of {', '.join(VALID_HARNESSES)}"
            )
    if "model" in entry:
        model = entry["model"]
        if type(model) is not str or not model or any(ch.isspace() for ch in model):
            raise ValueError(f"{label}.model must be a non-empty model ID")
    if "payer" in entry:
        payer = entry["payer"]
        if type(payer) is not str or not payer.strip():
            raise ValueError(f"{label}.payer must be a non-empty subscription owner")
    if "plan" in entry:
        plan = entry["plan"]
        if plan is not None and (type(plan) is not str or not UUID_RE.fullmatch(plan)):
            raise ValueError(f"{label}.plan must be a subscription UUID or null")
    if "machines" in entry:
        machines = entry["machines"]
        if (
            type(machines) is not list
            or not machines
            or any(type(m) is not str or not m.strip() for m in machines)
        ):
            raise ValueError(f"{label}.machines must be a non-empty list of labels")


def validate_seat_config(settings):
    """Validate top-level model/harness/profile defaults and optional seatConfig."""
    top_defaults = {
        k: settings[k]
        for k in ("profile", "harness", "model", "payer", "plan", "machines")
        if k in settings
    }
    _validate_seat_fields(top_defaults, "settings", allow_none_profile=True)
    if "seatConfig" not in settings:
        return
    seat_cfg = settings["seatConfig"]
    if type(seat_cfg) is not dict:
        raise ValueError("seatConfig must be a JSON object")
    for key, entry in seat_cfg.items():
        if type(key) is not str or (
            key != "default"
            and (not SEAT_KEY_RE.fullmatch(key) or not 1 <= int(key) <= 24)
        ):
            raise ValueError(
                f"seatConfig key {key!r} must be 'default' or a seat number '1'..'24'"
            )
        _validate_seat_fields(
            entry, f"seatConfig[{key!r}]", allow_none_profile=True
        )


def resolve_seat_config(settings, seat):
    """Return effective per-seat config merging top-level, 'default', and seat overrides."""
    resolved = dict(
        slug=f"town-review-{seat:02d}",
        profile=settings.get("profile"),
        harness=settings.get("harness", DEFAULT_HARNESS),
        model=settings.get("model", DEFAULT_MODEL),
        payer=settings.get("payer"),
        plan=settings.get("plan"),
        machines=settings.get("machines"),
    )
    seat_cfg = settings.get("seatConfig") or {}
    if "default" in seat_cfg:
        resolved.update(seat_cfg["default"])
    key = str(seat)
    if key in seat_cfg:
        resolved.update(seat_cfg[key])
    return resolved


def now():
    return dt.now(timezone.utc).isoformat()


def read(path):
    return json.loads(path.read_text())


def save(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value))
    temp.replace(path)


def parallel(fn, items, n=3):
    with ThreadPoolExecutor(max_workers=n) as pool:
        return list(pool.map(fn, items))


def invoke(cmd, body=None, timeout=80):
    out = subprocess.run(
        cmd,
        input=json.dumps(body) if body is not None else None,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if out.returncode:
        if out.returncode == 255:
            raise ConnectionError(f"Lost connection to {Path(cmd[0]).name}")
        if "rate_limited" in (out.stderr + out.stdout):
            raise TimeoutError("Tico rate limited")
        raise RuntimeError(
            f"{Path(cmd[0]).name} failed with code {out.returncode}. Check the private service."
        )
    return json.loads(out.stdout)


class Trial:
    def __init__(self, settings):
        self.c = settings
        if type(settings.get("send", False)) is not bool:
            raise ValueError("send must be a JSON boolean")
        if (any(type(settings.get(k)) is not int for k in ("start", "end"))
                or not 0 <= settings["start"] < settings["end"] <= 1461):
            raise ValueError("Choose a nonempty date range inside the simulator")
        for key in ("cadence", "timeout"):
            if key in settings and (type(settings[key]) is not int or settings[key] <= 0):
                raise ValueError(f"{key} must be positive seconds")
        if not settings.get("payer") or not settings.get("machines") or not settings.get("goal"):
            raise ValueError("Specify a payer, cloud placement and goal")
        validate_seat_config(settings)
        towns = settings["towns"]
        if (set(towns) != {"a", "b"} or towns["a"] == towns["b"]
                or not all(re.fullmatch(r"[a-z0-9-]+", x) for x in towns.values())):
            raise ValueError("Use two distinct private town targets")
        self.root = Path(settings["directory"])
        self.root.mkdir(exist_ok=True, parents=True, mode=0o700)
        if settings["reviewed"] not in ("a", "b", "both", "neither"):
            raise ValueError("Choose review arm")
        self.handoff = settings.get("handoff", "neither")
        if self.handoff not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which teams exchange private shift notes")
        self.restock = settings.get("restock", "neither")
        if self.restock not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which operators receive replenishment suggestions")
        self.records = settings.get("records", "neither")
        if self.records not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which teams see operating records")
        self.due = settings.get("reviewDue", "neither")
        if self.due not in ("a", "b", "both", "neither") or any(
            self.due in (a, "both") and not self.reviewed(a) for a in ("a", "b")
        ):
            raise ValueError("Due-date checks need an owner on that side")
        self.services = settings.get("serviceRecords", "both")
        # Require explicit ownerServiceRecords whenever serviceRecords is configured or
        # owner review is enabled, so worker-only vs owner-only visibility is never silently coupled.
        if (
            "ownerServiceRecords" not in settings
            and ("serviceRecords" in settings or settings["reviewed"] != "neither")
        ):
            raise ValueError(
                "Specify ownerServiceRecords explicitly when setting serviceRecords or enabling owner review"
            )
        self.owner_services = settings.get("ownerServiceRecords", self.services)
        if self.owner_services not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which owners can inspect service records")
        if self.services not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which teams can inspect utilities, licensing and inspection records")
        self.dispute_reminder = settings.get("disputeReminder", "neither")
        if self.dispute_reminder not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which teams receive a dispute reminder")
        self.pricing = settings.get("pricing", "neither")
        if self.pricing not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which teams have pricing authority")
        self.demand = settings.get("demand", "both")
        if self.demand not in ("a", "b", "both", "neither"):
            raise ValueError("Choose which operators see demand data")
        self.trial_name = settings.get("trialName")
        if self.trial_name is not None and not re.fullmatch(r"[A-Za-z0-9 -]{1,48}", self.trial_name):
            raise ValueError("Invalid experiment label")
        self.seats = settings["roster"]
        ids = [i for roster in self.seats.values() for i in roster]
        if len(ids) != len(set(ids)) or any(
            type(i) is not int or not 1 <= i <= 24 for i in ids
        ):
            raise ValueError("Use distinct worker numbers")
        for arm in ("a", "b"):
            if len(self.seats[arm]) not in (2, 6, 12):
                raise ValueError("Unknown team size")
            if self.reviewed(arm) and len(self.seats[arm + "-owners"]) != 2:
                raise ValueError("Assign one owner per business")
        self._seat_configs = {i: resolve_seat_config(settings, i) for i in ids}
        identities = [(cfg["profile"], cfg["slug"]) for cfg in self._seat_configs.values()]
        if len(identities) != len(set(identities)):
            raise ValueError("Use distinct bot slugs per profile across seats")

    def reviewed(self, arm):
        return self.c["reviewed"] in (arm, "both")

    def town(self, arm, op, **fields):
        target = self.c["towns"][arm]
        if op in ("snapshot", "act"):
            fields["handoff"] = self.handoff in (arm, "both") and len(self.seats[arm]) > 2
        if op == "snapshot":
            fields["restock"] = self.restock in (arm, "both")
            fields["fullReceipts"] = True
        if op in ("snapshot", "pending"):
            fields["records"] = self.records in (arm, "both")
            visibility = self.owner_services if op == "pending" else self.services
            fields["serviceRecords"] = visibility in (arm, "both")
        if op == "ask":
            fields["reviewDue"] = self.due in (arm, "both")
        if not re.fullmatch(r"[a-z0-9-]+", target):
            raise ValueError("Unexpected town")
        # A lost mutating reply may hide a committed change. Retry reads only.
        command = [self.c["controller"], target]
        body = dict(op=op, **fields)
        try:
            return invoke(command, body, 120)
        except ConnectionError:
            if op not in ("health", "snapshot", "pending"):
                raise
            time.sleep(2)
            return invoke(command, body, 120)

    def hub(self, *args, body=None, profile=None):
        cmd = [self.c["hub"]]
        if profile is not None:
            cmd.extend(["--profile", profile])
        cmd.extend(args)
        if body is not None:
            cmd.append("-")
        for delay in [0, 30, 60, 90]:
            time.sleep(delay)
            try:
                return invoke(cmd, body)
            except TimeoutError:
                if body is not None or delay == 90:
                    raise
        raise RuntimeError("Tico unavailable")

    def seat_config(self, i):
        return self._seat_configs[i] if i in self._seat_configs else resolve_seat_config(self.c, i)

    def seat_hub(self, i):
        profile = self.seat_config(i)["profile"]
        if profile is None:
            return self.hub
        return lambda *args, body=None: self.hub(*args, body=body, profile=profile)

    def slug(self, i):
        return self.seat_config(i)["slug"]

    def check(self, i):
        cfg = self.seat_config(i)
        slug = cfg["slug"]
        harness = cfg["harness"]
        hub = self.seat_hub(i)
        bot = hub("api", "GET", "bots/" + slug)
        subscriptions = hub("subscription", "show", slug).get("subscriptions") or {}
        plan = subscriptions.get(harness)
        if (
            type(plan) is not dict
            or bot.get("slug") != slug
            or bot.get("state") != "active"
            or not bot.get("online")
            or bot.get("harness") != harness
            or bot.get("model") != cfg["model"]
            or bot.get("fallback") is not None
            or (bot.get("assignment") or {}).get("label") not in cfg["machines"]
            or plan.get("person") != cfg["payer"]
            or plan.get("kind") != "plan"
            or (cfg["plan"] is not None and plan.get("subscription_id") != cfg["plan"])
        ):
            raise RuntimeError(
                f"Check placement, {harness}/{cfg['model']} model and subscription on seat {i}"
            )
        if (
            bot["queued"]
            or bot.get("wait")
            or bot.get("cant_run")
            or (bot.get("status") or {}).get("state", "idle") != "idle"
        ):
            raise RuntimeError(f"Seat {i} busy before dispatch")
        check_update_schedule(hub, slug)
        return "bot:" + bot["id"]

    def setup(self):
        ids = [x for roster in self.seats.values() for x in roster]
        bots = parallel(self.check, ids)
        if len(set(bots)) != len(bots):
            raise RuntimeError("Seat identity mismatch")
        for arm in ("a", "b"):
            h = self.town(arm, "health")
            if not (self.root / str(self.c["start"])).exists() and (
                h["day"] != self.c["start"] or h["minute"] != 0
            ):
                raise ValueError("Expected both fresh towns at the configured midnight")
            print(arm, h["day"], h["minute"], flush=True)
        print("Verified seats", len(ids), flush=True)

    def room(self, i):
        """Keep a role's context across days, never across named trials."""
        hub = self.seat_hub(i)
        member = "bot:" + self.slug(i)
        if self.trial_name is None:
            return hub("api", "POST", "threads/dm", body={"members": [member]})["id"]
        file = self.root / f"room-{i}.json"
        if not file.exists():
            room = hub(
                "api", "POST", "threads",
                body=dict(title=f"Town Lab · {self.trial_name} · {i:02d}",
                          audience="personal", members=[member]),
            )
            save(file, dict(id=room["id"], audience=room.get("audience"), member=member))
        result = read(file)
        if result["audience"] != "personal" or result.get("member") != member:
            raise RuntimeError("Wrong room for this role")
        return result["id"]

    def messages(self, path, jobs):
        if not jobs:
            return {}
        path.mkdir(exist_ok=True)
        if not self.c.get("send"):
            raise RuntimeError("Dry run configuration")
        new = [i for i in jobs if not (path / f"sent-{i}.json").exists()]
        checked = dict(zip(new, parallel(self.check, new), strict=True))

        def post(i):
            endpoint = "conversations/" + self.room(i) + "/messages"
            message = self.seat_hub(i)(
                "api", "POST", endpoint, body={"text": jobs[i]["text"]}
            )["message"]
            save(
                path / f"sent-{i}.json",
                dict(
                    path=endpoint,
                    bot=checked[i],
                    seq=message["seq"],
                    sent=message["created_at"],
                ),
            )

        print(
            now(),
            path.name,
            "send",
            len(new),
            "resume",
            len(jobs) - len(new),
            flush=True,
        )
        parallel(post, new)

        def collect(i):
            cfg = self.seat_config(i)
            hub = self.seat_hub(i)
            sent = read(path / f"sent-{i}.json")
            rows = hub("api", "GET", sent["path"])["messages"]
            msg = next(
                (
                    r
                    for r in rows
                    if r["seq"] > sent["seq"]
                    and r["sender_id"] == sent["bot"]
                    and r.get("body")
                    and r.get("run")
                ),
                None,
            )
            if not msg:
                return None
            run = next(
                (
                    r
                    for r in hub("run", "list", cfg["slug"])
                    if r["id"] == msg["run"]["run_id"]
                ),
                None,
            )
            if not run or not run.get("finished_at"):
                return None
            ran_on = run.get("ran_on") or {}
            run_harness = (
                ran_on.get("harness")
                if ran_on.get("harness") is not None
                else run.get("harness")
            )
            run_plan = (
                ran_on.get("subscription_id")
                if ran_on.get("subscription_id") is not None
                else run.get("subscription_id")
            )
            if (
                run["state"] != "completed"
                or run.get("model") != cfg["model"]
                or run.get("billing") != "subscription"
                or ran_on.get("fallback") is not None
                or (run_harness is not None and run_harness != cfg["harness"])
                or (
                    cfg["plan"] is not None
                    and run_plan is not None
                    and run_plan != cfg["plan"]
                )
            ):
                raise ValueError("Unverified turn")
            duration = (
                dt.fromisoformat(msg["created_at"]) - dt.fromisoformat(sent["sent"])
            ).total_seconds()
            record = dict(
                body=msg["body"],
                sent=sent["sent"],
                at=msg["created_at"],
                ms=round(duration * 1000),
                harness=run_harness or cfg["harness"],
                fallback=ran_on.get("fallback"),
                **{
                    k: run.get(k)
                    for k in (
                        "model",
                        "billing",
                        "started_at",
                        "finished_at",
                        "timings",
                        "session_kind",
                        "input_tokens",
                        "cached_tokens",
                        "output_tokens",
                    )
                },
            )
            save(path / f"reply-{i}.json", record)
            return record

        waiting = {i for i in jobs if not (path / f"reply-{i}.json").exists()}
        deadline = time.monotonic() + self.c.get("timeout", 600)
        delay = 12
        while waiting and time.monotonic() < deadline:
            time.sleep(delay)
            profiles = {self.seat_config(i)["profile"] for i in waiting}
            busy = set()
            for profile in profiles:
                roster = (
                    self.hub("bot", "status", "list")
                    if profile is None
                    else self.hub("bot", "status", "list", profile=profile)
                )
                for b in roster:
                    if b.get("queued") or (b.get("status") or {}).get("state") == "running":
                        busy.add((profile, b["slug"]))
            ready = [
                i for i in waiting
                if (self.seat_config(i)["profile"], self.slug(i)) not in busy
            ]
            for i, res in zip(ready, parallel(collect, ready), strict=True):
                if res:
                    waiting.remove(i)
            if waiting:
                print(now(), "waiting", sorted(waiting), flush=True)
            delay = min(40, delay + 8)
        if waiting:
            raise TimeoutError(
                f"Outstanding turns {sorted(waiting)}. Resume from the same receipts."
            )
        return {i: read(path / f"reply-{i}.json") for i in jobs}

    def clock(self, arm, day, minute, to):
        h = self.town(arm, "health")
        if h["absoluteMinute"] in (day * 1440 + to, (day + 1) * 1440):
            return
        result = self.town(arm, "advance", day=day, minute=minute, to=to)
        if result["absoluteMinute"] != day * 1440 + to:
            raise ValueError("Clock drift")

    @staticmethod
    def cached(file, fn):
        if not file.exists():
            save(file, fn())
        return read(file)

    def shift(self, day):
        d = self.root / str(day)
        d.mkdir(exist_ok=True)
        if (d / "complete.json").exists():
            return
        print(now(), "shift", day, flush=True)
        states = {}
        jobs = {}
        for a in ("a", "b"):
            states[a] = self.cached(
                d / f"state-{a}.json", lambda: self.town(a, "snapshot", day=day, triage=True)
            )
            seats = self.seats[a]
            for index, i in enumerate(seats, 1):
                jobs[i] = work(
                    index, len(seats), states[a], self.c["goal"], 1,
                    demand=self.demand in (a, "both"),
                    pricing=self.pricing in (a, "both"),
                    dispute_reminder=self.dispute_reminder in (a, "both"),
                )
        operators = self.messages(d / "operators", jobs)
        stats = {}
        for a in ("a", "b"):
            invalid = []
            turns = []
            for i in self.seats[a]:
                receipt = operators[i]
                try:
                    turn = decision(jobs[i], receipt["body"], receipt["ms"])
                except ValueError:
                    # Keep the original response. Execute no part of an invalid turn.
                    invalid.append(i)
                    turn = decision(
                        jobs[i], '{"summary":"Invalid operator response. No action taken.","actions":[]}',
                        receipt["ms"],
                    )
                turns.append(turn)
            results = self.cached(
                d / f"batch-{a}.json", lambda: self.town(a, "act", day=day, turns=turns)
            )
            requests = self.cached(
                d / f"asked-{a}.json", lambda: self.town(a, "ask", day=day, horizon=1)
            )
            stats[a] = dict(
                roles=len(turns),
                peerNotes=sum(jobs[i]["peerNotes"] for i in self.seats[a]),
                invalid=invalid,
                actions=len(results),
                applied=sum(r["ok"] for r in results),
                requests=sum(r["ok"] for r in requests),
            )
        parallel(lambda a: self.clock(a, day, 0, 60), ["a", "b"], 2)
        queries = {}
        for a in ("a", "b"):
            if not self.reviewed(a):
                continue
            pending = self.cached(
                d / f"pending-{a}.json", lambda: self.town(a, "pending", day=day)
            )
            for business, i in zip(
                states[a]["businesses"], self.seats[a + "-owners"], strict=True
            ):
                if business in pending:
                    queries[i] = owner_job(business, pending[business])
        owners = self.messages(d / "owners", queries)
        for a in ("a", "b"):
            if not self.reviewed(a):
                continue
            answers = {}
            for i in self.seats[a + "-owners"]:
                if i not in queries:
                    continue
                try:
                    answers[queries[i]["businessId"]] = validate(queries[i], owners[i]["body"])
                except ValueError:
                    # Leave the request unanswered and let the simulator apply the timeout.
                    stats[a]["invalid"].append(i)
            if answers:
                replies = self.cached(
                    d / f"reviews-{a}.json",
                    lambda: self.town(a, "answer", day=day, answers=answers),
                )
                stats[a].update(
                    answers=len(replies), paid=sum(r["paid"] for r in replies)
                )
        parallel(lambda a: self.clock(a, day, 60, 1440), ["a", "b"], 2)
        save(d / "complete.json", stats)
        print(now(), "complete", day, stats, flush=True)

    def run(self):
        if self.c.get("send") is not True:
            raise RuntimeError("Dry run configuration")
        with (self.root / ".controller.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            recipe = {k: v for k, v in self.c.items() if k not in ("timeout", "cadence", "send")}
            if self.cached(self.root / "recipe.json", lambda: recipe) != recipe:
                raise ValueError("The receipt directory belongs to a different trial")
            self.schedule()

    def schedule(self):
        start = time.monotonic()
        pending = [
            i
            for i in range(self.c["start"], self.c["end"])
            if not (self.root / str(i) / "complete.json").exists()
        ]
        for k, day in enumerate(pending):
            time.sleep(
                max(0, start + k * self.c.get("cadence", 120) - time.monotonic())
            )
            if (self.root / "pause").exists():
                return
            self.shift(day)
        for a in ("a", "b"):
            save(
                self.root / f"final-{a}.json",
                self.town(a, "snapshot", day=self.c["end"], label="final"),
            )
        print(now(), "finished", self.c["end"], flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("settings", type=Path)
    parser.add_argument("--inspect", action="store_true")
    args = parser.parse_args()
    trial = Trial(read(args.settings))
    if args.inspect or not trial.c.get("send"):
        trial.setup()
    else:
        trial.run()
