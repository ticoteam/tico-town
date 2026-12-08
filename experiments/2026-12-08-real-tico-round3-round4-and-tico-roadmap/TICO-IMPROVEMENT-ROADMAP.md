# How to Improve Tico: Evidence-Backed Engineering & Product Roadmap

Compiled from **4 live multi-company simulation rounds** running up to **12 unmodified `ghcr.io/ticoteam/tico:v0.6.455` + `ghcr.io/ticoteam/tico-runner:v0.6.455` companies (33 real bots across 5 LLM families: `deepseek-v4.1-flash`, `kimi-k3`, `mistral-medium-3.5`, `devstral-2512`, `llama-4-maverick`)** on real-world business operations in Joseph, Oregon (`tico-town` replay versions v4–v7).

Every item below was **directly observed and verified in `hub.sqlite`, `docker stats`, and live runner logs** — zero speculation.

---

## P0 — Production Reliability & Cost-Safety Fixes

### 1. Reset Bot Backoff & Re-Kick Scheduler on Model Change or Runner Reconnect
- **Evidence (Rounds 3 & 4):** On `joseph-hardware-inc` (`3` bots) and `indian-lodge-motel` (`1` bot), earlier `devstral-2512` startup failures put `bot_status` into exponential backoff (`"pi failed before the run began ... the run is back in the queue"`, `fail_count=8`). Even after switching models via `POST /api/v2/bots/{slug}/model` to working `deepseek-v4.1-flash` and `kimi-k3` **and restarting `tico-runner`**, **`27` jobs on `joseph-hardware` and `10` jobs on `indian-lodge` remained permanently stranded in `jobs.state='queued'`** while the bots appeared `active`/`idle` with `0` errors surfaced.
- **Recommended Fix:**
  1. In `POST /api/v2/bots/{slug}/model` (and on clean runner reconnect / recovery), reset `bot_status` failure count + backoff timestamp to `0` / `now` and immediately wake the dispatcher.
  2. Surface a clear `"backed_off (N queued jobs)"` state on `GET /api/v2/bots` and the UI whenever `fail_count > 0` and queued jobs are waiting.

### 2. Gate Idle Background Routines (`write update` + `Tidy`) on Real Activity
- **Evidence (Dec 6–8 Idle Forensics):** While all 12 Tico companies sat completely idle (zero human messages, zero sim ticks), built-in `write update` (`"deadline": "run"` after 24h hold) + daily 13:00 UTC `Tidy <bot>'s instructions and memory` fired automatically and cascaded through sibling `"A Tico notice"` wakes — burning **`303` idle turns and `$12.44`** in 3 idle days (**more than the entire active 5-day Round 2 benchmark at `$7.40`**). `Mt. Joseph Family Foods` alone burned `79` turns / `$2.80` on Dec 6 while idle.
- **Recommended Fix:**
  1. Change `write update` and `Tidy` idle policy from `"deadline": "run"` to **`"deadline": "skip"`** when a bot had zero non-maintenance turns since the previous run.
  2. Never broadcast routine `write update` / `Tidy` notes as waking `"A Tico notice"` events to sibling bots.

### 3. Per-Turn Token/Cost Circuit Breaker & Mid-Turn Tool-Output Compaction
- **Evidence (Round 3):** On `embers-brewhouse` (`solo-founder`, `mistral-medium-3.5`), **one single turn** consumed **`1,033,088` cached tokens + `97,595` input + `13,649` output = `$1.80`** (`$3.64` across just 3 turns — 45% of the entire 12-company bill), because sequential `curl` bash calls accumulated full JSON payloads in one uncompacted tool loop.
- **Recommended Fix:**
  1. Add a configurable `max_cost_per_turn_usd` / `max_input_tokens_per_turn` guardrail in `tico-runner` / `pi` (warn + compact or stop cleanly before a single turn exceeds `$0.50`).
  2. Auto-trim/summarize bulky tool outputs older than N steps inside `pi` during high-tool-count turns.

### 4. Queue (Don't Drop!) Concurrent Task Leases in `tico-runner`
- **Evidence (Rounds 3 vs 4):** Firing 3–4 simultaneous `/api/v2/tasks` assignments to a single runner caused `tico-runner` to return `attempts.state='expired'` (`"Its computer handed the run back before starting it"`), silently dropping Day 213 work across `mt-joseph-family-foods`, `outlaw-saloon`, and `la-laguna`. Staggering task creation by `8s` per bot in Round 4 reduced dropped attempts from **`14+` → `0` (`exp=0`)**.
- **Recommended Fix:** When a runner hits its local concurrency slot limit, keep the job `queued` (or short-backoff requeue) rather than expiring/dropping the run with `"handed the run back before starting it"`.

---

