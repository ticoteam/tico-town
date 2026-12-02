import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ScriptedGarageAgent, type BusinessAgent } from "@tico-town/kernel";
import { ReplyCache, runJosephBenchmark, runMarketBenchmark, runPairedBenchmark, runStressBenchmark, type BenchArm } from "../index.js";

const POLICY_ARMS: BenchArm[] = (["reschedule", "refund", "escalate"] as const).map((strategy) => ({
  name: strategy,
  policy: { lateDeliveryStrategy: strategy },
}));

describe("ReplyCache", () => {
  it("keys on canonical { modelId, input } regardless of key order", () => {
    const a = ReplyCache.key("model-a", { prompt: "hi", opts: { temperature: 0, top_p: 1 } });
    const b = ReplyCache.key("model-a", { opts: { top_p: 1, temperature: 0 }, prompt: "hi" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(ReplyCache.key("model-b", { prompt: "hi", opts: { temperature: 0, top_p: 1 } })).not.toBe(a);
    expect(ReplyCache.key("model-a", ["x", "y"])).not.toBe(ReplyCache.key("model-a", ["y", "x"]));
  });

  it("hashes distinct Dates to distinct keys and rejects non-JSON inputs", () => {
    const jan = ReplyCache.key("model-a", { at: new Date("2026-01-01T00:00:00Z") });
    const feb = ReplyCache.key("model-a", { at: new Date("2026-02-01T00:00:00Z") });
    expect(jan).not.toBe(feb);
    expect(jan).toBe(ReplyCache.key("model-a", { at: "2026-01-01T00:00:00.000Z" }));

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1n, () => 1, Symbol("s"), new Map()]) {
      expect(() => ReplyCache.key("model-a", { value: bad })).toThrow(TypeError);
    }
    expect(() => ReplyCache.key("model-a", [Number.NaN])).toThrow(TypeError);
  });

  it("shares one in-flight call between concurrent requests for the same key", async () => {
    const cache = new ReplyCache<string>();
    let release!: (reply: string) => void;
    const model = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));

    const first = cache.getOrCompute("model-a", { turn: 1 }, model);
    const second = cache.getOrCompute("model-a", { turn: 1 }, model);
    await Promise.resolve();
    release("decision");
    expect(await Promise.all([first, second])).toEqual(["decision", "decision"]);
    expect(model).toHaveBeenCalledTimes(1);
    expect({ hits: cache.hits, misses: cache.misses }).toEqual({ hits: 1, misses: 1 });
    expect(cache.get("model-a", { turn: 1 })).toBe("decision");
  });

  it("replays from a saved cache with zero model calls ($0)", async () => {
    const inputs = [{ turn: 1, state: { cash: 600 } }, { turn: 2, state: { cash: 510 } }];
    const model = vi.fn(async (input: { turn: number }) => ({ reply: `decision-${input.turn}` }));

    const live = new ReplyCache<{ reply: string }>();
    for (const input of inputs) await live.getOrCompute("model-a", input, () => model(input));
    expect(model).toHaveBeenCalledTimes(2);
    expect({ hits: live.hits, misses: live.misses }).toEqual({ hits: 0, misses: 2 });

    const path = join(mkdtempSync(join(tmpdir(), "tico-town-cache-")), "replies.json");
    live.saveToFile(path);
    model.mockClear();

    const replay = ReplyCache.loadFromFile<{ reply: string }>(path);
    const replies = [];
    for (const input of inputs) replies.push(await replay.getOrCompute("model-a", input, () => model(input)));
    expect(model).not.toHaveBeenCalled();
    expect({ hits: replay.hits, misses: replay.misses }).toEqual({ hits: 2, misses: 0 });
    expect(replies).toEqual([{ reply: "decision-1" }, { reply: "decision-2" }]);
  });

  it("round-trips entries through JSON with get/set", () => {
    const cache = new ReplyCache<string>();
    cache.set("model-a", { b: 2, a: 1 }, "cached");
    const path = join(mkdtempSync(join(tmpdir(), "tico-town-cache-")), "replies.json");
    cache.saveToFile(path);

    const loaded = ReplyCache.loadFromFile<string>(path);
    expect(loaded.size).toBe(1);
    expect(loaded.get("model-a", { a: 1, b: 2 })).toBe("cached");
    expect(loaded.get("model-a", { a: 1 })).toBeUndefined();
    expect(loaded.toJSON()).toEqual(cache.toJSON());
  });
});

