/**
 * Tico Town benchmarks.
 * Policy mode (default): paired late-delivery policy A/B on Harbor Flats.
 *   pnpm bench [-- --seeds <n>] [--scenario normal|late_delivery] [--json]
 * Market mode: all 10 Tico Town businesses head-to-head on each seed, replay-verified.
 *   pnpm bench -- --mode market [--seeds <n>] [--weather rotate|sunny_hot|mild|rainy] [--ticks <n>] [--json]
 */
import { parseArgs } from "node:util";
import { WEATHERS, type LateDeliveryStrategy } from "@tico-town/kernel";
import { runMarketBenchmark, type MarketBenchEntitySummary, type MarketBenchWeather } from "./marketRunner.js";
import { runPairedBenchmark, type BenchArmSummary, type BenchScenario } from "./runner.js";

const { values } = parseArgs({
  // pnpm may forward a literal "--" separator; drop it so flags still parse.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seeds: { type: "string", default: "10" },
    scenario: { type: "string", default: "late_delivery" },
    mode: { type: "string", default: "policy" },
    weather: { type: "string", default: "rotate" },
    ticks: { type: "string", default: "96" },
    json: { type: "boolean", default: false },
  },
});

function printTable<T>(columns: Array<[string, (row: T) => string]>, rows: T[]): void {
  const cells = [columns.map(([title]) => title), ...rows.map((row) => columns.map(([, cell]) => cell(row)))];
  const widths = columns.map((_, i) => Math.max(...cells.map((r) => r[i].length)));
  const format = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd();
  console.log(format(cells[0]));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of cells.slice(1)) console.log(format(row));
}

if (values.mode !== "policy" && values.mode !== "market") {
  process.stderr.write(`Invalid --mode: ${values.mode} (expected policy|market)\n`);
  process.exit(2);
}

const seedCount = Number(values.seeds);
if (!Number.isInteger(seedCount) || seedCount < 1) {
  process.stderr.write(`Invalid --seeds: ${values.seeds}\n`);
  process.exit(2);
}

if (values.mode === "market") runMarketMode();
else runPolicyMode();

function runPolicyMode(): void {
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
    console.log(`Harbor Flats paired benchmark — scenario ${scenario}, seeds 1..${seedCount} (counts are totals)`);
    printTable(columns, result.arms);
    console.log(`Replay verified: ${result.replayVerified ? "yes" : "NO"} (${result.runs.length} runs)`);
  }

  if (!result.replayVerified) process.exitCode = 1;
}

function runMarketMode(): void {
  const weather = values.weather;
  if (weather !== "rotate" && !(WEATHERS as readonly string[]).includes(weather)) {
    process.stderr.write(`Invalid --weather: ${weather} (expected rotate|${WEATHERS.join("|")})\n`);
    process.exit(2);
  }
  const ticks = Number(values.ticks);
  if (!Number.isInteger(ticks) || ticks < 1) {
    process.stderr.write(`Invalid --ticks: ${values.ticks}\n`);
    process.exit(2);
  }
  const market = runMarketBenchmark({
    seeds: Array.from({ length: seedCount }, (_, i) => i + 1),
    weather: weather as MarketBenchWeather,
    ticks,
  });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(market, null, 2)}\n`);
  } else {
    console.log(`Tico Town market benchmark — ${market.leaderboard.length} businesses, seeds 1..${seedCount}, weather ${weather}, ${ticks} ticks`);
    printTable<MarketBenchEntitySummary>(
      [
        ["#", (e) => String(e.rank)],
        ["entity", (e) => e.entityId],
        ["type", (e) => e.type],
        ["wins", (e) => String(e.wins)],
        ["avg profit", (e) => `$${e.avgNetProfit.toFixed(2)}`],
        ["revenue", (e) => `$${e.totalRevenue.toFixed(2)}`],
        ["spend", (e) => `$${e.totalSpend.toFixed(2)}`],
        ["spoiled", (e) => String(e.spoilageCount)],
        ["stockouts", (e) => String(e.stockoutCount)],
        ["deliveries", (e) => String(e.deliveriesCompleted)],
        ["avg rep", (e) => e.avgReputation.toFixed(1)],
      ],
      market.leaderboard,
    );
    console.log(`Replay verified: ${market.replayVerified ? "yes" : "NO"} (${market.runs.length} runs)`);
  }
  if (!market.replayVerified) process.exitCode = 1;
}
