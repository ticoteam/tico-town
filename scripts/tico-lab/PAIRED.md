# Matched Tico Town experiments

Compare two teams starting from one saved county, then replay a third run with the diligent script in charge. Each side runs its own county. Shoppers and businesses interact within a county, so compare team totals and individual shops together. Run the servers, replays, tests and browser on private cloud compute. The controller needs POSIX and Python 3.11 or later.

## Start two copies of one town

Build the repository on the cloud host using the locked dependencies. From the root, choose an empty private directory and create one new checkpoint. Use the same file for both instances. These examples use a single cloud host with loopback-only ports.

```sh
umask 077
export LAB="$(mktemp -d)" TOWN_REPO="$PWD"
mkdir "$LAB/left" "$LAB/right" "$LAB/report" "$LAB/report/data"
node scripts/tico-lab/fork.mjs "$LAB/start.json" 195 19 - stress_week 198 \
  cheyenne-cafe old-towns-cafe
start_lab_town() {
  node packages/mcp-server/dist/httpCli.js --town wallowa-county-or \
    --host 127.0.0.1 --port "$2" --replay-in "$LAB/start.json" \
    --replay-out "$LAB/$1/round.json" --checkpoint-days 1 \
    --tokens-out "$LAB/$1/tokens" --web-dir apps/web/dist \
    > "$LAB/$1/server.log" 2>&1 &
}
start_lab_town left 18987
start_lab_town right 18988
```

The seed sets public conditions. Each fork draws a fresh private seed. A prior replay path instead of `-` reuses its private seed for a deliberately matched study. Never publish that file. Wait for both servers to finish warming up. Verify each returns the expected day at minute zero on `/health`.

| Study | Start index | Public seed | Scenario and event index | Businesses |
| --- | ---: | ---: | --- | --- |
| Winter cash and rent | 330 | 7 | stress_week 333 | cheyenne-cafe, old-towns-cafe |
| Festival supply and service | 195 | 19 | stress_week 198 | cheyenne-cafe, old-towns-cafe |
| Summer accommodation | 179 | 43 | normal 182 | indian-lodge-motel, bronze-antler-bed-and-breakfast |
| Winter accommodation | 330 | 43 | normal 333 | indian-lodge-motel, bronze-antler-bed-and-breakfast |
| Retail coordination | 180 | 83 | stress_week 182 | mt-joseph-family-foods, joseph-hardware-inc |
| Patio season | 196 | 73 | normal 201 | la-laguna-family-mexican-restaurant, embers-brewhouse |

The event index has no scheduled stress effect in normal mode. The table gives starting recipes. Use the original private checkpoints for identical replays.

## Connect the two adapters

The example town adapter runs on the same cloud host as the servers.

```sh
cat > "$LAB/town" <<'SH'
#!/bin/sh
set -eu
case "$1" in
  left) port=18987 ;;
  right) port=18988 ;;
  *) exit 2 ;;
esac
export TOWN_DATA="$LAB/$1" TOWN_URL="http://127.0.0.1:$port"
exec python3 "$TOWN_REPO/scripts/tico-lab/review_controller.py"
SH
chmod 700 "$LAB/town"
```

The second adapter is the authorized Tico CLI with a fixed profile. It passes through arguments and standard input. Set `HUB` to that CLI and `PROFILE` to the lab profile in the controller environment.

```sh
cat > "$LAB/hub" <<'SH'
#!/bin/sh
set -eu
exec "$HUB" --profile "$PROFILE" "$@"
SH
chmod 700 "$LAB/hub"
cp scripts/tico-lab/trial.example.json "$LAB/trial.json"
```

Replace the example's paths, machine labels and payer. Use a new private receipts directory and a unique trial name. Assign dedicated, private, simulation-only Tico workers named `town-review-01`, `town-review-02` and so on. Each needs Codex with `gpt-6.2-sol`, the selected user's subscription, cloud placement, no fallback and no real operational responsibilities. Give these seats no external integrations. Use distinct seats across overlapping runs.

Turn off scheduled updates on each dedicated lab bot at provisioning, before enabling the worker. For example, run `"$HUB" --profile "$PROFILE" update settings town-review-01 --every-hours 0`. Repeat for every worker on the roster. A new bot with the usual weekly cadence can be due immediately. Private threads alone do not stop Tico's built-in update routine. Check for work already queued and use only dedicated bots with restricted read and write access. The preflight reads this setting and stops if it cannot confirm that scheduled updates are off. It never changes bot settings.

## Choose the comparison

The first and second entries in a roster control different businesses in snapshot order. Subsequent pairs repeat that order with different portfolios. A roster of two means one generalist per shop. Six splits management and customers, invoices and staffing, stock and claims. Twelve separates all six jobs. Owner rosters have one reviewer per shop. Use `a`, `b`, `both` or `neither` for each switch.

| Switch | What it changes |
| --- | --- |
| `reviewed` | A named owner answers private invoice requests. Unanswered ones follow the town timeout. |
| `demand` | Operators see lost demand and waste alongside sales. |
| `restock` | With demand enabled, show an optional order quantity based on lead time, trucks, events and cash. |
| `records` | Link business records and issuer directories to bills for both operators and owners. |
| `serviceRecords` | With records enabled, include utility, permit and inspection registers. |
| `ownerServiceRecords` | Override the service-record selection for owners only. |
| `reviewDue` | After mandatory requests, send up to two unreviewed routine bills due at the next opening. Requires a reviewer. |
| `handoff` | Deliver the previous shift's private notes to the other operators of that business. Counts measure delivery. They cannot establish comprehension. |
| `pricing` | Allow the staffing and pricing role to change the price index. Promotions remain a separate action. |

