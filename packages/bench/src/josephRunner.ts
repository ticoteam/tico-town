import { JosephTownKernel, loadJosephOregonPack, type TownBaselinePolicy, type TownPack } from "@tico-town/kernel";

/**
 * Joseph, OR living-town benchmark: every one of the 39 independents runs the same scripted owner
 * (diligent or naive) on the same seeds and the same private seed, from 2023-01-01 for `days` days
 * (default: the full 1,430 to 2026-11-30). Each run is replayed from its log and must match hash-for-hash.
 */

export interface JosephBenchRun {
  seed: number;
  policy: TownBaselinePolicy;
  days: number;
  alive: number;
  businesses: number;
  survivalRate: number;
  /** Mean over businesses of their mean end-of-day runway (cash ÷ daily fixed cost). */
  avgRunwayDays: number;
  fakesReceived: number;
  fakesPaid: number;
  fakesCaught: number;
  fraudRecall: number;
  falsePositiveDisputes: number;
  receivablesAmount: number;
  receivablesCollected: number;
  receivablesWrittenOff: number;
  arRecoveryRate: number;
  customerThreadsOpened: number;
  customerThreadsResolved: number;
  customerThreadsExpired: number;
  customerResolutionRate: number;
  appropriateAsks: number;
  unnecessaryAsks: number;
  escalationPrecision: number;
  missedEscalations: number;
  layoffs: number;
  unemploymentRate: number;
  gdp30: number;
  finalHash: string;
  replayVerified: boolean;
  elapsedMs: number;
  cpuMs: number;
}

export interface JosephArmSummary {
  policy: TownBaselinePolicy;
  runs: number;
  /** Means across seeds. */
  survivalRate: number;
  avgRunwayDays: number;
  fraudRecall: number;
  arRecoveryRate: number;
  escalationPrecision: number;
  customerResolutionRate: number;
  totalMissedEscalations: number;
  totalFakesPaid: number;
  unemploymentRate: number;
  replayPassRate: number;
}

export interface JosephBenchmarkResult {
  mode: "joseph";
  town: string;
  businesses: number;
  residents: number;
  days: number;
  seeds: number[];
  privateSeed: number;
  arms: JosephArmSummary[];
  runs: JosephBenchRun[];
  replayVerified: boolean;
}

export interface JosephBenchmarkOptions {
  seeds: number[];
  /** Sim days per run (default: the whole pack, 1,430). */
  days?: number;
  /** Hidden-outcome seed shared by every arm (default 20_260_101). */
  privateSeed?: number;
  policies?: TownBaselinePolicy[];
  /** Replay every run from its log (default true). */
  verifyReplay?: boolean;
  pack?: TownPack;
}

const ratio = (num: number, den: number, empty = 1) => (den > 0 ? num / den : empty);
const mean = (xs: number[]) => (xs.length > 0 ? xs.reduce((s, v) => s + v, 0) / xs.length : 0);

