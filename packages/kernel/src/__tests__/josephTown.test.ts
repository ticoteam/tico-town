import { cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import {
  JosephTownKernel,
  MCP_MAX_PAYLOAD_BYTES,
  TOWN_MCP_TOOLS,
  buildCitizenProfile,
  buildOwnerPortal,
  buildTownPublicState,
  dispatchTownMcpTool,
  generateTownPopulation,
  loadJosephOregonPack,
  townWireBytes,
} from "../index.js";

/**
 * Joseph, OR living town (Phase B). Runs in the isolated second vitest pass (see package.json) so
 * the four-year timing is not skewed by other suites running in parallel.
 */

const pack = loadJosephOregonPack();
const PRIVATE_SEED = 918_273_645;
/** JSON-RPC envelope around a tool reply (`{"jsonrpc":"2.0","id":…,"result":{"content":[{"type":"text","text":…}],"isError":…}}`). */
const ENVELOPE = 120;

function oracleFree(text: string): void {
  expect(text).not.toMatch(/"genuine"|"behavior"|"privateSeed"|private:/);
  expect(text).not.toContain(String(PRIVATE_SEED));
}

describe("Joseph population", () => {
  it("matches the ACS counts: 1,054 residents in 518 households, 432 employed, 64 remote", () => {
    const pop = generateTownPopulation(pack, 1);
    expect(pop.citizens).toHaveLength(1054);
    expect(pop.households).toHaveLength(518);
    expect(pop.citizens.filter((c) => c.employerKind !== null)).toHaveLength(432);
    expect(pop.citizens.filter((c) => c.employerKind === "remote")).toHaveLength(64);
    expect(pop.citizens.filter((c) => c.employerKind === "highway_commuter").length).toBeGreaterThan(0);
    for (const h of pop.households) expect(pack.buildings.some((b) => b.id === h.buildingId)).toBe(true);
    // Every independent has its owner on staff.
    const owners = new Set(pop.citizens.filter((c) => c.owner).map((c) => c.employerId));
    expect(owners.size).toBeGreaterThanOrEqual(30);
    expect(JSON.stringify(generateTownPopulation(pack, 1))).toBe(JSON.stringify(pop));
  });
});

describe("Joseph kernel", () => {
  it("gives identical state stepping 5 minutes at a time or a whole day at once", () => {
    const live = new JosephTownKernel({ seed: 5, privateSeed: PRIVATE_SEED }, pack);
    const fast = new JosephTownKernel({ seed: 5, privateSeed: PRIVATE_SEED }, pack);
    // A July week: tourists, CJD build-up, Friday payroll.
    live.runDays(185);
    fast.runDays(185);
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 288; i++) live.stepMinutes(5);
      fast.stepDay();
      expect(live.hashState(true)).toBe(fast.hashState(true));
    }
    expect(live.getDailyHashes()).toEqual(fast.getDailyHashes());
  });

  it("is deterministic per seed and differs across seeds", () => {
    const run = (seed: number) => {
      const k = new JosephTownKernel({ seed, privateSeed: PRIVATE_SEED }, pack);
      k.runDays(90);
      return k.hashState(true);
    };
    expect(run(11)).toBe(run(11));
    expect(run(11)).not.toBe(run(12));
  });

  it("replays MCP actions, owner replies, and controller hot-swaps hash-for-hash", () => {
    const k = new JosephTownKernel({ seed: 2, privateSeed: PRIVATE_SEED, humanOwner: true, controllers: { "cheyenne-cafe": { controller: "mcp" } } }, pack);
    k.runDays(20);
    k.stepMinutes(600);
    const priced = dispatchTownMcpTool(k, "cheyenne-cafe", "set_business_pricing", { priceIndex: 1.1 });
    expect(priced.ok).toBe(true);
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "order_wholesale", { units: 120 }).ok).toBe(true);
    const asked = dispatchTownMcpTool(k, "cheyenne-cafe", "ask_owner", { topic: "credit_draw", question: "Draw $4,000?", amount: 4000 });
    const askId = (asked.result as { createdId: string }).createdId;
    k.stepMinutes(30);
    expect(k.ownerReply("cheyenne-cafe", askId, "approve", "Fine.").accepted).toBe(true);
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "draw_credit", { amount: 4000 }).ok).toBe(true);
    // Hot-swap a scripted business to MCP and back.
    k.setController("arrowhead-chocolates", "mcp");
    k.runDays(3);
    k.setController("arrowhead-chocolates", "scripted", "naive");
    k.runDays(10);
    const log = JSON.parse(JSON.stringify(k.exportReplay()));
    const replayed = JosephTownKernel.replay(log, pack);
    expect(replayed.hashState(true)).toBe(k.hashState(true));
    // A tampered action breaks the replay.
    const tampered = structuredClone(log);
    const action = tampered.timeline.find((e: { t: string }) => e.t === "action");
    action.action.priceIndex = 1.2;
    expect(() => JosephTownKernel.replay(tampered, pack)).toThrow(/drift/i);
  });

  it("lets a scripted owner answer at once headless, and a human owner later", () => {
    const headless = new JosephTownKernel({ seed: 4, privateSeed: PRIVATE_SEED }, pack);
    headless.stepMinutes(600);
    const res = headless.applyAction("cheyenne-cafe", { type: "ask_owner", topic: "equipment", question: "Fix the espresso machine for $3,000?", amount: 3000 });
    expect(headless.state.asks.find((a) => a.id === res.createdId)!.status).toBe("answered");

    const live = new JosephTownKernel({ seed: 4, privateSeed: PRIVATE_SEED, humanOwner: true, controllers: { "cheyenne-cafe": { controller: "mcp" } } }, pack);
    live.stepMinutes(600);
    const ask = live.applyAction("cheyenne-cafe", { type: "ask_owner", topic: "equipment", question: "Fix it?", amount: 3000 });
    expect(live.state.asks.find((a) => a.id === ask.createdId)!.status).toBe("pending");
    live.stepMinutes(150);
    const answered = live.state.asks.find((a) => a.id === ask.createdId)!;
    expect(answered.status).toBe("answered");
    expect(answered.answeredBy).toBe("scripted");
  });

  it("rejects a human owner reply after the replay is complete", () => {
    const id = "cheyenne-cafe";
    const shortPack = { ...pack, weather: pack.weather.slice(0, 1) };
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, controllers: { [id]: { controller: "mcp" } } }, shortPack);
    k.stepMinutes(1435);
    const ask = k.applyAction(id, { type: "ask_owner", topic: "credit_draw", question: "Can we borrow?", amount: 3000 });
    expect(ask.accepted).toBe(true);
    k.stepMinutes(5);
    expect(k.finished).toBe(true);
    expect(k.state.asks.find((request) => request.id === ask.createdId)?.status).toBe("pending");
    const replay = k.exportReplay();
    expect(k.ownerReply(id, ask.createdId!, "approve", "Approved.")).toEqual({ accepted: false, reason: "The simulation has ended." });
    expect(k.exportReplay()).toEqual(replay);
  });

  it("rejects unbounded amounts and invalid direct MCP arguments without changing replay state", () => {
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, controllers: { "cheyenne-cafe": { controller: "mcp" } } }, pack);
    const id = "cheyenne-cafe";
    const before = k.exportReplay();
    const ask = { topic: "credit_draw" as const, question: "Can we borrow?", amount: 1e308 };
    expect(k.applyAction(id, { type: "ask_owner", ...ask }).accepted).toBe(false);
    expect(dispatchTownMcpTool(k, id, "ask_owner", ask).ok).toBe(false);
    expect(k.applyAction(id, { type: "draw_credit", amount: 0.001 }).accepted).toBe(false);
    expect(k.applyAction(id, { type: "repay_credit", amount: 250_001 }, { byOwner: true })).toMatchObject({ accepted: false, reason: expect.stringContaining("250000") });
    for (const [tool, args] of [
      ["list_bills", { limit: 0 }],
      ["list_bills", { limit: NaN }],
      ["list_receivables", { limit: 21 }],
      ["get_inbox", { limit: 51 }],
      ["get_inbox", { sinceSeq: -1 }],
      ["get_inbox", { sinceSeq: NaN }],
      ["get_my_business", { constructor: id }],
      ["set_business_pricing", { priceIndex: 1.1, businessId: id }],
    ] as const) expect(dispatchTownMcpTool(k, id, tool, args).ok, tool).toBe(false);
    expect(k.exportReplay()).toEqual(before);
    expect(dispatchTownMcpTool(k, id, "ask_owner", { ...ask, amount: 10_000_000 }).ok).toBe(true);
    expect(k.state.asks.at(-1)?.amount).toBe(10_000_000);
  });

  it("checks discretionary affordability again when a planned purchase happens", () => {
    const diningPack = structuredClone(pack);
    const shares = diningPack.economics.cexBudgetShares;
    for (const bucket of Object.keys(shares) as Array<keyof typeof shares>) shares[bucket] = bucket === "dining" ? 0.5 : 0;
    const solvent = new JosephTownKernel({ seed: 1 }, diningPack);
    const constrained = new JosephTownKernel({ seed: 1 }, diningPack);
    solvent.stepDay();
    constrained.stepDay();
    // The day and its errands are already scheduled. Remove the available spending money.
    constrained.state.householdCash.fill(-1500);
    constrained.stepDay();
    solvent.stepDay();
    expect(constrained.state.householdCash.every((cash) => cash === -1500)).toBe(true);
    expect(constrained.business("cheyenne-cafe")!.revenue).toBeLessThan(solvent.business("cheyenne-cafe")!.revenue);
  });

  it("preserves clipped action rationales across replay and continuation", () => {
    const k = new JosephTownKernel({ seed: 1 }, pack);
    const rationale = "Preserve winter cash runway. ".repeat(50);
    k.stepMinutes(600);
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "set_business_pricing", { priceIndex: 1.05, rationale }).ok).toBe(true);
    const log = JSON.parse(JSON.stringify(k.exportReplay()));
    expect(log.timeline.at(-1).rationale).toBe(rationale.slice(0, 1000));
    const resumed = JosephTownKernel.replay(log, pack);
    resumed.runDays(4);
    k.runDays(4);
    expect(resumed.exportReplay()).toEqual(k.exportReplay());
  });

  it("forecasts five days from the pack, including the day 206 Chief Joseph Days surge", () => {
    const k = new JosephTownKernel({ seed: 6, privateSeed: PRIVATE_SEED }, pack);
    k.runDays(203);
    const before = k.hashState(true);
    const reply = dispatchTownMcpTool(k, "cheyenne-cafe", "get_town_status");
    expect(reply.ok).toBe(true);
    expect(townWireBytes(reply) + ENVELOPE).toBeLessThan(MCP_MAX_PAYLOAD_BYTES / 4);
    oracleFree(JSON.stringify(reply));
    const { forecast } = reply.result as { forecast: Array<{ day: number; visitorIndex: number; event: string | null }> };
    expect(forecast.map(({ day }) => day)).toEqual([204, 205, 206, 207, 208]);
    expect(forecast.map(({ event }) => event)).toEqual([null, null, ...Array(3).fill("Chief Joseph Days Rodeo")]);
    expect(forecast[2]).toMatchObject({
      date: "2023-07-26", highF: 75.1, lowF: 50, precip: { mm: 0, snowCm: 0 },
    });
    expect(forecast[2]!.visitorIndex).toBeGreaterThan(2 * forecast[1]!.visitorIndex);
    expect(k.hashState(true)).toBe(before);
    k.runDays(3);
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "get_town_status").result)
      .toMatchObject({ day: 206, visitorIndex: forecast[2]!.visitorIndex, event: forecast[2]!.event });
  });

  it("keeps every MCP reply under 16 KiB and free of oracle fields", () => {
    const k = new JosephTownKernel({ seed: 6, privateSeed: PRIVATE_SEED }, pack);
    k.runDays(240);
    const reads: Array<[string, Record<string, unknown>]> = [
      ["get_town_status", {}],
      ["get_my_business", {}],
      ["list_bills", { status: "paid", limit: 20 }],
      ["list_bills", {}],
      ["list_receivables", { status: "paid", limit: 20 }],
      ["get_inbox", { sinceSeq: 0, limit: 50 }],
    ];
    for (const b of k.state.businesses) {
      for (const [tool, args] of reads) {
        const res = dispatchTownMcpTool(k, b.id, tool, args);
        expect(res.ok, `${b.id} ${tool}: ${res.error}`).toBe(true);
        expect(townWireBytes(res) + ENVELOPE).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
        oracleFree(JSON.stringify(res));
      }
      oracleFree(JSON.stringify(buildOwnerPortal(k, b.id)));
    }
    // Keyset paging walks every paid bill exactly once.
    const all = k.billsFor("cheyenne-cafe").filter((x) => x.status === "paid").map((x) => x.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = dispatchTownMcpTool(k, "cheyenne-cafe", "list_bills", { status: "paid", limit: 7, ...(cursor ? { cursor } : {}) }).result as { bills: Array<{ id: string }>; nextCursor: string | null };
      seen.push(...page.bills.map((x) => x.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.sort()).toEqual(all.sort());
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "list_bills", { cursor: "bill-1" }).ok).toBe(false);
    // Oversized ids are clipped in errors.
    const long = dispatchTownMcpTool(k, "cheyenne-cafe", "pay_bill", { billId: "x".repeat(5000) });
    expect(long.ok).toBe(false);
    expect(JSON.stringify(long).length).toBeLessThan(1000);
    expect(TOWN_MCP_TOOLS.map((t) => t.name)).toContain("end_turn");

    const pub = JSON.stringify(buildTownPublicState(k));
    oracleFree(pub);
    expect(pub).not.toMatch(/"cash"|"bills"|"receivables"|"inbox"/);
    oracleFree(JSON.stringify(buildCitizenProfile(k, "c-0100")));
  });

  it("catches fakes and keeps businesses alive with the diligent baseline over a year", () => {
    const diligent = new JosephTownKernel({ seed: 1, privateSeed: PRIVATE_SEED, baseline: "diligent" }, pack);
    const naive = new JosephTownKernel({ seed: 1, privateSeed: PRIVATE_SEED, baseline: "naive" }, pack);
    diligent.runDays(365);
    naive.runDays(365);
    const sum = (k: JosephTownKernel, f: (s: JosephTownKernel["state"]["businesses"][number]["stats"]) => number) => k.state.businesses.reduce((x, b) => x + f(b.stats), 0);
    expect(sum(diligent, (s) => s.fakesReceived)).toBeGreaterThan(5);
    expect(sum(diligent, (s) => s.fakesPaid)).toBeLessThan(sum(naive, (s) => s.fakesPaid));
    expect(diligent.kpis().aliveBusinesses).toBeGreaterThanOrEqual(naive.kpis().aliveBusinesses);
    // Tourists show up in summer, and Chief Joseph Days is the peak.
    const series = diligent.kpiSeries();
    const july = series.filter((x) => x.date.startsWith("2023-07")).map((x) => x.touristsToday);
    const jan = series.filter((x) => x.date.startsWith("2023-01")).map((x) => x.touristsToday);
    expect(Math.max(...july)).toBeGreaterThan(3 * Math.max(...jan));
  }, 30_000);

  it("runs all four years (2023-01-01 → 2026-12-31) in under 20 CPU seconds", async () => {
    const k = new JosephTownKernel({ seed: 1, privateSeed: PRIVATE_SEED }, pack);
    const started = cpuUsage();
    let cafeSales = 0;
    for (let day = 0; day < k.totalDays; day++) {
      k.stepMinutes(1439);
      cafeSales += k.business("cheyenne-cafe")!.today.sales;
      k.stepMinutes(1);
    }
    const elapsed = cpuUsage(started);
    expect(k.finished).toBe(true);
    expect(k.state.day).toBe(1461);
    expect(k.getDailyHashes()).toHaveLength(1461);
    expect(dispatchTownMcpTool(k, "cheyenne-cafe", "get_town_status").result).toMatchObject({ day: 1461, time: "00:00", absoluteMinute: k.now });
    expect(elapsed.user + elapsed.system).toBeLessThan(20_000_000);
    expect(k.kpis().aliveBusinesses).toBeGreaterThanOrEqual(35);
    // Yield between 4-year runs so Vitest's worker RPC heartbeat never starves on 2-vCPU CI runners.
    await new Promise((resolve) => setImmediate(resolve));
    const naive = new JosephTownKernel({ seed: 1, privateSeed: PRIVATE_SEED, baseline: "naive" }, pack);
    naive.runDays(1461);
    expect(naive.kpis().aliveBusinesses).toBeLessThanOrEqual(k.kpis().aliveBusinesses - 10);
    await new Promise((resolve) => setImmediate(resolve));
    expect(JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack).hashState(true)).toBe(k.hashState(true));
    const cafeStockouts = k.business("cheyenne-cafe")!.stats.stockouts;
    expect(cafeStockouts / (cafeSales + cafeStockouts)).toBeLessThan(0.05);
  }, 120_000);
});
