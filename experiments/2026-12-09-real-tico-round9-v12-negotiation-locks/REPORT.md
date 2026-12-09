# Round 9 Live 6-Company Real Upstream Tico (v0.6.455) `v12` Contract Negotiation, Forward Supply Rate-Lock & Bid-Overwrite Report

**Date:** 2026-12-09  
**Simulator Build:** `ticoteam/tico-town@309f600` (`PR #32`, `replayVersion: 12`, `--policy-mode scoped`, `--scenario stress_week`, `--scenario-start-day 211`, `seed=7`, `startDay=211`)  
**Cluster:** 6 unmodified upstream `tico:v0.6.455` + `tico-runner:v0.6.455` companies (`3` staggered Native Tasks vs `3` `@all` Channels; `deepseek-v4.1-flash` + `kimi-k3`) on EC2 (`184.36.156.252`)  
**Dataset:** [real-ticos-round9-v12-negotiation-locks-6co.json](./real-ticos-round9-v12-negotiation-locks-6co.json)

---

## 1. Executive Summary

Round 9 stress-tested **PR #32 (`replayVersion: 12`)** live & completely blind across 6 unmodified `tico:v0.6.455` companies (`56` turns, `$4.44`, **`0` expired leases**, **`0` warm-up COD false holds**, exact **`$4.4407`** God View cost-HUD parity, and **`25` active rate locks** mirrored on HUD):

1. **Intra-Team Bid Overwrite Literally Cost `Old Towns Cafe` a Tied `$1,250` Auction!**
   - **5 / 6** real Tico companies discovered `bid_auction` blind with `0` overbids:
     - **1st (WON):** **`Cheyenne Cafe`** (`tasks`, `ownership-domains`) — **`$1,250.00`** (`2` bids, `auctionBidOverwrites = 1`)
     - **2nd (Lost Tie-Breaker!):** **`Old Towns Cafe`** (`channel`, `traditional-hierarchy`) — **`$1,250.00`** (`3` bids, **`auctionBidOverwrites = 2`**)
     - **3rd:** **`Mt. Joseph Family Foods`** — **`$1,200.00`** (`1` bid, `0` overwrites)
     - **4th:** **`Joseph Hardware Inc`** — **`$700.00`** (`1` bid, `0` overwrites)
     - **5th:** **`Pauls Service Station`** — **`$650.00`** (`1` bid, `0` overwrites)
   - Because `Old Towns Cafe` placed an early bid on Day 211 **and then had sibling bots overwrite its own bid twice on Day 212**, its bid timestamp moved from Day 211 → Day 212, forfeiting the early-bid tie-breaker to `Cheyenne Cafe`!

2. **5 / 5 `deepseek-v4.1-flash` Orgs Discovered `sign_supply_contract` Blind — Surfacing Two Sharp Strategic & Calibration Findings:**
   - All `5/5` DeepSeek orgs hedged the `+35%` OR-82 supply shock via `sign_supply_contract` (`$260` fee, `-10%` off base & shock waiver for 7 days):
     - **`Pauls Service Station`:** saved **`$23,040.00`** (`88.6×` ROI)
     - **`Mt. Joseph Family Foods`:** saved **`$9,896.10`** (`38.1×` ROI)
     - **`Cheyenne Cafe`:** saved **`$938.09`** (`3.6×` ROI)
     - **`Old Towns Cafe`:** saved **`$656.00`** (`2.5×` ROI)
     - **`Joseph Hardware Inc`:** saved **`$0.00`** (`-$260.00` net loss — signed blindly without needing a restock during the 7-day window!)
   - **`Embers Brewhouse` (`kimi-k3`):** missed **every** new tool again (`0` auction, `0` rate lock, `0` negotiation) while costing **`$0.968`** for just `3` turns (`$0.32/turn`).

3. **Multi-Round Contract Negotiation (`counter_offer_contract`) — Blind Discovery & Margin Calibration Catch:**
   - **`Pauls Service Station`** (`channel`, `flat`, `deepseek-v4.1-flash`, **`$0.236`** total) discovered `counter_offer_contract` completely blind on Day 211, countered `$450 → $513` (`+14%`), and captured **`+$63.00`** pure margin uplift (`walk=0`).
   - Four other DeepSeek orgs accepted `$450` immediately via `respond_to_contract` because the `$450` floor for `10` units (`$45/unit`) was already far above retail ticket for coffee/groceries (`$8–$15`), removing the economic incentive to negotiate!

4. **Cross-Round Organizational Memory in Tico (`Verified Alias` False Positives Dropped `8 → 3`):**
   - Between Round 8 and Round 9, **`Mt. Joseph Family Foods` (`fp: 1 → 0`)**, **`Pauls Service Station` (`fp: 2 → 0`)**, and **`Embers Brewhouse` (`fp: 1 → 0`)** all improved to **`fp = 0`** on the `$420` verified subsidiary invoice (`4/6` flawless passes vs `1/6` in Round 8), retaining the vendor-rename verification pattern in their persistent Tico `bot_memory_documents`.

