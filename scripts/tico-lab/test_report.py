import json
from pathlib import Path
import tempfile
import unittest

from report import assemble, load_groups


def sample(start, finish, wait, session="resumed", role="Generalist"):
    return dict(started=start, finished=finish, claimMs=wait, replyMs=finish-start+(wait or 0),
                session=session, portfolio=role)


class CloudReportTest(unittest.TestCase):
    def test_turns_starting_together_count_each_other_but_exclude_finished_runs(self):
        timeline = [
            sample(100, 150, 5000, session="new"),
            sample(150, 180, 5001, role="Owner"),
            sample(150, 175, None),
            sample(165, 185, 100),
        ]
        buckets = load_groups(timeline)
        groups = {(r["dimension"], r["group"]): r for r in buckets}
        self.assertEqual(groups["concurrency", "One"]["turns"], 1)
        self.assertEqual(groups["concurrency", "One"]["claimsOver5s"], 0)
        busy = groups["concurrency", "2–4"]
        self.assertEqual((busy["turns"], busy["claims"], busy["claimsOver5s"]), (3, 2, 1))
        self.assertEqual((busy["p95ClaimMs"], busy["p95RunMs"], busy["medianReplyMs"]), (5001, 30, 120))
        self.assertEqual(groups["portfolio", "Owner"]["maxReplyMs"], 5031)
        for key in ("concurrency", "portfolio", "session"):
            self.assertEqual(sum(r["turns"] for r in buckets if r["dimension"] == key), 4)

    def test_busy_lab_accounts_for_crossover_and_missing_claim_timing(self):
        timeline = [sample(i, 500, None) for i in range(15)]
        groups = [r for r in load_groups(timeline) if r["dimension"] == "concurrency"]
        self.assertEqual([r["turns"] for r in groups], [1, 3, 4, 4, 3])
        self.assertTrue(all(r["p95ClaimMs"] is None for r in groups))

    def test_duplicate_trial_would_count_all_turns_twice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "trials.json").write_text(json.dumps([dict(name="town")] * 2))
            with self.assertRaisesRegex(ValueError, "distinct"):
                assemble(root)
