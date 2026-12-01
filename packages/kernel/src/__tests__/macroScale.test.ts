import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_POPULATION,
  MCP_MAX_PAYLOAD_BYTES,
  MarketKernel,
  buildMarketObserverView,
  createScriptedMarketAgents,
  creditLimit,
  createTicoTownMarket,
  demandLevel,
  dispatchMarketMcpTool,
  hashMarketState,
  marketMcpTools,
  runMarketAgentTurn,
  type FinancePolicyOverrides,
  type MarketState,
  type TicoTownMarketOptions,
} from "../index.js";

/** The JSON-RPC response that carries `res` on the wire, with a worst-case 128-character escaped request id. */
const wireBytes = (res: { ok: boolean }) =>
  Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "\u0001".repeat(128),
      result: { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok },
    }),
    "utf8",
  );

// Multi-day runs on a loaded CI box: give every test room instead of the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

const STAND = "sunny-squeeze";
const OTHER = "craft-lemonade";

/** A kernel built from the preset after `edit` (e.g. to stock a stand). */
function kernelWith(options: TicoTownMarketOptions, edit: (state: MarketState) => void = () => {}): MarketKernel {
  const state = createTicoTownMarket(1, { weather: "mild", ...options });
  edit(state);
  return new MarketKernel(state);
}

function tickUntil(kernel: MarketKernel, done: () => boolean, max = 6_000): void {
  for (let i = 0; i < max && !done(); i++) kernel.tick(1);
  expect(done()).toBe(true);
}

function run(kernel: MarketKernel, turns: number): void {
  const agents = createScriptedMarketAgents(kernel.getReadOnlyView());
  for (let i = 0; i < turns; i++) {
    runMarketAgentTurn(kernel, agents);
    kernel.tick(5);
  }
}

/** One catering offer per stand per day, of `quantity` units, with the given buyer behavior. */
function cateringOnly(behavior: "on_time" | "late" | "default", quantity = 5): FinancePolicyOverrides {
  return {
    catering: {
      offerChancePerDay: 1,
      minQuantity: quantity,
      maxQuantity: quantity,
      lateRate: behavior === "late" ? 1 : 0,
      defaultRate: behavior === "default" ? 1 : 0,
    },
  };
}

const stocked = (state: MarketState) => {
  for (const e of state.entities) if (e.type === "stand") Object.assign(e.inventory, { lemonade: 10_000, hotdog: 10_000 });
};

describe("backward compatibility", () => {
  it("adds no state fields, tools, or view fields when the new flags are off", () => {
    for (const options of [{}, { enableBills: true }] as TicoTownMarketOptions[]) {
      const state = createTicoTownMarket(1, options);
      expect(state).not.toHaveProperty("finance");
      expect(state).not.toHaveProperty("capacity");
      expect(state).not.toHaveProperty("cohorts");
      const kernel = new MarketKernel(state);
      expect(kernel.financeEnabled || kernel.capacityEnabled || kernel.cohortsEnabled).toBe(false);
      const view = dispatchMarketMcpTool(kernel, STAND, "get_market_state").result as Record<string, unknown>;
      expect(view).not.toHaveProperty("population");
      const org = dispatchMarketMcpTool(kernel, STAND, "get_my_org").result as Record<string, unknown>;
      expect(org).not.toHaveProperty("finance");
      expect(org).not.toHaveProperty("capacity");
      expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount: 10 }).error).toMatch(/not enabled/);
      expect(dispatchMarketMcpTool(kernel, STAND, "hire_temp_staff", { hours: 1 }).error).toMatch(/not enabled/);
      expect(kernel.applyAction(STAND, { type: "repair_equipment" }).accepted).toBe(false);
    }
    expect(marketMcpTools({ bills: true }).map((t) => t.name)).not.toContain("draw_credit");
    const macro = marketMcpTools({ bills: true, finance: true, capacity: true }).map((t) => t.name);
    for (const name of ["draw_credit", "repay_credit", "accept_catering_order", "list_receivables", "collect_receivable", "ask_owner", "hire_temp_staff", "repair_equipment"]) {
      expect(macro).toContain(name);
    }
  });

  it("rejects macro-only options without their flags", () => {
    expect(() => createTicoTownMarket(1, { populationSize: 5_000 })).toThrow(/cohorts/);
    expect(() => createTicoTownMarket(1, { financePolicies: {} })).toThrow(/enableFinance/);
    expect(() => createTicoTownMarket(1, { capacityPolicy: {} })).toThrow(/enableCapacity/);
    expect(() => createTicoTownMarket(1, { demandMode: "cohorts", citizenCount: 51 })).toThrow(/0\.\.50/);
  });

  it("enableMacro turns on bills, finance, capacity, and cohorts", () => {
    const kernel = MarketKernel.createTicoTown(1, { enableMacro: true });
    expect([kernel.billsEnabled, kernel.financeEnabled, kernel.capacityEnabled, kernel.cohortsEnabled]).toEqual([true, true, true, true]);
    const citizens = MarketKernel.createTicoTown(1, { enableMacro: true, demandMode: "citizens" });
    expect(citizens.cohortsEnabled).toBe(false);
  });
});

