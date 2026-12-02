/**
 * Map surfaces for Joseph, OR. The primary one is MapLibre GL JS with a fully offline vector style
 * built from the Town Pack (no tile, glyph or sprite URLs), so it renders streets and 2.5D buildings
 * with no network at all. If WebGL is unavailable (headless/software browsers) or the context is
 * lost, a projected Canvas 2D surface draws the same streets and extruded buildings.
 *
 * Text (street names, highway shields, business labels) is drawn by the overlay, not by MapLibre,
 * which is what lets the style skip glyph URLs entirely.
 */
import type { Map as MlMap, StyleSpecification, LayerSpecification, GeoJSONSource } from "maplibre-gl";
import type { LonLat } from "@tico-town/kernel";
import { pointInRing, type FeatureCollection, type PolygonFeature, type TownGeo } from "./townGeo.js";

/** What's drawn under a screen point: a business/civic place (by building id) or another building. */
export type PickedBuilding = { place: string | null };

export interface MapSurface {
  readonly kind: "maplibre" | "canvas";
  readonly container: HTMLElement;
  project(lon: number, lat: number): [number, number];
  unproject(x: number, y: number): [number, number];
  zoom(): number;
  pitch(): number;
  bearing(): number;
  setPitch(pitch: number): void;
  flyTo(center: LonLat, zoom?: number): void;
  /** Moves the camera at once (no animation). */
  jumpTo(center: LonLat, zoom?: number): void;
  /**
   * The building drawn at a screen point, roofs and walls included (so a tilted 2.5D roof hits its
   * own building, not the ground behind it). Null when no building is drawn there.
   */
  pick(x: number, y: number): PickedBuilding | null;
  onMove(cb: () => void): void;
  onClick(cb: (x: number, y: number) => void): void;
  setPlaces(fc: FeatureCollection<PolygonFeature>): void;
  /** Switches the optional online OpenFreeMap dark basemap. Resolves false if it can't load. */
  setOnlineBasemap(on: boolean): Promise<boolean>;
  resize(): void;
  destroy(): void;
}

export interface SurfaceOptions {
  center: LonLat;
  zoom: number;
  pitch: number;
  bearing?: number;
  minZoom?: number;
  maxZoom?: number;
  /** Called if the WebGL context dies, so the caller can swap to the canvas surface. */
  onFatal?: () => void;
}

export const OPENFREEMAP_DARK = "https://tiles.openfreemap.org/styles/dark";
export const MAP_ATTRIBUTION = "© OpenStreetMap contributors · FEMA USA Structures · Town Pack";

const BG = "#070b13";
const GROUND = "#0b1220";
const ROAD_COLORS: Record<string, string> = { service: "#1d2739", residential: "#2b3a54", arterial: "#3f5274", highway: "#b7791f", path: "#334155" };
/** Line width in px at z13 and z18 per road kind. */
const ROAD_W: Record<string, [number, number]> = { path: [0.4, 1.6], service: [0.5, 4], residential: [0.8, 8], arterial: [1.1, 11], highway: [1.6, 15] };

export function webglAvailable(): boolean {
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext("webgl2") ?? c.getContext("webgl"));
  } catch {
    return false;
  }
}

export function preferredRenderer(): "maplibre" | "canvas" {
  const q = new URLSearchParams(location.search).get("renderer");
  if (q === "canvas") return "canvas";
  return webglAvailable() ? "maplibre" : "canvas";
}

function groundPolygon(geo: TownGeo): FeatureCollection<PolygonFeature> {
  const [w, s, e, n] = geo.bbox;
  const pad = 0.01;
  return {
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[w - pad, s - pad], [e + pad, s - pad], [e + pad, n + pad], [w - pad, n + pad], [w - pad, s - pad]]] } }],
  };
}

function zoomWidth(k: number): unknown {
  const at = (i: 0 | 1) => ["match", ["get", "kind"], "highway", ROAD_W.highway![i] * k, "arterial", ROAD_W.arterial![i] * k, "residential", ROAD_W.residential![i] * k, "service", ROAD_W.service![i] * k, ROAD_W.path![i] * k];
  return ["interpolate", ["exponential", 1.6], ["zoom"], 13, at(0), 18, at(1)];
}