Change one factor at a time. Keep the goal, roster shape, calendar, records and all other switches equal. Repeat on additional seeds and reverse assignments before generalizing. These experiments measure independent agent decisions. Only replay of accepted game events is deterministic.

## Run and recover

```sh
python3 scripts/tico-lab/paired.py "$LAB/trial.json" --inspect
```

With `send` false the command inspects only. Inspect verifies the current payer and model assignment, availability, fallback and cloud placement. Check available subscription capacity, per-seat budgets and the rest of the cluster before setting `send` to true. Each operator receives one turn per shift. Owners receive a turn only when they have pending requests. The end index is exclusive. Cadence is measured in wall seconds between scheduled starts. Delays can bunch later shifts. A fresh trial name and directory give each role its own private thread. Resumed shifts reuse it.

```sh
python3 -u scripts/tico-lab/paired.py "$LAB/trial.json"
```

Decisions arrive at midnight. The controller validates each response and applies legal actions under the correct business identity. It then sends requests, advances one simulated hour for review, verifies invoice identity, price and remaining payroll reserve, and advances both counties to the next opening. The next-day deadline matters because a midnight sweep can add a fee. With records enabled, the owner sees the contracted supplier for wholesale orders. The operator’s spending cap indicates when an owner must make the decision. Owners can check the fee rate, minimum and repeat period on overdue bills. The controller skips a previously denied request if the evidence, quote and ability to pay remain unchanged. A small bill paid at review can remain below the threshold for mandatory approval.

Create a file called `pause` in the receipt directory to stop before the next shift. To resume, remove just that marker and run the same command. The receipt directory is locked during execution and bound to the trial settings. A new controller may adjust cadence or timeout. Existing sent and reply receipts are reused. A lost read can retry once. If a write may have succeeded without a local receipt, reconcile the private service, replay, town batch and actual clock before proceeding. Never submit the batch again by hand. An incomplete batch can require a fresh fork. Keep the server alive across a shift because the private handoff feed is held in memory.

## Evaluate and share

```sh
node scripts/tico-lab/compare.mjs --pair "$LAB/left/round.json" "$LAB/right/round.json" \
  > "$LAB/report/data/trial-measured.json"
python3 scripts/tico-lab/measure.py "$LAB/trial.json" > "$LAB/report/data/trial-load.json"
cat > "$LAB/report/trials.json" <<'JSON'
[{"name":"trial","title":"Summer service records","a":"Service records","b":"Basic records",
  "subtitle":"Which shops kept service running?",
  "note":"The teams started from the same town. Only one group saw utility, permit and inspection records."}]
JSON
python3 scripts/tico-lab/report.py "$LAB/report"
python3 scripts/tico-lab/report_walk.py "$LAB/report/index.html"
```

The last step uses Playwright Chromium on the cloud host. Share `index.html`, `outcomes.csv` and `cloud-load.csv` after reviewing the labels. Each row in the cloud CSV groups turns by role, session type or active lab runs at start. Sum just one dimension to avoid counting the same turns three times. Durations use milliseconds. Add an optional `loadNote` to a trial entry to explain an incident such as a budget hold in the dashboard. The comparison checks matching clocks, daily hashes and final replay state. The report cross-checks invoice counts, timing summaries and per-day arrears. It includes simulated company names and run times. Keep raw replays, service logs, credentials, controller settings, receipts, prompts and role replies out of the report. Private messages are never required to read it.

Inspect activity on the next opening before interpreting sales or shortages. Closed businesses can record very little lost demand. A long delay before claim suggests checking Tico placement and budget holds. A long active turn suggests inspecting the workload. Neither timing alone proves a cause.

For the live browser walk set `TOWN_DATA` and `TOWN_URL` to one private server and run `live_walk.py`. After the first shift, `TOWN_HANDOFF=1` or `0` checks the team panel on a three-operator business. The invoice, due-date and restock walks change game state and need separate, disposable forks. Run `node scripts/tico-lab/verify-long.mjs` to inspect long-run functionality alongside the regular performance gates.

At the end, verify every assigned worker is idle with an empty queue, restore any test-only budget overrides, retire the temporary workers and stop the lab servers. Leave unrelated workloads and original checkpoints untouched.

## Compare order buffers without a subscription

The two commands below run four seven-day weeks from the same checkpoint. The first uses zero, one and two days of extra stock. The second uses the event calendar. Both use the same automatic payment caps and disable automatic reorders. They check each purchase against its quote and replay each finished run.

```sh
node scripts/tico-lab/restock_sweep.mjs "$LAB/start.json" > "$LAB/fixed.json"
node scripts/tico-lab/restock_sweep.mjs "$LAB/start.json" --calendar > "$LAB/calendar.json"
python3 - "$LAB" <<'DRILL'
import json, sys
from pathlib import Path
folder = Path(sys.argv[1])
weeks = [item for name in ("fixed", "calendar")
         for item in json.loads((folder / f"{name}.json").read_text())]
data = [dict(fork="summer", days=7, outcomes=weeks)]
(folder / "report/data/sweeps.json").write_text(json.dumps(data))
DRILL
python3 scripts/tico-lab/report.py "$LAB/report"
```

Use a fresh checkpoint at the relevant season. The festival comparison in the December report started on day index 206. Keep the `fork` name descriptive and combine studies in the array to compare them in one dashboard. The optional section appears after the cloud load panel.
