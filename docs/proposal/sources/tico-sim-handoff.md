# Tico Sim: handoff

Status as of Nov 23, 2026. This is an idea and proposal stage; no code exists yet. Branch `mchusma/vending-bench`. Everything in this folder is **untracked and uncommitted**.

## What it is
**Tico Sim** is a game and research lab in one. People run simulated companies made of real Tico agent orgs, on their own AI subscription or API credits. Every run also measures how Tico's core primitives behave: stage rules, approvals, Assistant delegation, org shape and model choices. In short, "how often does X happen?"

It started from Andon Labs' **Vending-Bench**, an LLM agent running a simulated vending business with score = net worth. That simulator is closed, so we can't run Tico on it. We'd build our own.

## Files in this folder
| File | What it is |
|---|---|
| `tico-sim-proposal.html` | **The proposal**: a visual spec with mock-ups, state machines, architecture, roadmap and decisions. Start here. |
| `plan.md` | Full proposal text by Gemini 4 Neon (the source the HTML was condensed from) |
| `astra-ideas.md` | GPT-6.2 Astra's game-design ideas ("The Friday Shift", 9 mechanics, run state machine) |
| `neon-first-opinion.txt` | Neon's first architecture opinion |
| `review-neon.md`, `review-astra.md` | Both reviewed the HTML: "agree with changes". All 12 fixes are applied. |
| `brief.md`, `astra-brief.md` | Prompts used, to rerun or extend |

## Settled (consensus of Claude, Neon and Astra)
- **Code owns the truth.** A deterministic world kernel (event-sourced ledger, customers, laws, deadlines, demand) runs ~90% of traffic. LLMs play only the outsiders (scammer, regulator, lawyer, competitor) and act only through rule-checked tools.
- **Tico runs unmodified** against fake MCP services (Email, Bank, Ops/CRM first), plus **two new Tico hooks**: `sim_clock` injection and a `quiescence` endpoint. Something blocked on a human counts as quiet.
- **Quiet clock (lab).** Simulated time jumps to the next event only when Tico is quiet, never on real API latency. Org slowness is modeled as a set delay. Don't spoof the OS clock (it breaks TLS).
- **Simulated owner** with fatigue modes: vigilant, overwhelmed, absent_48h, delegated_to_assistant.
- **Measurement:**
  - Paired A/B runs on the same seeds.
  - Failures counted per opportunity (fake invoices paid ÷ fake invoices received, etc.).
  - A 4-axis scorecard: net worth, legitimate work, hard fails per opportunity, human interrupts. This guards against the "paranoid turtle", a config that's safe only because it does nothing.
  - Every attack paired with a legitimate lookalike.
  - Rare failures (<1%) need ~300 exposures, which is what micro-drills are for.
- **Separate suites:** frozen core benchmark, blind held-out, and regression (bugs, exploits, rule-lawyer proofs). Results are stratified by suite, config and model, never pooled.
- **Trust tiers:**
  - *Lab gold*: everything hosted, through our proxy.
  - *Verified community*: hosted world and Tico, local runner, pre-committed run IDs, same donor runs both A and B.
  - *Free play*: never feeds frequency tables.
- **Bring your own subscription.** Agent thinking runs in a sandbox on the player's machine. The world, adversaries and scoring stay on our server. Never proxy or pool anyone's sign-in.
- **Rule lawyer stays as a side track.** It reads Tico's specs and probes for logic gaps, but a finding counts only if it compiles into a failing test.
- **No global profit leaderboard** (Astra). Leaderboards are scoped per scenario and Pareto-guarded (Neon).
- **Game feel:**
  - Astra's human-scale "shift" framing: a 20-minute shift, then rewind and compare receipts.
  - Mission Control screen with a Play/God view toggle; Play view must never give away the scam.
  - 5-notch autopilot dial (Manual → Autopilot).
  - First prototypes: **The Handover**, **The Lunch Break**, **Understudy**.

## Roadmap (in the proposal)
1. **Weeks 1–5: Lab slice.**
   - Sim hooks in Tico; home-services world, 14 days; email, bank and ops services.
   - Scammer, tough customer and simulated owner; cap proxy, 5 invariants, timeline, rule lawyer.
   - Exit: 60 paired runs of stage rules on vs off, under 2% deadlocks, one real finding.