function townLayers(withGround: boolean): LayerSpecification[] {
  const notPath = ["!=", ["get", "kind"], "path"];
  const layers: unknown[] = [
    ...(withGround ? [{ id: "jt-ground", type: "fill", source: "jt-ground", paint: { "fill-color": GROUND } }] : []),
    { id: "jt-paths", type: "line", source: "jt-roads", filter: ["==", ["get", "kind"], "path"], paint: { "line-color": ROAD_COLORS.path, "line-width": zoomWidth(1), "line-dasharray": [2, 2] } },
    { id: "jt-highway-glow", type: "line", source: "jt-roads", filter: ["==", ["get", "kind"], "highway"], layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": "#f59e0b", "line-opacity": 0.22, "line-blur": 8, "line-width": zoomWidth(2.6) } },
    { id: "jt-roads-casing", type: "line", source: "jt-roads", filter: notPath, layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": "#03060c", "line-width": zoomWidth(1.35) } },
    {
      id: "jt-roads",
      type: "line",
      source: "jt-roads",
      filter: notPath,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": ["match", ["get", "kind"], "highway", ROAD_COLORS.highway, "arterial", ROAD_COLORS.arterial, "residential", ROAD_COLORS.residential, ROAD_COLORS.service], "line-width": zoomWidth(1) },
    },
    {
      id: "jt-buildings",
      type: "fill-extrusion",
      source: "jt-buildings",
      paint: { "fill-extrusion-color": ["get", "color"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": 0, "fill-extrusion-opacity": 0.92, "fill-extrusion-vertical-gradient": true },
    },
    {
      id: "jt-places",
      type: "fill-extrusion",
      source: "jt-places",
      paint: { "fill-extrusion-color": ["get", "color"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": 0, "fill-extrusion-opacity": 0.97, "fill-extrusion-vertical-gradient": true },
    },
  ];
  return layers as LayerSpecification[];
}

function townSources(geo: TownGeo, places: FeatureCollection<PolygonFeature>): StyleSpecification["sources"] {
  return {
    "jt-ground": { type: "geojson", data: groundPolygon(geo) as never },
    "jt-roads": { type: "geojson", data: geo.roads as never },
    "jt-buildings": { type: "geojson", data: geo.buildings as never },
    "jt-places": { type: "geojson", data: places as never },
  };
}

/** The zero-network dark style: background + Town Pack GeoJSON only (no glyphs, sprites or tiles). */
export function offlineStyle(geo: TownGeo, places: FeatureCollection<PolygonFeature>): StyleSpecification {
  return {
    version: 8,
    name: "Joseph offline dark",
    sources: townSources(geo, places),
    layers: [{ id: "jt-bg", type: "background", paint: { "background-color": BG } }, ...townLayers(true)],
  };
}

// ------------------------------------------------------------------ MapLibre GL

class MapLibreSurface implements MapSurface {
  readonly kind = "maplibre" as const;
  private places: FeatureCollection<PolygonFeature>;
  private online = false;

  constructor(
    readonly container: HTMLElement,
    private readonly map: MlMap,
    private readonly geo: TownGeo,
    places: FeatureCollection<PolygonFeature>,
  ) {
    this.places = places;
  }

  project(lon: number, lat: number): [number, number] {
    const p = this.map.project([lon, lat]);
    return [p.x, p.y];
  }
  unproject(x: number, y: number): [number, number] {
    const ll = this.map.unproject([x, y]);
    return [ll.lng, ll.lat];
  }
  zoom(): number {
    return this.map.getZoom();
  }
  pitch(): number {
    return this.map.getPitch();
  }
  bearing(): number {
    return this.map.getBearing();
  }
  setPitch(pitch: number): void {
    this.map.easeTo({ pitch, duration: 600 });
  }
  flyTo(center: LonLat, zoom?: number): void {
    this.map.easeTo({ center, ...(zoom !== undefined ? { zoom } : {}), duration: 700 });
  }
  jumpTo(center: LonLat, zoom?: number): void {
    this.map.jumpTo({ center, ...(zoom !== undefined ? { zoom } : {}) });
  }
  pick(x: number, y: number): PickedBuilding | null {
    try {
      const layers = ["jt-places", "jt-buildings"].filter((id) => this.map.getLayer(id));
      if (layers.length === 0) return null;
      // Extrusions are queried in 3D, so a tilted roof hits its own building; the nearest comes first.
      const top = this.map.queryRenderedFeatures([x, y], { layers })[0];
      if (!top) return null;
      return { place: top.layer.id === "jt-places" && typeof top.properties?.id === "string" ? top.properties.id : null };
    } catch {
      return null;
    }
  }
  onMove(cb: () => void): void {
    this.map.on("move", cb);
    this.map.on("resize", cb);
  }
  onClick(cb: (x: number, y: number) => void): void {
    this.map.on("click", (e) => cb(e.point.x, e.point.y));
  }
  setPlaces(fc: FeatureCollection<PolygonFeature>): void {
    this.places = fc;
    const src = this.map.getSource("jt-places") as GeoJSONSource | undefined;
    src?.setData(fc as never);
  }
  async setOnlineBasemap(on: boolean): Promise<boolean> {
    if (on === this.online) return true;
    if (!on) {
      this.online = false;
      this.map.setStyle(offlineStyle(this.geo, this.places), { diff: false });
      return true;
    }
    const ok = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        this.map.off("error", onErr);
        window.clearTimeout(timer);
        resolve(v);
      };
      const onErr = () => finish(false);
      const timer = window.setTimeout(() => finish(false), 8000);
      this.map.once("style.load", () => finish(true));
      this.map.on("error", onErr);
      this.map.setStyle(OPENFREEMAP_DARK, {
        diff: false,
        transformStyle: (_prev, next) => ({
          ...next,
          sources: { ...next.sources, ...townSources(this.geo, this.places) },
          layers: [...next.layers.filter((l) => !/building/i.test(l.id)), ...townLayers(false)],
        }),
      });
    });
    if (!ok) {
      this.map.setStyle(offlineStyle(this.geo, this.places), { diff: false });
      this.online = false;
      return false;
    }
    this.online = true;
    return true;
  }
  resize(): void {
    this.map.resize();
  }
  destroy(): void {
    this.map.remove();
  }
}

async function createMapLibre(container: HTMLElement, geo: TownGeo, places: FeatureCollection<PolygonFeature>, opts: SurfaceOptions): Promise<MapSurface> {
  const mod = await import("maplibre-gl");
  await import("maplibre-gl/dist/maplibre-gl.css");
  const maplibregl = mod.default ?? mod;
  const [w, s, e, n] = geo.bbox;
  const map = new maplibregl.Map({
    container,
    style: offlineStyle(geo, places),
    center: opts.center,
    zoom: opts.zoom,
    pitch: opts.pitch,
    bearing: opts.bearing ?? 0,
    minZoom: opts.minZoom ?? 13,
    maxZoom: opts.maxZoom ?? 19.5,
    maxPitch: 65,
    maxBounds: [
      [w - 0.05, s - 0.035],
      [e + 0.05, n + 0.035],
    ],
    attributionControl: false,
    fadeDuration: 0,
    canvasContextAttributes: { antialias: true },
  });
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: MAP_ATTRIBUTION }), "bottom-right");
  map.on("error", (ev) => console.warn("[joseph-map]", ev.error?.message ?? ev));
  const canvas = map.getCanvas();
  canvas.addEventListener("webglcontextlost", (ev) => {
    ev.preventDefault();
    opts.onFatal?.();
  });
  return new MapLibreSurface(container, map, geo, places);
}

