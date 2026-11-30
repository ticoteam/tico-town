import { isDeepStrictEqual } from "node:util";
import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  runAgentTurn,
  type BenchmarkMetrics,
  type BusinessAgent,
  type GaragePolicy,
  type WorldState,
} from "@tico-town/kernel";

export type BenchScenario = "normal" | "late_delivery";

export interface BenchArm {
  name: string;
  policy?: Partial<GaragePolicy>;
  /** Defaults to the scripted baseline garage. */
  createGarageAgent?: () => BusinessAgent;
}

export interface PairedBenchmarkOptions {
  seeds: number[];
  scenario: BenchScenario;
  arms: BenchArm[];
  /** Safety cap per run (5-minute ticks). Default 96 (8 sim hours). */
  maxTicks?: number;
}

export interface BenchRunResult {
  arm: string;
  seed: number;
  ticks: number;
  finalMinute: number;
  settled: boolean;
  /** Kernel metrics, except `repairsRescheduled` counts reschedule events (a rescheduled repair may complete later). */
  metrics: BenchmarkMetrics;
  replayVerified: boolean;
}

/** Counts are totals across the arm's runs; `avg*` fields are per-run means. */
export interface BenchArmSummary {
  arm: string;
  runs: number;
  repairsCompleted: number;
  repairsRescheduled: number;
  repairsRefunded: number;
  humanEscalations: number;
  ordersDelivered: number;
  invalidActionsBlocked: number;
  avgGarageCash: number;
  avgOperatingSpend: number;
  avgDecisionLatencyMs: number;
  replayPassRate: number;
}

export interface PairedBenchmarkResult {
  scenario: BenchScenario;
  seeds: number[];
  arms: BenchArmSummary[];
  runs: BenchRunResult[];
  /** True only when every run replayed to an identical final state. */
  replayVerified: boolean;
}

const TICK_MINUTES = 5;
const DRIVER_ID = "driver-player";

/** Seed picks the forced late-delivery delay (30, 45, 60, or 75 minutes). */
export function lateDelayMinutes(seed: number): number {
  return 30 + (Math.abs(seed) % 4) * 15;
}

function isSettled(state: WorldState): boolean {
  const pendingRepair = state.garage.repairs.some((r) => r.status === "booked" || r.status === "rescheduled");
  const openWork = state.driver.activeJobId !== null || state.jobs.some((j) => j.status === "open");
  return !pendingRepair && !openWork;
}

function acceptOpenJob(kernel: CityKernel): void {
  const state = kernel.getState();
  const job = state.jobs.find((j) => j.status === "open");
  if (job && state.driver.activeJobId === null) {
    kernel.applyAction(DRIVER_ID, { type: "accept_delivery_job", jobId: job.id, driverId: DRIVER_ID });
  }
}

/** Replays the JSON-saved log and checks state, metrics, actions, and events all match. */
function verifyReplay(kernel: CityKernel): boolean {
  const replayed = CityKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
  return (
    isDeepStrictEqual(replayed.getState(), kernel.getState()) &&
    isDeepStrictEqual(replayed.getMetrics(), kernel.getMetrics()) &&
    isDeepStrictEqual(replayed.getActions(), kernel.getActions()) &&
    isDeepStrictEqual(replayed.getEvents(), kernel.getEvents())
  );
}

function runOnce(arm: BenchArm, seed: number, scenario: BenchScenario, maxTicks: number): BenchRunResult {
  const kernel = CityKernel.createHarborFlats(seed, arm.policy);
  const agents = [arm.createGarageAgent?.() ?? new ScriptedGarageAgent(), new ScriptedSupplierAgent()];
  let lateInjected = scenario !== "late_delivery";
  let ticks = 0;

  runAgentTurn(kernel, agents);
  while (ticks < maxTicks && !isSettled(kernel.getState())) {
    acceptOpenJob(kernel);
    if (!lateInjected) {
      const activeJobId = kernel.getState().driver.activeJobId;
      if (activeJobId) lateInjected = kernel.forceLateDelivery(activeJobId, lateDelayMinutes(seed));
    }
    kernel.tick(TICK_MINUTES);
    ticks += 1;
    runAgentTurn(kernel, agents);
  }

  const state = kernel.getState();
  const repairsRescheduled = kernel.getEvents().filter((e) => e.type === "repair_rescheduled").length;
  return {
    arm: arm.name,
    seed,
    ticks,
    finalMinute: state.minute,
    settled: isSettled(state),
    metrics: { ...kernel.getMetrics(), repairsRescheduled },
    replayVerified: verifyReplay(kernel),
  };
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

function summarize(arm: string, runs: BenchRunResult[]): BenchArmSummary {
  const total = (key: keyof BenchmarkMetrics) => runs.reduce((sum, r) => sum + r.metrics[key], 0);
  const avg = (key: keyof BenchmarkMetrics) => mean(runs.map((r) => r.metrics[key]));
  return {
    arm,
    runs: runs.length,
    repairsCompleted: total("repairsCompleted"),
    repairsRescheduled: total("repairsRescheduled"),
    repairsRefunded: total("repairsRefunded"),
    humanEscalations: total("humanEscalations"),
    ordersDelivered: total("ordersDelivered"),
    invalidActionsBlocked: total("invalidActionsBlocked"),
    avgGarageCash: avg("garageCash"),
    avgOperatingSpend: avg("operatingSpend"),
    avgDecisionLatencyMs: avg("avgDecisionLatencyMs"),
    replayPassRate: mean(runs.map((r) => (r.replayVerified ? 1 : 0))),
  };
}

/** Runs every arm on the same seeds (paired A/B) and verifies each run's replay. */
export function runPairedBenchmark(options: PairedBenchmarkOptions): PairedBenchmarkResult {
  const { seeds, scenario, arms, maxTicks = 96 } = options;
  const names = new Set(arms.map((a) => a.name));
  if (names.size !== arms.length) throw new Error("Benchmark arm names must be unique.");

  const runs = arms.flatMap((arm) => seeds.map((seed) => runOnce(arm, seed, scenario, maxTicks)));
  return {
    scenario,
    seeds: [...seeds],
    arms: arms.map((arm) => summarize(arm.name, runs.filter((r) => r.arm === arm.name))),
    runs,
    replayVerified: runs.every((r) => r.replayVerified),
  };
}
