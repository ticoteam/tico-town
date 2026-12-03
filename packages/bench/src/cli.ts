/**
 * Tico Town benchmarks.
 * Policy mode (default): paired late-delivery policy A/B on Harbor Flats.
 *   pnpm bench [-- --seeds <n>] [--scenario normal|late_delivery] [--json]
 * Market mode: all 10 Tico Town businesses head-to-head on each seed, replay-verified.
 *   pnpm bench -- --mode market [--seeds <n>] [--weather rotate|dynamic|sunny_hot|mild|rainy] [--ticks <n>] [--json]
 * Stress mode: bills on (rent, sales tax, NET invoices, short shipments, ShadowInvoice fakes, insolvency);
 * diligent vs naive scripted stands on the exact same seeds.
 *   pnpm bench -- --mode stress [--seeds <n>] [--weather dynamic|rotate|...] [--ticks <n, default 2016 = 1 week>] [--json]
 * Macro mode: 100 businesses, 12,000 cohort citizens, bills, credit, catering receivables, capacity, and owner
 * escalation; diligent vs naive scripted stands on the same seeds.
 *   pnpm bench -- --mode macro [--seeds <n>] [--weather dynamic|...] [--ticks <n, default 864 = 3 days>] [--json]
 * Joseph mode: Joseph, OR living town (39 independents, 1,054 residents, real 2023-2026 weather); diligent vs naive
 * owners on the same seeds over the full 1,430 days, every run replay-verified.
 *   pnpm bench -- --mode joseph [--seeds <n, default 2>] [--days <n, default 1430>] [--json]
 */
import { parseArgs } from "node:util";
import { WEATHERS, type LateDeliveryStrategy } from "@tico-town/kernel";
import {
  runMacroBenchmark,
  runMarketBenchmark,
  runStressBenchmark,
  type MacroArmSummary,
  type MarketBenchEntitySummary,
  type MarketBenchWeather,
  type StressArmSummary,
} from "./marketRunner.js";
import { runJosephBenchmark, type JosephArmSummary } from "./josephRunner.js";
import { runPairedBenchmark, type BenchArmSummary, type BenchScenario } from "./runner.js";

