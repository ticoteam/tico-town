#!/usr/bin/env node
// Builds an offline Town Pack from free public APIs (no keys):
//   OpenStreetMap (Overpass), FEMA USA Structures, Census ACS via Census Reporter,
//   Open-Meteo historical archive, plus hand-entered BLS / Oregon tables.
//
//   pnpm import-town --town joseph-or [--cache-dir <dir>] [--out <file>]
//   (the `pnpm import-town -- --town joseph-or` form works too)
//
// --cache-dir saves raw API responses (one subfolder per town) and reuses them on later runs, so the
// reconciliation can be re-run without hitting the APIs again.
// Requires the kernel to be built (the root script does this): it reuses the
// kernel's hours parser, category catalog, geo helpers and validator.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL_DIST = join(ROOT, "packages/kernel/dist/town");
const USER_AGENT = "TicoTown/0.1 (+https://github.com/ticoteam/tico-town)";

async function loadKernel() {
  try {
    const [hours, catalog, validate, geo, weather] = await Promise.all(
      ["hours", "catalog", "validate", "geo", "weather"].map((m) => import(join(KERNEL_DIST, `${m}.js`))),
    );
    return { ...hours, ...catalog, ...validate, ...geo, ...weather };
  } catch (err) {
    throw new Error(`Kernel dist not found; run \`pnpm --filter @tico-town/kernel build\` first (${err.message})`);
  }
}
const K = await loadKernel();

// ---------------------------------------------------------------------------
// Town configs
// ---------------------------------------------------------------------------

/** Oregon / US tables shared by Oregon towns. Values are rounded public figures. */
const OREGON_ECONOMICS = {
  salesTaxRate: 0, // Oregon has no state or local general sales tax.
  payrollTaxRate: 0.0765, // Employer FICA (Social Security 6.2% + Medicare 1.45%).
  statePayrollRate: 0.0135, // Effective OR employer UI + Paid Leave Oregon share (rounded).
  // Oregon "nonurban counties" minimum wage (BOLI), each step effective July 1.
  minWageSchedule: [
    { effectiveDate: "2022-07-01", hourlyWage: 12.5 },
    { effectiveDate: "2023-07-01", hourlyWage: 13.2 },
    { effectiveDate: "2024-07-01", hourlyWage: 13.7 },
    { effectiveDate: "2025-07-01", hourlyWage: 14.05 },
    { effectiveDate: "2026-07-01", hourlyWage: 14.55 },
  ],
  // BLS OEWS May 2024, Eastern Oregon nonmetropolitan area: median hourly of the typical
  // frontline occupation for each category (rounded to $0.10).
  wagesByCategory: {
    grocery: 16.2, // cashiers / stockers
    restaurant: 16.8, // cooks, servers
    cafe: 16.0,
    brewpub: 16.5,
    lodging: 16.4, // desk clerks, housekeepers
    rv_park: 16.0,
    hardware: 17.5, // retail salespersons, hardware
    lumber: 18.5, // yard workers, counter sales
    fuel: 15.9, // gas station cashiers
    gift_shop: 16.0,
    art_gallery: 17.0,
    apparel: 15.9,
    jewelry: 17.0,
    chocolatier: 16.3, // food batchmakers
    liquor_store: 16.0,
    distillery: 18.0,
    outdoor_outfitter: 17.0,
    guide_service: 20.0, // tour and travel guides
    bike_tours: 18.0,
    real_estate: 24.0,
    health_clinic: 26.0, // medical assistants / nurses blend
    credit_union: 19.5, // tellers
    government: 27.0,
    post_office: 22.0,
    school: 28.0,
    community_center: 18.0,
    fairgrounds: 17.0,
    museum: 18.5,
    arts_center: 18.5,
    visitor_center: 17.0,
  },
  // BLS Consumer Expenditure Survey 2023 shares, regrouped into Tico Town buckets.
  cexBudgetShares: {
    housing: 0.33,
    grocery: 0.08,
    dining: 0.06,
    fuel_auto: 0.13,
    hardware_home: 0.05,
    retail_gifts: 0.05,
    outdoor_rec: 0.05,
    services: 0.12,
    savings_tax: 0.13,
  },
  // Quarterly multipliers vs 2023Q1 (CPI-U food at home, CPI gasoline, PPI construction
  // inputs, CPI household energy) and the quarter-average WSJ prime rate.
  // 2026 values extend the 2025 trend.
  cpiQuarterly: [
    ["2023Q1", 1.0, 1.0, 1.0, 1.0, 0.0767],
    ["2023Q2", 1.006, 1.047, 0.99, 1.01, 0.0808],
    ["2023Q3", 1.01, 1.108, 0.985, 1.02, 0.0842],
    ["2023Q4", 1.012, 1.0, 0.98, 1.025, 0.085],
    ["2024Q1", 1.018, 0.962, 0.985, 1.03, 0.085],
    ["2024Q2", 1.02, 1.055, 0.995, 1.04, 0.085],
    ["2024Q3", 1.022, 0.991, 0.99, 1.05, 0.0843],
    ["2024Q4", 1.025, 0.91, 0.985, 1.055, 0.0783],
    ["2025Q1", 1.034, 0.913, 0.995, 1.065, 0.075],
    ["2025Q2", 1.04, 0.924, 1.01, 1.08, 0.075],
    ["2025Q3", 1.05, 0.918, 1.02, 1.095, 0.0742],
    ["2025Q4", 1.056, 0.889, 1.02, 1.1, 0.07],
    ["2026Q1", 1.062, 0.9, 1.025, 1.11, 0.0675],
    ["2026Q2", 1.068, 0.93, 1.03, 1.12, 0.0675],
    ["2026Q3", 1.073, 0.92, 1.035, 1.13, 0.066],
    ["2026Q4", 1.078, 0.9, 1.04, 1.14, 0.065],
  ].map(([quarter, food, fuel, materials, utilities, primeRate]) => ({ quarter, food, fuel, materials, utilities, primeRate })),
};

