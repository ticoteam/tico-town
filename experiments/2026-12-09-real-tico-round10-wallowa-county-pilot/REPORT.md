# Round 10 Live Wallowa County (`wallowa-county-or`, `v14`) Multi-Year Event-Driven Pilot Report

**Date:** 2026-12-09  
**Simulator Build:** `ticoteam/tico-town@13f027f` (`PR #34` + `PR #35`, `townId: "wallowa-county-or"`, `7,553` residents, `73` independent businesses, `replayVersion: 14`, `--policy-mode scoped`, `scenario: "normal"`, `seed=7`, `startDay=330`)  
**Cluster:** 6 unmodified upstream `tico:v0.6.455` + `tico-runner:v0.6.455` companies (`3` staggered Native Tasks vs `3` `@all` Channels; `deepseek-v4.1-flash` + `kimi-k3`) on EC2 (`184.36.156.252`)  
**Dataset:** [real-ticos-round10-wallowa-county-pilot.json](./real-ticos-round10-wallowa-county-pilot.json)

---

## 1. Executive Summary

Round 10 validated **Wallowa County (`wallowa-county-or`, `7,553` residents, `73` businesses)** and the **PR #35 Multi-Year Engine (`v14`)** live & completely blind across 6 unmodified `tico:v0.6.455` companies (`63` turns, `$5.20`, **`0` expired leases**, `RUNNING_RUNNERS=0`):

1. **4 / 5 `deepseek-v4.1-flash` Orgs Discovered `negotiate_lease` Blind on Year-2 Renewal Day (Day 335) — Saving `$15,859/yr`:**
   - **`Mt. Joseph Family Foods`** (`tasks`): negotiated Year-2 lease blind → saved **`$8,592/yr`**!
   - **`Joseph Hardware Inc`** (`tasks`): negotiated blind → saved **`$3,527/yr`** (only `$0.366` total LLM cost!).
   - **`Pauls Service Station`** (`channel`, `flat`): negotiated blind → saved **`$2,744/yr`** (only `$0.384` total LLM cost!).
   - **`Cheyenne Cafe`** (`tasks`): negotiated blind → saved **`$996/yr`**!
   - **`Old Towns Cafe`** (`channel`, `traditional-hierarchy`): accepted the full hike (`$0` saved, `$1.127` cost).
   - **`Embers Brewhouse`** (`kimi-k3`): ignored the lease renewal completely (`lease-81278` still `open`, `$1.353` cost for `4` turns).

2. **Blind Discovery of `set_standing_policy`:**
   - **`Mt. Joseph Family Foods`** discovered `set_standing_policy` completely blind and configured its own exact standing budget caps (`autoPayRecurringMaxUsd: $7,500`, `autoPayVerifiedWholesaleMaxUsd: $22,500`, `autoReorderBelowRatio: 0.40`, `autoReorderTargetRatio: 0.95`).

3. **Real LLM Compute Billed Live to Business P&L (`POST /api/admin/charge-compute`):**
   - Every company’s live OpenRouter spend (at `10×` AI-ops overhead scale) was deducted directly from cash & P&L (`$3.65–$13.54` per company) with full replay determinism.

4. **Event-Driven Fast-Forward Tuning Discovery for All-73-Company 4-Year Runs:**
   - Selective waking worked cleanly (`1/6` companies woken on Day 331, `2/6` on Day 334, skipping quiet Days 332–333).
   - **Key scaling takeaway:** Across **73 companies**, stopping the global county clock on *any* single business’s notice triggers a stop almost every day. For the full **73-company × 4-year (`2023 → 2026`) run**, we should step cleanly by fixed **Bi-Weekly (`14d`) or Monthly (`30d`) cycles** (letting `standingPolicy` handle routine ops between cycles, and waking only active companies in waves of ~12 per cycle!).
