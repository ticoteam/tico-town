# Tico Town lab

See [Matched Tico Town experiments](PAIRED.md) for paired cloud shifts, owner reviews, private team handoffs, recovery and the interactive comparison report.

This lab separates three questions.

* Can operators keep a business open through a supply shock?
* Can Tico route simultaneous decisions, preserve subscriptions and keep the right case in each conversation?
* Can an owner find a warning, inspect the business and check what their operators did?

Use a disposable, private cloud host for the simulator, replays, browser and build. The heavy work in the December run used EC2. A separate Tico cluster ran subscription-backed Sol workers. No model key is needed. Keep the controller, its state directory and the Tico CLI on trusted infrastructure. Never share the state directory, snapshots, receipt files or raw replay.

## Scripted comparisons

Use Node 22 or newer and pnpm 10.28.0 from the repository root. Install the locked dependencies and run `pnpm build`. Each command below advances a fresh town, reruns the recorded timeline and writes a JSON summary. Expect the county runs to take some time.

```sh
umask 077
mkdir -p /tmp/town-results
for seed in 7 19 83; do
  for scenario in startup summer disruption winter; do
    for policy in diligent naive unattended; do
      node scripts/tico-lab/compare.mjs --scenario "$scenario" "$seed" "$policy" > "/tmp/town-results/$scenario-$seed-$policy.json"
    done
  done
done
```

| Scenario | First day index | Days | Stress week starts |
| --- | ---: | ---: | ---: |
| startup | 0 | 31 | none |
| summer | 195 | 30 | none |
| disruption | 195 | 30 | 195 |
| winter | 330 | 38 | 333 |

Each policy takes over the same twelve businesses after the warmup. Others keep the diligent script. Unattended means an external controller receives no turns. Verify that the three runs for each seed and scenario have identical `fork` and initial cash values. Count closures, suspensions, revenue, late bills and customer outcomes alongside cash. The scenarios use deterministic test seeds. Use a fresh, undisclosed private seed in an evaluated agent round.

## One live shift

Use a new directory outside the checkout for every game. Start the server on the cloud host. Only the controller should hold the credentials it creates. For a split deployment use private networking.

```sh
umask 077
export TOWN_DATA="$(mktemp -d)"
export TOWN_URL=http://127.0.0.1:18987
node packages/mcp-server/dist/httpCli.js --town wallowa-county-or \
  --host 127.0.0.1 --port 18987 --seed 7 --start-day 330 --policy-mode scoped \
  --scenario stress_week --scenario-start-day 333 \
  --mcp-businesses cheyenne-cafe,old-towns-cafe --tokens-out "$TOWN_DATA/tokens" \
  --replay-out "$TOWN_DATA/round.json" --checkpoint-days 1 --web-dir apps/web/dist
```

In a second shell set the same `TOWN_DATA` and `TOWN_URL`. Use Python 3.11+. The following example expects existing private simulation-only agents named `town-sol-01` through `town-sol-12`. Set `HUB` to an executable wrapper for Tico's scripts/hub, `PROFILE` to the authorized lab profile, `PERSON` to the subscription owner in the form `human:slug`, and `MACHINE` to a permitted cloud runner label. Repeat `--machine` for each permitted label. The dry run checks the selected model, harness, subscription assignment, fallback, availability and placement.

Turn off scheduled updates on each dedicated lab bot at provisioning, before enabling the worker. For example, run `"$HUB" --profile "$PROFILE" update settings town-sol-01 --every-hours 0`. Repeat for every worker on the roster. A new bot with the usual weekly cadence can be due immediately. Private threads alone do not stop Tico's built-in update routine. Check for work already queued and use only dedicated bots with restricted read and write access. The preflight reads this setting and stops if it cannot confirm that scheduled updates are off. It never changes bot settings.

```sh
umask 077
cd scripts/tico-lab
printf '%s\n' '{"op":"snapshot"}' | python3 controller.py > "$TOWN_DATA/snapshot.json"
set -- --hub "$HUB" --profile "$PROFILE" --person "$PERSON" --machine "$MACHINE" \
  --seats 12 --goal 'Preserve payroll and prepare for a four-day absence.' --days 4
python3 dispatch.py "$@" < "$TOWN_DATA/snapshot.json"
```

The next commands send real Tico DMs, consume the selected subscription and apply the decisions inside the simulation. Check shared cluster capacity before each dispatch. Use a different receipts directory for each shift. Allow one controller per town.

```sh
python3 dispatch.py "$@" --send --receipts "$TOWN_DATA/receipts-330" \
  < "$TOWN_DATA/snapshot.json" > "$TOWN_DATA/actions.json" &&
  python3 controller.py < "$TOWN_DATA/actions.json"
```

