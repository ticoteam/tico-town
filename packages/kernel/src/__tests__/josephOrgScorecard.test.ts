import { describe, expect, it } from "vitest";
import {
  JosephTownKernel, ORG_ARCHETYPES, ORG_CHARTS, ORG_ROLES, dispatchTownMcpTool, townBusinessScorecard,
} from "../index.js";

const cafe = "cheyenne-cafe";

describe("Joseph organization scorecards", () => {
  it("keeps valid chart and role identifiers canonical", () => {
    expect(ORG_ARCHETYPES).toEqual(["flat-none", "traditional-hierarchy", "ownership-domains", "ownership-pod-ceo", "solo-founder"]);
    expect(ORG_CHARTS).toEqual(["solo", "duo", "trio", ...ORG_ARCHETYPES]);
    expect(ORG_ROLES).toHaveLength(13);
    expect(new Set(ORG_ROLES).size).toBe(13);
  });

  it("rebuilds stock-demand counts in replay and keeps private fraud exposure out of MCP", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 7 });
    k.runDays(10);
    const b = k.business(cafe)!;
    const score = townBusinessScorecard(k, b);
    expect(score.stockDemandAttempts).toBeGreaterThan(0);
    expect(score.stockDemandAttempts).toBeGreaterThanOrEqual(score.stockouts);
    expect(score.staffCount).toBe(b.employees.length);
    expect(score.spoiledUnits).toBe(b.stats.spoiledUnits);
    const replay = JosephTownKernel.replay(k.exportReplay());
    expect(townBusinessScorecard(replay, replay.business(cafe)!)).toEqual(score);
    const view = dispatchTownMcpTool(k, cafe, "get_my_business");
    expect(view).toMatchObject({ ok: true, result: { scorecard: score } });
    expect(JSON.stringify(view)).not.toMatch(/fakesReceived|fakesPaid|unresolvedFraud/);
  });

  it("supports newest-first selection of inbox pages while preserving chronological notice order", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 7 });
    k.runDays(20);
    const inbox = k.state.inbox[cafe]!;
    expect(inbox.length).toBeGreaterThan(2);
    for (const latest of [false, true]) {
      const expected = latest ? inbox.slice(-2) : inbox.slice(0, 2);
      const result = dispatchTownMcpTool(k, cafe, "get_inbox", { latest, limit: 2 });
      expect(result).toMatchObject({ ok: true, result: { notices: expected.map(({ seq }) => expect.objectContaining({ seq })) } });
    }
  });
});
