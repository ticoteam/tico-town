import { stepAlongRoads, type Point, type WorldEvent, type WorldState } from "@tico-town/kernel";

/** Logical canvas size; the backing store is scaled by devicePixelRatio for crisp lines. */
export const MAP_W = 768;
export const MAP_H = 512;

export interface MapOverlay {
  /** Latest headline event for the floating banner. */
  banner: WorldEvent | null;
  /** Tile the van is auto-steering toward after a map click. */
  waypoint: Point | null;
  /** Tile under the pointer. */
  hover: Point | null;
}

type Tone = "info" | "good" | "warn" | "bad";

/** Events worth a banner, and how loud each one is. */
export const BANNER_TONES: Partial<Record<WorldEvent["type"], Tone>> = {
  order_placed: "info",
  job_posted: "info",
  job_accepted: "info",
  job_picked_up: "good",
  job_completed: "good",
  repair_completed: "good",
  citizen_booking: "info",
  price_updated: "info",
  citizen_priced_out: "warn",
  repair_rescheduled: "warn",
  owner_escalated: "warn",
  delivery_delayed: "bad",
  repair_refunded: "bad",
};

const TONE_COLORS: Record<Tone, string> = {
  info: "#38bdf8",
  good: "#34d399",
  warn: "#fbbf24",
  bad: "#f87171",
};

const CAR_COLORS = ["#f472b6", "#a78bfa", "#fb923c", "#22d3ee", "#facc15"];

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Background blocks (tile units) so Harbor Flats reads as a neighborhood. */
const FILLER_BUILDINGS: Array<Rect & { roof: string }> = [
  { x: 0.35, y: 1.25, w: 3.1, h: 1.35, roof: "#3a4256" },
  { x: 4.2, y: 1.25, w: 1.7, h: 1.4, roof: "#4a3f35" },
  { x: 6.15, y: 1.25, w: 2.45, h: 1.2, roof: "#3f3a52" },
  { x: 4.3, y: 3.0, w: 1.8, h: 1.65, roof: "#3b4a3f" },
  { x: 6.45, y: 2.85, w: 2.15, h: 1.8, roof: "#3a4256" },
  { x: 10.2, y: 3.95, w: 1.6, h: 0.8, roof: "#4a3f35" },
  { x: 0.3, y: 6.2, w: 3.3, h: 1.6, roof: "#3f3a52" },
  { x: 7.25, y: 6.2, w: 1.45, h: 1.6, roof: "#3b4a3f" },
  { x: 10.2, y: 6.2, w: 1.6, h: 1.6, roof: "#3a4256" },
];

const TREES: Point[] = [
  { x: 3.75, y: 1.4 },
  { x: 3.8, y: 2.4 },
  { x: 8.8, y: 4.55 },
  { x: 3.85, y: 6.35 },
  { x: 3.85, y: 7.6 },
  { x: 6.95, y: 4.75 },
  { x: 11.8, y: 4.85 },
];

const GARAGE_RECT: Rect = { x: 0.55, y: 2.85, w: 2.9, h: 1.9 };
const SUPPLIER_RECT: Rect = { x: 10.08, y: 1.15, w: 1.8, h: 2.45 };
const PLAZA_RECT: Rect = { x: 4.05, y: 6.08, w: 2.9, h: 1.84 };

interface Tween {
  fx: number;
  fy: number;
  tx: number;
  ty: number;
  start: number;
  angle: number;
}

const TWEEN_MS = 420;
const tweens = new Map<string, Tween>();

export function resetTweens(): void {
  tweens.clear();
}

/** Glides an entity between tick positions and remembers which way it last moved. */
function tweened(id: string, x: number, y: number, now: number, initialAngle: number) {
  let t = tweens.get(id);
  if (!t) {
    t = { fx: x, fy: y, tx: x, ty: y, start: now, angle: initialAngle };
    tweens.set(id, t);
  }
  const at = (tw: Tween) => {
    const k = Math.min(1, (now - tw.start) / TWEEN_MS);
    const e = k * (2 - k);
    return { x: tw.fx + (tw.tx - tw.fx) * e, y: tw.fy + (tw.ty - tw.fy) * e };
  };
  if (t.tx !== x || t.ty !== y) {
    const cur = at(t);
    if (Math.hypot(x - t.tx, y - t.ty) > 3) t.angle = Math.atan2(y - t.ty, x - t.tx);
    Object.assign(t, { fx: cur.x, fy: cur.y, tx: x, ty: y, start: now });
  }
  return { ...at(t), angle: t.angle };
}