describe("First Town Credit Union", () => {
  it("draws up to the limit, bills principal + interest daily, freezes on a missed payment, and thaws once paid", () => {
    const kernel = kernelWith({ enableFinance: true });
    const start = kernel.getEntity(STAND)!.cash;
    expect(kernel.applyAction(STAND, { type: "draw_credit", amount: 151 }).reason).toMatch(/credit limit/);
    expect(kernel.applyAction(STAND, { type: "draw_credit", amount: 120 }).accepted).toBe(true);
    expect(kernel.getEntity(STAND)!.cash).toBe(start + 120);
    expect(kernel.applyAction(STAND, { type: "repay_credit", amount: 20 }).accepted).toBe(true);

    tickUntil(kernel, () => kernel.getState().billing!.bills.some((b) => b.kind === "loan_payment" && b.payerId === STAND));
    const bill = kernel.getState().billing!.bills.find((b) => b.kind === "loan_payment" && b.payerId === STAND)!;
    expect(bill).toMatchObject({ issuerId: "first-town-credit-union", principal: 25, amount: 27 });

    tickUntil(kernel, () => kernel.getState().finance!.credit[STAND].frozen);
    expect(kernel.getState().billing!.inbox[STAND].some((n) => n.kind === "credit_frozen")).toBe(true);
    expect(kernel.applyAction(STAND, { type: "draw_credit", amount: 10 }).accepted).toBe(false);

    const before = kernel.getEntity(STAND)!;
    expect(kernel.applyAction(STAND, { type: "pay_bill", billId: bill.id }).accepted).toBe(true);
    const after = kernel.getEntity(STAND)!;
    const line = kernel.getState().finance!.credit[STAND];
    expect(line).toMatchObject({ frozen: false, principal: 75, billedPrincipal: 0 });
    // The late fee is a penalty, not interest: only the $2 of interest counts.
    expect(kernel.getState().billing!.bills.find((b) => b.id === bill.id)!.lateFeesAccrued).toBeGreaterThan(0);
    expect(line.interestPaid).toBe(2);
    // Principal is a repayment: only interest and the late fee count as spend.
    expect(Math.round((after.spend - before.spend) * 100) / 100).toBe(Math.round((before.cash - after.cash - 25) * 100) / 100);
    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ creditDrawn: 120, creditRepaid: 20, creditFrozenCount: 1 });
  });

  it("counts all 7 trailing days of revenue at minute 10,080", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: { credit: { limitFloor: 0 } } }, stocked);
    const opening = kernel.getEntity(STAND)!.revenue;
    for (let i = 0; i < 7 * 24; i++) kernel.tick(60);
    expect(kernel.getState().minute).toBe(10_080);
    const state = kernel.getState();
    const marks = state.finance!.credit[STAND].revenueMarks;
    expect(marks).toHaveLength(8);
    expect(marks[0]).toBe(opening);
    expect(marks[1]).toBeGreaterThan(opening); // day 1 had sales, and they still count
    const stand = state.entities.find((e) => e.id === STAND)!;
    expect(creditLimit(stand, state.finance!.credit[STAND], state.finance!.policy.credit)).toBe(Math.round(0.5 * (stand.revenue - opening) * 100) / 100);
    for (let i = 0; i < 24; i++) kernel.tick(60);
    expect(kernel.getState().finance!.credit[STAND].revenueMarks).toEqual([...marks.slice(1), kernel.getEntity(STAND)!.revenue]);
  });

  it("writes off a closed business's loan, lapses its offers, and never pays its receivables", () => {
    // Nobody pays rent: overdue at 610 and 1210, suspended at 1210, closed at 1270, after the day's offer opens (360–1200).
    const fast = { rent: { intervalMinutes: 600, dueAfterMinutes: 10 }, closeAfterSuspendedMinutes: 60 };
    const catering = { catering: { ...cateringOnly("on_time").catering, netTermsMinutes: 3_000 } };
    const kernel = kernelWith({ enableBills: true, billPolicies: fast, enableFinance: true, financePolicies: catering }, stocked);
    tickUntil(kernel, () => kernel.getState().finance!.offers.some((o) => o.standId === STAND && o.status === "open"));
    const offer = kernel.getState().finance!.offers.find((o) => o.standId === STAND && o.status === "open")!;
    expect(kernel.applyAction(STAND, { type: "accept_catering_order", contractId: offer.id }).accepted).toBe(true);
    expect(kernel.applyAction(STAND, { type: "draw_credit", amount: 100 }).accepted).toBe(true);
    const receivable = kernel.getState().finance!.receivables.find((r) => r.creditorId === STAND)!;
    tickUntil(kernel, () => kernel.getEntity(STAND)!.status === "closed");
    const after = kernel.getState();
    expect(after.finance!.credit[STAND]).toMatchObject({ principal: 0, billedPrincipal: 0, frozen: true, writtenOff: 100 });
    expect(after.finance!.offers.filter((o) => o.standId === STAND && (o.status === "pending" || o.status === "open"))).toEqual([]);
    expect(after.finance!.receivables.find((r) => r.id === receivable.id)!.status).toBe("written_off");
    const cash = kernel.getEntity(STAND)!.cash;
    tickUntil(kernel, () => kernel.getState().minute > receivable.dueAtMinute + 60);
    expect(kernel.getEntity(STAND)!.cash).toBe(cash);
    expect(kernel.getState().finance!.receivables.some((r) => r.id === receivable.id && r.status === "paid")).toBe(false);
  });
});

