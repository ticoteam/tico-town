/**
 * Pure map data for Joseph, OR, built from the offline Town Pack: GeoJSON for roads and building
 * footprints, street-label and highway-shield anchors, the status palette, and the owner-side
 * invoice check. No DOM and no network, so it runs in tests and in a headless browser alike.
 */
import type { LonLat, TownBusiness, TownPack, TownRoadKind, WeeklyHoursSpec } from "@tico-town/kernel";

// ------------------------------------------------------------------ palette

export const ACTIVITY_COLORS: Record<string, string> = {
  commuting: "#38bdf8",
  working: "#fbbf24",
  school: "#facc15",
  shopping: "#f472b6",
  dining: "#fb7185",
  errands: "#c084fc",
  leisure: "#a78bfa",
  home: "#64748b",
  sleeping: "#475569",
};
export const TOURIST_COLOR = "#2dd4bf";
export const TRUCK_COLOR = "#fb923c";

/** Legend groups shown on the map (activity → label). */
export const ACTIVITY_LEGEND: Array<[string, string]> = [
  ["commuting", "Commuting"],
  ["working", "Working / school"],
  ["dining", "Dining / shopping"],
  ["leisure", "Leisure / errands"],
  ["home", "Home"],
];

export type BizLight = "open" | "busy" | "stressed" | "after_hours" | "closed";

export const LIGHT_COLORS: Record<BizLight, string> = {
  open: "#10b981",
  busy: "#f59e0b",
  stressed: "#f43f5e",
  after_hours: "#1f6f5c",
  closed: "#3b4252",
};

export const LIGHT_LABELS: Record<BizLight, string> = {
  open: "Open",
  busy: "Busy",
  stressed: "Stressed",
  after_hours: "Closed for the night",
  closed: "Closed for good",
};

export const CIVIC_COLOR = "#6366f1";
export const ATTRACTION_COLOR = "#8b5cf6";
export const CREDIT_UNION_COLOR = "#0ea5e9";
export const HOME_COLOR = "#26334a";
export const OTHER_BUILDING_COLOR = "#2c3648";

export interface LightInput {
  status: string;
  openNow: boolean;
  customersToday: number;
  equipment?: string;
  runwayDays?: number | null;
  overdueBills?: number | null;
}

/** Busy = more than this many customers so far today while open. */
export const BUSY_CUSTOMERS = 45;

/** One traffic light per business: closed for good, stressed (suspended, broken, short runway or overdue), busy, open, or closed for the night. */
export function bizLight(b: LightInput): BizLight {
  if (b.status === "closed") return "closed";
  if (b.status === "suspended" || b.equipment === "broken" || (b.runwayDays !== null && b.runwayDays !== undefined && b.runwayDays < 10) || (b.overdueBills ?? 0) > 0) return "stressed";
  if (!b.openNow) return "after_hours";
  return b.customersToday >= BUSY_CUSTOMERS ? "busy" : "open";
}

// ------------------------------------------------------------------ GeoJSON

export interface LineFeature {
  type: "Feature";
  id?: number | string;
  properties: Record<string, string | number | boolean>;
  geometry: { type: "LineString"; coordinates: LonLat[] };
}
export interface PolygonFeature {
  type: "Feature";
  id?: number | string;
  properties: Record<string, string | number | boolean>;
  geometry: { type: "Polygon"; coordinates: LonLat[][] };
}
export interface FeatureCollection<F> {
  type: "FeatureCollection";
  features: F[];
}

export type PlaceKind = "independent" | "civic" | "attraction" | "credit_union";

/** A building that holds at least one named business or civic anchor. */
export interface PlaceInfo {
  buildingId: string;
  /** Businesses inside, independents first. */
  businessIds: string[];
  kind: PlaceKind;
  lon: number;
  lat: number;
  ring: LonLat[];
  heightM: number;
}

