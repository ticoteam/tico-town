import type { BusinessType, Point, Weather, buildMarketObserverView } from "@tico-town/kernel";

/** The public market view: what `GET /api/state` returns, and what local mode builds each frame. */
export type MarketObserverView = ReturnType<typeof buildMarketObserverView>;
export type Tone = "info" | "good" | "warn" | "bad";
export interface FeedEvent {
  minute: number;
  summary: string;
  tone: Tone;
}

/** Logical canvas size: 14×10 tiles of 60px. */
export const MARKET_W = 840;
export const MARKET_H = 600;
const T = 60;

const TONE_COLORS: Record<Tone, string> = { info: "#38bdf8", good: "#34d399", warn: "#fbbf24", bad: "#f87171" };
const FONT = "ui-sans-serif, system-ui, sans-serif";

/** Streets run along tile rows 2 and 6 and columns 3 and 11; businesses sit on the blocks between. */
const ROAD_ROWS = [2, 6];
const ROAD_COLS = [3, 11];
/** Tico Town Square (tile units), at the center of town. */
const SQUARE = { x: 6.08, y: 3.08, w: 2.84, h: 2.84 };
const TREES: Point[] = [
  { x: 0.5, y: 0.45 }, { x: 4.6, y: 0.5 }, { x: 9.4, y: 0.55 }, { x: 13.5, y: 0.5 }, { x: 0.5, y: 4.5 },
  { x: 2.3, y: 4.2 }, { x: 12.5, y: 3.6 }, { x: 13.45, y: 4.6 }, { x: 6.5, y: 7.6 }, { x: 5.5, y: 8.6 },
  { x: 8.5, y: 8.45 }, { x: 9.6, y: 9.4 }, { x: 2.5, y: 9.4 }, { x: 13.4, y: 7.6 },
];
const HOUSES = [
  { x: 12.15, y: 4.2, w: 1.7, h: 1.55, roof: "#3f3a52" },
  { x: 0.15, y: 5.1, w: 2.7, h: 0.75, roof: "#4a3f35" },
  { x: 7.15, y: 7.2, w: 1.7, h: 0.75, roof: "#3a4256" },
  { x: 4.15, y: 4.2, w: 1.7, h: 1.5, roof: "#3b4a3f" },
];
const AWNINGS = ["#f43f5e", "#f59e0b", "#a855f7", "#06b6d4", "#22c55e", "#ec4899"];
/** The public view hides wholesale listings, so a supplier's look comes from its name. */
function supplierLook(e: { id: string; name: string }): { roof: string; icon: string } {
  const key = `${e.id} ${e.name}`.toLowerCase();
  if (/ice|frost/.test(key)) return { roof: "#1d4ed8", icon: "🧊" };
  if (/citrus|lemon|farm/.test(key)) return { roof: "#047857", icon: "🍋" };
  return { roof: "#0f766e", icon: "📦" };
}

export interface MarketOverlay {
  banner: FeedEvent | null;
  selectedId: string | null;
  /** First minute each in-transit order was seen, so vans can be placed along their route. */
  transitStarts: Map<string, number>;
}

let ctx: CanvasRenderingContext2D;
const tweens = new Map<string, { fx: number; fy: number; tx: number; ty: number; start: number }>();

export function resetMarketTweens(): void {
  tweens.clear();
}

/** Glides a sprite between tick positions. */
function glide(id: string, x: number, y: number, now: number): { x: number; y: number } {
  let t = tweens.get(id);
  if (!t) {
    t = { fx: x, fy: y, tx: x, ty: y, start: now };
    tweens.set(id, t);
  }
  const k = Math.min(1, (now - t.start) / 900);
  const e = k * (2 - k);
  const cur = { x: t.fx + (t.tx - t.fx) * e, y: t.fy + (t.ty - t.fy) * e };
  if (t.tx !== x || t.ty !== y) Object.assign(t, { fx: cur.x, fy: cur.y, tx: x, ty: y, start: now });
  return cur;
}

