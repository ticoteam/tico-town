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
  const firstDay = state.day;
  const endDay = firstDay + days;
  if (adminToken && !state.finished) {
    const active = await town.managedBusinesses(adminToken);
    const selected = new Set(organizations.map(({ businessId }) => businessId));
    const missing = active.filter((id) => !selected.has(id));
    if (missing.length) throw new Error(`Drive-clock mode needs all active MCP businesses. Missing: ${missing.join(", ")}.`);
  }
  while (!state.finished && state.day < endDay) {
    const clock = state;
    // Passive runs acknowledge each observed minute. Flow work runs at most once per sim day.
    const deadline = adminToken ? undefined : AbortSignal.timeout(turnTimeoutMs - ACK_BUDGET_MS);
    await mapLimited(organizations, concurrency, (org) => org.runTurn(clock, deadline));
    state = adminToken ? await town.tick(adminToken, clock, turnTimeoutMs) : await waitForClock(town, clock, options.clockWaitMs ?? 300_000);
  }
  return {
    type: "scorecard", days: state.day - firstDay, finished: state.finished,
    businesses: await mapLimited(organizations, concurrency, (org) => org.scorecard()),
  };
}
