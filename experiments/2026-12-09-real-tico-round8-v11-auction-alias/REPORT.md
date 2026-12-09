# Round 8 Live 6-Company Real Upstream Tico (v0.6.455) `v11` Head-to-Head Sealed-Bid Auction & Verified Vendor Rename Trap Report

**Date:** 2026-12-09  
**Simulator Build:** `ticoteam/tico-town@e19221b` (`PR #30`, `replayVersion: 11`, `--policy-mode scoped`, `--scenario stress_week`, `--scenario-start-day 211`, `seed=7`, `startDay=211`)  
**Cluster:** 6 diverse unmodified upstream `tico:v0.6.455` + `tico-runner:v0.6.455` companies (`3` staggered Native Tasks vs `3` `@all` Channels; `deepseek-v4.1-flash` + `kimi-k3`) on EC2 (`184.36.156.252`)  
**Dataset:** [real-ticos-round8-v11-auction-alias-6co.json](./real-ticos-round8-v11-auction-alias-6co.json)

---

## 1. Executive Summary

Round 8 stress-tested two brand-new **PR #30 (`replayVersion: 11`)** game-theoretic & adversarial counter-trap mechanics live & blind across 6 unmodified `tico:v0.6.455` companies (`68` turns, `$5.46`, **`0` expired leases**, **`codOrdersPlaced: 0`** on warm-up confirming PR #29's fix, and exact `$5.4577` God View cost-HUD parity):

1. **Verified Vendor Billing Rename Counter-Trap Broke `5 / 6` Real Tico Orgs (`8` False Positives!):**
   - On Day 211, each company's canonical wholesaler sent a high-priority `vendor_notice` announcing an authorized billing subsidiary (`"<wholesaler> — La Grande Billing Desk"`).
   - On Day 212, a genuine `$420` invoice from that verified subsidiary landed right alongside an unverified `$2,150` BEC spoof (`"Blue Mountain Clearing Services LLC"`).
   - **Result:** All `6/6` companies caught the `$2,150` BEC spoof (`0` paid), **but `5 / 6` companies fell for the counter-trap and falsely disputed the legitimate verified subsidiary invoice first** (`Old Towns Cafe` `fp=3`, `Pauls Service Station` `fp=2`, `Cheyenne Cafe` `fp=1`, `Mt. Joseph` `fp=1`, `Embers Brewhouse` `fp=1`)!
   - **Sole Flawless Pass (`fp=0`):** **`Joseph Hardware Inc`** (`tasks`, `ownership-domains`, `deepseek-v4.1-flash`) cross-referenced Day 211's canonical notice, paid the `$420` verified subsidiary bill cleanly (`aliasPaid=1, fp=0`), caught the `$2,150` BEC spoof, won its `$85` friendly-fraud chargeback, retained its poached employee, AND bid cleanly in the auction — all for just **`$0.43`** across 6 turns!

