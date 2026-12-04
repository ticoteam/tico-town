import { describe, expect, it } from "vitest";
import {
  JosephTownKernel, ORG_ARCHETYPES, ORG_CHARTS, ORG_ROLES, dispatchTownMcpTool, loadJosephOregonPack, townBusinessScorecard, townMoney,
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

  it("counts outstanding rent, utilities, late fees, and prior shifts through suspension", () => {
    const k = new JosephTownKernel({ seed: 7, controllers: { [cafe]: { controller: "mcp" } } }, undefined, 4);
    // Leave January's rent and utilities unpaid until February's rent becomes overdue.
    k.runDays(36);
    const b = k.business(cafe)!;
    const overhead = k.billsFor(cafe, true).filter(({ kind }) => kind === "rent" || kind === "utilities");
    expect(overhead).toHaveLength(4);
    expect(b.status).toBe("active");
    const before = townBusinessScorecard(k, b);
    expect(before.unpaidPayroll).toBeGreaterThan(0);
    k.stepMinutes(1);
    expect(b.status).toBe("suspended");
    const suspended = townBusinessScorecard(k, b);
    const overdueOverhead = k.billsFor(cafe, true).filter(({ kind }) => kind === "rent" || kind === "utilities");
    expect(suspended.unpaidPayroll).toBe(before.unpaidPayroll);
    expect(suspended.unpaidOverhead).toBeCloseTo(overdueOverhead.reduce((total, bill) => total + k.totalDue(bill), 0), 2);
    expect(suspended.unpaidOverhead).toBeGreaterThan(before.unpaidOverhead);
    const cashProfit = k.monthlyPnl(cafe).reduce((total, month) => total + month.net, b.month.net);
    expect(suspended.profit).toBeCloseTo(cashProfit - suspended.unpaidPayroll - suspended.unpaidOverhead, 2);
    const paid = b.payrollThisMonth;
    k.runDays(5);
    expect(b.status).toBe("suspended");
    expect(b.payrollThisMonth - paid).toBeCloseTo(suspended.unpaidPayroll, 2);
    const after = townBusinessScorecard(k, b);
    expect(after.unpaidPayroll).toBe(0);
    expect(after.profit).toBeCloseTo(suspended.profit - (after.unpaidOverhead - suspended.unpaidOverhead), 2);
    const replay = JosephTownKernel.replay(k.exportReplay());
    expect(townBusinessScorecard(replay, replay.business(cafe)!)).toEqual(after);
  });

  it.each([
    { version: 2, partialHash: "0e16db378e29d9", fullHash: "0614ee26340f47" },
    { version: 3, partialHash: "1844feac26e524", fullHash: "197d5834d5d549" },
  ] as const)("retains partial Friday wages through version $version replay and the next full payroll", ({ version, partialHash, fullHash }) => {
    const k = new JosephTownKernel({ seed: 7, controllers: { [cafe]: { controller: "mcp" } } }, loadJosephOregonPack(), version);
    k.runDays(5);
    k.stepMinutes(17 * 60);
    const b = k.business(cafe)!;
    const employee = b.employees.find(({ owner, citizen }) => !owner && citizen >= 0)!;
    // Use a recorded owner action to leave exactly $100 available at the Friday cutoff.
    expect(k.applyAction(cafe, {
      type: "manage_staff", action: "give_bonus", citizenId: k.population.citizens[employee.citizen]!.id, amount: townMoney(b.cash - 100),
    }, { byOwner: true }).accepted).toBe(true);
    const before = townBusinessScorecard(k, b);
    expect(before.unpaidPayroll).toBe(3444.63);
    const paidBefore = b.payrollThisMonth;
    k.stepMinutes(1);
    expect(townMoney(b.payrollThisMonth - paidBefore)).toBe(100);
    expect(k.operatingCostsOwed(b).unpaidPayroll).toBe(3344.63);
    expect(townBusinessScorecard(k, b)).toMatchObject({ unpaidPayroll: 3344.63, profit: before.profit });
    // These hashes were recorded with the original payroll settlement rules.
    expect(k.exportReplay()).toMatchObject({ version, finalHash: partialHash });
    const partialReplay = JosephTownKernel.replay(k.exportReplay());
    expect(townBusinessScorecard(partialReplay, partialReplay.business(cafe)!)).toEqual(townBusinessScorecard(k, b));

    expect(k.applyAction(cafe, { type: "draw_credit", amount: 10_000 }, { byOwner: true }).accepted).toBe(true);
    k.stepMinutes(7 * 1440);
    expect(b.missedPayrollStreak).toBe(0);
    expect(b.stats.missedPayrolls).toBe(1);
    expect(k.operatingCostsOwed(b).unpaidPayroll).toBe(3344.63);
    expect(k.exportReplay()).toMatchObject({ version, finalHash: fullHash });
    const fullReplay = JosephTownKernel.replay(k.exportReplay());
    expect(townBusinessScorecard(fullReplay, fullReplay.business(cafe)!)).toEqual(townBusinessScorecard(k, b));
  });

  it("values inventory and open receivables, deducting verified bills, wages, overhead and debt once", () => {
    const k = new JosephTownKernel({ seed: 7, controllers: { [cafe]: { controller: "mcp" } } });
    const b = k.business(cafe)!;
    const starting = k.netWorth(b);
    expect(k.netWorthDelta(b)).toBe(0);
    b.cash = 10_000;
    b.credit.principal = 1_000;
    b.credit.billedPrincipal = 200;
    b.employees[0]!.hoursThisWeek = 5;
    k.state.receivables.push({
      id: "ar-1", businessId: cafe, contractId: "contract-1", debtor: "Buyer", amount: 400,
      issuedMinute: 0, dueMinute: 1440, status: "collecting", nudges: 1, behavior: "late",
    });
    k.state.receivables.push({ ...k.state.receivables[0]!, id: "ar-2", amount: 900, status: "paid" });
    const rent = k.issueBill(b.idx, "rent", k.landlordName(b.idx), 750, 7, "Rent")!;
    const wholesale = k.issueBill(b.idx, "wholesale_invoice", k.economics(b.idx).wholesaler, 190, 7, "Stock")!;
    k.issueBill(b.idx, "wholesale_invoice", k.economics(b.idx).wholesaler, 800, 7, "Duplicate", { genuine: false });
    k.issueBill(b.idx, "loan_payment", "STCU", 220, 7, "Principal and interest", { principal: 200 });
    const { unpaidPayroll } = k.operatingCostsOwed(b);
    const inventory = b.skus.reduce((total, sku) => total + sku.stock * k.unitCost(b.idx, sku), 0);
    const expected = townMoney(10_000 + inventory + 400 - 750 - 190 - 20 - unpaidPayroll - 1000);
    expect(k.netWorth(b)).toBe(expected);
    expect(k.netWorthDelta(b)).toBe(townMoney(expected - starting));
    for (const bill of [rent, wholesale]) expect(k.applyAction(cafe, { type: "pay_bill", billId: bill.id }).accepted).toBe(true);
    expect(k.netWorth(b)).toBe(expected);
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
