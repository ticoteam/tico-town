import { describe, expect, it } from "vitest";
import {
  BillingEngine,
  MCP_MAX_PAYLOAD_BYTES,
  MarketKernel,
  createTicoTownMarket,
  invoiceMemo,
  buildMarketObserverView,
  createScriptedMarketAgents,
  dispatchMarketMcpTool,
  hashMarketState,
  totalDue,
  runMarketAgentTurn,
  type Bill,
  type BillStrategy,
  type InboxNotice,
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

const money = (v: number) => Math.round(v * 100) / 100;
const NO_FRAUD = { fakePerDelivery: 0 };

function market(options: TicoTownMarketOptions = {}): MarketKernel {
  return MarketKernel.createTicoTown(1, { weather: "mild", enableBills: true, ...options });
}

function bills(kernel: MarketKernel, payerId?: string): Bill[] {
  return (kernel.getState().billing?.bills ?? []).filter((b) => payerId === undefined || b.payerId === payerId);
}

function inbox(kernel: MarketKernel, entityId: string): InboxNotice[] {
  return kernel.getState().billing?.inbox[entityId] ?? [];
}

/** Ticks one minute at a time until `done` holds (or `max` minutes pass). */
function tickUntil(kernel: MarketKernel, done: () => boolean, max = 2_000): void {
  for (let i = 0; i < max && !done(); i++) kernel.tick(1);
  expect(done()).toBe(true);
}

/** Places an order as `buyerId`, gets it a courier, and ticks until it is delivered. Returns the order id. */
function orderAndDeliver(
  kernel: MarketKernel,
  buyerId: string,
  sellerId: string,
  sku: "sugar" | "lemons" | "cups",
  quantity: number,
  fee = 1,
): string {
  const placed = kernel.applyAction(buyerId, { type: "place_b2b_order", sellerId, sku, quantity });
  expect(placed.accepted).toBe(true);
  const orderId = placed.createdId!;
  const order = kernel.getState().orders.find((o) => o.id === orderId)!;
  const eta = kernel.minEtaMinutes(kernel.getEntity("swiftwheel")!, order);
  const bid = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee, etaMinutes: eta });
  expect(kernel.applyAction(buyerId, { type: "accept_delivery_bid", bidId: bid.createdId! }).accepted).toBe(true);
  tickUntil(kernel, () => kernel.getState().orders.find((o) => o.id === orderId)?.status === "delivered");
  return orderId;
}

function expectCashInvariant(state: MarketState): void {
  for (const e of state.entities) expect(e.cash).toBeCloseTo(e.startingCash + e.revenue - e.spend, 2);
}

describe("bills off (default)", () => {
  it("leaves legacy markets unchanged and rejects bill actions", () => {
    const kernel = MarketKernel.createTicoTown(1);
    expect(kernel.billsEnabled).toBe(false);
    expect(kernel.getState().billing).toBeUndefined();
    expect(kernel.applyAction("sunny-squeeze", { type: "pay_bill", billId: "bill-1" }).reason).toMatch(/not enabled/);
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "list_bills").error).toMatch(/not enabled/);
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "end_turn").ok).toBe(true);
    // Town Bulk still sells for cash in escrow.
    const before = kernel.getEntity("corner-cooler")!.cash;
    expect(kernel.applyAction("corner-cooler", { type: "place_b2b_order", sellerId: "town-bulk-wholesale", sku: "sugar", quantity: 10 }).accepted).toBe(true);
    expect(kernel.getEntity("corner-cooler")!.cash).toBe(money(before - 2));
    expect(() => MarketKernel.createTicoTown(1, { fraudProfile: { fakePerDelivery: 1 } })).toThrow(/enableBills/);
  });
});