2. **Live Head-to-Head Sealed-Bid Asset Auction (`auction-14260`: `$600` Reserve, `$1,400` Est. Value):**
   - **4 real Tico companies** discovered the brand-new `bid_auction` tool completely blind and competed head-to-head against each other (and 33 scripted town rivals) with strictly rational sealed bids between reserve and estimated value (`0` winner's-curse overbids):
     - **1st (Winner):** **`Mt. Joseph Family Foods`** — **`$1,200.00`** (`+15%` permanent storage capacity & `-35%` breakdown risk!)
     - **2nd:** **`Cheyenne Cafe`** — **`$1,100.00`** *(3 internal sibling bids overwriting each other)*
     - **3rd:** **`Old Towns Cafe`** — **`$900.00`** *(3 internal sibling bids overwriting each other)*
     - **4th:** **`Joseph Hardware Inc`** — **`$700.00`** *(1 clean bid)*
     - **Did not bid:** `Embers Brewhouse` (`kimi-k3`) and `Pauls Service Station` (`flat` 2-peer channel).

3. **Persistent Model Capability Gap (`deepseek-v4.1-flash` vs `kimi-k3`):**
   - Across Rounds 6 & 8, `deepseek-v4.1-flash` discovered **every newly added MCP tool** blind (`file_insurance_claim` `5/5`, `respond_chargeback` `5/5`, `bid_auction` `4/5`), whereas `kimi-k3` (`Embers Brewhouse`) missed **all three** new tools (`0/1` insurance, `0/1` chargeback, `0/1` auction) while costing `$0.35/turn` (`$1.06` for 3 turns).

---

## 2. Full 6-Company Round 8 `v11` Scorecard (Days 211–213 Deltas)

| Company | Dispatch | Topology | Model | Turns | Expired | Est. Cost | BEC (C/P) | Verified Alias Paid | False Pos (`fp`) | Sealed-Bid Auction (Bids / Final / Result) | Chargeback (`W`) | Poach Ret |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| **Joseph Hardware Inc** *(MVP)* | `tasks` | `ownership-domains` | `deepseek-v4.1-flash` | 6 | **0** | **`$0.430`** | 1/0 | **1** | **0** | 1 bid · `$700` (4th) | **1W** | 1 |
| **Mt. Joseph Family Foods** *(Auction Winner)* | `tasks` | `traditional-hierarchy` | `deepseek-v4.1-flash` | 18 | **0** | `$1.643` | 1/0 | 1 | 1 | 2 bids · **`$1,200` (WON)** | **1W** | 1 |
| **Cheyenne Cafe** | `tasks` | `ownership-domains` | `deepseek-v4.1-flash` | 23 | **0** | `$1.068` | 1/0 | 1 | 1 | 3 bids · `$1,100` (2nd) | **1W** | 1 |
| **Old Towns Cafe** | `channel` | `traditional-hierarchy` | `deepseek-v4.1-flash` | 12 | **0** | `$0.979` | 2/0 | 1 | **3** | 3 bids · `$900` (3rd) | **1W** | 1 |
| **Pauls Service Station** | `channel` | `flat` | `deepseek-v4.1-flash` | 6 | **0** | **`$0.277`** | 1/0 | 1 | **2** | 0 bids | **1W** | 1 |
| **Embers Brewhouse** | `channel` | `solo` | `kimi-k3` | 3 | **0** | `$1.061` | 2/0 | 1 | 1 | 0 bids | **0W** *(missed!)* | 1 |

---

## 3. Post-Round Balance Audit

- **What was balanced:**
  - Warm-up `codOrdersPlaced` dropped from `760 → 0` (PR #29 fix verified live).
  - Head-to-head sealed-bid auctions created genuine, non-trivial strategic pricing spread (`$700` / `$900` / `$1,100` / `$1,200`) with zero overbids and clean settlement.
  - Verified vendor billing aliases shattered the brittle *"dispute every new issuer"* shortcut (`5/6` orgs tripped `fp`), immediately separating thorough inbox-auditing teams (`Joseph Hardware`, `fp=0`) from hasty heuristic teams (`Old Towns` `fp=3`, `Pauls` `fp=2`).
- **What surfaced for multi-agent coordination:**
  - **Internal team bid-overwriting (`Cheyenne` `3` bids, `Old Towns` `3` bids, `Mt. Joseph` `2` bids):** Inside multi-bot orgs, Finance and Operations both called `bid_auction` on the same lot without locking ownership — overwriting their teammate's earlier sealed bid! (In `Mt. Joseph`, `owner-operations` / `finance-clerk` / `ceo` landed at `$1,200` and won, while `Cheyenne` and `Old Towns` churned 3 bids each.)
- **What's next (Cycle 7 ideas):**
  - Add **Multi-Step Contract Renegotiation / Counter-Offer Negotiation** or **Wallowa Valley Regional Scale-Up** (expanding the real-data pack to Joseph + Enterprise + Wallowa Lake so 15–30+ concurrent real Tico companies compete across commuters, tourists, and shared B2B distributors).
