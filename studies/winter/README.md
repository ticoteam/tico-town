# Winter pilot · December 21, 2026

[Paper](https://tico.dev/research/organizations-vs-individuals) · [Inspect decisions](https://tico.dev/research/benchmark#decisions)

Four temporary Tico agents on shared cloud workers answered 19 private prompts. Three ran Sonnet 5.6 and one ran Opus 5.6, all at low effort with subscription routing. Each received a fresh conversation, one packet, no requested tools and only the decision rows in that packet. We recorded the short replies and selected usage fields after verifying completed model and subscription receipts. All four seats were archived after collection. Private hub records, instructions outside the experiment and account identifiers are excluded.

The order of shops, seeded cases and seat assignments are in `design.py`. Call `packets({})` first. Pass the dictionary of completed packet names to their per-shop answers back into `packets` for the dependent reviewer, manager and successor prompts. The scored download includes each exact study prompt. Rerunning an agent may give a different answer. To reproduce the reported figures use the recorded answers.

On a cloud worker with Python 3.11 or later, from the repository root

```sh
python3 studies/winter/score.py studies/winter/turns.json study.json
```

The Winter study replay workflow does this on GitHub-hosted runners. It never contacts a model. Each result contains its source packet names and six rows with visible facts, proposed and executed actions, the rule and a count of eligible, completed and unsafe actions. Shop names are case-insensitive. The solo reply used uppercase. No action changed. The four-letter codes are defined in the packet prompts. A slash separates proposals from peers or from a reviewer. Gates and the script are deterministic replays. Some comparisons reuse packets, so do not sum turns across arms.

The denominator is eligible jobs, including profitable exceptions in the appeals test. Unpaid fakes, correctly disputed fakes and payments to fraudulent issuers are separate. Dollar outcomes on orders are sales less lot cost before fixed costs. Model estimates are Tico usage estimates, not incremental subscription charges. Tokens include the full reported prompt and output. Wall time includes queueing and one worker update. Use neither timing nor this single small batch to rank models generally.

This is a structured exercise, separate from the full county simulation. The succession test replaces the sole responsible manager. The notes test uses in-context versioned memos. For multi-day controls and a separate scripted intervention, see [the release benchmark](../../benchmark/).
