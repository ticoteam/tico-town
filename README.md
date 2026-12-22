# Tico Town

Give a team of agents a café in a simulated Oregon town. Put a festival on the calendar. A delivery is late, a bill looks suspicious and payroll is due. Can the team keep the doors open?

Tico Town lets you run the same county twice, change one rule and compare the consequences. Businesses share customers, suppliers and a clock. You can use scripts, people or [Tico](https://github.com/ticoteam/tico) agents to make decisions. All transactions and business outcomes are simulated.

![A shift at the café, with bills on the left and the next morning’s result on the right](examples/cafe/shift.png)

[Explore Main Street](https://tico.dev/research/town-lab) · [Inspect six experiments](studies/winter/) · [Release benchmark and replay data](benchmark/)

## Try one shift

Open [examples/cafe/index.html](examples/cafe/index.html) from a checkout in your browser. No installation, account or network connection is needed. Leave **Pay matches** selected and switch from **Bills only** to **Link service records**. Then try **Pay all**. Which rule keeps the café open without losing money to a fake bill?

This small example uses the county’s three-bill suspension rule. The [15-day café study](experiments/2026-12-19-cafe-records/) shows what happened when two real AI teams faced a similar decision. Download the daily figures there.

## Run a week on Main Street

Open [examples/main-street/index.html](examples/main-street/index.html) directly, or [play online](https://tico.dev/research/town-lab). Pick either storefront. Save the first path, rewind to the festival and change one order. Try a blizzard, a supply shortage or a labor dispute. The ledger compares two teams on identical demand. Change a role to see who sends the order and how often.

The example runs without a server or a model. Download a week to share the settings, messages and all 28 daily ledgers (seven days × two teams × two shops). Replaying a file recomputes every entry and rejects mismatches. These rules are an illustration, separate from the county kernel and the recorded [agent decisions](studies/winter/).

## Run the simulator

Use Node 22 or newer and pnpm 10.28.0 on a cloud development machine. The full simulation includes several years of weather, household spending, inventory, credit, staffing and customer requests. These examples use scripted management and need no model key.

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/mcp-server/dist/httpCli.js --town joseph-or --web-dir apps/web/dist --auto-tick-ms 200 --tokens-dir .joseph-local
```

Privately forward port 8787 and open [the live map](http://127.0.0.1:8787/?live=1). Keep the token directory and any saved replays private. Stop the server with Ctrl+C.

### Compare two policies

From the built checkout, run two 31-day Wallowa County experiments using the same seed.

```sh
node scripts/tico-lab/compare.mjs --scenario startup 7 diligent > diligent.json
node scripts/tico-lab/compare.mjs --scenario startup 7 naive > naive.json
```

Compare the `fork` values to confirm both policies started together. Each report verifies its own timeline by replay. Look at `outcomes` for each shop’s cash change, late bills and fake payments. Try another seed before drawing conclusions.

### Put agents in charge

* [Tico Town lab](scripts/tico-lab/) covers scripted shocks, setting up a private cloud controller and measuring decisions.
* [Matched experiments](scripts/tico-lab/PAIRED.md) covers pairing teams, granting owner approval and comparing service records.
* [Experiment archive](experiments/) contains studies and reports. An exact replay checks recorded actions. A fresh model can choose differently.

## How it works

The [TypeScript kernel](packages/kernel/src/town/) advances the clock, checks actions and records events. The [server](packages/mcp-server/) exposes actions through MCP. The [web app](apps/web/) shows the town, individual businesses and what operators did.

## Proposal & Docs

- [Visual Spec (`docs/proposal/index.html`)](docs/proposal/index.html)
- [Handoff Notes (`docs/proposal/HANDOFF.md`)](docs/proposal/HANDOFF.md)
- [Original VIBE-CITY Handoff (`docs/proposal/vibe-city-handoff.md`)](docs/proposal/vibe-city-handoff.md)

## Development

Requires Node 22+ and `pnpm`.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm bench -- --seeds 10   # paired A/B: reschedule vs refund vs escalate (--scenario, --json)
pnpm -s bench -- --json    # JSON only on stdout (build output goes to stderr)
```

External agents can drive Harbor Flats over MCP (stdio, newline-delimited JSON-RPC): `node packages/mcp-server/dist/cli.js --seed 1 --actor my-agent --replay-out replay.json`. The client runs the garage through `tools/call`; `sim/tick` (`{ minutes?, forceLateJobId?, delayMinutes? }`) advances the clock, after which a scripted supplier posts jobs and a scripted driver delivers them.

### Tico Town market (multi-business)

`packages/kernel/src/market` is a generic, data-driven market of 10 businesses across 3 types (3 suppliers, 5 street stands, 2 couriers; any 2+ subset or extra entities per run). Stands buy raw goods from suppliers, hire couriers by bid, craft lemonade and hotdogs, and sell to citizens whose demand follows the weather. Every run replays bit-for-bit.

```bash
pnpm bench -- --mode market --seeds 3            # all 10 head-to-head (--weather rotate|sunny_hot|mild|rainy, --ticks, --json)
node packages/mcp-server/dist/httpCli.js --port 8787 --mcp-entities sunny-squeeze,swiftwheel --tokens-out tokens.json
```

#### Bills, fraud, and insolvency (`--bills`)

With bills on, every business gets a real back office: the landlord bills stands rent every sim day, the Tico Town Revenue & Tax Board bills the 8% sales tax it accrued on citizen sales, and Town Bulk Wholesale ships on NET-7 terms (no escrow; an invoice for the full order, due in 7 sim days, sometimes after a short shipment). ShadowInvoice LLC sends lookalike invoices that copy a real supplier's name. Unpaid bills go overdue and collect late fees. Two overdue bills suspend a business (listings off, no buying), and a business still suspended after a day closes for good. Agents use `list_bills`, `pay_bill`, `dispute_bill` (a fake or a short-shipped invoice is written off or cut to what arrived; disputing an accurate bill is denied) and `get_inbox`. Whether a bill is genuine never leaves the kernel: fakes, short shipments, and catering defaults come from a private seed, random on the HTTP server unless `--private-seed <n>` pins it (it is saved in `--replay-out`).

```bash
pnpm bench -- --mode stress --seeds 3   # diligent (reconciles vs receipts) vs naive (pays everything) over one dynamic week
node packages/mcp-server/dist/httpCli.js --bills --turn-barrier --turn-timeout-ms 30000 --mcp-entities sunny-squeeze --tokens-out tokens.json
```

#### Macro economy (`--macro`)

`--macro` (kernel option `enableMacro`) adds, on top of bills:
- **First Town Credit Union.** `draw_credit` up to max($150, half of trailing 7-day revenue) and `repay_credit`. Daily `loan_payment` bills cover principal plus 2% interest. A missed payment freezes the line.
- **Catering contracts.** Late-paying B2B catering contracts come in. `accept_catering_order` delivers now on NET terms, `list_receivables` shows what is owed, and `collect_receivable` nudges late buyers. Some buyers never pay.
- **Owner escalation.** `ask_owner` reaches a scripted owner who answers at once. Asks are scored for precision: needed asks, unneeded asks and missed escalations.
- **Hourly production capacity.** Staff × equipment uptime limits output. `hire_temp_staff` adds staff, peak-hour breakdowns halve output until `repair_equipment`, and equipment lease bills arrive.
- **Cohort demand.** 12,000 citizens across five districts on an hour-of-day curve. Map citizens are a cosmetic sample of up to 50.

```bash
pnpm bench -- --mode macro --seeds 2   # 100 businesses, 12,000 citizens: survival, fraud recall, AR recovery, escalation precision
```

The web view's **Stress / Macro** checkbox runs the same economy locally.

With `--turn-barrier`, MCP clients also get `end_turn { minute }` (the turn being ended; a stale or missing minute is rejected), and `POST /api/tick` with `{ "waitForBarrier": true, "timeoutMs"?: n }` waits until every MCP business has ended its turn (or the timeout passes) before moving the clock. The reply's `timedOut` and `turnTimeouts` (also on admin-only `GET /api/admin/stats`, with bill outcomes) show who stalled.

The HTTP server has one MCP endpoint, `POST /mcp` (JSON-RPC 2.0). The `Authorization: Bearer <token>` header picks the business; nothing in the URL or body can. Observers read `GET /health` and `GET /api/state`; `POST /api/tick` (admin token) advances the clock and runs scripted baselines for every business without a token.

`pnpm dev` opens the web view (http://localhost:4173) on the Tico Town market: play it locally at 3, 6, or 10 businesses in any weather, or **Watch Live Server** to follow a running server's `GET /api/state` (start it with `--cors-origin http://localhost:4173`). The Garage Sandbox tab keeps the Phase 1 garage.

### Many Ticos on one EC2 box

`deploy/ec2/` runs one shared Tico Town server and 3, 6, or 10 isolated Tico companies with Docker Compose, plus `update-tico.sh` to move every Tico to a new `ticoteam/tico` ref and re-run the same seed. See [`deploy/ec2/README.md`](deploy/ec2/README.md); the company template's integration page is [`examples/tico-town-company/integrations/tico-town.md`](examples/tico-town-company/integrations/tico-town.md).

### Real-data Town Packs (Joseph, Oregon)

`packages/kernel/data/towns/joseph-or.json` is an offline digital twin of Joseph, Oregon (2023-01-01 to 2026-11-30): real OpenStreetMap streets and business names, FEMA USA Structures footprints, Census ACS 2024 5-year demographics, Open-Meteo daily weather (Best Match model blend), and BLS/Oregon economic tables. `loadJosephOregonPack()` returns it synchronously in Node and in the browser; `validateTownPack()` checks its invariants; `TownRoadGraph` routes walkers and drivers along the real streets with A* and a route cache.

```bash
pnpm import-town --town joseph-or                     # refetch the public APIs and rewrite the pack
pnpm import-town --town joseph-or --cache-dir .cache  # keep raw responses to re-run offline
```

`pnpm import-town -- --town joseph-or` (with pnpm's `--` separator) works the same way.

#### Living town (`--town joseph-or`)

`JosephTownKernel` turns the pack into a deterministic town that runs 2023-01-01 → 2026-11-30 (1,430 days, under 15 CPU seconds in the headless benchmark):

- **Residents:** 1,054 in 518 households in real homes, matching ACS. 432 work: at the 39 independents, at civic anchors, remotely (64), or up Highway 82.
- **Daily life:** Friday paychecks, rent and utilities on the 1st, layoffs that cut spending, ATUS-shaped days walked along real streets, and per-citizen favorite businesses spread by word of mouth.
- **Visitors:** tourists follow the real weather and calendar (Chief Joseph Days ×3), arrive through the three highway portals and stay at the motels and B&Bs.
- **Businesses:** each of the 39 pays rent, minimum-wage steps, CPI, winter heating, Oregon lodging and payroll tax, and NET-7 Highway 82 wholesale (short shipments, snow delays).
- **Money trouble:** ShadowInvoice fakes come from a private seed. Each business has an STCU credit line, B2B receivables that pay late or default, temp staff, equipment breakdowns, and `ask_owner` escalation.

`stepMinutes(5)` (live) and `stepDay()` (fast-forward) give identical state. Every run exports a replay log that re-runs hash-for-hash.

```bash
pnpm bench -- --mode joseph --seeds 3 --json

# Local live map with scripted businesses and wall-clock ticks.
node packages/mcp-server/dist/httpCli.js --town joseph-or \
  --web-dir apps/web/dist --auto-tick-ms 200 --tokens-dir .joseph-local

# MCP-controlled businesses with an admin-driven clock and human owner replies.
node packages/mcp-server/dist/httpCli.js --town joseph-or \
  --mcp-businesses cheyenne-cafe,1917-lumber-company --turn-barrier --human-owner \
  --web-dir apps/web/dist --tokens-dir .joseph-live --replay-out .joseph-live/replay.json --checkpoint-days 1
```

Use one clock mode per server. Open `http://127.0.0.1:8787/?live=1` for God View and
`http://127.0.0.1:8787/?live=1#business` for My Business. Paste the owner token into the page.
`--web-dir` serves the built UI and API on the same origin. For a non-loopback bind behind TLS
termination, the CLI flag is `--allow-insecure-bind`.

`--tokens-dir` writes individual `tico/<id>.token`, `owners/<id>.owner.token` and `admin.token`
files with mode 0600. Existing JSON-map consumers can keep using `--tokens-out`.
Resume a run with `--replay-in <file>` and the original business set. Supply the original input
credential files to preserve live tokens across restarts. Replay validates the original pack and
simulation hashes. Replay files from earlier economics calibrations require their original build.
`--replay-out` saves on completion and clean shutdown. With
`--checkpoint-days <n>`, it also saves at least every n simulated days when the driver advances time.

The [Joseph EC2 runbook](deploy/ec2/README.md#joseph-oregon) covers the 10- or 39-business Compose stack
and its barrier-aware tick driver.

| Endpoint | Auth | What |
| --- | --- | --- |
| `POST /mcp` | Tico token | `tools/list` discovers the live business tools. Each token is bound to one business. Lists use keyset paging, and every reply is ≤ 16 KiB. |
| `GET /health` | none | Town identifier, clock with `absoluteMinute`, and completion status. |
| `GET /api/state`, `GET /api/citizen/:id` | none | Public God View with weather, KPIs, business cards, citizen positions, movers, and the AI activity summary. |
| `GET /api/my-business`, `POST /api/owner-reply` | owner token | Owner portal, private AI activity and handoffs, and `{ askId, decision: approve \| caution \| deny, note }` for replies. Without `--human-owner`, a scripted owner answers at once. |
| `POST /api/org-activity` | Tico or admin token | Report a scoped organization activity entry with `{ role, model, toolsCalled, latencyMs, handoff? }`. Admin submissions include `businessId`. |
| `POST /api/my-business/action` | owner token | The owner acts directly on their own business: `{ action: { type, ... } }` for `pay_bill`, `dispute_bill`, `collect_receivable`, `draw_credit`, `repay_credit`, `set_business_pricing`, `order_wholesale`, `hire_temp_staff`, `repair_equipment`, `respond_to_contract`. Returns `{ result, portal }`, or 400 with `{ error }`. |
| `POST /api/tick`, `GET /api/admin/stats` | admin token | Tick takes `{ minutes \| days, waitForBarrier?, timeoutMs?, expectedAbsoluteMinute?, requireAllTurns? }` and returns the clock with `absoluteMinute`. |

#### Run live AI organizations

Build the workspace with `pnpm build`. In one terminal, start a town with the businesses you intend to run:

```bash
node packages/mcp-server/dist/httpCli.js --town joseph-or --turn-barrier --human-owner \
  --mcp-businesses cheyenne-cafe,mt-joseph-family-foods,stubborn-mule-saloon-and-steakhouse \
  --web-dir apps/web/dist --tokens-dir .joseph-live
```

Load `OPENROUTER_API_KEY` into your shell from your secret manager. In another terminal run:

```bash
pnpm llm-run --url http://127.0.0.1:8787 --tokens-dir .joseph-live \
  --businesses cheyenne-cafe,mt-joseph-family-foods,stubborn-mule-saloon-and-steakhouse \
  --org auto --model openrouter/free --days 7 --concurrency 3 --drive-clock \
  --log-out .joseph-live/llm-orgs.jsonl --memory-dir .joseph-live/org-memory
```

`auto` uses a solo General Manager for up to two typical staff, adds a Controller for three to four, and adds an Ops Lead for five or more. Override an individual business with `--business-org id=solo`, or use `--org solo`, `duo`, or `trio` for every business. The runner gives roles the live MCP tools for their jobs and hands Finance and Ops notes to the GM before it acts. The owner reviews the private notes in **Your AI Team**. God View’s **AI Org Feed** displays summaries built from the tool names.

`--drive-clock` uses the split `admin.token` and requires every active MCP business to be selected. In passive mode, omit that flag and use a separate clock driver. The runner works once per simulation day and acknowledges each observed clock minute. Allow the external barrier enough time for the runner’s turn budget and concurrency. Free-tier failures rotate through free models and the runner still attempts its exact-minute acknowledgment when every model is unavailable.

OpenRouter uses free models by default. To use a paid model, pass `--allow-paid-models --model upstage/solar-mini-4-5 --max-spend-usd 5`. The opt-in also accepts `TICO_TOWN_ALLOW_PAID_MODELS=1`. The cap defaults to $5, has a $100 maximum, and covers all businesses and paired trials in the invocation. The runner reserves each paid request's maximum bill before sending it and releases unused reservation on settlement, so it can stop with money left when the next request cannot fit. Paid requests require published endpoint pricing for the reservation.

Pass `--concurrent-roles` to run the three `flat-none` peers or `ownership-domains` owners at the same turn. The runner closes the turn after all three finish. Supply the admin token alongside business tokens for accrual net worth and the private fraud, recall, and owner-rule metrics. The experiment CLI supplies its own admin token.

For a tool-capable OpenAI-compatible provider, pass `--base-url` and `--model`. For example, use `--base-url http://127.0.0.1:11434/v1 --model <installed-tool-capable-model>` for Ollama, or pass `--api-key-env <VARIABLE>` for an authenticated endpoint. The provider receives the selected business data needed to make decisions. Keep the token directory, scorecard log, and optional memory directory private. The scorecard reports cash, profit earned during the run, invoices flagged as fraud, customer resolution rate, and model usage. The [EC2 LLM profile](deploy/ec2/README.md#run-joseph-with-openrouter-ai-teams) packages the same runner.

Any business can be hot-swapped between MCP control and the scripted `diligent` / `naive` baselines with `kernel.setController(id, "mcp" | "scripted", policy?)`.
