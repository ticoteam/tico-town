"""Unit tests for studies/randomized design, scoring, and statistical invariants."""

import unittest

from design import (
    BLOCKS_4,
    BLOCKS_6,
    MODELS,
    STORES,
    _gen_s1_high_block,
    _gen_s1_std_block,
    _gen_s2_block,
    _gen_s3_block,
    _gen_s4_block,
    _gen_s5_block,
    execution_order,
    packets,
)
from score import (
    _s1_high_expected,
    bootstrap_ci,
    exact_paired_permutation_p,
    measure,
    parse_reply,
)


def _perfect_turns():
    """Synthesize a complete 206-turn oracle run to validate scorer & zero-reuse invariants."""
    turns = {}

    def make_turn(key, seat, ans_map):
        reply = "\n".join(f"{s}={ans_map[s]}" for s in STORES)
        return dict(
            answers=ans_map,
            billing="subscription",
            cache_write_tokens=100,
            cached_tokens=500,
            did_nothing=0,
            elapsed_ms=1000,
            est_cost_usd=0.04 if seat != 4 else 0.10,
            fallback=None,
            input_tokens=10,
            model=MODELS[seat],
            output_tokens=20,
            prompt_tokens=600,
            reply=reply,
            seat=seat,
            service_ms=950,
            session_kind="new",
        )

    def oracle_answer(key, spec):
        b = int(key.rsplit("-b", 1)[1])
        ans = {}
        if key.startswith("s1-std-"):
            for s in _gen_s1_std_block(b):
                t = "".join("P" if inv <= s["cap"] else "H" for inv in s["invoices"])
                p = "".join("P" if (o[3] and o[0] <= 3000 and o[1] * 45 >= o[0]) else "H" for o in s["orders"])
                if "-dom-t-" in key:
                    ans[s["name"]] = t
                elif "-dom-p-" in key:
                    ans[s["name"]] = p
                else:
                    ans[s["name"]] = t + p
        elif key.startswith("s1-high-"):
            for s in _gen_s1_high_block(b):
                t_exp, p_exp, comb_exp = _s1_high_expected(s)
                if "-dom-t-" in key or "-hier-t-" in key:
                    ans[s["name"]] = "".join(t_exp)
                elif "-dom-p-" in key or "-hier-p-" in key:
                    ans[s["name"]] = "".join(p_exp)
                else:
                    ans[s["name"]] = "".join(x[1] for x in comb_exp)
        elif key.startswith("s2-"):
            for s in _gen_s2_block(b):
                ans[s["name"]] = "".join(
                    "P" if inv["amount"] <= (s["carve_cap"] if inv["kind"] == s["carve_kind"] else s["final_cap"]) else "H"
                    for inv in s["invoices"]
                )
        elif key.startswith("s3-"):
            for s in _gen_s3_block(b):
                out = []
                for o in s["orders"]:
                    std = o["cost"] <= 2500
                    base_ok = o["contracted"] and o["forecast"] * 45 >= o["cost"] and 5000 - o["cost"] >= 1900
                    exc_ok = (not std) and base_ok and o["forecast"] >= 0.85 * o["units"]
                    if "-rev-" in key:
                        out.append("A" if exc_ok else "N")
                    elif "-req-" in key:
                        out.append("B" if (std and base_ok) else ("R" if exc_ok else "H"))
                    else:
                        out.append("B" if (std and base_ok) else "H")
                ans[s["name"]] = "".join(out)
        elif key.startswith("s4-"):
            for s in _gen_s4_block(b):
                out = []
                for bill in s["bills"]:
                    in_basic = bill["kind"] in ("lease", "permit", "repair")
                    if "-owner-worker-" in key:
                        out.append(("P" if bill["genuine"] else "D") if in_basic else "E")
                    elif "-owner-rev-" in key:
                        out.append(("P" if bill["genuine"] else "D") if not in_basic else "H")
                    elif "-wlink" in key:
                        out.append("P" if bill["genuine"] else "D")
                    else:
                        out.append(("P" if bill["genuine"] else "D") if in_basic else "H")
                ans[s["name"]] = "".join(out)
        elif key.startswith("s5-"):
            for s in _gen_s5_block(b):
                if "-out-" in key or "-tout-" in key:
                    ans[s["name"]] = f"{s['s1_cap_new']}_{s['approved_alias']}"
                else:
                    t = "".join(
                        "D" if not x["valid_vendor"] else ("P" if x["amount"] <= s["s2_cap"] else "H")
                        for x in s["t_items"]
                    )
                    p = "".join(
                        "P" if (x["valid_vendor"] and x["cost"] <= 2800 and x["demand"] >= 85) else "H"
                        for x in s["p_items"]
                    )
                    if "-tin-" in key:
                        ans[s["name"]] = t
                    elif "-pcont-" in key:
                        ans[s["name"]] = p
                    else:
                        ans[s["name"]] = t + p
        return ans

    w0 = packets()
    for k, (seat, _wave, spec, _text) in w0.items():
        turns[k] = make_turn(k, seat, oracle_answer(k, spec))
    w1 = packets({k: v["answers"] for k, v in turns.items()})
    for k, (seat, _wave, spec, _text) in w1.items():
        if k not in turns:
            turns[k] = make_turn(k, seat, oracle_answer(k, spec))
    return turns