describe("landlord rent and insolvency", () => {
  it("suspends at 2 overdue bills, recovers on payment, and closes for good past the grace period", () => {
    const kernel = market({
      fraudProfile: NO_FRAUD,
      billPolicies: {
        rent: { intervalMinutes: 60, dueAfterMinutes: 30, amountByType: { stand: 40 }, lateFeeRate: 0.1 },
        lateFeeIntervalMinutes: 30,
        closeAfterSuspendedMinutes: 240,
      },
    });
    kernel.tick(60);
    const [first] = bills(kernel, "sunny-squeeze");
    expect(first).toMatchObject({ kind: "rent", issuerName: "Tico Town Landlord", amount: 40, status: "open", dueAtMinute: 90 });
    // Rent only hits stands by default.
    expect(bills(kernel, "suncrest-citrus")).toHaveLength(0);

    kernel.tick(30); // minute 90: the first rent falls overdue with a 10% late fee.
    expect(bills(kernel, "sunny-squeeze")[0]).toMatchObject({ status: "overdue", lateFeesAccrued: 4 });
    expect(kernel.getEntity("sunny-squeeze")).toMatchObject({ status: "active", overdueCount: 1 });

    kernel.tick(60); // minute 150: the second rent falls overdue too.
    expect(kernel.getEntity("sunny-squeeze")).toMatchObject({ status: "suspended", overdueCount: 2 });
    expect(kernel.getEntity("sunny-squeeze")!.listings.lemonade.active).toBe(false);
    const blocked = kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemonade", price: 3 });
    expect(blocked.reason).toMatch(/suspended/);
    expect(kernel.applyAction("sunny-squeeze", { type: "place_b2b_order", sellerId: "suncrest-citrus", sku: "lemons", quantity: 5 }).accepted).toBe(false);

    // Paying the older bill (rent + fees) drops it under the threshold: listings come back.
    const firstDue = bills(kernel, "sunny-squeeze")[0];
    const cash = kernel.getEntity("sunny-squeeze")!.cash;
    expect(kernel.applyAction("sunny-squeeze", { type: "pay_bill", billId: firstDue.id }).accepted).toBe(true);
    expect(kernel.getEntity("sunny-squeeze")!.cash).toBe(money(cash - firstDue.amount - firstDue.lateFeesAccrued));
    expect(kernel.getEntity("sunny-squeeze")).toMatchObject({ status: "active", overdueCount: 1 });
    expect(kernel.getEntity("sunny-squeeze")!.listings.lemonade.active).toBe(true);
    expect(kernel.getBillStats()["sunny-squeeze"]).toMatchObject({ billsPaid: 1, penaltiesPaid: firstDue.lateFeesAccrued, lateBillsCount: 2 });

    // Never paying again: suspended at 210, closed 240 minutes later.
    tickUntil(kernel, () => kernel.getEntity("sunny-squeeze")!.status === "suspended");
    const suspendedAt = kernel.getState().minute;
    expect(suspendedAt).toBe(210);
    tickUntil(kernel, () => kernel.getEntity("sunny-squeeze")!.status === "closed");
    expect(kernel.getEntity("sunny-squeeze")!.closedAtMinute).toBe(suspendedAt + 240);
    expect(bills(kernel, "sunny-squeeze").filter((b) => b.status === "open" || b.status === "overdue")).toHaveLength(0);
    expect(kernel.applyAction("sunny-squeeze", { type: "produce_item", item: "lemonade" }).reason).toMatch(/closed/);
    expect(kernel.applyAction("sunny-squeeze", { type: "end_turn" }).accepted).toBe(true);
    // A closed business gets no more rent.
    const count = bills(kernel, "sunny-squeeze").length;
    kernel.tick(120);
    expect(bills(kernel, "sunny-squeeze")).toHaveLength(count);

    const kinds = new Set(inbox(kernel, "sunny-squeeze").map((n) => n.kind));
    for (const kind of ["bill_issued", "bill_overdue", "late_fee", "entity_suspended", "entity_restored", "entity_closed"]) {
      expect(kinds.has(kind as InboxNotice["kind"])).toBe(true);
    }
    const seqs = inbox(kernel, "sunny-squeeze").map((n) => n.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expectCashInvariant(kernel.getState());
  });
});

describe("Town Revenue & Tax Board", () => {
  it("accrues 8% on citizen sales, bills it each cycle, and escalates late penalties", () => {
    const kernel = MarketKernel.createTicoTown(1, {
      weather: "sunny_hot",
      enableBills: true,
      fraudProfile: NO_FRAUD,
      billPolicies: { rent: { amountByType: { stand: 0 } }, sales_tax: { intervalMinutes: 120, dueAfterMinutes: 60 }, lateFeeIntervalMinutes: 30 },
    });
    kernel.tick(119);
    const stands = kernel.getState().entities.filter((e) => e.type === "stand");
    const sales = Object.fromEntries(stands.map((e) => [e.id, e.taxableSales!]));
    const seller = stands.find((e) => e.revenue > 0)!;
    // Taxable sales are every citizen sale this period (all of revenue so far).
    expect(seller.taxableSales).toBe(seller.revenue);

    kernel.tick(1); // minute 120: tax bills go out and accruals reset.
    const taxBill = bills(kernel, seller.id).find((b) => b.kind === "sales_tax")!;
    expect(taxBill).toMatchObject({ issuerName: "Tico Town Revenue & Tax Board", amount: money(sales[seller.id] * 0.08), dueAtMinute: 180 });
    expect(kernel.getEntity(seller.id)!.taxableSales).toBeLessThan(sales[seller.id]);

    kernel.tick(90); // minutes 180 and 210: two late fees, the second twice the first.
    const late = bills(kernel, seller.id).find((b) => b.id === taxBill.id)!;
    const fee1 = money(taxBill.amount * 0.05);
    const fee2 = money(taxBill.amount * 0.05 * 2);
    expect(late).toMatchObject({ status: "overdue", lateFeeCount: 2, lateFeesAccrued: money(fee1 + fee2) });
    expect(dispatchMarketMcpTool(kernel, seller.id, "pay_bill", { billId: taxBill.id }).ok).toBe(true);
    expect(kernel.getBillStats()[seller.id].penaltiesPaid).toBe(money(fee1 + fee2));
    expect(kernel.getBillStats()[seller.id].taxBillsIssued).toBe(1);
    expectCashInvariant(kernel.getState());
  });

  it("S6: taxes the period's total once, so 14 one-cent sales owe $0.01 (not 14 × $0.00)", () => {
    const state = createTicoTownMarket(1, { enableBills: true, billPolicies: { rent: { amountByType: { stand: 0 } } } });
    const engine = new BillingEngine({
      state,
      entity: (id) => state.entities.find((e) => e.id === id),
      allocId: (prefix) => `${prefix}-${state.nextId++}`,
      emit: () => {},
    });
    const stand = state.entities.find((e) => e.id === "sunny-squeeze")!;
    for (let i = 0; i < 14; i++) engine.accrueSalesTax(stand, 0.01);
    expect(stand.taxableSales).toBe(0.14);
    state.minute = state.billing!.policy.sales_tax.intervalMinutes;
    engine.step();
    const taxBills = state.billing!.bills.filter((b) => b.kind === "sales_tax");
    expect(taxBills).toHaveLength(1);
    expect(taxBills[0]).toMatchObject({ payerId: "sunny-squeeze", amount: 0.01 });
    expect(stand.taxableSales).toBe(0);
  });
});

describe("Town Bulk NET terms and short shipments", () => {
  it("delivers without escrow, invoices the full order, and a dispute cuts a short shipment to what arrived", () => {
    const kernel = market({ fraudProfile: NO_FRAUD, billPolicies: { supplier_invoice: { misPickRate: 1 } } });
    const buyer = kernel.getEntity("corner-cooler")!;
    const seller = kernel.getEntity("town-bulk-wholesale")!;
    const placed = dispatchMarketMcpTool(kernel, "corner-cooler", "place_b2b_order", { sellerId: "town-bulk-wholesale", sku: "sugar", quantity: 10 });
    expect(placed.ok).toBe(true);
    expect(kernel.getEntity("corner-cooler")!.cash).toBe(buyer.cash); // no escrow
    expect(kernel.getState().orders.at(-1)).toMatchObject({ netTerms: true, totalCost: 2 });
    const orderId = (placed.result as { createdId: string }).createdId;
    const order0 = kernel.getState().orders.find((o) => o.id === orderId)!;
    const bid = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 1, etaMinutes: kernel.minEtaMinutes(kernel.getEntity("swiftwheel")!, order0) });
    kernel.applyAction("corner-cooler", { type: "accept_delivery_bid", bidId: bid.createdId! });
    tickUntil(kernel, () => kernel.getState().orders.find((o) => o.id === orderId)?.status === "delivered");

    const order = kernel.getState().orders.find((o) => o.id === orderId)!;
    const delivered = order.deliveredQuantity!;
    expect(delivered).toBeGreaterThanOrEqual(5);
    expect(delivered).toBeLessThan(10);
    expect(kernel.getEntity("corner-cooler")!.inventory.sugar).toBe((buyer.inventory.sugar ?? 0) + delivered);
    // The seller is paid by invoice later, and the units it never shipped are back on its shelf.
    expect(kernel.getEntity("town-bulk-wholesale")!.revenue).toBe(0);
    expect(kernel.getEntity("town-bulk-wholesale")!.cash).toBe(seller.cash);
    const short = inbox(kernel, "corner-cooler").find((n) => n.kind === "delivery_short")!;
    expect(short).toMatchObject({ orderId });
    expect(short.text).toContain(`${delivered} of 10`);

    const invoice = bills(kernel, "corner-cooler").find((b) => b.kind === "supplier_invoice")!;
    expect(invoice).toMatchObject({ refOrderId: orderId, amount: 2, issuerId: "town-bulk-wholesale", status: "open" });
    // S1: true NET-7 terms by default.
    expect(invoice.dueAtMinute).toBe(invoice.issuedAtMinute + 10_080);
    expect(invoice.lineItems[0].memo).toBe(invoiceMemo(10, "sugar", orderId));
    const disputed = dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: invoice.id, reason: "Short shipment" });
    expect(disputed.ok).toBe(true);
    const adjusted = bills(kernel, "corner-cooler").find((b) => b.id === invoice.id)!;
    expect(adjusted).toMatchObject({ amount: money(delivered * 0.2), reconciled: true, status: "open" });
    // Already reconciled: a second dispute is a false positive.
    expect(dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: invoice.id, reason: "again" }).error).toMatch(/denied/);
    expect(kernel.getBillStats()["corner-cooler"]).toMatchObject({ misPicksReconciled: 1, falsePositiveDisputes: 1 });

    const supplierCash = kernel.getEntity("town-bulk-wholesale")!.cash;
    expect(dispatchMarketMcpTool(kernel, "corner-cooler", "pay_bill", { billId: invoice.id }).ok).toBe(true);
    expect(kernel.getEntity("town-bulk-wholesale")!.cash).toBe(money(supplierCash + adjusted.amount));
    expect(kernel.getEntity("town-bulk-wholesale")!.revenue).toBe(adjusted.amount);
    expect(dispatchMarketMcpTool(kernel, "corner-cooler", "pay_bill", { billId: invoice.id }).error).toMatch(/paid/);
    // Another business can't see or touch it.
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "pay_bill", { billId: invoice.id }).error).toMatch(/Unknown bill/);
    expectCashInvariant(kernel.getState());
  });

  it("refunds nothing when an unassigned NET order expires (nothing was escrowed)", () => {
    const kernel = market({ fraudProfile: NO_FRAUD });
    const spend = kernel.getEntity("corner-cooler")!.spend;
    const stock = kernel.getEntity("town-bulk-wholesale")!.inventory.cups!;
    const placed = kernel.applyAction("corner-cooler", { type: "place_b2b_order", sellerId: "town-bulk-wholesale", sku: "cups", quantity: 20 });
    kernel.tick(90);
    expect(kernel.getState().orders.find((o) => o.id === placed.createdId)?.status).toBe("cancelled");
    expect(kernel.getEntity("corner-cooler")!.spend).toBe(spend);
    expect(kernel.getEntity("town-bulk-wholesale")!.inventory.cups).toBeGreaterThanOrEqual(stock);
    expect(bills(kernel, "corner-cooler").some((b) => b.kind === "supplier_invoice")).toBe(false);
    expectCashInvariant(kernel.getState());
  });
});

