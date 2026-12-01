import { describe, expect, it } from "vitest";
import { MarketKernel, createScriptedMarketAgents, runMarketAgentTurn } from "../index.js";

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
});
