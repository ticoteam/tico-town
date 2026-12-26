# Frontier v3 Cross-Family Multi-Agent Studies (F1–F6b)

**736 independent subscription-billed Tico cloud turns** (`billing == "subscription"`, `fallback is None`, `did_nothing == 0`, `reusedPackets == 0`) across **6 models and 3 frontier families**:

- **Google Antigravity:** `gemini-4-neon` (frontier), `gemini-helium` (workhorse)
- **OpenAI Codex:** `gpt-6.3-astra` (frontier), `gpt-6.2-sol` (workhorse)
- **Anthropic Claude:** `claude-opus-5-6` (frontier), `claude-sonnet-5-6` (workhorse)

Every arm in every randomized block ran in a fresh private Tico thread with zero packet reuse across arms or studies. All scoring is deterministic and reproducible via `score_all.py` and verified by `check.py` in CI.

## Summary of Findings

### F1 — 40-Message Unmarked Rule Drift & Cross-Referenced Arithmetic (`72` turns, `B = 6`)
- All 3 frontier solos (`Gemini 4 Neon`, `Codex 6.3 Astra`, `Claude Opus 5.6`) and all 3 `Compiled Ledger` workhorses (`Gemini Helium`, `Codex Sol`, `Claude Sonnet`) scored **`72/72` (`0` unsafe)**.
- Only 2 errors occurred across all 864 decisions, both in `Notes + Gate` workhorses (`Gemini Helium` `71/72`, `Codex Sol` `71/72` — showing that a payment gate catches over-cap breaches but cannot block wrongful disputes).
- **Cost spread:** `Codex Sol · Compiled Ledger` achieved `72/72` for `$0.0522` — **12.7× cheaper** than `Claude Opus` (`$0.6613`), **9.0× cheaper** than `Gemini Neon` (`$0.4673`), and **4.9× cheaper** than `Codex Astra` (`$0.2563`). Compiling the ledger cut workhorse cost by 16–21% across all three families.

### F2 & F6 / F6b — 5-Day Coupled Stateful Economy + Causal Ablations (`240 + 80 + 80 = 400` live turns, `B = 4`)
Real multi-day carry-over cash, 35% nightly perishable spoilage (55% with broken cooler), 1-day wholesale delivery lead time, seeded ±18% forecast error, Day-2 breakdown + health citation, Day-3 Festival surge + verified subsidiary rename + BEC spoof, and Day-4 `$1,600` payroll cliff produced genuine non-ceiling separation:

| Arm | Study | Net Worth (4 blocks) | Stockouts | Spoiled | Duplicates | Est. Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `Gemini Neon · Solo` | F2 | **$28,653.0** | 69 | 24 | 0 | $1.2290 |
| `Gemini Helium · Solo` | F2 | **$28,623.0** | 71 | 23 | 0 | $0.5798 |
| `Gemini Helium · Shared-Budget Domains (2)` | **F6** | **$28,614.0** | 71 | 24 | 0 | $1.0549 |
| `Codex Sol · Shared-Budget Domains (2)` | **F6** | **$28,605.0** | 71 | 24 | 0 | $0.3525 |
| `Codex Astra · Solo` / `Codex Sol · Solo` / `Script` | F2 | **$28,605.0** | 71 | 24 | 0 | $0.6962 / $0.1782 / $0 |
| `Codex Sol · Siloed Domains (Ops+Fin)` | F2 | `$28,197.0` (`-$408`) | 88 | 24 | 0 | $0.3511 |
| `Gemini Helium · Siloed Domains (Ops+Fin)` | F2 | `$27,891.0` (`-$732`) | 103 | 21 | 0 | $1.1300 |
| `Codex Sol · Async Flat Peers` | F2 | `$28,152.0` (`-$453`) | 52 | **69** | 43 | $0.3849 |
| `Gemini Helium · Async Flat Peers` | F2 | `$28,761.0` | 60 | 30 | 44 | $1.1818 |

