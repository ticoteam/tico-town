import { haversineMeters } from "./geo.js";
import {
  TOWN_ACTIVITIES,
  TOWN_DAY_TYPES,
  TOWN_PACK_SCHEMA_VERSION,
  TOWN_PERSONAS,
  TOWN_PORTAL_KINDS,
  TOWN_WEEKDAYS,
  type TownPack,
  type TownWeekHours,
} from "./types.js";
import { addDays, daysBetween } from "./weather.js";

export interface TownPackValidation {
  ok: boolean;
  errors: string[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ERRORS = 50;
/** Stored edge lengths are rounded up to 0.1 m; allow that much below the chord. */
const EDGE_LENGTH_TOLERANCE_M = 0.1;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPositive = (v: unknown): v is number => isFiniteNumber(v) && v > 0;
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isLonLat = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && isFiniteNumber(v[0]) && isFiniteNumber(v[1]);

/** A real calendar date in `YYYY-MM-DD` form (rejects `2023-13-01`, `2023-02-30`). */
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function sumOf(values: Iterable<unknown>): number {
  let total = 0;
  for (const v of values) total += typeof v === "number" ? v : NaN;
  return total;
}

/** Shoelace area in squared degrees; enough to reject collinear or repeated rings. */
function ringArea(ring: Array<[number, number]>): number {
  let twice = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) twice += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1];
  return Math.abs(twice) / 2;
}

function checkWeek(week: unknown, label: string, fail: (msg: string) => void): void {
  if (!isObject(week) || !TOWN_WEEKDAYS.every((d) => Array.isArray(week[d]))) return fail(`${label} malformed`);
  const w = week as unknown as TownWeekHours;
  for (const d of TOWN_WEEKDAYS) {
    for (const range of w[d]) {
      if (!Array.isArray(range) || !isFiniteNumber(range[0]) || !isFiniteNumber(range[1]) || !(range[0] >= 0 && range[0] < range[1] && range[1] <= 1440)) {
        fail(`${label} bad hours on ${d}`);
      }
    }
  }
}

const validMonths = (v: unknown) =>
  Array.isArray(v) && v.length > 0 && v.every((m) => Number.isInteger(m) && m >= 1 && m <= 12) && new Set(v).size === v.length;

/**
 * Structural and invariant checks for a Town Pack: finite coordinates inside
 * the bbox, a street graph that is connected and strongly connected for
 * driving (one-way aware) through every portal, buildings and businesses on
 * that drivable core, consecutive weather days, and economics tables that sum
 * to 1. Pure; never throws, whatever the input.
 */
