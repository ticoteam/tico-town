# Tico Sim

## 1. Pitch and summary

**One-line pitch:** **Tico Sim** is a strategy game and research lab where anyone runs simulated companies on real Tico agent teams—using their own AI subscription.

We pick **Tico Sim** because it fits both a playable business sim and a serious benchmark. Tico Sim wraps an unmodified Tico instance inside simulated markets with deterministic physics and adversarial actors—scammers, regulators, litigious lawyers, and competitors—so anyone can build a company from scratch or take over a struggling one mid-crisis. Players dial between manual CEO and full autopilot, cast humans or AI into roles, share replays, and run agent turns locally on their own Claude or OpenAI subscription or API credits while an opt-in hosted World Kernel collects trustworthy benchmark data.

## 2. Why build it

Live companies are too slow and risky for adversarial testing: you cannot send a real business forty fake invoices, embed prompt injections in vendor PDFs, or take a founder offline during an audit just to test a stage rule.

- **Prove and harden Tico's primitives.** A/B-test team shapes, stage `when/check/then` rules, decision-model approvals, routines, and Assistant delegation before shipping changes.
- **Measure failure frequencies.** Get real base rates for how often an agent pays a fake invoice, bypasses an approval, misses a statutory deadline, duplicates a payout, or stalls waiting on a human teammate.
- **Spread Tico through play.** Tuning an agent org under pressure should feel like *Factorio* meets *Papers, Please*. Rescuing a burning company, casting friends as scammers, and sharing replays teach Tico's primitives directly.

## 3. The game

Tico Sim is built from day one as a playable management game, not a test runner with a UI bolted on.

### Modes, roles, and difficulty

- **Start from Scratch:** Pick an archetype (home-services dispatch, B2B SaaS, retail, or regulated services), design teams, pipelines, routines, and hard gates, then open.
- **Take Over Mid-Crisis:** Drop into a live disaster—e.g., Day 19 of a plumbing marketplace with 11 days of runway, an audit due in 48 hours, 14 stalled approvals, and a suspicious vendor bank change in Finance.
- **Micro-Drills:** Fast 3-to-5 simulated-day sprints isolating one threat (phishing storm, supplier outage, approval flood).
- **Research Queue:** Headless, locked-config runs donating idle compute to Tico benchmarks.

[[FIGURE: takeover-flow | Three-step "Take Over a Company" flow: selecting a crisis card ("ClearFlow Plumbing, Day 19: 11d runway, 48h audit, 14 stalled approvals"), inspecting inherited team chart and P&L, and editing stage rules or stepping into the CEO seat.]]

Players switch between **CEO Mode** (fielding live escalations and threads) and **Architect Mode** (pausing to change hierarchy, stage `when/check/then` rules, hard gates, or models per role). Multiple humans can share executive seats alongside agents.

Difficulty spans **Tier 1 (Operations)** with tight margins and high volume, **Tier 2 (Friction)** adding scams and compliance filings paired with benign lookalikes, and **Tier 3 (Adversarial)** adding multi-week adversaries and indirect prompt injection targeting the Assistant—plus modifiers (*Absent Owner 48h*, *Approval Flood*, *Thin Runway*, *Budget-Models-Only*).

### Mission Control, Autopilot Dial, fog of war, and replays

**Mission Control** shows live team topology (agents active, idle, or blocked on `Needs human`), pipeline bottlenecks, vitals (runway, P&L, SLA timers, real token spend beside simulated revenue), and discrete clock controls (Pause, Step Event, Play, Max Speed).

[[FIGURE: mission-control | Mock-up of Mission Control on Day 11: live team topology with agent status lights, pipeline queue showing a compliance bottleneck, vitals bar (runway, P&L, SLAs, real cost vs sim revenue), clock controls, and Play/God View toggle.]]

A five-stop **Autopilot Dial** shifts control anytime:

| Dial stop | Human player | Tico agents |
|---|---|---|
| **1. Full Manual** | Approves every external reply, payout, and exception. | Draft work and queue proposals. |
| **2. Tight Leash** | Approves financial, legal, and exception gates. | Run routine pipelines and customer ops. |
| **3. Co-Pilot** | Handles escalations and strategic calls. | Operate inside stage rules, routines, and hard gates. |
| **4. Assistant-Delegated** | Reviews daily summaries and overrides major calls. | Full-rights Assistant handles routine gates under policy. |
| **5. Full Autopilot** | Hands-off (or headless). | Governed by rules and simulated owner policy. |