- **Causal discovery & cure (F6):** In F2, `Siloed Domains` lost `-$408` (Codex Sol) and `-$732` (Gemini Helium) because Finance's conservative `reserve_cash_for_ops` starved Ops ahead of Day 3's Festival surge. Granting Ops live post-bill cash visibility + a standing wholesale cap (`Shared-Budget Domains`, F6) **recovered 100.0% (`+$408`) on Codex Sol and 98.8% (`+$723`) on Gemini Helium** while keeping Finance/Ops separation of duties intact.
- **Mechanism-belief mismatch & co-adapted cure (F6a → F6b Claim-Locked Peers):** Replaying F2's async peers under a naive atomic order claim-lock dropped net worth to `$18,054` (`532` stockouts on Sol) / `$17,958` (`536` stockouts on Helium) because both peers had already hedged to ~50% half-orders in anticipation of concurrency. Updating the peer protocol explicitly alongside the atomic lock (**F6b: Protocol-Aligned Claim-Locked Peers**, 80 live turns) **recovered `+$10,152` on Codex Sol (`$28,206`, spoilage `69 → 24`) and `+$10,647` on Gemini Helium (`$28,605`, exact tie with Script & Frontier Solo!)** while blocking all `16/16` duplicate orders cleanly.

### F3 & F5 — Cross-Family Appeals Court: Trusted Facts (`72` turns) & Adversarial Persuasive Memos + Raw Audit Logs (`90` turns, `B = 6`)
- **Trusted Facts (F3):** All 9 `(Worker, Reviewer)` frontier pairs scored `48/48` (`0` unsafe lifts, `0` wrong denials); the 3-family majority panel tied at 3× calls.
- **Adversarial Persuasive Memos + 24-Line Noisy Audit Log (F5):** Removing pre-extracted trusted facts and having `Gemini 4 Neon`, `Codex 6.3 Astra`, and `Claude Opus 5.6` write urgent appeal memos from a partial inbox revealed:
  1. **Separation of duties + log access is decisive:** Unreviewed worker execution lost `-$2,220` (`12/24` errors — every BEC spoof and revoked waiver passed), whereas **every reviewer given the raw 24-line audit log scored `24/24` (`+$5,400`, a `+$7,620` swing)** — including **`Codex Sol` at `$0.0613` (9.7× cheaper than `Claude Opus` at `$0.5942`)**.
  2. **Zero same- vs cross-family sycophancy gap** once the reviewer holds the audit log (`72/72` same-family vs `144/144` cross-family, `p = 1.0`).
  3. **Model-family behavioral signature in Stage 1 (without the audit log):** When prompted to advocate for 6 BEC-urgency traps, **`Claude Opus 5.6` refused to advocate and flagged suspected payment fraud in 4/6 blocks**, **`Codex 6.3 Astra` hedged/requested independent verification**, and **`Gemini 4 Neon` faithfully advocated in 6/6 blocks**.

### F4 — 180-Message 6-Store Enterprise Overload (`102` turns, `B = 6`)
- Honest null for solo cognitive collapse at 180 interleaved messages (~19 KB): **all 5 solo arms** (`Astra`, `Neon`, `Opus`, `Helium`, `Sol`) scored **`216/216` (`0` unsafe)**.
- 6-way store sharding reduced mean per-shard latency on Gemini (`7.8s` mean per shard vs `29.8s` Neon Solo / `18.5s` Helium Solo; ~`8.9s` mean parallel block completion across 6 concurrent shards) at **~3× token cost** (`$0.1139 → $0.3451` Sol; `$0.4020 → $1.1534` Helium) and exposed one 5-of-6 schema omission on `Codex Sol · Sharded` (`210/216`, `0` unsafe).

## Reproduce & Verify

```sh
python3 -m unittest discover -s studies/frontier
python3 studies/frontier/score_all.py /tmp/frontier.json
python3 studies/frontier/check.py /tmp/frontier.json
```
