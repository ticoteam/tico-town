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

    def test_empty_shelf_outlook_and_control(self):
        v = self.state["businesses"]["a"]
        v["stock"] = dict(units=0, leadDays=1)
        v["last7Days"] = dict(units=0, stockoutUnits=70, spoiledUnits=31)
        v["incomingTrucks"] = [dict(units=30, arriveDay=336)]
        updated = work(1, 2, self.state, "Audit", 3)
        baseline = work(1, 2, self.state, "Audit", 3, demand=False)
        self.assertIn('"onHandDays":0.0', updated["text"])
        self.assertIn('"unitsAtRiskBeforeDelivery":10.0', updated["text"])
        self.assertIn('"unitsAtRiskAfterDelivery":10.0', updated["text"])
        self.assertIn('"onHandDays":null', baseline["text"])
        for key in ("stockoutUnits", "spoiledUnits", "outlook"):
            self.assertNotIn(key, baseline["text"])
        self.assertIn("stockoutUnits", v["last7Days"])

    def test_last_shift_to_reply(self):
        self.state["businesses"]["a"]["customerThreads"] = [
            dict(id="today", expiresDay=335),
            dict(id="later", expiresDay=336),
        ]
        job = work(1, 2, self.state, "Audit", 1)
        self.assertIn('"replyBeforeNextShift":["today"]', job["text"])

    def test_lodging_rates_can_be_held_fixed(self):
        a = self.state["businesses"]["a"]
        a["rooms"] = dict(total=12, bookedTonight=6, recent=dict(fullNights=3))
        a["priceIndex"] = 1.12
        variable = work(1, 2, self.state, "Audit", 1, pricing=True)
        fixed = work(1, 2, self.state, "Audit", 1, pricing=False)
        for job in (variable, fixed):
            self.assertIn('"fullNights":3', job["text"])
        self.assertIn("set_business_pricing", variable["allowed"])
        self.assertNotIn("set_business_pricing", fixed["allowed"])
        result = dict(summary="raise", actions=[
            dict(name="set_business_pricing", arguments=dict(priceIndex=1.15))
        ])
        with self.assertRaises(ValueError):
            decision(fixed, json.dumps(result), 20)

    def test_demand_alone_never_implies_a_suggested_purchase(self):
        v = self.state["businesses"]["a"]
        v.update(receiptsComplete=True, knownIssuers=["Payroll"])
        baseline = work(1, 2, self.state, "Audit", 1)["text"]
        self.assertIn("dockGuide", baseline)
        self.assertIn("registerGuide", baseline)
        self.assertNotIn("suggestedUnits", baseline)
        v["restockPlan"] = dict(suggestedUnits=25)
        self.assertIn('"suggestedUnits":25', work(1, 2, self.state, "Audit", 1)["text"])
        self.assertNotIn("suggestedUnits", work(1, 2, self.state, "Audit", 1, demand=False)["text"])

    def test_handoff_private_recent_and_read_only(self):
        base = dict(businessId="a", day=333, role="ops-lead", orgChart="trio")
        a = self.state["businesses"]["a"]
        plain = work(1, 6, self.state, "Audit", 1)
        self.assertNotIn("previousShift", plain["text"])
        a["teamNotes"] = [
            dict(base, handoff="Check tomorrow's truck"),
            dict(base, handoff="older"),
            dict(base, handoff="new task", role="controller"),
            dict(base, handoff="self", role="general-manager"),
            dict(base, handoff="wrong business", businessId="b"),
            dict(base, handoff="stale", day=332),
            dict(base, handoff="wrong team", orgChart="traditional-hierarchy"),
            dict(base, handoff="wrong role", role="ceo"),
            dict(base, handoff="future", day=334),
        ]
        job = work(1, 6, self.state, "Audit", 1)
        notes = json.loads(job["text"].split("Snapshot: ", 1)[1])["review"]["previousShift"]
        self.assertEqual(notes, {"ops-lead": "Check tomorrow's truck", "controller": "new task"})
        self.assertEqual(job["peerNotes"], 2)
        self.assertEqual(job["allowed"], plain["allowed"])
        self.assertEqual(work(2, 6, self.state, "Audit", 1)["peerNotes"], 0)
        self.assertNotIn("previousShift", work(1, 2, self.state, "Audit", 1)["text"])
        self.assertEqual(work(1, 12, self.state, "Audit", 1)["peerNotes"], 1)

    def test_dispute_reminder_toggle(self):
        plain = work(1, 2, self.state, "Audit", 1)["text"]
        reminded = work(1, 2, self.state, "Audit", 1, dispute_reminder=True)["text"]
        self.assertNotIn("disputeReminder", plain)
        self.assertIn("disputeReminder", reminded)
