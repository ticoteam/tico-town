import { JosephTownKernel, buildTownPublicState, loadJosephOregonPack, type TownBill } from "@tico-town/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalTicoSeat } from "../localTico.js";
import { checkInvoice } from "../townGeo.js";
import { LiveTown, LocalTown, looksLikePublicState } from "../townSource.js";

/** PR #11 CodeRabbit review: logic-level regressions. DOM-level ones are in review11.dom.test.ts. */

const pack = loadJosephOregonPack();
const SEAT = "stubborn-mule-saloon-and-steakhouse";
type SeatInternals = { intercept(a: unknown): { accepted: boolean }; pendingKeys: Set<string> };
const inner = (seat: LocalTicoSeat) => seat as unknown as SeatInternals;

describe("CR1: an invoice for an order already paid is a duplicate", () => {
  const receipt = { orderId: "order-1", ordered: 40, delivered: 40, unitCost: 3, day: 4 };
  const bill = { id: "bill-12", kind: "wholesale_invoice", issuer: "Hwy 82 Foodservice (La Grande)", amount: 120, memo: "40 units", refOrderId: "order-1" };

  it("flags it even though the amount matches the dock receipt", () => {
    expect(checkInvoice(bill, [receipt], [bill]).verdict).toBe("matches");
    const check = checkInvoice(bill, [receipt], [bill], undefined, { paidOrderIds: ["order-1"] });
    expect(check.verdict).toBe("duplicate");
    expect(check.note).toMatch(/already paid/);
  });

  it("leaves other orders alone", () => {
    expect(checkInvoice(bill, [receipt], [bill], undefined, { paidOrderIds: ["order-9"] }).verdict).toBe("matches");
  });
});

describe("CR3: a malformed live frame is rejected and the last good one stays", () => {
  const k = new JosephTownKernel({ seed: 1 }, pack);
  k.stepMinutes(600);
  const good = () => JSON.parse(JSON.stringify(buildTownPublicState(k))) as Record<string, unknown>;

  afterEach(() => vi.unstubAllGlobals());

  it("checks every field the renderer reads", () => {
    expect(looksLikePublicState(good())).toBe(true);
    const broken: Array<(s: Record<string, unknown>) => void> = [
      (s) => delete s.civic,
      (s) => (s.weather = { condition: "clear" }),
      (s) => delete (s.kpis as Record<string, unknown>).gdp30,
      (s) => ((s.businesses as Array<Record<string, unknown>>)[0]!.lon = "west"),
      (s) => (s.citizens as unknown[]).push([1, null, 45, 0]),
      (s) => (s.movers as unknown[]).push({ id: "m", kind: "ufo", lon: 0, lat: 0, activity: "" }),
      (s) => delete s.activeTourists,
    ];
    for (const breakIt of broken) {
      const s = good();
      breakIt(s);
      expect(looksLikePublicState(s)).toBe(false);
    }
  });

  it("keeps the previous frame when a poll returns a body missing civic", async () => {
    const bad = good();
    delete bad.civic;
    const bodies = [good(), bad];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(bodies.shift()), { status: 200 })));
    const frames: unknown[] = [];
    const errors: string[] = [];
    const live = new LiveTown("http://localhost:8787", (f) => frames.push(f), (m) => errors.push(m), 60_000);
    await live.start();
    const first = live.latest;
    expect(first?.civic.length).toBeGreaterThan(0);
    await (live as unknown as { poll(): Promise<void> }).poll();
    live.stop();
    expect(live.latest).toBe(first);
    expect(frames).toHaveLength(1);
    expect(errors[0]).toMatch(/malformed/);
  });
});

