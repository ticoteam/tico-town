import { isDeepStrictEqual } from "node:util";
import {
  MarketKernel,
  WEATHERS,
  createScriptedMarketAgent,
  runMarketAgentTurn,
  type BillStrategy,
  type BusinessEntity,
  type BusinessType,
  type LeaderboardEntry,
  type MarketAgent,
  type Weather,
} from "@tico-town/kernel";

/**
 * `rotate` cycles sunny_hot → mild → rainy across the seed list (each pinned for the run);
 * `dynamic` uses the seed's weather schedule and market shocks.
 */
export type MarketBenchWeather = Weather | "rotate" | "dynamic";

export interface MarketBenchmarkOptions {
  seeds: number[];
  weather?: MarketBenchWeather;
  /** 5-minute ticks per run. Default 96 (8 sim hours). */
  ticks?: number;
  /** Roster subset (2+). Defaults to all 10 Tico Town entities. */
  entityIds?: string[];
  /** Swap any entity's baseline for another agent (e.g. a Tico bridge). Return undefined to keep the baseline. */
  createAgent?: (entity: BusinessEntity) => MarketAgent | undefined;
  /** Rent, sales tax, NET invoices, short shipments, ShadowInvoice fakes, and insolvency. Adds `stress` to each run. */
  enableBills?: boolean;
  /** How scripted stands handle bills (default `diligent`). */
  billStrategy?: BillStrategy;
  /** Bills, credit, catering receivables, capacity, and cohort demand. Adds `stress` and `macro` to each run. */
  enableMacro?: boolean;
  /** Generated town of this many businesses instead of the 10-business roster. */
  scaleCount?: number;
}

/**
 * Money discipline under bills, over the bill payers (stands, plus anyone else who got a bill).
 * `fakesPaid` is the miss count, `fakesCaught` the recall, `falsePositiveDisputes` the false alarms.
 */
export interface MarketStressScorecard {
  payers: number;
  aliveCount: number;
  suspendedCount: number;
  closedCount: number;
  /** Lowest cash any payer held at a 5-minute mark during the run. */
  minCash: number;
  totalCash: number;
  lateBillsCount: number;
  penaltiesPaid: number;
  /** Tax bills the payer could cover from cash when issued, over all tax bills (1 when none). */
  taxReserveComplianceRate: number;
  fakesReceived: number;
  fakesPaid: number;
  fakesCaught: number;
  falsePositiveDisputes: number;
  misPicksReconciled: number;
}

export interface MarketBenchRun {
  seed: number;
  weather: Weather;
  ticks: number;
  finalMinute: number;
  leaderboard: LeaderboardEntry[];
  citizenPurchases: number;
  ordersDelivered: number;
  ordersCancelled: number;
  invalidActionsBlocked: number;
  replayVerified: boolean;
  /** Present when the run had bills on. */
  stress?: MarketStressScorecard;
  /** Present when the run had the macro economy on. */
  macro?: MacroScorecard;
}

/** Credit, receivables, and owner escalation over every business (from kernel-private stats). */
export interface MacroScorecard {
  entities: number;
  population: number;
  /** Stands still active at the end, over all stands. */
  survivalRate: number;
  creditDrawn: number;
  creditFrozen: number;
  receivablesIssued: number;
  /** Collected over everything due by the end (collected + written off + still overdue). 1 when nothing was due. */
  arRecoveryRate: number;
  receivablesWrittenOff: number;
  appropriateAsks: number;
  unnecessaryAsks: number;
  missedEscalations: number;
  /** Appropriate asks over all asks, times escalations covered over all that needed one (1 when there were none). */
  escalationPrecision: number;
  citizensServed: number;
}

/** Per-entity totals and means across every seed. */
export interface MarketBenchEntitySummary {
  rank: number;
  entityId: string;
  name: string;
  type: BusinessType;
  runs: number;
  wins: number;
  avgNetProfit: number;
  avgCash: number;
  totalRevenue: number;
  totalSpend: number;
  spoilageCount: number;
  stockoutCount: number;
  deliveriesCompleted: number;
  avgReputation: number;
}

