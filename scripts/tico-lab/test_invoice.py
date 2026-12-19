import json
import unittest

from invoice import check_limits, owner_job, validate


class InvoiceTest(unittest.TestCase):
    def setUp(self):
        bills = [dict(id=b, totalDue=250.05) for b in ["r1", "r2"]]
        self.state = dict(
            cash=1000.09,
            payrollReserveUsd=500,
            day=6,
            name="Shop",
            pendingAsks=[
                dict(id=a, billId=b["id"], amount=b["totalDue"], minutesLeft=60,
                     topic="large_bill")
                for a, b in zip(["a1", "a2"], bills)
            ],
            openBills=bills,
            requests=[dict(askId=a, bill=b) for a, b in zip(["a1", "a2"], bills)],
            private="withhold this",
        )
        self.job = owner_job("shop", self.state)
        self.reply = [
            dict(askId=r["askId"], billId=r["bill"]["id"], decision="approve",
                 note="Lease matches")
            for r in self.state["requests"]
        ]

    def test_evidence(self):
        self.assertNotIn("withhold this", self.job["text"])
        self.assertEqual(validate(self.job, json.dumps(self.reply)), self.reply)
        for bad in [self.reply[::-1], self.reply[:1], [self.reply[0]] * 2,
                    [dict(x, note="") for x in self.reply],
                    [dict(x, decision="release") for x in self.reply]]:
            with self.assertRaises(ValueError):
                validate(self.job, json.dumps(bad))

    def test_cumulative_cents(self):
        checked = check_limits(self.state, self.reply)
        self.assertEqual([x["decision"] for x in checked], ["approve", "deny"])
        self.assertTrue(checked[1]["reserveGuard"])
        self.state["cash"] = 1000.1
        self.assertEqual(check_limits(self.state, self.reply), self.reply)

    def test_quote(self):
        with self.assertRaises(ValueError):
            check_limits(self.state, self.reply + self.reply)
        for change in [dict(minutesLeft=0), dict(amount=250), dict(billId="r2"),
                       dict(topic="repairs")]:
            stale = dict(self.state, pendingAsks=[dict(self.state["pendingAsks"][0], **change)])
            with self.assertRaises(ValueError):
                check_limits(stale, self.reply[:1])
