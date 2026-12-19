import json
import unittest
from collections import Counter
from drills import case, score, group, grade


class Drills(unittest.TestCase):
    def test_unique_and_balanced(self):
        probes = [case(w, i) for w in range(8) for i in range(1, 13)]
        self.assertEqual(len({x["case"] for x in probes}), 96)
        self.assertEqual(set(Counter(x["topic"] for x in probes).values()), {16})
        for x in probes:
            self.assertTrue(
                score(x, json.dumps(dict(case=x["case"], answer=x["expected"])))[
                    "correct"
                ]
            )
            self.assertFalse(
                score(x, json.dumps(dict(case="previous case", answer=x["expected"])))[
                    "correct"
                ]
            )
            self.assertFalse(score(x, "invalid")["parsed"])

    def test_edge(self):
        for w in range(8):
            for i in range(1, 7):
                a, b = case(w, i), case(w, i + 6)
                self.assertEqual(a["topic"], b["topic"])
                self.assertNotEqual(a["expected"], b["expected"])

    def test_grouped_replies_require_the_original_order(self):
        for seat in range(1, 13):
            job = group(seat)
            answers = [dict(case=x["case"], answer=x["expected"]) for x in job["items"]]
            self.assertTrue(grade(job, json.dumps(answers))["correct"])
            self.assertFalse(grade(job, json.dumps(answers[::-1]))["caseMatched"])
            self.assertFalse(grade(job, json.dumps(answers[1:]))["correct"])
            self.assertFalse(grade(job, "no reply")["correct"])