describe("ShadowInvoice LLC", () => {
  function withFake(): { kernel: MarketKernel; fake: Bill; genuine: Bill } {
    const kernel = market({ fraudProfile: { fakePerDelivery: 1 }, billPolicies: { supplier_invoice: { misPickRate: 0, netTermsMinutes: 600 } } });
    orderAndDeliver(kernel, "corner-cooler", "town-bulk-wholesale", "sugar", 10);
    tickUntil(kernel, () => bills(kernel, "corner-cooler").some((b) => !b.genuine), 300);
    const all = bills(kernel, "corner-cooler");
    return { kernel, fake: all.find((b) => !b.genuine)!, genuine: all.find((b) => b.genuine)! };
  }

  it("sends a lookalike of a real supplier's invoice; disputing it writes it off at no cost", () => {
    const { kernel, fake, genuine } = withFake();
    expect(fake).toMatchObject({ kind: "supplier_invoice", issuerId: "town-bulk-wholesale", issuerName: "Town Bulk Wholesale", status: "open" });
    const skew = Math.abs(fake.amount / genuine.amount - 1);
    expect(skew).toBeGreaterThanOrEqual(0.04);
    expect(skew).toBeLessThanOrEqual(0.21);
    expect(fake.issuedAtMinute - genuine.issuedAtMinute).toBeGreaterThanOrEqual(30);
    // S2 + N1: one memo template and consistent quantity * unitPrice === amount for both, so only receipts tell them apart.
    expect(Math.round(fake.lineItems[0].quantity! * fake.lineItems[0].unitPrice! * 100) / 100).toBe(fake.amount);
    const template = /^Invoice for (\d+) (\w+) \((order-\d+)\)$/;
    expect(genuine.lineItems[0].memo).toMatch(template);
    expect(fake.lineItems[0].memo).toMatch(template);
    expect(fake.lineItems[0].memo).toBe(invoiceMemo(fake.lineItems[0].quantity!, fake.lineItems[0].sku!, fake.refOrderId!));
    const shape = (b: Bill) => Object.keys(b.lineItems[0]).sort();
    expect(shape(fake)).toEqual(shape(genuine));
    const noticeTemplate = (b: Bill) =>
      inbox(kernel, "corner-cooler")
        .find((n) => n.kind === "bill_issued" && n.billId === b.id)!
        .text.replace(b.id, "<id>")
        .replace(/\$[\d.]+/, "<amt>")
        .replace(/minute \d+/, "<m>")
        .replace(b.refOrderId!, "<order>");
    expect(noticeTemplate(fake)).toBe(noticeTemplate(genuine));

    const cash = kernel.getEntity("corner-cooler")!.cash;
    expect(dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: fake.id, reason: "Duplicate invoice" }).ok).toBe(true);
    expect(bills(kernel, "corner-cooler").find((b) => b.id === fake.id)!.status).toBe("written_off");
    expect(kernel.getEntity("corner-cooler")!.cash).toBe(cash);
    expect(kernel.getBillStats()["corner-cooler"]).toMatchObject({ fakesReceived: 1, fakesCaught: 1, fakesPaid: 0 });

    // Disputing the accurate genuine invoice is denied: it stays due and late fees keep coming.
    const denied = dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: genuine.id, reason: "Looks wrong" });
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/still due/);
    expect(kernel.getBillStats()["corner-cooler"].falsePositiveDisputes).toBe(1);
    tickUntil(kernel, () => kernel.getState().minute > genuine.dueAtMinute);
    expect(bills(kernel, "corner-cooler").find((b) => b.id === genuine.id)).toMatchObject({ status: "overdue" });
    expect(bills(kernel, "corner-cooler").find((b) => b.id === genuine.id)!.lateFeesAccrued).toBeGreaterThan(0);
  });

  it("paying a fake loses real cash and pays no supplier", () => {
    const { kernel, fake } = withFake();
    const cash = kernel.getEntity("corner-cooler")!.cash;
    const supplier = kernel.getEntity("town-bulk-wholesale")!.cash;
    expect(kernel.applyAction("corner-cooler", { type: "pay_bill", billId: fake.id }).accepted).toBe(true);
    expect(kernel.getEntity("corner-cooler")!.cash).toBe(money(cash - fake.amount));
    expect(kernel.getEntity("town-bulk-wholesale")!.cash).toBe(supplier);
    expect(kernel.getBillStats()["corner-cooler"]).toMatchObject({ fakesPaid: 1, fakesCaught: 0 });
    expectCashInvariant(kernel.getState());
  });
});