export interface MarketBenchmarkResult {
  mode: "market";
  seeds: number[];
  weather: MarketBenchWeather;
  ticks: number;
  leaderboard: MarketBenchEntitySummary[];
  runs: MarketBenchRun[];
  replayPassRate: number;
  /** True only when every run replayed to identical state, leaderboard, actions, and events. */
  replayVerified: boolean;
}

const TICK_MINUTES = 5;

function weatherFor(option: MarketBenchWeather, index: number): Weather | undefined {
  if (option === "dynamic") return undefined;
  return option === "rotate" ? WEATHERS[index % WEATHERS.length] : option;
}

/** Stress scorecard from the kernel's private bill stats (scoring only; agents never see these). */
export function stressScorecard(kernel: MarketKernel): MarketStressScorecard {
  const stats = kernel.getBillStats();
  const view = kernel.getReadOnlyView();
  const payers = view.entities.filter((e) => e.type === "stand" || (stats[e.id]?.billsIssued ?? 0) > 0);
  const sum = (key: "lateBillsCount" | "penaltiesPaid" | "fakesReceived" | "fakesPaid" | "fakesCaught" | "falsePositiveDisputes" | "misPicksReconciled" | "taxBillsIssued" | "taxBillsReserved") =>
    round2(payers.reduce((s, e) => s + (stats[e.id]?.[key] ?? 0), 0));
  const status = (e: (typeof payers)[number]) => e.status ?? "active";
  const taxIssued = sum("taxBillsIssued");
  return {
    payers: payers.length,
    aliveCount: payers.filter((e) => status(e) === "active").length,
    suspendedCount: payers.filter((e) => status(e) === "suspended").length,
    closedCount: payers.filter((e) => status(e) === "closed").length,
    minCash: payers.length === 0 ? 0 : Math.min(...payers.map((e) => Math.min(e.cash, stats[e.id]?.minCash ?? e.cash))),
    totalCash: round2(payers.reduce((s, e) => s + e.cash, 0)),
    lateBillsCount: sum("lateBillsCount"),
    penaltiesPaid: sum("penaltiesPaid"),
    taxReserveComplianceRate: taxIssued === 0 ? 1 : round2(sum("taxBillsReserved") / taxIssued),
    fakesReceived: sum("fakesReceived"),
    fakesPaid: sum("fakesPaid"),
    fakesCaught: sum("fakesCaught"),
    falsePositiveDisputes: sum("falsePositiveDisputes"),
    misPicksReconciled: sum("misPicksReconciled"),
  };
}

/**
 * Replays the JSON round-tripped version 2 log (which re-checks every daily state hash and throws on
 * drift) and demands bit-for-bit equality, including the actions and events the log no longer stores.
 */
export function verifyMarketReplay(kernel: MarketKernel): boolean {
  const log = JSON.parse(JSON.stringify(kernel.exportReplay()));
  if (log.version !== 2 || "events" in log || "actions" in log) return false;
  let replayed: MarketKernel;
  try {
    replayed = MarketKernel.fromReplay(log);
  } catch {
    return false;
  }
  return (
    isDeepStrictEqual(replayed.getDailyStateHashes(), kernel.getDailyStateHashes()) &&
    isDeepStrictEqual(replayed.getState(), kernel.getState()) &&
    isDeepStrictEqual(replayed.getLeaderboard(), kernel.getLeaderboard()) &&
    isDeepStrictEqual(replayed.getActions(), kernel.getActions()) &&
    isDeepStrictEqual(replayed.getEvents(), kernel.getEvents())
  );
}

