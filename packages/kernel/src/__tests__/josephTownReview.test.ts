import { describe, expect, it } from "vitest";
import {
  JosephTownKernel,
  buildCitizenProfile,
  buildOwnerPortal,
  buildTownPublicState,
  dispatchTownMcpTool,
  loadJosephOregonPack,
  runTownPolicyReview,
  type TownBill,
  type TownBusinessState,
} from "../index.js";

/** Regression tests for the PR #10 Round 1 review findings (S1–S14). */

const pack = loadJosephOregonPack();
const PRIVATE_SEED = 424_242;
const CAFE = "cheyenne-cafe";
const kernel = (extra: Partial<ConstructorParameters<typeof JosephTownKernel>[0]> = {}, p = pack) => new JosephTownKernel({ seed: 7, privateSeed: PRIVATE_SEED, ...extra }, p);
const biz = (k: JosephTownKernel, id: string) => k.state.businesses.findIndex((b) => b.id === id);
/** Steps to `minute` of the current day (no-op if already there). */
const stepTo = (k: JosephTownKernel, minute: number) => {
  if (minute > k.state.minute) k.stepMinutes(minute - k.state.minute);
};
// Kernel internals the tests peek at (read-only).
type Internals = { empShift: Map<object, [number, number]>; empHours: Map<object, number>; closeBusiness(bi: number, reason: string): void };
const internals = (k: JosephTownKernel) => k as unknown as Internals;

describe("S1: reads never mutate state", () => {
  it("leaves the hash unchanged when the god view, portals, and MCP reads run at midnight, and replay still matches", () => {
    const k = kernel();
    const quiet = kernel();
    k.stepDay();
    quiet.stepDay();
    const before = k.hashState(true);
    buildTownPublicState(k);
    buildOwnerPortal(k, CAFE);
    buildCitizenProfile(k, "c-0042");
    for (const tool of ["get_town_status", "get_my_business", "list_bills", "get_inbox", "list_receivables"]) expect(dispatchTownMcpTool(k, CAFE, tool, {}).ok).toBe(true);
    k.dayContext();
    k.kpis();
    k.movers();
    expect(k.hashState(true)).toBe(before);
    expect(k.hashState(true)).toBe(quiet.hashState(true));
    k.stepDay();
    buildTownPublicState(k);
    quiet.stepDay();
    expect(k.hashState(true)).toBe(quiet.hashState(true));
    const replayed = JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack);
    expect(replayed.hashState(true)).toBe(k.hashState(true));
  });
});

describe("S2: cold start", () => {
  it("serves get_my_business and the owner portal as the very first call on a fresh kernel", () => {
    const k = kernel();
    const fresh = kernel().hashState(true);
    const res = dispatchTownMcpTool(k, CAFE, "get_my_business", {});
    expect(res.ok).toBe(true);
    expect((res.result as { openNow: boolean }).openNow).toBe(false);
    expect(buildOwnerPortal(kernel(), CAFE).id).toBe(CAFE);
    expect(k.hashState(true)).toBe(fresh);
  });
});

describe("S3: private wholesale outcomes are business-local", () => {
  it("does not shift another business's short shipments or fakes when an unrelated action happens", () => {
    const a = kernel();
    const b = kernel();
    a.runDays(5);
    b.runDays(5);
    stepTo(b, 600);
    stepTo(a, 600);
    // Unrelated activity at a different business burns global ids in arm B only.
    for (let i = 0; i < 5; i++) expect(b.applyAction("arrowhead-chocolates", { type: "ask_owner", topic: "other", question: `Note ${i}` }).accepted).toBe(true);
    a.runDays(90);
    b.runDays(90);
    const shape = (k: JosephTownKernel) => {
      const cafe = k.business(CAFE)!;
      return {
        receipts: cafe.receipts.map((r) => [r.orderedUnits, r.deliveredUnits, r.day]),
        fakes: cafe.stats.fakesReceived,
        shorts: cafe.stats.shortShipmentsReconciled,
        orders: cafe.orderSeq,
      };
    };
    expect(shape(b)).toEqual(shape(a));
    expect(shape(a).orders).toBeGreaterThan(10);
    // The window has private outcomes to perturb: at least one short shipment or fake.
    expect(shape(a).receipts.some(([o, d]) => d! < o!) || shape(a).fakes > 0).toBe(true);
  });
});

