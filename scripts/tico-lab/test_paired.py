import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from measure import measure
from paired import Trial


class MatchedTrialTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.settings = dict(
            directory=temp.name, start=195, end=196, towns=dict(a="left", b="right"),
            goal="Audit", trialName="Test", send=False, reviewed="neither",
            roster=dict(a=[1, 2], b=[3, 4]), payer="human:owner", machines=["lab"],
            controller="cloud",
        )

    def test_validate_before_calling_any_service(self):
        for change in [dict(send="false"), dict(towns=dict(a="only", b="only")),
                       dict(start=196), dict(cadence=0), dict(reviewDue="a"),
                       dict(roster=dict(a=[1, 2], b=[4, 1]))]:
            with self.assertRaises(ValueError):
                Trial(dict(self.settings, **change))
        with self.assertRaises(RuntimeError):
            Trial(self.settings).run()

    def test_scheduled_updates_must_be_off_before_dispatch(self):
        trial = Trial(self.settings)
        slug = trial.slug(1)
        bot = dict(id="one", slug=slug, state="active", online=True, harness="codex",
                   model="gpt-6.2-sol", assignment=dict(label="lab"), queued=0)
        subscription = dict(subscriptions=dict(codex=dict(person="human:owner", kind="plan")))
        for cadence in ({}, {"every_hours": 168}, {"every_hours": False}, {"every_hours": 0}):
            with patch.object(trial, "hub", side_effect=[bot, subscription, cadence]) as hub:
                if type(cadence.get("every_hours")) is int and cadence["every_hours"] == 0:
                    self.assertEqual(trial.check(1), "bot:one")
                else:
                    with self.assertRaisesRegex(RuntimeError, "scheduled updates"):
                        trial.check(1)
                hub.assert_called_with("api", "GET", "bots/" + slug + "/updates")

    def test_resume_checks_trial_identity(self):
        active = dict(self.settings, send=True)
        with patch.object(Trial, "schedule") as schedule:
            Trial(active).run()
            Trial(dict(active, cadence=120)).run()
            with self.assertRaises(ValueError):
                Trial(dict(active, trialName="Different")).run()
            self.assertEqual(schedule.call_count, 2)

    def test_retry_lost_read_once_but_never_repeat_mutations(self):
        t = Trial(self.settings)
        with patch("paired.time.sleep"), patch("paired.invoke", side_effect=[
            ConnectionError(), {"day": 195}, ConnectionError(),
        ]) as call:
            self.assertEqual(t.town("b", "health"), {"day": 195})
            with self.assertRaises(ConnectionError):
                t.town("a", "advance", day=195, minute=0, to=60)
            self.assertEqual(call.call_count, 3)

    def test_separate_operator_and_owner_evidence(self):
        owners = {**self.settings["roster"], "a-owners": [5, 6]}
        with self.assertRaises(ValueError):
            Trial(dict(self.settings, reviewed="a", roster=owners, serviceRecords="neither"))
        with self.assertRaises(ValueError):
            Trial(dict(self.settings, serviceRecords="a"))
        with self.assertRaises(ValueError):
            Trial(dict(self.settings, disputeReminder=True))
        t = Trial(dict(self.settings, reviewed="a", records="both", roster=owners,
                       serviceRecords="neither", ownerServiceRecords="both",
                       disputeReminder="a", reviewDue="a"))
        with patch("paired.invoke", side_effect=lambda cmd, data, timeout: data):
            self.assertFalse(t.town("a", "snapshot", day=195)["serviceRecords"])
            self.assertTrue(t.town("a", "pending", day=195)["serviceRecords"])
            self.assertTrue(t.town("a", "ask", day=195)["reviewDue"])
            self.assertFalse(t.town("b", "ask", day=195)["reviewDue"])
        self.assertEqual(t.dispute_reminder, "a")

    def test_seat_config_validation_rejects_invalid_entries(self):
        invalid_configs = [
            "not-a-dict",
            [],
            None,
            {"1": "not-a-dict"},
            {"0": {"harness": "codex"}},
            {"01": {"harness": "codex"}},
            {"25": {"harness": "codex"}},
            {"abc": {"harness": "codex"}},
            {1: {"harness": "codex"}},
            {"1": {"unknown": True}},
            {"1": {"harness": "openai"}},
            {"1": {"harness": ""}},
            {"1": {"slug": ""}},
            {"1": {"slug": "Bad Slug"}},
            {"1": {"slug": "../escape"}},
            {"1": {"model": ""}},
            {"1": {"model": "   "}},
            {"1": {"model": "bad model"}},
            {"1": {"profile": ""}},
            {"1": {"profile": "--bad"}},
            {"1": {"profile": "has space"}},
            {"1": {"payer": ""}},
            {"1": {"plan": "not-a-uuid"}},
            {"1": {"plan": ""}},
            {"1": {"machines": []}},
            {"1": {"machines": "lab"}},
            {"1": {"machines": [""]}},
        ]
        for bad in invalid_configs:
            with self.subTest(seatConfig=bad):
                with self.assertRaises(ValueError):
                    Trial(dict(self.settings, seatConfig=bad))
        # Duplicate bot slug on the same profile across distinct seats is rejected.
        with self.assertRaises(ValueError):
            Trial(dict(self.settings, seatConfig={
                "1": {"slug": "shared-bot"},
                "2": {"slug": "shared-bot"},
            }))

    def test_cross_family_preflight_and_enforcement(self):
        neon_plan = "11111111-2222-3333-4444-555555555555"
        claude_plan = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        roster = dict(a=[1, 2], b=[3, 4], **{"a-owners": [5, 6]})
        settings = dict(
            self.settings,
            reviewed="a",
            ownerServiceRecords="both",
            roster=roster,
            seatConfig={
                "default": {"profile": "lab-default", "machines": ["cloud-a"]},
                "1": {
                    "slug": "neon-worker-01",
                    "profile": "lab-google",
                    "harness": "antigravity",
                    "model": "gemini-4-neon",
                    "payer": "human:google",
                    "plan": neon_plan,
                    "machines": ["cloud-g"],
                },
                "2": {
                    "slug": "astra-worker-02",
                    "harness": "codex",
                    "model": "gpt-6.3-astra",
                    "payer": "human:openai",
                },
                "5": {
                    "slug": "opus-owner-05",
                    "profile": "lab-claude",
                    "harness": "claude",
                    "model": "claude-opus-5-6",
                    "payer": "human:anthropic",
                    "plan": claude_plan,
                    "machines": ["cloud-c"],
                },
            },
        )
        trial = Trial(settings)
        self.assertEqual(trial.slug(1), "neon-worker-01")
        self.assertEqual(trial.slug(2), "astra-worker-02")
        self.assertEqual(trial.slug(3), "town-review-03")
        self.assertEqual(trial.slug(5), "opus-owner-05")

        # Verify each seat passes with its exact profile, harness, model, plan, and every_hours=0.
        cases = [
            (
                1,
                "lab-google",
                dict(
                    id="b1", slug="neon-worker-01", state="active", online=True,
                    harness="antigravity", model="gemini-4-neon", fallback=None,
                    assignment=dict(label="cloud-g"), queued=0,
                ),
                dict(subscriptions=dict(antigravity=dict(
                    person="human:google", kind="plan", subscription_id=neon_plan,
                ))),
            ),
            (
                2,
                "lab-default",
                dict(
                    id="b2", slug="astra-worker-02", state="active", online=True,
                    harness="codex", model="gpt-6.3-astra", fallback=None,
                    assignment=dict(label="cloud-a"), queued=0,
                ),
                dict(subscriptions=dict(codex=dict(
                    person="human:openai", kind="plan",
                ))),
            ),
            (
                5,
                "lab-claude",
                dict(
                    id="b5", slug="opus-owner-05", state="active", online=True,
                    harness="claude", model="claude-opus-5-6", fallback=None,
                    assignment=dict(label="cloud-c"), queued=0,
                ),
                dict(subscriptions=dict(claude=dict(
                    person="human:anthropic", kind="plan", subscription_id=claude_plan,
                ))),
            ),
        ]
        for seat, expected_profile, bot, sub in cases:
            calls = []

            def fake_hub(*args, body=None, profile=None):
                calls.append((args, profile))
                if args[:2] == ("api", "GET") and args[2].endswith("/updates"):
                    return {"every_hours": 0}
                if args[:2] == ("api", "GET"):
                    return bot
                return sub

            with patch.object(trial, "hub", side_effect=fake_hub):
                self.assertEqual(trial.check(seat), "bot:" + bot["id"])
            self.assertEqual([p for _, p in calls], [expected_profile] * 3)

        # Reject mismatched model, wrong plan UUID, non-None fallback, and every_hours != 0.
        base_bot = dict(
            id="b1", slug="neon-worker-01", state="active", online=True,
            harness="antigravity", model="gemini-4-neon", fallback=None,
            assignment=dict(label="cloud-g"), queued=0,
        )
        base_sub = dict(subscriptions=dict(antigravity=dict(
            person="human:google", kind="plan", subscription_id=neon_plan,
        )))
        failures = [
            (dict(base_bot, model="gemini-helium"), base_sub, {"every_hours": 0}),
            (dict(base_bot, harness="codex"), base_sub, {"every_hours": 0}),
            (dict(base_bot, fallback="gpt-6.2-sol"), base_sub, {"every_hours": 0}),
            (
                base_bot,
                dict(subscriptions=dict(antigravity=dict(
                    person="human:google", kind="plan",
                    subscription_id="99999999-2222-3333-4444-555555555555",
                ))),
                {"every_hours": 0},
            ),
            (base_bot, base_sub, {"every_hours": 24}),
        ]
        for bot, sub, cadence in failures:
            with patch.object(trial, "hub", side_effect=[bot, sub, cadence]):
                with self.assertRaises(RuntimeError):
                    trial.check(1)

    def test_collect_rejects_fallback_and_mismatched_model(self):
        neon_plan = "11111111-2222-3333-4444-555555555555"
        settings = dict(
            self.settings,
            send=True,
            seatConfig={
                "1": {
                    "slug": "neon-worker-01",
                    "profile": "lab-google",
                    "harness": "antigravity",
                    "model": "gemini-4-neon",
                    "payer": "human:google",
                    "plan": neon_plan,
                },
            },
        )
        trial = Trial(settings)
        msg_dir = Path(self.settings["directory"]) / "195" / "operators"
        msg_dir.mkdir(parents=True)
        (msg_dir / "sent-1.json").write_text(json.dumps(dict(
            path="conversations/room-1/messages",
            bot="bot:b1",
            seq=1,
            sent="2026-12-26T00:00:00+00:00",
        )))
        reply_msg = {
            "messages": [dict(
                seq=2,
                sender_id="bot:b1",
                body='{"summary":"ok","actions":[]}',
                created_at="2026-12-26T00:00:05+00:00",
                run=dict(run_id="r1"),
            )]
        }
        good_run = dict(
            id="r1",
            state="completed",
            model="gemini-4-neon",
            billing="subscription",
            started_at="2026-12-26T00:00:01+00:00",
            finished_at="2026-12-26T00:00:05+00:00",
            ran_on=dict(harness="antigravity", subscription_id=neon_plan, fallback=None),
        )
        with patch("paired.time.sleep"):
            for bad_run in [
                dict(good_run, model="gpt-6.2-sol"),
                dict(good_run, billing="api"),
                dict(good_run, ran_on=dict(
                    harness="antigravity", subscription_id=neon_plan, fallback="codex",
                )),
                dict(good_run, ran_on=dict(
                    harness="antigravity",
                    subscription_id="99999999-2222-3333-4444-555555555555",
                    fallback=None,
                )),
            ]:
                with patch.object(trial, "hub", side_effect=[[], reply_msg, [bad_run]]):
                    with self.assertRaisesRegex(ValueError, "Unverified turn"):
                        trial.messages(msg_dir, {1: dict(text="go")})
            with patch.object(trial, "hub", side_effect=[[], reply_msg, [good_run]]):
                res = trial.messages(msg_dir, {1: dict(text="go")})
        self.assertEqual(res[1]["model"], "gemini-4-neon")
        self.assertEqual(res[1]["harness"], "antigravity")
        self.assertIsNone(res[1]["fallback"])

    def test_measure_records_per_arm_models_and_defaults_to_sol(self):
        root = Path(self.settings["directory"])
        day_dir = root / "195"
        for sub in ("operators", "owners"):
            (day_dir / sub).mkdir(parents=True)
        for arm in ("a", "b"):
            (day_dir / f"state-{arm}.json").write_text(
                json.dumps(dict(businesses={"b1": {}, "b2": {}}))
            )
            (day_dir / f"batch-{arm}.json").write_text("[]")
            (day_dir / f"asked-{arm}.json").write_text("[]")
        (day_dir / "complete.json").write_text(json.dumps(dict(
            a=dict(actions=0, applied=0, invalid=[]),
            b=dict(actions=0, applied=0, invalid=[]),
        )))
        for seat, model, harness in [
            (1, "gemini-4-neon", "antigravity"),
            (2, "gemini-4-neon", "antigravity"),
            (3, "gpt-6.3-astra", "codex"),
            (4, "gpt-6.3-astra", "codex"),
            (5, "claude-opus-5-6", "claude"),
        ]:
            folder = day_dir / ("owners" if seat == 5 else "operators")
            sent = "2026-12-26T00:00:00+00:00"
            (folder / f"sent-{seat}.json").write_text(json.dumps(dict(sent=sent)))
            (folder / f"reply-{seat}.json").write_text(json.dumps(dict(
                sent=sent,
                ms=5000,
                model=model,
                harness=harness,
                fallback=None,
                billing="subscription",
                session_kind="new",
                started_at="2026-12-26T00:00:01+00:00",
                finished_at="2026-12-26T00:00:05+00:00",
                input_tokens=10,
                cached_tokens=0,
                output_tokens=5,
                timings=dict(model_calls=1, send_to_claim_ms=100, phases=dict(harness_started=200)),
            )))
        settings = dict(
            self.settings,
            cadence=120,
            reviewed="a",
            ownerServiceRecords="both",
            roster=dict(a=[1, 2], b=[3, 4], **{"a-owners": [5, 6]}),
            seatConfig={
                "1": {"harness": "antigravity", "model": "gemini-4-neon"},
                "2": {"harness": "antigravity", "model": "gemini-4-neon"},
                "3": {"harness": "codex", "model": "gpt-6.3-astra"},
                "4": {"harness": "codex", "model": "gpt-6.3-astra"},
                "5": {"harness": "claude", "model": "claude-opus-5-6"},
                "6": {"harness": "claude", "model": "claude-opus-5-6"},
            },
        )
        out = measure(settings)
        self.assertEqual(out["model"], "mixed")
        self.assertEqual(out["arms"]["a"]["models"], ["claude-opus-5-6", "gemini-4-neon"])
        self.assertEqual(out["arms"]["a"]["operatorModels"], ["gemini-4-neon"])
        self.assertEqual(out["arms"]["a"]["ownerModels"], ["claude-opus-5-6"])
        self.assertEqual(out["arms"]["b"]["model"], "gpt-6.3-astra")
        self.assertEqual(out["arms"]["b"]["harness"], "codex")

        # Legacy config without seatConfig falls back to gpt-6.2-sol.
        for seat in (1, 2, 3, 4):
            path = day_dir / "operators" / f"reply-{seat}.json"
            data = json.loads(path.read_text())
            data["model"] = "gpt-6.2-sol"
            data.pop("harness")
            data.pop("fallback")
            path.write_text(json.dumps(data))
        legacy = measure(dict(self.settings, cadence=120))
        self.assertEqual(legacy["model"], "gpt-6.2-sol")
        self.assertEqual(legacy["harness"], "codex")
        self.assertEqual(legacy["arms"]["a"]["model"], "gpt-6.2-sol")
        self.assertEqual(legacy["arms"]["b"]["model"], "gpt-6.2-sol")