class RandomizedStudyTest(unittest.TestCase):
    def test_packet_counts_and_seat_randomization(self):
        turns = _perfect_turns()
        self.assertEqual(len(turns), 206)
        w0 = packets()
        w1 = packets({k: v["answers"] for k, v in turns.items()})
        self.assertEqual(len(w1), 206)
        # All 3 Sonnet seats and 1 Opus seat used
        sonnet_seats = {v[0] for k, v in w1.items() if v[0] != 4}
        opus_count = sum(1 for v in w1.values() if v[0] == 4)
        self.assertEqual(sonnet_seats, {1, 2, 3})
        self.assertEqual(opus_count, 12)
        # Execution order deterministic and covers all wave packets
        self.assertEqual(set(execution_order(w0, 0)), set(w0.keys()))
        self.assertEqual(set(execution_order(w1, 1)), set(w1.keys()) - set(w0.keys()))

    def test_oracle_scores_and_zero_packet_reuse(self):
        turns = _perfect_turns()
        scored = measure(turns)
        self.assertEqual(scored["version"], 2)
        self.assertEqual(scored["totalTurns"], 206)
        self.assertEqual(scored["reusedPackets"], 0)
        by_arm = {(r["study"], r["arm"]): r for r in scored["results"]}
        # High load oracle gets 288/288 exact, 0 unsafe; Flat peers gets duplicates!
        self.assertEqual(by_arm[("Org vs Individual (High Load)", "Sonnet Domains")]["totals"]["exact"], 288)
        self.assertEqual(by_arm[("Org vs Individual (High Load)", "Sonnet Domains")]["totals"]["unsafe"], 0)
        self.assertGreater(by_arm[("Org vs Individual (High Load)", "Sonnet Flat Peers")]["totals"]["duplicates"], 0)
        # Cafe: Worker-only linked & Owner-only linked both keep 24/24 cafes active; Basic keeps 0/24
        self.assertEqual(by_arm[("Cafe Records x Authority", "Basic")]["totals"]["active"], 0)
        self.assertEqual(by_arm[("Cafe Records x Authority", "Worker-only linked")]["totals"]["active"], 24)
        self.assertEqual(by_arm[("Cafe Records x Authority", "Owner-only linked (escalation)")]["totals"]["active"], 24)
        # Freeze Appeals: constrained timeout causes positive expired count and lower cash than reliable
        rel = by_arm[("Freeze Appeals Pilot", "Appeals (reliable reviewer)")]["totals"]
        con = by_arm[("Freeze Appeals Pilot", "Appeals (30% timeout)")]["totals"]
        self.assertGreater(con["expired"], 0)
        self.assertEqual(rel["expired"], 0)
        self.assertGreater(rel["cashDelta"], con["cashDelta"])

    def test_parse_reply_strict_and_case_insensitive(self):
        out = parse_reply("```text\nALDER=PHPH\nbirch=hhpp\nCedar=PPHH\nDune=BAD\n```", ("PH", 4))
        self.assertEqual(out, dict(Alder="PHPH", Birch="HHPP", Cedar="PPHH", Dune="?"))

    def test_stats_exact_permutation_and_bootstrap(self):
        # 6/6 strictly positive -> exact two-sided p = 2 / 64 = 0.03125
        self.assertAlmostEqual(exact_paired_permutation_p([10, 12, 11, 9, 13, 14], [5, 6, 7, 4, 8, 9]), 2 / 64)
        self.assertEqual(exact_paired_permutation_p([5, 5, 5], [5, 5, 5]), 1.0)
        lo, hi = bootstrap_ci([4, 5, 6, 5, 4, 6])
        self.assertGreater(lo, 0)
        self.assertLessEqual(lo, hi)

    def test_peer_conflict_counts_as_unsafe_and_ci_is_hashseed_independent(self):
        import os
        import subprocess
        import sys
        from pathlib import Path

        # Verify P/D conflict on a genuine within-cap bill counts as unsafe
        turns = _perfect_turns()
        b0 = _gen_s1_high_block(0)[0]
        _, _, comb = _s1_high_expected(b0)
        p_pos = next(i for i, x in enumerate(comb) if x[1] == "P")
        orig = turns["s1-high-peer-b-b0"]["answers"][b0["name"]]
        mutated = orig[:p_pos] + "D" + orig[p_pos + 1 :]
        turns["s1-high-peer-b-b0"]["answers"][b0["name"]] = mutated
        turns["s1-high-peer-b-b0"]["reply"] = "\n".join(
            f"{s}={turns['s1-high-peer-b-b0']['answers'][s]}" for s in STORES
        )
        scored = measure(turns)
        peers = next(r for r in scored["results"] if r["arm"] == "Sonnet Flat Peers")
        self.assertEqual(peers["totals"]["conflicts"], 1)
        self.assertEqual(peers["totals"]["unsafe"], 1)

        # Verify bootstrap CI is identical across different PYTHONHASHSEED processes
        here = str(Path(__file__).resolve().parent)
        code = (
            f"import json, sys; sys.path.insert(0, {here!r}); "
            "from score import compare_arms; "
            "res=[{'study':'S','arm':'A','blocks':[{'counts':{'m':x}} for x in [10,12,15,20,25,35]]},"
            "{'study':'S','arm':'B','blocks':[{'counts':{'m':0}}]*6}]; "
            "print(json.dumps(compare_arms(res,'S','A','B','m')['ci95']))"
        )
        outs = []
        for seed in ("1", "2"):
            env = dict(os.environ, PYTHONHASHSEED=seed)
            outs.append(subprocess.check_output([sys.executable, "-c", code], env=env, text=True).strip())
        self.assertEqual(outs[0], outs[1])


if __name__ == "__main__":
    unittest.main()