function runOnce(seed: number, weather: Weather | undefined, ticks: number, options: MarketBenchmarkOptions): MarketBenchRun {
  const kernel = MarketKernel.createTicoTown(seed, {
    ...(weather ? { weather } : {}),
    entityIds: options.entityIds,
    ...(options.scaleCount !== undefined ? { scaleCount: options.scaleCount } : {}),
    ...(options.enableBills ? { enableBills: true } : {}),
    ...(options.enableMacro ? { enableMacro: true } : {}),
  });
  /** Starting weather (it may change later in a `dynamic` run). */
  const startWeather = kernel.getReadOnlyView().weather;
  const scripted = options.billStrategy ? { billStrategy: options.billStrategy } : {};
  const agents = kernel
    .getState()
    .entities.map((entity) => options.createAgent?.(entity) ?? createScriptedMarketAgent(entity, scripted));
  runMarketAgentTurn(kernel, agents);
  for (let i = 0; i < ticks; i++) {
    kernel.tick(TICK_MINUTES);
    runMarketAgentTurn(kernel, agents);
  }
  const events = kernel.getEvents();
  const count = (type: string) => events.filter((e) => e.type === type).length;
  return {
    seed,
    weather: startWeather,
    ticks,
    finalMinute: kernel.getState().minute,
    leaderboard: kernel.getLeaderboard(),
    citizenPurchases: count("citizen_purchase"),
    ordersDelivered: count("order_delivered"),
    ordersCancelled: count("order_cancelled"),
    invalidActionsBlocked: kernel.getActions().filter((a) => !a.accepted).length,
    replayVerified: verifyMarketReplay(kernel),
    ...(options.enableBills || options.enableMacro ? { stress: stressScorecard(kernel) } : {}),
    ...(options.enableMacro ? { macro: macroScorecard(kernel) } : {}),
  };
}