// ------------------------------------------------------------------ Canvas 2D fallback

interface DrawBuilding {
  ring: LonLat[];
  color: string;
  h: number;
  lat: number;
  /** Building id for places; null for other buildings. */
  place: string | null;
}

/** One extruded building as drawn: its footprint on screen and how far its roof is lifted (px). */
export interface ExtrudedShape {
  pts: ReadonlyArray<readonly [number, number]>;
  up: number;
}

/**
 * Index of the frontmost extruded shape covering screen point (x, y), testing the lifted roof, every
 * wall and the footprint. `shapes` is in draw order (back to front). -1 if none.
 */
export function pickExtruded(shapes: readonly ExtrudedShape[], x: number, y: number): number {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const { pts, up } = shapes[i]!;
    if (pts.length < 3) continue;
    if (pointInRing(x, y, pts as Array<[number, number]>)) return i;
    if (up <= 0.3) continue;
    const roof = pts.map(([px, py]) => [px, py - up] as [number, number]);
    if (pointInRing(x, y, roof)) return i;
    for (let j = 0; j < pts.length - 1; j++) {
      const [ax, ay] = pts[j]!;
      const [bx, by] = pts[j + 1]!;
      if (pointInRing(x, y, [[ax, ay], [bx, by], [bx, by - up], [ax, ay - up], [ax, ay]])) return i;
    }
  }
  return -1;
}

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.min(255, Math.round(((n >> 16) & 255) * f));
  const g = Math.min(255, Math.round(((n >> 8) & 255) * f));
  const b = Math.min(255, Math.round((n & 255) * f));
  return `rgb(${r},${g},${b})`;
}

