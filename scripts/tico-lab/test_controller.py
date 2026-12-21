import importlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from shift import work, decision


class BatchTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name)
        (path / "tokens").write_text('{"a":"first","b":"second"}')
        (path / "tokens.admin").write_text("unused")
        with patch.dict(os.environ, {"TOWN_DATA": directory.name}):
            self.c = importlib.import_module("controller")
        self.addCleanup(sys.modules.pop, "controller")
        self.state = dict(day=10, date="2023-01-11", absoluteMinute=14400)
        s = dict(**self.state, businesses={x: dict(name=x) for x in ("a", "b")})
        self.turns = [
            decision(
                work(i, 2, s, "Task", 1),
                json.dumps(
                    dict(
                        summary="pay",
                        actions=[dict(name="pay_bill", arguments=dict(billId="b1"))],
                    )
                ),
                125,
            )
            for i in (1, 2)
        ]
        self.batch = dict(op="act", day=10, turns=self.turns)

    def test_dedup(self):
        with (
            patch.object(self.c, "save_state"),
            patch.object(self.c, "http", return_value=self.state) as http,
            patch.object(
                self.c,
                "call",
                side_effect=[dict(ok=True), dict(ok=False, error="late")],
            ) as call,
        ):
            results = self.c.run(self.batch)
            self.assertEqual([x["ok"] for x in results], [True, False])
            self.assertEqual([a.args[0] for a in call.call_args_list], ["a", "b"])
            self.assertIn("1 rejected", http.call_args.args[1]["summary"])
            self.assertEqual(
                http.call_args.args[1]["telemetry"]["rejectedToolCalls"], 1
            )
            with self.assertRaises(ValueError):
                self.c.run(self.batch)
            self.assertEqual(call.call_count, 2)

    def test_refuse_whole_batch_before_first_action(self):
        with (
            patch.object(self.c, "http", return_value=self.state),
            patch.object(self.c, "call") as call,
        ):
            with self.assertRaises(ValueError):
                self.c.run(dict(self.batch, day=9))
            self.turns[1]["businessId"] = "a"
            with self.assertRaises(ValueError):
                self.c.run(self.batch)
            self.assertFalse((self.c.D / "10-batch.json").exists())
            call.assert_not_called()

    def test_explicit_absences_preserve_seat_and_close_shift(self):
        with (
            patch.object(self.c, "save_state"),
            patch.object(self.c, "http", return_value=self.state),
            patch.object(self.c, "call", return_value=dict(ok=True)) as call,
        ):
            batch = dict(
                self.batch, op="partial", seats=2, missing=[1], turns=self.turns[1:]
            )
            for bad in [[1, 1], [], [0], [2]]:
                with self.assertRaises(ValueError):
                    self.c.run(dict(batch, missing=bad))
            self.assertFalse(call.called)
            self.assertEqual([r["agent"] for r in self.c.run(batch)], [2])
            self.assertEqual(call.call_args.args[0], "b")
            self.assertEqual(
                json.loads((self.c.D / "10-missing.json").read_text()), [1]
            )
            with self.assertRaises(ValueError):
                self.c.run(self.batch)

    def test_team_handoffs_distinguish_plans_from_execution(self):
        s = dict(**self.state, businesses={x: dict(name=x) for x in ("a", "b")})
        turns = [
            decision(
                work(i, 6, s, "Trial", 1), json.dumps(dict(
                    summary="Order 80 today" if i == 5 else "Hold",
                    actions=[dict(name="order_wholesale", arguments=dict(units=80))] if i == 5 else [],
                )), 50,
            )
            for i in range(1, 7)
        ]
        with (
            patch.object(self.c, "save_state"),
            patch.object(self.c, "http", return_value=self.state) as http,
            patch.object(self.c, "call", return_value=dict(ok=False, error="rejected")),
        ):
            self.c.run(dict(self.batch, turns=turns, handoff=True))
        rows = [c.args[1] for c in http.call_args_list if c.args[0] == "/api/org-activity"]
        self.assertEqual(len(rows), 6)
        self.assertTrue(all(r["telemetry"]["handoffsShared"] == 1 for r in rows))
        self.assertIn("0 applied · 1 rejected", rows[4]["handoff"])
        self.assertIn("Order 80 today", rows[4]["handoff"])
        self.assertNotIn("Order 80 today", rows[5]["handoff"])
        self.assertEqual(rows[4]["toolsCalled"], [])