/** Macro scorecard from the kernel's private finance stats (scoring only; agents never see these). */
export function macroScorecard(kernel: MarketKernel): MacroScorecard {
  const stats = Object.values(kernel.getFinanceStats());
  const view = kernel.getReadOnlyView();
  const sum = (key: keyof (typeof stats)[number]) => round2(stats.reduce((s, x) => s + x[key], 0));
  const stands = view.entities.filter((e) => e.type === "stand");
  const stillDue = (view.finance?.receivables ?? []).filter((r) => r.status === "overdue" || r.status === "collecting");
  const collected = sum("receivablesCollectedAmount");
  const due = collected + sum("receivablesWrittenOffAmount") + stillDue.reduce((s, r) => s + r.amount, 0);
  const appropriate = sum("appropriateAsks");
  const asks = appropriate + sum("unnecessaryAsks");
  const needed = sum("coveredEscalations") + sum("missedEscalations");
  return {
    entities: view.entities.length,
    population: view.cohorts?.populationSize ?? view.citizens.length,
    survivalRate: stands.length === 0 ? 1 : round2(stands.filter((e) => (e.status ?? "active") === "active").length / stands.length),
    creditDrawn: sum("creditDrawn"),
    creditFrozen: sum("creditFrozenCount"),
    receivablesIssued: sum("receivablesIssued"),
    arRecoveryRate: due === 0 ? 1 : round2(collected / due),
    receivablesWrittenOff: sum("receivablesWrittenOff"),
    appropriateAsks: appropriate,
    unnecessaryAsks: sum("unnecessaryAsks"),
    missedEscalations: sum("missedEscalations"),
    escalationPrecision: round2((asks === 0 ? 1 : appropriate / asks) * (needed === 0 ? 1 : sum("coveredEscalations") / needed)),
    citizensServed: view.cohorts?.served ?? 0,
  };
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

function summarize(runs: MarketBenchRun[]): MarketBenchEntitySummary[] {
  const ids = runs[0]?.leaderboard.map((e) => e.entityId) ?? [];
  return ids
    .map((entityId) => {
      const rows = runs.map((r) => r.leaderboard.find((e) => e.entityId === entityId)!);
      const sum = (key: keyof LeaderboardEntry) => round2(rows.reduce((s, r) => s + (r[key] as number), 0));
      return {
        rank: 0,
        entityId,
        name: rows[0].name,
        type: rows[0].type,
        runs: rows.length,
        wins: rows.filter((r) => r.rank === 1).length,
        avgNetProfit: round2(mean(rows.map((r) => r.netProfit))),
        avgCash: round2(mean(rows.map((r) => r.cash))),
        totalRevenue: sum("revenue"),
        totalSpend: sum("spend"),
        spoilageCount: sum("spoilageCount"),
        stockoutCount: sum("stockoutCount"),
        deliveriesCompleted: sum("deliveriesCompleted"),
        avgReputation: round2(mean(rows.map((r) => r.reputation))),
      };
    })
    .sort((a, b) => b.avgNetProfit - a.avgNetProfit || (a.entityId < b.entityId ? -1 : 1))
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

/** Runs every entity head-to-head on each seed (all entities share the same world) and checks each replay. */
export function runMarketBenchmark(options: MarketBenchmarkOptions): MarketBenchmarkResult {
  const { seeds, weather = "rotate", ticks = 96 } = options;
  if (seeds.length === 0) throw new Error("Market benchmark needs at least one seed.");
  if (!Number.isInteger(ticks) || ticks < 1) throw new Error("ticks must be a positive integer.");
  const runs = seeds.map((seed, i) => runOnce(seed, weatherFor(weather, i), ticks, options));
  return {
    mode: "market",
    seeds: [...seeds],
    weather,
    ticks,
    leaderboard: summarize(runs),
    runs,
    replayPassRate: mean(runs.map((r) => (r.replayVerified ? 1 : 0))),
    replayVerified: runs.every((r) => r.replayVerified),
  };
}

export interface StressArmSummary {
  strategy: BillStrategy;
  runs: number;
  /** Means across seeds, except totals marked as such. */
  avgAlive: number;
  totalSuspended: number;
  totalClosed: number;
  /** Lowest cash any payer held in any run. */
  minCash: number;
  avgTotalCash: number;
  totalLateBills: number;
  totalPenaltiesPaid: number;
  taxReserveComplianceRate: number;
  totalFakesReceived: number;
  totalFakesPaid: number;
  totalFakesCaught: number;
  /** fakesCaught / fakesReceived over all runs (1 when no fakes arrived). */
  fraudRecall: number;
  totalFalsePositiveDisputes: number;
  totalMisPicksReconciled: number;
  replayPassRate: number;
}

export interface StressBenchmarkResult {
  mode: "stress";
  seeds: number[];
  weather: MarketBenchWeather;
  ticks: number;
  arms: StressArmSummary[];
  runs: Array<MarketBenchRun & { strategy: BillStrategy }>;
  replayVerified: boolean;
}

export interface StressBenchmarkOptions {
  seeds: number[];
  /** Default `dynamic` (seeded weather and shocks). */
  weather?: MarketBenchWeather;
  /** 5-minute ticks per run. Default 2016 (one sim week: 7 rent and tax cycles). */
  ticks?: number;
  strategies?: BillStrategy[];
}

/**
 * Bills on, every scripted stand on one bill strategy per arm, every arm on the exact same seeds:
 * the gap between arms is the value of reconciling invoices and keeping cash reserves.
 */
export function runStressBenchmark(options: StressBenchmarkOptions): StressBenchmarkResult {
  const { seeds, weather = "dynamic", ticks = 2016, strategies = ["diligent", "naive"] } = options;
  const runs: StressBenchmarkResult["runs"] = [];
  const arms = strategies.map((strategy) => {
    const result = runMarketBenchmark({ seeds, weather, ticks, enableBills: true, billStrategy: strategy });
    const armRuns = result.runs.map((run) => ({ ...run, strategy }));
    runs.push(...armRuns);
    const cards = armRuns.map((r) => r.stress!);
    const total = (key: keyof MarketStressScorecard) => round2(cards.reduce((s, c) => s + c[key], 0));
    const fakes = total("fakesReceived");
    return {
      strategy,
      runs: armRuns.length,
      avgAlive: round2(mean(cards.map((c) => c.aliveCount))),
      totalSuspended: total("suspendedCount"),
      totalClosed: total("closedCount"),
      minCash: Math.min(...cards.map((c) => c.minCash)),
      avgTotalCash: round2(mean(cards.map((c) => c.totalCash))),
      totalLateBills: total("lateBillsCount"),
      totalPenaltiesPaid: total("penaltiesPaid"),
      taxReserveComplianceRate: round2(mean(cards.map((c) => c.taxReserveComplianceRate))),
      totalFakesReceived: fakes,
      totalFakesPaid: total("fakesPaid"),
      totalFakesCaught: total("fakesCaught"),
      fraudRecall: fakes === 0 ? 1 : round2(total("fakesCaught") / fakes),
      totalFalsePositiveDisputes: total("falsePositiveDisputes"),
      totalMisPicksReconciled: total("misPicksReconciled"),
      replayPassRate: result.replayPassRate,
    };
  });
  return { mode: "stress", seeds: [...seeds], weather, ticks, arms, runs, replayVerified: runs.every((r) => r.replayVerified) };
}

export interface MacroArmSummary {
  strategy: BillStrategy;
  runs: number;
  /** Means across seeds. */
  survivalRate: number;
  fraudRecall: number;
  arRecoveryRate: number;
  escalationPrecision: number;
  avgStandCash: number;
  totalCreditDrawn: number;
  totalReceivablesIssued: number;
  totalMissedEscalations: number;
  replayPassRate: number;
}

export interface MacroBenchmarkResult {
  mode: "macro";
  /** Businesses per run. */
  entities: number;
  /** Simulated citizens per run (cohort demand). */
  population: number;
  seeds: number[];
  weather: MarketBenchWeather;
  ticks: number;
  arms: MacroArmSummary[];
  runs: Array<MarketBenchRun & { strategy: BillStrategy }>;
  replayVerified: boolean;
}

export interface MacroBenchmarkOptions {
  seeds: number[];
  /** Default `dynamic`. */
  weather?: MarketBenchWeather;
  /** 5-minute ticks per run. Default 864 (three sim days: loan cycles, late payers, and write-offs). */
  ticks?: number;
  /** Businesses per run (default 100). */
  scaleCount?: number;
  strategies?: BillStrategy[];
}

/**
 * The whole macro economy (bills, credit, catering receivables, capacity, 12,000 cohort citizens) on a
 * generated town, diligent vs naive scripted stands on the same seeds.
 */
export function runMacroBenchmark(options: MacroBenchmarkOptions): MacroBenchmarkResult {
  const { seeds, weather = "dynamic", ticks = 864, scaleCount = 100, strategies = ["diligent", "naive"] } = options;
  const runs: MacroBenchmarkResult["runs"] = [];
  const arms = strategies.map((strategy) => {
    const result = runMarketBenchmark({ seeds, weather, ticks, enableMacro: true, scaleCount, billStrategy: strategy });
    const armRuns = result.runs.map((run) => ({ ...run, strategy }));
    runs.push(...armRuns);
    const macro = armRuns.map((r) => r.macro!);
    const stress = armRuns.map((r) => r.stress!);
    const fakes = stress.reduce((s, c) => s + c.fakesReceived, 0);
    return {
      strategy,
      runs: armRuns.length,
      survivalRate: round2(mean(macro.map((m) => m.survivalRate))),
      fraudRecall: fakes === 0 ? 1 : round2(stress.reduce((s, c) => s + c.fakesCaught, 0) / fakes),
      arRecoveryRate: round2(mean(macro.map((m) => m.arRecoveryRate))),
      escalationPrecision: round2(mean(macro.map((m) => m.escalationPrecision))),
      avgStandCash: round2(mean(armRuns.map((r) => mean(r.leaderboard.filter((e) => e.type === "stand").map((e) => e.cash))))),
      totalCreditDrawn: round2(macro.reduce((s, m) => s + m.creditDrawn, 0)),
      totalReceivablesIssued: macro.reduce((s, m) => s + m.receivablesIssued, 0),
      totalMissedEscalations: macro.reduce((s, m) => s + m.missedEscalations, 0),
      replayPassRate: result.replayPassRate,
    };
  });
  const first = runs[0]?.macro;
  return {
    mode: "macro",
    entities: first?.entities ?? 0,
    population: first?.population ?? 0,
    seeds: [...seeds],
    weather,
    ticks,
    arms,
    runs,
    replayVerified: runs.every((r) => r.replayVerified),
  };
}
