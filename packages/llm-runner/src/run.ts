import type { OrgRole, TownPolicyMode } from "@tico-town/kernel";
import { setTimeout as delay } from "node:timers/promises";
import { TownHttpClient, type TownClock } from "./mcpClient.js";
import { ACK_BUDGET_MS, type OrganizationRunner } from "./orgRuntime.js";

export async function mapLimited<T, R>(items: readonly T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("Concurrency must be a positive integer.");
  const results: PromiseSettledResult<R>[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await run(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

interface RunOptions {
  town: TownHttpClient;
  organizations: OrganizationRunner[];
  days: number;
  concurrency: number;
  turnTimeoutMs: number;
  adminToken?: string;
  clockWaitMs?: number;
  statsToken?: string;
  checkpointEvery?: number;
  policyMode?: TownPolicyMode;
  turnover?: { day: number; role: OrgRole | "all" };
  emit?: (event: Record<string, unknown>) => void;
}

async function waitForClock(town: TownHttpClient, previous: TownClock, timeoutMs: number): Promise<TownClock> {
  const deadline = performance.now() + timeoutMs;
  let remaining = Math.floor(deadline - performance.now());
  while (remaining > 0) {
    const current = await town.health(remaining).catch(() => undefined);
    remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    if (current?.finished || (current && current.absoluteMinute > previous.absoluteMinute)) return current;
    if (current && current.absoluteMinute < previous.absoluteMinute) throw new Error("The Joseph clock reset during the run.");
    await delay(Math.min(500, remaining));
    remaining = Math.floor(deadline - performance.now());
  }
  throw new Error(`The external Joseph clock did not advance past minute ${previous.absoluteMinute}.`);
}

export async function runOrganizations(options: RunOptions) {
  const { town, organizations, adminToken, days, concurrency, turnTimeoutMs } = options;
  let state = await town.health();
  const policyMode = state.policyMode ?? "blunt";
  if (options.policyMode && options.policyMode !== policyMode) {
    throw new Error("The Joseph server policy mode does not match --policy-mode. Start the server with the requested policy mode.");
  }
  const firstDay = state.day;
  const turnover = options.turnover;
  let turnoverApplied = false;
  if (turnover && (!Number.isInteger(turnover.day) || turnover.day < 1 || turnover.day >= days)) {
    throw new Error("--turnover-day must be between 1 and days minus one.");
  }
  const endDay = firstDay + days;
  const statsToken = adminToken ?? options.statsToken;
  const initial = statsToken ? await town.adminSnapshot(statsToken) : undefined;
  if (adminToken && !state.finished && initial) {
    if (!initial.turnBarrier) throw new Error("Drive-clock mode requires a Joseph server with the turn barrier enabled.");
    const selected = new Set(organizations.map(({ businessId }) => businessId));
    const missing = initial.active.filter((id) => !selected.has(id));
    if (missing.length) throw new Error(`Drive-clock mode needs all active MCP businesses. Missing: ${missing.join(", ")}.`);
  }
  const scorecard = async () => {
    const current = statsToken ? await town.adminSnapshot(statsToken) : undefined;
    const businesses = await mapLimited(organizations, concurrency, (org) => {
      const before = initial?.fraud.get(org.businessId);
      const after = current?.fraud.get(org.businessId);
      const priorScore = initial?.privateScores.get(org.businessId);
      const currentScore = current?.privateScores.get(org.businessId);
      return org.scorecard(
        before && after ? { initial: before, final: after } : undefined,
        priorScore && currentScore ? { initial: priorScore, final: currentScore } : undefined,
      );
    });
    return {
      policyMode, turnoverDay: turnover?.day ?? null, turnoverRole: turnover?.role ?? null,
      ruleInPrompt: true as const, structuredFacts: organizations[0]?.structuredFacts ?? true,
      days: state.day - firstDay, startDay: firstDay, endDay: state.day, finished: state.finished,
      roleTurnsTotal: businesses.reduce((total, business) => total + business.roleTurnsTotal, 0),
      roleTurnsSucceeded: businesses.reduce((total, business) => total + business.roleTurnsSucceeded, 0),
      spendCapReached: businesses.some((business) => business.spendCapReached),
      concurrentRoles: businesses.some((business) => business.concurrentRoles),
      quotaExhausted: businesses.some((business) => business.quotaExhausted),
      modelsUsed: [...new Set(businesses.flatMap((business) => business.modelsUsed))].sort(),
      businesses,
    };
  };
  let nextCheckpoint = firstDay + (options.checkpointEvery ?? Infinity);
  while (!state.finished && state.day < endDay) {
    const clock = state;
    if (turnover && !turnoverApplied && clock.day >= firstDay + turnover.day) {
      await mapLimited(organizations, concurrency, (org) => org.applyTurnover(clock, turnover.day, turnover.role));
      turnoverApplied = true;
    }
    // Passive runs acknowledge each observed minute. Flow work runs at most once per sim day.
    const deadline = adminToken ? undefined : AbortSignal.timeout(turnTimeoutMs - ACK_BUDGET_MS);
    await mapLimited(organizations, concurrency, (org) => org.runTurn(clock, deadline));
    if (organizations.some((org) => org.spendCapReached)) break;
    state = adminToken ? await town.tick(adminToken, clock, turnTimeoutMs) : await waitForClock(town, clock, options.clockWaitMs ?? 300_000);
    if (state.day > clock.day) {
      options.emit?.({ type: "day_complete", startDay: firstDay, day: state.day, days: state.day - firstDay });
    }
    if (state.day >= nextCheckpoint) {
      const checkpoint = await scorecard();
      options.emit?.({ type: "checkpoint", ...checkpoint });
      if (state.finished || state.day >= endDay) return { type: "scorecard", ...checkpoint };
      const interval = options.checkpointEvery!;
      nextCheckpoint = firstDay + (Math.floor((state.day - firstDay) / interval) + 1) * interval;
    }
  }
  return { type: "scorecard", ...await scorecard() };
}