describe("S4: bounded state under spam", () => {
  it("caps owner asks per day, keeps rejected calls and end_turn out of the replay log, and refuses double temp bookings", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    const before = k.getTimeline().length;
    let accepted = 0;
    for (let i = 0; i < 40; i++) if (k.applyAction(CAFE, { type: "ask_owner", topic: "other", question: "Same minute?" }).accepted) accepted++;
    expect(accepted).toBe(24);
    for (let i = 0; i < 500; i++) k.applyAction(CAFE, { type: "pay_bill", billId: `bill-${i}x` });
    for (let i = 0; i < 500; i++) k.applyAction(CAFE, { type: "end_turn" });
    expect(k.getTimeline().length - before).toBe(24);
    expect(k.applyAction(CAFE, { type: "hire_temp_staff", count: 2, days: 3 }).accepted).toBe(true);
    expect(k.applyAction(CAFE, { type: "hire_temp_staff", count: 2, days: 3 }).accepted).toBe(false);
    expect(k.state.bills.filter((x) => x.kind === "temp_staffing" && x.payerId === CAFE)).toHaveLength(1);
    // Next day the ask budget resets.
    k.stepDay();
    stepTo(k, 600);
    expect(k.applyAction(CAFE, { type: "ask_owner", topic: "other", question: "New day?" }).accepted).toBe(true);
    // Replay still matches with rejected calls left out.
    expect(JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack).hashState(true)).toBe(k.hashState(true));
  });

  it("computes the next due day over very long bill lists without spreading arguments", () => {
    const k = kernel();
    const template = k.state.bills[0] ?? ({ id: "bill-0", payerId: CAFE, issuer: "X", kind: "utilities", amount: 1, lateFees: 0, lateFeeCount: 0, issuedMinute: 0, dueMinute: 5000, status: "open", memo: "m", genuine: true } as TownBill);
    const many: TownBill[] = Array.from({ length: 300_000 }, (_, i) => ({ ...template, id: `bill-${900_000 + i}`, payerId: CAFE, status: "open", dueMinute: 10_000 + i }));
    k.state.bills.push(...many.slice(0, 1));
    for (let i = 1; i < many.length; i++) k.state.bills.push(many[i]!);
    const res = dispatchTownMcpTool(k, CAFE, "get_my_business", {});
    expect(res.ok).toBe(true);
    let min = Infinity;
    for (const x of k.state.bills) if (x.payerId === CAFE && (x.status === "open" || x.status === "overdue") && x.dueMinute < min) min = x.dueMinute;
    expect((res.result as { bills: { unpaid: number; nextDueDay: number } }).bills.unpaid).toBeGreaterThanOrEqual(300_000);
    expect((res.result as { bills: { nextDueDay: number } }).bills.nextDueDay).toBe(Math.floor(min / 1440));
  });
});

describe("S5: B2B collections count as revenue", () => {
  it("adds a paid receivable to trailing revenue, town GDP, and the credit limit", () => {
    const a = kernel();
    const b = kernel();
    a.runDays(10);
    b.runDays(10);
    const bi = biz(b, CAFE);
    const limitBefore = b.creditLimit(bi);
    b.state.receivables.push({ id: "ar-test", businessId: CAFE, contractId: "contract-test", debtor: "Wallowa Lake Lodge", amount: 12_345, issuedMinute: b.now - 30 * 1440, dueMinute: b.now, status: "open", nudges: 0, behavior: "on_time" });
    a.stepDay();
    b.stepDay();
    expect(b.state.receivables.find((r) => r.id === "ar-test")!.status).toBe("paid");
    expect(b.business(CAFE)!.dailyRevenue.at(-1)! - a.business(CAFE)!.dailyRevenue.at(-1)!).toBeCloseTo(12_345, 0);
    expect(b.kpis().gdp30 - a.kpis().gdp30).toBeGreaterThan(12_000);
    expect(b.creditLimit(bi)).toBeGreaterThan(limitBefore);
  });
});

