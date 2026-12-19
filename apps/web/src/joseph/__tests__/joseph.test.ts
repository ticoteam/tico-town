import { JosephTownKernel, buildTownPublicState, loadJosephOregonPack } from "@tico-town/kernel";
import { describe, expect, it } from "vitest";
import { LocalTicoSeat } from "../localTico.js";
import { trailing30 } from "../myBusiness.js";
import { nightFactor } from "../overlay.js";
import {
  abbreviateStreet,
  bizLight,
  buildTownGeo,
  checkInvoice,
  highwayShields,
  hoursOn,
  placesCollection,
  pointInRing,
  type BizLight,
} from "../townGeo.js";
import { citizenId, frameFromPublicState, looksLikePublicState, normalizeServerUrl } from "../townSource.js";

const pack = loadJosephOregonPack();

describe("Joseph map data from the offline Town Pack", () => {
  const geo = buildTownGeo(pack);

  it("turns every road edge and building into GeoJSON, with no network", () => {
    expect(geo.roads.features).toHaveLength(pack.roads.edges.length);
    expect(geo.buildings.features.length + geo.places.length).toBe(pack.buildings.length);
    expect(geo.homes).toBeGreaterThan(900);
    for (const f of geo.buildings.features) {
      const ring = f.geometry.coordinates[0]!;
      expect(ring[0]).toEqual(ring.at(-1));
      expect(Number(f.properties.h)).toBeGreaterThan(0);
    }
  });

  it("puts all 39 independents and the civic anchors in place footprints", () => {
    const placed = new Set(geo.places.flatMap((p) => p.businessIds));
    for (const b of pack.businesses) expect(placed.has(b.id)).toBe(true);
    const stcu = geo.places.find((p) => p.businessIds.includes("stcu"))!;
    expect(stcu.kind).toBe("credit_union");
    // A building shared by an independent and City Hall is led by the independent.
    const shared = geo.places.find((p) => p.businessIds.includes("joseph-city-hall"))!;
    expect(geo.businessById.get(shared.businessIds[0]!)!.role).toBe("independent");
  });

  it("labels streets and the three state highways", () => {
    expect(geo.streetLabels.some((l) => l.text === "N Main St")).toBe(true);
    const shields = highwayShields(pack).map((s) => s.text);
    expect(shields).toEqual(expect.arrayContaining(["OR-82", "OR-351", "OR-350"]));
    expect(abbreviateStreet("South East Street")).toBe("S E St");
    const [w, s, e, n] = pack.meta.bbox;
    for (const sh of highwayShields(pack)) {
      expect(sh.lon).toBeGreaterThanOrEqual(w);
      expect(sh.lon).toBeLessThanOrEqual(e);
      expect(sh.lat).toBeGreaterThanOrEqual(s);
      expect(sh.lat).toBeLessThanOrEqual(n);
    }
  });

  it("colors place footprints by each business's light", () => {
    const lights = new Map<string, BizLight>([["stubborn-mule-saloon-and-steakhouse", "busy"]]);
    const fc = placesCollection(geo.places, lights);
    const mule = geo.places.find((p) => p.businessIds[0] === "stubborn-mule-saloon-and-steakhouse")!;
    expect(fc.features.find((f) => f.properties.id === mule.buildingId)!.properties.color).toBe("#f59e0b");
    expect(pointInRing(mule.lon, mule.lat, mule.ring)).toBe(true);
  });

  it("formats posted hours from the real schedule", () => {
    const mule = pack.businesses.find((b) => b.id === "stubborn-mule-saloon-and-steakhouse")!;
    expect(hoursOn(mule.schedule, "2024-07-27")).toMatch(/^\d/);
  });
});

describe("status lights", () => {
  it("ranks closed, stressed, after hours, busy, open", () => {
    expect(bizLight({ status: "closed", openNow: true, customersToday: 99 })).toBe("closed");
    expect(bizLight({ status: "suspended", openNow: true, customersToday: 0 })).toBe("stressed");
    expect(bizLight({ status: "active", openNow: true, customersToday: 5, overdueBills: 1 })).toBe("stressed");
    expect(bizLight({ status: "active", openNow: true, customersToday: 5, runwayDays: 4 })).toBe("stressed");
    expect(bizLight({ status: "active", openNow: false, customersToday: 80 })).toBe("after_hours");
    expect(bizLight({ status: "active", openNow: true, customersToday: 80 })).toBe("busy");
    expect(bizLight({ status: "active", openNow: true, customersToday: 3 })).toBe("open");
  });
});

