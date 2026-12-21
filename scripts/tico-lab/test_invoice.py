import json
import unittest

from invoice import case_evidence, check_limits, evidence, owner_job, review_queue, terms, validate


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


    def test_changed_quote_can_only_be_declined(self):
        self.state["pendingAsks"][0]["amount"] = 250
        denial = dict(self.reply[0], decision="deny", note="Fees changed")
        self.assertEqual(check_limits(self.state, [denial]), [denial])
        with self.assertRaises(ValueError):
            check_limits(self.state, self.reply[:1])


class EvidenceTest(unittest.TestCase):
    def test_controls_hide_service_records_without_changing_the_invoices(self):
        bills = [dict(id=i, issuer="City", record=dict(source=source))
                 for i, source in enumerate(("lease", "permit_register", "utility_account", "inspection_register"))]
        bills.append(dict(id=4, issuer="Unlisted"))
        control = evidence(bills, True, False)
        self.assertEqual([i for i, b in enumerate(control) if "record" in b], [0])
        self.assertEqual(evidence(bills, True, True), bills)
        self.assertEqual(sum("record" in b for b in bills), 4)
        self.assertTrue(all("record" not in b for b in evidence(bills, False, True)))
        self.assertEqual(evidence(bills, False), evidence(control, False))

    def test_only_due_at_next_opening_with_no_prior_review_and_required_first(self):
        state = dict(
            openBills=[dict(id=str(i), dueDay=d, requiresOwnerApproval=i>=7)
                       for i, d in enumerate([5, 7, 6, 6, 6, 6, 6, 6, 7, 5])],
            pendingAsks=[dict(billId="2"), dict(billId="9")],
            invoiceReviews=[dict(billId="3")],
        )
        self.assertEqual([x["id"] for x in review_queue(state, 5, 1)], ["7"])
        self.assertEqual([x["id"] for x in review_queue(state, 5, 1, True)], ["7", "4", "5"])
        self.assertEqual([x["id"] for x in review_queue(state, 6, 1, True)], ["7", "8", "1"])

    def test_wholesale_account_and_fresh_material_for_a_declined_request(self):
        bill = dict(id="x", requiresOwnerApproval=True, totalDue=3000, dueDay=10,
                    refOrderId="o", issuer="Shop")
        state = dict(openBills=[bill], pendingAsks=[], invoiceReviews=[
            dict(billId="x", by="human", decision="deny")
        ], cash=4500, payrollReserveUsd=2000, stock=dict(wholesaler="Shop"))
        previous = {"x": case_evidence(state, bill)}
        self.assertFalse(review_queue(state, 9, 1, previous=previous))
        for added in (dict(cash=6000), dict(receipts=[dict(orderId="o", delivered=10)]),
                      dict(stock=dict(wholesaler="Vendor")),
                      dict(openBills=[dict(bill, totalDue=3001)])):
            self.assertTrue(review_queue(dict(state, **added), 9, 1, previous=previous))
        self.assertTrue(review_queue(state, 9, 1))

    def test_fee_evidence_is_limited_to_overdue_charges(self):
        self.assertEqual(terms({}, dict(lateFees=0)), {})
        late = dict(lateFees=641.75)
        self.assertEqual(terms({}, late)["lateFeeTerms"]["minimumUsd"], 10)
        rule = dict(principalRate=0.0125, minimumUsd=5, repeatDays=14)
        self.assertEqual(terms(dict(lateFeeTerms=rule), late), dict(lateFeeTerms=rule))