/** Projected 2.5D canvas renderer: same streets and extruded footprints, no WebGL needed. */
export class CanvasSurface implements MapSurface {
  readonly kind = "canvas" as const;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private center: LonLat;
  private z: number;
  private p: number;
  private targetP: number;
  private w = 1;
  private h = 1;
  private dpr = 1;
  private moveCbs: Array<() => void> = [];
  private clickCbs: Array<(x: number, y: number) => void> = [];
  private homes: DrawBuilding[];
  private placeList: DrawBuilding[] = [];
  private raf = 0;
  private destroyed = false;
  private readonly attrib: HTMLDivElement;
  private readonly mPerLat = 111_195;
  private readonly mPerLon: number;
  private readonly minZoom: number;
  private readonly maxZoom: number;

  constructor(
    readonly container: HTMLElement,
    private readonly geo: TownGeo,
    places: FeatureCollection<PolygonFeature>,
    opts: SurfaceOptions,
  ) {
    this.center = [...opts.center] as LonLat;
    this.z = opts.zoom;
    this.p = this.targetP = opts.pitch;
    this.minZoom = opts.minZoom ?? 13;
    this.maxZoom = opts.maxZoom ?? 19.5;
    this.mPerLon = this.mPerLat * Math.cos((geo.center[1] * Math.PI) / 180);
    this.canvas = document.createElement("canvas");
    this.canvas.className = "jv-canvas-surface";
    this.canvas.setAttribute("aria-label", "Map of Joseph, Oregon");
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.homes = geo.buildings.features.map((f) => ({ ring: f.geometry.coordinates[0]!, color: String(f.properties.color), h: Number(f.properties.h), lat: f.geometry.coordinates[0]![0]![1], place: null }));
    this.setPlaces(places);
    const attr = document.createElement("div");
    attr.className = "jv-attrib";
    attr.textContent = MAP_ATTRIBUTION;
    container.appendChild(attr);
    this.attrib = attr;
    this.bindInput();
    this.resize();
  }

  private mpp(): number {
    return (78_271.517 * Math.cos((this.center[1] * Math.PI) / 180)) / 2 ** this.z;
  }