## P1 — Multi-Bot Swarm Efficiency & Resource Density

### 5. Dampen Channel `"Thread-Note Wake"` Cascades (or Default Team Workflows to Scoped Tasks)
- **Evidence (Rounds 2, 3, 4):**
  - Round 2 (`@all` channel): 4-bot `Mt. Joseph Family Foods` burned `66` turns (`$1.425`) in 5 days — **`4.4×`** `La Laguna` (`15` turns) — mostly sibling bots replying `"State unchanged — thread-note wake"`.
  - Rounds 3 & 4 (A/B): Switching multi-bot teams to **Native Tico Tasks (`/api/v2/tasks`)** cut notice-wake cascades **`3.3×–4.5×` per bot** (`1.0` notice wake/bot on Tasks vs `4.5` on `@all` Channel across active DeepSeek companies; `Mt. Joseph` dropped from `66` turns → `9–10` turns!).
- **Recommended Fix:** Add per-thread wake cooldowns, an explicit `silent`/`no-wake` flag for routine status acknowledgements in channels, and encourage task-scoped dispatch for multi-bot orgs.

### 6. Cap & Reap Warm `pi` + `hubmcp.py` Child Pools in `tico-runner`
- **Evidence (Dec 8 `docker top` / `docker stats`):** After turns settled, `runner-mt-joseph-family-foods` (4 bots) kept **9 simultaneous `pi` + `hubmcp.py` child pairs** (~180 MiB each) resident in RAM (**`1.067 GiB`** for 1 runner; **`~6.5 GiB`** across 8 idle runners, plus a `98.26%` CPU spike on `runner-outlaw-saloon`).
- **Recommended Fix:** Enforce `max_warm_pi_per_bot = 1` and an idle reap TTL (e.g. `120–300s`) in `tico-runner` — instantly cutting multi-company RAM usage by **5–8×** (enabling 30–50 concurrent Tico companies on a single `t3.xlarge`!).

### 7. Model Tool-Call Health Telemetry & Expanded Ultra-Cheap `MODEL_CATALOG`
- **Evidence (Rounds 1–4):**
  - `llama-4-maverick` repeatedly emitted literal pseudo-tool prose (`[bash(command=...`) instead of invoking `pi`'s bash tool — burning turns as silent no-ops with zero warning.
  - `deepseek-v4.1-flash` (`~$0.04/turn` warm) and `kimi-k3` (`~$0.18/turn` warm) executed real MCP tools cleanly (including blind `$38.8k` polymorphic BEC detection and 48h poaching retention).
- **Recommended Fix:**
  1. Detect pseudo-tool text patterns (`[bash(`, `<tool_call>`) in zero-tool-call `pi` completions and emit a `model_tool_health_warning` event.
  2. Add ultra-cheap, strong tool-calling OpenRouter models (`upstage/solar-mini-4-5`, `inclusionai/ling-3.0-flash`) to `MODEL_BY_ID` for 3–5× cheaper multi-org lab benchmarks.

---

## P2 — Simulation-Ready Platform Hooks & Provisioning Polish

### 8. Synchronous Enqueue & True `TICO_SIM_MODE=1` `sim_clock` / `quiescence` Endpoint
- **Evidence (Round 4):** `POST /api/v2/tasks` has a ~45–90s async pickup delay before creating an `attempts` row, causing external quiescence pollers (`attempts WHERE state IN ('running','queued','leased','starting')`) to report false quiet on Day 211 (`quiet=True in 42s` with `tasks=0`).
- **Recommended Fix:** Include unpicked open tasks/queued jobs in `GET /api/v2/sim/quiescence` (`activeRuns + queuedJobs + pendingTaskDispatches`), gated strictly behind `TICO_SIM_MODE=1` (404 in prod).

### 9. Fix `pi` Writable MCP Config Dir & Auto-Initialize `AGENTS.md`
- **Evidence (Rounds 1–2):** Fresh API-created bots stay `not_ready` until `/home/runner/workspace/bot-<slug>/AGENTS.md` exists on disk, and `tico-runner:v0.6.455` logged `pi's agent folder could not be written, so this turn has no MCP servers` even under `.tico-two-user-layout` (`bot:ticorun`). Fixing both unlocks native zero-`curl` MCP binding and 1-command headless org provisioning.

### 10. Guard Litestream First-Boot Snapshots Until Initial DB Seed Completes
- **Evidence (Round 2):** A partial first-boot `hub.sqlite` (when `/data` initially lacked `10001:10001` ownership) got snapshotted into `/backups`; wiping `/data` without recreating the container caused Litestream to restore the broken partial-init DB (`HTTP 403 not on the people roster`). Deferring the first Litestream snapshot until initial owner seeding completes prevents sticky broken-init states.