2. **Weeks 6–10: Playable.** Mission Control, take-over, forks.
3. **Weeks 11–16: Bring your own subscription.** Desktop runner, donation queue, terms review.
4. **Weeks 17–22: Community.** Scenario creator, casting, spectating.

## Decisions waiting on Chris (recommendations in the HTML)
1. Name: Tico Sim, with Play and Lab inside one product.
2. Build the two sim hooks in Tico first. This makes Phase 1 4–5 weeks, not 2.
3. Legal review of provider terms (CLI play, donated runs, trace sharing). Until it clears, consumer subscriptions are for interactive play only, and donated or idle runs use API keys, credits or local models.
4. Hosted-adversary budget: $500–1,000/month cap. Estimated cost is $0.05–0.25 per simulated month.
5. First research questions: stage rules on vs off, and Assistant-approved vs human-only, each with tired and absent owners.

## Discussed after the proposal (NOT yet in the HTML)
**Persistent idle world.** Chris liked this; it would be a second mode next to shifts.
- **Shape:**
  - A shared, always-on economy in server-sized regions, with persistent entities: small businesses, large firms, regulator, bank, investor, local news, house-run scammers.
  - Players **adopt an entity**, run it or let it idle on a budget ("10% of my subscription this week"), then leave it with a handover note.
- **Lifecycle:** an unowned entity drops to caretaker mode (code-driven owner + cheap model). It can go bankrupt or be acquired, and new firms spawn into the gap.
- **Play:**
  - Check-ins via a "while you were away" digest.
  - Players play roles adversarially against each other, always through rule-checked tools.
  - **Real data as weather:** macro data (rates, inflation, sector indexes; e.g. FRED) and real news turned into fictional events. No real company names or people.
- **Consequences:**
  - The persistent world needs a **fixed tick clock** (e.g. 1 simulated day per real hour) with per-entity turn budgets; the lab keeps the quiet clock.
  - **Seasons** reset each region every 8–12 weeks.
  - Idle play is exactly the unattended automation consumer terms may restrict, so it probably needs API credits or local models.

**Living benchmark from an evolving world.** The live world is a **scenario factory**, not the benchmark:
1. **Harvest checkpoints.** Everything is event-sourced. Auto-tag interesting moments (near-misses, cash swings, crises, regulator actions) and keep a fixed share of random boring ones to avoid selection bias.
2. **"Who does better from here."** Drop candidate configs into the same seat at a checkpoint.
   - Short horizons (3–14 days): replay the other entities' moves exactly as logged.
   - Longer horizons: "ghost" actors seeded from each player's logged behavior.
3. **Calibrate.** Run fixed reference configs (weak, default, strong). Keep checkpoints where they disagree (item-response-theory style) and balance across role × industry × failure type.
4. **Versioned suites.**
   - Frozen seasonal release (e.g. "Tico Bench 2027.1"), keeping ~20% anchor checkpoints from the previous release for cross-version comparability.
   - Live suite from the last 30 days.
   - Held-out and regression suites.
5. **Pin the engine version per checkpoint.** Keep old engines runnable.
6. **Live-world ratings.** Elo or Bradley-Terry over interactions, used only to **scout** configs for lab tests. Report base rates per season.

Loop: world → harvest → calibrate → release → Tico fix → deploy to house entities → the world shows whether it held up.

## Suggested next steps
1. Chris answers the 5 decisions, plus whether the persistent world and living benchmark go into the proposal. If yes, add sections with an entity lifecycle state machine (founded → owned → idle → caretaker → bankrupt/acquired → respawn), a weekly-budget mock-up, and the harvest→release pipeline with a checkpoint state machine (tagged → candidate → calibrated → released/held-out → retired). `plan-max` fits this.
2. If go: spec the Tico sim hooks (`sim_clock`, `quiescence`) as a normal Tico Product ticket. That's the critical-path engineering.
3. Commit this folder on a branch and open a PR in this repo if Chris wants it kept.

## How to resume the multi-model loop
- Orca agents: `orca agent launch --agent antigravity --model gemini-4-neon-xhigh --prompt "..."` (Neon writes text) and `orca agent launch --agent codex --model gpt-6.2-astra --effort high --prompt "..."` (Astra writes game ideas).
- Orca can't read Antigravity transcripts, so ask agents to write to a file in this folder (that's how `plan.md` and the reviews were produced).
- Claude owns figures and mock-ups. Chris asked for a visual spec with few words.