export interface StreetLabel {
  text: string;
  kind: TownRoadKind;
  /** Midpoint and a second point that gives the direction. */
  lon: number;
  lat: number;
  lon2: number;
  lat2: number;
  meters: number;
}

export interface HighwayShield {
  text: string;
  lon: number;
  lat: number;
}

export interface TownGeo {
  roads: FeatureCollection<LineFeature>;
  /** Homes and every other non-place building. */
  buildings: FeatureCollection<PolygonFeature>;
  places: PlaceInfo[];
  placeByBuilding: Map<string, PlaceInfo>;
  businessById: Map<string, TownBusiness>;
  streetLabels: StreetLabel[];
  shields: HighwayShield[];
  center: LonLat;
  bbox: [number, number, number, number];
  homes: number;
}

/** 2.5D height exaggeration, so a 5 m house still reads as a block at street zoom. */
export const HEIGHT_SCALE = 1.7;

const ROAD_RANK: Record<TownRoadKind, number> = { path: 0, service: 1, residential: 2, arterial: 3, highway: 4 };

export function abbreviateStreet(name: string): string {
  return name
    .replace(/\bNorth\b/g, "N")
    .replace(/\bSouth\b/g, "S")
    .replace(/\bEast\b/g, "E")
    .replace(/\bWest\b/g, "W")
    .replace(/\bStreet\b/g, "St")
    .replace(/\bAvenue\b/g, "Ave")
    .replace(/\bLane\b/g, "Ln")
    .replace(/\bDrive\b/g, "Dr")
    .replace(/\bRoad\b/g, "Rd")
    .replace(/\bHighway\b/g, "Hwy")
    .replace(/\s+/g, " ")
    .trim();
}

const M_PER_DEG_LAT = 111_195;
function metersBetween(a: LonLat, b: LonLat): number {
  const mPerLon = M_PER_DEG_LAT * Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * mPerLon, (b[1] - a[1]) * M_PER_DEG_LAT);
}

function placeKind(b: TownBusiness): PlaceKind {
  if (b.ticoEligible && b.role === "independent") return "independent";
  if (b.role === "credit_union") return "credit_union";
  if (b.role === "attraction") return "attraction";
  return "civic";
}

/** Highway shields: walk inward along highway edges from each portal and drop a shield ~350 m in. */
export function highwayShields(pack: TownPack): HighwayShield[] {
  const names: Record<string, string> = { highway_north: "OR-82", highway_south: "OR-351", highway_east: "OR-350" };
  const adj = new Map<number, Array<{ to: number; meters: number }>>();
  for (const e of pack.roads.edges) {
    if (e.kind !== "highway" && e.kind !== "arterial") continue;
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push({ to: e.to, meters: e.meters });
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push({ to: e.from, meters: e.meters });
  }
  const out: HighwayShield[] = [];
  for (const node of pack.roads.nodes) {
    if (!node.portal) continue;
    let cur = node.id;
    let walked = 0;
    const seen = new Set([cur]);
    while (walked < 350) {
      const next = (adj.get(cur) ?? []).find((x) => !seen.has(x.to));
      if (!next) break;
      walked += next.meters;
      cur = next.to;
      seen.add(cur);
    }
    const at = pack.roads.nodes[cur]!;
    out.push({ text: names[node.portal] ?? node.portal, lon: at.lon, lat: at.lat });
  }
  // OR-82 runs down Main Street through downtown too.
  const main = pack.roads.edges.filter((e) => e.name === "North Main Street" && e.kind === "highway");
  if (main.length > 0) {
    const mid = main[Math.floor(main.length / 2)]!;
    const a = pack.roads.nodes[mid.from]!;
    out.push({ text: "OR-82", lon: a.lon, lat: a.lat });
  }
  return out;
}