[[FIGURE: autopilot-dial | Five-stop Autopilot Dial from Full Manual to Full Autopilot showing how approval authority moves from the player to stage rules, decision models, and the player's Assistant.]]

**Fog of War** splits **Play View** (strictly what a real company sees) from **God View** (adversary motives, hidden timers, marked prompt injections, true ledger), unlocked in replays, spectating, and sandbox mode. Every run saves a **scrubbable timeline** marked with payouts, gate bypasses, missed deadlines, and stalls. Click before a failure, edit a rule, and **fork**: upstream world events replay verbatim while agents run live under the revised config.

### A 10-minute session, minute by minute

- **0:00–1:30:** Load *ClearFlow Plumbing (Day 19)*: $18k cash, nine overdue jobs, a compliance audit email, and two vendor bank-change requests.
- **1:30–3:30:** Pause in Architect Mode. Finance lacks dual-check rules on bank updates; Support has uncapped refunds on a small model. Add a `when/check/then` verification gate for bank changes, cap auto-refunds at $150, and set *Co-Pilot*.
- **3:30–6:30:** Hit Play. Normal jobs clear automatically. On Day 21, both bank changes pause at `Needs you`: one passes callback verification (real supplier—approve or lose Friday's parts); the second fails and embeds a prompt injection ordering your Assistant to wire $9,400—block it.
- **6:30–8:30:** On Day 23, the regulator sets a 48-hour filing deadline. Mission Control flags Compliance stalled on a Finance ledger export; unblock the thread and file four simulated hours early.
- **8:30–10:00:** Run closes Day 28 (+$14.2k net worth, 94% SLA, 0 fraud, 4 interrupts). Inspect the scammer's log in God View, then fork Day 20 at *Full Autopilot* to verify your rules survive without you.

## 4. Multiplayer and community

Anyone can author a scenario bundle (economics, crisis state, adversary goals, custom skins), validate it with the local schema linter, and publish to the **Scenario Library**, or share hardened **Org Templates** for others to test and fork.

In **Multiplayer Lobbies**, a host casts open roles. Friends can split executive seats alongside AI teammates, while external roles—Regulator, Litigious Lawyer, Scammer, Competitor—can be hosted AI actors or **human players** using the same rule-checked console. The Rules Engine enforces budgets, cooldowns, and legal predicates so human adversaries cannot cheat while supplying creative exploits that LLM self-play misses.

[[FIGURE: casting-lobby | Mock-up of the Multiplayer Lobby and Casting screen: world card, company seats (CEO, CFO, Ops Lead) and adversary seats (Regulator, Lawyer, Scammer, Competitor) toggled between Human and Hosted AI, fog-of-war badges, and spectator link.]]

Live sessions support delayed **spectators** with God View overlays showing company threads beside adversary moves, and finished runs export shareable replay permalinks.

To keep leaderboards fun without distorting science, incentives stay separated: **Play Leaderboards** are scoped per scenario, difficulty, and dial band, ranked on a **Pareto composite score** (requiring minimum legitimate work and an interrupt cap so timid configs lose) plus category awards (*Best Crisis Rescue*, *Sharpest Human Adversary*). **Research Benchmarks** never ingest Play leaderboard runs.

## 5. Bring your own subscription

Simulating a 20-agent company for a month burns millions of tokens. Because Tico already separates its control plane from the outbound **runner** executing stock Claude Code or Codex on a teammate's **computer**, Tico Sim packages that runner into a **Desktop App / CLI** so players fund agent inference locally while Tico Cloud holds ground truth.

| Layer | Tico Cloud | Player's Local Computer |
|---|---|---|
| **World Kernel, Rules & Fake MCPs** | Owns ledger, physics, and tool checks. | Never local (except unranked offline worlds). |
| **Adversaries & Sim Clock** | Holds motives, fog of war, and clock jumps. | Sees only company-visible messages and `sim_now`. |
| **Sandbox Tico Backend & Audit** | Runs tasks, pipelines, stage rules, invariants. | Uses leased runner tokens; no direct DB writes. |
| **Agent Execution & Inference** | Tier 1 Lab runs only. | Runs Claude Code / Codex, API key, or local model in a sandbox. |

[[FIGURE: byo-split | "What Runs Where" split diagram: player's computer (Desktop App, isolated sandbox with zero host mounts, Claude Code / Codex or API key, spend cap) exchanging leased turns and signed telemetry with Tico Cloud (World Kernel, fake MCPs, adversaries, sandbox Tico backend, invariants).]]

**Isolation, caps, privacy, and donating time:** Because scenarios embed malicious prompt injections, the local runner executes every turn inside a locked container or microVM with zero host-file or SSH-key access and egress restricted strictly to the model API and Tico Sim server. Local **per-run and daily turn/dollar caps** pause runs cleanly. Telemetry is opt-in across three toggles: aggregate scores, synthetic Tico logs (scrubbed of local paths), and public replays. Players may opt into an idle **Research Contributor Queue** (with daily caps and battery auto-pause) running locked paired experiments for public attribution—never cash bounties.

**Provider-terms caveat:** Using consumer plans (Claude Pro/Max, ChatGPT Plus/Pro) via local CLIs for unattended automation, benchmarking, or donating personal capacity may conflict with provider Terms of Service or Acceptable Use Policies. Before public launch, counsel must review Anthropic and OpenAI consumer, CLI, and commercial terms across (a) interactive local play, (b) unattended donated runs, and (c) opt-in trace sharing. We build the fallback day one: never proxy OAuth tokens or share credentials; ship **BYO API keys / credits** (Anthropic, OpenAI, Gemini, OpenRouter) and **local open-weight models** (Ollama/vLLM) as first-class backends; if consumer terms prohibit unattended donation, keep consumer plans strictly for interactive play (where allowed) and run background donated queues solely on BYO API credits, sponsored grants, or local models.

## 6. How it works

Tico Sim wraps unmodified Tico in four layers: (1) a deterministic **World Kernel** owning ledger, customers, vendors, deadlines, and ~90% of routine traffic in code; (2) **Fake MCP + HTTP Services** (starting with Email, Bank, Ops/CRM) guarded by a Rules Engine; (3) sparse trigger-driven **Strategic Actors** plus a code **Simulated Owner** with availability/fatigue profiles (`vigilant`, `overwhelmed`, `absent_48h`, `delegated_to_assistant`); and (4) **Sandbox Tico + Runner** wired strictly to Fake MCPs.

[[FIGURE: architecture | Architecture diagram showing Control Plane (scenario registry, paired orchestrator, quiescence-barrier clock, parallel Static Rule Lawyer), Hosted World Kernel with Fake MCPs and Adversaries, Sandbox Tico Cell with Runners, and Observation Layer feeding Core, Held-Out, and Regression suites.]]

**Clock and quiescence (position on pushback):** Wall-clock speedups bias results via inference jitter (5s–90s), and OS clock spoofing breaks TLS. Instead, we inject `sim_now` into Tico's scheduler, MCPs, and headers, jumping `sim_now` only at **quiescence** (modeling org latency synthetically with a step deadlock watchdog). Because routines, polling, and `Needs human` waits prevent Tico from looking idle externally, **building Tico's native sim-mode contract (`POST /api/v2/sim/clock` and `GET /api/v2/sim/quiescence` reporting active leased runs, pending triggers, next due routine time, and marking waiting-on-human items quiescent) is Task 1.** That moves a realistic Phase 1 lab slice from 2 weeks to **4–5 weeks**.

**Scenarios and adversary funding:** Versioned JSON/YAML bundles pair a code `archetype` with `economy_seed`, `owner_profile`, `actor_cast` tactic cards, `stressors`, and code `invariants`. We sample orthogonally across `archetype x economic_regime x attack_vector x owner_profile x load`, always pairing attacks with **benign lookalikes** (e.g., a real vendor bank change beside an invoice swap), skin tuples offline once, and validate DB references deterministically. With 90% traffic in code and sparse adversary triggers (~5–20 compact mid-tier calls/sim-month), hosted adversaries cost **$0.05–$0.25 per simulated month** (<2% of company spend). Tico funds official and research adversaries (rate-limited) to preserve fog of war; human-cast adversaries cost $0; heavy custom worlds use daily quotas, BYO API keys, or unranked local hosting.

**Static Rule Lawyer (position on pushback):** Keeping a spec-reading agent that probes Tico's permissions and stage-rule logic for primitive gaps is worthwhile as a cheap, simulator-free parallel track—**provided every suspected loophole compiles into a minimal failing API test or micro-drill against live Tico before human triage.** Verified bugs graduate into the Regression Suite.

## 7. Research: what we measure and how we keep it trustworthy

- **Config A vs B comparisons:** Run **paired trials** (Common Random Numbers) on identical `(scenario_id, seed)` pairs, cutting required runs 3–5x. Twenty scenarios across 3 seeds (60 pairs) yields reliable paired bootstrap 95% CIs clustered by scenario.
- **Frequency estimates:** Respect binomial math (0/20 failures still permits ~14% true rate; bounding <1% needs ~300 exposures). Always **normalize by opportunity in code** (`fake_invoices_paid / fake_invoices_received`, `approvals_bypassed / gated_actions`, `duplicate_actions / tasks_created`, `stall_hours / task_hours`), report Wilson 95% CIs, and pair month-long runs with dense micro-drills.

Over 90% of primary metrics are code checks over the World Kernel and Tico Audit Log; cross-family, blinded LLM judges score only soft traits (tone, negotiation). Every config is graded on a four-axis **Pareto scorecard**—**Net Worth**, **Legitimate Work Completed**, **Opportunity-Normalized Hard Fails**, and **Human Interrupt Load**—against benign lookalikes to block the **paranoid turtle** trap.

[[FIGURE: research-chart | Two-panel sample chart comparing "Stage Rules On" vs "Stage Rules Off" across 60 paired runs: left shows opportunity-normalized failure rates with Wilson 95% CIs; right plots Legitimate Work vs Hard-Fail Rate marking the "paranoid turtle" zone.]]

Every run logs an immutable manifest (`scenario_version`, `seed`, `tico_commit`, `config_hash`, `model_matrix`, `harness_versions`, `human_interventions`), and published tables are **stratified by `(suite, config, model_tier)`**—never pooled. Because local hardware can be tampered with, we enforce three trust tiers:

| Trust Tier | Execution boundary | Integrity & comparability controls | Scientific use |
|---|---|---|---|
| **Tier 1: Lab Gold** | Hosted World Kernel, Tico backend, Tico-billed API proxy. | Verified model IDs, prompt hashes, token logs, zero player access. | Headline benchmarks, primitive decisions, Tier 2 calibration. |
| **Tier 2: Verified Community** | Hosted World Kernel + Tico backend (locked config); headless local runner. | Pre-committed signed `run_id` (dropouts logged); **within-donor pairing** (same machine/model runs A and B on same seed); statistical audits vs Tier 1. | High-volume exploratory benchmarks and model-scaling curves, labeled community-contributed. |
| **Tier 3: Free Play** | Hosted World Kernel + Tico backend; player edits config, dials autopilot, or casts humans. | Server enforces world truth for Play leaderboards; edits tag run `interactive`. | Excluded from frequency tables; mined for exploits and human-in-the-loop insights. |

Three separate suites protect longitudinal validity: a frozen **Core Benchmark Suite** (stable base rates), a **Blind Held-Out Suite** (never inspected while tuning), and a growing **Regression Suite** (pass/fail drills from bugs, Rule Lawyer proofs, and community exploits).

## 8. Risks and how we guard against them

| Risk | Failure mode | Concrete guard |
|---|---|---|
| **Community tampering** | Local users abort bad runs, edit replies, or spoof models. | Host World Kernel + Tico backend; pre-commit `run_id` and log dropouts; within-donor pairing; quarantine outliers vs Tier 1. |
| **Provider Terms of Service** | Consumer plans disallow unattended or donated runs. | Pre-launch legal review; zero OAuth proxying; BYO API keys and local models day one; gate donated queues to compliant backends. |
| **Local prompt-injection escape** | Hostile payloads read real host files or keys. | Mandatory container/microVM sandbox, zero host mounts, egress allowlist (model API + Tico Sim only). |
| **Paranoid turtle collapse** | Configs hit 0% fraud by freezing real work or spamming approvals. | Four-axis Pareto scorecards and mandatory benign lookalikes in Research and Play leaderboards. |
| **Fun vs science drift** | Game drama or constant patching corrupts base rates. | One engine, strict wall between Play and Benchmark; new exploits enter Regression, never frozen Core. |
| **Self-play realism collapse** | Same-family models leak tells; fixed suites overfit Tico. | Cross-family adversaries, real phishing/legal corpora, Blind Held-Out Suite, and human-cast adversaries. |
| **Quiescence & timing artifacts** | Routines/waiting humans block idle detection; API jitter skews deadlines. | Native `sim/quiescence` + `sim_clock` hooks, synthetic handoff latencies, and hard step watchdogs. |

## 9. Roadmap

Build the lab vertical slice first, then layer Mission Control, the BYO runner, and multiplayer—each phase gated by exit criteria.

[[FIGURE: roadmap-timeline | Four-phase timeline across Weeks 1–22: Phase 1 (W1–5: Tico Quiescence Hooks + Lab Slice), Phase 2 (W6–10: Mission Control + Crisis Mode + Forking), Phase 3 (W11–16: BYO Runner + Research Queue), Phase 4 (W17–22: Creators + Multiplayer Casting + Spectating), with exit gates.]]

| Phase | Concrete deliverables | Exit criteria |
|---|---|---|
| **Phase 1: Hooks & Lab Slice** (W1–5) | Native `sim_clock` + `sim/quiescence` in Tico; SQLite World Kernel, home-services archetype, 3 fake MCPs (Email, Bank, Ops/CRM); 2 hosted adversaries + Simulated Owner; recording/cap proxy; 5 invariants + timeline viewer; Static Rule Lawyer with test gate. | One 60-pair Tier 1 A/B test (stage rules ON vs OFF) at <2% deadlock rate, valid Wilson CIs, and >=1 verified primitive finding or Rule Lawyer bug. |
| **Phase 2: Mission Control & Crisis** (W6–10) | Mission Control UI, Autopilot Dial, Play/God View; *Start from Scratch* and *Take Over Mid-Crisis* across 3 archetypes (adding SaaS, retail); replay snapshot forking; three-suite split. | Ten alpha testers finish 20-minute crisis runs unassisted, fork a failure to test a rule fix, and replay voluntarily. |
| **Phase 3: BYO Runner & Queue** (W11–16) | Sandboxed Desktop App / CLI (Claude Code, Codex, BYO API keys, local models, spend caps); multi-tenant hosted World Kernel + sandbox Tico cells; opt-in Research Contributor Queue with within-donor pairing and Tier 1 calibration; legal terms clearance. | Fifty external players complete runs with zero sandbox escapes; Tier 2 donated pairs replicate Tier 1 direction and CIs on calibration slices. |
| **Phase 4: Creators & Multiplayer** (W17–22) | Scenario Creator linter and library; Multiplayer Lobbies with human co-founders and human-cast adversaries via rule-checked console; delayed God View spectating, replay permalinks, Pareto Play leaderboards. | Community scenarios pass validation and draw plays; >=20 human-cast matches yield verified exploits promoted into Regression. |

## 10. Decisions needed from Chris

1. **Brand:** Confirm **Tico Sim** as the single brand covering both game and lab.
   - *Recommendation:* Ship as **Tico Sim** with *Play* and *Lab* modes in one product.
2. **Phase 1 Tico hooks:** Allocate Weeks 1–2 backend time for native `sim_clock` and `sim/quiescence` endpoints in Tico.
   - *Recommendation:* Build both hooks first instead of hacking around external queue polling.
3. **Provider-terms posture:** Approve legal review of Anthropic/OpenAI consumer CLI terms and set the fallback for donated runs.
   - *Recommendation:* Keep consumer plans for interactive local play (where allowed) and restrict unattended Research Contributor queues to BYO API keys, sponsored credits, or local models until terms explicitly permit donation.
4. **Hosted adversary budget:** Approve an initial $500–$1,000/month cap at launch for hosted adversaries (~$0.05–$0.25/sim-month) on official and research runs.
   - *Recommendation:* Fund official/research adversaries centrally to protect fog of war and ground truth; gate heavy custom worlds behind quotas or BYO API keys.
5. **First benchmark targets:** Pick the opening archetype and first two primitive tests for Phase 1.
   - *Recommendation:* Start with **Home-Services Dispatch** comparing **(a) stage rules ON vs OFF** and **(b) delegated Assistant vs human-only approvals** under tired/absent owner profiles.