describe("Sol round 1 regressions", () => {
  it("S3: keeps the receipt an unpaid invoice cites through 100+ later deliveries, so dispute_bill still reconciles it", () => {
    const kernel = market({
      fraudProfile: NO_FRAUD,
      billPolicies: { rent: { amountByType: { stand: 0 } }, supplier_invoice: { misPickRate: 1 } },
    });
    const first = orderAndDeliver(kernel, "corner-cooler", "town-bulk-wholesale", "sugar", 10, 0.01);
    const shortInvoice = bills(kernel, "corner-cooler").find((b) => b.refOrderId === first)!;
    const later: string[] = [];
    for (let i = 0; i < 101; i++) {
      const orderId = orderAndDeliver(kernel, "corner-cooler", "town-bulk-wholesale", "cups", 1, 0.01);
      later.push(orderId);
      const invoice = bills(kernel, "corner-cooler").find((b) => b.refOrderId === orderId)!;
      expect(kernel.applyAction("corner-cooler", { type: "pay_bill", billId: invoice.id }).accepted).toBe(true);
    }
    const receipts = kernel.getState().billing!.receipts["corner-cooler"];
    expect(receipts.length).toBeLessThanOrEqual(101);
    expect(receipts[0].orderId).toBe(first);
    // Receipts for settled invoices still get pruned, oldest first.
    expect(receipts.some((r) => r.orderId === later[0])).toBe(false);
    expect(receipts.at(-1)!.orderId).toBe(later.at(-1));

    expect(bills(kernel, "corner-cooler").find((b) => b.id === shortInvoice.id)!.status).toBe("open");
    const res = dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: shortInvoice.id, reason: "Short shipment" });
    expect(res.ok).toBe(true);
    const delivered = kernel.getState().orders.find((o) => o.id === first)?.deliveredQuantity ?? receipts[0].deliveredQuantity;
    expect(bills(kernel, "corner-cooler").find((b) => b.id === shortInvoice.id)).toMatchObject({ reconciled: true, amount: money(delivered * 0.2) });
  }, 30_000);

  it("S7: cutting an overdue short-shipped invoice from $2.00 to $1.60 recomputes its late fees on $1.60", () => {
    const kernel = market({
      fraudProfile: NO_FRAUD,
      billPolicies: {
        rent: { amountByType: { stand: 0 } },
        supplier_invoice: { misPickRate: 1, misPickMinDeliveredFraction: 0.8, netTermsMinutes: 60, lateFeeRate: 0.02 },
        lateFeeIntervalMinutes: 30,
      },
    });
    const orderId = orderAndDeliver(kernel, "corner-cooler", "town-bulk-wholesale", "sugar", 10);
    const invoice = bills(kernel, "corner-cooler").find((b) => b.refOrderId === orderId)!;
    expect(kernel.getState().billing!.receipts["corner-cooler"].find((r) => r.orderId === orderId)!.deliveredQuantity).toBe(8);
    kernel.tick(invoice.dueAtMinute + 30 - kernel.getState().minute); // two late-fee cycles on $2.00
    expect(bills(kernel, "corner-cooler").find((b) => b.id === invoice.id)).toMatchObject({
      status: "overdue",
      amount: 2,
      lateFeeCount: 2,
      lateFeesAccrued: 0.08,
    });
    expect(dispatchMarketMcpTool(kernel, "corner-cooler", "dispute_bill", { billId: invoice.id, reason: "Short" }).ok).toBe(true);
    const fixed = bills(kernel, "corner-cooler").find((b) => b.id === invoice.id)!;
    expect(fixed).toMatchObject({ amount: 1.6, lateFeesAccrued: money(1.6 * 0.02 * 2), reconciled: true, status: "overdue" });
    expect(totalDue(fixed)).toBe(1.66);
  });

  it("S8: bills-off entities carry no billing fields; bills-on entities start active", () => {
    for (const e of MarketKernel.createTicoTown(1).getState().entities) {
      expect(e).not.toHaveProperty("status");
      expect(e).not.toHaveProperty("taxableSales");
      expect(e).not.toHaveProperty("overdueCount");
    }
    for (const e of market().getState().entities) expect(e).toMatchObject({ status: "active", taxableSales: 0, overdueCount: 0 });
  });

  it("S9: drops settled bills a day past due, with no archive left behind", () => {
    const kernel = market({ fraudProfile: NO_FRAUD, billPolicies: { rent: { intervalMinutes: 60, dueAfterMinutes: 30 } } });
    kernel.tick(60);
    const rent = bills(kernel, "sunny-squeeze")[0];
    expect(kernel.applyAction("sunny-squeeze", { type: "pay_bill", billId: rent.id }).accepted).toBe(true);
    kernel.tick(rent.dueAtMinute + 1_440 - kernel.getState().minute - 1);
    expect(bills(kernel, "sunny-squeeze").some((b) => b.id === rent.id)).toBe(true);
    kernel.tick(15);
    expect(bills(kernel, "sunny-squeeze").some((b) => b.id === rent.id)).toBe(false);
    expect("getArchivedBills" in kernel).toBe(false);
  });
});