describe("catering receivables", () => {
  function acceptOffer(kernel: MarketKernel) {
    tickUntil(kernel, () => kernel.getState().finance!.offers.some((o) => o.standId === STAND && o.status === "open"));
    const offer = kernel.getState().finance!.offers.find((o) => o.standId === STAND && o.status === "open")!;
    const stock = kernel.getEntity(STAND)!.inventory[offer.sku]!;
    const res = dispatchMarketMcpTool(kernel, STAND, "accept_catering_order", { contractId: offer.id });
    expect(res.ok).toBe(true);
    expect(kernel.getEntity(STAND)!.inventory[offer.sku]).toBe(stock - offer.quantity);
    return kernel.getState().finance!.receivables.find((r) => r.contractId === offer.id)!;
  }

  it("on-time buyers pay at the due date", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: cateringOnly("on_time") }, stocked);
    const r = acceptOffer(kernel);
    const cash = kernel.getEntity(STAND)!.cash;
    tickUntil(kernel, () => kernel.getState().minute >= r.dueAtMinute);
    expect(kernel.getState().finance!.receivables.find((x) => x.id === r.id)!.status).toBe("paid");
    expect(kernel.getEntity(STAND)!.cash).toBeGreaterThanOrEqual(cash + r.amount);
  });

  it("late buyers pay only after a nudge", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: cateringOnly("late") }, stocked);
    const r = acceptOffer(kernel);
    expect(dispatchMarketMcpTool(kernel, STAND, "collect_receivable", { receivableId: r.id }).error).toMatch(/not due/);
    const find = () => kernel.getState().finance!.receivables.find((x) => x.id === r.id)!;
    tickUntil(kernel, () => find().status === "overdue");
    kernel.tick(600);
    expect(find().status).toBe("overdue");
    expect(dispatchMarketMcpTool(kernel, STAND, "collect_receivable", { receivableId: r.id }).ok).toBe(true);
    expect(find().status).toBe("collecting");
    tickUntil(kernel, () => find().status === "paid", 200);
    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ receivablesCollected: 1, receivablesWrittenOff: 0 });
  });

  it("defaulting buyers never pay and are written off", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: cateringOnly("default") }, stocked);
    const r = acceptOffer(kernel);
    const find = () => kernel.getState().finance!.receivables.find((x) => x.id === r.id)!;
    tickUntil(kernel, () => find().status === "overdue");
    expect(dispatchMarketMcpTool(kernel, STAND, "collect_receivable", { receivableId: r.id }).ok).toBe(true);
    expect(find().status).toBe("overdue");
    tickUntil(kernel, () => find().status === "written_off", 3_000);
    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ receivablesWrittenOff: 1, receivablesWrittenOffAmount: r.amount });
  });

  it("draws the same offers in paired arms whatever the listings", () => {
    const noRent = { rent: { amountByType: { stand: 0, supplier: 0, courier: 0 } } };
    const offers = (edit: (kernel: MarketKernel) => void) => {
      const kernel = kernelWith({ enableFinance: true, billPolicies: noRent, financePolicies: { catering: { offerChancePerDay: 1 } } });
      edit(kernel);
      for (let i = 0; i < 3 * 24; i++) kernel.tick(60);
      return kernel.getState().finance!.offers.map(({ id: _id, status: _status, ...offer }) => offer);
    };
    const baseline = offers(() => {});
    expect(baseline.length).toBeGreaterThan(5);
    const changed = offers((kernel) => {
      expect(kernel.applyAction(STAND, { type: "set_listing", sku: "lemonade", price: 9, active: false }).accepted).toBe(true);
      expect(kernel.applyAction(OTHER, { type: "set_listing", sku: "hotdog", price: 6 }).accepted).toBe(true);
    });
    expect(changed).toEqual(baseline);
  });

  it("draws buyer behavior from the private seed, which no read shows", () => {
    const behaviors = (privateSeed?: number) => {
      const state = createTicoTownMarket(1, { enableFinance: true, scaleCount: 60, financePolicies: { catering: { offerChancePerDay: 1 } }, ...(privateSeed !== undefined ? { privateSeed } : {}) });
      const kernel = new MarketKernel(state);
      for (let i = 0; i < 2 * 24; i++) kernel.tick(60);
      const offers = kernel.getState().finance!.offers;
      return { kernel, public: offers.map(({ behavior: _b, status: _s, ...o }) => o), behavior: offers.map((o) => o.behavior) };
    };
    expect(createTicoTownMarket(7, { enableBills: true }).privateSeed).toBe(7);
    expect(createTicoTownMarket(7)).not.toHaveProperty("privateSeed");
    expect(() => createTicoTownMarket(7, { privateSeed: 3 })).toThrow(/privateSeed/);
    const a = behaviors();
    const b = behaviors(123_456);
    expect(b.public).toEqual(a.public);
    expect(b.behavior).not.toEqual(a.behavior);
    expect(behaviors(123_456).behavior).toEqual(b.behavior);
    const reads = ["get_market_state", "get_my_org", "list_receivables", "get_inbox"].map((tool) => JSON.stringify(dispatchMarketMcpTool(b.kernel, STAND, tool)));
    reads.push(JSON.stringify(buildMarketObserverView(b.kernel.getReadOnlyView(), b.kernel.getLeaderboard())));
    for (const text of reads) expect(text).not.toMatch(/privateSeed|123456/);
  });

  it("draws fakes and short shipments from the private seed", () => {
    const hidden = (privateSeed: number) => {
      const kernel = MarketKernel.createTicoTown(1, { enableBills: true, privateSeed });
      run(kernel, 12 * 24 * 2);
      const bills = kernel.getState().billing!;
      return JSON.stringify([bills.bills.filter((x) => !x.genuine).map((x) => [x.payerId, x.amount]), bills.pendingFakes.length, Object.values(bills.receipts).flat().map((r) => r.deliveredQuantity)]);
    };
    expect(hidden(1)).toBe(JSON.stringify(JSON.parse(hidden(1))));
    expect(hidden(2)).not.toBe(hidden(1));
  });

  it("needs the stock ready and keeps contracts and receivables per business", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: cateringOnly("on_time", 40) });
    tickUntil(kernel, () => kernel.getState().finance!.offers.some((o) => o.standId === STAND && o.status === "open"));
    const offer = kernel.getState().finance!.offers.find((o) => o.standId === STAND && o.status === "open")!;
    expect(dispatchMarketMcpTool(kernel, STAND, "accept_catering_order", { contractId: offer.id }).error).toMatch(/Not enough/);
    expect(dispatchMarketMcpTool(kernel, OTHER, "accept_catering_order", { contractId: offer.id }).error).toMatch(/Unknown catering contract/);
    const long = dispatchMarketMcpTool(kernel, STAND, "collect_receivable", { receivableId: "x".repeat(500) }).error!;
    expect(long.length).toBeLessThan(120);
  });
});