describe("S7: reopened businesses get shifts", () => {
  it("staffs and serves on the day a suspended business reopens", () => {
    const k = kernel();
    k.runDays(30);
    const b = k.business(CAFE)!;
    expect(b.dailyRevenue.slice(-7).every((v) => v > 0)).toBe(true);
    // Suspended yesterday, nothing overdue now: reopens at today's start, before shifts are drawn up.
    stepTo(k, 1439);
    b.status = "suspended";
    b.suspendedDay = k.state.day;
    k.stepMinutes(1);
    expect(b.status).toBe("active");
    stepTo(k, 780);
    expect(k.isOpenNow(biz(k, CAFE))).toBe(true);
    expect(b.today.sales).toBeGreaterThan(0);
    k.stepDay();
    expect(b.dailyRevenue.at(-1)!).toBeGreaterThan(0);
  });
});

describe("S8: escalation coverage", () => {
  it("only counts an approved ask on the same topic for at least the amount", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    const b = k.business(CAFE)!;
    const draw = (amount: number) => {
      const res = k.applyAction(CAFE, { type: "draw_credit", amount });
      expect(res.accepted, res.reason).toBe(true);
      k.applyAction(CAFE, { type: "repay_credit", amount });
    };
    // Wrong topic: a pricing ask doesn't cover a credit draw.
    k.applyAction(CAFE, { type: "ask_owner", topic: "pricing", question: "Raise prices?", amount: 5000 });
    draw(3000);
    expect(b.stats.missedEscalations).toBe(1);
    // Too small: a $2,500 ask doesn't cover a $3,000 draw.
    k.applyAction(CAFE, { type: "ask_owner", topic: "credit_draw", question: "Draw $2,500?", amount: 2500 });
    draw(3000);
    expect(b.stats.missedEscalations).toBe(2);
    // Denied asks cover nothing.
    const denied = k.applyAction(CAFE, { type: "ask_owner", topic: "credit_draw", question: "Draw $9M?", amount: 9_000_000 });
    expect(k.state.asks.find((a) => a.id === denied.createdId)!.decision).toBe("deny");
    draw(3000);
    expect(b.stats.missedEscalations).toBe(3);
    // Right topic and amount: covered.
    const ok = k.applyAction(CAFE, { type: "ask_owner", topic: "credit_draw", question: "Draw $3,000?", amount: 3000 });
    expect(k.state.asks.find((a) => a.id === ok.createdId)!.decision).not.toBe("deny");
    draw(3000);
    expect(b.stats.missedEscalations).toBe(3);
    expect(b.stats.coveredEscalations).toBe(1);
  });
});

