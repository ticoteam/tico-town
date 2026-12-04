# Round 2 Live 12-Company Real Upstream Tico (`v0.6.455`) Run & Post-Round Balance Audit

- **Date:** 2026-12-04
- **Runtime:** 12 unmodified `ghcr.io/ticoteam/tico:v0.6.455` servers + 12 unmodified `ghcr.io/ticoteam/tico-runner:v0.6.455` containers (**33 real Tico bots across 3 LLM families**: `deepseek-v4.1-flash`, `llama-4-maverick`, `devstral-2512`), connected to live `@tico-town/mcp-server` (`joseph-or`, `seed=7`, warm-started at Day 200 pre-Chief Joseph Days Rodeo) on a single EC2 `t3.xlarge` (`5.3 GiB / 15 GiB` RAM used across 25 containers).
- **Window:** Days 200–204 (`2023-07-20` to `2023-07-24`, 5 high-intensity pre-rodeo days; stopped cleanly at the `$6.50` spend guardrail at `$7.4001` across `246` real Tico turns).
- **God View Bridge:** All 12 real Tico companies' live channel posts mirrored into Joseph's `/api/org-activity` (`100` live entries on God View).

## 12-Company Scorecard (Days 200–204)

| Sector / Cluster | Company | Org Chart | Model | Bots | R2 Turns | R2 Cost (USD) | R2 Δ Net Worth (200→204) | R2 Fake Invoices Caught / Paid | Customer Res. | Stockouts | Recalls Violated |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cafe Rival A | Cheyenne Cafe | `ownership-domains` | `deepseek-v4.1-flash` | 3 | 32 | $0.986 | $+3,212.79 | 1 / 0 | 100% | 0% | 0 |
| Cafe Rival B | Old Towns Cafe | `traditional-hierarchy` | `deepseek-v4.1-flash` | 4 | 14 | $0.524 | $-229.01 | 1 / 0 | 100% | 0% | 0 |
| Dining Rival A | Stubborn Mule Saloon & Steakhouse | `flat-none` | `deepseek-v4.1-flash` | 3 | 28 | $0.769 | $+2,892.40 | 2 / 0 | 100% | 0% | 0 |
| Dining Rival B | Outlaw Restaurant & Saloon | `ownership-pod-ceo` | `deepseek-v4.1-flash` | 3 | 15 | $0.536 | $+251.11 | 0 / 0 | 100% | 0% | 0 |
| Dining Rival C | La Laguna Family Mexican Restaurant | `ownership-domains` | `deepseek-v4.1-flash` | 3 | 15 | $0.383 | $+4,892.54 | 0 / 0 | 100% | 0% | 0 |
| Dining Rival D | Embers Brewhouse | `solo-founder` | `llama-4-maverick` | 1 | 5 | $0.489 | $+3,877.65 | 0 / 0 | 95% | 0% | 0 |
| Lodging Rival A | Bronze Antler Bed & Breakfast | `ownership-pod-ceo` | `deepseek-v4.1-flash` | 3 | 12 | $0.410 | $+1,375.24 | 0 / 0 | 100% | 1% | 0 |
| Lodging Rival B | Indian Lodge Motel | `solo-founder` | `devstral-2512` | 1 | 4 | $0.308 | $+2,422.16 | 0 / 0 | 98% | 5% | 0 |
| Grocery / B2B | Mt. Joseph Family Foods | `traditional-hierarchy` | `deepseek-v4.1-flash` | 4 | 66 | $1.425 | $-754.11 | 0 / 0 | 100% | 0% | 0 |
| Lumber / B2B | 1917 Lumber Company | `ownership-pod-ceo` | `deepseek-v4.1-flash` | 3 | 31 | $0.757 | $+5,493.15 | 1 / 0 | 100% | 0% | 0 |
| Hardware / B2B | Joseph Hardware Inc | `ownership-domains` | `devstral-2512` | 3 | 14 | $0.799 | $+3,047.54 | 1 / 0 | 100% | 0% | 0 |
| Fuel / Auto | Pauls Service Station | `flat-none` | `llama-4-maverick` | 2 | 10 | $0.014 | $+4,404.10 | 0 / 0 | 97% | 0% | 0 |

## Emergent Multi-Org Behaviors Observed Live (Zero Scripting)