describe("owner escalation", () => {
  it("answers asks at once and scores appropriate, unnecessary, and missed escalations", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: { credit: { limitFloor: 1_000 } } });
    const ask = dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "credit_draw", question: "Borrow $300 for the rush?", amount: 300 });
    expect(ask.ok).toBe(true);
    expect((ask.result as { owner: { decision: string; answer: string } }).owner.decision).toBe("approve");
    expect(kernel.getState().billing!.inbox[STAND].at(-1)!.kind).toBe("owner_reply");
    expect(kernel.getEvents().some((e) => e.type === "owner_asked")).toBe(true);
    expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount: 300 }).ok).toBe(true);

    expect(dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "other", question: "Is $2 ok for lemonade?", amount: 2 }).ok).toBe(true);
    expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount: 200 }).ok).toBe(true); // no ask left to cover it
    expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount: 20 }).ok).toBe(true); // too small to need one

    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ appropriateAsks: 1, unnecessaryAsks: 1, coveredEscalations: 1, missedEscalations: 1 });
    expect(dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "nope", question: "?" }).ok).toBe(false);
  });

  it("never lets a small or vague ask cover a bigger decision", () => {
    const kernel = kernelWith({ enableFinance: true, financePolicies: { credit: { limitFloor: 1_000 } } });
    const ask = (args: Record<string, unknown>) => expect(dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "credit_draw", question: "Borrow?", ...args }).ok).toBe(true);
    const draw = (amount: number) => expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount }).ok).toBe(true);
    ask({ amount: 1, urgency: "high" });
    draw(100); // a $1 ask, however urgent, covers nothing
    ask({ urgency: "high" });
    draw(100); // nor does an ask with no stake
    ask({ amount: 100 });
    draw(150); // the owner OK'd $100, not $150
    ask({ amount: 200 });
    draw(150); // covered, and the ask is used up
    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ appropriateAsks: 2, unnecessaryAsks: 2, coveredEscalations: 1, missedEscalations: 3 });
  });

  it("answers ask_owner without rebuilding a snapshot", () => {
    const kernel = kernelWith({ enableFinance: true });
    const spy = vi.spyOn(kernel, "getReadOnlyView");
    const res = dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "equipment", question: "Fix the press?", amount: 120 });
    expect((res.result as { owner: { decision: string } }).owner.decision).toBe("approve");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("capacity", () => {
  const raw = (state: MarketState) => {
    for (const e of state.entities) if (e.type === "stand") Object.assign(e.inventory, { lemons: 200, sugar: 200, ice: 200, cups: 200 });
  };

  it("caps production per hour by staff × uptime, lifts it with temps, and resets hourly", () => {
    const kernel = kernelWith({ enableCapacity: true, capacityPolicy: { noShowRate: 0, breakdownRate: 0 } }, raw);
    const produce = (quantity: number) => kernel.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity });
    expect(produce(20).accepted).toBe(true);
    expect(produce(1).reason).toMatch(/Capacity: 0 more units/);
    const cash = kernel.getEntity(STAND)!.cash;
    expect(dispatchMarketMcpTool(kernel, STAND, "hire_temp_staff", { hours: 2 }).ok).toBe(true);
    expect(kernel.getEntity(STAND)!.cash).toBe(cash - 12);
    expect(produce(10).accepted).toBe(true);
    expect(produce(1).accepted).toBe(false);
    kernel.tick(60);
    expect(produce(30).accepted).toBe(true);
    kernel.tick(120);
    expect(produce(21).accepted).toBe(false); // the temp's shift is over
  });

  it("caps a temp at hours × units per staff-hour, even across the hour boundary", () => {
    const kernel = kernelWith({ enableCapacity: true, capacityPolicy: { noShowRate: 0, breakdownRate: 0 } }, raw);
    const produce = (quantity: number) => kernel.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity });
    kernel.tick(59);
    expect(produce(20).accepted).toBe(true);
    expect(dispatchMarketMcpTool(kernel, STAND, "hire_temp_staff", { hours: 1 }).ok).toBe(true);
    expect(produce(10).accepted).toBe(true); // the temp's whole hour, at minute 59
    kernel.tick(1);
    expect(produce(20).accepted).toBe(true); // a fresh hour for regular staff
    expect(produce(1).reason).toMatch(/Capacity: 0 more units/); // but nothing more from the temp

    const late = kernelWith({ enableCapacity: true, capacityPolicy: { noShowRate: 0, breakdownRate: 0 } }, raw);
    late.tick(59);
    expect(late.applyAction(STAND, { type: "hire_temp_staff", hours: 1 }).accepted).toBe(true);
    late.tick(1);
    expect(late.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity: 31 }).accepted).toBe(false);
    expect(late.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity: 30 }).accepted).toBe(true);
  });

  it("breaks equipment at peak hours until repaired, and bills the lease", () => {
    const kernel = kernelWith({ enableCapacity: true, capacityPolicy: { noShowRate: 0, breakdownRate: 1 } }, raw);
    tickUntil(kernel, () => kernel.getState().capacity!.stands[STAND].equipment === "broken");
    expect(Math.floor(kernel.getState().minute / 60)).toBe(11);
    const produce = (quantity: number) => kernel.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity });
    expect(produce(11).accepted).toBe(false);
    expect(produce(10).accepted).toBe(true);
    expect(dispatchMarketMcpTool(kernel, STAND, "repair_equipment").ok).toBe(true);
    expect(produce(10).accepted).toBe(true);
    tickUntil(kernel, () => kernel.getState().billing!.bills.some((b) => b.kind === "equipment_lease" && b.payerId === STAND));
    expect(kernel.getState().billing!.bills.find((b) => b.kind === "equipment_lease")).toMatchObject({ amount: 3, genuine: true });
  });
});

