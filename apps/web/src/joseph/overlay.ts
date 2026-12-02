/**
 * Animated overlay above either map surface: every resident (tweened between sim ticks), tourist
 * parties and Highway 82 freight trucks, plus street names, highway shields, business labels,
 * selection rings, night lighting and a weather layer (snow, rain, summer heat). Drawn on its own
 * canvas with `pointer-events: none`, so the map underneath keeps pan/zoom/tilt.
 */
import type { TownMover } from "@tico-town/kernel";
import type { MapSurface } from "./mapView.js";
import type { TownFrame } from "./townSource.js";
import { ACTIVITY_COLORS, LANDMARK_SHORT, LIGHT_COLORS, TOURIST_COLOR, TRUCK_COLOR, pointInRing, type TownGeo } from "./townGeo.js";

export type Hit = { type: "citizen"; idx: number } | { type: "mover"; id: string; kind: string } | { type: "business"; id: string } | { type: "civic"; id: string };

export interface OverlayOptions {
  streetLabels: boolean;
  businessLabels: boolean;
  /** Business id the mini-map is about: ring + highlighted customers and deliveries. */
  focusBusinessId?: string;
  weatherFx: boolean;
}

interface MoverTween {
  m: TownMover;
  fx: number;
  fy: number;
  tx: number;
  ty: number;
}

interface Particle {
  x: number;
  y: number;
  v: number;
  d: number;
}

/** Deterministic jitter so people inside the same building fan out instead of stacking. */
function jitter(idx: number): [number, number] {
  let h = (idx + 1) * 2654435761;
  h ^= h >>> 15;
  const a = ((h >>> 0) % 6283) / 1000;
  const r = 0.35 + (((h >>> 12) % 1000) / 1000) * 0.65;
  return [Math.cos(a) * r, Math.sin(a) * r];
}

export class TownOverlay {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private frame: TownFrame | null = null;
  private from: Float64Array | null = null;
  private to: Float64Array | null = null;
  private cur: Float64Array | null = null;
  private tStart = 0;
  private tDur = 400;
  private movers = new Map<string, MoverTween>();
  private raf = 0;
  private w = 1;
  private h = 1;
  private dpr = 1;
  private particles: Particle[] = [];
  /** Screen positions from the last draw, for hit tests. */
  private screen: Float32Array = new Float32Array(0);
  private moverScreen: Array<{ id: string; kind: string; x: number; y: number }> = [];
  selectedCitizen: number | null = null;
  selectedBusiness: string | null = null;
  private stopped = false;
  private paused = false;

  constructor(
    private surface: MapSurface,
    private readonly geo: TownGeo,
    private readonly opts: OverlayOptions,
  ) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "jv-overlay";
    this.canvas.setAttribute("aria-hidden", "true");
    surface.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    for (let i = 0; i < 160; i++) this.particles.push({ x: Math.random(), y: Math.random(), v: 0.5 + Math.random(), d: Math.random() * 6.28 });
    this.resize();
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  setSurface(surface: MapSurface): void {
    this.surface = surface;
    surface.container.appendChild(this.canvas);
    this.resize();
  }

  setFocus(businessId: string | undefined): void {
    this.opts.focusBusinessId = businessId;
  }

  clearFrame(): void {
    this.frame = null;
    this.selectedBusiness = null;
    this.selectedCitizen = null;
    this.movers.clear();
  }

  destroy(): void {
    this.stopped = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.canvas.remove();
  }

  /** Stops the animation loop while its tab is off screen (no frames are drawn or scheduled). */
  pause(): void {
    this.paused = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** Restarts the loop after `pause`. */
  resume(): void {
    if (this.stopped || !this.paused) return;
    this.paused = false;
    this.raf = requestAnimationFrame(this.loop);
  }

  /** True while an animation frame is scheduled. */
  get running(): boolean {
    return !this.stopped && !this.paused && this.raf !== 0;
  }

  resize(): void {
    const rect = this.surface.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, rect.width);
    this.h = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
  }

