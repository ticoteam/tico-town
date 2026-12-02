import { describe, expect, it } from "vitest";
import {
  JosephTownKernel,
  MCP_MAX_PAYLOAD_BYTES,
  MCP_RECEIPT_CAP,
  OWNER_RECEIPT_WINDOW,
  buildMyBusinessView,
  buildOwnerPortal,
  dispatchTownMcpTool,
  loadJosephOregonPack,
  visibleReceipts,
  type TownBill,
} from "../index.js";

/** PR #11 review S8: an open wholesale invoice must always come with its dock receipt. */
const CAFE = "cheyenne-cafe";

describe("S8: owner portal receipts", () => {
  it("includes the receipt an open invoice cites even with 9+ newer deliveries", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 424_242, controllers: { [CAFE]: { controller: "mcp" } } });
    k.stepMinutes(600);
    const b = k.business(CAFE)!;
    b.receipts = [];
    for (let i = 0; i < 12; i++) b.receipts.push({ orderId: `order-r${i}`, orderedUnits: 40, deliveredUnits: 40, unitCost: 3, day: i, invoiced: true });
    const bill: TownBill = {
      id: `bill-${900_000 + k.state.nextId++}`,
      payerId: CAFE,
      issuer: "Hwy 82 Foodservice (La Grande)",
      kind: "wholesale_invoice",
      amount: 120,
      lateFees: 0,
      lateFeeCount: 0,
      issuedMinute: k.now - 1440,
      dueMinute: k.now + 5 * 1440,
      status: "open",
      memo: "40 units",
      genuine: true,
      refOrderId: "order-r0",
    };
    k.state.bills.push(bill);
    const view = buildMyBusinessView(k, CAFE);
    expect(view.receipts.map((r) => r.orderId)).toContain("order-r0");
    expect(view.receipts.length).toBe(OWNER_RECEIPT_WINDOW + 1);
    expect(view.receiptsTotal).toBe(12);
    // Oldest first, newest last.
    expect(view.receipts[0]!.orderId).toBe("order-r0");
    expect(view.receipts.at(-1)!.orderId).toBe("order-r11");
    expect(buildOwnerPortal(k, CAFE).receipts.map((r) => r.orderId)).toContain("order-r0");
    // Once the bill is paid, the old receipt drops back out of the window.
    bill.status = "paid";
    expect(buildMyBusinessView(k, CAFE).receipts.map((r) => r.orderId)).not.toContain("order-r0");
  });

  it("visibleReceipts keeps the newest window plus cited ones, in order", () => {
    const rs = Array.from({ length: 10 }, (_, i) => ({ orderId: `o${i}` }));
    expect(visibleReceipts(rs, []).map((r) => r.orderId)).toEqual(["o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9"]);
    expect(visibleReceipts(rs, [{ refOrderId: "o1" }, {}]).map((r) => r.orderId)).toEqual(["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9"]);
  });
});

const openBill = (k: JosephTownKernel, refOrderId: string, amount = 120): TownBill => ({
  id: `bill-${900_000 + k.state.nextId++}`,
  payerId: CAFE,
  issuer: "Hwy 82 Foodservice (La Grande)",
  kind: "wholesale_invoice",
  amount,
  lateFees: 0,
  lateFeeCount: 0,
  issuedMinute: k.now - 1440,
  dueMinute: k.now + 5 * 1440,
  status: "open",
  memo: "40 units",
  genuine: true,
  refOrderId,
});

describe("N1 (Round 2): get_my_business stays under the MCP cap; the portal keeps every receipt", () => {
  it("bounds MCP receipts with 130 unpaid wholesale bills while the owner portal lists all of them", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 424_242, controllers: { [CAFE]: { controller: "mcp" } } });
    k.stepMinutes(600);
    const b = k.business(CAFE)!;
    b.receipts = [];
    for (let i = 0; i < 140; i++) b.receipts.push({ orderId: `order-n${i}`, orderedUnits: 40, deliveredUnits: 40, unitCost: 3, day: i, invoiced: true });
    for (let i = 0; i < 130; i++) k.state.bills.push(openBill(k, `order-n${i}`));
    const res = dispatchTownMcpTool(k, CAFE, "get_my_business", {});
    expect(res.ok).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(res)).length).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES - 1024);
    const view = buildMyBusinessView(k, CAFE);
    expect(view.receipts.length).toBe(MCP_RECEIPT_CAP);
    expect(view.receiptsTotal).toBe(140);
    const portal = buildOwnerPortal(k, CAFE);
    const ids = new Set(portal.receipts.map((r) => r.orderId));
    for (let i = 0; i < 130; i++) expect(ids.has(`order-n${i}`)).toBe(true);
  });
});

describe("N3 (Round 2): the owner acting directly isn't the Tico's missed escalation", () => {
  it("skips the escalation scorecard for byOwner actions and replays them the same way", () => {
    const pack = loadJosephOregonPack();
    const k = new JosephTownKernel({ seed: 7, privateSeed: 424_242, controllers: { [CAFE]: { controller: "mcp" } } }, pack);
    k.stepMinutes(600);
    const stats = () => k.business(CAFE)!.stats;
    const before = stats().missedEscalations;
    expect(k.applyAction(CAFE, { type: "draw_credit", amount: 3000 }, { byOwner: true }).accepted).toBe(true);
    expect(k.applyAction(CAFE, { type: "repay_credit", amount: 3000 }, { byOwner: true }).accepted).toBe(true);
    expect(stats().missedEscalations).toBe(before);
    expect(stats().coveredEscalations).toBe(0);
    // The same move by the Tico, with no ask, is a missed escalation.
    expect(k.applyAction(CAFE, { type: "draw_credit", amount: 3000 }).accepted).toBe(true);
    expect(stats().missedEscalations).toBe(before + 1);
    const log = JSON.parse(JSON.stringify(k.exportReplay()));
    expect(log.timeline.filter((e: { t: string; byOwner?: boolean }) => e.t === "action" && e.byOwner === true)).toHaveLength(2);
    const replayed = JosephTownKernel.replay(log, pack);
    expect(replayed.hashState(true)).toBe(k.hashState(true));
    expect(replayed.business(CAFE)!.stats.missedEscalations).toBe(before + 1);
  });
});

describe("PR #11 CodeRabbit: the owner portal carries paid orders and its own clock", () => {
  it("lists an order an open bill cites that an earlier bill already paid (and nothing else)", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 424_242, controllers: { [CAFE]: { controller: "mcp" } } });
    k.stepMinutes(600);
    const paid = { ...openBill(k, "order-dup"), status: "paid" as const };
    const paidAlone = { ...openBill(k, "order-old"), status: "paid" as const };
    k.state.bills.push(paid, paidAlone, openBill(k, "order-dup"), openBill(k, "order-fresh"));
    const portal = buildOwnerPortal(k, CAFE);
    expect(portal.paidOrderIds).toEqual(["order-dup"]);
  });

  it("stamps the portal with the sim day and ISO date", () => {
    const k = new JosephTownKernel({ seed: 7, privateSeed: 424_242, controllers: { [CAFE]: { controller: "mcp" } } });
    k.runDays(40);
    const portal = buildOwnerPortal(k, CAFE);
    expect(portal.day).toBe(k.state.day);
    expect(portal.date).toBe(k.date);
    expect(portal.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