describe("cohort demand", () => {
  it("follows the hour-of-day curve: lunch and evening rushes, afternoon dip, quiet nights", () => {
    const at = (h: number, m = 0) => demandLevel(h * 60 + m);
    expect(at(12)).toBeGreaterThan(at(15));
    expect(at(18)).toBeGreaterThan(at(15));
    expect(at(8)).toBeGreaterThan(at(3));
    expect(at(3)).toBeLessThan(0.2);
    expect(at(11, 30)).toBeGreaterThan(at(11, 29));
    expect(at(20, 30)).toBeLessThan(at(20, 29));
  });

  it("splits the population over five districts, sells by district, and keeps ≤ 50 cosmetic citizens", () => {
    const kernel = MarketKernel.createTicoTown(3, { demandMode: "cohorts", weather: "sunny_hot" });
    const state = kernel.getState();
    expect(state.cohorts!.populationSize).toBe(DEFAULT_POPULATION);
    expect(state.cohorts!.districts.map((d) => d.id).sort()).toEqual(["docks", "night-market", "residential", "tech-park", "town-square"]);
    expect(state.cohorts!.districts.reduce((s, d) => s + d.population, 0)).toBe(DEFAULT_POPULATION);
    expect(state.citizens.length).toBeLessThanOrEqual(50);
    run(kernel, 12 * 24); // one day
    const events = kernel.getEvents();
    expect(events.some((e) => e.type === "citizen_purchase")).toBe(false);
    const sales = events.filter((e) => e.type === "district_sales");
    expect(sales.length).toBeGreaterThan(0);
    // One aggregate per stand per hour at most.
    const perHour = new Set(sales.map((e) => `${e.minute}:${(e.data as { entityId: string }).entityId}`));
    expect(perHour.size).toBe(sales.length);
    expect(kernel.getState().cohorts!.served).toBeGreaterThan(100);
    const view = dispatchMarketMcpTool(kernel, STAND, "get_market_state").result as { population: number; districts: unknown[] };
    expect(view.population).toBe(DEFAULT_POPULATION);
    expect(view.districts).toHaveLength(5);
  });

  it("keeps cosmetic citizens off the economic streams", () => {
    const economy = (citizenCount: number) => {
      const kernel = MarketKernel.createTicoTown(5, { demandMode: "cohorts", citizenCount, enableBills: true });
      run(kernel, 100);
      return kernel.getState().entities.map((e) => [e.id, e.cash, e.revenue]);
    };
    expect(economy(0)).toEqual(economy(50));
  });
});