  /** New sim frame: tween every dot from where it is drawn now to its new spot over `durationMs`. */
  setFrame(frame: TownFrame, durationMs: number, snap = false): void {
    const next = frame.pos;
    if (!this.cur || this.cur.length !== next.length || snap) {
      this.cur = new Float64Array(next);
      this.from = new Float64Array(next);
    } else {
      this.from = new Float64Array(this.cur);
      // Big jumps (off-map, day skips) snap instead of sliding across town.
      for (let i = 0; i < next.length; i += 2) {
        if (Math.abs(next[i]! - this.from[i]!) > 0.012 || Math.abs(next[i + 1]! - this.from[i + 1]!) > 0.012) {
          this.from[i] = next[i]!;
          this.from[i + 1] = next[i + 1]!;
        }
      }
    }
    this.to = next;
    const movers = new Map<string, MoverTween>();
    for (const m of frame.movers) {
      const prev = this.movers.get(m.id);
      const fx = prev && !snap ? prev.fx + (prev.tx - prev.fx) * this.progress() : m.lon;
      const fy = prev && !snap ? prev.fy + (prev.ty - prev.fy) * this.progress() : m.lat;
      movers.set(m.id, { m, fx, fy, tx: m.lon, ty: m.lat });
    }
    this.movers = movers;
    this.frame = frame;
    this.tStart = performance.now();
    this.tDur = Math.max(120, durationMs);
  }

  private progress(): number {
    return Math.min(1, (performance.now() - this.tStart) / this.tDur);
  }

  private visible(): boolean {
    return this.surface.container.isConnected && this.surface.container.offsetParent !== null;
  }

  private loop(): void {
    if (this.stopped || this.paused) {
      this.raf = 0;
      return;
    }
    this.raf = requestAnimationFrame(this.loop);
    if (!this.visible()) return;
    const rect = this.surface.container.getBoundingClientRect();
    if (Math.abs(rect.width - this.w) > 0.5 || Math.abs(rect.height - this.h) > 0.5) this.resize();
    this.draw(performance.now());
  }

  hitTest(x: number, y: number): Hit | null {
    let best: Hit | null = null;
    let bestD = 11;
    for (const mv of this.moverScreen) {
      const d = Math.hypot(mv.x - x, mv.y - y);
      if (d < bestD) {
        bestD = d;
        best = { type: "mover", id: mv.id, kind: mv.kind };
      }
    }
    const f = this.frame;
    if (f) {
      const s = this.screen;
      // Out-and-about residents beat people at home.
      for (const pass of [0, 1]) {
        for (let i = 0; i < f.residents; i++) {
          const home = this.isHome(f, i);
          if ((pass === 0) === home) continue;
          const d = Math.hypot(s[i * 2]! - x, s[i * 2 + 1]! - y);
          if (d < (pass === 0 ? bestD : Math.min(bestD, 6))) {
            bestD = d;
            best = { type: "citizen", idx: i };
          }
        }
        if (best) return best;
      }
    }
    // The building actually drawn under the pointer, roofs and walls included.
    const picked = this.surface.pick(x, y);
    if (picked?.place) {
      const place = this.geo.placeByBuilding.get(picked.place);
      if (place) return this.placeHit(place.businessIds[0]!);
    }
    if (!picked) {
      // Nothing drawn there: the footprint on the ground.
      const [lon, lat] = this.surface.unproject(x, y);
      for (const p of this.geo.places) {
        if (pointInRing(lon, lat, p.ring)) return this.placeHit(p.businessIds[0]!);
      }
    }
    let near: { id: string; d: number } | null = null;
    for (const p of this.geo.places) {
      const [px, py] = this.surface.project(p.lon, p.lat);
      const d = Math.hypot(px - x, py - y);
      if (d < 18 && (!near || d < near.d)) near = { id: p.businessIds[0]!, d };
    }
    return near ? this.placeHit(near.id) : null;
  }