function hash(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

function rr(x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function text(value: string, x: number, y: number, font = `600 11px ${FONT}`, color = "#f8fafc"): void {
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(8, 12, 20, 0.85)";
  ctx.strokeText(value, x, y);
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}

/** Business footprint in pixels; also used for click hit-testing. */
function footprint(type: BusinessType, at: Point): { x: number; y: number; w: number; h: number } {
  const { x: cx, y: cy } = type === "courier" ? parkingSpot(at) : center(at);
  const [w, h] = type === "supplier" ? [T * 1.25, T * 0.95] : type === "stand" ? [T * 0.8, T * 0.62] : [T * 0.55, T * 0.32];
  const x = Math.min(MARKET_W - w - 3, Math.max(3, cx - w / 2));
  return { x, y: cy - h / 2, w, h };
}

/** Couriers park on the street nearest their last drop-off, clear of the business there. */
function parkingSpot(at: Point): Point {
  const lane = T * 0.25;
  const byRow = ROAD_ROWS.map((r) => ({ d: Math.abs(at.y - r), x: at.x * T + T / 2, y: r * T + T / 2 + lane }));
  const byCol = ROAD_COLS.map((c) => ({ d: Math.abs(at.x - c), x: c * T + T / 2 + lane, y: at.y * T + T / 2 }));
  return [...byRow, ...byCol].sort((a, b) => a.d - b.d)[0];
}

/** Entity under a canvas point (logical pixels), if any. */
export function hitTestEntity(scene: MarketObserverView, px: number, py: number): string | null {
  for (const e of scene.entities) {
    const r = footprint(e.type, e.location);
    if (px >= r.x - 4 && px <= r.x + r.w + 4 && py >= r.y - 18 && py <= r.y + r.h + 16) return e.id;
  }
  return null;
}

export function drawMarket(context: CanvasRenderingContext2D, scene: MarketObserverView, overlay: MarketOverlay, now: number): void {
  ctx = context;
  drawGround();
  drawRoads();
  drawSquare(now);
  for (const h of HOUSES) drawRoof(h.x * T, h.y * T, h.w * T, h.h * T, h.roof);
  for (const t of TREES) drawTree(t.x * T, t.y * T, 11);
  let standIndex = 0;
  const couriers: SceneEntity[] = [];
  for (const e of scene.entities) {
    const selected = e.id === overlay.selectedId;
    if (e.type === "supplier") drawSupplier(e, selected);
    else if (e.type === "stand") drawStand(e, AWNINGS[standIndex++ % AWNINGS.length], selected);
    else couriers.push(e);
  }
  drawTransits(scene, overlay.transitStarts, now);
  for (const e of couriers) drawCourier(e, e.id === overlay.selectedId, scene, now);
  drawCitizens(scene, now);
  drawWeather(scene.weather, now);
  drawBanner(overlay.banner);
}

function drawGround(): void {
  ctx.fillStyle = "#16231c";
  ctx.fillRect(0, 0, MARKET_W, MARKET_H);
  ctx.fillStyle = "#1b2b22";
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 14; x++) {
      rr(x * T + 2, y * T + 2, T - 4, T - 4, 6);
      ctx.fill();
    }
  }
}