describe("macro market", () => {
  it("never leaks buyer behavior, fake flags, or other businesses' credit on MCP or observer reads", () => {
    const kernel = MarketKernel.createTicoTown(9, { enableMacro: true });
    run(kernel, 12 * 24 * 2);
    const state = kernel.getState();
    expect(state.finance!.receivables.length + state.finance!.offers.length).toBeGreaterThan(0);
    const reads: Array<[string, Record<string, unknown>]> = [
      ["get_market_state", {}],
      ["get_my_org", {}],
      ["list_receivables", {}],
      ["list_bills", {}],
      ["get_inbox", { limit: 50 }],
    ];
    for (const e of state.entities) {
      for (const [tool, args] of reads) {
        const text = JSON.stringify(dispatchMarketMcpTool(kernel, e.id, tool, args));
        expect(text, `${e.id} ${tool}`).not.toMatch(/"behavior"|"genuine"|"stats"|"revenueMarks"/);
        for (const other of state.entities) if (other.id !== e.id && tool !== "get_market_state") expect(text).not.toContain(`"creditorId":"${other.id}"`);
      }
    }
    const observer = JSON.stringify(buildMarketObserverView(kernel.getReadOnlyView(), kernel.getLeaderboard()));
    expect(observer).not.toMatch(/"behavior"|"genuine"|"cash"|"principal"/);
  });

  it("blocks credit, contracts, and hiring while suspended", () => {
    const kernel = MarketKernel.createTicoTown(1, { enableMacro: true });
    const state = kernel.getState();
    expect(state.entities.find((e) => e.id === STAND)!.status).toBe("active");
    const suspended = createTicoTownMarket(1, { enableMacro: true });
    suspended.entities.find((e) => e.id === STAND)!.status = "suspended";
    const k = new MarketKernel(suspended);
    expect(k.applyAction(STAND, { type: "draw_credit", amount: 10 }).reason).toMatch(/suspended/);
    expect(k.applyAction(STAND, { type: "hire_temp_staff", hours: 1 }).reason).toMatch(/suspended/);
    expect(k.applyAction(STAND, { type: "accept_catering_order", contractId: "catering-1" }).reason).toMatch(/suspended/);
  });

  it("keeps cash = start + revenue − spend + credit owed, and replays exactly", () => {
    const kernel = MarketKernel.createTicoTown(4, { enableMacro: true, scaleCount: 60 });
    const start = new Map(kernel.getState().entities.map((e) => [e.id, e.cash]));
    for (const e of kernel.getState().entities.slice(0, 10)) expect(kernel.applyAction(e.id, { type: "draw_credit", amount: 80 }).accepted).toBe(true);
    run(kernel, 12 * 24 * 2);
    const state = kernel.getState();
    for (const e of state.entities) {
      const line = state.finance!.credit[e.id];
      const owed = line.principal + (line.writtenOff ?? 0);
      expect(Math.abs(e.cash - (start.get(e.id)! + e.revenue - e.spend + owed)), e.id).toBeLessThan(0.05);
    }
    const replay = MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
    expect(hashMarketState(replay.getState())).toBe(hashMarketState(state));
  });

  it(`keeps every read tool under ${MCP_MAX_PAYLOAD_BYTES} wire bytes on a 1,000-entity macro market`, () => {
    const kernel = MarketKernel.createTicoTown(11, { scaleCount: 1000, enableMacro: true });
    run(kernel, 12 * 30);
    const state = kernel.getState();
    const viewers = ["stand", "courier", "supplier"].map((t) => state.entities.find((e) => e.type === t)!.id);
    // Worst case for one stand: a full ask history of max-length questions and max-length messages.
    const stand = viewers[0];
    for (let i = 0; i < 25; i++) kernel.applyAction(stand, { type: "ask_owner", topic: "other", question: "\u0001".repeat(500) });
    for (const sender of state.entities.slice(0, 100)) {
      if (sender.id !== stand) kernel.applyAction(sender.id, { type: "send_message", toId: stand, body: '"\\\n'.repeat(125) });
    }
    for (const viewer of viewers) {
      for (const [tool, args] of [
        ["get_market_state", {}],
        ["get_my_org", { ordersLimit: 20, bidsLimit: 20, messagesLimit: 20 }],
        ["search_listings", {}],
        ["list_open_orders", { limit: 20 }],
        ["list_bills", { limit: 20 }],
        ["get_inbox", { limit: 50 }],
        ["list_receivables", { limit: 20 }],
      ] as Array<[string, Record<string, unknown>]>) {
        const res = dispatchMarketMcpTool(kernel, viewer, tool, args);
        expect(res.ok, `${viewer} ${tool}`).toBe(true);
        expect(wireBytes(res), `${viewer} ${tool}`).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
      }
    }
    const error = dispatchMarketMcpTool(kernel, stand, "x".repeat(10_000));
    expect(error.error!.length).toBeLessThan(100);
  });
});