  private placeHit(id: string): Hit {
    const b = this.geo.businessById.get(id);
    return b && b.ticoEligible && b.role === "independent" ? { type: "business", id } : { type: "civic", id };
  }

  private isHome(f: TownFrame, i: number): boolean {
    const a = f.activities[f.act[i]!];
    return a === "home" || a === "sleeping";
  }

  private draw(now: number): void {
    const { ctx, w, h } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const f = this.frame;
    const z = this.surface.zoom();
    const darkness = f ? nightFactor(f.minuteOfDay, f.date) : 0;

    if (darkness > 0) {
      ctx.fillStyle = `rgba(3,6,20,${(0.42 * darkness).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
    if (f && this.opts.weatherFx) this.drawWeatherTint(f);

    if (f) {
      // Lit storefronts.
      for (const b of f.businesses) {
        if (b.light !== "open" && b.light !== "busy" && b.light !== "stressed") continue;
        const [x, y] = this.surface.project(b.lon, b.lat);
        if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;
        const r = (b.light === "busy" ? 26 : 18) * Math.max(0.5, Math.min(1.6, 2 ** (z - 16.5)));
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        const c = LIGHT_COLORS[b.light];
        g.addColorStop(0, hexA(c, 0.28 + 0.3 * darkness));
        g.addColorStop(1, hexA(c, 0));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (this.opts.streetLabels) this.drawStreetLabels(z);
    if (f) this.drawAgents(f, z, now);
    if (this.opts.businessLabels && f) this.drawPlaceLabels(f, z);
    if (f) this.drawSelection(f, now);
    if (f && this.opts.weatherFx) this.drawPrecip(f, now);
  }

  private drawAgents(f: TownFrame, z: number, now: number): void {
    const { ctx, w, h } = this;
    const from = this.from;
    const to = this.to;
    if (!from || !to || !this.cur) return;
    const t = this.progress();
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const cur = this.cur;
    for (let i = 0; i < to.length; i++) cur[i] = from[i]! + (to[i]! - from[i]!) * e;

    const n = f.residents;
    if (this.screen.length !== n * 2) this.screen = new Float32Array(n * 2);
    const scale = Math.max(0.75, Math.min(2.2, 2 ** ((z - 16) * 0.5)));
    // Jitter radius ~9 m on the ground, so a full restaurant reads as a crowd.
    const [jx0, jy0] = this.surface.project(this.geo.center[0], this.geo.center[1]);
    const [jx1, jy1] = this.surface.project(this.geo.center[0] + 0.00012, this.geo.center[1]);
    const jr = Math.min(16, Math.hypot(jx1 - jx0, jy1 - jy0));
    const groups = new Map<string, Path2D>();
    const homeR = 1.5 * scale;
    const outR = 2.9 * scale;
    const focus = this.opts.focusBusinessId ? f.businesses.find((b) => b.id === this.opts.focusBusinessId) : undefined;
    const focusPlace = focus ? this.geo.placeByBuilding.get(focus.buildingId) : undefined;
    const focusXY = focusPlace ? this.surface.project(focusPlace.lon, focusPlace.lat) : focus ? this.surface.project(focus.lon, focus.lat) : null;
    const customers: Array<[number, number]> = [];
    for (let i = 0; i < n; i++) {
      const act = f.activities[f.act[i]!] ?? "home";
      let [x, y] = this.surface.project(cur[i * 2]!, cur[i * 2 + 1]!);
      if (act !== "commuting") {
        const [dx, dy] = jitter(i);
        x += dx * jr;
        y += dy * jr;
      }
      this.screen[i * 2] = x;
      this.screen[i * 2 + 1] = y;
      if (x < -8 || y < -8 || x > w + 8 || y > h + 8) continue;
      const home = act === "home" || act === "sleeping";
      const key = home ? "home" : act;
      let p = groups.get(key);
      if (!p) groups.set(key, (p = new Path2D()));
      const r = home ? homeR : outR;
      p.moveTo(x + r, y);
      p.arc(x, y, r, 0, Math.PI * 2);
      if (focusXY && (act === "dining" || act === "shopping") && Math.hypot(x - focusXY[0], y - focusXY[1]) < jr * 1.6 + 4) customers.push([x, y]);
    }
    for (const [key, p] of groups) {
      const home = key === "home";
      ctx.globalAlpha = home ? 0.6 : 1;
      ctx.fillStyle = home ? "#8392ab" : (ACTIVITY_COLORS[key] ?? "#94a3b8");
      ctx.fill(p);
      if (!home) {
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = "rgba(2,6,15,0.9)";
        ctx.lineWidth = 0.7;
        ctx.stroke(p);
      }
    }
    ctx.globalAlpha = 1;
    if (customers.length > 0) {
      ctx.strokeStyle = "rgba(255,255,255,0.75)";
      ctx.lineWidth = 1.2;
      const pulse = 1 + 0.25 * Math.sin(now / 220);
      for (const [x, y] of customers) {
        ctx.beginPath();
        ctx.arc(x, y, outR * 1.9 * pulse, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // Tourists and trucks.
    this.moverScreen = [];
    for (const mv of this.movers.values()) {
      const lon = mv.fx + (mv.tx - mv.fx) * e;
      const lat = mv.fy + (mv.ty - mv.fy) * e;
      const [x, y] = this.surface.project(lon, lat);
      if (x < -10 || y < -10 || x > w + 10 || y > h + 10) continue;
      this.moverScreen.push({ id: mv.m.id, kind: mv.m.kind, x, y });
      if (mv.m.kind === "truck") {
        const s = 4.2 * scale;
        ctx.fillStyle = TRUCK_COLOR;
        ctx.strokeStyle = "#1c0f02";
        ctx.lineWidth = 1;
        roundRect(ctx, x - s * 1.4, y - s * 0.8, s * 2.8, s * 1.6, 2);
        ctx.fill();
        ctx.stroke();
        if (focusXY && Math.hypot(x - focusXY[0], y - focusXY[1]) < 220) {
          ctx.strokeStyle = "rgba(251,146,60,0.7)";
          ctx.beginPath();
          ctx.arc(x, y, s * 3 * (1 + 0.2 * Math.sin(now / 180)), 0, Math.PI * 2);
          ctx.stroke();
        }
      } else {
        const r = (1.8 + Math.min(4, mv.m.size ?? 2) * 0.35) * scale;
        ctx.fillStyle = TOURIST_COLOR;
        ctx.globalAlpha = mv.m.activity === "home" ? 0.45 : 0.95;
        ctx.beginPath();
        ctx.moveTo(x, y - r * 1.2);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r * 1.2);
        ctx.lineTo(x - r, y);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
  }

  private drawSelection(f: TownFrame, now: number): void {
    const { ctx } = this;
    const pulse = 0.5 + 0.5 * Math.sin(now / 260);
    if (this.selectedCitizen !== null && this.selectedCitizen < f.residents) {
      const x = this.screen[this.selectedCitizen * 2]!;
      const y = this.screen[this.selectedCitizen * 2 + 1]!;
      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(x, y, 7 + 3 * pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "rgba(56,189,248,0.6)";
      ctx.beginPath();
      ctx.arc(x, y, 13 + 5 * pulse, 0, Math.PI * 2);
      ctx.stroke();
    }
    const focusId = this.selectedBusiness ?? this.opts.focusBusinessId;
    if (focusId) {
      const b = f.businesses.find((x) => x.id === focusId) ?? f.civic.find((x) => x.id === focusId);
      if (b) {
        const [x, y] = this.surface.project(b.lon, b.lat);
        const color = "light" in b ? LIGHT_COLORS[b.light] : "#818cf8";
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(x, y, 16 + 6 * pulse, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = "rgba(248,250,252,0.85)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(x, y, 10, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  private drawStreetLabels(z: number): void {
    const { ctx, w, h } = this;
    const boxes: Array<[number, number, number, number]> = [];
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const s of this.geo.streetLabels) {
      const minZ = s.kind === "highway" || s.kind === "arterial" ? 14.6 : s.kind === "residential" ? 15.6 : 16.6;
      if (z < minZ) continue;
      const [x, y] = this.surface.project(s.lon, s.lat);
      if (x < 0 || y < 0 || x > w || y > h) continue;
      const [x2, y2] = this.surface.project(s.lon2, s.lat2);
      let ang = Math.atan2(y2 - y, x2 - x);
      if (ang > Math.PI / 2) ang -= Math.PI;
      if (ang < -Math.PI / 2) ang += Math.PI;
      const size = s.kind === "highway" ? 12 : 11;
      ctx.font = `600 ${size}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
      const tw = ctx.measureText(s.text).width;
      const half = Math.abs(Math.cos(ang)) * tw * 0.5 + 6;
      const halfH = Math.abs(Math.sin(ang)) * tw * 0.5 + 7;
      const box: [number, number, number, number] = [x - half, y - halfH, x + half, y + halfH];
      if (boxes.some((b) => !(box[2] < b[0] || box[0] > b[2] || box[3] < b[1] || box[1] > b[3]))) continue;
      boxes.push(box);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(ang);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "rgba(3,6,12,0.92)";
      ctx.strokeText(s.text, 0, 0);
      ctx.fillStyle = s.kind === "highway" ? "#fcd34d" : "#a5b4c8";
      ctx.fillText(s.text, 0, 0);
      ctx.restore();
    }
    if (z >= 13.4) {
      ctx.font = `800 10.5px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
      for (const sh of this.geo.shields) {
        const [x, y] = this.surface.project(sh.lon, sh.lat);
        if (x < 0 || y < 0 || x > w || y > h) continue;
        const tw = ctx.measureText(sh.text).width + 12;
        ctx.fillStyle = "#f8fafc";
        roundRect(ctx, x - tw / 2, y - 9, tw, 18, 5);
        ctx.fill();
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = "#0f172a";
        ctx.fillText(sh.text, x, y + 0.5);
      }
    }
  }

  private drawPlaceLabels(f: TownFrame, z: number): void {
    const { ctx, w, h } = this;
    const boxes: Array<[number, number, number, number]> = [];
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const items: Array<{ text: string; lon: number; lat: number; color: string; pri: number }> = [];
    if (z >= 14.8) {
      for (const c of f.civic) {
        const short = LANDMARK_SHORT[c.id];
        if (!short && z < 16.4) continue;
        items.push({ text: short ?? c.name, lon: c.lon, lat: c.lat, color: "#c7d2fe", pri: short ? 2 : 0 });
      }
    }
    if (z >= 15.2) {
      for (const b of f.businesses) {
        const focus = b.id === this.selectedBusiness || b.id === this.opts.focusBusinessId;
        // Zoomed out, only the busiest storefronts and the selection get a label.
        if (z < 16.2 && !focus && b.light !== "busy") continue;
        items.push({ text: b.name, lon: b.lon, lat: b.lat, color: b.light === "closed" ? "#94a3b8" : b.light === "busy" ? "#fde68a" : "#e2e8f0", pri: focus ? 5 : b.light === "busy" ? 3 : 1 });
      }
    }
    items.sort((a, b) => b.pri - a.pri);
    for (const it of items) {
      const [x, y] = this.surface.project(it.lon, it.lat);
      if (x < -20 || y < 0 || x > w || y > h) continue;
      const size = it.pri >= 5 ? 12.5 : it.pri === 1 ? 10.5 : 11;
      ctx.font = `${it.pri >= 2 ? 700 : 600} ${size}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
      const focused = it.pri >= 5;
      const text = !focused && it.text.length > 30 ? `${it.text.slice(0, 29)}…` : it.text;
      const maxWidth = Math.max(1, w - 8);
      const tw = Math.min(ctx.measureText(text).width, focused ? maxWidth : Infinity);
      const lx = focused ? Math.max(4, Math.min(x + 8, w - 4 - tw)) : x + 8;
      const box: [number, number, number, number] = [lx - 2, y - 8, lx + tw + 2, y + 8];
      if (boxes.some((b) => !(box[2] < b[0] || box[0] > b[2] || box[3] < b[1] || box[1] > b[3]))) continue;
      boxes.push(box);
      ctx.fillStyle = it.color;
      ctx.beginPath();
      ctx.arc(x, y, 2.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = "rgba(3,6,12,0.9)";
      const textArgs: [string, number, number, number?] = focused ? [text, lx, y, maxWidth] : [text, lx, y];
      ctx.strokeText(...textArgs);
      ctx.fillText(...textArgs);
    }
  }

  private drawWeatherTint(f: TownFrame): void {
    const { ctx, w, h } = this;
    const wx = f.weather;
    if (wx.maxF >= 85) {
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.75);
      g.addColorStop(0, "rgba(251,146,60,0)");
      g.addColorStop(1, `rgba(251,146,60,${Math.min(0.2, (wx.maxF - 80) / 90).toFixed(3)})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    } else if (wx.maxF < 32 || wx.snowCm > 0) {
      ctx.fillStyle = `rgba(186,215,255,${Math.min(0.12, 0.04 + Math.max(0, 32 - wx.minF) / 400).toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    } else if (wx.condition === "rain" || wx.condition === "storm" || wx.condition === "drizzle" || wx.condition === "fog") {
      ctx.fillStyle = "rgba(100,116,139,0.10)";
      ctx.fillRect(0, 0, w, h);
    }
  }

  private drawPrecip(f: TownFrame, now: number): void {
    const { ctx, w, h } = this;
    const wx = f.weather;
    const snow = wx.condition === "snow" || wx.snowCm > 0.5;
    const rain = !snow && (wx.condition === "rain" || wx.condition === "storm" || wx.condition === "drizzle");
    if (!snow && !rain) return;
    const t = now / 1000;
    const count = snow ? Math.min(160, 60 + wx.snowCm * 8) : wx.condition === "drizzle" ? 70 : 140;
    ctx.save();
    if (snow) {
      ctx.fillStyle = "rgba(241,245,249,0.85)";
      for (let i = 0; i < count; i++) {
        const p = this.particles[i]!;
        const x = (((p.x * w + Math.sin(t * 0.8 + p.d) * 14 + t * 8) % w) + w) % w;
        const y = (p.y * h + t * 26 * p.v) % h;
        ctx.beginPath();
        ctx.arc(x, y, 1 + p.v * 0.9, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      ctx.strokeStyle = "rgba(148,197,253,0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const p = this.particles[i]!;
        const x = (p.x * w + t * 40) % w;
        const y = (p.y * h + t * 420 * p.v) % h;
        ctx.moveTo(x, y);
        ctx.lineTo(x - 2.5, y + 10);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}

/**
 * 0 by day, 1 at night, with 1 h ramps around sunrise and sunset. Joseph's day runs from about
 * 5:15–20:30 at the June solstice to 7:45–16:20 in December.
 */
export function nightFactor(minuteOfDay: number, isoDate?: string): number {
  let season = 0;
  if (isoDate) {
    const t = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
    const doy = (t - Date.parse(`${isoDate.slice(0, 4)}-01-01T00:00:00Z`)) / 86_400_000;
    season = Math.cos((2 * Math.PI * (doy - 172)) / 365);
  }
  const sunrise = 390 - 75 * season;
  const sunset = 1125 + 105 * season;
  const m = minuteOfDay;
  if (m < sunrise - 30 || m >= sunset + 30) return 1;
  if (m < sunrise + 30) return 1 - (m - (sunrise - 30)) / 60;
  if (m >= sunset - 30) return (m - (sunset - 30)) / 60;
  return 0;
}

function hexA(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a.toFixed(3)})`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
