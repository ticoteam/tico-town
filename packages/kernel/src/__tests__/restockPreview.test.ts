import { expect, it } from "vitest";
import { buildOwnerPortal, JosephTownKernel } from "../index.js";
import { planRestock } from "../town/townReplenishment.js";

const shop = "cheyenne-cafe";
function setup() {
  const k = new JosephTownKernel({ seed: 8, privateSeed: 274, policyMode: "scoped",
    controllers: { [shop]: { controller: "mcp" } } });
  const b = k.business(shop)!;
  return { k, b };
}

it("uses observations from completed days and reconstructs them on a cold replay", () => {
  const { k, b } = setup();
  expect(planRestock(k, b.idx)).toBeNull();
  k.runDays(6);
  const before = k.hashState(true);
  const p = planRestock(k, b.idx);
  expect(p).toMatchObject({ sampleDays: 6, deliveryHour: 10 });
  expect(p!.dailyUnits).toBeGreaterThanOrEqual(p!.beforeTen);
  expect(k.hashState(true)).toEqual(before);
  const replay = JosephTownKernel.replay(k.exportReplay());
  expect(buildOwnerPortal(replay, shop).restockPlan).toEqual(p);
});

it("never treats a late delivery as a way to catch up yesterday's missed sales", () => {
  const { k, b } = setup();
  b.dailyUnits = [50];
  b.dailyStockoutUnits = [30];
  b.inventory = 0;
  b.recentSpoiledUnits = [0];
  b.orders = [];
  const preview = () => planRestock(k, b.idx, 1)!;
  const p = preview();
  expect(p).toMatchObject({ dailyUnits: 80, atRiskBeforeArrival: 80, suggestedUnits: 160 });
  const order = k.applyAction(shop, { type: "order_wholesale", units: p.suggestedUnits });
  expect(order).toMatchObject({ accepted: true, detail: { total: p.cost, arriveDay: p.arrivalDay } });
  expect(preview()).toMatchObject({ scheduledUnits: 160, suggestedUnits: 0, atRiskBeforeArrival: 80 });
  b.orders[0]!.arriveDay = k.state.day;
  expect(preview()).toMatchObject({ suggestedUnits: 80, atRiskBeforeArrival: 0 });
});

it("scales down for spoilage and will not quote an order that consumes the payroll reserve", () => {
  const { k, b } = setup();
  b.dailyUnits = [80];
  b.dailyStockoutUnits = [0];
  b.inventory = 0;
  b.recentSpoiledUnits = [30];
  b.orders = [];
  expect(planRestock(k, b.idx, 2)).toMatchObject({ bufferDays: 0.5, suggestedUnits: 120 });
  b.cash = k.upcomingPayrollReserve(b.idx);
  expect(planRestock(k, b.idx)).toMatchObject({ suggestedUnits: 0, cost: 0 });
  expect(() => planRestock(k, b.idx, -1)).toThrow();
});