describe("owner invoice check (dock receipts side by side)", () => {
  const receipts = [
    { orderId: "order-10", ordered: 100, delivered: 100, unitCost: 5, day: 9 },
    { orderId: "order-11", ordered: 100, delivered: 70, unitCost: 5, day: 10 },
  ];
  const inv = (id: string, ref: string | undefined, amount: number, issuer = "Hwy 82 Foodservice (La Grande)") => ({ id, kind: "wholesale_invoice", issuer, amount, memo: "", ...(ref ? { refOrderId: ref } : {}) });

  it("matches a genuine invoice", () => {
    expect(checkInvoice(inv("bill-1", "order-10", 500), receipts, []).verdict).toBe("matches");
  });
  it("checks exact cents and payee even with a real receipt", () => {
    const charge = inv("bill-7", "order-10", 500.01);
    expect(checkInvoice(charge, receipts, []).verdict).toBe("amount_mismatch");
    expect(checkInvoice(charge, receipts, [], undefined, { legacyTolerance: true }).verdict).toBe("matches");
    const shifted = { ...charge, amount: 500, kind: "wholesale_invoice", issuer: "Changed settlement" };
    expect(checkInvoice(shifted, receipts, [], ["Known payee"])).toMatchObject({
      verdict: "unfamiliar_sender", receipt: { orderId: "order-10" },
    });
  });
  it("flags a short shipment billed in full", () => {
    const c = checkInvoice(inv("bill-2", "order-11", 500), receipts, []);
    expect(c.verdict).toBe("short");
    expect(c.verdict === "short" && c.fairAmount).toBe(350);
  });
  it("flags an invoice for an order that never arrived, and a duplicate", () => {
    expect(checkInvoice(inv("bill-3", "order-99", 500), receipts, []).verdict).toBe("no_receipt");
    const first = inv("bill-4", "order-10", 500);
    expect(checkInvoice(inv("bill-9", "order-10", 500), receipts, [first]).verdict).toBe("duplicate");
  });
  it("flags an amount that doesn't match and an unfamiliar sender", () => {
    expect(checkInvoice(inv("bill-5", "order-10", 900), receipts, []).verdict).toBe("amount_mismatch");
    expect(checkInvoice({ id: "bill-6", kind: "utilities", issuer: "Blue Mountain Power LLC", amount: 300, memo: "" }, receipts, [], ["Pacific Power"]).verdict).toBe("unfamiliar_sender");
  });
});

describe("frames and live server parsing", () => {
  it("builds a compact frame from the public god view", () => {
    const k = new JosephTownKernel({ seed: 1 }, pack);
    k.stepMinutes(9 * 60);
    const s = buildTownPublicState(k);
    expect(looksLikePublicState(JSON.parse(JSON.stringify(s)))).toBe(true);
    const f = frameFromPublicState(s, "live");
    expect(f.residents).toBe(1054);
    expect(f.pos).toHaveLength(1054 * 2);
    expect(f.businesses).toHaveLength(39);
    expect(f.businesses.every((b) => typeof b.light === "string")).toBe(true);
    expect(f.fraudCaught).toBeNull();
    expect(citizenId(0)).toBe("c-0001");
    expect(k.population.citizens[0]!.id).toBe("c-0001");
  });

  it("rejects non-town bodies and non-http server URLs", () => {
    expect(looksLikePublicState({ date: "x" })).toBe(false);
    expect(looksLikePublicState(null)).toBe(false);
    expect(normalizeServerUrl(" http://localhost:8787/ ")).toBe("http://localhost:8787");
    expect(() => normalizeServerUrl("javascript:alert(1)")).toThrow();
    expect(() => normalizeServerUrl("not a url")).toThrow();
  });
});

describe("helpers", () => {
  it("darkens nights by season", () => {
    expect(nightFactor(12 * 60, "2024-07-27")).toBe(0);
    expect(nightFactor(23 * 60, "2024-07-27")).toBe(1);
    // 7:00 AM: daylight in July, still dark in January.
    expect(nightFactor(7 * 60, "2024-07-27")).toBe(0);
    expect(nightFactor(7 * 60, "2025-01-20")).toBeGreaterThan(0.5);
  });

  it("estimates trailing 30 days from monthly P&L", () => {
    const m = (month: string, revenue: number, net: number) => ({ month, revenue, net, cogs: 0, payroll: 0, rent: 0, utilities: 0, taxes: 0, interest: 0, other: 0 });
    const t = trailing30(m("2024-07", 1000, 100), [m("2024-06", 3000, 300)], 10);
    expect(t.revenue).toBe(3000);
    expect(t.net).toBe(300);
    expect(t.expenses).toBe(2700);
  });
});

describe("local owner seat (in-browser Tico that asks before big moves)", () => {
  it("holds a big payment for the owner, then pays it on approval", () => {
    const id = "stubborn-mule-saloon-and-steakhouse";
    const k = new JosephTownKernel({ seed: 1, humanOwner: true, ownerReplyTimeoutMinutes: 1440 }, pack);
    k.runDays(30);
    const seat = new LocalTicoSeat(k, id);
    expect(k.business(id)!.controller).toBe("mcp");
    let pending = k.state.asks.filter((a) => a.businessId === id && a.status === "pending");
    for (let i = 0; i < 3 * 288 && pending.length === 0; i++) {
      k.stepMinutes(5);
      seat.process();
      pending = k.state.asks.filter((a) => a.businessId === id && a.status === "pending");
    }
    expect(pending.length).toBeGreaterThan(0);
    const ask = pending.find((a) => a.topic === "large_bill" && /^Pay /.test(a.question))!;
    expect(ask).toBeDefined();
    expect(seat.hasDeferred(ask.id)).toBe(true);
    const billId = k.billsFor(id).find((b) => (b.status === "open" || b.status === "overdue") && ask.question.includes(b.issuer) && k.totalDue(b) >= 1500)!.id;
    expect(k.ownerReply(id, ask.id, "approve", "Pay it.").accepted).toBe(true);
    seat.process();
    expect(k.state.bills.find((b) => b.id === billId)!.status).toBe("paid");
    expect(seat.hasDeferred(ask.id)).toBe(false);
    seat.release();
    expect(k.business(id)!.controller).toBe("scripted");
  });
});