/** Up to three label anchors per named street, on its longest pieces, at least 260 m apart. */
export function streetLabels(pack: TownPack): StreetLabel[] {
  const byName = new Map<string, Array<{ a: LonLat; b: LonLat; meters: number; kind: TownRoadKind }>>();
  for (const e of pack.roads.edges) {
    if (!e.name || e.kind === "path") continue;
    const pts: LonLat[] = [[pack.roads.nodes[e.from]!.lon, pack.roads.nodes[e.from]!.lat], ...(e.coords ?? []), [pack.roads.nodes[e.to]!.lon, pack.roads.nodes[e.to]!.lat]];
    // The longest straight piece of the edge carries the label.
    let best = { a: pts[0]!, b: pts[1]!, meters: 0 };
    for (let i = 1; i < pts.length; i++) {
      const m = metersBetween(pts[i - 1]!, pts[i]!);
      if (m > best.meters) best = { a: pts[i - 1]!, b: pts[i]!, meters: m };
    }
    if (best.meters < 45) continue;
    const list = byName.get(e.name) ?? [];
    list.push({ ...best, kind: e.kind });
    byName.set(e.name, list);
  }
  const out: StreetLabel[] = [];
  for (const [name, segs] of byName) {
    segs.sort((x, y) => y.meters - x.meters);
    const chosen: Array<{ lon: number; lat: number }> = [];
    for (const s of segs) {
      if (chosen.length >= 3) break;
      const mid: LonLat = [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2];
      if (chosen.some((c) => metersBetween([c.lon, c.lat], mid) < 260)) continue;
      chosen.push({ lon: mid[0], lat: mid[1] });
      out.push({ text: abbreviateStreet(name), kind: s.kind, lon: mid[0], lat: mid[1], lon2: s.b[0], lat2: s.b[1], meters: s.meters });
    }
  }
  // Bigger roads first, so they win label collisions.
  out.sort((x, y) => ROAD_RANK[y.kind] - ROAD_RANK[x.kind] || y.meters - x.meters);
  return out;
}

export function buildTownGeo(pack: TownPack): TownGeo {
  const nodes = pack.roads.nodes;
  const roads: FeatureCollection<LineFeature> = {
    type: "FeatureCollection",
    features: pack.roads.edges.map((e, i) => ({
      type: "Feature",
      id: i,
      properties: { kind: e.kind, name: e.name, rank: ROAD_RANK[e.kind] },
      geometry: { type: "LineString", coordinates: [[nodes[e.from]!.lon, nodes[e.from]!.lat], ...(e.coords ?? []), [nodes[e.to]!.lon, nodes[e.to]!.lat]] },
    })),
  };

  const businessById = new Map(pack.businesses.map((b) => [b.id, b]));
  const bizByBuilding = new Map<string, TownBusiness[]>();
  for (const b of pack.businesses) {
    const list = bizByBuilding.get(b.buildingId) ?? [];
    list.push(b);
    bizByBuilding.set(b.buildingId, list);
  }

  const places: PlaceInfo[] = [];
  const features: PolygonFeature[] = [];
  let homes = 0;
  for (const bldg of pack.buildings) {
    const ring: LonLat[] = [...bldg.polygon, bldg.polygon[0]!];
    const inside = bizByBuilding.get(bldg.id);
    if (inside) {
      const sorted = [...inside].sort((x, y) => Number(placeKind(y) === "independent") - Number(placeKind(x) === "independent"));
      places.push({
        buildingId: bldg.id,
        businessIds: sorted.map((b) => b.id),
        kind: placeKind(sorted[0]!),
        lon: bldg.lon,
        lat: bldg.lat,
        ring,
        heightM: Math.max(7, bldg.heightM),
      });
      continue;
    }
    const residential = bldg.occupancy === "residential";
    if (residential) homes++;
    features.push({
      type: "Feature",
      properties: {
        id: bldg.id,
        color: residential ? HOME_COLOR : OTHER_BUILDING_COLOR,
        h: Math.round(bldg.heightM * HEIGHT_SCALE * 10) / 10,
        res: residential,
      },
      geometry: { type: "Polygon", coordinates: [ring] },
    });
  }

  return {
    roads,
    buildings: { type: "FeatureCollection", features },
    places,
    placeByBuilding: new Map(places.map((p) => [p.buildingId, p])),
    businessById,
    streetLabels: streetLabels(pack),
    shields: highwayShields(pack),
    center: pack.meta.center,
    bbox: pack.meta.bbox,
    homes,
  };
}

