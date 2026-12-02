import { JosephTownKernel, loadJosephOregonPack } from "@tico-town/kernel";
import { describe, expect, it, vi } from "vitest";
import { LiveError, LiveSlot, OwnerTokenBinding, SessionGuard, isLoopbackHost, normalizeServerUrl } from "../liveSession.js";
import { LocalTicoSeat } from "../localTico.js";
import { pickExtruded } from "../mapView.js";
import { appliedText, parseCreditAmount, parseOrderUnits, parsePriceIndex, parseTempHire } from "../ownerInputs.js";
import { checkInvoice, invoiceLooksBad, receiptsComplete } from "../townGeo.js";
import { LocalTown } from "../townSource.js";

/** PR #11 Round 1 review (S1–S12): logic-level regressions. DOM-level ones are in review11.dom.test.ts. */

const pack = loadJosephOregonPack();

describe("S1: owner tokens stay on https and on the server they were typed for", () => {
  it("allows plain http only on loopback", () => {
    expect(normalizeServerUrl("http://localhost:8787/")).toBe("http://localhost:8787");
    expect(normalizeServerUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(normalizeServerUrl("http://[::1]:8787")).toBe("http://[::1]:8787");
    expect(normalizeServerUrl("https://town.example.com/tico/")).toBe("https://town.example.com/tico");
    expect(() => normalizeServerUrl("http://town.example.com")).toThrow(/https/);
    expect(() => normalizeServerUrl("http://192.168.1.20:8787")).toThrow(/https/);
    expect(() => normalizeServerUrl("http://localhost.evil.com")).toThrow(/https/);
    expect(() => normalizeServerUrl("https://user:pw@town.example.com")).toThrow(LiveError);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
  });

  it("clears a typed token when the server field moves to another origin", () => {
    const b = new OwnerTokenBinding();
    b.tokenTyped("own-0123456789abcdef", "http://localhost:8787");
    // Same origin (path edits) keeps it.
    expect(b.serverChanged("own-0123456789abcdef", "http://localhost:8787/town")).toBe(false);
    // Any other origin drops it.
    expect(b.serverChanged("own-0123456789abcdef", "https://evil.example.com")).toBe(true);
    // Nothing to clear when no token is typed.
    expect(b.serverChanged("", "https://other.example.com")).toBe(false);
  });

  it("never overwrites the server when Live Token mode opens with a token typed", () => {
    expect(OwnerTokenBinding.serverOnOpen("http://localhost:8787", "https://god.example.com", "own-0123456789abcdef")).toBe("http://localhost:8787");
    expect(OwnerTokenBinding.serverOnOpen("http://localhost:8787", "https://god.example.com", "")).toBe("https://god.example.com");
    expect(OwnerTokenBinding.serverOnOpen("http://localhost:8787", null, "")).toBe("http://localhost:8787");
  });
});

describe("S2: live sessions drop late answers and abort on Disconnect", () => {
  it("aborts in-flight work and reports it stale after end()", async () => {
    const g = new SessionGuard();
    g.begin();
    let release!: (v: string) => void;
    let seen: AbortSignal | null = null;
    const pending = g.run((signal) => {
      seen = signal;
      return new Promise<string>((r) => (release = r));
    });
    g.end();
    expect(seen!.aborted).toBe(true);
    release("late portal");
    expect(await pending).toEqual({ stale: true });
  });

  it("drops answers from an older session after a reconnect", async () => {
    const g = new SessionGuard();
    const first = g.begin();
    let release!: (v: number) => void;
    const pending = g.run(() => new Promise<number>((r) => (release = r)));
    const second = g.begin();
    expect(second).not.toBe(first);
    expect(g.isCurrent(first)).toBe(false);
    release(1);
    expect(await pending).toEqual({ stale: true });
    expect(await g.run(async () => 2)).toEqual({ stale: false, value: 2 });
  });

  it("runs nothing without a session", async () => {
    const g = new SessionGuard();
    const work = vi.fn(async () => 1);
    expect(await g.run(work)).toEqual({ stale: true });
    expect(work).not.toHaveBeenCalled();
    expect(g.signal.aborted).toBe(true);
  });
});

describe("S5: one God View connection at a time", () => {
  const client = () => ({ stop: vi.fn() });

  it("ignores a second connect while the first is pending", async () => {
    const slot = new LiveSlot<ReturnType<typeof client>>();
    let finish!: () => void;
    const make = vi.fn(client);
    const a = slot.connect(make, () => new Promise<void>((r) => (finish = r)));
    expect(slot.connecting).toBe(true);
    expect(await slot.connect(make, async () => undefined)).toBeNull();
    expect(make).toHaveBeenCalledTimes(1);
    finish();
    const live = await a;
    expect(live).not.toBeNull();
    expect(slot.active).toBe(live);
    expect(live!.stop).not.toHaveBeenCalled();
  });

  it("stops a client that lands after Disconnect instead of orphaning it", async () => {
    const slot = new LiveSlot<ReturnType<typeof client>>();
    let finish!: () => void;
    let made: ReturnType<typeof client> | null = null;
    const a = slot.connect(() => (made = client()), () => new Promise<void>((r) => (finish = r)));
    expect(slot.owns(made!)).toBe(true);
    slot.disconnect();
    expect(made!.stop).toHaveBeenCalled();
    expect(slot.owns(made!)).toBe(false);
    finish();
    expect(await a).toBeNull();
    expect(slot.active).toBeNull();
  });

  it("surfaces a failed start and frees the slot", async () => {
    const slot = new LiveSlot<ReturnType<typeof client>>();
    await expect(slot.connect(client, async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(slot.connecting).toBe(false);
  });
});

describe("S4: switching local businesses keeps pending approvals working", () => {
  it("parks a held payment and pays it when the owner returns and approves", () => {
    const id = "stubborn-mule-saloon-and-steakhouse";
    const other = "cheyenne-cafe";
    const town = new LocalTown();
    const k = town.kernel;
    k.runDays(30);
    town.takeSeat(id);
    const pendingAsks = () => k.state.asks.filter((a) => a.businessId === id && a.status === "pending" && a.topic === "large_bill" && /^Pay /.test(a.question));
    for (let i = 0; i < 3 * 288 && pendingAsks().length === 0; i++) {
      k.stepMinutes(5);
      town.seat!.process();
    }
    const ask = pendingAsks()[0]!;
    expect(ask).toBeDefined();
    const bill = k.billsFor(id).find((b) => (b.status === "open" || b.status === "overdue") && ask.question.includes(b.issuer) && k.totalDue(b) >= 1500)!;
    expect(bill).toBeDefined();
    // Switch away (the business goes back to its scripted baseline) and come straight back.
    town.takeSeat(other);
    expect(k.business(id)!.controller).toBe("scripted");
    town.takeSeat(id);
    expect(town.seat!.hasDeferred(ask.id)).toBe(true);
    expect(town.ownerReply(id, ask.id, "approve", "Pay it.").accepted).toBe(true);
    expect(k.state.bills.find((b) => b.id === bill.id)!.status).toBe("paid");
    expect(town.seat!.hasDeferred(ask.id)).toBe(false);
  });

  it("carries out an approval given while parked once the seat is retaken", () => {
    const id = "stubborn-mule-saloon-and-steakhouse";
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, ownerReplyTimeoutMinutes: 1440 }, pack);
    k.runDays(30);
    let seat = new LocalTicoSeat(k, id);
    let ask = k.state.asks.find((a) => a.businessId === id && a.status === "pending" && /^Pay /.test(a.question));
    for (let i = 0; i < 3 * 288 && !ask; i++) {
      k.stepMinutes(5);
      seat.process();
      ask = k.state.asks.find((a) => a.businessId === id && a.status === "pending" && /^Pay /.test(a.question));
    }
    expect(ask).toBeDefined();
    const billId = k.billsFor(id).find((b) => (b.status === "open" || b.status === "overdue") && ask!.question.includes(b.issuer) && k.totalDue(b) >= 1500)!.id;
    const parked = seat.release();
    expect(parked.deferred.map(([askId]) => askId)).toContain(ask!.id);
    // Approved while nobody is seated there (e.g. by a replayed reply): nothing runs yet.
    k.ownerReply(id, ask!.id, "approve", "");
    expect(k.state.bills.find((b) => b.id === billId)!.status).not.toBe("paid");
    seat = new LocalTicoSeat(k, id, parked);
    seat.checkIn();
    expect(k.state.bills.find((b) => b.id === billId)!.status).toBe("paid");
    seat.release();
  });
});

describe("S8: an invoice outside the receipt window isn't called fraud", () => {
  const bill = { id: "bill-9", kind: "wholesale_invoice", issuer: "Hwy 82 Foodservice (La Grande)", amount: 120, memo: "40 units", refOrderId: "order-1" };
  const newer = Array.from({ length: 8 }, (_, i) => ({ orderId: `order-${i + 2}`, ordered: 40, delivered: 40, unitCost: 3, day: i }));

  it("labels it 'receipt unavailable' on an older, capped server", () => {
    const complete = receiptsComplete({ receipts: newer });
    expect(complete).toBe(false);
    const check = checkInvoice(bill, newer, [bill], undefined, { receiptsComplete: complete });
    expect(check.verdict).toBe("receipt_unavailable");
    expect(invoiceLooksBad(check)).toBe(false);
  });

  it("still flags a missing receipt when the server sends every cited one", () => {
    const complete = receiptsComplete({ receipts: newer, receiptsTotal: 12 });
    expect(complete).toBe(true);
    const check = checkInvoice(bill, newer, [bill], undefined, { receiptsComplete: complete });
    expect(check.verdict).toBe("no_receipt");
    expect(invoiceLooksBad(check)).toBe(true);
  });

  it("matches the cited receipt and labels its day the way the UI does (1-based)", () => {
    const check = checkInvoice(bill, [{ orderId: "order-1", ordered: 40, delivered: 40, unitCost: 3, day: 572 }, ...newer], [bill]);
    expect(check.verdict).toBe("matches");
    expect(check.note).toContain("day 573");
  });
});

describe("S9: tilted 2.5D buildings are hit on their roofs", () => {
  // A 20×20 px footprint at y 100–120 whose roof is lifted 60 px (roof spans y 40–60).
  const tall = { pts: [[100, 100], [120, 100], [120, 120], [100, 120], [100, 100]] as Array<[number, number]>, up: 60 };
  // A low building drawn in front (later), further down the screen.
  const low = { pts: [[90, 130], [130, 130], [130, 150], [90, 150], [90, 130]] as Array<[number, number]>, up: 2 };

  it("hits the roof, the walls and the footprint", () => {
    expect(pickExtruded([tall], 110, 50)).toBe(0);
    expect(pickExtruded([tall], 110, 80)).toBe(0);
    expect(pickExtruded([tall], 110, 110)).toBe(0);
    expect(pickExtruded([tall], 110, 20)).toBe(-1);
    expect(pickExtruded([tall], 60, 50)).toBe(-1);
  });

  it("returns the frontmost of overlapping buildings", () => {
    const front = { pts: [[95, 90], [125, 90], [125, 95], [95, 95], [95, 90]] as Array<[number, number]>, up: 50 };
    expect(pickExtruded([tall, front], 110, 50)).toBe(1);
    expect(pickExtruded([tall, low], 110, 140)).toBe(1);
  });
});

describe("S11: owner inputs are validated, never rounded", () => {
  it("rejects fractions, junk and out-of-range values", () => {
    expect(parseCreditAmount("2000")).toEqual({ ok: true, value: 2000 });
    for (const bad of ["", "abc", "1e3", "0x10", "2000.5", "0", "-5", "250001", "Infinity", "NaN"]) expect(parseCreditAmount(bad).ok, bad).toBe(false);
    expect(parseOrderUnits("100")).toEqual({ ok: true, value: 100 });
    for (const bad of ["1.5", "0", "5001", ""]) expect(parseOrderUnits(bad).ok, bad).toBe(false);
    expect(parsePriceIndex("1.10")).toEqual({ ok: true, value: 1.1 });
    for (const bad of ["0.4", "3.01", "1.234", "x"]) expect(parsePriceIndex(bad).ok, bad).toBe(false);
    expect(parseTempHire("2", "7")).toEqual({ ok: true, value: { count: 2, days: 7 } });
    for (const [c, d] of [["0", "7"], ["6", "7"], ["2", "31"], ["2.5", "7"]] as const) expect(parseTempHire(c, d).ok).toBe(false);
  });

  it("confirms the amount the kernel applied, not the amount typed", () => {
    expect(appliedText("repay_credit", { accepted: true, detail: { repaid: 2, principal: 0 } }, 2000)).toBe("Repaid $2.00 to STCU. (Only $2.00 was outside billed loan payments.)");
    expect(appliedText("repay_credit", { accepted: true, detail: { repaid: 500, principal: 0 } }, 500)).toBe("Repaid $500.00 to STCU.");
    expect(appliedText("draw_credit", { accepted: true, detail: { drawn: 2000 } }, 2000)).toBe("Drew $2,000.00 from STCU.");
    expect(appliedText("order_wholesale", { accepted: true, detail: { total: 675, arriveDay: 9 } })).toBe("Ordered for $675.00; the truck comes up OR-82 on day 10.");
  });

  it("matches the kernel: suspended businesses can't draw credit or hire", () => {
    const k = new JosephTownKernel({ seed: 1, humanOwner: true }, pack);
    k.stepMinutes(600);
    const b = k.business("cheyenne-cafe")!;
    b.status = "suspended";
    expect(k.applyAction(b.id, { type: "draw_credit", amount: 100 }).accepted).toBe(false);
    expect(k.applyAction(b.id, { type: "hire_temp_staff", count: 1, days: 3 }).accepted).toBe(false);
    expect(k.applyAction(b.id, { type: "order_wholesale", units: 1 }).accepted).toBe(false);
  });
});

describe("N2 (Round 2): the local seat asks once per subject and never re-runs stale answers", () => {
  const id = "stubborn-mule-saloon-and-steakhouse";
  type SeatInternals = { intercept(a: unknown): { accepted: boolean }; remember(askId: string, key: string, a: unknown): void; resolveAnswered(): void; pendingKeys: Set<string> };
  const inner = (seat: LocalTicoSeat) => seat as unknown as SeatInternals;
  const fresh = () => {
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, ownerReplyTimeoutMinutes: 1440 }, pack);
    k.stepMinutes(600);
    return k;
  };
  const asksFor = (k: JosephTownKernel, topic: string) => k.state.asks.filter((a) => a.businessId === id && a.topic === topic && a.status === "pending");

  it("doesn't file a second credit or repair ask while one is waiting", () => {
    const k = fresh();
    const seat = new LocalTicoSeat(k, id);
    const ask = { type: "ask_owner", topic: "credit_draw", question: "Draw $3000 on the STCU line?", amount: 3000, urgency: "normal" };
    inner(seat).intercept(ask);
    const res = inner(seat).intercept(ask);
    expect(res.accepted).toBe(false);
    expect(asksFor(k, "credit_draw")).toHaveLength(1);
    seat.release();
  });

  it("binds a contract ask to its own offer: the interim decline waits, a deny declines it, other offers are untouched", () => {
    const k = fresh();
    const seat = new LocalTicoSeat(k, id);
    const offer = (n: number, buyer: string) => ({ id: `contract-t${n}`, businessId: id, kind: "catering" as const, buyer, amount: 4000 + n, units: 1, offeredMinute: k.now, expiresMinute: k.now + 5 * 1440, status: "open" as const, behavior: "on_time" as const });
    const a = offer(1, "Wallowa Lake Lodge");
    const b = offer(2, "Enterprise Rotary");
    k.state.offers.push(a, b);
    inner(seat).intercept({ type: "ask_owner", topic: "contract", question: `Take the catering job from ${a.buyer} for $${a.amount.toFixed(2)} on NET-30?`, amount: a.amount, urgency: "normal" });
    // The baseline reads a pending ask as "no" and declines at once: that waits for the owner.
    expect(inner(seat).intercept({ type: "respond_to_contract", contractId: a.id, accept: false }).accepted).toBe(false);
    expect(a.status).toBe("open");
    // A decline for a different offer isn't swallowed by that ask.
    expect(inner(seat).intercept({ type: "respond_to_contract", contractId: b.id, accept: false }).accepted).toBe(true);
    expect(b.status).toBe("declined");
    // A second ask about the same offer isn't filed.
    inner(seat).intercept({ type: "ask_owner", topic: "contract", question: `Take the catering job from ${a.buyer} for $${a.amount.toFixed(2)} on NET-30?`, amount: a.amount, urgency: "normal" });
    const pending = asksFor(k, "contract");
    expect(pending).toHaveLength(1);
    k.ownerReply(id, pending[0]!.id, "deny", "Not this one.");
    seat.process();
    expect(a.status).toBe("declined");
    seat.release();
  });

  it("keeps a subject blocked while another waiting move still uses it", () => {
    const k = fresh();
    const seat = new LocalTicoSeat(k, id);
    const mk = (q: string) => k.applyAction(id, { type: "ask_owner", topic: "staffing", question: q, amount: 100, urgency: "low" }).createdId!;
    const first = mk("one?");
    const second = mk("two?");
    inner(seat).remember(first, "staffing", { type: "hire_temp_staff", count: 1, days: 3 });
    inner(seat).remember(second, "staffing", { type: "hire_temp_staff", count: 1, days: 3 });
    k.ownerReply(id, first, "deny", "");
    inner(seat).resolveAnswered();
    expect(inner(seat).pendingKeys.has("staffing")).toBe(true);
    k.ownerReply(id, second, "deny", "");
    inner(seat).resolveAnswered();
    expect(inner(seat).pendingKeys.has("staffing")).toBe(false);
    seat.release();
  });

  it("drops a parked ask that timed out to standing policy while the baseline ran the business", () => {
    const k = fresh();
    let seat = new LocalTicoSeat(k, id);
    inner(seat).intercept({ type: "ask_owner", topic: "credit_draw", question: "Draw $3000 on the STCU line?", amount: 3000, urgency: "normal" });
    const ask = asksFor(k, "credit_draw")[0]!;
    expect(seat.hasDeferred(ask.id)).toBe(true);
    const parked = seat.release();
    // A day and a bit later the kernel's owner timeout answers it under standing policy.
    k.stepMinutes(1500);
    expect(ask.status).toBe("answered");
    expect(ask.answeredBy).toBe("scripted");
    const mark = k.exportReplay().timeline.length;
    seat = new LocalTicoSeat(k, id, parked);
    seat.checkIn();
    expect(seat.hasDeferred(ask.id)).toBe(false);
    // No stale $3,000 draw replayed on top of whatever the baseline did.
    const after = k.exportReplay().timeline.slice(mark);
    expect(after.some((e) => e.t === "action" && e.action.type === "draw_credit" && e.action.amount === 3000)).toBe(false);
    seat.release();
  });
});