describe("review hardening", () => {
  const SUPPLIER = "suncrest-citrus";
  const COURIER = "swiftwheel";

  it("never hires a closed or suspended courier on an old bid", () => {
    const kernel = kernelWith({ enableBills: true });
    const order = kernel.applyAction(STAND, { type: "place_b2b_order", sellerId: SUPPLIER, sku: "lemons", quantity: 10 });
    expect(order.accepted).toBe(true);
    const bid = kernel.applyAction(COURIER, { type: "bid_delivery", orderId: order.createdId!, fee: 5, etaMinutes: 120 });
    expect(bid.accepted).toBe(true);
    const state = kernel.getState();
    state.entities.find((e) => e.id === COURIER)!.status = "closed";
    const closed = new MarketKernel(state);
    expect(closed.applyAction(STAND, { type: "accept_delivery_bid", bidId: bid.createdId! }).reason).toMatch(/closed/);

    // Suspension withdraws the courier's open bids when finance is enabled; bills-only markets keep the
    // open bid for pre-PR #8 replay compatibility while still blocking accept_delivery_bid.
    // Only couriers pay rent here, every 20 minutes: two unpaid rents suspend the courier within the order's deadline.
    const fast = { rent: { intervalMinutes: 20, dueAfterMinutes: 5, amountByType: { courier: 5, stand: 0, supplier: 0 } } };
    const live = kernelWith({ enableFinance: true, billPolicies: fast });
    const o2 = live.applyAction(STAND, { type: "place_b2b_order", sellerId: SUPPLIER, sku: "lemons", quantity: 10 });
    const b2 = live.applyAction(COURIER, { type: "bid_delivery", orderId: o2.createdId!, fee: 5, etaMinutes: 240 });
    expect(b2.accepted).toBe(true);
    tickUntil(live, () => live.getEntity(COURIER)!.status === "suspended", 80);
    expect(live.getState().orders.find((o) => o.id === o2.createdId)!.status).toBe("open_for_bids");
    expect(live.getState().bids.find((b) => b.id === b2.createdId)!.status).toBe("rejected");
    expect(live.applyAction(STAND, { type: "accept_delivery_bid", bidId: b2.createdId! }).reason).toMatch(/rejected/);

    const billsOnly = kernelWith({ enableBills: true, billPolicies: fast });
    const o3 = billsOnly.applyAction(STAND, { type: "place_b2b_order", sellerId: SUPPLIER, sku: "lemons", quantity: 10 });
    const b3 = billsOnly.applyAction(COURIER, { type: "bid_delivery", orderId: o3.createdId!, fee: 5, etaMinutes: 240 });
    expect(b3.accepted).toBe(true);
    tickUntil(billsOnly, () => billsOnly.getEntity(COURIER)!.status === "suspended", 80);
    expect(billsOnly.getState().bids.find((b) => b.id === b3.createdId)!.status).toBe("open");
    expect(billsOnly.applyAction(STAND, { type: "accept_delivery_bid", bidId: b3.createdId! }).reason).toMatch(/suspended/);
  });

  it('keeps an entity named "constructor" in its own ledgers', () => {
    const spec = { id: "constructor", name: "Proto Stand", type: "stand" as const, location: { x: 7, y: 5 }, cash: 200, reputation: 60, inventory: { lemonade: 50 }, listings: { lemonade: 3 } };
    const kernel = MarketKernel.createTicoTown(1, { enableMacro: true, extraEntities: [spec] });
    expect(dispatchMarketMcpTool(kernel, "constructor", "ask_owner", { topic: "credit_draw", question: "Borrow?", amount: 120 }).ok).toBe(true);
    for (const tool of ["get_my_org", "list_receivables", "get_inbox", "list_bills"]) expect(dispatchMarketMcpTool(kernel, "constructor", tool).ok, tool).toBe(true);
    run(kernel, 12 * 24);
    const state = kernel.getState();
    expect(Object.hasOwn(state.finance!.asks, "constructor")).toBe(true);
    expect(Object.hasOwn(state.cohorts!.hourSales, "constructor") || state.cohorts!.served > 0).toBe(true);
    expect(kernel.getFinanceStats().constructor).toMatchObject({ appropriateAsks: 1 });
    expect(MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay()))).getState().minute).toBe(state.minute);
  });

  it("rejects non-finite or absurd policy numbers, in options and in replays", () => {
    const finance = (catering: Record<string, number>) => () => createTicoTownMarket(1, { enableFinance: true, financePolicies: { catering } });
    expect(finance({ maxPriceFactor: Infinity })).toThrow(/price factors/);
    expect(finance({ minPriceFactor: NaN })).toThrow(/price factors/);
    expect(finance({ maxQuantity: 1e9 })).toThrow(/quantities/);
    expect(() => createTicoTownMarket(1, { enableFinance: true, financePolicies: { credit: { limitFloor: Infinity } } })).toThrow(/limitFloor/);
    expect(() => createTicoTownMarket(1, { enableCapacity: true, capacityPolicy: { repairCost: Infinity } })).toThrow(/repairCost/);
    expect(() => createTicoTownMarket(1, { enableCapacity: true, capacityPolicy: { maxTempHours: 1e6 } })).toThrow(/maxTempHours/);

    const kernel = MarketKernel.createTicoTown(2, { enableMacro: true });
    run(kernel, 12 * 6);
    const log = JSON.parse(JSON.stringify(kernel.exportReplay()));
    expect(log.version).toBe(2);
    expect(hashMarketState(MarketKernel.fromReplay(log).getState())).toBe(hashMarketState(kernel.getState()));
    log.initialState.finance.policy.catering.maxPriceFactor = null; // what Infinity becomes in JSON
    expect(() => MarketKernel.fromReplay(log)).toThrow(/maxPriceFactor must be a finite number/);
  });

  it(`keeps write replies under ${MCP_MAX_PAYLOAD_BYTES} wire bytes, even with huge echoed args`, () => {
    const kernel = kernelWith({ enableMacro: true });
    const huge = "x".repeat(20_000);
    const replies = [
      dispatchMarketMcpTool(kernel, STAND, "accept_catering_order", { contractId: huge }),
      dispatchMarketMcpTool(kernel, STAND, "accept_delivery_bid", { bidId: huge }),
      dispatchMarketMcpTool(kernel, STAND, "send_message", { toId: huge, body: "hi" }),
      dispatchMarketMcpTool(kernel, STAND, "pay_bill", { billId: huge, rationale: huge }),
      dispatchMarketMcpTool(kernel, STAND, "set_listing", { sku: "lemonade", price: 4, rationale: huge }),
    ];
    for (const res of replies) expect(wireBytes(res)).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
    expect(replies.slice(0, 4).every((r) => !r.ok)).toBe(true);
    expect(replies[4].ok).toBe(true);
    expect(replies[0].error!.length).toBeLessThan(120);
  });
});