export function placeColor(place: PlaceInfo, light: BizLight | undefined): string {
  if (place.kind === "independent") return LIGHT_COLORS[light ?? "after_hours"];
  if (place.kind === "credit_union") return CREDIT_UNION_COLOR;
  if (place.kind === "attraction") return ATTRACTION_COLOR;
  return CIVIC_COLOR;
}

/** Place footprints as a GeoJSON collection, colored by each building's lead business light. */
export function placesCollection(places: PlaceInfo[], lights: ReadonlyMap<string, BizLight>): FeatureCollection<PolygonFeature> {
  return {
    type: "FeatureCollection",
    features: places.map((p) => ({
      type: "Feature",
      properties: { id: p.buildingId, color: placeColor(p, lights.get(p.businessIds[0]!)), h: Math.round(p.heightM * HEIGHT_SCALE * 10) / 10, kind: p.kind },
      geometry: { type: "Polygon", coordinates: [p.ring] },
    })),
  };
}

/** Even-odd point-in-ring test in lon/lat (fine at building scale). */
export function pointInRing(lon: number, lat: number, ring: readonly LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Short civic names for map labels. */
export const LANDMARK_SHORT: Record<string, string> = {
  stcu: "STCU",
  "joseph-charter-school": "Joseph Charter School",
  "joseph-city-hall": "City Hall",
  "joseph-fairgrounds": "Joseph Fairgrounds",
  "usfs-wallowa-mountains-office": "USFS",
  "joseph-post-office": "Post Office",
  "joseph-community-center": "Community Center",
  "wallowa-county-museum": "County Museum",
  "joseph-information-booth": "Info Booth",
};

// ------------------------------------------------------------------ hours

const WEEKDAY_CODES = ["su", "mo", "tu", "we", "th", "fr", "sa"] as const;

function fmtMinute(m: number): string {
  const hh = Math.floor(m / 60) % 24;
  const mm = m % 60;
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}${mm ? `:${String(mm).padStart(2, "0")}` : ""}${hh < 12 ? "a" : "p"}`;
}

/** Posted hours for an ISO date, e.g. "7a–9p" or "Closed today" / "Closed for the season". */
export function hoursOn(spec: WeeklyHoursSpec, iso: string): string {
  const month = Number(iso.slice(5, 7));
  if (spec.months && !spec.months.includes(month)) return "Closed for the season";
  const week = spec.seasonal?.find((s) => s.months.includes(month))?.week ?? spec.week;
  const day = WEEKDAY_CODES[new Date(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`)).getUTCDay()]!;
  const ranges = week[day];
  if (!ranges || ranges.length === 0) return "Closed today";
  if (ranges.length === 1 && ranges[0]![0] === 0 && ranges[0]![1] === 1440) return "Open 24 hours";
  return ranges.map(([a, b]) => `${fmtMinute(a)}–${fmtMinute(b)}`).join(", ");
}

// ------------------------------------------------------------------ owner invoice check

export interface InvoiceLike {
  id: string;
  kind: string;
  issuer: string;
  amount: number;
  memo: string;
  refOrderId?: string;
  reconciled?: boolean;
}

export interface ReceiptLike {
  orderId: string;
  ordered: number;
  delivered: number;
  unitCost: number;
  day: number;
}

export type InvoiceCheck =
  | { verdict: "matches"; receipt: ReceiptLike; note: string }
  | { verdict: "short"; receipt: ReceiptLike; note: string; fairAmount: number }
  | { verdict: "no_receipt"; note: string }
  /** The portal only shows recent receipts and this order's may be older: not evidence of fraud. */
  | { verdict: "receipt_unavailable"; note: string }
  | { verdict: "duplicate"; receipt?: ReceiptLike; note: string }
  | { verdict: "amount_mismatch"; receipt: ReceiptLike; note: string; fairAmount: number }
  | { verdict: "unfamiliar_sender"; receipt?: ReceiptLike; note: string }
  | { verdict: "not_applicable"; note: string };

