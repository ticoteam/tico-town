import { isDeepStrictEqual } from "node:util";
import {
  MarketKernel,
  WEATHERS,
  createScriptedMarketAgent,
  runMarketAgentTurn,
  type BusinessEntity,
  type BusinessType,
  type LeaderboardEntry,
  type MarketAgent,
  type Weather,
} from "@tico-town/kernel";

/** `rotate` cycles sunny_hot → mild → rainy across the seed list. */
export type MarketBenchWeather = Weather | "rotate";

export interface MarketBenchmarkOptions {
  seeds: number[];
  weather?: MarketBenchWeather;
  /** 5-minute ticks per run. Default 96 (8 sim hours). */
  ticks?: number;
  /** Roster subset (2+). Defaults to all 10 Tico Town entities. */
  entityIds?: string[];
  /** Swap any entity's baseline for another agent (e.g. a Tico bridge). Return undefined to keep the baseline. */
  createAgent?: (entity: BusinessEntity) => MarketAgent | undefined;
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

function weatherFor(option: MarketBenchWeather, index: number): Weather {
  return option === "rotate" ? WEATHERS[index % WEATHERS.length] : option;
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

function runOnce(seed: number, weather: Weather, ticks: number, options: MarketBenchmarkOptions): MarketBenchRun {
  const kernel = MarketKernel.createTicoTown(seed, { weather, entityIds: options.entityIds });
  const agents = kernel
    .getState()
    .entities.map((entity) => options.createAgent?.(entity) ?? createScriptedMarketAgent(entity));
  runMarketAgentTurn(kernel, agents);
  for (let i = 0; i < ticks; i++) {
    kernel.tick(TICK_MINUTES);
    runMarketAgentTurn(kernel, agents);
  }
  const events = kernel.getEvents();
  const count = (type: string) => events.filter((e) => e.type === type).length;
  return {
    seed,
    weather,
    ticks,
    finalMinute: kernel.getState().minute,
    leaderboard: kernel.getLeaderboard(),
    citizenPurchases: count("citizen_purchase"),
    ordersDelivered: count("order_delivered"),
    ordersCancelled: count("order_cancelled"),
    invalidActionsBlocked: kernel.getActions().filter((a) => !a.accepted).length,
    replayVerified: verifyMarketReplay(kernel),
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
