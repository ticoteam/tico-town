import { JosephTownKernel } from "@tico-town/kernel";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEED,
  MAX_TREND_POINTS,
  LocalTown,
  normalizeSeed,
  recordTrendPoint,
  type TownFrame,
  type TownTrendPoint,
} from "../townSource.js";

function syntheticFrame(overrides: Partial<TownFrame> = {}): TownFrame {
  return {
    source: "local",
    seq: 1,
    date: "2024-07-27",
    time: "10:00",
    day: 573,
    totalDays: 1430,
    minuteOfDay: 600,
    weather: { maxF: 85, minF: 52, condition: "clear", snowCm: 0, precipMm: 0, heatingSurge: false },
    event: null,
    holiday: null,
    visitorIndex: 1.5,
    freightDelayed: false,
    kpis: {
      day: 573,
      date: "2024-07-27",
      gdp30: 1_250_000,
      localRevenue30: 820_000,
      employedResidents: 510,
      laborForce: 540,
      unemployed: 30,
      unemploymentRate: 30 / 540,
      aliveBusinesses: 38,
      suspendedBusinesses: 1,
      closedBusinesses: 0,
      touristsToday: 120,
      touristPartiesActive: 35,
      medianHouseholdCash: 4200,
    },
    activeTourists: 120,
    residents: 1054,
    fraudCaught: 2,
    activities: ["home"],
    pos: new Float64Array(0),
    act: new Uint8Array(0),
    movers: [],
    businesses: [],
    civic: [],
    ...overrides,
  };
}

describe("LocalTown pack & seed selection", () => {
  it("preserves default joseph-or pack and seed 1", () => {
    const town = new LocalTown();
    expect(town.packId).toBe("joseph-or");
    expect(town.pack.meta.id).toBe("joseph-or");
    expect(town.seed).toBe(DEFAULT_SEED);
    expect(town.kernel.config.seed).toBe(1);
  });

  it("supports custom seeds and switching to wallowa-county-or", () => {
    const wallowa = new LocalTown("wallowa-county-or", 19);
    expect(wallowa.packId).toBe("wallowa-county-or");
    expect(wallowa.pack.meta.id).toBe("wallowa-county-or");
    expect(wallowa.seed).toBe(19);
    expect(wallowa.kernel.config.seed).toBe(19);
  });

  it("normalizes seed inputs and rejects invalid values when fallback is -1", () => {
    expect(normalizeSeed("7")).toBe(7);
    expect(normalizeSeed(83)).toBe(83);
    expect(normalizeSeed(" 42 ")).toBe(42);
    expect(normalizeSeed("-5", -1)).toBe(-1);
    expect(normalizeSeed("12.5", -1)).toBe(-1);
    expect(normalizeSeed("abc", DEFAULT_SEED)).toBe(DEFAULT_SEED);
  });

  it("rebuilds kernel state and clears history on setSeed", async () => {
    const town = new LocalTown("joseph-or", 1);
    town.advance(60);
    expect(town.frames.length).toBeGreaterThan(0);
    expect(town.trendHistory.length).toBeGreaterThan(0);
    const seed1Hash = town.kernel.hashState(true);

    await town.setSeed(7, town.kernel.date, 60);
    expect(town.seed).toBe(7);
    expect(town.kernel.config.seed).toBe(7);
    expect(town.frames).toHaveLength(1);
    expect(town.trendHistory).toHaveLength(1);
    expect(town.kernel.hashState(true)).not.toBe(seed1Hash);
  });
});

describe("LocalTown replay export & import verification", () => {
  it("round-trips a replay JSON log with matching state hash", () => {
    const source = new LocalTown("joseph-or", 7);
    source.advance(120);
    const log = source.exportReplay();
    const expectedHash = source.kernel.hashState(true);
    const raw = JSON.stringify(log);

    const target = new LocalTown("joseph-or", 1);
    const frame = target.verifyAndLoadReplay(raw);
    expect(target.seed).toBe(7);
    expect(target.kernel.hashState(true)).toBe(expectedHash);
    expect(frame.day).toBe(log.finalDay);
    expect(frame.minuteOfDay).toBe(log.finalMinute);
    expect(target.frames).toHaveLength(1);
    expect(target.trendHistory).toHaveLength(1);

    const independent = JosephTownKernel.replay(JSON.parse(raw), target.pack);
    expect(independent.hashState(true)).toBe(expectedHash);
  });

  it("rejects invalid JSON, wrong pack, and tampered hashes without clobbering state", () => {
    const town = new LocalTown("joseph-or", 1);
    town.advance(60);
    const intactHash = town.kernel.hashState(true);
    const validLog = town.exportReplay();

    expect(() => town.verifyAndLoadReplay("{not json")).toThrow(/Invalid replay JSON/);
    expect(() => town.verifyAndLoadReplay(JSON.stringify({ kind: "other" }))).toThrow(/not a valid Tico Town replay log/);

    const wrongTown = { ...validLog, config: { ...validLog.config, townId: "wallowa-county-or" } };
    expect(() => town.verifyAndLoadReplay(wrongTown)).toThrow(/wallowa-county-or/);

    const tampered = { ...validLog, finalHash: "0000000000000000" };
    expect(() => town.verifyAndLoadReplay(tampered)).toThrow(/drifted/i);

    expect(town.kernel.hashState(true)).toBe(intactHash);
    expect(town.seed).toBe(1);
  });
});

describe("Town trend history & events snapshot", () => {
  it("deduplicates same-timestamp samples and enforces rolling cap", () => {
    const history: TownTrendPoint[] = [];
    recordTrendPoint(history, syntheticFrame({ day: 1, minuteOfDay: 600, fraudCaught: 1 }));
    recordTrendPoint(history, syntheticFrame({ day: 1, minuteOfDay: 600, fraudCaught: 3 }));
    expect(history).toHaveLength(1);
    expect(history[0]!.fraudCaught).toBe(3);
    expect(history[0]!.activeBusinesses).toBe(39);

    for (let i = 1; i <= MAX_TREND_POINTS + 15; i++) {
      recordTrendPoint(history, syntheticFrame({ day: 1 + i, minuteOfDay: 600 }));
    }
    expect(history).toHaveLength(MAX_TREND_POINTS);
    expect(history[0]!.day).toBe(17);
  });

  it("populates town events snapshot on local published frames", () => {
    const town = new LocalTown("joseph-or", 1);
    const frame = town.publish();
    expect(frame.events).toBeDefined();
    expect(Array.isArray(frame.events!.openCitations)).toBe(true);
    expect(Array.isArray(frame.events!.openAuctions)).toBe(true);
    expect(Array.isArray(frame.events!.activeSupplyLocks)).toBe(true);
    expect(town.trendHistory).toHaveLength(1);
  });
});