export function validateTownPack(input: unknown): TownPackValidation {
  const errors: string[] = [];
  const fail = (msg: string) => {
    if (errors.length < MAX_ERRORS) errors.push(msg);
  };
  try {
    checkPack(input, fail);
  } catch (err) {
    fail(`validator could not read the pack: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { ok: errors.length === 0, errors };
}

function checkPack(input: unknown, fail: (msg: string) => void): void {
  if (!isObject(input)) return fail("pack is not an object");
  const pack = input as unknown as TownPack;
  if (pack.schemaVersion !== TOWN_PACK_SCHEMA_VERSION) fail(`schemaVersion must be ${TOWN_PACK_SCHEMA_VERSION}`);
  const { meta, roads, buildings, businesses, demographics, economics, weather } = pack;
  if (!isObject(meta) || !isObject(roads) || !Array.isArray(buildings) || !Array.isArray(businesses)) return fail("missing top-level section");
  if (!isObject(demographics) || !isObject(economics) || !Array.isArray(weather)) return fail("missing top-level section");

  // Meta
  const bbox = Array.isArray(meta.bbox) && meta.bbox.length === 4 && meta.bbox.every(isFiniteNumber) ? meta.bbox : null;
  if (!bbox || !(bbox[0] < bbox[2] && bbox[1] < bbox[3])) return fail("meta.bbox must be [minLon, minLat, maxLon, maxLat]");
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const pad = 0.0005;
  const inBox = (lon: unknown, lat: unknown) =>
    isFiniteNumber(lon) && isFiniteNumber(lat) && lon >= minLon - pad && lon <= maxLon + pad && lat >= minLat - pad && lat <= maxLat + pad;
  if (!isLonLat(meta.center) || !inBox(meta.center[0], meta.center[1])) fail("meta.center outside bbox");
  const datesOk = isIsoDate(meta.startDate) && isIsoDate(meta.endDate) && meta.startDate <= meta.endDate;
  if (!datesOk) fail("meta.startDate/endDate must be real YYYY-MM-DD dates in order");
  if (!isNonEmptyString(meta.id) || !isNonEmptyString(meta.name) || !Array.isArray(meta.sources) || meta.sources.length === 0) {
    fail("meta id/name/sources missing");
  }

  // Roads
  const nodes = Array.isArray(roads.nodes) ? roads.nodes : [];
  const edges = Array.isArray(roads.edges) ? roads.edges : [];
  if (nodes.length === 0 || edges.length === 0) return fail("road graph empty");
  let roadsOk = true;
  const roadFail = (msg: string) => {
    roadsOk = false;
    fail(msg);
  };
  nodes.forEach((node, i) => {
    if (!isObject(node) || node.id !== i) return roadFail(`road node ${i} id is not its index`);
    if (!inBox(node.lon, node.lat)) roadFail(`road node ${i} outside bbox`);
  });
  const validNode = (id: unknown): id is number => Number.isInteger(id) && (id as number) >= 0 && (id as number) < nodes.length;
  edges.forEach((edge, i) => {
    if (!isObject(edge) || !validNode(edge.from) || !validNode(edge.to) || edge.from === edge.to) return roadFail(`road edge ${i} has bad endpoints`);
    if (!isPositive(edge.meters)) roadFail(`road edge ${i} has bad length`);
    else if (roadsOk) {
      const a = nodes[edge.from]!;
      const b = nodes[edge.to]!;
      const chord = haversineMeters(a.lon, a.lat, b.lon, b.lat);
      if (edge.meters < chord - EDGE_LENGTH_TOLERANCE_M) roadFail(`road edge ${i} is shorter (${edge.meters} m) than its endpoints are apart (${chord.toFixed(1)} m)`);
    }
    if (!isPositive(edge.speedMps)) roadFail(`road edge ${i} has bad speed`);
    if (edge.coords !== undefined && (!Array.isArray(edge.coords) || !edge.coords.every((c) => isLonLat(c) && inBox(c[0], c[1])))) {
      roadFail(`road edge ${i} geometry invalid or outside bbox`);
    }
  });
  const portals: Array<{ kind: string; id: number }> = [];
  for (const kind of TOWN_PORTAL_KINDS) {
    const found = nodes.filter((n) => isObject(n) && n.portal === kind);
    if (found.length !== 1) roadFail(`expected exactly one ${kind} portal, found ${found.length}`);
    else portals.push({ kind, id: found[0]!.id });
  }

  // Driving core: nodes reachable from AND able to reach the first portal over drivable,
  // one-way-aware edges (the strongly connected component holding the portals).
  const core = new Uint8Array(nodes.length);
  if (roadsOk) {
    const n = nodes.length;
    const any: number[][] = Array.from({ length: n }, () => []);
    const fwd: number[][] = Array.from({ length: n }, () => []);
    const back: number[][] = Array.from({ length: n }, () => []);
    for (const e of edges) {
      any[e.from]!.push(e.to);
      any[e.to]!.push(e.from);
      if (e.kind === "path") continue;
      fwd[e.from]!.push(e.to);
      back[e.to]!.push(e.from);
      if (e.oneway !== true) {
        fwd[e.to]!.push(e.from);
        back[e.from]!.push(e.to);
      }
    }
    const flood = (adj: number[][], start: number) => {
      const seen = new Uint8Array(n);
      const stack = [start];
      seen[start] = 1;
      while (stack.length > 0) {
        for (const v of adj[stack.pop()!]!) {
          if (!seen[v]) {
            seen[v] = 1;
            stack.push(v);
          }
        }
      }
      return seen;
    };
    const all = flood(any, 0);
    const unreachable = n - sumOf(all);
    if (unreachable > 0) fail(`road graph disconnected: ${unreachable} nodes unreachable`);
    const hub = portals[0];
    if (hub) {
      const out = flood(fwd, hub.id);
      const into = flood(back, hub.id);
      for (let i = 0; i < n; i++) core[i] = out[i]! & into[i]!;
      for (const { kind, id } of portals.slice(1)) {
        if (!out[id]) fail(`no drive route ${hub.kind} (node ${hub.id}) -> ${kind} (node ${id})`);
        if (!into[id]) fail(`no drive route ${kind} (node ${id}) -> ${hub.kind} (node ${hub.id})`);
      }
    }
  }
  const onCore = (id: unknown) => validNode(id) && core[id] === 1;

  // Buildings
  const buildingIds = new Set<string>();
  let units = 0;
  let residential = 0;
  buildings.forEach((b, i) => {
    if (!isObject(b) || !isNonEmptyString(b.id)) return fail(`building ${i} has no id`);
    if (buildingIds.has(b.id)) fail(`duplicate building ${b.id}`);
    buildingIds.add(b.id);
    if (!inBox(b.lon, b.lat)) fail(`building ${b.id} outside bbox`);
    const ring = Array.isArray(b.polygon) && b.polygon.every(isLonLat) ? b.polygon : null;
    const distinct = ring ? new Set(ring.map(([x, y]) => `${x},${y}`)).size : 0;
    if (!ring || distinct < 3 || ringArea(ring) <= 0) fail(`building ${b.id} polygon needs 3+ distinct vertices and positive area`);
    if (!onCore(b.roadNodeId)) fail(`building ${b.id} roadNodeId ${String(b.roadNodeId)} not on the two-way drivable core`);
    if (!Number.isInteger(b.units) || b.units < 0) fail(`building ${b.id} units invalid`);
    if (!isNonEmptyString(b.address)) fail(`building ${b.id} has no address`);
    if (!isPositive(b.sqFeet) || !isPositive(b.heightM)) fail(`building ${b.id} sqFeet/heightM must be finite and positive`);
    if (Number.isInteger(b.units) && b.units > 0) {
      units += b.units;
      if (b.occupancy === "residential") residential++;
    }
  });
  if (residential === 0) fail("no residential homes");

  // Businesses
  const businessIds = new Set<string>();
  let independents = 0;
  businesses.forEach((biz, i) => {
    if (!isObject(biz) || !isNonEmptyString(biz.id)) return fail(`business ${i} has no id`);
    if (businessIds.has(biz.id)) fail(`duplicate business ${biz.id}`);
    businessIds.add(biz.id);
    if (!isNonEmptyString(biz.name)) fail(`business ${biz.id} has no name`);
    if (!isNonEmptyString(biz.buildingId) || !buildingIds.has(biz.buildingId)) fail(`business ${biz.id} references unknown building`);
    if (!onCore(biz.roadNodeId)) fail(`business ${biz.id} roadNodeId not on the two-way drivable core`);
    if (!inBox(biz.lon, biz.lat)) fail(`business ${biz.id} outside bbox`);
    if (biz.ticoEligible !== (biz.role === "independent")) fail(`business ${biz.id} ticoEligible must match role independent`);
    if (biz.role === "independent") independents++;
    const schedule = biz.schedule;
    if (!isObject(schedule)) return fail(`business ${biz.id} has no schedule`);
    checkWeek(schedule.week, `business ${biz.id} schedule`, fail);
    if (schedule.months !== undefined && !validMonths(schedule.months)) fail(`business ${biz.id} bad months`);
    if (schedule.seasonal !== undefined) {
      if (!Array.isArray(schedule.seasonal)) fail(`business ${biz.id} seasonal malformed`);
      else {
        const seen = new Set<number>();
        schedule.seasonal.forEach((entry, k) => {
          if (!isObject(entry) || !validMonths(entry.months)) return fail(`business ${biz.id} seasonal ${k} bad months`);
          for (const m of entry.months) {
            if (seen.has(m)) fail(`business ${biz.id} month ${m} in two seasonal entries`);
            seen.add(m);
          }
          checkWeek(entry.week, `business ${biz.id} seasonal ${k}`, fail);
        });
      }
    }
    if (!isPositive(biz.typicalStaff) || !isFiniteNumber(biz.baseMonthlyRent) || biz.baseMonthlyRent < 0) fail(`business ${biz.id} staff/rent invalid`);
  });
  if (independents === 0) fail("no independent businesses");

  // Demographics
  const d = demographics;
  for (const key of ["population", "households", "medianIncome", "medianRent", "medianAge", "employed", "workFromHome"] as const) {
    if (!isPositive(d[key])) fail(`demographics.${key} invalid`);
  }
  if (units < d.households) fail(`housing units ${units} below households ${d.households}`);
  if (!(Math.abs(sumOf(Object.values(isObject(d.householdSizeShares) ? d.householdSizeShares : {})) - 1) <= 0.01)) fail("householdSizeShares must sum to 1");
  if (sumOf(Object.values(isObject(d.ageBrackets) ? d.ageBrackets : {})) !== d.population) fail("ageBrackets must sum to population");

  // Economics
  const econ = economics;
  if (!(Math.abs(sumOf(Object.values(isObject(econ.cexBudgetShares) ? econ.cexBudgetShares : {})) - 1) <= 0.005)) fail("cexBudgetShares must sum to 1");
  if (!isObject(econ.atusSchedule)) fail("atusSchedule missing");
  else {
    for (const dayType of TOWN_DAY_TYPES) {
      const personas: unknown = econ.atusSchedule[dayType];
      if (!isObject(personas)) {
        fail(`atusSchedule ${dayType} missing`);
        continue;
      }
      for (const persona of TOWN_PERSONAS) {
        const acts: unknown = personas[persona];
        const rows = isObject(acts) ? TOWN_ACTIVITIES.map((a) => acts[a]) : [];
        if (rows.length === 0 || !rows.every((row) => Array.isArray(row) && row.length === 24 && row.every((x) => isFiniteNumber(x) && x >= 0))) {
          fail(`atusSchedule ${dayType}/${persona} needs 24 finite non-negative values for each of ${TOWN_ACTIVITIES.join(", ")}`);
          continue;
        }
        for (let h = 0; h < 24; h++) {
          const total = sumOf(rows.map((row) => (row as number[])[h]));
          if (!Number.isFinite(total) || Math.abs(total - 1) > 0.005) fail(`atusSchedule ${dayType}/${persona} hour ${h} sums to ${total}`);
        }
      }
    }
  }
  if (!Array.isArray(econ.cpiQuarterly) || econ.cpiQuarterly.length === 0) fail("cpiQuarterly empty");
  const tourists: unknown = isObject(econ.calendarEvents) ? econ.calendarEvents.monthlyTouristMultiplier : undefined;
  if (!Array.isArray(tourists) || tourists.length !== 12 || !tourists.every(isPositive)) {
    fail("monthlyTouristMultiplier needs 12 positive months");
  }
  const schedule = econ.minWageSchedule;
  if (!Array.isArray(schedule) || schedule.length === 0) fail("minWageSchedule missing");
  else {
    let prevDate: string | null = null;
    schedule.forEach((step: unknown, i) => {
      if (!isObject(step) || !isIsoDate(step.effectiveDate) || !isPositive(step.hourlyWage)) return fail(`minWageSchedule ${i} invalid`);
      if (prevDate !== null && !(prevDate < step.effectiveDate)) fail("minWageSchedule must be in ascending date order");
      prevDate = step.effectiveDate;
    });
    if (datesOk && isIsoDate(schedule[0]?.effectiveDate) && schedule[0].effectiveDate > meta.startDate) fail("minWageSchedule must cover meta.startDate");
  }
  if (!isObject(econ.minWageByYear) || Object.keys(econ.minWageByYear).length === 0 || !Object.values(econ.minWageByYear).every(isPositive)) {
    fail("minWageByYear invalid");
  }

  // Weather
  if (!datesOk) return;
  const expectedDays = daysBetween(meta.startDate, meta.endDate) + 1;
  if (weather.length !== expectedDays) fail(`weather has ${weather.length} days, expected ${expectedDays}`);
  weather.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== 6) return fail(`weather row ${i} malformed`);
    if (row[0] !== addDays(meta.startDate, i)) fail(`weather row ${i} date ${String(row[0])} not consecutive`);
    if (!row.slice(1).every(isFiniteNumber) || row[1] < row[2]) fail(`weather row ${i} values invalid`);
  });
}

/** Throws with every validation error when the pack is invalid. */
export function assertValidTownPack(input: unknown): asserts input is TownPack {
  const { ok, errors } = validateTownPack(input);
  if (!ok) throw new Error(`Invalid Town Pack:\n- ${errors.join("\n- ")}`);
}
