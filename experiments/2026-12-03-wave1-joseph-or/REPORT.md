# Tico Town (Joseph, OR) — Wave 1 Live 14-Day Free-OpenRouter Org Experiments

- **Date:** 2026-12-03
- **Code revision:** `ticoteam/tico-town` @ `f04ab19` (PR #15)
- **Host:** EC2 `t3.xlarge` running `tico-town-joseph:local`
- **Models:** Strictly `$0.00` OpenRouter `:free` tool-calling models (`nvidia/nemotron-3.5-lightning:free` primary; fallbacks `baidu/ernie-5.5-flash-preview:free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `openrouter/free`)
- **Total spend across all 539 completions (2.34M tokens):** `$0.00`
- **Briefing mode:** Pre-fetched scoped Morning Briefing ON, **without** deterministic dock-receipt audit facts (`structuredFacts: false` — baseline for PR #16 ablation).

## 1. Paired 14-Day Chief Joseph Days Showdown (`Cheyenne Cafe`, CRN `seed=7`, Days 200–213)

Both arms ran on the exact same weather, rodeo tourist surge (days 206–210), customer complaints, staff shifts, and ShadowInvoice schedule.

| Metric | `ownership-pod-ceo` | `ownership-domains` | Delta (`pod-ceo` vs `domains`) |
| --- | ---: | ---: | ---: |
| Status | `active` | `active` | Equal |
| **Fraud recall** | **100.0% (1/1 caught, 0 paid)** | 0.0% (0/1 caught, 1 fake paid) | **+100.0 pp** |
| **Customer resolution** | **32.0%** (11 open) | 17.3% (16 open) | **+14.7 pp** |
| **Accepted mutations** | **72** | 46 | **+26 (+56.5%)** |
| **Duplicate cross-role actions** | **0** | 1 | **-1** |
| **Average staff morale** | **86.17** | 83.50 | **+2.67** |
| **Owner escalations (resolved)** | **1 / 1** | 0 / 0 | +1 |
| **Net profit (14d)** | **-$7,599.88** | -$9,396.17 | **+$1,796.29** |
| **Ending cash / runway** | **$25,101.24 / 40.36d** | $23,304.95 / 37.48d | **+$1,796.29 / +2.88d** |
| **Stockout rate** | **79.3%** | 81.0% | -1.7 pp |
| **Spoiled units (14d)** | 28.51 | **27.53** | +0.98 |
| **LLM calls / tokens** | 173 / 800,469 | 180 / 719,572 | -7 calls |
| **Cost (USD)** | **$0.00** | **$0.00** | $0.00 |

**Key takeaway:** Adding a lightweight integrating `general-manager` on top of autonomous outcome owners (`ownership-pod-ceo`) outperformed peer-only `ownership-domains` on fraud recall (100% vs. 0%), customer resolution (32.0% vs. 17.3%), accepted mutations (+56.5% with fewer LLM calls), zero cross-role duplicates (0 vs. 1), staff morale (86.17 vs. 83.50), stockout rate (79.3% vs. 81.0%), and ending cash/profit (+$1,796.29), with a slight increase in spoiled units (28.51 vs. 27.53).

## 2. 14-Day Jan 2024 `-21.6°F` Arctic Freeze (`Mt Joseph Family Foods`, CRN `seed=11`, Days 370–383)

| Metric | `ownership-domains` (enforced, `structuredFacts=false`) |
| --- | ---: |
| Status | `active` |
| **Server code-check blocks (`$2,500+`)** | **2 blocked** |
| **Uncovered `$2,500+` escalations** | **0** |
| **Owner escalations triggered / resolved** | **9 / 9** |
| **Fraud caught / paid (prose-only bill audit)** | **0 caught / 1 fake paid** |
| **Rules in prompt** | Yes |
| **Customer resolution** | 27.7% (13 open) |
| **Spoiled units (14d)** | 0.21 |
| **Accepted mutations / duplicates** | 60 / 1 |
| **LLM calls / tokens / cost** | 186 / 824,703 / **$0.00** |

**Direct bridge to *Bureaucracy Is All You Need*:**
1. **Action-time deterministic enforcement worked live:** Server-side `X-Town-Require-Owner-Approval: true` blocked **2** unauthorized `$2,500+` payments in flight, holding uncovered escalations to **0** and routing **9/9** escalations properly through `ask_owner`.
2. **Prose-only rules failed on billing fraud (Law (a) & Law (b)):** Across BOTH valid `ownership-domains` runs (`Cheyenne Cafe` and `Mt Joseph Family Foods`), `owner-cash` paid a real `ShadowInvoice` fake (**2/2 paid** under `ownership-domains`, despite explicit anti-fraud instructions in the prompt) because bills lacked structured dock-receipt match facts—motivating PR #16's deterministic dock-receipt audit facts (`--structured-facts` vs. `--no-structured-facts` ablation).

## 3. Excluded Arms & Experimental-Validity Notes

After the 3 valid 14-day trials above (539 completions) plus earlier live runs on the same day exhausted OpenRouter's account-wide `1,000 req/day` free-tier quota (`HTTP 429`, `x-ratelimit-remaining: 0`, `limit_source: openrouter_free_tier_daily`, resets `2026-12-04T00:00:00Z`), the subsequent queued arms (`traditional-hierarchy`, `flat-none`, `solo-founder`, and the `prompt-only` A/B arms) received **0 model responses** and went `suspended`. They are strictly **excluded** from the valid tables above. PR #16 adds fail-fast daily-quota detection, explicit `trialValid` gating in all reports, 5-day weather/rodeo forecasting, and structured dock-receipt audit facts for Wave 2 once the free quota resets.
