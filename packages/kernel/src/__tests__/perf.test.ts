import { describe, expect, it } from "vitest";
import {
  MCP_MAX_PAYLOAD_BYTES,
  MarketKernel,
  createScriptedMarketAgents,
  dispatchMarketMcpTool,
  marketMcpTools,
  runMarketAgentTurn,
} from "../index.js";

const WEEK_STEPS = (7 * 24 * 60) / 5; // 2,016 five-minute turns

describe("performance gate", () => {
  it("runs 250 scripted businesses for one sim week in under 30 s with healthy trade", () => {
    const started = performance.now();
    const kernel = MarketKernel.createTicoTown(2026, { scaleCount: 250 });
    const agents = createScriptedMarketAgents(kernel.getReadOnlyView());
    runMarketAgentTurn(kernel, agents);
    for (let i = 0; i < WEEK_STEPS; i++) {
      kernel.tick(5);
      runMarketAgentTurn(kernel, agents);
    }
    const elapsed = performance.now() - started;
    console.log(`perf gate: 250 entities × ${WEEK_STEPS} turns in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(30_000);

    const view = kernel.getReadOnlyView();
    expect(view.minute).toBe(7 * 24 * 60);
    expect(kernel.getDailyStateHashes()).toHaveLength(7);
    const board = kernel.getLeaderboard();
    const sum = (type: string, key: "deliveriesCompleted" | "revenue") =>
      board.filter((e) => e.type === type).reduce((s, e) => s + e[key], 0);
    expect(sum("courier", "deliveriesCompleted")).toBeGreaterThan(5_000);
    expect(sum("stand", "revenue")).toBeGreaterThan(100_000);
    expect(board.filter((e) => e.type === "stand" && e.revenue > 0).length).toBeGreaterThan(100);
    // Hot state tracks live work, not the whole week.
    expect(view.orders.length).toBeLessThan(1_000);
    expect(view.bids.length).toBeLessThan(20_000);
  }, 60_000);

  it("runs 1,000 businesses and 12,000 cohort citizens with bills, credit, AR, and capacity for 288 turns in under 20 s", () => {
    const started = performance.now();
    const kernel = MarketKernel.createTicoTown(2026, { scaleCount: 1000, enableMacro: true });
    const agents = createScriptedMarketAgents(kernel.getReadOnlyView());
    for (let i = 0; i < 288; i++) {
      runMarketAgentTurn(kernel, agents);
      kernel.tick(5);
    }
    const elapsed = performance.now() - started;
    console.log(`macro perf gate: 1,000 entities + 12,000 citizens × 288 turns in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(20_000);

    const view = kernel.getReadOnlyView();
    expect(view.entities).toHaveLength(1000);
    expect(view.cohorts!.populationSize).toBe(12_000);
    expect(view.cohorts!.served).toBeGreaterThan(1_000);
    expect(view.finance!.receivables.length).toBeGreaterThan(0);

    // Every MCP read tool stays under the wire cap for every kind of business.
    const wire = (res: { ok: boolean }) =>
      Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "\u0001".repeat(128), result: { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok } }));
    const reads = marketMcpTools({ bills: true, finance: true, capacity: true })
      .map((t) => t.name)
      .filter((name) => /^(get|list|search)_/.test(name));
    expect(reads).toHaveLength(7);
    for (const type of ["stand", "courier", "supplier"]) {
      const viewer = view.entities.find((e) => e.type === type)!.id;
      for (const tool of reads) {
        const res = dispatchMarketMcpTool(kernel, viewer, tool, {});
        expect(res.ok, `${viewer} ${tool}`).toBe(true);
        expect(wire(res), `${viewer} ${tool}`).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
      }
    }
  }, 60_000);
});