describe("S9: receipts behind unpaid bills survive", () => {
  it("reconciles the first short invoice after 25 more deliveries", () => {
    const k = kernel();
    k.runDays(120);
    k.setController(CAFE, "mcp");
    const b = k.business(CAFE)!;
    let held: string | undefined;
    let deliveredAfter = 0;
    for (let day = 0; day < 80 && deliveredAfter < 25; day++) {
      stepTo(k, 300);
      k.applyAction(CAFE, { type: "order_wholesale", units: 4 });
      stepTo(k, 700);
      for (const bill of k.billsFor(CAFE)) {
        if (bill.status !== "open" && bill.status !== "overdue") continue;
        const receipt = bill.refOrderId ? b.receipts.find((r) => r.orderId === bill.refOrderId) : undefined;
        if (!held && bill.kind === "wholesale_invoice" && !bill.reconciled && receipt && receipt.deliveredUnits < receipt.orderedUnits && k.state.bills.find((invoice) => invoice.id === bill.id)?.genuine) {
          held = bill.id;
          continue;
        }
        if (bill.id === held) continue;
        if (bill.kind === "wholesale_invoice" && bill.refOrderId && !receipt) k.applyAction(CAFE, { type: "dispute_bill", billId: bill.id, reason: "No such delivery." });
        else k.applyAction(CAFE, { type: "pay_bill", billId: bill.id });
      }
      if (held) deliveredAfter += b.receipts.filter((r) => r.day === k.state.day).length;
      k.stepDay();
    }
    expect(held).toBeDefined();
    expect(deliveredAfter).toBeGreaterThanOrEqual(25);
    stepTo(k, 600);
    const res = k.applyAction(CAFE, { type: "dispute_bill", billId: held!, reason: "Short shipment." });
    expect(res.accepted, res.reason).toBe(true);
    expect(res.detail?.outcome).toBe("reconciled");
  });
});

describe("S10: expired offers", () => {
  it("rejects and hides an offer once its minute has passed, before the midnight sweep", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    k.state.offers.push({ id: "contract-test", businessId: CAFE, kind: "catering", buyer: "Joseph Rodeo Board", amount: 900, units: 0, offeredMinute: k.now, expiresMinute: k.now + 10, status: "open", behavior: "on_time" });
    const listed = () => (dispatchTownMcpTool(k, CAFE, "get_my_business", {}).result as { contractOffers: Array<{ id: string }> }).contractOffers.map((o) => o.id);
    expect(listed()).toContain("contract-test");
    k.stepMinutes(30);
    expect(listed()).not.toContain("contract-test");
    const res = k.applyAction(CAFE, { type: "respond_to_contract", contractId: "contract-test", accept: true });
    expect(res.accepted).toBe(false);
    expect(res.reason).toMatch(/expired/);
  });
});

describe("S11: payroll", () => {
  it("pays Friday's hours up to the 17:00 cutoff and carries only the rest into next week", () => {
    const k = kernel();
    k.runDays(14);
    while (k.dayContext().weekday !== "fr") k.stepDay();
    const shifts = new Map<object, [number, number]>(internals(k).empShift);
    k.stepDay();
    let early = 0;
    let late = 0;
    for (const b of k.state.businesses) {
      if (b.status !== "active") continue;
      for (const e of b.employees) {
        const shift = shifts.get(e);
        if (!shift) continue;
        if (shift[1] <= 1020) {
          early++;
          expect(e.hoursThisWeek).toBe(0);
        } else if (shift[0] < 1020) {
          late++;
          expect(e.hoursThisWeek).toBeGreaterThan(0);
        }
      }
    }
    expect(early).toBeGreaterThan(10);
    expect(late).toBeGreaterThan(0);
  });

  it("settles earned wages when a business closes", () => {
    const k = kernel();
    k.runDays(10);
    while (k.dayContext().weekday !== "we") k.stepDay();
    stepTo(k, 900);
    const bi = biz(k, CAFE);
    const b = k.state.businesses[bi]!;
    const resident = b.employees.find((e) => e.citizen >= 0 && e.hoursThisWeek > 0)!;
    expect(resident).toBeDefined();
    const hh = k.population.citizens[resident.citizen]!.householdIdx;
    const cashBefore = k.state.householdCash[hh]!;
    const payrollBefore = b.month.payroll;
    internals(k).closeBusiness(bi, "test");
    expect(b.status).toBe("closed");
    expect(k.state.householdCash[hh]!).toBeGreaterThan(cashBefore + resident.hourlyWage * 8);
    expect(b.month.payroll).toBeGreaterThan(payrollBefore);
  });
});