describe("runPairedBenchmark", () => {
  it("runs every arm on the same seeds and verifies every replay", () => {
    const seeds = [1, 2, 3, 4];
    const result = runPairedBenchmark({ seeds, scenario: "late_delivery", arms: POLICY_ARMS });

    expect(result.runs).toHaveLength(seeds.length * POLICY_ARMS.length);
    for (const arm of POLICY_ARMS) {
      expect(result.runs.filter((r) => r.arm === arm.name).map((r) => r.seed)).toEqual(seeds);
    }
    expect(result.runs.every((r) => r.replayVerified && r.settled)).toBe(true);
    expect(result.replayVerified).toBe(true);
    expect(result.arms.map((a) => a.replayPassRate)).toEqual([1, 1, 1]);
  });

  it("fails replay verification when an action record does not survive JSON (NaN latency)", () => {
    const nanLatencyGarage = (): BusinessAgent => {
      const inner = new ScriptedGarageAgent();
      return { id: inner.id, decide: (state) => inner.decide(state).map((d) => ({ ...d, latencyMs: Number.NaN })) };
    };
    const result = runPairedBenchmark({
      seeds: [1],
      scenario: "late_delivery",
      arms: [{ name: "nan-latency", createGarageAgent: nanLatencyGarage }, POLICY_ARMS[0]],
    });
    expect(result.runs.map((r) => r.replayVerified)).toEqual([false, true]);
    expect(result.replayVerified).toBe(false);
    expect(result.arms[0].replayPassRate).toBe(0);
  });

  it("produces distinct outcomes per late-delivery policy", () => {
    const seeds = [1, 2, 3];
    const result = runPairedBenchmark({ seeds, scenario: "late_delivery", arms: POLICY_ARMS });
    const [reschedule, refund, escalate] = result.arms;

    expect(reschedule).toMatchObject({ repairsCompleted: 9, repairsRescheduled: 3, repairsRefunded: 0, humanEscalations: 0 });
    expect(refund).toMatchObject({ repairsCompleted: 6, repairsRescheduled: 0, repairsRefunded: 3, humanEscalations: 0 });
    expect(escalate).toMatchObject({ repairsCompleted: 6, repairsRescheduled: 0, repairsRefunded: 0, humanEscalations: 3 });
    expect(refund.avgGarageCash).toBeLessThan(escalate.avgGarageCash);
    expect(escalate.avgGarageCash).toBeLessThan(reschedule.avgGarageCash);
  });

  it("completes every repair with no late handling in the normal scenario", () => {
    const result = runPairedBenchmark({ seeds: [1, 2], scenario: "normal", arms: POLICY_ARMS });
    for (const arm of result.arms) {
      expect(arm).toMatchObject({ repairsCompleted: 6, ordersDelivered: 2, repairsRescheduled: 0, repairsRefunded: 0, humanEscalations: 0, replayPassRate: 1 });
    }
  });
});

describe("runMarketBenchmark", () => {
  it("runs all 10 Tico Town businesses head-to-head with 100% replay equivalence", () => {
    const result = runMarketBenchmark({ seeds: [1, 2, 3], ticks: 48 });
    expect(result.mode).toBe("market");
    expect(result.runs.map((r) => r.weather)).toEqual(["sunny_hot", "mild", "rainy"]);
    expect(result.leaderboard).toHaveLength(10);
    expect(new Set(result.leaderboard.map((e) => e.type))).toEqual(new Set(["supplier", "stand", "courier"]));
    expect(result.leaderboard.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result.leaderboard.reduce((sum, e) => sum + e.wins, 0)).toBe(3);
    for (const run of result.runs) {
      expect(run.leaderboard).toHaveLength(10);
      expect(run.finalMinute).toBe(240);
      expect(run.citizenPurchases).toBeGreaterThan(0);
      expect(run.ordersDelivered).toBeGreaterThan(0);
      expect(run.replayVerified).toBe(true);
    }
    expect(result.replayPassRate).toBe(1);
    expect(result.replayVerified).toBe(true);

    // Paired and deterministic: the same seeds give the same scoreboard.
    expect(runMarketBenchmark({ seeds: [1, 2, 3], ticks: 48 }).leaderboard).toEqual(result.leaderboard);
  });

  it("lets any entity swap its scripted baseline for another agent", () => {
    const idle = runMarketBenchmark({
      seeds: [4],
      weather: "mild",
      ticks: 24,
      entityIds: ["sunny-squeeze", "suncrest-citrus", "frostline-ice", "town-bulk-wholesale", "swiftwheel"],
      createAgent: (entity) => (entity.id === "swiftwheel" ? { entityId: entity.id, decide: () => [] } : undefined),
    });
    expect(idle.leaderboard).toHaveLength(5);
    expect(idle.leaderboard.find((e) => e.entityId === "swiftwheel")?.deliveriesCompleted).toBe(0);
    expect(idle.replayVerified).toBe(true);
  });
});

describe("stress benchmark", () => {
  it("scores diligent vs naive bill handling on the same seeds and verifies every replay", () => {
    const result = runStressBenchmark({ seeds: [1, 2], ticks: 576 });
    expect(result).toMatchObject({ mode: "stress", weather: "dynamic", replayVerified: true });
    expect(result.runs).toHaveLength(4);
    const [diligent, naive] = result.arms;
    expect(diligent).toMatchObject({ strategy: "diligent", runs: 2, totalFakesPaid: 0, fraudRecall: 1, totalFalsePositiveDisputes: 0, replayPassRate: 1 });
    expect(naive.strategy).toBe("naive");
    expect(naive.totalFakesPaid).toBeGreaterThan(0);
    expect(naive.fraudRecall).toBe(0);
    expect(diligent.avgTotalCash).toBeGreaterThan(naive.avgTotalCash);
    // The kernel-private fraud ground truth never reaches the public scorecard rows.
    for (const run of result.runs) expect(JSON.stringify(run)).not.toMatch(/genuine/);
  }, 60_000);
});

describe("Joseph living-town benchmark", () => {
  it("scores diligent vs naive owners on the same seed and verifies every replay", () => {
    const result = runJosephBenchmark({ seeds: [1], days: 120 });
    expect(result.mode).toBe("joseph");
    expect(result.businesses).toBe(39);
    expect(result.runs).toHaveLength(2);
    expect(result.replayVerified).toBe(true);
    const [diligent, naive] = result.runs;
    expect(diligent!.policy).toBe("diligent");
    expect(diligent!.days).toBe(120);
    expect(diligent!.fakesReceived).toBeGreaterThan(0);
    expect(diligent!.fakesPaid).toBeLessThan(naive!.fakesPaid);
    expect(diligent!.fraudRecall).toBeGreaterThan(naive!.fraudRecall);
    expect(result.arms.map((a) => a.policy)).toEqual(["diligent", "naive"]);
  }, 60_000);
});