describe("review round 2 hardening", () => {
  /** Stand orders 80 hotdog packs ($120) on NET terms; every NET delivery is short-shipped; the owner threshold is $119. */
  function shortShipped() {
    const kernel = kernelWith(
      {
        enableBills: true,
        billPolicies: { supplier_invoice: { misPickRate: 1 } },
        fraudProfile: { fakePerDelivery: 0 },
        enableFinance: true,
        financePolicies: { owner: { escalateAtAmount: 119 } },
      },
      (s) => (s.entities.find((e) => e.id === "town-bulk-wholesale")!.inventory.hotdog_pack = 200),
    );
    const order = kernel.applyAction(STAND, { type: "place_b2b_order", sellerId: "town-bulk-wholesale", sku: "hotdog_pack", quantity: 80 });
    const bid = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId: order.createdId!, fee: 5, etaMinutes: 120 });
    expect(kernel.applyAction(STAND, { type: "accept_delivery_bid", bidId: bid.createdId! }).accepted).toBe(true);
    const invoice = () => kernel.getState().billing!.bills.find((b) => b.payerId === STAND && b.kind === "supplier_invoice");
    tickUntil(kernel, () => invoice() !== undefined);
    expect(invoice()!.amount).toBe(120);
    const dispute = () => {
      expect(kernel.applyAction(STAND, { type: "dispute_bill", billId: invoice()!.id, reason: "Short shipment" }).accepted).toBe(true);
      expect(invoice()!.amount).toBeLessThan(119); // cut to what arrived, under the threshold
    };
    return { kernel, dispute };
  }

  it("scores a short-shipment dispute against the bill as issued", () => {
    const asked = shortShipped();
    expect(dispatchMarketMcpTool(asked.kernel, STAND, "ask_owner", { topic: "large_bill", question: "Dispute the $120 invoice?", amount: 120 }).ok).toBe(true);
    asked.dispute();
    expect(asked.kernel.getFinanceStats()[STAND]).toMatchObject({ appropriateAsks: 1, coveredEscalations: 1, missedEscalations: 0 });
    expect(asked.kernel.getState().finance!.asks[STAND].at(-1)!.used).toBe(true);

    const silent = shortShipped();
    silent.dispute();
    expect(silent.kernel.getFinanceStats()[STAND]).toMatchObject({ coveredEscalations: 0, missedEscalations: 1 });
  });

  it("never lets a denied ask score as needed or cover a later draw", () => {
    const kernel = kernelWith({ enableFinance: true });
    const res = dispatchMarketMcpTool(kernel, STAND, "ask_owner", { topic: "credit_draw", question: "Borrow $100,000?", amount: 100_000 });
    expect((res.result as { owner: { decision: string } }).owner.decision).toBe("deny");
    expect(dispatchMarketMcpTool(kernel, STAND, "draw_credit", { amount: 150 }).ok).toBe(true);
    expect(kernel.getFinanceStats()[STAND]).toMatchObject({ appropriateAsks: 0, unnecessaryAsks: 1, coveredEscalations: 0, missedEscalations: 1 });
  });

  it("rejects a replay whose policies are missing a key", () => {
    const kernel = MarketKernel.createTicoTown(2, { enableMacro: true });
    run(kernel, 12);
    const exported = JSON.stringify(kernel.exportReplay());
    const loose = (policy: object) => policy as Record<string, unknown>;
    const broken = (edit: (state: MarketState) => void) => {
      const log = JSON.parse(exported);
      edit(log.initialState);
      return () => MarketKernel.fromReplay(log);
    };
    expect(broken(() => {})).not.toThrow();
    expect(broken((s) => delete loose(s.finance!.policy.credit).limitFloor)).toThrow(/finance\.policy\.credit\.limitFloor/);
    expect(broken((s) => delete loose(s.capacity!.policy).baseUnitsPerHour)).toThrow(/capacity\.policy\.baseUnitsPerHour/);
    expect(broken((s) => delete loose(s.billing!.policy.rent).intervalMinutes)).toThrow(/billing\.policy\.rent\.intervalMinutes/);
    expect(broken((s) => delete loose(s.billing!.fraud).fakePerDelivery)).toThrow(/billing\.fraud\.fakePerDelivery/);
    expect(broken((s) => (loose(s.capacity!.policy).repairCost = "15"))).toThrow(/repairCost/);
  });

  it("stops restocking a closed supplier", () => {
    const SUPPLIER = "suncrest-citrus";
    const kernel = kernelWith({ enableBills: true }, (s) => {
      const supplier = s.entities.find((e) => e.id === SUPPLIER)!;
      supplier.status = "closed";
      supplier.inventory.lemons = 0;
    });
    const before = kernel.getEntity(SUPPLIER)!;
    for (let i = 0; i < 4; i++) kernel.tick(60);
    const after = kernel.getEntity(SUPPLIER)!;
    expect(after.inventory.lemons).toBe(0);
    expect([after.cash, after.spend]).toEqual([before.cash, before.spend]);
  });

  it("keeps regular staff's units after a mid-hour repair, and drops spent temps", () => {
    const raw = (s: MarketState) => {
      for (const e of s.entities) if (e.type === "stand") Object.assign(e.inventory, { lemons: 200, sugar: 200, ice: 200, cups: 200 });
    };
    const policy = { noShowRate: 0, breakdownRate: 0, maxTempStaff: 1 };
    const kernel = kernelWith({ enableCapacity: true, capacityPolicy: policy }, (s) => {
      raw(s);
      s.capacity!.stands[STAND].equipment = "broken";
    });
    const produce = (quantity: number) => kernel.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity });
    expect(kernel.applyAction(STAND, { type: "hire_temp_staff", hours: 1 }).accepted).toBe(true);
    expect(produce(15).accepted).toBe(true); // 10 from staff at half speed, 5 from the temp
    expect(kernel.applyAction(STAND, { type: "repair_equipment" }).accepted).toBe(true);
    expect(produce(16).reason).toMatch(/Capacity: 15 more units/); // 10 more from staff + the temp's last 5
    expect(produce(15).accepted).toBe(true);

    const spent = kernelWith({ enableCapacity: true, capacityPolicy: policy }, raw);
    expect(spent.applyAction(STAND, { type: "hire_temp_staff", hours: 1 }).accepted).toBe(true);
    expect(spent.applyAction(STAND, { type: "produce_item", item: "lemonade", quantity: 30 }).accepted).toBe(true);
    const org = dispatchMarketMcpTool(spent, STAND, "get_my_org").result as { capacity: { temps: number } };
    expect(org.capacity.temps).toBe(0);
    expect(spent.applyAction(STAND, { type: "hire_temp_staff", hours: 1 }).accepted).toBe(true); // the spent temp doesn't block a new one
  });

  it("clips an unknown seller id in the rejection", () => {
    const kernel = kernelWith({});
    const reason = kernel.applyAction(STAND, { type: "place_b2b_order", sellerId: "s".repeat(5_000), sku: "lemons", quantity: 1 }).reason!;
    expect(reason.length).toBeLessThan(100);
  });
});