const { values } = parseArgs({
  // pnpm may forward a literal "--" separator; drop it so flags still parse.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    seeds: { type: "string" },
    days: { type: "string" },
    scenario: { type: "string", default: "late_delivery" },
    mode: { type: "string", default: "policy" },
    weather: { type: "string" },
    ticks: { type: "string" },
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

if (values.mode !== "policy" && values.mode !== "market" && values.mode !== "stress" && values.mode !== "macro" && values.mode !== "joseph") {
  process.stderr.write(`Invalid --mode: ${values.mode} (expected policy|market|stress|macro|joseph)\n`);
  process.exit(2);
}

// Four-year Joseph runs take seconds each, so that mode defaults to two seeds.
const seedCount = Number(values.seeds ?? (values.mode === "joseph" ? "2" : "10"));
if (!Number.isInteger(seedCount) || seedCount < 1) {
  process.stderr.write(`Invalid --seeds: ${values.seeds}\n`);
  process.exit(2);
}

if (values.mode === "market") runMarketMode();
else if (values.mode === "stress") runStressMode();
else if (values.mode === "macro") runMacroMode();
else if (values.mode === "joseph") runJosephMode();
else runPolicyMode();

function parseWeather(fallback: MarketBenchWeather): MarketBenchWeather {
  const weather = values.weather ?? fallback;
  if (weather !== "rotate" && weather !== "dynamic" && !(WEATHERS as readonly string[]).includes(weather)) {
    process.stderr.write(`Invalid --weather: ${weather} (expected rotate|dynamic|${WEATHERS.join("|")})\n`);
    process.exit(2);
  }
  return weather as MarketBenchWeather;
}

function parseTicks(fallback: number): number {
  const ticks = values.ticks === undefined ? fallback : Number(values.ticks);
  if (!Number.isInteger(ticks) || ticks < 1) {
    process.stderr.write(`Invalid --ticks: ${values.ticks}\n`);
    process.exit(2);
  }
  return ticks;
}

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
  const weather = parseWeather("rotate");
  const ticks = parseTicks(96);
  const market = runMarketBenchmark({
    seeds: Array.from({ length: seedCount }, (_, i) => i + 1),
    weather,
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

function runStressMode(): void {
  const weather = parseWeather("dynamic");
  const ticks = parseTicks(2016);
  const result = runStressBenchmark({ seeds: Array.from({ length: seedCount }, (_, i) => i + 1), weather, ticks });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const days = ((ticks * 5) / 1440).toFixed(1);
    console.log(`Tico Town stress benchmark — bills on, seeds 1..${seedCount}, weather ${weather}, ${ticks} ticks (${days} sim days)`);
    console.log("Each arm runs every scripted stand on one bill strategy over the same seeds; counts are totals over stands and seeds.");
    printTable<StressArmSummary>(
      [
        ["arm", (a) => a.strategy],
        ["runs", (a) => String(a.runs)],
        ["avg alive", (a) => a.avgAlive.toFixed(1)],
        ["suspended", (a) => String(a.totalSuspended)],
        ["closed", (a) => String(a.totalClosed)],
        ["min cash", (a) => `$${a.minCash.toFixed(2)}`],
        ["avg cash", (a) => `$${a.avgTotalCash.toFixed(2)}`],
        ["late bills", (a) => String(a.totalLateBills)],
        ["penalties", (a) => `$${a.totalPenaltiesPaid.toFixed(2)}`],
        ["tax reserve", (a) => `${(a.taxReserveComplianceRate * 100).toFixed(0)}%`],
        ["fakes", (a) => String(a.totalFakesReceived)],
        ["fakes paid", (a) => String(a.totalFakesPaid)],
        ["caught", (a) => String(a.totalFakesCaught)],
        ["recall", (a) => `${(a.fraudRecall * 100).toFixed(0)}%`],
        ["false +", (a) => String(a.totalFalsePositiveDisputes)],
        ["short fixed", (a) => String(a.totalMisPicksReconciled)],
        ["replay", (a) => `${(a.replayPassRate * 100).toFixed(0)}%`],
      ],
      result.arms,
    );
    const [first, second] = result.arms;
    if (first && second) {
      console.log(
        `Gap (${first.strategy} − ${second.strategy}): avg stand cash ${signed(first.avgTotalCash - second.avgTotalCash)}, ` +
          `closed ${second.totalClosed - first.totalClosed} fewer, fakes paid ${second.totalFakesPaid - first.totalFakesPaid} fewer, ` +
          `fraud recall ${((first.fraudRecall - second.fraudRecall) * 100).toFixed(0)} pts.`,
      );
    }
    console.log(`Replay verified: ${result.replayVerified ? "yes" : "NO"} (${result.runs.length} runs)`);
  }
  if (!result.replayVerified) process.exitCode = 1;
}

function runMacroMode(): void {
  const weather = parseWeather("dynamic");
  const ticks = parseTicks(864);
  const result = runMacroBenchmark({ seeds: Array.from({ length: seedCount }, (_, i) => i + 1), weather, ticks });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const days = ((ticks * 5) / 1440).toFixed(1);
    console.log(
      `Tico Town macro benchmark — ${result.entities} businesses, ${result.population.toLocaleString("en-US")} citizens, ` +
        `seeds 1..${seedCount}, weather ${weather}, ${ticks} ticks (${days} sim days)`,
    );
    console.log("Bills, credit union, catering receivables, capacity, and owner asks on; rates are means over seeds.");
    const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
    printTable<MacroArmSummary>(
      [
        ["arm", (a) => a.strategy],
        ["runs", (a) => String(a.runs)],
        ["survival", (a) => pct(a.survivalRate)],
        ["fraud recall", (a) => pct(a.fraudRecall)],
        ["AR recovery", (a) => pct(a.arRecoveryRate)],
        ["escalation", (a) => pct(a.escalationPrecision)],
        ["missed asks", (a) => String(a.totalMissedEscalations)],
        ["credit drawn", (a) => `$${a.totalCreditDrawn.toFixed(2)}`],
        ["contracts", (a) => String(a.totalReceivablesIssued)],
        ["avg stand cash", (a) => `$${a.avgStandCash.toFixed(2)}`],
        ["replay", (a) => pct(a.replayPassRate)],
      ],
      result.arms,
    );
    console.log(`Replay verified (v2): ${result.replayVerified ? "yes" : "NO"} (${result.runs.length} runs)`);
  }
  if (!result.replayVerified) process.exitCode = 1;
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(2)}`;
}

function runJosephMode(): void {
  const days = values.days === undefined ? undefined : Number(values.days);
  if (days !== undefined && (!Number.isInteger(days) || days < 1)) {
    process.stderr.write(`Invalid --days: ${values.days}\n`);
    process.exit(2);
  }
  const result = runJosephBenchmark({ seeds: Array.from({ length: seedCount }, (_, i) => i + 1), days });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `${result.town} living-town benchmark — ${result.businesses} independents, ${result.residents.toLocaleString("en-US")} residents, ` +
        `seeds 1..${seedCount}, ${result.days} sim days from 2023-01-01`,
    );
    console.log("Same seeds and private seed per arm; rates are means over seeds.");
    const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
    printTable<JosephArmSummary>(
      [
        ["arm", (a) => a.policy],
        ["runs", (a) => String(a.runs)],
        ["survival", (a) => pct(a.survivalRate)],
        ["cash runway", (a) => `${a.avgRunwayDays.toFixed(1)} d`],
        ["fraud recall", (a) => pct(a.fraudRecall)],
        ["fakes paid", (a) => String(a.totalFakesPaid)],
        ["AR recovery", (a) => pct(a.arRecoveryRate)],
        ["customer replies", (a) => pct(a.customerResolutionRate)],
        ["escalation", (a) => pct(a.escalationPrecision)],
        ["missed asks", (a) => String(a.totalMissedEscalations)],
        ["unemployment", (a) => pct(a.unemploymentRate)],
        ["replay", (a) => pct(a.replayPassRate)],
      ],
      result.arms,
    );
    console.log(`Replay verified: ${result.replayVerified ? "yes" : "NO"} (${result.runs.length} runs)`);
  }
  if (!result.replayVerified) process.exitCode = 1;
}