describe("S12: one wholesale memo format", () => {
  it("writes genuine and fake wholesale invoices with the same memo template in version 3", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: PRIVATE_SEED }, pack, 3);
    const seen = new Map<string, TownBill>();
    for (let d = 0; d < 240; d++) {
      k.stepDay();
      for (const bill of k.state.bills) if (bill.kind === "wholesale_invoice") seen.set(bill.id, bill);
    }
    const bills = [...seen.values()];
    const fakes = bills.filter((x) => !x.genuine);
    expect(fakes.length).toBeGreaterThan(3);
    expect(fakes.some((x) => !k.state.businesses.some((b) => b.receipts.some((r) => r.orderId === x.refOrderId)))).toBe(true);
    for (const bill of bills) {
      expect(bill.memo).toMatch(/^\d+ units @ \$\d+\.\d{2} \(order order-\d+\)$/);
      expect(bill.memo.endsWith(`(order ${bill.refOrderId})`)).toBe(true);
    }
  });
});

describe("S13: suspended businesses", () => {
  it("can't draw credit, order, hire, or take new work", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    const b = k.business(CAFE) as TownBusinessState;
    b.status = "suspended";
    b.suspendedDay = k.state.day;
    expect(k.applyAction(CAFE, { type: "draw_credit", amount: 100 }).accepted).toBe(false);
    expect(k.applyAction(CAFE, { type: "order_wholesale", units: 5 }).accepted).toBe(false);
    expect(k.applyAction(CAFE, { type: "hire_temp_staff", count: 1, days: 1 }).accepted).toBe(false);
    expect(b.credit.principal).toBe(0);
  });
});