function drawRoads(): void {
  ctx.fillStyle = "#3a4558";
  for (const r of ROAD_ROWS) ctx.fillRect(0, r * T - 4, MARKET_W, T + 8);
  for (const c of ROAD_COLS) ctx.fillRect(c * T - 4, 0, T + 8, MARKET_H);
  ctx.fillStyle = "#272e3a";
  for (const r of ROAD_ROWS) ctx.fillRect(0, r * T, MARKET_W, T);
  for (const c of ROAD_COLS) ctx.fillRect(c * T, 0, T, MARKET_H);

  ctx.strokeStyle = "#e3b341";
  ctx.lineWidth = 2;
  ctx.setLineDash([12, 10]);
  ctx.beginPath();
  for (const r of ROAD_ROWS) {
    ctx.moveTo(0, r * T + T / 2);
    ctx.lineTo(MARKET_W, r * T + T / 2);
  }
  for (const c of ROAD_COLS) {
    ctx.moveTo(c * T + T / 2, 0);
    ctx.lineTo(c * T + T / 2, MARKET_H);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  // Intersections cover the centerlines; zebra crossings on each side.
  ctx.fillStyle = "rgba(226, 232, 240, 0.65)";
  for (const r of ROAD_ROWS) {
    for (const c of ROAD_COLS) {
      ctx.save();
      ctx.fillStyle = "#272e3a";
      ctx.fillRect(c * T, r * T, T, T);
      ctx.restore();
      for (let i = 4; i < T - 4; i += 9) {
        ctx.fillRect(c * T - 13, r * T + i, 10, 5);
        ctx.fillRect(c * T + T + 3, r * T + i, 10, 5);
        ctx.fillRect(c * T + i, r * T - 13, 5, 10);
        ctx.fillRect(c * T + i, r * T + T + 3, 5, 10);
      }
    }
  }
}

function drawSquare(now: number): void {
  const x = SQUARE.x * T;
  const y = SQUARE.y * T;
  const w = SQUARE.w * T;
  const h = SQUARE.h * T;
  ctx.fillStyle = "#3b4457";
  rr(x, y, w, h, 10);
  ctx.fill();
  ctx.strokeStyle = "rgba(226, 232, 240, 0.08)";
  ctx.lineWidth = 1;
  for (let i = 12; i < w; i += 12) {
    ctx.beginPath();
    ctx.moveTo(x + i, y);
    ctx.lineTo(x + i, y + h);
    ctx.moveTo(x, y + i);
    ctx.lineTo(x + w, y + i);
    ctx.stroke();
  }
  const fx = x + w / 2;
  const fy = y + h * 0.4;
  ctx.fillStyle = "#64748b";
  ctx.beginPath();
  ctx.arc(fx, fy, 26, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#0e7490";
  ctx.beginPath();
  ctx.arc(fx, fy, 21, 0, Math.PI * 2);
  ctx.fill();
  const ripple = (now / 1400) % 1;
  ctx.strokeStyle = `rgba(165, 243, 252, ${0.6 * (1 - ripple)})`;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(fx, fy, 4 + ripple * 15, 0, Math.PI * 2);
  ctx.stroke();
  // Benches along the edges, planters in the corners.
  ctx.fillStyle = "#92400e";
  for (const [bx, by, bw, bh] of [
    [x + 18, y + h / 2 - 14, 8, 28],
    [x + w - 26, y + h / 2 - 14, 8, 28],
  ]) {
    rr(bx, by, bw, bh, 2);
    ctx.fill();
  }
  for (const [dx, dy] of [[14, 14], [w - 14, 14], [14, h - 14], [w - 14, h - 14]]) drawTree(x + dx, y + dy, 8);
  text("Tico Town Square", fx, y + 14, `700 11px ${FONT}`, "#e2e8f0");
}

function drawTree(x: number, y: number, r: number): void {
  ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
  ctx.beginPath();
  ctx.arc(x + 3, y + 3, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#166534";
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#22c55e";
  ctx.beginPath();
  ctx.arc(x - r * 0.3, y - r * 0.3, r * 0.45, 0, Math.PI * 2);
  ctx.fill();
}

function drawRoof(x: number, y: number, w: number, h: number, color: string): void {
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  rr(x + 5, y + 5, w, h, 6);
  ctx.fill();
  ctx.fillStyle = color;
  rr(x, y, w, h, 6);
  ctx.fill();
  ctx.strokeStyle = "rgba(0, 0, 0, 0.35)";
  ctx.lineWidth = 2;
  ctx.stroke();
}

function drawSelection(r: { x: number; y: number; w: number; h: number }): void {
  ctx.strokeStyle = "#facc15";
  ctx.lineWidth = 2.5;
  ctx.setLineDash([6, 4]);
  rr(r.x - 6, r.y - 6, r.w + 12, r.h + 12, 10);
  ctx.stroke();
  ctx.setLineDash([]);
}

type SceneEntity = MarketObserverView["entities"][number];

function drawSupplier(e: SceneEntity, selected: boolean): void {
  const r = footprint("supplier", e.location);
  const look = supplierLook(e);
  drawRoof(r.x, r.y, r.w, r.h, look.roof);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 1;
  for (let i = r.x + 8; i < r.x + r.w - 4; i += 8) {
    ctx.beginPath();
    ctx.moveTo(i, r.y + 4);
    ctx.lineTo(i, r.y + r.h - 4);
    ctx.stroke();
  }
  ctx.font = `22px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(look.icon, r.x + r.w / 2, r.y + r.h / 2);
  if (selected) drawSelection(r);
  text(e.name, r.x + r.w / 2, r.y + r.h + 10);
}

function drawStand(e: SceneEntity, awning: string, selected: boolean): void {
  const r = footprint("stand", e.location);
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  rr(r.x + 4, r.y + 4, r.w, r.h, 5);
  ctx.fill();
  ctx.fillStyle = "#f1f5f9";
  rr(r.x, r.y, r.w, r.h, 5);
  ctx.fill();
  // Striped awning across the top half.
  ctx.save();
  rr(r.x, r.y, r.w, r.h * 0.55, 5);
  ctx.clip();
  const stripe = r.w / 6;
  for (let i = 0; i < 6; i++) {
    ctx.fillStyle = i % 2 === 0 ? awning : "#fff7ed";
    ctx.fillRect(r.x + i * stripe, r.y, stripe, r.h * 0.55);
  }
  ctx.restore();
  ctx.font = `14px ${FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const skus = e.listings.map((l) => l.sku);
  ctx.fillText(skus.includes("lemonade") && skus.includes("hotdog") ? "🍋🌭" : skus.includes("hotdog") ? "🌭" : "🍋", r.x + r.w / 2, r.y + r.h * 0.78);

  // Price tag above, reputation badge on the corner.
  const price = e.listings.map((l) => `$${l.price.toFixed(2)}`).join(" · ") || "closed";
  ctx.font = `700 10px ${FONT}`;
  const tw = ctx.measureText(price).width + 10;
  ctx.fillStyle = "rgba(8, 12, 20, 0.9)";
  rr(r.x + r.w / 2 - tw / 2, r.y - 17, tw, 14, 7);
  ctx.fill();
  ctx.fillStyle = "#fde68a";
  ctx.fillText(price, r.x + r.w / 2, r.y - 9.5);
  ctx.fillStyle = e.reputation >= 70 ? "#16a34a" : e.reputation >= 50 ? "#ca8a04" : "#dc2626";
  ctx.beginPath();
  ctx.arc(r.x + r.w, r.y + 2, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = `700 9px ${FONT}`;
  ctx.fillText(String(Math.round(e.reputation)), r.x + r.w, r.y + 2.5);
  if (selected) drawSelection(r);
  text(e.name, r.x + r.w / 2, r.y + r.h + 9);
}

function drawVan(x: number, y: number, angle: number, color: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  rr(-13, -7, 28, 16, 4);
  ctx.fill();
  ctx.fillStyle = color;
  rr(-15, -8, 28, 16, 4);
  ctx.fill();
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(6, -6, 5, 12);
  ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
  ctx.fillRect(-12, -2, 15, 4);
  ctx.restore();
}

function courierColor(id: string): string {
  return `hsl(${Math.floor(hash(id) * 360)}, 75%, 58%)`;
}

function drawCourier(e: SceneEntity, selected: boolean, scene: MarketObserverView, now: number): void {
  const r = footprint("courier", e.location);
  const p = glide(e.id, r.x + r.w / 2, r.y + r.h / 2, now);
  const vertical = ROAD_COLS.some((c) => Math.abs(p.x - (c * T + T / 2)) < T / 2);
  drawVan(p.x, p.y, vertical ? Math.PI / 2 : 0, courierColor(e.id));
  const onRoad = scene.transits.filter((t) => t.courierId === e.id).length;
  if (onRoad > 0) {
    ctx.fillStyle = "#f59e0b";
    ctx.beginPath();
    ctx.arc(p.x - 16, p.y, 7, 0, Math.PI * 2);
    ctx.fill();
    text(String(onRoad), p.x - 16, p.y + 0.5, `700 9px ${FONT}`);
  }
  if (selected) drawSelection({ x: p.x - r.w / 2, y: p.y - r.h / 2, w: r.w, h: r.h });
  text(`🚚 ${e.name.split(" ")[0]}`, p.x, p.y - 15, `600 10px ${FONT}`, "#fde68a");
}

function center(p: Point): Point {
  return { x: p.x * T + T / 2, y: p.y * T + T / 2 };
}

/** Vans in transit drive an L-shaped route from seller to buyer. */
function drawTransits(scene: MarketObserverView, starts: Map<string, number>, now: number): void {
  const byId = new Map(scene.entities.map((e) => [e.id, e]));
  for (const t of scene.transits) {
    const seller = byId.get(t.sellerId);
    const buyer = byId.get(t.buyerId);
    if (!seller || !buyer || !t.courierId) continue;
    const start = starts.get(t.orderId) ?? scene.minute;
    const end = t.deliverAtMinute ?? start + 30;
    const k = Math.min(1, Math.max(0, (scene.minute - start) / Math.max(1, end - start)));
    const a = center(seller.location);
    const b = center(buyer.location);
    const corner = { x: b.x, y: a.y };
    const leg1 = Math.abs(corner.x - a.x);
    const total = leg1 + Math.abs(b.y - corner.y) || 1;
    const d = k * total;
    const target = d <= leg1 ? { x: a.x + Math.sign(b.x - a.x) * d, y: a.y } : { x: b.x, y: a.y + Math.sign(b.y - a.y) * (d - leg1) };
    const pos = glide(`van-${t.orderId}`, target.x, target.y, now);
    ctx.strokeStyle = "rgba(250, 204, 21, 0.35)";
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.moveTo(pos.x, pos.y);
    if (d <= leg1) ctx.lineTo(corner.x, corner.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.setLineDash([]);
    const angle = d <= leg1 ? (b.x >= a.x ? 0 : Math.PI) : b.y >= a.y ? Math.PI / 2 : -Math.PI / 2;
    drawVan(pos.x, pos.y, angle, courierColor(t.courierId));
    text(`${t.quantity} ${t.sku.replace("_", " ")}`, pos.x, pos.y - 16, `600 10px ${FONT}`, "#fde68a");
  }
}

function drawCitizens(scene: MarketObserverView, now: number): void {
  for (const c of scene.citizens) {
    const h = hash(c.id);
    const base = center(c.position);
    // Spread citizens within their tile and let them sway as they browse.
    const p = glide(c.id, base.x + (h - 0.5) * T * 0.6, base.y + (hash(`${c.id}y`) - 0.5) * T * 0.6, now);
    const x = p.x + Math.sin(now / 700 + h * 20) * 3;
    const y = p.y + Math.cos(now / 900 + h * 20) * 2;
    ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
    ctx.beginPath();
    ctx.ellipse(x + 1.5, y + 3, 5, 3, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = c.thirst >= 50 ? "#38bdf8" : c.hunger >= 50 ? "#fb923c" : "#cbd5e1";
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fcd9b6";
    ctx.beginPath();
    ctx.arc(x, y - 1, 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawWeather(weather: Weather, now: number): void {
  if (weather === "sunny_hot") {
    const g = ctx.createRadialGradient(MARKET_W * 0.85, -40, 20, MARKET_W * 0.85, -40, MARKET_W * 0.9);
    g.addColorStop(0, "rgba(253, 186, 116, 0.32)");
    g.addColorStop(1, "rgba(253, 186, 116, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, MARKET_W, MARKET_H);
    ctx.fillStyle = `rgba(251, 191, 36, ${0.05 + 0.02 * Math.sin(now / 1200)})`;
    ctx.fillRect(0, 0, MARKET_W, MARKET_H);
  } else if (weather === "rainy") {
    ctx.fillStyle = "rgba(30, 58, 138, 0.22)";
    ctx.fillRect(0, 0, MARKET_W, MARKET_H);
    ctx.strokeStyle = "rgba(186, 230, 253, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 140; i++) {
      const sx = (hash(`r${i}`) * MARKET_W + now * 0.08) % MARKET_W;
      const sy = (hash(`s${i}`) * MARKET_H + now * 0.45) % MARKET_H;
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx - 4, sy + 12);
    }
    ctx.stroke();
  }
}

function drawBanner(event: FeedEvent | null): void {
  if (!event) return;
  const hrs = Math.floor(event.minute / 60);
  const mins = event.minute % 60;
  let value = `T+${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}  ${event.summary}`;
  ctx.font = `600 12px ${FONT}`;
  while (ctx.measureText(value).width > 620 && value.length > 10) value = `${value.slice(0, -2)}…`;
  const w = ctx.measureText(value).width + 36;
  const x = MARKET_W / 2 - w / 2;
  ctx.fillStyle = "rgba(8, 12, 20, 0.88)";
  rr(x, 10, w, 28, 14);
  ctx.fill();
  ctx.strokeStyle = TONE_COLORS[event.tone];
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = TONE_COLORS[event.tone];
  ctx.beginPath();
  ctx.arc(x + 15, 24, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(value, x + 26, 24.5);
}