The controller checks the simulated day, seat, business and allowed tool list before the first mutation. The game enforces spending limits and argument rules. A rejected command can coexist with accepted commands in a batch. If interrupted, inspect the private receipts and replay before any new submission. The controller blocks a second batch for the same day. It cannot roll back already-applied actions. If all sends finished and only reply collection timed out, repeat the dispatch command using `--resume` in place of `--send` with the same snapshot and receipts directory. This polls existing conversations without posting. The default reply timeout is 600 seconds. Advance only after inspecting the results.

```sh
printf '%s\n' '{"op":"tick","day":330,"days":4}' | python3 controller.py
```

Repeat with a fresh snapshot. Two seats yield one generalist per café, six yield three roles per café and twelve yield six roles per café. The December run used day indices 330, 333, 334, 335, 336, 337, 339, 342, 346, 350, 357 and 364, ending at 368. The operator brief and receipt checks evolved during that run. Repeating it with the latest code starts with all improvements enabled.

For a verified same-time comparison after the last checkpoint, run from the repository root.

```sh
node scripts/tico-lab/compare.mjs "$TOWN_DATA/round.json" > "$TOWN_DATA/compare.json"
```

This expects one handoff from scripted to external control after the warmup. The reference keeps the scripted policy and follows the same clock steps. Differences include effects on other businesses, daily scripted actions and intervals between agent shifts. Use the batch receipts to distinguish successful actions from attempts.

## Focused tests

* `python3 -m unittest discover -s scripts/tico-lab` exercises seat allocation, case scoring, subscription checks and receipt validation without network access.
* `live_walk.py` needs Playwright for Python and Chromium. Run inside the cloud environment with the same state directory. It opens both cafés and checks tab state, review links, owner switching, clear-on-disconnect and reconnection at 390 and 1366 pixels.
* `drills.case(wave, seat)` creates one self-contained rule and a case identifier. Give the operator only the returned `text`. Pass the private case and raw reply to `drills.score`. An eight-wave run with seats 1–12 covers six topics, balanced on either side of each decision boundary. The live test grouped all eight cases for each seat into a single turn. To repeat that format, create `job = drills.group(seat)`, send only `job["text"]`, and run `drills.grade(job, raw_reply)`. The grader checks every ID and answer in order. Keep these probes separate from the game.
* `hub_load.py` is for a disposable Tico server with no enrolled workers. Use an empty data volume and a team name beginning with `Town Lab`. Run inside the server container. The default is twelve waves, rotating 2, 6 and 12 clients. The December run set `WAVES=90 DELAY=54`. The script creates synthetic agents and conversations. It stops on failure and emits one NDJSON timing record per wave. Dispose of the isolated server after collecting results.
* `town.py` is an optional single-business MCP client. Its sibling file `town-url` must contain the trusted private MCP endpoint. Supply only the matching business's `TOWN_MCP_TOKEN` in the environment. It is independent of the multi-agent controller.

### Closing a shift after a timeout

Pick a response deadline before an experiment. Record the difference between time waiting for subscription capacity, time leased before harness startup and time generating a response. Treat a lease as a worker reservation. The agent may still be waiting to start.

If the deadline passes and some seats have no result, a controller may close the shift with just the verified turns. Check for an incomplete dispatch first. The controller requires explicit missing seats, validates the original role assignments and blocks any subsequent attempts for that simulated day. This example matches the deadline used in the December run. Only use it when seats 6, 10 and 12 are the missing responders.

```python
import json
from pathlib import Path

folder = Path("receipts-350")
seats = range(1, 13)
missing = [6, 10, 12]
assert all((folder / f"send-{i}.json").exists() for i in seats)
assert [i for i in seats if not (folder / f"result-{i}.json").exists()] == missing
turns = [json.loads((folder / f"result-{i}.json").read_text())["turn"] for i in seats if i not in missing]
print(json.dumps(dict(op="partial", day=350, seats=12, missing=missing, turns=turns)))
```

Pass this JSON to `controller.py` in the trusted environment. Retain late replies only for timing analysis. Let queued work drain before reusing those agents. If the plan is saturated, keep the remaining shifts under their standing policies and record the absence of new decisions.

## Isolating a standing policy

Keep a private copy of a checkpoint immediately before a review. If both externally managed businesses already have standing policies, fork five independently verified runs. In the recorded experiment this was the start of day index 350, before the nine replies were applied.

```sh
for rule in keep off buffer pay buffer-pay; do
  node scripts/tico-lab/compare.mjs --absence "$TOWN_DATA/at-350.json" 18 "$rule" > "$TOWN_DATA/absence-$rule.json"
done
```

All five experience 18 days without fresh decisions. The first preserves the installed settings. The second switches off automatic orders. The third orders below 45% of capacity toward 75%. These three keep the existing payment settings. The last two variants set recurring and verified wholesale payment caps to $2,500 and $7,500, paired respectively with the original and higher reorder settings. The scoped approval rules continue to apply. Check the final operating status and revenue as well as the count of shortages.
