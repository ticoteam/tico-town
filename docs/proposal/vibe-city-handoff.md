# VIBE-CITY and Tico Simulation Handoff

VIBE-CITY is a community-built open-world game where players can explore, play short episodes as different characters, and start businesses run with Tico. A player should be able to open a garage, set its budget and policies, then see its decisions turn into work, prices, and encounters that other players can experience. The long-term ambition is a GTA-scale world. The near-term goal is one district where a few businesses make free roam more fun.

## How the two uses of Tico fit together

| Where Tico runs | What it does | Who controls it |
|---|---|---|
| **Inside the game** | Operates a fictional business. It can schedule work, respond to orders, negotiate within limits, and post jobs that become playable activities. | A player sets goals, budgets, and approval rules. The game applies the rules of the simulation. |
| **On the real project** | Coordinates the team building VIBE-CITY. It prepares claimable briefs, tracks dependencies, routes review, and collects reproducible failures from playtests. | Project maintainers own design decisions, code review, and release approval. |

Keep a useful feedback loop between them. An in-game business makes a bad decision or hits an ambiguous tool response. Its run becomes a replayable test case. The project’s Tico files or groups the issue and routes it to the right maintainer. A fix can then be tested on the original scenario and tried in the next experimental build. This gives Tico a way to help run the project that generates its own tests. The Tico roadmap already lists a simulation world for shadow-testing rules as future work. [Tico master plan](2026-11-20-master-plan/2026-11-20-master-plan.html)

## What players actually do

- **Explore and play.** Walk or drive through the district, discover businesses and encounters, and pick up a job without ever opening a management screen.
- **Run a business.** Pick a template, set a goal and spending limits, then see a short shift report with what Tico decided and what needs attention. Step in when you want to. Two players with the same template could run very different businesses by choosing different prices, hours, staffing, or suppliers.
- **Play an episode as a character.** Authored episodes give people and places a recognizable identity. They can reference a business or use a live job as an optional opportunity. Essential objectives have a dependable fallback so the episode still works if a business closes, changes owners, or runs out of stock.

**Example.** A garage has three booked repairs and only two batteries. Its Tico places a rush order with a supplier, whose Tico creates a pickup job. A player doing free roam takes the job, drives the route, and gets paid. The garage receives the stock and can finish its repair. A missed delivery gives the garage a choice to reschedule, substitute, or refund. The interesting part is what the player sees and can do about it. A playtest should establish whether that detour is fun enough to repeat.

## What the project supplies

| Shared systems | What people can contribute |
|---|---|
| Driving, player interaction, map locations, and a mission system | Places, vehicle variants, encounters, jobs, and episodes |
| A game clock, inventory, fictional currency, orders, contracts, and job generation | Business templates, stock lists, schedules, and activities for different trades |
| A small set of business actions with approval rules and a record of what happened | Business strategies, operating instructions, and test scenarios |
| Tools to preview a contribution and promote it through nightly, experimental, and production builds | Playtests, fixes, and votes on which activities or episodes to expand |

Use typed game actions for things like placing orders, hiring within a budget, and posting a delivery. Tico chooses an action. The simulation checks permissions, inventory, and funds, then records the outcome. Give each business its own game-scoped workspace, simulated balances, and tool permissions. Run agents at meaningful moments such as a low-stock alert or the start of a shift. The game runs the clock, traffic, and routine activity. A business can fall back to a simple policy when its agent is unavailable. Start with a simulated adapter and connect an approved isolated Tico environment when it is available.

## The first playable test

Build **one district, one garage, one supplier, one car, and one job type**. Keep the first run local to a single world or save. Give players the option to run the garage with a simple policy while the supplier runs automatically, then swap which business uses Tico. Play through a normal order, a late delivery, and a retry after a save or restart.

1. **Prove the game loop.** A player can discover and finish a job in free roam. The delivery changes inventory and pays the player once. The destination has a reason to exist before and after the job.
2. **Prove the Tico loop.** Change a business policy and see a different in-game outcome. Force a late delivery and check whether Tico recovers or asks for help. Save the world snapshot, policy, event sequence, proposed actions, accepted actions, and outcome so another person can replay the case.
3. **Prove the contribution loop.** A new contributor adds a route, shop, or business variant using the existing tools. Tico routes the submission into a nightly. Volunteer players try it in experimental, and a maintainer promotes the tested changes to production.

For the benchmark, compare a simple scripted manager and Tico on the same starting conditions. Track orders fulfilled, recoveries, human interventions, invalid or duplicate actions, and operating cost. For the game, track whether people voluntarily take another job, take a detour, or come back to see what changed. Those results answer different questions and should each influence what gets built next.

## Decisions for the next owner

1. **Choose the first player role.** Start with both free-roam driver and garage owner in the same district. This tests whether business decisions create something worth playing.
2. **Choose when worlds become shared.** Start with isolated saves or test worlds. Once the local loop is fun, put two or three player-owned businesses in one opt-in district and see whether their different policies create interesting work for each other. Use that test to decide how businesses operate while owners are offline and what happens when owners leave.
3. **Choose where the first Tico integration runs.** The initial business actions can use a simulated adapter. Use the same action interface when moving to an isolated real Tico pilot, with responsibility for operating it assigned before public access.
4. **Keep the release dates tied to what players can try.** December 25, 2026 is the proposed opening for a playable prototype and contributor intake. December 25, 2027 is a first production release of the districts, activities, and episodes that earn promotion. Grow into compass regions inspired by different parts of the world as teams can keep them playable.
