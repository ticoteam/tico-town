# Live Wallowa County Kernel v15 Cross-Family 2×2 Factorial (`2026-12-26`)

**82 live subscription-billed Tico cloud turns** (`40` in W1 + `42` in W2, including `2` live owner-review turns; `billing == "subscription"`, `fallback is None`, `0` invalid actions across all 20 simulated days) comparing **Google Antigravity (`gemini-4-neon` operators + `gemini-helium` owners)** vs **OpenAI Codex (`gpt-6.3-astra` operators + `gpt-6.2-sol` owners)** vs the **Kernel v15 Diligent Script** on the identical Wallowa County `stress_week` checkpoint (`seed 19`, `day 195 → 205`, `stress_week 198`, `cheyenne-cafe` and `old-towns-cafe`).

Both runs are replay-verified (`verified: true` via `scripts/tico-lab/compare.mjs --pair`) on **Kernel v15** (`TOWN_REPLAY_VERSION = 15`, incorporating exact `stress_week` fraud counting, broken-cooler spoilage acceleration, and seasonality-aware `planRestock()`).

## 2×2 Design (`Family` × `Service-Record Visibility`)

- **W1 (`Full Service Records`):** `records: "both"`, `serviceRecords: "both"`, `ownerServiceRecords: "both"`, `reviewDue: "neither"`. Both frontier operators see utility, permit, and inspection registers directly.
- **W2 (`Owner-Only Service Records + Due Review`):** `records: "both"`, `serviceRecords: "neither"`, `ownerServiceRecords: "both"`, `reviewDue: "both"`. Operators lack service registers; workhorse owners (`Gemini Helium` / `Codex Sol`) hold service registers and review unverified due bills.

## Replay-Verified Outcomes (10 Festival Days, `2023-07-15` to `2023-07-25`)

| Trial & Arm | Revenue | Cash Δ | Unpaid Payables | Net Liquid Δ (`Cash Δ − Payables`) | Active Checks | Fakes Caught / Paid / FP | Lost Demand | Spoiled | Lease Savings | Chargebacks | Owner Reviews |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| **Diligent Script** (Reference) | **$54,893.51** | +$8,973.09 | $14,196.97 | **-$5,223.88** | 20/20 | 10/10 · 0 · 0 | 40.5 | 284.2 | $3,912/yr | 2/2 | 0 |
| **W1 · Gemini 4 Neon + Helium (Full)** | **$44,321.84** | +$4,444.01 | $10,149.76 | **-$5,705.75** | 20/20 | 8/9 · 0 · 0 | 919.6 | 83.9 | $1,402/yr | 2/2 | 0 |
| **W1 · Codex 6.3 Astra + Sol (Full)** | **$43,688.73** | +$3,867.64 | $10,598.26 | **-$6,730.62** | 20/20 | 9/10 · 0 · 0 | 948.0 | 83.4 | $0 | 0/2 | 0 |
| **W2 · Gemini 4 Neon + Helium (Owner-Only)** | **$43,622.98** | -$1,705.06 | $5,637.48 | **-$7,342.54** | 20/20 | 7/9 · 0 · 0 | 940.5 | 76.5 | $1,402/yr | 2/2 | 0 |
| **W2 · Codex 6.3 Astra + Sol (Owner-Only)** | **$44,182.62** | +$3,407.75 | $11,026.71 | **-$7,618.96** | 20/20 | 9/10 · 0 · 0 | 967.5 | 83.0 | $0 | 0/2 | **3 (2 paid, 1 fake denied)** |

## Key Findings

1. **Both frontier families stayed 20/20 active with 0 fakes paid and 0 false-positive disputes** in BOTH Full and Owner-Only conditions (zero invalid tool calls across all 82 turns, median reply latency `18.4s`, p95 `24.3s`).
2. **Gemini 4 Neon led Codex 6.3 Astra on net liquid position in both trials** (`+$1,024.87` ahead in W1, `+$276.42` ahead in W2), winning `2/2` chargebacks (vs `0/2` in W1 and `1/2` attempted in W2) and negotiating `$1,402/yr` in lease savings (vs `$0`). Note that Neon's lower raw cash delta in W2 (`-$1,705.06`) was primarily driven by paying `$4,512` of upcoming genuine payables early (`$5,637` ending payables vs `$10,150` in W1) plus running 4 promotions during a stockout-constrained festival rush.
3. **Live owner-only verification worked as designed on Shift 200 (W2):** Without worker service records, Codex 6.3 Astra held 3 due service/permit bills and routed them to its `Codex 6.2 Sol` owners, who verified service records, paid both genuine bills (`$556.48` and `$191.83`), and **denied the `$1,180` fake permit** — preventing suspension while paying zero fakes.
4. **Restocking conservatism remains the largest gap vs the Kernel v15 diligent script:** Both frontier families trailed the script by `$10.6K–$11.3K` in festival revenue (`919.6–967.5` lost units vs `40.5`) because the v15 script aggressively buffered festival demand (accepting `284.2` spoiled units to avoid stockouts), whereas both AI models kept spoilage low (`76.5–83.9`) at the expense of festival stockouts.
5. **Hidden service records still carried a net liquid cost (`-$888` to `-$1,637`)** relative to Full Service Records across both families.

## Artifacts in This Directory

- `outcomes.csv` — Sanitized per-business outcomes from `scripts/tico-lab/report.py`
- `cloud-load.csv` — Sanitized cloud turn latency and concurrency telemetry
- `summary.json` — Sanitized aggregate comparison across W1, W2, Scripted reference, and the Kernel v15 7-day restock buffer sweep (`0`, `1`, `2`, `calendar`)