const TOWNS = {
  "joseph-or": {
    id: "joseph-or",
    name: "Joseph, Oregon",
    state: "OR",
    stateFips: "41",
    county: "Wallowa",
    censusGeoid: "16000US4137900",
    center: [-117.2296, 45.3543],
    bbox: [-117.243, 45.341, -117.213, 45.366], // [minLon, minLat, maxLon, maxLat]
    startDate: "2023-01-01",
    endDate: "2026-11-30",
    timezone: "America/Los_Angeles",
    // Grid origin for synthesized addresses: N/S split on Wallowa Ave, E/W split on Main St.
    addressOrigin: { nsStreet: "Main Street", ewStreet: "Wallowa Avenue" },
    portals: [
      { kind: "highway_north", ref: "OR 82", side: "north" }, // toward Enterprise
      { kind: "highway_south", ref: "OR 351", side: "south" }, // toward Wallowa Lake
      { kind: "highway_east", ref: "OR 350", side: "east" }, // Imnaha Highway
    ],
    business: {
      aliases: { "Joseph School District 6": "Joseph Charter School" },
      overrides: {
        "Railrider Cycling Joseph Branch": { category: "bike_tours" },
        "Winding Waters Clinic": { category: "health_clinic" },
        "Embers Brewhouse": { category: "brewpub" },
      },
      // Real hours kept in OSM `opening_hours:rubbish`, rewritten in opening_hours syntax.
      hoursFromNotes: {
        "The Sports Corral": "Mo-Sa 08:00-18:00; Su 10:00-16:00",
        "Uptown Art": "Mo-Sa 10:00-17:00; Su 11:00-15:00",
      },
    },
    economics: {
      ...OREGON_ECONOMICS,
      lodgingTaxRate: 0.065, // Wallowa County 5% + Oregon state 1.5% transient lodging tax.
      // Joseph is a summer gateway to Wallowa Lake and the Eagle Cap: July/August peak.
      monthlyTouristMultiplier: [0.45, 0.5, 0.6, 0.7, 0.95, 1.4, 1.9, 1.8, 1.3, 0.85, 0.55, 0.6],
      events: (years) =>
        years.map((y) => {
          // Chief Joseph Days: Wednesday through the last full weekend of July.
          const sunday = lastWeekdayOfMonth(y, 7, 0);
          return { name: "Chief Joseph Days Rodeo", start: shiftDate(sunday, -4), end: sunday, touristMultiplier: 3 };
        }),
    },
  },
  "wallowa-county-or": {
    id: "wallowa-county-or",
    name: "Wallowa County, Oregon",
    state: "OR",
    stateFips: "41",
    county: "Wallowa",
    censusGeoid: "05000US41063",
    center: [-117.279, 45.426], // Enterprise (county seat along OR-82)
    bbox: [-117.56, 45.265, -117.195, 45.585], // Wallowa -> Lostine -> Enterprise -> Joseph -> Wallowa Lake
    startDate: "2023-01-01",
    endDate: "2026-12-05",
    timezone: "America/Los_Angeles",
    addressOrigin: { nsStreet: "Main Street", ewStreet: "Wallowa Avenue" },
    portals: [
      { kind: "highway_north", ref: "OR 82", side: "west" }, // OR-82 toward Elgin & La Grande
      { kind: "highway_south", ref: "OR 351", side: "south" }, // OR-351 toward Wallowa Lake State Park
      { kind: "highway_east", ref: "OR 350", side: "east" }, // OR-350 Imnaha Highway
    ],
    business: {
      aliases: { "Joseph School District 6": "Joseph Charter School" },
      overrides: {
        "Railrider Cycling Joseph Branch": { category: "bike_tours" },
        "Winding Waters Clinic": { category: "health_clinic" },
        "Embers Brewhouse": { category: "brewpub" },
        // Public USFS / State Park forest campgrounds (not private independent businesses):
        "Arrow Forest Camp": { role: "attraction" },
        "Biker/Hiker": { role: "attraction" },
        "Boundary Campground": { role: "attraction" },
        "Hurricane Creek Campground": { role: "attraction" },
        "Williamson Campground": { role: "attraction" },
      },
      hoursFromNotes: {
        "The Sports Corral": "Mo-Sa 08:00-18:00; Su 10:00-16:00",
        "Uptown Art": "Mo-Sa 10:00-17:00; Su 11:00-15:00",
      },
    },
    economics: {
      ...OREGON_ECONOMICS,
      lodgingTaxRate: 0.065,
      // County-wide visitor flow (Joseph + Enterprise + Wallowa Lake State Park + Eagle Cap gateway).
      monthlyTouristMultiplier: [1.1, 1.2, 1.45, 1.8, 2.4, 3.8, 5.2, 4.9, 3.5, 2.1, 1.35, 1.5],
      events: (years) =>
        years.flatMap((y) => {
          const cjdSunday = lastWeekdayOfMonth(y, 7, 0);
          const fairStart = nthWeekdayOfMonth(y, 8, 2, 1); // early-August Wallowa County Fair (Enterprise)
          const alpenStart = lastWeekdayOfMonth(y, 9, 4); // late-September Oregon's Alpenfest (Wallowa Lake / Joseph / Enterprise)
          return [
            { name: "Chief Joseph Days Rodeo", start: shiftDate(cjdSunday, -4), end: cjdSunday, touristMultiplier: 3 },
            { name: "Wallowa County Fair", start: fairStart, end: shiftDate(fairStart, 5), touristMultiplier: 1.9 },
            { name: "Oregon's Alpenfest", start: alpenStart, end: shiftDate(alpenStart, 3), touristMultiplier: 1.75 },
          ];
        }),
    },
  },
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const round = (v, d) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};
const r5 = (v) => round(v, 5);
/** Own-property lookup for maps keyed by OSM strings (so "constructor", "__proto__" etc. miss). */
const own = (obj, key) => (typeof key === "string" && Object.hasOwn(obj, key) ? obj[key] : undefined);
const isoDate = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const shiftDate = (iso, days) => K.addDays(iso, days);
const slugify = (s) =>
  s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
