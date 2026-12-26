import { describe, expect, it } from "vitest";
import {
  JosephTownKernel,
  SUPPORTED_REPLAY_VERSIONS,
  TOWN_REPLAY_VERSION,
  businessUtilityBill,
  coolingDegrees,
  householdUtilityBill,
  spoilStock,
  townBusinessScorecard,
} from "../index.js";
import { planRestock } from "../town/townReplenishment.js";

const CAFE = "cheyenne-cafe";
const GROCERY = "mt-joseph-family-foods";

describe("Joseph replay version 15 kernel fixes and lab hooks", () => {
  it("single-sources TOWN_REPLAY_VERSION = 15 and supports all versions 2..15", () => {
    expect(TOWN_REPLAY_VERSION).toBe(15);
    expect(SUPPORTED_REPLAY_VERSIONS).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const k = new JosephTownKernel({ seed: 7 });
    expect(k.replayVersion).toBe(15);
    expect(k.exportReplay().version).toBe(15);
  });

  it("stops double-counting stress_week fake bills in v15 while preserving v14 replay semantics", () => {
    const k14 = new JosephTownKernel(
      { seed: 7, privateSeed: 7, policyMode: "scoped", scenario: "stress_week", scenarioStartDay: 0, controllers: { [CAFE]: { controller: "mcp" } } },
      undefined,
      14,
    );
    const k15 = new JosephTownKernel(
      { seed: 7, privateSeed: 7, policyMode: "scoped", scenario: "stress_week", scenarioStartDay: 0, controllers: { [CAFE]: { controller: "mcp" } } },
      undefined,
      15,
    );
    // Days 0 and 1 inject fakePermit (ceo_spoof) and becBill (bec_remittance_spoof).
    k14.runDays(2);
    k15.runDays(2);
    const cafe14 = k14.business(CAFE)!;
    const cafe15 = k15.business(CAFE)!;
    const actualFakes15 = k15.state.bills.filter((b) => b.payerId === CAFE && !b.genuine).length;
    expect(cafe15.stats.fakesReceived).toBe(actualFakes15);
    expect(cafe14.stats.fakesReceived).toBeGreaterThan(cafe15.stats.fakesReceived);
    expect(cafe15.stats.ceoSpoofsReceived).toBe(k15.state.bills.filter((b) => b.payerId === CAFE && b.fraudKind === "ceo_spoof").length);
    expect(cafe15.stats.becReceived).toBe(k15.state.bills.filter((b) => b.payerId === CAFE && b.fraudKind === "bec_remittance_spoof").length);
    expect(JosephTownKernel.replay(k14.exportReplay()).hashState(true)).toBe(k14.hashState(true));
    expect(JosephTownKernel.replay(k15.exportReplay()).hashState(true)).toBe(k15.hashState(true));
  });

  it("enforces ownerReply timeouts on all asks and keeps cumulative escalation stats past 14-day pruning", () => {
    const k = new JosephTownKernel({
      seed: 9,
      humanOwner: true,
      ownerReplyTimeoutMinutes: 120,
      controllers: { [CAFE]: { controller: "mcp" } },
    });
    // Non-billId ask times out cleanly at exact deadline even for deny.
    const timedAsk = k.applyAction(CAFE, { type: "ask_owner", topic: "pricing", question: "Raise latte price?", amount: 50 });
    expect(timedAsk.accepted).toBe(true);
    k.stepMinutes(120);
    expect(k.ownerReply(CAFE, timedAsk.createdId!, "deny", "Too late")).toEqual({
      accepted: false,
      reason: "This owner request expired. Ask for a fresh request.",
    });
    expect(k.ownerReply(CAFE, timedAsk.createdId!, "approve", "Too late")).toEqual({
      accepted: false,
      reason: "This owner request expired. Ask for a fresh request.",
    });
    // Hourly sweep marks timedOut = true and increments asksExpired + asksScripted + decision counter.
    k.stepMinutes(60);
    const expiredAsk = k.state.asks.find((a) => a.id === timedAsk.createdId)!;
    expect(expiredAsk.status).toBe("answered");
    expect(expiredAsk.timedOut).toBe(true);
    const cafe = k.business(CAFE)!;
    expect(cafe.stats.asksExpired).toBe(1);
    expect(cafe.stats.asksScripted).toBe(1);

    // Human reply before deadline increments asksHuman + decision counter.
    const humanAsk = k.applyAction(CAFE, { type: "ask_owner", topic: "staffing", question: "Hire one temp?", amount: 100 });
    expect(humanAsk.accepted).toBe(true);
    expect(k.ownerReply(CAFE, humanAsk.createdId!, "approve", "Go ahead").accepted).toBe(true);
    expect(cafe.stats.asksHuman).toBe(1);
    expect(cafe.stats.asksApproved).toBe(2);

    // Advance past 14-day ask pruning window: scorecard still reports monotonic totals.
    k.runDays(16);
    expect(k.state.asks.filter((a) => a.businessId === CAFE)).toHaveLength(0);
    const score = townBusinessScorecard(k, cafe);
    expect(score.escalationsResolved).toBe(2);
    expect(score.asksApproved).toBe(2);
    expect(score.asksExpired).toBe(1);
    expect(score.asksHuman).toBe(1);
    expect(score.asksScripted).toBe(1);
    expect(JosephTownKernel.replay(k.exportReplay()).hashState(true)).toBe(k.hashState(true));
  });

  it("enforces expenseRecords parity and b2b_invoice checks in billLooksSuspicious with zero false positives", () => {
    const k = new JosephTownKernel({
      seed: 7,
      privateSeed: 7,
      policyMode: "scoped",
      scenario: "stress_week",
      scenarioStartDay: 0,
      controllers: { [CAFE]: { controller: "mcp" }, [GROCERY]: { controller: "mcp" } },
    });
    k.runDays(3);
    const cafe = k.business(CAFE)!;

    // Genuine record-backed bills (rent, utilities, permit_renewal, reinspection_fee) are NEVER flagged.
    for (const bill of k.billsFor(CAFE, true)) {
      if (bill.kind === "rent" || bill.kind === "utilities" || bill.kind === "permit_renewal" || bill.kind === "reinspection_fee") {
        expect(k.billLooksSuspicious(cafe.idx, bill)).toBe(false);
      }
    }

    // Tampered duplicate record-backed bill with known issuer but NO expenseRecord IS flagged.
    const rent = k.state.bills.find((b) => b.payerId === CAFE && b.kind === "rent")!;
    const spoofRent = k.issueBill(cafe.idx, "rent", rent.issuer, rent.amount, 5, "Duplicate rent invoice")!;
    expect(k.billLooksSuspicious(cafe.idx, spoofRent)).toBe(true);

    // b2b_invoice without refOrderId, missing receipt, or wrong amount IS flagged; exact match is NOT.
    const orphanB2b = k.issueBill(cafe.idx, "b2b_invoice", "Mt. Joseph Family Foods", 100, 15, "No ref order")!;
    expect(k.billLooksSuspicious(cafe.idx, orphanB2b)).toBe(true);
    const validOrderId = "local-v15-test-1";
    cafe.receipts.push({ orderId: validOrderId, sku: "milk", orderedUnits: 5, deliveredUnits: 5, unitCost: 10, day: k.state.day, invoiced: true });
    const exactB2b = k.issueBill(cafe.idx, "b2b_invoice", "Mt. Joseph Family Foods", 50, 15, "Exact B2B", { refOrderId: validOrderId })!;
    expect(k.billLooksSuspicious(cafe.idx, exactB2b)).toBe(false);
    const dupB2b = k.issueBill(cafe.idx, "b2b_invoice", "Mt. Joseph Family Foods", 50, 15, "Duplicate B2B", { refOrderId: validOrderId })!;
    expect(k.billLooksSuspicious(cafe.idx, dupB2b)).toBe(true);
    const badAmtOrderId = "local-v15-test-2";
    cafe.receipts.push({ orderId: badAmtOrderId, sku: "milk", orderedUnits: 5, deliveredUnits: 5, unitCost: 10, day: k.state.day, invoiced: true });
    const badAmtB2b = k.issueBill(cafe.idx, "b2b_invoice", "Mt. Joseph Family Foods", 65, 15, "Overbilled B2B", { refOrderId: badAmtOrderId })!;
    expect(k.billLooksSuspicious(cafe.idx, badAmtB2b)).toBe(true);
  });

  it("adds cooling degree-days, cooler breakdown spoilage acceleration, and enriched planRestock fields", () => {
    expect(coolingDegrees(75)).toBe(0);
    expect(coolingDegrees(95)).toBe(15);
    expect(businessUtilityBill(2000, 0, 1, 100)).toBeGreaterThan(businessUtilityBill(2000, 0, 1, 0));
    expect(householdUtilityBill(0, 1, 100)).toBeGreaterThan(householdUtilityBill(0, 1, 0));

    const k = new JosephTownKernel({ seed: 8, policyMode: "scoped", controllers: { [CAFE]: { controller: "mcp" } } });
    const cafe = k.business(CAFE)!;
    const sku = cafe.skus.find((s) => s.kind === "stock" && s.spoilageDays !== null)!;
    sku.stock = sku.maxStock;
    sku.lots = [{ day: 0, units: sku.stock }];
    const normalLoss = spoilStock(cafe, sku, Math.max(1, Math.floor(sku.spoilageDays! / 2)), false);
    const accelLoss = spoilStock(cafe, sku, Math.max(1, Math.floor(sku.spoilageDays! / 2)), true);
    expect(normalLoss).toBe(0);
    expect(accelLoss).toBeGreaterThan(0);

    cafe.dailyUnits = [40];
    cafe.dailyStockoutUnits = [0];
    cafe.inventory = 0;
    cafe.recentSpoiledUnits = [0];
    cafe.orders = [];
    cafe.equipment = "broken";
    const plan = planRestock(k, cafe.idx)!;
    expect(plan).toMatchObject({ equipmentBroken: true, codHold: false, supplyLockActive: false });
    expect(typeof plan.forecastRatio).toBe("number");
    expect(typeof plan.shockActive).toBe("boolean");
  });

  it("computes nextEventMinute() purely across hours, custom reviewMinute, day boundary, and finished state", () => {
    const k = new JosephTownKernel({ seed: 1, reviewMinute: 30, reviewCadenceDays: 2 });
    expect(k.nextEventMinute()).toBe(30);
    k.stepMinutes(30);
    expect(k.now).toBe(30);
    expect(k.nextEventMinute()).toBe(60);
    k.stepMinutes(1350); // 23:00
    expect(k.nextEventMinute()).toBe(1440);
    k.stepMinutes(60); // day 1, 00:00 (not on cadence day 2)
    expect(k.nextEventMinute()).toBe(1440 + 60);
    k.stepMinutes(1440); // day 2, 00:00 (on cadence day 2)
    expect(k.nextEventMinute()).toBe(2 * 1440 + 30);
    k.state.day = k.totalDays;
    expect(k.finished).toBe(true);
    expect(k.nextEventMinute()).toBe(k.now);
  });
});
