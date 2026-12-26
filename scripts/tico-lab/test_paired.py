import tempfile
import unittest
from unittest.mock import patch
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
