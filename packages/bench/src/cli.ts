/**
 * Paired late-delivery policy benchmark.
 * Usage: pnpm bench [-- --seeds <n>] [--scenario normal|late_delivery] [--json]
 */
import { parseArgs } from "node:util";
import type { LateDeliveryStrategy } from "@tico-town/kernel";
import { runPairedBenchmark, type BenchArmSummary, type BenchScenario } from "./runner.js";

const { values } = parseArgs({
  // pnpm may forward a literal "--" separator; drop it so flags still parse.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seeds: { type: "string", default: "10" },
    scenario: { type: "string", default: "late_delivery" },
    json: { type: "boolean", default: false },
  },
});

const seedCount = Number(values.seeds);
if (!Number.isInteger(seedCount) || seedCount < 1) {
  process.stderr.write(`Invalid --seeds: ${values.seeds}\n`);
  process.exit(2);
}
if (values.scenario !== "normal" && values.scenario !== "late_delivery") {
  process.stderr.write(`Invalid --scenario: ${values.scenario} (expected normal|late_delivery)\n`);
  process.exit(2);
}
const scenario: BenchScenario = values.scenario;

const strategies: LateDeliveryStrategy[] = ["reschedule", "refund", "escalate"];
const result = runPairedBenchmark({
  seeds: Array.from({ length: seedCount }, (_, i) => i + 1),
  scenario,
  arms: strategies.map((strategy) => ({ name: strategy, policy: { lateDeliveryStrategy: strategy } })),
});

if (values.json) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  const columns: Array<[string, (a: BenchArmSummary) => string]> = [
    ["arm", (a) => a.arm],
    ["runs", (a) => String(a.runs)],
    ["completed", (a) => String(a.repairsCompleted)],
    ["rescheduled", (a) => String(a.repairsRescheduled)],
    ["refunded", (a) => String(a.repairsRefunded)],
    ["escalated", (a) => String(a.humanEscalations)],
    ["delivered", (a) => String(a.ordersDelivered)],
    ["blocked", (a) => String(a.invalidActionsBlocked)],
    ["avg cash", (a) => `$${a.avgGarageCash.toFixed(2)}`],
    ["avg spend", (a) => `$${a.avgOperatingSpend.toFixed(2)}`],
    ["avg ms", (a) => a.avgDecisionLatencyMs.toFixed(1)],
    ["replay", (a) => `${(a.replayPassRate * 100).toFixed(0)}%`],
  ];
  const rows = [columns.map(([title]) => title), ...result.arms.map((arm) => columns.map(([, cell]) => cell(arm)))];
  const widths = columns.map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  const format = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd();

  console.log(`Harbor Flats paired benchmark — scenario ${scenario}, seeds 1..${seedCount} (counts are totals)`);
  console.log(format(rows[0]));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows.slice(1)) console.log(format(row));
  console.log(`Replay verified: ${result.replayVerified ? "yes" : "NO"} (${result.runs.length} runs)`);
}

if (!result.replayVerified) process.exitCode = 1;