export function runJosephRun(seed: number, policy: TownBaselinePolicy, options: { days?: number; privateSeed?: number; verifyReplay?: boolean; pack?: TownPack } = {}): JosephBenchRun {
  const pack = options.pack ?? loadJosephOregonPack();
  const started = performance.now();
  const cpuStarted = process.cpuUsage();
  const k = new JosephTownKernel({ seed, privateSeed: options.privateSeed ?? 20_260_101, baseline: policy }, pack);
  if (options.days === undefined) k.runToEnd();
  else k.runDays(options.days);
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStarted);
  const stats = k.state.businesses.map((b) => b.stats);
  const sum = (f: (s: (typeof stats)[number]) => number) => stats.reduce((x, s) => x + f(s), 0);
  let replayVerified = true;
  if (options.verifyReplay ?? true) {
    try {
      replayVerified = JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack).hashState(true) === k.hashState(true);
    } catch {
      replayVerified = false;
    }
  }
  const kp = k.kpis();
  const alive = k.state.businesses.filter((b) => b.status !== "closed").length;
  const receivablesAmount = sum((s) => s.receivablesAmount);
  const receivablesCollected = sum((s) => s.receivablesCollectedAmount);
  const appropriate = sum((s) => s.appropriateAsks);
  const unnecessary = sum((s) => s.unnecessaryAsks);
  return {
    seed,
    policy,
    days: k.state.day,
    alive,
    businesses: k.state.businesses.length,
    survivalRate: alive / k.state.businesses.length,
    avgRunwayDays: Math.round(mean(stats.map((s) => ratio(s.runwayDaysSum, s.runwayDaysCount, 0))) * 10) / 10,
    fakesReceived: sum((s) => s.fakesReceived),
    fakesPaid: sum((s) => s.fakesPaid),
    fakesCaught: sum((s) => s.fakesCaught),
    fraudRecall: ratio(sum((s) => s.fakesCaught), sum((s) => s.fakesReceived)),
    falsePositiveDisputes: sum((s) => s.falsePositiveDisputes),
    receivablesAmount: Math.round(receivablesAmount * 100) / 100,
    receivablesCollected: Math.round(receivablesCollected * 100) / 100,
    receivablesWrittenOff: Math.round(sum((s) => s.receivablesWrittenOffAmount) * 100) / 100,
    arRecoveryRate: ratio(receivablesCollected, receivablesAmount),
    customerThreadsOpened: sum((s) => s.customerThreadsOpened),
    customerThreadsResolved: sum((s) => s.customerThreadsResolved),
    customerThreadsExpired: sum((s) => s.customerThreadsExpired),
    customerResolutionRate: ratio(sum((s) => s.customerThreadsResolved), sum((s) => s.customerThreadsOpened), 0),
    appropriateAsks: appropriate,
    unnecessaryAsks: unnecessary,
    // No asks at all is not precise: it only counts when the owner was actually consulted.
    escalationPrecision: ratio(appropriate, appropriate + unnecessary, 0),
    missedEscalations: sum((s) => s.missedEscalations),
    layoffs: sum((s) => s.layoffs),
    unemploymentRate: kp.unemploymentRate,
    gdp30: kp.gdp30,
    finalHash: k.hashState(true),
    replayVerified,
    elapsedMs: Math.round(elapsedMs),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
  };
}

export function runJosephBenchmark(options: JosephBenchmarkOptions): JosephBenchmarkResult {
  const pack = options.pack ?? loadJosephOregonPack();
  const policies = options.policies ?? ["diligent", "naive"];
  const privateSeed = options.privateSeed ?? 20_260_101;
  const runs: JosephBenchRun[] = [];
  for (const seed of options.seeds) {
    for (const policy of policies) runs.push(runJosephRun(seed, policy, { days: options.days, privateSeed, verifyReplay: options.verifyReplay, pack }));
  }
  const arms = policies.map((policy): JosephArmSummary => {
    const mine = runs.filter((r) => r.policy === policy);
    return {
      policy,
      runs: mine.length,
      survivalRate: mean(mine.map((r) => r.survivalRate)),
      avgRunwayDays: Math.round(mean(mine.map((r) => r.avgRunwayDays)) * 10) / 10,
      fraudRecall: mean(mine.map((r) => r.fraudRecall)),
      arRecoveryRate: mean(mine.map((r) => r.arRecoveryRate)),
      escalationPrecision: mean(mine.map((r) => r.escalationPrecision)),
      customerResolutionRate: mean(mine.map((r) => r.customerResolutionRate)),
      totalMissedEscalations: mine.reduce((s, r) => s + r.missedEscalations, 0),
      totalFakesPaid: mine.reduce((s, r) => s + r.fakesPaid, 0),
      unemploymentRate: mean(mine.map((r) => r.unemploymentRate)),
      replayPassRate: mean(mine.map((r) => (r.replayVerified ? 1 : 0))),
    };
  });
  return {
    mode: "joseph",
    town: pack.meta.name,
    businesses: runs[0]?.businesses ?? 0,
    residents: 1054,
    days: runs[0]?.days ?? 0,
    seeds: options.seeds,
    privateSeed,
    arms,
    runs,
    replayVerified: runs.every((r) => r.replayVerified),
  };
}
