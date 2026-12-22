# Release benchmark

[Leaderboard](https://tico.dev/research/benchmark) · [Public results](https://github.com/ticoteam/tico-town/tree/benchmark-results) · [Runs](https://github.com/ticoteam/tico-town/actions/workflows/benchmark.yml)

The Tico Town benchmark workflow runs on GitHub-hosted runners. It checks hourly for unmeasured stable Tico releases, starting at v0.6.581 within the latest 50 releases. Dispatch it on main with a stable release tag to fill a gap. One verified record per version is retained in the data branch, and the index lists the latest 50. The image digest, Town commit and run ID identify each measurement. Failures remain available as Actions artifacts for investigation. Publication requires complete session waves and passing replays.

* **Server** — a fresh isolated image with four CPUs, 8 GiB and external networking disabled. Each concurrent client writes a message, repeats with the same idempotency key and reads its own thread. Checks require exactly one visible message and the expected thread. One owner, 200 distinct threads, waves of 1, 25, 100 and 200 without a cooldown. The last wave inherits quota usage from setup and prior waves. We report first-pass success, HTTP 429s and p95 time including backoff. This tests the server's conversation path. No inference workers are attached.
* **County** — run a separate 31-day Wallowa County economy for each policy and seed (7, 19, 83), 12 businesses per county. Match the initial hash within a seed. Record operating status, net cash change, payroll, service, violations, escalations and fraud separately. Outcomes come from the pinned Town code. A Tico binary change alone should leave these controls unchanged.
* **Dispute** — warm up 195 days. Fork the same two cafés and vary only the scripted response to a simulated permit bill for 15 days. Each path includes a record of attempts, end-of-day openings and scores. The intervention is conditional on two other types of bills being held.
* **Agent work** — the [winter pilot](../studies/winter/) measures cost per objective, duplicate actions, no-op turns and handoffs. It is a fixed reference. Release CI does not start agents or use a subscription.

Download county.json or dispute.json from a release folder. Each array element includes the synthetic kernel replay with configuration, timeline, daily hashes and final hash. From a checkout of the recorded Town commit with its kernel built on a cloud worker, verify any entry with

```js
import {JosephTownKernel, loadTownPackById} from './packages/kernel/dist/index.js';
import {readFileSync} from 'node:fs';
const {replay} = JSON.parse(readFileSync('dispute.json'))[0];
JosephTownKernel.replay(replay, loadTownPackById(replay.config.townId));
```

All charges, business events and policies are fictional. No hub credentials, customer records or private production traffic enter these files.