  project(lon: number, lat: number): [number, number] {
    const m = this.mpp();
    const dx = ((lon - this.center[0]) * this.mPerLon) / m;
    const dy = ((lat - this.center[1]) * this.mPerLat) / m;
    return [this.w / 2 + dx, this.h / 2 - dy * Math.cos((this.p * Math.PI) / 180)];
  }
  unproject(x: number, y: number): [number, number] {
    const m = this.mpp();
    const dx = (x - this.w / 2) * m;
    const dy = (-(y - this.h / 2) / Math.cos((this.p * Math.PI) / 180)) * m;
    return [this.center[0] + dx / this.mPerLon, this.center[1] + dy / this.mPerLat];
  }
  zoom(): number {
    return this.z;
  }
  pitch(): number {
    return this.p;
  }
  bearing(): number {
    return 0;
  }
  setPitch(pitch: number): void {
    this.targetP = Math.max(0, Math.min(55, pitch));
    const step = () => {
      if (this.destroyed) return;
      const d = this.targetP - this.p;
      this.p = Math.abs(d) < 0.5 ? this.targetP : this.p + d * 0.2;
      this.changed();
      if (this.p !== this.targetP) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  flyTo(center: LonLat, zoom?: number): void {
    const from: LonLat = [...this.center] as LonLat;
    const z0 = this.z;
    const z1 = zoom ?? this.z;
    const t0 = performance.now();
    const step = (now: number) => {
      if (this.destroyed) return;
      const t = Math.min(1, (now - t0) / 600);
      const e = t * (2 - t);
      this.center = [from[0] + (center[0] - from[0]) * e, from[1] + (center[1] - from[1]) * e];
      this.z = z0 + (z1 - z0) * e;
      this.changed();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  jumpTo(center: LonLat, zoom?: number): void {
    this.center = [...center] as LonLat;
    if (zoom !== undefined) this.z = Math.min(this.maxZoom, Math.max(this.minZoom, zoom));
    this.clampCenter();
    this.changed();
  }
  pick(x: number, y: number): PickedBuilding | null {
    const drawn = this.drawOrder();
    const shapes = drawn.map((b) => this.shape(b));
    const i = pickExtruded(shapes, x, y);
    return i < 0 ? null : { place: drawn[i]!.place };
  }
  onMove(cb: () => void): void {
    this.moveCbs.push(cb);
  }
  onClick(cb: (x: number, y: number) => void): void {
    this.clickCbs.push(cb);
  }
  setPlaces(fc: FeatureCollection<PolygonFeature>): void {
    this.placeList = fc.features.map((f) => ({
      ring: f.geometry.coordinates[0]!,
      color: String(f.properties.color),
      h: Number(f.properties.h),
      lat: f.geometry.coordinates[0]![0]![1],
      place: typeof f.properties.id === "string" ? f.properties.id : null,
    }));
    this.changed();
  }
  async setOnlineBasemap(): Promise<boolean> {
    return false;
  }
  resize(): void {
    const rect = this.container.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, rect.width);
    this.h = Math.max(1, rect.height);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.changed();
  }
  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    // Only this surface's own elements: a newer surface may already share the container.
    this.canvas.remove();
    this.attrib.remove();
  }

  private changed(): void {
    for (const cb of this.moveCbs) cb();
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private clampCenter(): void {
    const [w, s, e, n] = this.geo.bbox;
    this.center = [Math.min(e + 0.03, Math.max(w - 0.03, this.center[0])), Math.min(n + 0.02, Math.max(s - 0.02, this.center[1]))];
  }

  private bindInput(): void {
    const c = this.canvas;
    let drag: { x: number; y: number; moved: boolean; id: number } | null = null;
    c.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const m = this.mpp();
      this.center = [this.center[0] - (dx * m) / this.mPerLon, this.center[1] + (dy * m) / Math.cos((this.p * Math.PI) / 180) / this.mPerLat];
      this.clampCenter();
      this.changed();
    });
    c.addEventListener("pointerup", (e) => {
      if (drag && !drag.moved) {
        const r = c.getBoundingClientRect();
        for (const cb of this.clickCbs) cb(e.clientX - r.left, e.clientY - r.top);
      }
      drag = null;
    });
    c.addEventListener("pointercancel", () => (drag = null));
    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const r = c.getBoundingClientRect();
        this.zoomAround(e.clientX - r.left, e.clientY - r.top, -e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0022));
      },
      { passive: false },
    );
    c.addEventListener("dblclick", (e) => {
      const r = c.getBoundingClientRect();
      this.zoomAround(e.clientX - r.left, e.clientY - r.top, 1);
    });
  }

  private zoomAround(x: number, y: number, dz: number): void {
    const before = this.unproject(x, y);
    this.z = Math.min(this.maxZoom, Math.max(this.minZoom, this.z + dz));
    const after = this.unproject(x, y);
    this.center = [this.center[0] + before[0] - after[0], this.center[1] + before[1] - after[1]];
    this.clampCenter();
    this.changed();
  }

  /** Every building, far (north) to near (south): the order they're painted in. */
  private drawOrder(): DrawBuilding[] {
    return [...this.homes, ...this.placeList].sort((a, b) => b.lat - a.lat);
  }

  /** A building's footprint on screen and its roof lift at the current zoom and tilt. */
  private shape(b: DrawBuilding): ExtrudedShape {
    const tilt = Math.sin((this.p * Math.PI) / 180);
    const pts = b.ring.map(([lon, lat]) => this.project(lon, lat));
    return { pts, up: tilt > 0.01 ? (b.h / this.mpp()) * tilt : 0 };
  }

  private draw(): void {
    const { ctx, w, h } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);
    const [bw, bs, be, bn] = this.geo.bbox;
    const corners = [
      this.project(bw - 0.01, bs - 0.01),
      this.project(be + 0.01, bs - 0.01),
      this.project(be + 0.01, bn + 0.01),
      this.project(bw - 0.01, bn + 0.01),
    ];
    ctx.fillStyle = GROUND;
    ctx.beginPath();
    corners.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.fill();

    // Roads: casing pass, then color pass, small to big.
    const t = Math.min(1, Math.max(0, (this.z - 13) / 5));
    const widthOf = (kind: string) => {
      const [a, b] = ROAD_W[kind] ?? ROAD_W.service!;
      return a * (b / a) ** t;
    };
    const order = ["path", "service", "residential", "arterial", "highway"];
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const strokeKind = (kind: string, color: string, width: number, dash: number[] = []) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.beginPath();
      for (const f of this.geo.roads.features) {
        if (f.properties.kind !== kind) continue;
        f.geometry.coordinates.forEach(([lon, lat], i) => {
          const [x, y] = this.project(lon, lat);
          if (i) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        });
      }
      ctx.stroke();
    };
    strokeKind("highway", "rgba(245,158,11,0.18)", widthOf("highway") * 2.6);
    for (const kind of order) if (kind !== "path") strokeKind(kind, "#03060c", widthOf(kind) * 1.35);
    for (const kind of order) strokeKind(kind, ROAD_COLORS[kind]!, widthOf(kind), kind === "path" ? [3, 3] : []);
    ctx.setLineDash([]);

    // Buildings, far (north) to near (south), extruded up-screen when tilted.
    for (const b of this.drawOrder()) {
      const { pts: shapePts, up } = this.shape(b);
      const pts = shapePts as Array<[number, number]>;
      const [x0, y0] = pts[0]!;
      if (x0 < -60 || y0 < -80 || x0 > w + 60 || y0 > h + 80) continue;
      if (up > 0.3) {
        ctx.fillStyle = shade(b.color, 0.62);
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, ay] = pts[i]!;
          const [bx, by] = pts[i + 1]!;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.lineTo(bx, by - up);
          ctx.lineTo(ax, ay - up);
          ctx.closePath();
          ctx.fill();
        }
      }
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y - up) : ctx.moveTo(x, y - up)));
      ctx.closePath();
      ctx.fillStyle = shade(b.color, up > 0.3 ? 1.18 : 1);
      ctx.fill();
      ctx.strokeStyle = shade(b.color, 0.5);
      ctx.lineWidth = 0.6;
      ctx.stroke();
    }
  }
}

/**
 * MapLibre GL when WebGL works (or unless `?renderer=canvas`), else the canvas surface. Any failure
 * creating the GL map also falls back, so the map always renders.
 */
export async function createMapSurface(
  container: HTMLElement,
  geo: TownGeo,
  places: FeatureCollection<PolygonFeature>,
  opts: SurfaceOptions,
  prefer: "maplibre" | "canvas" = preferredRenderer(),
): Promise<MapSurface> {
  if (prefer === "maplibre") {
    try {
      return await createMapLibre(container, geo, places, opts);
    } catch (err) {
      console.warn("[joseph-map] MapLibre GL unavailable, using the canvas renderer:", (err as Error).message);
      container.replaceChildren();
    }
  }
  return new CanvasSurface(container, geo, places, opts);
}