describe("CR5: an approved bill payment never charges a late fee the owner didn't see", () => {
  it("holds the payment, says why, and re-asks with the new total", () => {
    const town = new LocalTown();
    const k = town.kernel;
    k.stepMinutes(600);
    town.takeSeat(SEAT);
    const b = k.business(SEAT)!;
    b.cash = 50_000;
    const bill: TownBill = {
      id: `bill-${900_000 + k.state.nextId++}`,
      payerId: SEAT,
      issuer: "Joseph Rentals LLC",
      kind: "rent",
      amount: 4000,
      lateFees: 0,
      lateFeeCount: 0,
      issuedMinute: k.now - 1440,
      dueMinute: k.now + 5 * 1440,
      status: "open",
      memo: "July rent",
      genuine: true,
    };
    k.state.bills.push(bill);
    const pendingPay = () => k.state.asks.filter((a) => a.businessId === SEAT && a.status === "pending" && a.question.includes(bill.issuer));
    expect(inner(town.seat!).intercept({ type: "pay_bill", billId: bill.id }).accepted).toBe(false);
    const ask = pendingPay()[0]!;
    expect(ask.amount).toBe(4000);
    // A late fee posts while the ask waits; the owner then approves the $4,000 they were shown.
    bill.lateFees = 200;
    const res = town.ownerReply(SEAT, ask.id, "approve", "");
    expect(res.accepted).toBe(true);
    expect(bill.status).toBe("open");
    expect(b.cash).toBe(50_000);
    expect(String(res.detail?.note)).toMatch(/now \$4200\.00 \(you approved \$4000\.00\)/);
    // The key is free, so the next review asks again with the new total, and approving that pays.
    expect(inner(town.seat!).pendingKeys.has(`bill:${bill.id}`)).toBe(false);
    inner(town.seat!).intercept({ type: "pay_bill", billId: bill.id });
    const again = pendingPay()[0]!;
    expect(again.amount).toBe(4200);
    town.ownerReply(SEAT, again.id, "approve", "");
    expect(bill.status).toBe("paid");
    town.releaseSeat();
  });
});

describe("CR6: identical offers from one buyer each get their own ask", () => {
  it("doesn't fold the second offer's ask into the first and silently decline it", () => {
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, ownerReplyTimeoutMinutes: 1440 }, pack);
    k.stepMinutes(600);
    const offer = (n: number) => ({ id: `contract-t${n}`, businessId: SEAT, kind: "catering" as const, buyer: "Wallowa Lake Lodge", amount: 4000, units: 1, offeredMinute: k.now, expiresMinute: k.now + 5 * 1440, status: "open" as const, behavior: "on_time" as const });
    const a = offer(1);
    const b = offer(2);
    k.state.offers.push(a, b);
    {
      const seat = new LocalTicoSeat(k, SEAT);
      const question = "Take the catering job from Wallowa Lake Lodge for $4000.00 on NET-30?";
      // What the baseline does for each offer: ask, then decline at once (a pending ask reads as "no").
      for (const o of [a, b]) {
        inner(seat).intercept({ type: "ask_owner", topic: "contract", question, amount: 4000, urgency: "normal" });
        expect(inner(seat).intercept({ type: "respond_to_contract", contractId: o.id, accept: false }).accepted).toBe(false);
      }
      expect(a.status).toBe("open");
      expect(b.status).toBe("open");
      const pending = k.state.asks.filter((x) => x.businessId === SEAT && x.topic === "contract" && x.status === "pending");
      expect(pending).toHaveLength(2);
      expect(inner(seat).pendingKeys.has(`contract:${a.id}`) && inner(seat).pendingKeys.has(`contract:${b.id}`)).toBe(true);
      // A third pass while both are waiting files nothing new.
      inner(seat).intercept({ type: "ask_owner", topic: "contract", question, amount: 4000, urgency: "normal" });
      expect(k.state.asks.filter((x) => x.businessId === SEAT && x.topic === "contract" && x.status === "pending")).toHaveLength(2);
      // Denying the second ask declines only its own offer.
      k.ownerReply(SEAT, pending[1]!.id, "deny", "");
      seat.process();
      expect(b.status).toBe("declined");
      expect(a.status).toBe("open");
      seat.release();
    }
  });
});
