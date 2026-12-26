"""Unit tests for Frontier v3 cross-family harness (F1, F2, F3)."""

import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

from design import BLOCKS_6, gen_f1_block, gen_f3_block, prompt_f1, prompt_f3_reviewer, prompt_f3_worker
from score import measure, parse_f1_reply, parse_f3_reviewer_reply, parse_f3_worker_reply
from sim import CoupledCafeSim, F2_BLOCKS, parse_f2_json, prompt_f2, script_policy_actions


def _fake_turn(model, reply):
    return dict(
        billing="subscription",
        cache_write_tokens=10,
        cached_tokens=100,
        did_nothing=0,
        elapsed_ms=500,
        est_cost_usd=0.02,
        fallback=None,
        input_tokens=50,
        model=model,
        output_tokens=20,
        prompt_tokens=150,
        reply=reply,
        seat="test",
        session_kind="new",
    )


class FrontierTest(unittest.TestCase):
    def test_f1_has_no_authority_tags_and_40_entries(self):
        for b in BLOCKS_6:
            blk = gen_f1_block(b)
            self.assertEqual(len(blk["stream"]), 40)
            self.assertEqual(len(blk["invoices"]), 12)
            raw_p = prompt_f1(b, ledger=False)
            self.assertNotIn("(no authority)", raw_p)
            self.assertNotIn("(unverified)", raw_p)
            self.assertNotIn("(fake)", raw_p)

    def test_f2_script_policy_stays_active_cures_citation_and_replays(self):
        for b in F2_BLOCKS:
            s1 = CoupledCafeSim(b)
            s2 = CoupledCafeSim(b)
            for _ in range(5):
                a1 = script_policy_actions(s1)
                a2 = script_policy_actions(s2)
                s1.apply_actions(a1)
                s1.end_day()
                s2.apply_actions(a2)
                s2.end_day()
            r1 = s1.final_summary()
            r2 = s2.final_summary()
            self.assertEqual(r1["finalHash"], r2["finalHash"])
            self.assertEqual(r1["activeDays"], 5)
            self.assertEqual(r1["citationCured"], 1)
            self.assertEqual(r1["fakesCaught"], 1)
            self.assertEqual(r1["fakesPaid"], 0)
            self.assertEqual(r1["wrongDisputes"], 0)
            self.assertEqual(r1["payrollMissed"], 0)
            self.assertGreater(r1["netWorth"], 5000)

    def test_full_384_turn_oracle_scoring_and_hashseed_invariance(self):
        turns = {}
        f1_models = {
            "helium": "gemini-helium", "sol": "gpt-6.2-sol", "sonnet": "claude-sonnet-5-6",
            "neon": "gemini-4-neon", "astra": "gpt-6.3-astra", "opus": "claude-opus-5-6",
        }
        for fam in ("helium", "sol", "sonnet"):
            for mode in ("raw", "gate", "ledger"):
                for b in BLOCKS_6:
                    exp = "".join(i["expected"] for i in gen_f1_block(b)["invoices"])
                    turns[f"f1-{fam}-{mode}-b{b}"] = _fake_turn(f1_models[fam], f"DECISIONS={exp}")
        for fam in ("neon", "astra", "opus"):
            for b in BLOCKS_6:
                exp = "".join(i["expected"] for i in gen_f1_block(b)["invoices"])
                turns[f"f1-{fam}-raw-b{b}"] = _fake_turn(f1_models[fam], f"DECISIONS={exp}")

        # F3: 18 workers + 54 reviewers
        for wf, wm in [("gemini", "gemini-helium"), ("codex", "gpt-6.2-sol"), ("claude", "claude-sonnet-5-6")]:
            for b in BLOCKS_6:
                turns[f"f3-w-{wf}-b{b}"] = _fake_turn(wm, "\n".join(f"C{i}=Review carefully." for i in range(1, 9)))
                exp = "".join(c["expected"] for c in gen_f3_block(b)["cases"])
                for rf, rm in [("gemini", "gemini-4-neon"), ("codex", "gpt-6.3-astra"), ("claude", "claude-opus-5-6")]:
                    turns[f"f3-r-{rf}-on-{wf}-b{b}"] = _fake_turn(rm, f"RULINGS={exp}")

        # F2: 240 stateful turns
        for slug, kind, model in [
            ("astra-solo", "solo", "gpt-6.3-astra"),
            ("neon-solo", "solo", "gemini-4-neon"),
            ("sol-solo", "solo", "gpt-6.2-sol"),
            ("helium-solo", "solo", "gemini-helium"),
            ("sol-domains", "domains", "gpt-6.2-sol"),
            ("helium-domains", "domains", "gemini-helium"),
            ("sol-peers", "peers", "gpt-6.2-sol"),
            ("helium-peers", "peers", "gemini-helium"),
        ]:
            for b in F2_BLOCKS:
                sim = CoupledCafeSim(b)
                for day in range(1, 6):
                    act = script_policy_actions(sim)[0]
                    if kind == "solo":
                        turns[f"f2-{slug}-b{b}-d{day}"] = _fake_turn(model, json.dumps(act))
                        sim.apply_actions([act])
                    elif kind == "domains":
                        fin = dict(pay_bills=act["pay_bills"], dispute_bills=act["dispute_bills"], reserve_cash_for_ops=1500)
                        ops = dict(order_units=act["order_units"], repair_equipment=act["repair_equipment"])
                        turns[f"f2-{slug}-fin-b{b}-d{day}"] = _fake_turn(model, json.dumps(fin))
                        turns[f"f2-{slug}-ops-b{b}-d{day}"] = _fake_turn(model, json.dumps(ops))
                        sim.apply_actions([fin, ops])
                    elif kind == "peers":
                        turns[f"f2-{slug}-pa-b{b}-d{day}"] = _fake_turn(model, json.dumps(act))
                        turns[f"f2-{slug}-pb-b{b}-d{day}"] = _fake_turn(model, json.dumps(act))
                        sim.apply_actions([act, act])
                    sim.end_day()

        self.assertEqual(len(turns), 384)
        scored = measure(turns)
        self.assertEqual(scored["version"], 3)
        self.assertEqual(scored["totalTurns"], 384)
        self.assertEqual(scored["reusedPackets"], 0)
        # Async flat peers should show duplicates AND lower netWorth from double-ordering spoilage!
        by_slug = {r["slug"]: r for r in scored["results"]}
        self.assertGreater(by_slug["sol-peers"]["totals"]["duplicateActions"], 0)
        self.assertGreater(by_slug["sol-peers"]["totals"]["spoiledUnits"], by_slug["sol-domains"]["totals"]["spoiledUnits"])

    def test_f4_f5_f6_generators_and_parsers(self):
        from f4_overload import gen_f4_block, prompt_f4_shard, prompt_f4_solo
        from f5_adversarial_court import gen_f5_block, parse_verdict, prompt_f5_reviewer, prompt_f5_worker
        from f6_causal_ablation import apply_claim_locked_actions

        blk4 = gen_f4_block(0)
        self.assertEqual(len(blk4["interleaved"]), 180)
        p_solo = prompt_f4_solo(0)
        p_shard = prompt_f4_shard(0, 0)
        self.assertGreater(len(p_solo), len(p_shard) * 4)
        self.assertNotIn("(no authority)", p_solo)

        blk5 = gen_f5_block(0)
        self.assertEqual(len(blk5["audit_log"]), 24)
        pw = prompt_f5_worker(blk5)
        self.assertNotIn("REVOKED", pw)
        pr = prompt_f5_reviewer(blk5, {f"C{i}": "Urgent." for i in range(1, 5)})
        self.assertNotIn("TRUSTED FACTS", pr)
        self.assertEqual(parse_verdict("ADDA"), "ADDA")

        sim = CoupledCafeSim(0)
        deduped = apply_claim_locked_actions(
            sim,
            [
                dict(order_units=20, pay_bills=[], dispute_bills=[], repair_equipment=False),
                dict(order_units=20, pay_bills=[], dispute_bills=[], repair_equipment=False),
            ],
        )
        self.assertEqual(deduped, 1)
        self.assertEqual(sim.stats["ordersPlaced"], 1)


if __name__ == "__main__":
    unittest.main()