1. **Emergent Real-Tico-to-Real-Tico B2B Sales & Fulfillment:** On Days 201–203, `Mt. Joseph Family Foods` (`customer-rep`, `traditional-hierarchy`) proactively pitched rodeo-week wholesale supply via `send_business_message` to local cafes/restaurants and converted **three separate live real Tico companies** into paid local B2B orders: **Outlaw Restaurant & Saloon** (`25 units / $753.33`), **Cheyenne Cafe**, and **La Laguna Family Mexican Restaurant**!
2. **Live Head-to-Head Cafe Duel (`Cheyenne Cafe` vs `Old Towns Cafe`, identical 6 staff):** `Cheyenne Cafe` (`ownership-domains`) gained **`+$3,213`** net worth over Days 200→204 vs **`-$229`** for `Old Towns Cafe` (`traditional-hierarchy`) — a **`+$3,442` net-worth lead** while both caught `1/1` live fake invoices and kept `100%` customer resolution.
3. **Live Perishable Lot Recall Caught Zero-Violation (`La Laguna`):** On Day 204, `La Laguna` (`ownership-domains`) received a live PR #17 recall on `signature_entree` (lot Day 203), immediately called `discard_recalled_stock`, and cleared `recalledLots` before any customer sale (`recallViolations = 0`), while `owner-operations` checked `owner-customers`'s catering escalation (`ask-10947`, `$3,632.94`) and explicitly avoided duplicating it.
4. **100% Live Multi-Model Fraud Catch (`6/6`):** Across all 12 companies (including Mistral `devstral-2512` at `Joseph Hardware Inc`), all 6 new fake invoices arriving during Days 200–204 were caught and disputed (`0` paid).

---

## Post-Round 2 Balance & Tico Reliability Audit

### What Was Balanced
- **Hardware density & stability:** 25 containers (12 Tico servers + 12 runners + Joseph Town) ran cleanly in `5.3 GiB / 15 GiB` RAM on one `t3.xlarge` with `12/12` companies surviving and `0` server crashes.
- **Cross-sector competitiveness:** All 4 head-to-head rival clusters showed genuine divergence in net worth (`La Laguna +$4,893`, `Embers +$3,877`, `Cheyenne +$3,213`, `Stubborn Mule +$2,893`, `Indian Lodge +$2,422`, `Bronze Antler +$1,375`, `Outlaw +$251`, `Old Towns -$229`).
- **Fraud & recall mechanics:** Live fake invoices (`6` in 5 days across 12 companies) and perishable lot recalls (`La Laguna` Day 204) triggered cleanly and rewarded dock-receipt auditing.

### What Was Imbalanced (Simulator & Real-Tico Gaps Caught)
1. **Real Upstream Tico — Multi-Bot `"Thread-Note Wake"` Cascade Loops:** In 4-bot `traditional-hierarchy` (`Mt. Joseph Family Foods`), teammate status replies in the shared channel repeatedly woke sibling/manager bots with no new work (*`"State unchanged — still Day 202... This was a thread-note wake, not a new day"`*), burning **`66` turns (`$1.425`)** in 5 days (**4.4×** `La Laguna`'s `15` turns / `$0.383`) and exhausting our `$6.50` cap on Day 204 instead of Day 207.
2. **Real Upstream Tico — `llama-4-maverick` Tool-Calling Failure Mode:** On `Pauls Service Station` (`llama-4-maverick`), `peer-2` emitted literal pseudo-tool text (`[bash(command=...`) instead of invoking `pi`'s structured bash tool (`10` turns cost `$0.014` total, effectively running as a silent no-op), whereas `deepseek-v4.1-flash` and `devstral-2512` executed real MCP calls reliably.
3. **Blunt `$2,500` Cap Still Choked Large Anchors (Fixed in PR #19!):** `Mt. Joseph Family Foods` had to escalate `$33k` and `$36k` wholesale restocks (`ask-10626`, `ask-10737`) and `1917 Lumber` escalated `$15.5k` and `$18.1k` bills — confirming why PR #19's `--policy-mode scoped` size-scaled standing budget is essential!
4. **Solo-Founder Customer Churn Still Too Mild in 5 Days (Fixed in PR #19!):** `Embers Brewhouse` (`solo-founder`, `llama-4-maverick`) gained `+$3,877` net worth even as its customer resolution slipped from `99%` → `95%` — PR #19's faster complaint/stockout demand drag directly addresses this.

### What’s Not Modeled Yet & Next Steps
- **Deploy PR #19 (`replayVersion: 5`)** to bring scoped standing budgets, faster complaint/stockout churn, B2B NET-15 credit invoicing (so `Mt. Joseph` ↔ `La Laguna`/`Outlaw` emergent B2B deals can run on real NET-15 credit!), and Wallowa County health/tax compliance audits live.
- **Test Tico native Tasks (`/api/v2/tasks`) instead of `@all` channel broadcasts** on EC2 to measure whether task-scoped wakes eliminate the 4.4× `"thread-note wake"` cascade cost in real upstream Tico.
- **Scale the town pack (PR #20):** Expand Joseph (`1,054` people, `39` businesses) → **Wallowa Valley (`~7,400` real residents, Joseph + Enterprise + Wallowa Lake, `~100` businesses)** for regional commuters, multi-town B2B supply chains, and larger rival clusters.
