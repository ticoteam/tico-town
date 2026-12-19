import unittest
from dispatch import MODEL, checked, collect
from shift import work


class DispatchTest(unittest.TestCase):
    def test_plan_and_capacity(self):
        agent = dict(
            harness="codex",
            model=MODEL,
            online=True,
            state="active",
            queued=0,
            assignment=dict(label="lab"),
        )
        plan = dict(kind="plan", person="human:test")
        checked(agent, plan, "human:test", ["lab"])
        for k, v in dict(
            fallback=True, queued=1, assignment=None, model="other", online=False
        ).items():
            with self.assertRaises(RuntimeError):
                checked({**agent, k: v}, plan, "human:test", ["lab"])
        with self.assertRaises(RuntimeError):
            checked(agent, dict(kind="key"), "human:test", ["lab"])

    def test_reject_stale_and_misrouted(self):
        s = dict(
            day=42,
            date="2023-02-12",
            businesses={"a": dict(name="a"), "b": dict(name="b")},
        )
        job = work(1, 2, s, "Check", 1)
        m = dict(bot="bot:123", seq=1, created_at="2026-01-01T00:00:01Z")
        reply = dict(
            sender_id=m["bot"],
            seq=2,
            run=dict(run_id="r"),
            created_at="2026-01-01T00:00:04Z",
            body='{"summary":"Hold","actions":[]}',
        )
        run = dict(
            id="r",
            state="completed",
            finished_at=reply["created_at"],
            model=MODEL,
            billing="subscription",
        )
        self.assertEqual(collect(job, m, reply, run)["ms"], 3000)
        for k, v in dict(seq=0, sender_id="bot:other").items():
            with self.assertRaises(ValueError):
                collect(job, m, {**reply, k: v}, run)
        with self.assertRaises(ValueError):
            collect(job, m, reply, dict(run, billing="other"))

    def test_resume_after_timeout_never_reposts(self):
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import patch
        from tempfile import TemporaryDirectory
        from dispatch import run
        import json

        def fake(cmd, **kwargs):
            path = cmd[-1]
            if "subscription" in cmd:
                v = dict(
                    subscriptions={"codex": dict(kind="plan", person="human:test")}
                )
            elif path.endswith("/updates"):
                v = dict(every_hours=0)
            elif path.startswith("bots/"):
                v = dict(
                    id=path[-2:],
                    harness="codex",
                    model=MODEL,
                    online=True,
                    state="active",
                    queued=0,
                    assignment=dict(label="lab"),
                )
            elif "POST" in cmd:
                v = dict(
                    id="dm", message=dict(seq=1, created_at="2026-12-19T18:30:12Z")
                )
            else:
                raise AssertionError(cmd)
            return SimpleNamespace(returncode=0, stdout=json.dumps(v))

        s = dict(
            day=42,
            date="2023-02-12",
            businesses={"a": dict(name="a"), "b": dict(name="b")},
        )
        with (
            TemporaryDirectory() as d,
            patch("dispatch.subprocess.run", side_effect=fake) as client,
        ):
            a = SimpleNamespace(
                hub="hub",
                profile="p",
                seats=2,
                person="human:test",
                machine=["lab"],
                days=2,
                goal="Test",
                send=True,
                resume=False,
                receipts=Path(d) / "batch",
                wait_seconds=0,
            )
            with self.assertRaises(TimeoutError):
                run(a, s)
            self.assertEqual(sum("POST" in c.args[0] for c in client.call_args_list), 4)
            client.reset_mock()
            a.send, a.resume = False, True
            with self.assertRaises(TimeoutError):
                run(a, s)
            a.goal = "Different instructions"
            with self.assertRaises(ValueError):
                run(a, s)
            self.assertFalse(any("POST" in c.args[0] for c in client.call_args_list))