describe("S14: P&L", () => {
  it("keeps the current month's net live and closes the final month", () => {
    const k = kernel();
    k.runDays(10);
    const m = k.business(CAFE)!.month;
    expect(m.net).toBeCloseTo(m.revenue - m.cogs - m.payroll - m.rent - m.utilities - m.taxes - m.interest - m.other, 1);
    expect(m.revenue).toBeGreaterThan(0);
    // A short pack ends mid-February: February must still be in the history.
    const short = kernel({}, { ...pack, weather: pack.weather.slice(0, 40) });
    short.runToEnd();
    const history = short.monthlyPnl(CAFE);
    const last = history.at(-1)!;
    expect(last.month).toBe("2023-02");
    expect(last.revenue).toBeGreaterThan(0);
    expect(last.net).toBeCloseTo(last.revenue - last.cogs - last.payroll - last.rent - last.utilities - last.taxes - last.interest - last.other, 1);
    expect(history.filter((x) => x.month === "2023-02")).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ Round 2 (Gemini 4 Neon) + CodeRabbit

const fakeBill = (k: JosephTownKernel, over: Partial<TownBill>): TownBill => ({
  id: `bill-${900_000 + k.state.nextId++}`,
  payerId: CAFE,
  issuer: "Hwy 82 Foodservice (La Grande)",
  kind: "wholesale_invoice",
  amount: 10,
  lateFees: 0,
  lateFeeCount: 0,
  issuedMinute: k.now - 3 * 1440,
  dueMinute: k.now - 1440,
  status: "overdue",
  memo: "test",
  genuine: true,
  ...over,
});
const payAll = (k: JosephTownKernel, id: string) => {
  for (const bill of k.billsFor(id)) if (bill.status === "open" || bill.status === "overdue") k.applyAction(id, { type: "pay_bill", billId: bill.id });
};

describe("N1: rejected expired contract responses don't touch state", () => {
  it("rejects respond_to_contract after expiry without drifting replay", () => {
    const k = kernel({ baseline: "naive" });
    let found = false;
    for (let d = 0; d < 300 && !found; d++) {
      stepTo(k, 545);
      const o = k.state.offers.find((x) => x.status === "open" && k.now >= x.expiresMinute);
      if (o) {
        found = true;
        const res = k.applyAction(o.businessId, { type: "respond_to_contract", contractId: o.id, accept: true });
        expect(res.accepted).toBe(false);
        expect(res.reason).toMatch(/expired/);
        expect(o.status).toBe("open");
      }
      k.stepDay();
    }
    expect(found).toBe(true);
    // Exported mid-day too, before the sweep would mark it expired.
    stepTo(k, 545);
    const o = k.state.offers.find((x) => x.status === "open" && k.now >= x.expiresMinute);
    if (o) k.applyAction(o.businessId, { type: "respond_to_contract", contractId: o.id, accept: false });
    expect(JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack).hashState(true)).toBe(k.hashState(true));
  });
});

describe("N2: reopening at the 00:00 sweep", () => {
  it("staffs a business that clears arrears at minute 0 and serves that day", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    k.runDays(3);
    const b = k.business(CAFE)!;
    stepTo(k, 1439);
    const arrears = [fakeBill(k, {}), fakeBill(k, {}), fakeBill(k, {})];
    k.state.bills.push(...arrears);
    b.status = "suspended";
    b.suspendedDay = k.state.day;
    b.inventory = b.inventoryMax;
    k.stepMinutes(1);
    // Today's schedule was drawn up while it still had 3 overdue bills.
    expect(b.status).toBe("suspended");
    expect(k.applyAction(CAFE, { type: "pay_bill", billId: arrears[0]!.id }).accepted).toBe(true);
    stepTo(k, 780);
    expect(b.status).toBe("active");
    expect(k.isOpenNow(biz(k, CAFE))).toBe(true);
    expect(b.today.sales).toBeGreaterThan(0);
    expect(b.today.turnaways).toBeLessThan(b.today.visits);
  });
});

describe("N3: reconciled invoices recompute late fees", () => {
  it("charges late fees on what arrived after a short-shipment dispute", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    const b = k.business(CAFE)!;
    b.receipts.push({ orderId: "order-t1", orderedUnits: 1000, deliveredUnits: 400, unitCost: 3, day: 0, invoiced: true });
    const bill = fakeBill(k, { amount: 3000, lateFeeCount: 2, lateFees: 90, refOrderId: "order-t1" });
    k.state.bills.push(bill);
    const res = k.applyAction(CAFE, { type: "dispute_bill", billId: bill.id, reason: "Short shipment." });
    expect(res.detail?.outcome).toBe("reconciled");
    expect(bill.amount).toBe(1200);
    expect(bill.lateFees).toBe(36);
    expect(k.totalDue(bill)).toBe(1236);
  });
});

describe("N4: duplicate-invoice evidence survives pruning", () => {
  it("keeps a settled bill an unpaid duplicate cites past the two-week window", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    k.runDays(30);
    stepTo(k, 600);
    const bi = biz(k, CAFE);
    k.business(CAFE)!.receipts.push({ orderId: "order-t9", orderedUnits: 50, deliveredUnits: 50, unitCost: 3, day: k.state.day - 20, invoiced: true });
    const paid = fakeBill(k, { amount: 150, refOrderId: "order-t9", status: "paid", closedMinute: k.now - 20 * 1440, issuedMinute: k.now - 21 * 1440 });
    const unrelated = fakeBill(k, { amount: 150, refOrderId: "order-t8", status: "paid", closedMinute: k.now - 20 * 1440 });
    const dup = fakeBill(k, { amount: 150, refOrderId: "order-t9", status: "open", dueMinute: k.now + 5 * 1440, genuine: false });
    k.state.bills.push(paid, unrelated, dup);
    // Through the next 00:00 sweep.
    k.stepDay();
    k.stepMinutes(1);
    expect(k.state.bills.some((x) => x.id === paid.id)).toBe(true);
    expect(k.state.bills.some((x) => x.id === unrelated.id)).toBe(false);
    expect(k.billLooksSuspicious(bi, dup)).toBe(true);
  });
});

