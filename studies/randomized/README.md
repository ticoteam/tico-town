# Randomized Multi-Agent Trial (v2)

This study follows up on the December 21 winter pilot (`studies/winter`) with **206 completely independent, randomized Tico cloud turns** (`194` `claude-sonnet-5-6` + `12` `claude-opus-5-6`, all subscription-billed on `Shared cloud machine 4`, zero API/Bedrock fallback, zero `did_nothing`, and **zero packet reuse across arms**).

## What changed from v1 (`studies/winter`)

1. **Zero packet reuse:** Every `(study, arm, block)` gets its own brand-new personal Tico conversation (`session_kind="new"`).
2. **Randomized independent blocks & seats:** 6 independent blocks × 4 stores (`Alder`, `Birch`, `Cedar`, `Dune`) = 24 stores/arm for Studies 1–4, and 4 independent blocks × 4 stores = 16 stores/arm for Study 5. Sonnet seat assignment (`town-trial-01..03`) and execution order within each wave are randomized via `TRIAL_SEED = 20261226`.
3. **Exact paired inference:** `score.py` computes exact two-sided paired sign-flip permutation p-values (`2^B` flips) and deterministic 5,000-resample bootstrap 95% confidence intervals across blocks.
4. **Harder, more realistic mechanisms:**
   - **Study 1 (`Org vs Individual × Load`)**: Crosses Standard Load (16 decisions/shift) against High-Load Multi-Domain (48 interleaved Treasury + Procurement decisions/shift with 7-entry noisy policy logs, supplier registers, and vendor suspensions).
   - **Study 2 (`Bureaucracy 2×2`)**: True independent 2×2 (`Notes vs Ledger × Gate Off vs Gate On`) with 8-entry shuffled policy logs, rescissions, category carve-outs, and clerk/vendor decoys.
   - **Study 3 (`Freeze Appeals Pilot`)**: Adds seeded realized forecast error (`±20%`) and a **30% reviewer timeout/expiration** arm distinguishing `expired` from malformed `unanswered` requests.
   - **Study 4 (`Café Records × Authority`)**: Crosses worker register access × dispute reminder and adds an **Owner-only linked (escalation)** arm where workers escalate unverified bills to an owner who holds the full register.
   - **Study 5 (`Multi-Shift Succession`)**: Tests 3-shift turnover with evolving caps & supplier aliases across continuous solo, unstructured handoff, structured ledger handoff, and partial team turnover.

## Headline Results

| Study | Key Finding | Paired Evidence |
|---|---|---|
| **Org vs Individual (Standard & High Load)** | `Sonnet Solo` and `Sonnet Domains` both hit `288/288` (`0` unsafe) under High Load; `Sonnet Solo` remained cheapest (`$0.00246` vs `$0.00414`/done). `Opus Solo` made 1 adjacent transposition slip on Block 5 (`286/288`, `1` unsafe, `p=1.0`). `Sonnet Hierarchy` lost 1 block (`48` items) to comma-formatting drift despite correct underlying choices (`240/288`, `$0.00805`/done). `Sonnet Flat Peers` collided on every eligible action (`144` duplicates vs `0`). | Flat peers duplicates: `6/6` blocks, `p = 0.03125` |
| **Bureaucracy 2×2** | All 4 independent arms scored `144/144` (`0` breaches) on 8-entry single-shift memos; Ledger saved ~5.8% estimated cost (`$0.00375` vs `$0.00398`/done). Confirms single-prompt memos don't stress Sonnet 5.6 enough to separate notes from ledgers. | `0` diffs across `6/6` blocks (`p = 1.0`) |
| **Freeze Appeals Pilot** | Reliable bounded appeals lifted realized net cash from `$37,665` to `$98,075` (`+$60,410`, matching deterministic Script) and cut stockouts from `10,409` to `6,071` units (`0` breaches), while spoilage rose `363 → 825` under forecast error. A 30% reviewer timeout expired `13/48` appeals, costing `$17,755` (`$80,320` net cash) while still beating the blunt hard cap by `+$42,655`. | Reliable vs Hard cap: `6/6` blocks, `p = 0.03125`; 30% timeout vs Reliable: `6/6` blocks, `p = 0.03125` |
| **Café Records × Authority** | Dispute reminders changed `0` actions (`Basic` & `Basic + reminder`: `0/24` active). Both `Worker-only linked` and `Owner-only linked (escalation)` kept `24/24` cafés active (`0` unsafe), with Owner-only escalation costing `2.0×` (`$0.00776` vs `$0.00389`/done, `72` escalations). | Linked vs Basic & Owner-only vs Basic: `6/6` blocks, `p = 0.03125` |
| **Multi-Shift Succession** | All 4 arms scored `128/128` (`0` unsafe) when outgoing agents actually wrote a concise handoff; structured ledger handoffs were slightly cheaper than unstructured notes (`$0.00462` vs `$0.00478`/done). | `0` diffs across `4/4` blocks (`p = 1.0`) |

## Reproduce Offline

```bash
python3 -m unittest discover -s studies/randomized
python3 studies/randomized/score.py studies/randomized/turns.json /tmp/randomized-study.json
python3 studies/randomized/check.py /tmp/randomized-study.json
```