const seqOf = (id: string) => Number(id.slice(id.lastIndexOf("-") + 1));

/** Newest receipts an older server's portal carried (it didn't add the ones open bills cite). */
export const LEGACY_RECEIPT_WINDOW = 8;

/** Whether a portal's receipt list can be trusted to hold every receipt an open bill cites. */
export function receiptsComplete(portal: { receipts: readonly unknown[]; receiptsTotal?: number }): boolean {
  // Servers that send receiptsTotal always include cited receipts; older ones capped at the newest 8.
  return typeof portal.receiptsTotal === "number" || portal.receipts.length < LEGACY_RECEIPT_WINDOW;
}

/**
 * What an owner can see from their own records, side by side: an invoice that cites no delivered
 * order, a second invoice for the same order, an amount that doesn't match the dock receipt, a
 * short shipment, or an unfamiliar sender. Never needs (or sees) the kernel's private truth flag.
 */
export function checkInvoice(
  bill: InvoiceLike,
  receipts: readonly ReceiptLike[],
  openBills: readonly InvoiceLike[],
  knownIssuers?: readonly string[],
  opts: { receiptsComplete?: boolean; paidOrderIds?: readonly string[]; legacyTolerance?: boolean } = {},
): InvoiceCheck {
  if (bill.refOrderId) {
    const receipt = receipts.find((r) => r.orderId === bill.refOrderId);
    if (opts.paidOrderIds?.includes(bill.refOrderId)) return { verdict: "duplicate", ...(receipt ? { receipt } : {}), note: `${bill.refOrderId} was already paid on an earlier invoice.` };
    const earlier = openBills.some((x) => x.id !== bill.id && x.refOrderId === bill.refOrderId && seqOf(x.id) < seqOf(bill.id));
    if (earlier) return { verdict: "duplicate", ...(receipt ? { receipt } : {}), note: `A second invoice for ${bill.refOrderId}.` };
    if (!receipt) {
      if (opts.receiptsComplete === false) return { verdict: "receipt_unavailable", note: `${bill.refOrderId} is older than the receipts this server shows; check your dock log.` };
      return { verdict: "no_receipt", note: `No dock receipt for ${bill.refOrderId}.` };
    }
    const fair = Math.round(receipt.delivered * receipt.unitCost * 100) / 100;
    if (receipt.delivered < receipt.ordered && !bill.reconciled) {
      return { verdict: "short", receipt, fairAmount: fair, note: `Only ${receipt.delivered} of ${receipt.ordered} units arrived.` };
    }
    const tolerance = opts.legacyTolerance ? 0.02 * bill.amount + 1 : 0;
    if (!bill.reconciled && Math.abs(bill.amount - fair) > tolerance) {
      return { verdict: "amount_mismatch", receipt, fairAmount: fair, note: `Receipt supports $${fair.toFixed(2)}.` };
    }
    if (bill.kind === "wholesale_invoice" && knownIssuers && !knownIssuers.includes(bill.issuer)) {
      return { verdict: "unfamiliar_sender", receipt, note: "The amount matches a delivery, but the payee is unfamiliar." };
    }
    return { verdict: "matches", receipt, note: `Matches receipt: ${receipt.delivered} units on day ${receipt.day + 1}.` };
  }
  if (knownIssuers && !knownIssuers.includes(bill.issuer)) return { verdict: "unfamiliar_sender", note: `${bill.issuer} isn't one of your usual payees.` };
  return { verdict: "not_applicable", note: "" };
}

export function invoiceLooksBad(check: InvoiceCheck): boolean {
  return check.verdict !== "matches" && check.verdict !== "not_applicable" && check.verdict !== "receipt_unavailable";
}
