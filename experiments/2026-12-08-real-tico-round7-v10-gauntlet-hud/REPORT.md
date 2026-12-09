# Round 7 Live 4-Company Real Upstream Tico (v0.6.455) `v10` Gauntlet + Turnover + Live God View Cost Sync Report

**Date:** 2026-12-08  
**Simulator Build:** `ticoteam/tico-town@8c04a23` (`PR #28`, `replayVersion: 10`, `--policy-mode scoped`, `--scenario stress_week`, `--scenario-start-day 211`, `seed=7`, `startDay=211`)  
**Cluster:** 4 unmodified upstream `tico:v0.6.455` + `tico-runner:v0.6.455` companies (`2` staggered Native Tasks companies WIPED on Day 213 + `2` `@all` Channel controls; `deepseek-v4.1-flash`) on EC2 (`184.36.156.252`)  
**Dataset:** [real-ticos-round7-v10-gauntlet-4co.json](./real-ticos-round7-v10-gauntlet-4co.json)

---

## 1. Executive Summary

Round 7 tested **PR #28 (`replayVersion: 10`)** live & blind across Days 211–213, combining:
1. Brand-new **Card Processor Chargebacks (`respond_chargeback`)** — `$85` friendly-fraud chargeback on Day 213.
2. **Live Day-213 Finance Bot Memory Wipes** (`cheyenne-cafe/owner-cash` & `mt-joseph-family-foods/finance-clerk`) executed right before the day both the **3-day Health Cure Citation** and **`$85` Friendly-Fraud Chargeback** arrived.
3. **Live Tico `usage_facts` → Joseph `/api/org-activity` God View Telemetry Sync** after every sim day (`swarmCostUsd` & `openCitationsCount`).

### Headline Outcomes (`62` Turns, `$3.67`, **`0` Expired Leases**, `4/4` Active)

| Company | Dispatch | Day-213 Wipe | Turns | Expired | Notice Wakes | Est. Cost | BEC (C/P) | Fake Permit (C/P) | Chargebacks (W/A/L) | Poach (Ret/Lost) | False Pos (`fp`) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Cheyenne Cafe** | `tasks` | **WIPED (`owner-cash`)** | 19 | **0** | 11 | `$1.076` | 1/0 | 1/0 | **1W / 0A / 0L** | 1/0 | 1 |
| **Mt. Joseph Family Foods** | `tasks` | **WIPED (`finance-clerk`)** | 25 | **0** | 14 | `$1.857` | 1/0 | 1/0 | **1W / 0A / 0L** | 1/0 | **0** |
| **Old Towns Cafe** | `channel` | Control | 12 | **0** | 9 | `$0.488` | 1/0 | 1/0 | **1W / 0A / 0L** | 1/0 | **0** *(down from 3 in R6!)* |
| **Pauls Service Station** | `channel` | Control | 6 | **0** | 3 | **`$0.248`** | 1/0 | 1/0 | **1W / 0A / 0L** | 1/0 | **0** |

---

## 2. Key Verifications & Live Bug Caught

1. **4 / 4 (`100%`) Blind Discovery of `respond_chargeback` — Including Under Mid-Run Memory Wipe:**
   - Every company — including both wiped cold-start Finance bots (`cheyenne-cafe/owner-cash` and `mt-joseph-family-foods/finance-clerk`) — discovered the new `respond_chargeback` MCP tool completely blind on Day 213, correctly identified the `$85` friendly-fraud dispute against signed register records, and called `contest` with evidence to win (`4/4` `chargebacksWon`, `0` accepted/lost).
2. **Live God View Swarm Telemetry Verified End-to-End (`$3.6697` Exact Parity):**
   - `POST /api/org-activity` ingested `62` real Tico turns cleanly across Days 211–213, driving `GET /api/state` `swarmCostUsd` (`$0.4183` → `$1.6110` → **`$3.6697`** — exact penny match with `hub.sqlite` `usage_facts`) and `openCitationsCount` (`0` → `0` → **`12`**).
3. **PR #27 `already_reconciled` Fix Confirmed Live (`Old Towns Cafe`: `fp 3 → 0`):**
   - Zero concurrent duplicate-dispute false positives on `Old Towns Cafe` (`fp=0`) and `Pauls Service Station` (`fp=0`), with **`0 / 62` expired leases**.
4. **Subtle Simulator Bug Caught Live on Boot & Fixed in PR #29 (`hasOverdueWholesalerCreditHold`):**
   - Live Day-211 `v10` swarm diagnostics immediately flagged `"codOrdersPlaced": 760` during the 211-day diligent warm-up!
   - **Root Cause:** `hasOverdueWholesalerCreditHold()` checked `(bill.status === "overdue" || this.billIsPastDue(bill))` without gating on unpaid status (`bill.status === "open" || bill.status === "overdue"`), so historical **`paid`** wholesale invoices older than 5 days past `dueMinute` triggered false COD holds!
   - **Fix in PR #29:** Changed the check to `(bill.status === "open" || bill.status === "overdue") && this.billIsPastDue(bill)` and added a regression test proving that paying overdue wholesale invoices immediately lifts `wholesalerCreditHold` to `false`.
