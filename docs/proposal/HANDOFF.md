# Tico Town: handoff

This is the status as of Nov 30, 2026. Tico Town has moved into its public repository `ticoteam/tico-town` with TypeScript + top-down web view confirmed as the Phase 1 stack. No game code exists yet.

## What it is

Tico Town is one simulator with three uses:

1. **Lab.** A new way to simulate businesses with Tico, and a benchmark ("Tico Bench").
2. **Build.** A test of whether Tico can manage a very large open-source project. Tico runs the project that builds the game.
3. **Play.** A fun sandbox, part The Sims and part GTA. Players can be anyone: citizen, owner, landlord, inspector, scammer.

Chris's latest framing (Nov 23): the goal is **lots of realistic complexity** for simulating and improving Tico, and for learning how agents run real business scenarios. Both **headless** and **with-UI** modes should be options. He also wants **cheap or free models** to power parts of it for testing.

## Files

| File | What |
|---|---|
| `index.html` | **The plan.** A visual spec with 17 sections. Start here. |
| `sources/tico-sim-proposal.html`, `sources/tico-sim-handoff.md`, `sources/plan.md`, `sources/astra-ideas.md` | Copies of the Tico Sim proposal (originally in the `vending-bench` worktree, `reports/2026-11-20-tico-sim/`) |
| `../2026-11-23-vibe-city-tico-simulation-handoff.md` | The original VIBE-CITY handoff (garage, supplier and delivery job; Dec 25 dates) |

## Settled

- **Name: Tico Town** (Chris picked it Nov 23, because "Vibe City" is taken). Benchmark releases are called "Tico Bench YYYY.N", and "Tico Sim" is retired. Trademark and domain checks haven't been done yet.
- **Genre:** a Sims-plus-GTA sandbox. Citizens have needs (money, food, home, health, friends, fun, status, ambition), and those needs create demand. Twelve systems each create business scenarios for Tico: supply, labor, rent, loans, taxes and permits, courts, crime, reputation, competition, weather and events, insurance, and media.
- **Architecture:** one headless, event-sourced city kernel.
  - Agents and players act only through typed, rule-checked actions, exposed as MCP tools.
  - Tico runs unmodified, plus two sim hooks: `sim_clock` and `quiescence`.
  - About 90% of the city is code. Agents wake only at meaningful moments, and a simple policy takes over when an agent isn't available.
- **Three modes** run on the same kernel and save file:
  - Headless: CLI, API and CI, with thousands of runs in parallel.
  - A top-down **web view** first. It also works as the replay viewer, and the in-game phone is Tico's real web UI.
  - A 3D client later, only if the web view is fun.
- **Three clocks:**
  - Game time, for single-player saves.
  - A fixed tick, for shared districts.
  - The quiet clock, for the Lab. It advances only when all orgs are idle.
- **Model tiers:**

  | Tier | What it powers |
  |---|---|
  | 0 · Code | Citizens |
  | 1 · Local | Qwen3.5-9B, Gemma 4, Phi-4-mini, LFM2.5 |
  | 2 · Free hosted | OpenRouter `:free` models such as Nemotron 3 Ultra and Gemma 4 31B. Rate-limited, may train on prompts, fiction only, never lab-gold results. |
  | 3 · Cheap | Haiku 5.5, GPT-6 Luna, GLM 5.2, used for outsiders and caretakers |
  | 4 · Under test | The Tico config being measured |

  Every model reply is recorded keyed by its input, so replays cost $0. CI uses a scripted fake model. The model names and prices are a snapshot from aggregator sites as of Nov 23. **Check live IDs before wiring anything in.**
- **Lab rules** (carried over from Tico Sim):
  - Paired A/B runs on the same seeds.
  - Failures counted per opportunity.
  - Every attack is paired with a legitimate lookalike.
  - A 4-axis business scorecard.
  - Trust tiers.
  - The city is a *scenario factory*: checkpoints go tagged → candidate → calibrated → released or held-out → retired.
- **Build lens:** the project pipeline runs Idea → Spec ✓ → Build → Playtest → Nightly → Experimental → Production ✓. A person signs off only at the two ✓ steps. Each district or contract has an owner agent.
- **Three separate scorecards:** fun, Tico-runs-a-business, and Tico-runs-the-project. Never merge them into one number.
- **Roadmap:**
  1. First playable, Dec 25, 2026: headless kernel plus web view of Harbor Flats, with one garage, one supplier and one job type.
  2. Lab, Jan–Feb 2027: the sim hooks, outsiders, and 60 paired runs.
  3. Shared district, Mar–Apr.
  4. Living benchmark plus episodes, May–Aug.
  5. Production, Dec 25, 2027.

## Waiting on Chris

Decisions 2–7 are in section 17 of `index.html`, each with a recommendation:

1. ~~Name~~ (decided: Tico Town).
2. Stack: a headless TypeScript kernel plus a top-down web view first, with Godot 3D later.
3. The Dec 25 playable doesn't wait on the sim hooks. The hooks become a Tico Product ticket now.
4. Legal review of provider terms before phase 3. Idle and caretaker runs use API credits or local models.
5. A hosted budget cap of $1,000/month through phase 3.
6. First questions to answer:
   - Stage rules on vs off.
   - Assistant-approved vs human-only, each with tired and absent owners.
   - Build: does cycle time stay flat from 10 to 60 contributors?
7. Model tiers as listed above.

## Suggested next steps

1. Ask Chris whether to commit and push this folder plus the VIBE-CITY handoff, then open a PR. He prefers that nothing stays local-only.
2. Get answers to decisions 2–7. Ask only where there's real disagreement, and bring a recommendation.
3. If he says go, then:
   - File the `sim_clock` + `quiescence` hooks as a Tico Product ticket.
   - Spec phase 1, the Dec 25 first playable.
   - Verify the free and cheap model IDs live.
   - Run a trademark and domain check on "Tico Town".
4. Possible additions to the page:
   - A citizen needs → demand → business-task flow diagram.
   - A per-system catalogue of scenario templates.
   - A cost-per-simulated-day estimate built from real model prices.

## Page conventions

- Visual first, few words. Use Chris's vocabulary: "agents", not "bots".
- No eyebrow headers when adding new sections.
- The world, characters, art and names stay original. GTA and The Sims are genre references only.
- The page builds on the old Tico Sim CSS tokens and supports dark mode. It was checked at 1200 px and 390 px wide.
- Edits were made with Python string replacement from a script file. Inline heredocs containing `>` get blocked by the `dcg` hook.
- To check the layout, screenshot the page with headless Chrome:
  `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=out.png --window-size=1200,12000 file://…/index.html`.
  For phone width, load the page in an iframe 390 px wide, because headless Chrome has a minimum window width.
