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

  it("runs all four years (2023-01-01 → 2026-11-30) in under 15 seconds", () => {
    const k = new JosephTownKernel({ seed: 1, privateSeed: PRIVATE_SEED }, pack);
    const started = performance.now();
    k.runToEnd();
    const elapsed = performance.now() - started;
    expect(k.finished).toBe(true);
    expect(k.state.day).toBe(1430);
    expect(k.getDailyHashes()).toHaveLength(1430);
    expect(elapsed).toBeLessThan(15_000);
    expect(k.kpis().aliveBusinesses).toBeGreaterThan(20);
  }, 60_000);
});