let ctx: CanvasRenderingContext2D;
let T = 64;

export function drawMap(
  context: CanvasRenderingContext2D,
  state: WorldState,
  overlay: MapOverlay,
  now: number,
): void {
  ctx = context;
  T = MAP_W / state.map.width;

  drawGround();
  drawWater(now);
  drawRoads(state);
  drawPlaza(now);
  for (const b of FILLER_BUILDINGS) drawRoof(b, b.roof);
  for (const t of TREES) drawTree(t.x * T, t.y * T, 11);
  drawGarage(state);
  drawSupplier(state);
  drawHover(overlay.hover);
  drawRoute(state, overlay.waypoint, now);
  drawCitizens(state, now);
  drawVan(state, now);
  drawBanner(overlay.banner);
}

function rr(x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function label(text: string, x: number, y: number, font = "600 12px ui-sans-serif, system-ui, sans-serif"): void {
  ctx.font = font;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(8, 12, 20, 0.85)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = "#f8fafc";
  ctx.fillText(text, x, y);
}

function drawGround(): void {
  ctx.fillStyle = "#1a2230";
  ctx.fillRect(0, 0, MAP_W, MAP_H);
  // Concrete blocks with sidewalk edges
  ctx.fillStyle = "#202a3a";
  for (let y = 1; y < MAP_H / T; y++) {
    for (let x = 0; x < MAP_W / T; x++) {
      rr(x * T + 2, y * T + 2, T - 4, T - 4, 6);
      ctx.fill();
    }
  }
}

function drawWater(now: number): void {
  const shore = T * 0.72;
  const grad = ctx.createLinearGradient(0, 0, 0, shore);
  grad.addColorStop(0, "#082136");
  grad.addColorStop(1, "#0f3a5c");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, MAP_W, shore);

  ctx.strokeStyle = "rgba(125, 211, 252, 0.22)";
  ctx.lineWidth = 1.5;
  for (let row = 0; row < 3; row++) {
    const baseY = 9 + row * 13;
    ctx.beginPath();
    for (let x = 0; x <= MAP_W; x += 8) {
      const y = baseY + Math.sin(x / 26 + now / 700 + row * 1.7) * 2.2;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // Boardwalk along the shore
  ctx.fillStyle = "#4a3b28";
  ctx.fillRect(0, shore, MAP_W, T - shore);
  ctx.strokeStyle = "#3a2d1e";
  ctx.lineWidth = 1;
  for (let x = 0; x < MAP_W; x += 12) {
    ctx.beginPath();
    ctx.moveTo(x, shore);
    ctx.lineTo(x, T);
    ctx.stroke();
  }

  // Pier off Dockside Parts, with a moored boat
  const px = 10.3 * T;
  const pw = 0.55 * T;
  ctx.fillStyle = "#5b4630";
  ctx.fillRect(px, 3, pw, shore);
  ctx.strokeStyle = "#3a2d1e";
  for (let y = 6; y < shore; y += 6) {
    ctx.beginPath();
    ctx.moveTo(px, y);
    ctx.lineTo(px + pw, y);
    ctx.stroke();
  }
  ctx.fillStyle = "#2a1f14";
  for (const y of [6, shore - 6]) {
    ctx.fillRect(px - 3, y - 3, 5, 5);
    ctx.fillRect(px + pw - 2, y - 3, 5, 5);
  }
  const bob = Math.sin(now / 520) * 1.5;
  ctx.save();
  ctx.translate(px - 30, 22 + bob);
  ctx.fillStyle = "#e2e8f0";
  rr(-20, -8, 44, 16, 8);
  ctx.fill();
  ctx.fillStyle = "#0ea5e9";
  rr(-6, -5, 16, 10, 3);
  ctx.fill();
  ctx.restore();

  label("HARBOR WATERFRONT", 92, 22, "700 11px ui-monospace, SFMono-Regular, monospace");
}

function drawRoads(state: WorldState): void {
  const { avenueY, crossStreetX, width, height } = state.map;
  const ay = avenueY * T;
  const cx = crossStreetX * T;

  ctx.fillStyle = "#3a4558"; // sidewalks
  ctx.fillRect(0, ay - 4, MAP_W, T + 8);
  ctx.fillRect(cx - 4, T, T + 8, (height - 1) * T);
  ctx.fillStyle = "#272e3a"; // asphalt
  ctx.fillRect(0, ay, MAP_W, T);
  ctx.fillRect(cx, T, T, (height - 1) * T);

  // Dashed centerlines, skipping the intersection box
  ctx.strokeStyle = "#e3b341";
  ctx.lineWidth = 2;
  ctx.setLineDash([12, 10]);
  ctx.beginPath();
  ctx.moveTo(0, ay + T / 2);
  ctx.lineTo(cx - 14, ay + T / 2);
  ctx.moveTo(cx + T + 14, ay + T / 2);
  ctx.lineTo(width * T, ay + T / 2);
  ctx.moveTo(cx + T / 2, T);
  ctx.lineTo(cx + T / 2, ay - 14);
  ctx.moveTo(cx + T / 2, ay + T + 14);
  ctx.lineTo(cx + T / 2, height * T);
  ctx.stroke();
  ctx.setLineDash([]);

  // Zebra crosswalks around the intersection and at the plaza
  ctx.fillStyle = "rgba(226, 232, 240, 0.7)";
  const zebraAcrossAvenue = (x: number) => {
    for (let y = ay + 4; y < ay + T - 4; y += 9) ctx.fillRect(x, y, 10, 5);
  };
  const zebraAcrossStreet = (y: number) => {
    for (let x = cx + 4; x < cx + T - 4; x += 9) ctx.fillRect(x, y, 5, 10);
  };
  zebraAcrossAvenue(cx - 13);
  zebraAcrossAvenue(cx + T + 3);
  zebraAcrossStreet(ay - 13);
  zebraAcrossStreet(ay + T + 3);
  zebraAcrossAvenue(state.map.plazaLocation.x * T + T / 2 - 5);
}

function drawPlaza(now: number): void {
  const r = scale(PLAZA_RECT);
  ctx.fillStyle = "#33405a";
  rr(r.x, r.y, r.w, r.h, 8);
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
  ctx.lineWidth = 1;
  for (let x = r.x + 12; x < r.x + r.w; x += 12) {
    ctx.beginPath();
    ctx.moveTo(x, r.y);
    ctx.lineTo(x, r.y + r.h);
    ctx.stroke();
  }
  for (let y = r.y + 12; y < r.y + r.h; y += 12) {
    ctx.beginPath();
    ctx.moveTo(r.x, y);
    ctx.lineTo(r.x + r.w, y);
    ctx.stroke();
  }
  const fx = r.x + r.w / 2;
  const fy = r.y + r.h / 2 + 8;
  ctx.fillStyle = "#475569";
  ctx.beginPath();
  ctx.arc(fx, fy, 24, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#0e7490";
  ctx.beginPath();
  ctx.arc(fx, fy, 19, 0, Math.PI * 2);
  ctx.fill();
  const ripple = (now / 1400) % 1;
  ctx.strokeStyle = `rgba(165, 243, 252, ${0.6 * (1 - ripple)})`;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(fx, fy, 4 + ripple * 14, 0, Math.PI * 2);
  ctx.stroke();
  for (const [dx, dy] of [
    [16, 16],
    [r.w - 16, 16],
    [16, r.h - 16],
    [r.w - 16, r.h - 16],
  ]) {
    drawTree(r.x + dx, r.y + dy, 10);
  }
  label("Harbor Plaza", fx, r.y + 14);
}

function drawTree(x: number, y: number, radius: number): void {
  ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
  ctx.beginPath();
  ctx.arc(x + 3, y + 3, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#166534";
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#22c55e";
  ctx.beginPath();
  ctx.arc(x - radius * 0.3, y - radius * 0.3, radius * 0.45, 0, Math.PI * 2);
  ctx.fill();
}

function scale(r: Rect): Rect {
  return { x: r.x * T, y: r.y * T, w: r.w * T, h: r.h * T };
}

/** Flat roof with a drop shadow and a ridge line. */
function drawRoof(tiles: Rect, color: string, accent = "rgba(255, 255, 255, 0.08)"): Rect {
  const r = scale(tiles);
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  rr(r.x + 5, r.y + 5, r.w, r.h, 6);
  ctx.fill();
  ctx.fillStyle = color;
  rr(r.x, r.y, r.w, r.h, 6);
  ctx.fill();
  ctx.strokeStyle = "rgba(0, 0, 0, 0.35)";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = accent;
  ctx.beginPath();
  ctx.moveTo(r.x + 8, r.y + r.h / 2);
  ctx.lineTo(r.x + r.w - 8, r.y + r.h / 2);
  ctx.stroke();
  return r;
}

function badge(x: number, y: number, text: string, color: string): void {
  ctx.font = "700 11px ui-monospace, SFMono-Regular, monospace";
  const w = ctx.measureText(text).width + 18;
  ctx.fillStyle = "rgba(8, 12, 20, 0.85)";
  rr(x - w / 2, y - 10, w, 20, 10);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
}

/** The two service-bay centers, in pixels. */
function bayCenters(): Point[] {
  const r = scale(GARAGE_RECT);
  return [
    { x: r.x + r.w * 0.28, y: r.y + r.h - 22 },
    { x: r.x + r.w * 0.72, y: r.y + r.h - 22 },
  ];
}

function drawGarage(state: WorldState): void {
  const r = drawRoof(GARAGE_RECT, "#1e40af", "rgba(147, 197, 253, 0.25)");
  ctx.strokeStyle = "#93c5fd";
  ctx.lineWidth = 2;
  rr(r.x, r.y, r.w, r.h, 6);
  ctx.stroke();
  for (const bay of bayCenters()) {
    ctx.fillStyle = "#0f172a";
    rr(bay.x - 26, bay.y - 18, 52, 40, 4);
    ctx.fill();
    ctx.strokeStyle = "rgba(147, 197, 253, 0.35)";
    ctx.lineWidth = 1;
    for (let y = bay.y - 14; y < bay.y - 2; y += 4) {
      ctx.beginPath();
      ctx.moveTo(bay.x - 24, y);
      ctx.lineTo(bay.x + 24, y);
      ctx.stroke();
    }
  }
  label("Harbor Auto", r.x + r.w / 2 - 26, r.y + 16, "700 13px ui-sans-serif, system-ui, sans-serif");
  const batteries = state.garage.batteries;
  badge(r.x + r.w - 38, r.y + 16, `BAT ${batteries}`, batteries === 0 ? "#f87171" : "#34d399");
}

function drawSupplier(state: WorldState): void {
  const r = drawRoof(SUPPLIER_RECT, "#0f766e", "rgba(110, 231, 183, 0.25)");
  ctx.strokeStyle = "#6ee7b7";
  ctx.lineWidth = 2;
  rr(r.x, r.y, r.w, r.h, 6);
  ctx.stroke();
  // Loading dock facing the cross street, with hazard bumper and crates
  const dockY = state.map.supplierLocation.y * T + 4;
  ctx.fillStyle = "#475569";
  ctx.fillRect(r.x - 14, dockY, 14, T - 8);
  for (let y = dockY; y < dockY + T - 8; y += 8) {
    ctx.fillStyle = (y - dockY) % 16 === 0 ? "#facc15" : "#111827";
    ctx.fillRect(r.x - 17, y, 3, 8);
  }
  const crates = Math.min(state.supplier.batteries, 8);
  for (let i = 0; i < crates; i++) {
    ctx.fillStyle = "#a16207";
    ctx.fillRect(r.x + 8 + (i % 4) * 13, dockY + 30 + Math.floor(i / 4) * 13, 10, 10);
    ctx.strokeStyle = "#713f12";
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x + 8 + (i % 4) * 13, dockY + 30 + Math.floor(i / 4) * 13, 10, 10);
  }
  label("Dockside", r.x + r.w / 2, r.y + 16, "700 13px ui-sans-serif, system-ui, sans-serif");
  label("Parts", r.x + r.w / 2, r.y + 31, "700 13px ui-sans-serif, system-ui, sans-serif");
  badge(r.x + r.w / 2, r.y + r.h - 16, `STOCK ${state.supplier.batteries}`, "#6ee7b7");
}

function drawHover(hover: Point | null): void {
  if (!hover) return;
  ctx.strokeStyle = "rgba(248, 250, 252, 0.35)";
  ctx.lineWidth = 1.5;
  rr(hover.x * T + 3, hover.y * T + 3, T - 6, T - 6, 8);
  ctx.stroke();
}

function center(p: Point): Point {
  return { x: (p.x + 0.5) * T, y: (p.y + 0.5) * T };
}

function drawRoute(state: WorldState, waypoint: Point | null, now: number): void {
  const job = state.jobs.find((j) => j.id === state.driver.activeJobId && j.status !== "completed");
  if (job) {
    const target = state.driver.carryingOrderId ? job.dropoff : job.pickup;
    const path = [state.driver.position];
    while (path.length < 40) {
      const last = path[path.length - 1];
      if (last.x === target.x && last.y === target.y) break;
      path.push(stepAlongRoads(state.map, last, target));
    }
    const color = job.status === "late" ? "#f87171" : "#38bdf8";
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.setLineDash([8, 8]);
    ctx.lineDashOffset = -now / 40;
    ctx.beginPath();
    path.map(center).forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;

    const c = center(target);
    const pulse = (now / 900) % 1;
    ctx.strokeStyle = color;
    ctx.globalAlpha = 1 - pulse;
    ctx.beginPath();
    ctx.arc(c.x, c.y, 10 + pulse * 18, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    label(state.driver.carryingOrderId ? "DROP-OFF" : "PICKUP", c.x, c.y - 26, "700 10px ui-monospace, monospace");
  }

  if (waypoint) {
    const c = center(waypoint);
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(c.x - 6, c.y + 12);
    ctx.lineTo(c.x - 6, c.y - 12);
    ctx.stroke();
    ctx.fillStyle = "#f472b6";
    ctx.beginPath();
    ctx.moveTo(c.x - 6, c.y - 12);
    ctx.lineTo(c.x + 8, c.y - 7);
    ctx.lineTo(c.x - 6, c.y - 2);
    ctx.fill();
  }
}

/** Offset into the right-hand lane for a car moving at `angle`. */
function laneOffset(angle: number): Point {
  return { x: -Math.sin(angle) * T * 0.17, y: Math.cos(angle) * T * 0.17 };
}

function drawCar(x: number, y: number, angle: number, body: string, len = 26, wid = 14): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.fillStyle = "rgba(0, 0, 0, 0.4)";
  rr(-len / 2 + 2, -wid / 2 + 3, len, wid, 4);
  ctx.fill();
  ctx.fillStyle = body;
  rr(-len / 2, -wid / 2, len, wid, 4);
  ctx.fill();
  ctx.fillStyle = "rgba(15, 23, 42, 0.75)";
  rr(len / 2 - 10, -wid / 2 + 2, 5, wid - 4, 1.5);
  ctx.fill();
  ctx.fillStyle = "rgba(15, 23, 42, 0.45)";
  ctx.fillRect(-len / 2 + 3, -wid / 2 + 2, 4, wid - 4);
  ctx.fillStyle = "#fef3c7";
  ctx.fillRect(len / 2 - 2, -wid / 2 + 2, 2, 3);
  ctx.fillRect(len / 2 - 2, wid / 2 - 5, 2, 3);
  ctx.restore();
}

function bubble(x: number, y: number, glyph: string, color: string): void {
  ctx.fillStyle = "rgba(8, 12, 20, 0.9)";
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.font = "700 10px ui-sans-serif, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(glyph, x, y + 0.5);
}

function drawCitizens(state: WorldState, now: number): void {
  const bays = bayCenters();
  const garage = center(state.garage.location);
  let queued = 0;
  state.citizens.forEach((citizen, i) => {
    let target: Point;
    let parkedAngle: number | null = null;
    if (citizen.status === "waiting_at_garage") {
      // First two park in the service bays; the rest queue on the avenue.
      if (queued < bays.length) {
        target = bays[queued];
        parkedAngle = -Math.PI / 2;
      } else {
        target = { x: garage.x - (queued - 1) * 30, y: garage.y + T * 0.17 };
        parkedAngle = 0;
      }
      queued += 1;
    } else {
      const c = center(citizen.position);
      const heading = Math.atan2(citizen.heading.y, citizen.heading.x);
      const lane = laneOffset(tweens.get(citizen.id)?.angle ?? heading);
      target = { x: c.x + lane.x, y: c.y + lane.y };
    }
    const pos = tweened(citizen.id, target.x, target.y, now, Math.atan2(citizen.heading.y, citizen.heading.x));
    drawCar(pos.x, pos.y, parkedAngle ?? pos.angle, CAR_COLORS[i % CAR_COLORS.length]);

    if (citizen.status === "needs_repair") bubble(pos.x, pos.y - 17, "!", "#f87171");
    else if (citizen.status === "waiting_at_garage") bubble(pos.x + 14, pos.y - 14, "…", "#fbbf24");
    else if (citizen.status === "satisfied") bubble(pos.x, pos.y - 17, "✓", "#34d399");
    else if (citizen.pricedOut) bubble(pos.x, pos.y - 17, "$", "#94a3b8");
    else {
      // Car-health bar for commuters
      const hp = citizen.carHealth / 100;
      ctx.fillStyle = "rgba(8, 12, 20, 0.8)";
      ctx.fillRect(pos.x - 11, pos.y - 15, 22, 4);
      ctx.fillStyle = hp > 0.5 ? "#34d399" : hp > 0.3 ? "#fbbf24" : "#f87171";
      ctx.fillRect(pos.x - 10, pos.y - 14, 20 * hp, 2);
    }
  });
}

function drawVan(state: WorldState, now: number): void {
  const { driver } = state;
  const job = state.jobs.find((j) => j.id === driver.activeJobId && j.status !== "completed");
  const c = center(driver.position);
  const pos = tweened("driver", c.x, c.y, now, 0);

  if (job?.status === "late") {
    const pulse = (Math.sin(now / 180) + 1) / 2;
    ctx.fillStyle = `rgba(248, 113, 113, ${0.15 + pulse * 0.2})`;
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 26, 0, Math.PI * 2);
    ctx.fill();
  }

  drawCar(pos.x, pos.y, pos.angle, "#f8fafc", 38, 20);
  ctx.save();
  ctx.translate(pos.x, pos.y);
  ctx.rotate(pos.angle);
  ctx.fillStyle = driver.carryingOrderId ? "#f59e0b" : "#cbd5e1";
  rr(-17, -8, 20, 16, 2);
  ctx.fill();
  if (driver.carryingOrderId) {
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(-12, -4, 9, 8);
    ctx.fillRect(-3, -2, 2, 4);
  }
  ctx.restore();

  const tag = driver.carryingOrderId ? "BATTERY ON BOARD" : job ? "EN ROUTE" : "VAN";
  label(tag, pos.x, pos.y - 22, "700 10px ui-monospace, SFMono-Regular, monospace");
}

function drawBanner(event: WorldEvent | null): void {
  if (!event) return;
  const tone = BANNER_TONES[event.type] ?? "info";
  const hrs = Math.floor(event.minute / 60) % 24;
  const mins = event.minute % 60;
  let text = `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}  ${event.summary}`;
  ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
  while (ctx.measureText(text).width > 560 && text.length > 10) text = `${text.slice(0, -2)}…`;
  const w = ctx.measureText(text).width + 36;
  const x = MAP_W / 2 - w / 2;
  ctx.fillStyle = "rgba(8, 12, 20, 0.88)";
  rr(x, 46, w, 28, 14);
  ctx.fill();
  ctx.strokeStyle = TONE_COLORS[tone];
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = TONE_COLORS[tone];
  ctx.beginPath();
  ctx.arc(x + 15, 60, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 26, 60.5);
}