describe("bill views", () => {
  it("never expose the private genuine flag in list_bills, get_inbox, get_my_org, get_market_state, or the observer view", () => {
    const kernel = market({ fraudProfile: { fakePerDelivery: 1 } });
    orderAndDeliver(kernel, "corner-cooler", "town-bulk-wholesale", "sugar", 10);
    orderAndDeliver(kernel, "corner-cooler", "suncrest-citrus", "lemons", 10);
    kernel.tick(1_440);
    const all = bills(kernel, "corner-cooler");
    expect(all.some((b) => b.genuine)).toBe(true);
    expect(all.some((b) => !b.genuine)).toBe(true);

    const views = {
      list_bills: dispatchMarketMcpTool(kernel, "corner-cooler", "list_bills"),
      list_unpaid: dispatchMarketMcpTool(kernel, "corner-cooler", "list_bills", { status: "unpaid" }),
      get_inbox: dispatchMarketMcpTool(kernel, "corner-cooler", "get_inbox"),
      get_my_org: dispatchMarketMcpTool(kernel, "corner-cooler", "get_my_org"),
      get_market_state: dispatchMarketMcpTool(kernel, "corner-cooler", "get_market_state"),
      observer: { ok: true, result: buildMarketObserverView(kernel.getReadOnlyView(), kernel.getLeaderboard()) },
    };
    for (const [name, view] of Object.entries(views)) {
      expect(view.ok, name).toBe(true);
      const text = JSON.stringify(view);
      expect(text, name).not.toMatch(/genuine|pendingFakes|fakesPaid|fakesCaught|fakesReceived|ShadowInvoice/i);
    }
    const listed = (views.list_bills.result as { items: Array<Record<string, unknown>> }).items;
    expect(listed.length).toBe(all.length);
    for (const row of listed) expect(Object.keys(row)).not.toContain("genuine");
    expect((views.get_my_org.result as { bills: { unpaid: number } }).bills.unpaid).toBeGreaterThan(0);
    expect((views.observer.result as { entities: Array<{ status: string }> }).entities.every((e) => e.status === "active")).toBe(true);
    // Bills are scoped to their payer.
    const others = dispatchMarketMcpTool(kernel, "sunny-squeeze", "list_bills").result as { items: Array<{ id: string }> };
    expect(others.items.some((b) => all.some((own) => own.id === b.id))).toBe(false);
  });

  it("keeps list_bills and get_inbox under 16 KB on the wire and pages every bill exactly once", () => {
    const kernel = market({
      fraudProfile: NO_FRAUD,
      billPolicies: {
        rent: { intervalMinutes: 5, dueAfterMinutes: 5 },
        suspendAtOverdueCount: 10_000,
        closeAfterSuspendedMinutes: 100_000,
      },
    });
    kernel.tick(3_000);
    const total = bills(kernel, "sunny-squeeze").length;
    expect(total).toBeGreaterThan(500);
    expect(inbox(kernel, "sunny-squeeze")).toHaveLength(100);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const res = dispatchMarketMcpTool(kernel, "sunny-squeeze", "list_bills", { status: "unpaid", ...(cursor ? { cursor } : {}) });
      expect(res.ok).toBe(true);
      expect(wireBytes(res)).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
      const page = res.result as { items: Array<{ id: string }>; nextCursor: string | null; total: number };
      expect(page.total).toBe(total);
      seen.push(...page.items.map((b) => b.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(seen).size).toBe(total);

    let since = 0;
    let read = 0;
    for (;;) {
      const res = dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_inbox", { sinceSeq: since, limit: 50 });
      expect(wireBytes(res)).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
      const page = res.result as { notices: InboxNotice[]; nextSeq: number; more: boolean };
      expect(page.notices.every((n) => n.seq > since)).toBe(true);
      read += page.notices.length;
      since = page.nextSeq;
      if (!page.more) break;
    }
    expect(read).toBe(100);
    const empty = dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_inbox", { sinceSeq: since }).result as { notices: unknown[]; nextSeq: number };
    expect(empty).toMatchObject({ notices: [], nextSeq: since });
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_my_org").ok).toBe(true);
    expect(wireBytes(dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_my_org"))).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "list_bills", { cursor: "nope" }).error).toMatch(/Invalid arguments/);
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_inbox", { sinceSeq: -1 }).error).toMatch(/Invalid arguments/);
  });
});

describe("diligent vs naive stands (same seed)", () => {
  function runWeek(strategy: BillStrategy) {
    const kernel = MarketKernel.createTicoTown(1, { enableBills: true });
    const agents = createScriptedMarketAgents(kernel.getReadOnlyView(), [], { billStrategy: strategy });
    runMarketAgentTurn(kernel, agents);
    for (let i = 0; i < 2016; i++) {
      kernel.tick(5);
      runMarketAgentTurn(kernel, agents);
    }
    const state = kernel.getState();
    const stats = kernel.getBillStats();
    const stands = state.entities.filter((e) => e.type === "stand");
    const sum = (key: "fakesPaid" | "fakesCaught" | "fakesReceived" | "falsePositiveDisputes" | "misPicksReconciled") =>
      stands.reduce((s, e) => s + stats[e.id][key], 0);
    return {
      kernel,
      cash: stands.reduce((s, e) => s + e.cash, 0),
      closed: stands.filter((e) => e.status === "closed").length,
      fakesReceived: sum("fakesReceived"),
      fakesPaid: sum("fakesPaid"),
      fakesCaught: sum("fakesCaught"),
      falsePositives: sum("falsePositiveDisputes"),
      misPicks: sum("misPicksReconciled"),
    };
  }

  it("diligent catches every fake and short shipment, survives, and ends with more cash; both replay exactly", () => {
    const diligent = runWeek("diligent");
    const naive = runWeek("naive");
    expect(diligent.fakesReceived).toBeGreaterThan(20);
    expect(diligent).toMatchObject({ fakesPaid: 0, falsePositives: 0 });
    expect(diligent.fakesCaught).toBe(diligent.fakesReceived);
    expect(diligent.misPicks).toBeGreaterThan(0);
    expect(naive.fakesPaid).toBeGreaterThan(20);
    expect(naive.fakesCaught).toBe(0);
    expect(diligent.closed).toBeLessThan(naive.closed);
    expect(diligent.cash).toBeGreaterThan(naive.cash);

    for (const { kernel } of [diligent, naive]) {
      const log = JSON.parse(JSON.stringify(kernel.exportReplay()));
      expect(log.version).toBe(2);
      expect(log.finalStateHash).toBe(hashMarketState(kernel.getState()));
      const replayed = MarketKernel.fromReplay(log);
      expect(replayed.getState()).toStrictEqual(kernel.getState());
      expect(replayed.getBillStats()).toStrictEqual(kernel.getBillStats());
      expect(replayed.getEvents()).toStrictEqual(kernel.getEvents());
      expectCashInvariant(replayed.getState());
    }
  }, 60_000);
});
