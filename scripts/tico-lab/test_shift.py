import json
import unittest
from shift import decision, work


class ShiftTest(unittest.TestCase):
    def setUp(self):
        self.state = dict(
            date="2023-12-01",
            day=334,
            businesses={
                "a": dict(
                    name="A",
                    cash=4000,
                    stock=dict(units=10),
                    last7Days=dict(units=70),
                    incomingTrucks=[dict(units=5, arriveDay=335)],
                    bills=[dict(id="a-42", dueDay=334)],
                ),
                "b": dict(name="B", cash=9000, bills=[dict(id="b-42", dueDay=334)]),
            },
        )

    def test_partition(self):
        for n in (2, 6, 12):
            jobs = [work(i, n, self.state, "Audit", 3) for i in range(1, n + 1)]
            self.assertEqual(len(jobs), n)
            for parity in (0, 1):
                tools = [tool for j in jobs[parity::2] for tool in j["allowed"]]
                self.assertEqual(len(tools), len(set(tools)))
                self.assertEqual(
                    set(tools), set(work(1, 2, self.state, "Audit", 3)["allowed"])
                )
            self.assertNotIn("b-42", jobs[0]["text"])
            self.assertIn('"onHandDays":1.0', jobs[0]["text"])
            self.assertIn('"expectedUnits":5', jobs[0]["text"])
            self.assertNotIn("a-42", jobs[1]["text"])

    def test_scope(self):
        job = work(3, 12, self.state, "Audit", 3)
        reply = dict(
            businessId="b",
            summary="pay",
            actions=[dict(name="pay_bill", arguments=dict(billId="a-42"))],
        )
        self.assertEqual(decision(job, json.dumps(reply), 120)["businessId"], "a")
        reply["actions"].append(dict(name="hire_temp_staff", arguments={}))
        with self.assertRaises(ValueError):
            decision(job, json.dumps(reply), 120)
        for bad in ("[]", "null", "{}", '{"summary":"","actions":[null]}'):
            with self.assertRaises(ValueError):
                decision(job, bad, 12)

    def test_bounds(self):
        for i, n in ((0, 2), (3, 2), (2, 5)):
            with self.assertRaises(ValueError):
                work(i, n, self.state, "test", 2)