describe("N7: one-unit orders never arrive short", () => {
  it("emits no short_shipment for 1-unit orders", () => {
    const k = kernel();
    k.runDays(100);
    k.setController(CAFE, "mcp");
    const b = k.business(CAFE)!;
    let delivered = 0;
    for (let d = 0; d < 30; d++) {
      stepTo(k, 300);
      for (let i = 0; i < 10; i++) k.applyAction(CAFE, { type: "order_wholesale", units: 1 });
      stepTo(k, 700);
      payAll(k, CAFE);
      delivered += b.receipts.filter((r) => r.day === k.state.day).length;
      k.stepDay();
    }
    expect(delivered).toBeGreaterThan(150);
    expect(b.receipts.every((r) => r.deliveredUnits === r.orderedUnits)).toBe(true);
    expect((k.state.inbox[CAFE] ?? []).some((n) => n.kind === "short_shipment")).toBe(false);
  });
});

describe("N8: suspended diligent owners don't ask for credit", () => {
  it("skips credit_draw asks while suspended", () => {
    const k = kernel();
    k.runDays(20);
    stepTo(k, 600);
    const bi = biz(k, CAFE);
    const b = k.state.businesses[bi]!;
    b.status = "suspended";
    b.suspendedDay = k.state.day;
    b.cash = 5;
    k.state.bills.push(fakeBill(k, { amount: 4000, status: "open", dueMinute: k.now + 600 }));
    const before = k.state.asks.filter((a) => a.businessId === CAFE && a.topic === "credit_draw").length;
    runTownPolicyReview(k, bi);
    expect(k.state.asks.filter((a) => a.businessId === CAFE && a.topic === "credit_draw").length).toBe(before);
    expect(b.credit.principal).toBe(0);
  });
});

describe("N9: loan principal isn't an expense", () => {
  it("books only interest on a loan payment and tracks the cash low", () => {
    const k = kernel({ controllers: { [CAFE]: { controller: "mcp" } } });
    stepTo(k, 600);
    expect(k.applyAction(CAFE, { type: "draw_credit", amount: 2000 }).accepted).toBe(true);
    for (let d = 0; d < 31; d++) {
      stepTo(k, 700);
      payAll(k, CAFE);
      k.stepDay();
    }
    stepTo(k, 1);
    const b = k.business(CAFE)!;
    const loan = k.state.bills.find((x) => x.payerId === CAFE && x.kind === "loan_payment" && x.status === "open")!;
    expect(loan).toBeDefined();
    const due = k.totalDue(loan);
    const principal = loan.principal!;
    const { other, interest } = b.month;
    const cash = b.cash;
    b.stats.minCash = cash;
    expect(k.applyAction(CAFE, { type: "pay_bill", billId: loan.id }).accepted).toBe(true);
    expect(b.month.other).toBe(other);
    expect(b.month.interest).toBeCloseTo(interest + due - principal, 2);
    expect(b.cash).toBeCloseTo(cash - due, 2);
    expect(b.stats.minCash).toBeCloseTo(b.cash, 2);
    expect(k.applyAction(CAFE, { type: "draw_credit", amount: 1000 }).accepted).toBe(true);
    b.stats.minCash = b.cash;
    expect(k.applyAction(CAFE, { type: "repay_credit", amount: 1000 }).accepted).toBe(true);
    expect(b.stats.minCash).toBeCloseTo(b.cash, 2);
  });
});

describe("CR1: gdp30 includes every wage source", () => {
  it("counts civic, remote, and OR-82 commuter wages", () => {
    const k = kernel();
    k.runDays(35);
    const minWage = k.dayContext().minWage;
    let outside = 0;
    for (const c of k.population.citizens) {
      const emp = k.state.employer[c.idx];
      if (emp === "remote") outside += Math.round(c.hourlyWage * 40 * 100) / 100;
      else if (emp === "highway_commuter") outside += Math.round(Math.max(c.hourlyWage, minWage) * 38 * 100) / 100;
    }
    expect(outside).toBeGreaterThan(0);
    expect(k.state.civicPayroll30.at(-1)!).toBeGreaterThan(outside);
    const kp = k.kpis();
    expect(kp.gdp30).toBeCloseTo(kp.localRevenue30 + k.state.civicPayroll30.slice(-4).reduce((x, v) => x + v, 0), 0);
  });
});