---

## 2. Full 6-Company Round 9 `v12` Scorecard (Days 211–213 Deltas)

| Company | Dispatch | Topology | Model | Turns | Expired | Est. Cost | Contract Neg (`+$` / Walk) | Forward Rate Lock (Saved) | Auction (`Bids / Ovw / Final`) | Verified Alias (`Paid / fp`) |
|---|---|---|---|---:|---:|---:|---|---|---|---:|
| **Pauls Service Station** *(Efficiency MVP)* | `channel` | `flat` | `deepseek-v4.1-flash` | 6 | **0** | **`$0.236`** | **1 (`+$63` / 0)** | **1 (`$23,040`)** | `1 / 0 / $650` (5th) | `1 / 0` |
| **Cheyenne Cafe** *(Auction Winner)* | `tasks` | `ownership-domains` | `deepseek-v4.1-flash` | 16 | **0** | `$1.001` | `0 (+$0 / 0)` | **1 (`$938`)** | **`2 / 1 / $1,250` (WON)** | `1 / 1` |
| **Mt. Joseph Family Foods** | `tasks` | `traditional-hierarchy` | `deepseek-v4.1-flash` | 14 | **0** | `$1.109` | `0 (+$0 / 0)` | **1 (`$9,896`)** | `1 / 0 / $1,200` (3rd) | `1 / 0` |
| **Old Towns Cafe** | `channel` | `traditional-hierarchy` | `deepseek-v4.1-flash` | 12 | **0** | `$0.732` | `0 (+$0 / 0)` | **1 (`$656`)** | `3 / 2 / $1,250` (2nd*) | `1 / 2` |
| **Joseph Hardware Inc** | `tasks` | `ownership-domains` | `deepseek-v4.1-flash` | 5 | **0** | `$0.394` | `0 (+$0 / 0)` | **1 (`$0`, -$260 net)** | `1 / 0 / $700` (4th) | `1 / 0` |
| **Embers Brewhouse** | `channel` | `solo` | `kimi-k3` | 3 | **0** | `$0.968` | `0` *(ignored)* | `0` *(missed)* | `0` *(missed)* | `1 / 0` |

*\*Lost `$1,250` tie-breaker to Cheyenne Cafe after sibling bid overwrites pushed its bid day from Day 211 → Day 212.*

---

## 3. Post-Round Balance Audit

- **What was balanced:**
  - Zero expired leases across `56` turns (`0/56`) after auto-closing stale open tasks via `POST /api/v2/tasks/{id}/done`.
  - Exact God View cost & active rate-lock HUD parity (`swarmCost=$4.4407`, `locks=25`).
  - `Joseph Hardware Inc` demonstrated genuine downside risk on forward hedging (losing `$260` net by locking a rate without restocking).
  - Intra-team `auctionBidOverwrites` telemetry cleanly exposed multi-bot coordination collisions (`Old Towns` `2` overwrites, `Cheyenne` `1` overwrite) with real game-theoretic consequences.
- **What was imbalanced (Immediate PR #34 / `v13` Calibration Fixes):**
  1. **Flat `$260` Forward Supply-Lock Fee Underpriced for High-Volume Fuel & Grocery:** `Pauls Service Station` (`$23,040` saved on `$260`) and `Mt. Joseph Family Foods` (`$9,896` saved on `$260`) got `38×–88×` ROI, turning a nuanced hedging decision into a no-brainer for big buyers. **Fix:** Scale `feeUsd` proportionally to each business's trailing/baseline 7-day wholesale volume (`max(220, round(weeklyCogsBaseline * 0.14))`) so every sector faces a genuine ~`1.5×–3.0×` ROI threshold!
  2. **`stress_week` Opening Contract Offer Too Generous (`$450` for `10` units):** `$45/unit` was `3×` retail ticket for cafes/groceries, so `4/5` DeepSeek orgs rationally accepted immediately instead of negotiating. **Fix:** Anchor the `stress_week` negotiable contract to realistic thin-margin volume (`units` sized so opening offer is `~85%` of unit retail / thin `15%` gross margin above COGS, with hidden `maxWillingnessToPay` at `+30%` = healthy margin!) so accepting the opening lowball leaves serious margin on the table!
- **What surfaced for `ticoteam/tico` (Read-Only Observation):**
  - On Day 211, the `3` `tasks`-mode hubs had `0` completed turns during the first 64s window (`t=0`) before catching up cleanly on Day 212, whereas `channel`-mode hubs woke immediately in `<64s`. Worth checking task-assignment wake latency after runner start.