const normName = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** nth (1-based) weekday (0=Sun) of a month. */
function nthWeekdayOfMonth(y, m, weekday, n) {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return isoDate(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
}
function lastWeekdayOfMonth(y, m, weekday) {
  const lastDay = new Date(Date.UTC(y, m, 0));
  const back = (lastDay.getUTCDay() - weekday + 7) % 7;
  return isoDate(y, m, lastDay.getUTCDate() - back);
}

async function fetchJson(url, init = {}, label = url) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    try {
      const res = await fetch(url, {
        ...init,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...init.headers },
        signal: AbortSignal.timeout(180_000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const json = JSON.parse(text);
      if (json?.error) throw new Error(`API error: ${JSON.stringify(json).slice(0, 200)}`);
      return json;
    } catch (err) {
      lastErr = err;
      console.warn(`  ${label}: attempt ${attempt + 1} failed (${err.message})`);
    }
  }
  throw new Error(`${label} failed: ${lastErr?.message}`);
}

/** Reads `name` from the cache dir when present, else runs `load` and saves it. */
async function cached(cacheDir, name, load) {
  const file = cacheDir ? join(cacheDir, name) : null;
  if (file && (await stat(file).catch(() => null))) {
    console.log(`  ${name}: from cache`);
    return JSON.parse(await readFile(file, "utf8"));
  }
  const data = await load();
  if (file) {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(file, JSON.stringify(data));
  }
  return data;
}

// ---------------------------------------------------------------------------
// Fetchers
// ---------------------------------------------------------------------------

function fetchOsm(town) {
  const [w, s, e, n] = town.bbox;
  const bb = `(${s},${w},${n},${e})`;
  const query = `[out:json][timeout:120];
(
  way["highway"]${bb};
  node["name"]["shop"]${bb}; way["name"]["shop"]${bb};
  node["name"]["amenity"]${bb}; way["name"]["amenity"]${bb};
  node["name"]["tourism"]${bb}; way["name"]["tourism"]${bb};
  node["name"]["office"]${bb}; way["name"]["office"]${bb};
  node["name"]["craft"]${bb}; way["name"]["craft"]${bb};
  way["name"]["leisure"]${bb};
  way["name"]["building"]${bb};
);
out body;
>;
out skel qt;`;
  return fetchJson(
    "https://overpass-api.de/api/interpreter",
    { method: "POST", body: new URLSearchParams({ data: query }), headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    "Overpass",
  );
}

async function fetchFema(town) {
  const [w, s, e, n] = town.bbox;
  const url = "https://services2.arcgis.com/FiaPA4ga0iQKduv3/arcgis/rest/services/USA_Structures_View/FeatureServer/0/query";
  const features = [];
  for (let offset = 0; ; offset += 1000) {
    const params = new URLSearchParams({
      where: `STATE_FIPS='${town.stateFips}' AND LONGITUDE >= ${w} AND LONGITUDE <= ${e} AND LATITUDE >= ${s} AND LATITUDE <= ${n}`,
      outFields: "BUILD_ID,OCC_CLS,PRIM_OCC,PROP_ADDR,OUTBLDG,HEIGHT,SQFEET,LONGITUDE,LATITUDE",
      orderByFields: "BUILD_ID",
      f: "geojson",
      resultOffset: String(offset),
      resultRecordCount: "1000",
    });
    const page = await fetchJson(`${url}?${params}`, {}, `FEMA offset ${offset}`);
    features.push(...(page.features ?? []));
    const more = page.exceededTransferLimit ?? page.properties?.exceededTransferLimit;
    if (!more || (page.features ?? []).length === 0) break;
  }
  return { type: "FeatureCollection", features };
}

function fetchCensus(town) {
  const tables = "B01003,B11001,B19013,B25064,B01002,C24050,B08301,B11016,B01001";
  return fetchJson(`https://api.censusreporter.org/1.0/data/show/latest?table_ids=${tables}&geo_ids=${town.censusGeoid}`, {}, "Census Reporter");
}

function fetchWeather(town) {
  const params = new URLSearchParams({
    latitude: String(town.center[1]),
    longitude: String(town.center[0]),
    start_date: town.startDate,
    end_date: town.endDate,
    daily: "temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,weather_code",
    temperature_unit: "fahrenheit",
    timezone: town.timezone,
  });
  return fetchJson(`https://archive-api.open-meteo.com/v1/archive?${params}`, {}, "Open-Meteo");
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Douglas-Peucker over projected points; returns kept indexes (always keeps ends). */
function simplifyIndexes(xy, tolerance) {
  const keep = new Uint8Array(xy.length);
  keep[0] = keep[xy.length - 1] = 1;
  const stack = [[0, xy.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let best = -1;
    let bestD = tolerance;
    for (let i = a + 1; i < b; i++) {
      const d = pointSegmentDistance(xy[i], xy[a], xy[b]).dist;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return [...keep.keys()].filter((i) => keep[i]);
}

function pointSegmentDistance(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  const qx = a[0] + t * dx;
  const qy = a[1] + t * dy;
  return { dist: Math.hypot(p[0] - qx, p[1] - qy), t, cross: dx * (p[1] - a[1]) - dy * (p[0] - a[0]) };
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polylineMeters(coords) {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += K.haversineMeters(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
  return m;
}

// ---------------------------------------------------------------------------
// Roads
// ---------------------------------------------------------------------------

const ROAD_CLASSES = {
  trunk: ["highway", 15.6],
  primary: ["highway", 15.6],
  secondary: ["highway", 15.6],
  trunk_link: ["highway", 11.2],
  primary_link: ["highway", 11.2],
  secondary_link: ["highway", 11.2],
  tertiary: ["arterial", 13.4],
  tertiary_link: ["arterial", 11.2],
  residential: ["residential", 11.2],
  unclassified: ["residential", 11.2],
  living_street: ["residential", 6.7],
  road: ["residential", 11.2],
  service: ["service", 6.7],
  track: ["service", 6.7],
  footway: ["path", 1.35],
  path: ["path", 1.35],
  cycleway: ["path", 1.35],
  pedestrian: ["path", 1.35],
  steps: ["path", 1.0],
  bridleway: ["path", 1.35],
};

/**
 * Largest strongly connected node set of a directed street graph given as
 * `[from, to, oneway]` triples (two-way streets link both directions).
 */
function largestStronglyConnected(links) {
  const fwd = new Map();
  const back = new Map();
  const add = (map, a, b) => {
    if (!map.has(a)) map.set(a, []);
    map.get(a).push(b);
  };
  for (const [a, b, oneway] of links) {
    add(fwd, a, b);
    add(back, b, a);
    if (!oneway) {
      add(fwd, b, a);
      add(back, a, b);
    }
  }
  const reach = (map, start) => {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length) {
      for (const v of map.get(stack.pop()) ?? []) {
        if (!seen.has(v)) {
          seen.add(v);
          stack.push(v);
        }
      }
    }
    return seen;
  };
  let best = new Set();
  const assigned = new Set();
  for (const key of [...new Set([...fwd.keys(), ...back.keys()])].sort()) {
    if (assigned.has(key)) continue;
    const into = reach(back, key);
    const scc = new Set([...reach(fwd, key)].filter((k) => into.has(k)));
    for (const k of scc) assigned.add(k);
    if (scc.size > best.size) best = scc;
  }
  return best;
}

/**
 * Clips OSM highway ways to the bbox, splits them into a street graph at
 * intersections, keeps the largest drivable component (plus walkways attached
 * to it), simplifies geometry and tags the highway portals.
 */
function buildRoads(town, osm, project) {
  const [minLon, minLat, maxLon, maxLat] = town.bbox;
  const nodeById = new Map();
  for (const el of osm.elements) if (el.type === "node") nodeById.set(el.id, el);
  const inside = (p) => p.lon >= minLon && p.lon <= maxLon && p.lat >= minLat && p.lat <= maxLat;

  // Point where segment a(in) -> b(out) leaves the box, and which side it crosses.
  const exitPoint = (a, b) => {
    let best = { t: 1, side: null };
    const tryEdge = (t, side) => {
      if (t >= 0 && t <= best.t) best = { t, side };
    };
    if (b.lat > maxLat) tryEdge((maxLat - a.lat) / (b.lat - a.lat), "north");
    if (b.lat < minLat) tryEdge((minLat - a.lat) / (b.lat - a.lat), "south");
    if (b.lon > maxLon) tryEdge((maxLon - a.lon) / (b.lon - a.lon), "east");
    if (b.lon < minLon) tryEdge((minLon - a.lon) / (b.lon - a.lon), "west");
    const lon = a.lon + best.t * (b.lon - a.lon);
    const lat = a.lat + best.t * (b.lat - a.lat);
    return { key: `x${r5(lon)},${r5(lat)}`, lon, lat, side: best.side };
  };

  // 1) Clip each way into in-box pieces of points.
  const pieces = [];
  for (const way of osm.elements) {
    if (way.type !== "way" || !way.tags?.highway) continue;
    const firstPiece = pieces.length;
    const cls = own(ROAD_CLASSES, way.tags.highway);
    if (!cls || way.tags.service === "parking_aisle" || way.tags.area === "yes") continue;
    const pts = way.nodes.map((id) => nodeById.get(id)).filter(Boolean).map((n) => ({ key: `n${n.id}`, lon: n.lon, lat: n.lat }));
    let current = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const prev = pts[i - 1];
      if (inside(p)) {
        if (prev && !inside(prev)) current.push(exitPoint(p, prev));
        current.push(p);
      } else if (prev && inside(prev)) {
        current.push(exitPoint(prev, p));
        pieces.push(current);
        current = [];
      }
    }
    if (current.length) pieces.push(current);
    for (let i = firstPiece; i < pieces.length; i++) pieces[i].way = way;
  }
  const validPieces = pieces.filter((p) => p.length >= 2);

  // 2) Graph nodes: piece ends, shared points, and loop breakers.
  const useCount = new Map();
  const point = new Map();
  for (const piece of validPieces) {
    for (const p of piece) {
      useCount.set(p.key, (useCount.get(p.key) ?? 0) + 1);
      if (!point.has(p.key)) point.set(p.key, p);
      else if (p.side) point.get(p.key).side ??= p.side;
    }
  }
  const isGraphNode = new Set();
  for (const piece of validPieces) {
    isGraphNode.add(piece[0].key);
    isGraphNode.add(piece.at(-1).key);
  }
  for (const [key, count] of useCount) if (count > 1) isGraphNode.add(key);
  const breakLoops = () => {
    let changed = false;
    for (const piece of validPieces) {
      let last = 0;
      for (let i = 1; i < piece.length; i++) {
        if (!isGraphNode.has(piece[i].key)) continue;
        if (piece[i].key === piece[last].key && i - last >= 2) {
          isGraphNode.add(piece[(last + i) >> 1].key);
          changed = true;
        }
        last = i;
      }
    }
    return changed;
  };
  while (breakLoops());

  // 3) Split pieces into edges.
  const rawEdges = [];
  for (const piece of validPieces) {
    const [kind, speedMps] = own(ROAD_CLASSES, piece.way.tags.highway);
    const name = piece.way.tags.name ?? piece.way.tags.ref ?? "";
    const oneway = piece.way.tags.oneway === "yes" || piece.way.tags.oneway === "-1";
    const reverse = piece.way.tags.oneway === "-1";
    let start = 0;
    for (let i = 1; i < piece.length; i++) {
      if (!isGraphNode.has(piece[i].key)) continue;
      const seg = piece.slice(start, i + 1);
      start = i;
      if (seg[0].key === seg.at(-1).key) continue;
      const ordered = reverse ? [...seg].reverse() : seg;
      rawEdges.push({ seg: ordered, name, kind, speedMps, oneway, ref: piece.way.tags.ref ?? "" });
    }
  }

  // 4) Largest drivable component, plus walkways attached to it.
  const adjacency = new Map();
  const link = (a, b, drivable) => {
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!adjacency.has(x)) adjacency.set(x, []);
      adjacency.get(x).push([y, drivable]);
    }
  };
  for (const e of rawEdges) link(e.seg[0].key, e.seg.at(-1).key, e.kind !== "path");
  const flood = (starts, drivableOnly) => {
    const seen = new Set(starts);
    const stack = [...starts];
    while (stack.length) {
      for (const [v, drivable] of adjacency.get(stack.pop()) ?? []) {
        if ((drivable || !drivableOnly) && !seen.has(v)) {
          seen.add(v);
          stack.push(v);
        }
      }
    }
    return seen;
  };
  let bestComponent = new Set();
  const assigned = new Set();
  for (const key of [...adjacency.keys()].sort()) {
    if (assigned.has(key) || !(adjacency.get(key) ?? []).some(([, d]) => d)) continue;
    const comp = flood([key], true);
    for (const k of comp) assigned.add(k);
    if (comp.size > bestComponent.size) bestComponent = comp;
  }
  const keptKeys = flood([...bestComponent], false);
  const keptEdges = rawEdges.filter((e) => keptKeys.has(e.seg[0].key));
  // Drive core: the largest strongly connected set of that component when one-way streets are
  // respected. Portals (and every snapped building) sit on it, so each can drive to and from all.
  const coreKeys = largestStronglyConnected(
    keptEdges.filter((e) => e.kind !== "path").map((e) => [e.seg[0].key, e.seg.at(-1).key, e.oneway]),
  );

  // 5) Dense, deterministic node ids (north to south, then west to east).
  const nodeKeys = [...keptKeys].sort((a, b) => {
    const pa = point.get(a);
    const pb = point.get(b);
    return r5(pb.lat) - r5(pa.lat) || r5(pa.lon) - r5(pb.lon) || (a < b ? -1 : 1);
  });
  const idOf = new Map(nodeKeys.map((k, i) => [k, i]));
  const nodes = nodeKeys.map((k, id) => ({ id, lon: r5(point.get(k).lon), lat: r5(point.get(k).lat) }));

  // 6) Portals: where the configured highway crosses the configured bbox side.
  const [cx, cy] = project(town.center[0], town.center[1]);
  for (const portal of town.portals) {
    const candidates = keptEdges
      .filter((e) => e.ref.split(";").map((r) => r.trim()).includes(portal.ref))
      .flatMap((e) => [e.seg[0], e.seg.at(-1)])
      .filter((p) => coreKeys.has(p.key));
    if (candidates.length === 0) throw new Error(`No kept road with ref ${portal.ref} for ${portal.kind}`);
    const onSide = candidates.filter((p) => point.get(p.key).side === portal.side);
    const score = (p) => {
      const [x, y] = project(p.lon, p.lat);
      const dir = { north: [0, 1], south: [0, -1], east: [1, 0], west: [-1, 0] }[portal.side];
      return (x - cx) * dir[0] + (y - cy) * dir[1];
    };
    const pool = onSide.length ? onSide : candidates;
    const chosen = pool.reduce((best, p) => (score(p) > score(best) ? p : best));
    if (!onSide.length) console.warn(`  portal ${portal.kind}: ${portal.ref} does not cross the ${portal.side} edge; using its farthest node`);
    const node = nodes[idOf.get(chosen.key)];
    if (node.portal) throw new Error(`Node ${node.id} assigned to two portals`);
    node.portal = portal.kind;
  }

  // 7) Edges with simplified intermediate geometry; drop exact duplicates (same direction,
  //    same street, same shape). Lengths never undercut the stored geometry or the chord
  //    between the stored (rounded) endpoints, so A*'s straight-line heuristic stays admissible.
  const seenEdge = new Set();
  const edges = [];
  for (const e of keptEdges) {
    const from = idOf.get(e.seg[0].key);
    const to = idOf.get(e.seg.at(-1).key);
    const coords = e.seg.map((p) => [p.lon, p.lat]);
    const keep = simplifyIndexes(coords.map(([lon, lat]) => project(lon, lat)), 1.5);
    const mid = [];
    for (const i of keep.slice(1, -1)) {
      const c = [r5(coords[i][0]), r5(coords[i][1])];
      const prev = mid.at(-1) ?? [nodes[from].lon, nodes[from].lat];
      if (c[0] !== prev[0] || c[1] !== prev[1]) mid.push(c);
    }
    const stored = [[nodes[from].lon, nodes[from].lat], ...mid, [nodes[to].lon, nodes[to].lat]];
    // Two-way edges are the same street whichever end the OSM way started at; one-way edges are not.
    const forward = e.oneway || from <= to;
    const shape = (forward ? stored : [...stored].reverse()).map(([lon, lat]) => `${lon},${lat}`).join(";");
    const dupKey = `${e.oneway ? "1" : "2"}|${e.name}|${e.kind}|${shape}`;
    if (seenEdge.has(dupKey)) continue;
    seenEdge.add(dupKey);
    const meters = Math.max(0.1, Math.ceil(Math.max(polylineMeters(coords), polylineMeters(stored)) * 10) / 10);
    const edge = { from, to, meters, name: e.name, kind: e.kind, speedMps: e.speedMps };
    if (e.oneway) edge.oneway = true;
    if (mid.length) edge.coords = mid;
    edges.push(edge);
  }
  edges.sort((a, b) => a.from - b.from || a.to - b.to || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { nodes, edges };
}

/** Projected polyline per drivable edge, for snapping and street lookups. */
function edgeGeometries(roads, project) {
  const core = driveCoreIds(roads);
  return roads.edges.map((edge, index) => {
    const lonlat = [[roads.nodes[edge.from].lon, roads.nodes[edge.from].lat], ...(edge.coords ?? []), [roads.nodes[edge.to].lon, roads.nodes[edge.to].lat]];
    return { index, edge, xy: lonlat.map(([lon, lat]) => project(lon, lat)), fromOnCore: core.has(edge.from), toOnCore: core.has(edge.to) };
  });
}

/** Node ids that can drive to and from the portals (one-way aware), as `validateTownPack` requires. */
function driveCoreIds(roads) {
  const portal = roads.nodes.find((n) => n.portal);
  if (!portal) throw new Error("Road graph has no portal");
  const links = roads.edges.filter((e) => e.kind !== "path").map((e) => [e.from, e.to, e.oneway === true]);
  const core = largestStronglyConnected(links);
  if (!core.has(portal.id)) throw new Error(`Portal node ${portal.id} is not on the largest drive core`);
  return core;
}

/** Closest edge to a projected point: {geom, dist, along (meters from `from`), cross sign}. */
function nearestEdge(geoms, p, filter) {
  let best = null;
  for (const g of geoms) {
    if (!filter(g.edge, g)) continue;
    let along = 0;
    for (let i = 1; i < g.xy.length; i++) {
      const seg = pointSegmentDistance(p, g.xy[i - 1], g.xy[i]);
      const segLen = Math.hypot(g.xy[i][0] - g.xy[i - 1][0], g.xy[i][1] - g.xy[i - 1][1]);
      if (!best || seg.dist < best.dist) best = { geom: g, dist: seg.dist, along: along + seg.t * segLen, cross: seg.cross };
      along += segLen;
    }
  }
  return best;
}

/** Nearest end of the nearest drivable edge that touches the drive core, preferring an end on the core. */
function snapToRoad(geoms, p) {
  const hit = nearestEdge(geoms, p, (e, g) => e.kind !== "path" && (g.fromOnCore || g.toOnCore));
  const { edge, fromOnCore, toOnCore } = hit.geom;
  if (!fromOnCore) return edge.to;
  if (!toOnCore) return edge.from;
  const total = hit.geom.xy.reduce((m, q, i, arr) => (i ? m + Math.hypot(q[0] - arr[i - 1][0], q[1] - arr[i - 1][1]) : 0), 0);
  return hit.along <= total / 2 ? edge.from : edge.to;
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const DIRECTION_WORDS = { N: "North", S: "South", E: "East", W: "West", NE: "Northeast", NW: "Northwest", SE: "Southeast", SW: "Southwest" };

function normalizeStreet(street) {
  return street.replace(/^(N|S|E|W|NE|NW|SE|SW)\.?\s+/, (_, d) => `${DIRECTION_WORDS[d]} `).replace(/\s+/g, " ").trim();
}

/** Builds an address synthesizer on a 100-per-block grid calibrated from real OSM addresses. */
function makeAddressBook(town, roads, geoms, project, knownAddresses) {
  const named = (e) => e.kind !== "path" && e.name !== "";
  // Origin = intersection of the two grid axes, else the configured center.
  const touches = (word) => {
    const set = new Set();
    for (const e of roads.edges) if (e.name.includes(word)) set.add(e.from).add(e.to);
    return set;
  };
  const ns = touches(town.addressOrigin.nsStreet);
  const ew = touches(town.addressOrigin.ewStreet);
  const originNode = [...ns].find((id) => ew.has(id));
  const origin = originNode !== undefined ? project(roads.nodes[originNode].lon, roads.nodes[originNode].lat) : project(...town.center);

  const axisOffset = (geom, p) => {
    const [a, b] = [geom.xy[0], geom.xy.at(-1)];
    const northSouth = Math.abs(b[1] - a[1]) >= Math.abs(b[0] - a[0]);
    return Math.abs(northSouth ? p[1] - origin[1] : p[0] - origin[0]);
  };

  // Block length: median meters per 100 house numbers among real addresses.
  const samples = [];
  for (const { number, p } of knownAddresses) {
    if (number < 100) continue;
    const hit = nearestEdge(geoms, p, named);
    if (hit) samples.push(axisOffset(hit.geom, p) / (number / 100));
  }
  samples.sort((a, b) => a - b);
  const blockM = samples.length >= 3 ? samples[samples.length >> 1] : 100;

  const used = new Set();
  return {
    blockM,
    origin,
    synthesize(p) {
      const hit = nearestEdge(geoms, p, named);
      const offset = axisOffset(hit.geom, p);
      const block = Math.floor(offset / blockM);
      const within = Math.min(48, Math.floor(((offset % blockM) / blockM) * 49));
      const parity = hit.cross > 0 ? 1 : 0;
      let number = block * 100 + within * 2 + parity + (block === 0 && within === 0 ? 2 : 0);
      let address = `${number} ${hit.geom.edge.name}`;
      for (let tries = 0; used.has(address) && tries < 24; tries++) {
        number += 2;
        address = `${number} ${hit.geom.edge.name}`;
      }
      used.add(address);
      return address;
    },
  };
}

// ---------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------

function occupancyOf(occCls, primOcc) {
  if (occCls === "Residential") return primOcc === "Nursing Home" ? "civic" : "residential";
  if (occCls === "Commercial") return "commercial";
  if (occCls === "Industrial") return "industrial";
  if (occCls === "Agriculture") return "agriculture";
  if (["Education", "Government", "Assembly"].includes(occCls)) return "civic";
  return "other";
}

function heightFor(occupancy, primOcc, sqFeet) {
  if (occupancy === "residential") return primOcc === "Manufactured Home" ? 4 : sqFeet > 2200 ? 7 : 5;
  return { commercial: 6, industrial: 7.5, civic: sqFeet > 10_000 ? 9 : 6, agriculture: 6, other: 4 }[occupancy];
}

function dwellingUnits(occupancy, primOcc, sqFeet, outbuilding) {
  if (occupancy !== "residential" || outbuilding || sqFeet < 350) return 0;
  if (primOcc === "Multi - Family Dwelling") return Math.max(2, Math.min(8, Math.round(sqFeet / 900)));
  return 1;
}

function buildBuildings(fema, project, geoms) {
  return fema.features
    .filter((f) => f.geometry?.type === "Polygon")
    .map((f) => {
      const p = f.properties;
      const ring = f.geometry.coordinates[0];
      const open = ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1] ? ring.slice(0, -1) : ring;
      const keep = simplifyIndexes([...open, open[0]].map(([lon, lat]) => project(lon, lat)), 0.6).filter((i) => i < open.length);
      const polygon = [];
      for (const i of keep) {
        const c = [r5(open[i][0]), r5(open[i][1])];
        const prev = polygon.at(-1);
        if (!prev || prev[0] !== c[0] || prev[1] !== c[1]) polygon.push(c);
      }
      if (polygon.length > 1 && polygon[0][0] === polygon.at(-1)[0] && polygon[0][1] === polygon.at(-1)[1]) polygon.pop();
      const lon = r5(p.LONGITUDE);
      const lat = r5(p.LATITUDE);
      const occupancy = occupancyOf(p.OCC_CLS, p.PRIM_OCC);
      const sqFeet = Math.round(p.SQFEET > 0 ? p.SQFEET : 0) || 400;
      const outbuilding = String(p.OUTBLDG ?? "").toLowerCase() === "yes";
      return {
        id: `b${p.BUILD_ID}`,
        lon,
        lat,
        polygon: polygon.length >= 3 ? polygon : open.map(([x, y]) => [r5(x), r5(y)]),
        occupancy,
        primaryOcc: p.PRIM_OCC ?? "Unclassified",
        sqFeet,
        heightM: p.HEIGHT > 0 ? round(p.HEIGHT, 1) : heightFor(occupancy, p.PRIM_OCC, sqFeet),
        address: p.PROP_ADDR ? String(p.PROP_ADDR).trim() : "",
        roadNodeId: snapToRoad(geoms, project(lon, lat)),
        units: dwellingUnits(occupancy, p.PRIM_OCC, sqFeet, outbuilding),
        _ring: open,
      };
    })
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

// ---------------------------------------------------------------------------
// Businesses
// ---------------------------------------------------------------------------

const AMENITY_CATEGORY = {
  restaurant: "restaurant",
  fast_food: "restaurant",
  ice_cream: "restaurant",
  cafe: "cafe",
  bar: "brewpub",
  pub: "brewpub",
  fuel: "fuel",
  bank: "credit_union",
  post_office: "post_office",
  school: "school",
  community_centre: "community_center",
  arts_centre: "arts_center",
  clinic: "health_clinic",
  doctors: "health_clinic",
  townhall: "government",
};
const SHOP_CATEGORY = {
  supermarket: "grocery",
  convenience: "grocery",
  grocery: "grocery",
  doityourself: "lumber",
  hardware: "hardware",
  gift: "gift_shop",
  souvenir: "gift_shop",
  art: "art_gallery",
  craft: "art_gallery",
  clothes: "apparel",
  boutique: "apparel",
  shoes: "apparel",
  jewelry: "jewelry",
  chocolate: "chocolatier",
  confectionery: "chocolatier",
  alcohol: "liquor_store",
  wine: "liquor_store",
  outdoor: "outdoor_outfitter",
  sports: "outdoor_outfitter",
  fishing: "outdoor_outfitter",
  bicycle: "outdoor_outfitter",
};
const TOURISM_CATEGORY = {
  motel: "lodging",
  hotel: "lodging",
  guest_house: "lodging",
  hostel: "lodging",
  caravan_site: "rv_park",
  camp_site: "rv_park",
  gallery: "art_gallery",
  museum: "museum",
  information: "visitor_center",
};
const OFFICE_CATEGORY = {
  government: "government",
  estate_agent: "real_estate",
  guide: "guide_service",
  educational_institution: "school",
};
const NOT_BUSINESS = ["historic", "power", "waterway", "place", "natural", "highway", "man_made"];

/** Closed-down places: vacant shops and lifecycle-prefixed tags (`disused:shop`, `abandoned:amenity`, ...). */
function isDefunct(tags) {
  return tags.shop === "vacant" || Object.keys(tags).some((k) => /^(disused|abandoned|demolished|razed|was|removed):/.test(k));
}

function categorize(tags, name) {
  if (isDefunct(tags) || NOT_BUSINESS.some((k) => tags[k]) || tags.tourism === "artwork") return null;
  const amenity = own(AMENITY_CATEGORY, tags.amenity);
  if (amenity) {
    const cat = amenity;
    if (cat === "restaurant") return /caf[eé]/i.test(name) ? "cafe" : /brew/i.test(name) ? "brewpub" : "restaurant";
    return cat;
  }
  if (tags.shop) return own(SHOP_CATEGORY, tags.shop) ?? "gift_shop";
  const tourism = own(TOURISM_CATEGORY, tags.tourism);
  if (tourism) {
    if (tags.tourism === "information" && !tags.building && tags.information !== "office") return null;
    return tourism;
  }
  if (tags.office) return own(OFFICE_CATEGORY, tags.office) ?? null;
  if (tags.craft && /distillery|brewery|winery/.test(tags.craft)) return "distillery";
  if ((tags.leisure === "recreation_ground" || tags.leisure === "fairground") && /fair/i.test(name)) return "fairgrounds";
  return null;
}

function osmAddress(tags) {
  if (!tags["addr:housenumber"] || !tags["addr:street"]) return null;
  return `${tags["addr:housenumber"]} ${normalizeStreet(tags["addr:street"])}`;
}

const MATCH_RADIUS_M = 15;
const OSM_NODE_FOOTPRINT_M = 8;

/** A footprint for a place FEMA does not map: its OSM outline, or a small square around the node. */
function osmFootprint(biz, project, geoms) {
  const [kind, osmId] = biz.osm.split("/");
  const [x, y] = project(biz.lon, biz.lat);
  const mPerDegLat = 111_320;
  const mPerDegLon = mPerDegLat * Math.cos((biz.lat * Math.PI) / 180);
  const half = OSM_NODE_FOOTPRINT_M / 2;
  const ring =
    biz.ring && biz.ring.length >= 3
      ? biz.ring
      : [
          [-half, -half],
          [half, -half],
          [half, half],
          [-half, half],
        ].map(([dx, dy]) => [biz.lon + dx / mPerDegLon, biz.lat + dy / mPerDegLat]);
  const polygon = ring.map(([lon, lat]) => [r5(lon), r5(lat)]);
  const xy = ring.map(([lon, lat]) => project(lon, lat));
  let twice = 0;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) twice += xy[j][0] * xy[i][1] - xy[i][0] * xy[j][1];
  const sqFeet = Math.max(50, Math.round((Math.abs(twice) / 2) * 10.7639));
  const levels = Number(biz.tags["building:levels"]);
  return {
    id: `osm-${kind[0]}${osmId}`,
    lon: r5(biz.lon),
    lat: r5(biz.lat),
    polygon,
    occupancy: "commercial",
    primaryOcc: "OSM footprint",
    sqFeet,
    heightM: levels > 0 ? round(levels * 3.5, 1) : 3.5,
    address: "",
    roadNodeId: snapToRoad(geoms, [x, y]),
    units: 0,
    _ring: ring,
  };
}

function buildBusinesses(town, osm, buildings, project, geoms) {
  const nodeById = new Map();
  for (const el of osm.elements) if (el.type === "node") nodeById.set(el.id, el);
  const { aliases, overrides, hoursFromNotes } = town.business;

  // Collect candidates and merge duplicates (node + building way, aliases).
  const byKey = new Map();
  for (const el of osm.elements) {
    if (!el.tags?.name || (el.type !== "node" && el.type !== "way") || el.tags.highway) continue;
    const name = own(aliases, el.tags.name) ?? el.tags.name;
    const override = own(overrides, name);
    const category = override?.category ?? categorize(el.tags, name);
    if (!category) continue;
    let lon = el.lon;
    let lat = el.lat;
    let ring = null;
    if (el.type === "way") {
      ring = el.nodes.map((id) => nodeById.get(id)).filter(Boolean).map((n) => [n.lon, n.lat]);
      if (ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1]) ring = ring.slice(0, -1);
      if (ring.length === 0) continue;
      lon = ring.reduce((s, c) => s + c[0], 0) / ring.length;
      lat = ring.reduce((s, c) => s + c[1], 0) / ring.length;
    }
    const key = normName(name);
    const existing = byKey.get(key);
    const candidate = { name, category, tags: { ...el.tags }, lon, lat, ring, osm: `${el.type}/${el.id}` };
    if (!existing) byKey.set(key, candidate);
    else {
      // Prefer the mapped building footprint for location; fill missing tags from the other.
      const primary = existing.ring && !candidate.ring ? existing : candidate.ring && !existing.ring ? candidate : existing;
      const other = primary === existing ? candidate : existing;
      primary.tags = { ...other.tags, ...primary.tags };
      byKey.set(key, primary);
    }
  }

  // Host each in a building: the footprint containing it, else a FEMA building inside its
  // own mapped outline, else one within MATCH_RADIUS_M. Non-residential buildings win ties so a
  // kiosk or booth never takes over a neighbouring house; with no match the place gets its own
  // footprint (its OSM outline, or a small square around the node).
  const centroids = buildings.map((b) => project(b.lon, b.lat));
  const hosted = new Map();
  const result = [];
  const added = [];
  const byPreference = (a, b) => Number(a.occupancy === "residential") - Number(b.occupancy === "residential") || b.sqFeet - a.sqFeet;
  for (const biz of [...byKey.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = project(biz.lon, biz.lat);
    let building = buildings.filter((b) => b._ring && pointInRing(biz.lon, biz.lat, b._ring)).sort(byPreference)[0];
    if (!building && biz.ring && biz.ring.length >= 3) {
      building = buildings.filter((b) => b._ring && pointInRing(b.lon, b.lat, biz.ring)).sort(byPreference)[0];
    }
    if (!building) {
      const near = buildings
        .map((b, i) => ({ b, d: Math.hypot(centroids[i][0] - p[0], centroids[i][1] - p[1]) }))
        .filter(({ d }) => d <= MATCH_RADIUS_M)
        .sort((x, y) => byPreference(x.b, y.b) || x.d - y.d);
      building = near[0]?.b;
    }
    if (!building) {
      building = osmFootprint(biz, project, geoms);
      added.push(building);
    }
    hosted.set(building.id, [...(hosted.get(building.id) ?? []), biz]);
    result.push({ biz, building });
  }
  buildings.push(...added);

  const profiles = K.TOWN_CATEGORY_PROFILES;
  const businesses = result.map(({ biz, building }) => {
    const profile = profiles[biz.category];
    const role = own(overrides, biz.name)?.role ?? profile.role;
    const raw = biz.tags.opening_hours ?? own(hoursFromNotes, biz.name);
    const parsed = raw ? K.parseOpeningHours(raw) : null;
    if (raw && !parsed) console.warn(`  ${biz.name}: could not parse opening_hours "${raw}"; using ${biz.category} default`);
    const schedule = parsed ?? K.defaultHoursForCategory(biz.category);
    const rooms = Number(biz.tags.rooms);
    const staff = biz.category === "lodging" && rooms > 0 ? Math.max(2, Math.ceil(rooms / 4)) : profile.staff;
    const rent = K.baseMonthlyRentFor(biz.category, building.sqFeet / hosted.get(building.id).length);
    const out = {
      id: slugify(biz.name),
      name: biz.name,
      category: biz.category,
      ticoEligible: role === "independent",
      role,
      buildingId: building.id,
      lon: r5(biz.lon),
      lat: r5(biz.lat),
      roadNodeId: building.roadNodeId,
      address: osmAddress(biz.tags) ?? "",
      schedule,
      typicalStaff: staff,
      baseMonthlyRent: rent,
    };
    if (raw) out.openingHoursRaw = raw;
    if (schedule.months && schedule.months.length < 12) out.seasonalOnly = true;
    return { out, building };
  });

  // Business buildings stop counting as homes.
  for (const { out, building } of businesses) {
    building.units = 0;
    if (building.occupancy === "residential" || building.occupancy === "other" || building.primaryOcc === "OSM footprint") {
      building.occupancy = out.role === "independent" || out.role === "credit_union" ? "commercial" : "civic";
    }
  }
  return businesses.map(({ out }) => out).sort((a, b) => (a.id < b.id ? -1 : 1));
}

// ---------------------------------------------------------------------------
// Demographics, weather, economics
// ---------------------------------------------------------------------------

/** Release label such as "ACS 2024 5-year"; Census Reporter names already start with "ACS ". */
function acsRelease(census) {
  const name = String(census.release?.name ?? "5-year").trim();
  return /^ACS\b/i.test(name) ? name : `ACS ${name}`;
}

function buildDemographics(town, census) {
  const data = census.data?.[town.censusGeoid];
  if (!data) throw new Error(`Census response has no ${town.censusGeoid}`);
  const v = (table, col) => {
    const value = data[table]?.estimate?.[`${table}${String(col).padStart(3, "0")}`];
    if (typeof value !== "number") throw new Error(`Census ${table} column ${col} missing`);
    return value;
  };
  // B01001: male columns 3-25, female columns 27-49 (same order, +24).
  const ages = (cols) => cols.reduce((s, c) => s + v("B01001", c) + v("B01001", c + 24), 0);
  const ageBrackets = {
    "0-4": ages([3]),
    "5-17": ages([4, 5, 6]),
    "18-24": ages([7, 8, 9, 10]),
    "25-34": ages([11, 12]),
    "35-44": ages([13, 14]),
    "45-54": ages([15, 16]),
    "55-64": ages([17, 18, 19]),
    "65-74": ages([20, 21, 22]),
    "75-84": ages([23, 24]),
    "85+": ages([25]),
  };
  const households = v("B11001", 1);
  const sizes = {
    1: v("B11016", 10),
    2: v("B11016", 3) + v("B11016", 11),
    3: v("B11016", 4) + v("B11016", 12),
    4: v("B11016", 5) + v("B11016", 13),
    5: v("B11016", 6) + v("B11016", 14),
    6: v("B11016", 7) + v("B11016", 15),
    "7+": v("B11016", 8) + v("B11016", 16),
  };
  const householdSizeShares = Object.fromEntries(Object.entries(sizes).map(([k, n]) => [k, round(n / households, 4)]));
  const industries = [
    "agriculture_mining",
    "construction",
    "manufacturing",
    "wholesale",
    "retail",
    "transport_utilities",
    "information",
    "finance_real_estate",
    "professional_admin",
    "education_health",
    "arts_food_lodging",
    "other_services",
    "public_administration",
  ];
  return {
    source: `US Census ${acsRelease(census)} (${census.release?.years ?? ""}) for ${town.censusGeoid}`,
    population: v("B01003", 1),
    households,
    medianIncome: v("B19013", 1),
    medianRent: v("B25064", 1),
    medianAge: v("B01002", 1),
    employed: v("C24050", 1),
    workFromHome: v("B08301", 21),
    ageBrackets,
    householdSizeShares,
    industryCounts: Object.fromEntries(industries.map((name, i) => [name, v("C24050", i + 2)])),
  };
}

function buildWeather(town, meteo) {
  const d = meteo.daily;
  const rows = d.time.map((date, i) => {
    const values = [d.temperature_2m_max[i], d.temperature_2m_min[i], d.precipitation_sum[i], d.snowfall_sum[i], d.weather_code[i]];
    if (values.some((x) => typeof x !== "number")) throw new Error(`Open-Meteo has a gap on ${date}`);
    return [date, round(values[0], 1), round(values[1], 1), round(values[2], 1), round(values[3], 1), values[4]];
  });
  if (rows[0]?.[0] !== town.startDate || rows.at(-1)?.[0] !== town.endDate) throw new Error("Open-Meteo range does not match the town dates");
  return rows;
}

/** Sparse hourly curve: { "9-11": 0.68, "12": 0.5 } -> 24 values. */
function curve(spec) {
  const out = new Array(24).fill(0);
  for (const [range, value] of Object.entries(spec)) {
    const [a, b = a] = range.split("-").map(Number);
    for (let h = a; h <= b; h++) out[h] = value;
  }
  return out;
}

/** Hourly activity shares shaped on BLS ATUS 2023 published averages; `home` is the remainder. */
function buildAtusSchedule() {
  const shapes = {
    weekday: {
      employed: {
        work_school: { "0-5": 0.02, 6: 0.1, 7: 0.35, 8: 0.62, "9-11": 0.68, 12: 0.52, "13-15": 0.66, 16: 0.55, 17: 0.3, 18: 0.12, "19-21": 0.06, "22-23": 0.03 },
        shopping: { "7-8": 0.01, "9-10": 0.02, 11: 0.03, 12: 0.05, "13-15": 0.03, 16: 0.04, 17: 0.07, 18: 0.06, 19: 0.04, 20: 0.02, 21: 0.01 },
        dining: { 7: 0.03, 8: 0.02, 12: 0.12, 13: 0.04, 17: 0.03, 18: 0.06, 19: 0.05, 20: 0.02 },
        leisure_out: { "6-15": 0.01, 16: 0.03, 17: 0.05, 18: 0.08, 19: 0.09, 20: 0.07, 21: 0.04, 22: 0.02, 23: 0.01 },
      },
      retiree: {
        work_school: { "9-15": 0.03 },
        shopping: { "9-11": 0.09, "12-15": 0.07, "16-17": 0.04, 18: 0.02 },
        dining: { 8: 0.04, 12: 0.08, 17: 0.05, 18: 0.04 },
        leisure_out: { "9-15": 0.12, "16-19": 0.06, 20: 0.02 },
      },
      student: {
        work_school: { 7: 0.3, "8-14": 0.85, 15: 0.45, 16: 0.1 },
        shopping: { "15-17": 0.03, 18: 0.02 },
        dining: { 17: 0.03, 18: 0.03 },
        leisure_out: { "15-16": 0.1, "17-19": 0.12, 20: 0.05 },
      },
    },
    saturday: {
      employed: {
        work_school: { 7: 0.08, "8-16": 0.18, 17: 0.1 },
        shopping: { 9: 0.05, "10-14": 0.12, "15-16": 0.08, 17: 0.05 },
        dining: { "8-9": 0.06, 12: 0.1, "18-19": 0.09 },
        leisure_out: { "10-16": 0.15, "17-20": 0.12, 21: 0.06 },
      },
      retiree: {
        shopping: { "9-14": 0.08, "15-16": 0.04 },
        dining: { "8-9": 0.05, 12: 0.08, "17-18": 0.06 },
        leisure_out: { "10-16": 0.14, "17-19": 0.06 },
      },
      student: {
        work_school: { "10-15": 0.05 },
        shopping: { "11-15": 0.06 },
        dining: { 12: 0.06, 18: 0.06 },
        leisure_out: { "10-17": 0.2, "18-21": 0.12 },
      },
    },
    sunday: {
      employed: {
        work_school: { "8-16": 0.1 },
        shopping: { "11-15": 0.08 },
        dining: { "9-10": 0.08, 12: 0.08, 18: 0.07 },
        leisure_out: { "9-11": 0.12, "12-16": 0.14, "17-19": 0.08 },
      },
      retiree: {
        shopping: { "11-14": 0.05 },
        dining: { 12: 0.09, 17: 0.05 },
        leisure_out: { "9-11": 0.18, "12-16": 0.1 },
      },
      student: {
        shopping: { "12-14": 0.04 },
        dining: { 12: 0.06 },
        leisure_out: { "10-11": 0.15, "12-17": 0.15, "18-20": 0.08 },
      },
    },
  };
  const acts = ["work_school", "shopping", "dining", "leisure_out"];
  const result = {};
  for (const [dayType, personas] of Object.entries(shapes)) {
    result[dayType] = {};
    for (const [persona, spec] of Object.entries(personas)) {
      const rows = Object.fromEntries(acts.map((a) => [a, curve(spec[a] ?? {}).map((x) => round(x, 3))]));
      rows.home = rows.work_school.map((_, h) => round(1 - acts.reduce((s, a) => s + rows[a][h], 0), 3));
      result[dayType][persona] = { home: rows.home, ...Object.fromEntries(acts.map((a) => [a, rows[a]])) };
    }
  }
  return result;
}

function federalHolidays(years) {
  return years.flatMap((y) => [
    { date: isoDate(y, 1, 1), name: "New Year's Day" },
    { date: nthWeekdayOfMonth(y, 1, 1, 3), name: "Martin Luther King Jr. Day" },
    { date: nthWeekdayOfMonth(y, 2, 1, 3), name: "Presidents' Day" },
    { date: lastWeekdayOfMonth(y, 5, 1), name: "Memorial Day" },
    { date: isoDate(y, 6, 19), name: "Juneteenth" },
    { date: isoDate(y, 7, 4), name: "Independence Day" },
    { date: nthWeekdayOfMonth(y, 9, 1, 1), name: "Labor Day" },
    { date: nthWeekdayOfMonth(y, 10, 1, 2), name: "Columbus Day" },
    { date: isoDate(y, 11, 11), name: "Veterans Day" },
    { date: nthWeekdayOfMonth(y, 11, 4, 4), name: "Thanksgiving Day" },
    { date: isoDate(y, 12, 25), name: "Christmas Day" },
  ]);
}

/** Rural Oregon K-12 pattern: last Monday of August to the first Friday of June. */
function schoolYears(town, years) {
  const windows = [{ start: town.startDate, end: nthWeekdayOfMonth(years[0], 6, 5, 1) }];
  for (const y of years) windows.push({ start: lastWeekdayOfMonth(y, 8, 1), end: nthWeekdayOfMonth(y + 1, 6, 5, 1) });
  return windows
    .map((w) => ({ start: w.start < town.startDate ? town.startDate : w.start, end: w.end > town.endDate ? town.endDate : w.end }))
    .filter((w) => w.start <= w.end);
}

function buildEconomics(town) {
  const e = town.economics;
  const years = [];
  for (let y = Number(town.startDate.slice(0, 4)); y <= Number(town.endDate.slice(0, 4)); y++) years.push(y);
  const inRange = (d) => d >= town.startDate && d <= town.endDate;
  return {
    salesTaxRate: e.salesTaxRate,
    lodgingTaxRate: e.lodgingTaxRate,
    payrollTaxRate: e.payrollTaxRate,
    statePayrollRate: e.statePayrollRate,
    minWageSchedule: e.minWageSchedule.map((step) => ({ ...step })),
    // The rate from July 1 of each year (it takes effect mid-year).
    minWageByYear: Object.fromEntries(e.minWageSchedule.map((step) => [step.effectiveDate.slice(0, 4), step.hourlyWage])),
    wagesByCategory: e.wagesByCategory,
    cexBudgetShares: e.cexBudgetShares,
    atusSchedule: buildAtusSchedule(),
    cpiQuarterly: e.cpiQuarterly,
    calendarEvents: {
      monthlyTouristMultiplier: e.monthlyTouristMultiplier,
      federalHolidays: federalHolidays(years).filter((h) => inRange(h.date)),
      schoolYears: schoolYears(town, years),
      events: e.events(years).filter((ev) => inRange(ev.start)),
    },
    notes: [
      "Wages: BLS OEWS May 2024, Eastern Oregon nonmetropolitan area, rounded medians of the typical frontline role.",
      "Budget shares: BLS Consumer Expenditure Survey 2023, regrouped into Tico Town buckets.",
      "Activity schedule: shaped on BLS American Time Use Survey 2023 averages; home is the remainder.",
      "CPI/PPI multipliers and prime rate: BLS and Federal Reserve quarterly averages; 2026 extends the 2025 trend.",
      "Minimum wage: Oregon nonurban counties, effective July 1 each year.",
      "Lodging tax: Wallowa County 5% + Oregon 1.5% transient lodging tax; no sales tax in Oregon.",
    ],
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** One array element per line for the big sections: compact, yet diff-friendly. */
function formatPack(pack) {
  const lines = (arr) => `[\n${arr.map((x) => JSON.stringify(x)).join(",\n")}\n]`;
  const parts = [
    `"schemaVersion":${pack.schemaVersion}`,
    `"meta":${JSON.stringify(pack.meta)}`,
    `"roads":{"nodes":${lines(pack.roads.nodes)},\n"edges":${lines(pack.roads.edges)}}`,
    `"buildings":${lines(pack.buildings)}`,
    `"businesses":${lines(pack.businesses)}`,
    `"demographics":${JSON.stringify(pack.demographics)}`,
    `"economics":${JSON.stringify(pack.economics)}`,
    `"weather":${lines(pack.weather)}`,
  ];
  return `{\n${parts.join(",\n")}\n}\n`;
}

async function main() {
  // `pnpm import-town -- --town x` forwards a literal "--"; drop it so both forms work.
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const { values } = parseArgs({
    args,
    options: { town: { type: "string", default: "joseph-or" }, "cache-dir": { type: "string" }, out: { type: "string" } },
  });
  const town = own(TOWNS, values.town);
  if (!town) throw new Error(`Unknown town "${values.town}". Known: ${Object.keys(TOWNS).join(", ")}`);
  // Raw responses are kept per town so one cache dir can serve several towns.
  const cacheDir = values["cache-dir"] ? join(resolve(values["cache-dir"]), town.id) : null;
  const out = resolve(values.out ?? join(ROOT, "packages/kernel/data/towns", `${town.id}.json`));

  console.log(`Importing ${town.name} (${town.id})`);
  const [osm, fema, census, meteo] = await Promise.all([
    cached(cacheDir, "osm.json", () => fetchOsm(town)),
    cached(cacheDir, "fema.json", () => fetchFema(town)),
    cached(cacheDir, "census.json", () => fetchCensus(town)),
    cached(cacheDir, "weather.json", () => fetchWeather(town)),
  ]);

  const project = K.makeLocalProjection(town.center[0], town.center[1]);
  const roads = buildRoads(town, osm, project);
  const geoms = edgeGeometries(roads, project);
  const buildings = buildBuildings(fema, project, geoms);
  const businesses = buildBusinesses(town, osm, buildings, project, geoms);

  // Addresses: real OSM addresses calibrate the block grid; FEMA PROP_ADDR wins when present.
  const known = osm.elements
    .filter((el) => el.tags?.["addr:housenumber"] && el.type === "node")
    .map((el) => ({ number: Number.parseInt(el.tags["addr:housenumber"], 10), p: project(el.lon, el.lat) }))
    .filter((a) => Number.isFinite(a.number));
  const book = makeAddressBook(town, roads, geoms, project, known);
  for (const b of buildings) if (!b.address) b.address = book.synthesize(project(b.lon, b.lat));
  const buildingById = new Map(buildings.map((b) => [b.id, b]));
  for (const biz of businesses) if (!biz.address) biz.address = buildingById.get(biz.buildingId).address;
  for (const b of buildings) delete b._ring;

  const pack = {
    schemaVersion: 1,
    meta: {
      id: town.id,
      name: town.name,
      state: town.state,
      county: town.county,
      censusGeoid: town.censusGeoid,
      center: town.center,
      bbox: town.bbox,
      startDate: town.startDate,
      endDate: town.endDate,
      sources: [
        `OpenStreetMap contributors (ODbL), Overpass API snapshot ${osm.osm3s?.timestamp_osm_base ?? "unknown"}: roads, business names, opening hours`,
        "FEMA USA Structures (ArcGIS FeatureServer USA_Structures_View): building footprints, occupancy, square feet",
        `US Census Bureau ${acsRelease(census)} via Census Reporter API: demographics`,
        "Open-Meteo Historical Weather API, Best Match model blend (CC BY 4.0): daily weather",
        "BLS OEWS / CE / ATUS / CPI, Federal Reserve prime rate, Oregon BOLI minimum wage, Oregon DOR lodging tax: economics tables",
        `Addresses without a FEMA/OSM address are synthesized on a ${Math.round(book.blockM)} m-per-block grid from the nearest OSM street`,
      ],
      generatedAt: new Date().toISOString(),
    },
    roads,
    buildings,
    businesses,
    demographics: buildDemographics(town, census),
    economics: buildEconomics(town),
    weather: buildWeather(town, meteo),
  };

  const { ok, errors } = K.validateTownPack(pack);
  if (!ok) throw new Error(`Generated pack is invalid:\n- ${errors.join("\n- ")}`);

  const text = formatPack(pack);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text);
  const independents = businesses.filter((b) => b.role === "independent");
  console.log(
    JSON.stringify(
      {
        out,
        kb: Math.round(Buffer.byteLength(text) / 1024),
        roadNodes: roads.nodes.length,
        roadEdges: roads.edges.length,
        streets: new Set(roads.edges.map((e) => e.name).filter(Boolean)).size,
        portals: roads.nodes.filter((n) => n.portal).map((n) => `${n.portal}#${n.id}`),
        buildings: buildings.length,
        residentialBuildings: buildings.filter((b) => b.occupancy === "residential" && b.units > 0).length,
        housingUnits: buildings.reduce((s, b) => s + b.units, 0),
        businesses: businesses.length,
        independents: independents.length,
        nonEligible: businesses.filter((b) => !b.ticoEligible).map((b) => `${b.name} (${b.role})`),
        weatherDays: pack.weather.length,
        blockMeters: round(book.blockM, 1),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
