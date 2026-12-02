import { describe, expect, it } from "vitest";
import {
  TOWN_PORTAL_KINDS,
  TownRoadGraph,
  addDays,
  decodeWeatherDay,
  defaultHoursForCategory,
  isOpenAt,
  loadJosephOregonPack,
  loadTownPack,
  minWageOnDate,
  parseOpeningHours,
  townWeekdayOf,
  validateTownPack,
  weekForMonth,
  type TownPack,
} from "../index.js";

const pack = loadJosephOregonPack();
const graph = TownRoadGraph.fromPack(pack);
const byName = new Map(pack.businesses.map((b) => [b.name, b]));

describe("Joseph, Oregon town pack", () => {
  it("loads offline and validates in under 100 ms", () => {
    const started = performance.now();
    const loaded = loadJosephOregonPack();
    const result = validateTownPack(loaded);
    const elapsed = performance.now() - started;
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(100);
    expect(loaded.meta).toMatchObject({ id: "joseph-or", name: "Joseph, Oregon", state: "OR", county: "Wallowa", censusGeoid: "16000US4137900" });
  });

  it("labels its sources without doubled prefixes", () => {
    const labels = [...pack.meta.sources, pack.demographics.source];
    expect(labels.some((l) => l.includes("ACS 2024 5-year"))).toBe(true);
    expect(labels.filter((l) => /ACS ACS/.test(l))).toEqual([]);
  });

  it("carries the real ACS 2024 5-year numbers", () => {
    expect(pack.demographics).toMatchObject({
      population: 1054,
      households: 518,
      medianIncome: 54444,
      medianRent: 1151,
      medianAge: 58,
      employed: 432,
      workFromHome: 64,
    });
  });

  it("houses every household in real FEMA residential buildings", () => {
    const homes = pack.buildings.filter((b) => b.occupancy === "residential" && b.units > 0);
    const units = pack.buildings.reduce((sum, b) => sum + b.units, 0);
    expect(homes.length).toBeGreaterThanOrEqual(350);
    expect(units).toBeGreaterThanOrEqual(518);
    expect(pack.buildings.every((b) => b.address.length > 0)).toBe(true);
  });

  it("keeps real business names, with independents eligible for Tico", () => {
    const independents = pack.businesses.filter((b) => b.ticoEligible);
    expect(independents.length).toBeGreaterThanOrEqual(30);
    expect(independents.every((b) => b.role === "independent")).toBe(true);
    for (const name of [
      "Mt Joseph Family Foods",
      "Stubborn Mule Saloon & Steakhouse",
      "1917 Lumber Company",
      "Arrowhead Chocolates",
      "Joseph Hardware Inc",
      "Pauls Service Station",
      "Embers Brewhouse",
    ]) {
      expect(byName.get(name), name).toMatchObject({ ticoEligible: true, role: "independent" });
    }
  });

  it("marks civic anchors as not Tico-eligible and drops duplicates and artwork", () => {
    expect(byName.get("Joseph Charter School")).toMatchObject({ role: "civic", ticoEligible: false });
    expect(byName.get("Joseph Fairgrounds")).toMatchObject({ role: "civic", ticoEligible: false });
    expect(byName.get("STCU")).toMatchObject({ role: "credit_union", ticoEligible: false });
    expect(byName.get("Joseph City Hall")).toMatchObject({ role: "government", ticoEligible: false });
    expect(byName.has("Joseph School District 6")).toBe(false);
    expect(byName.has("All Around Cowboy")).toBe(false);
    expect(new Set(pack.businesses.map((b) => b.name)).size).toBe(pack.businesses.length);
  });

  it("parses real opening hours", () => {
    expect(byName.get("1917 Lumber Company")!.schedule.week.sa).toEqual([[480, 720]]);
    expect(byName.get("Stubborn Mule Saloon & Steakhouse")!.schedule.week.mo).toEqual([]);
    expect(byName.get("Wallowa County Museum")).toMatchObject({ seasonalOnly: true, schedule: { months: [7, 8, 9] } });
  });

  it("has all three highway portals", () => {
    for (const kind of TOWN_PORTAL_KINDS) expect(graph.portal(kind), kind).toBeTypeOf("number");
  });

  it("has 1,430 consecutive real weather days", () => {
    expect(pack.weather).toHaveLength(1430);
    expect(pack.weather[0]![0]).toBe("2023-01-01");
    expect(pack.weather.at(-1)![0]).toBe("2026-11-30");
    pack.weather.forEach((row, i) => expect(row[0]).toBe(addDays("2023-01-01", i)));
    const highs = pack.weather.map((r) => r[1]);
    const lows = pack.weather.map((r) => r[2]);
    expect(Math.max(...highs)).toBeGreaterThan(90);
    expect(Math.min(...lows)).toBeLessThan(-10);
    expect(pack.weather.some((r) => r[4] > 0)).toBe(true);
    expect(decodeWeatherDay(pack.weather[0]!).date).toBe("2023-01-01");
  });

  it("schedules Chief Joseph Days on the last full weekend of July", () => {
    const rodeo = pack.economics.calendarEvents.events.filter((e) => e.name === "Chief Joseph Days Rodeo");
    expect(rodeo.map((e) => e.end)).toEqual(["2023-07-30", "2024-07-28", "2025-07-27", "2026-07-26"]);
    for (const e of rodeo) expect(townWeekdayOf(e.end)).toBe("su");
    expect(pack.economics.salesTaxRate).toBe(0);
    expect(pack.economics.minWageByYear["2025"]).toBe(14.05);
    expect(pack.economics.minWageByYear["2026"]).toBe(14.55);
  });

  it("steps the Oregon nonurban minimum wage on July 1", () => {
    const econ = pack.economics;
    expect(minWageOnDate(econ, "2023-01-01")).toBe(12.5);
    expect(minWageOnDate(econ, "2023-06-30")).toBe(12.5);
    expect(minWageOnDate(econ, "2023-07-01")).toBe(13.2);
    expect(minWageOnDate(econ, "2025-07-01")).toBe(14.05);
    expect(minWageOnDate(econ, "2026-11-30")).toBe(14.55);
    expect(minWageOnDate(econ, "2020-01-01")).toBe(12.5);
  });

  it("keeps real seasonal hours: Mt Joseph closes later in summer, the museum only opens Jul-Sep", () => {
    const grocery = byName.get("Mt Joseph Family Foods")!.schedule;
    expect(weekForMonth(grocery, 7)!.fr).toEqual([[420, 1320]]);
    expect(weekForMonth(grocery, 1)!.fr).toEqual([[420, 1260]]);
    expect(isOpenAt(grocery, "fr", 21 * 60 + 30, 7)).toBe(true);
    expect(isOpenAt(grocery, "fr", 21 * 60 + 30, 1)).toBe(false);
    const museum = byName.get("Wallowa County Museum")!.schedule;
    for (const month of [1, 6, 10, 12]) expect(isOpenAt(museum, "sa", 11 * 60, month), `month ${month}`).toBe(false);
    for (const month of [7, 8, 9]) expect(isOpenAt(museum, "sa", 11 * 60, month), `month ${month}`).toBe(true);
    expect(isOpenAt(museum, "tu", 11 * 60, 8)).toBe(false);
  });

  it("gives an unhosted POI its own footprint instead of taking over a house", () => {
    const booth = byName.get("Joseph Information Booth")!;
    expect(booth.buildingId).toMatch(/^osm-[nw]\d+$/);
    const house = pack.buildings.find((b) => b.id === "b51754854")!;
    expect(house).toMatchObject({ occupancy: "residential", primaryOcc: "Single Family Dwelling" });
    expect(house.units).toBeGreaterThan(0);
    for (const b of pack.businesses) {
      const host = pack.buildings.find((x) => x.id === b.buildingId)!;
      expect(host.units, b.name).toBe(0);
    }
  });

  it("keeps one edge per direction and shape, never shorter than its endpoints are apart", () => {
    const signatures = pack.roads.edges.map((e) => JSON.stringify([e.from, e.to, e.oneway ?? false, e.name, e.kind, e.coords ?? []]));
    expect(new Set(signatures).size).toBe(signatures.length);
    const shortened = structuredClone(pack);
    const edge = shortened.roads.edges.find((e) => e.meters > 50)!;
    edge.meters = 1;
    expect(validateTownPack(shortened).errors.join("\n")).toMatch(/shorter/);
  });
});

describe("TownRoadGraph", () => {
  it("drives from every business and every home to every highway portal", () => {
    const disconnected: string[] = [];
    for (const kind of TOWN_PORTAL_KINDS) {
      const portal = graph.portal(kind)!;
      for (const b of pack.businesses) if (!graph.route(b.roadNodeId, portal, "drive")) disconnected.push(`${b.name} -> ${kind}`);
      for (const b of pack.buildings) if (b.units > 0 && !graph.route(b.roadNodeId, portal, "drive")) disconnected.push(`${b.id} -> ${kind}`);
    }
    expect(disconnected).toEqual([]);
  });

  it("routes between every pair of businesses along real streets", () => {
    let routes = 0;
    for (const a of pack.businesses) {
      for (const b of pack.businesses) {
        const route = graph.route(a.roadNodeId, b.roadNodeId, "drive");
        expect(route, `${a.name} -> ${b.name}`).not.toBeNull();
        routes++;
      }
    }
    expect(routes).toBe(pack.businesses.length ** 2);
  });

  it("returns consistent, cached A* routes", () => {
    const from = byName.get("Mt Joseph Family Foods")!.roadNodeId;
    const to = graph.portal("highway_south")!;
    const drive = graph.route(from, to, "drive")!;
    expect(drive.nodes[0]).toBe(from);
    expect(drive.nodes.at(-1)).toBe(to);
    expect(drive.edges).toHaveLength(drive.nodes.length - 1);
    const summed = drive.edges.reduce((m, e) => m + pack.roads.edges[e]!.meters, 0);
    expect(drive.meters).toBeCloseTo(summed, 0);
    expect(graph.route(from, to, "drive")).toBe(drive);
    const walk = graph.route(from, to, "walk")!;
    expect(walk.meters).toBeLessThanOrEqual(drive.meters + 0.5);
    expect(walk.seconds).toBeGreaterThan(drive.seconds);
    expect(graph.routeCoords(drive).length).toBeGreaterThanOrEqual(drive.nodes.length);
    expect(graph.route(from, from, "drive")).toMatchObject({ nodes: [from], edges: [], meters: 0 });
  });

  it("matches Dijkstra on every pair of nodes, walking and driving", () => {
    const n = pack.roads.nodes.length;
    const walkSpeed = 1.35;
    const adjacency = (mode: "walk" | "drive") => {
      const adj: Array<Array<[number, number]>> = Array.from({ length: n }, () => []);
      for (const e of pack.roads.edges) {
        if (mode === "drive" && e.kind === "path") continue;
        const s = e.meters / (mode === "drive" ? e.speedMps : walkSpeed);
        adj[e.from]!.push([e.to, s]);
        if (mode === "walk" || !e.oneway) adj[e.to]!.push([e.from, s]);
      }
      return adj;
    };
    const dijkstra = (adj: Array<Array<[number, number]>>, src: number) => {
      const dist = new Float64Array(n).fill(Infinity);
      const done = new Uint8Array(n);
      dist[src] = 0;
      for (;;) {
        let u = -1;
        for (let i = 0; i < n; i++) if (!done[i] && (u < 0 || dist[i]! < dist[u]!)) u = i;
        if (u < 0 || dist[u] === Infinity) return dist;
        done[u] = 1;
        for (const [v, s] of adj[u]!) if (dist[u]! + s < dist[v]!) dist[v] = dist[u]! + s;
      }
    };
    const fresh = new TownRoadGraph(pack.roads, { cacheSize: 1 });
    const mismatches: string[] = [];
    for (const mode of ["walk", "drive"] as const) {
      const adj = adjacency(mode);
      for (let from = 0; from < n; from++) {
        const dist = dijkstra(adj, from);
        for (let to = 0; to < n; to++) {
          const route = fresh.route(from, to, mode);
          // Path-only nodes are not drive endpoints, not even for a zero-length trip.
          const offRoad = mode === "drive" && (!fresh.isDrivable(from) || !fresh.isDrivable(to));
          const expected = offRoad ? Infinity : dist[to]!;
          const got = route ? route.seconds : Infinity;
          const same = expected === Infinity ? got === Infinity : Math.abs(got - expected) <= 1e-6;
          if (!same && mismatches.length < 10) mismatches.push(`${mode} ${from}->${to}: A* ${got}, Dijkstra ${expected}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(fresh.route(46, 115, "walk")!.seconds).toBeCloseTo(dijkstra(adjacency("walk"), 46)[115]!, 6);
    expect(fresh.route(46, 115, "drive")!.seconds).toBeCloseTo(dijkstra(adjacency("drive"), 46)[115]!, 6);
  });

  it("rejects non-integer endpoints before touching the cache", () => {
    const fresh = new TownRoadGraph(pack.roads);
    const reference = new TownRoadGraph(pack.roads).route(0, 172, "drive");
    expect(() => fresh.route(0.5, 0)).toThrow(RangeError);
    expect(() => fresh.route(0, Number.NaN)).toThrow(RangeError);
    expect(() => fresh.route(-1, 0)).toThrow(RangeError);
    expect(fresh.cachedRoutes).toBe(0);
    expect(fresh.route(0, 172, "drive")).toEqual(reference);
  });

  it("caches nothing when cacheSize is 0", () => {
    const uncached = new TownRoadGraph(pack.roads, { cacheSize: 0 });
    const first = uncached.route(0, 172, "drive");
    const second = uncached.route(0, 172, "drive");
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(uncached.cachedRoutes).toBe(0);
    expect(uncached.cacheHits).toBe(0);
    expect(uncached.cacheMisses).toBe(2);
  });

  it("returns route coordinates the caller can mutate safely", () => {
    const route = graph.route(byName.get("STCU")!.roadNodeId, graph.portal("highway_south")!, "drive")!;
    const before = JSON.stringify(pack.roads);
    const coords = graph.routeCoords(route);
    for (const c of coords) {
      c[0] = 0;
      c[1] = 0;
    }
    expect(JSON.stringify(pack.roads)).toBe(before);
    expect(graph.routeCoords(route).every(([lon, lat]) => lon !== 0 && lat !== 0)).toBe(true);
  });

  it("routes 10,000 trips quickly and serves repeats from cache", () => {
    const fresh = new TownRoadGraph(pack.roads);
    const homes = pack.buildings.filter((b) => b.units > 0);
    const started = performance.now();
    for (let i = 0; i < 10_000; i++) {
      const home = homes[(i * 7919) % homes.length]!;
      const shop = pack.businesses[i % pack.businesses.length]!;
      expect(fresh.route(home.roadNodeId, shop.roadNodeId, "drive")).not.toBeNull();
    }
    expect(performance.now() - started).toBeLessThan(2000);
    expect(fresh.cacheHits + fresh.cacheMisses).toBe(10_000);
    expect(fresh.cacheHits).toBeGreaterThan(0);
  });

  it("snaps coordinates to the nearest drivable node", () => {
    const stcu = byName.get("STCU")!;
    const node = graph.nearestNode(stcu.lon, stcu.lat);
    expect(graph.isDrivable(node)).toBe(true);
    expect(graph.route(node, graph.portal("highway_north")!)).not.toBeNull();
  });
});

describe("opening hours parser", () => {
  it("handles day ranges, wrap-around, closures and seasons", () => {
    expect(parseOpeningHours("Mo-Fr 07:00-17:00; Sa 08:00-12:00")!.week).toMatchObject({ fr: [[420, 1020]], sa: [[480, 720]], su: [] });
    const oldTowns = parseOpeningHours("Th-Tu 08:00-14:00")!;
    expect(oldTowns.week.we).toEqual([]);
    expect(oldTowns.week.su).toEqual([[480, 840]]);
    expect(parseOpeningHours("Mo-Su 10:00-16:00; Tu off; Oct-Jun off")).toMatchObject({ months: [7, 8, 9], week: { tu: [] } });
    expect(parseOpeningHours('Tu-Su 10:00-15:00 "Summer only"')!.months).toEqual([6, 7, 8, 9]);
    const grocery = parseOpeningHours("Dec-Feb: Mo-Su 07:00-21:00; Jun-Aug: Mo-Su 07:00-22:00; Sep-Oct,Mar-May: unknown")!;
    expect(grocery.months).toBeUndefined();
    expect(grocery.week.mo).toEqual([[420, 1260]]);
    const late = parseOpeningHours("Fr 17:00-02:00")!;
    expect(late.week.fr).toEqual([[1020, 1440]]);
    expect(late.week.sa).toEqual([[0, 120]]);
    expect(parseOpeningHours("24/7")!.week.su).toEqual([[0, 1440]]);
    expect(parseOpeningHours("Summer- 8-6 Mon.-Sat.")).toBeNull();
  });

  it("spills every overnight day into the next one", () => {
    const bar = parseOpeningHours("Fr-Sa 17:00-02:00")!;
    expect(isOpenAt(bar, "sa", 60)).toBe(true);
    expect(isOpenAt(bar, "su", 60)).toBe(true);
    expect(isOpenAt(bar, "sa", 20 * 60)).toBe(true);
    expect(isOpenAt(bar, "fr", 60)).toBe(false);
    expect(isOpenAt(bar, "su", 3 * 60)).toBe(false);
    expect(bar.week.sa).toEqual([[0, 120], [1020, 1440]]);
  });

  it("treats explicit off/closed as a closed schedule, not a category default", () => {
    for (const raw of ["off", "closed", "Mo-Su off"]) {
      const spec = parseOpeningHours(raw)!;
      expect(spec, raw).not.toBeNull();
      expect(spec.source).toBe("osm");
      expect(Object.values(spec.week).every((ranges) => ranges.length === 0), raw).toBe(true);
      expect(isOpenAt(spec, "we", 12 * 60, 7)).toBe(false);
    }
  });

  it("evaluates rules in order for each month", () => {
    const december = parseOpeningHours("Oct-Jun off; Dec: Mo-Fr 10:00-14:00")!;
    expect(isOpenAt(december, "mo", 11 * 60, 12)).toBe(true);
    expect(isOpenAt(december, "sa", 11 * 60, 12)).toBe(false);
    for (const month of [1, 6, 10, 11]) expect(weekForMonth(december, month), `month ${month}`).toBeNull();
    expect(december.months).toContain(12);

    const julySundays = parseOpeningHours("Jun-Aug: Mo-Su 07:00-22:00; Jul: Su off")!;
    expect(isOpenAt(julySundays, "su", 12 * 60, 7)).toBe(false);
    expect(isOpenAt(julySundays, "sa", 12 * 60, 7)).toBe(true);
    expect(isOpenAt(julySundays, "su", 12 * 60, 6)).toBe(true);
    expect(isOpenAt(julySundays, "su", 21 * 60 + 30, 8)).toBe(true);

    const summerOnly = parseOpeningHours("Jan-Dec off; Jun-Aug: Mo-Su 10:00-16:00")!;
    expect(summerOnly.months).toEqual([6, 7, 8]);
    expect(isOpenAt(summerOnly, "we", 12 * 60, 7)).toBe(true);
    expect(isOpenAt(summerOnly, "we", 12 * 60, 9)).toBe(false);
  });

  it("rejects minutes past 59", () => {
    expect(parseOpeningHours("09:75-17:00")).toBeNull();
    expect(parseOpeningHours("Mo-Fr 09:00-17:60")).toBeNull();
    expect(parseOpeningHours("Mo-Fr 09:59-17:00")).not.toBeNull();
  });

  it("applies seasonal weeks per month", () => {
    const grocery = parseOpeningHours("Dec-Feb: Mo-Su 07:00-21:00; Jun-Aug: Mo-Su 07:00-22:00; Sep-Oct,Mar-May: unknown")!;
    expect(weekForMonth(grocery, 7)!.mo).toEqual([[420, 1320]]);
    expect(weekForMonth(grocery, 1)!.mo).toEqual([[420, 1260]]);
    expect(weekForMonth(grocery, 4)!.mo).toEqual([[420, 1260]]);
    expect(isOpenAt(grocery, "mo", 21 * 60 + 30)).toBe(false);
  });

  it("answers open/closed and falls back to category defaults", () => {
    const cafe = defaultHoursForCategory("cafe");
    expect(cafe.source).toBe("default");
    expect(isOpenAt(cafe, "mo", 8 * 60)).toBe(true);
    expect(isOpenAt(cafe, "mo", 16 * 60)).toBe(false);
    const museum = parseOpeningHours("Mo-Su 10:00-16:00; Oct-Jun off")!;
    expect(isOpenAt(museum, "sa", 11 * 60, 8)).toBe(true);
    expect(isOpenAt(museum, "sa", 11 * 60, 12)).toBe(false);
  });
});

describe("validateTownPack", () => {
  const clone = (): TownPack => structuredClone(pack);

  it("rejects broken invariants", () => {
    const badNode = clone();
    badNode.buildings[0]!.roadNodeId = 999_999;
    expect(validateTownPack(badNode).ok).toBe(false);

    const gap = clone();
    gap.weather.splice(100, 1);
    expect(validateTownPack(gap).errors.join("\n")).toMatch(/weather/);

    const island = clone();
    island.roads.nodes.push({ id: island.roads.nodes.length, lon: island.meta.center[0], lat: island.meta.center[1] });
    expect(validateTownPack(island).errors.join("\n")).toMatch(/disconnected/);

    const shares = clone();
    shares.economics.cexBudgetShares.housing += 0.1;
    expect(validateTownPack(shares).errors.join("\n")).toMatch(/cexBudgetShares/);

    const oneWayPortal = clone();
    const north = oneWayPortal.roads.nodes.find((n) => n.portal === "highway_north")!.id;
    for (const e of oneWayPortal.roads.edges) {
      if (e.from !== north && e.to !== north) continue;
      if (e.from === north) {
        // Point the edge into the portal; nothing can drive out of it.
        e.from = e.to;
        e.to = north;
        if (e.coords) e.coords.reverse();
      }
      e.oneway = true;
    }
    expect(validateTownPack(oneWayPortal).errors.join("\n")).toMatch(new RegExp(`no drive route highway_north \\(node ${north}\\) -> highway_`));

    expect(() => loadTownPack({})).toThrow(/Invalid Town Pack/);
    expect(loadTownPack(clone()).meta.id).toBe("joseph-or");
  });

  it("never throws on malformed input", () => {
    const firstAtusRow = (p: TownPack): number[] => {
      const personas = Object.values(p.economics.atusSchedule)[0]!;
      return Object.values(Object.values(personas)[0]!)[0] as number[];
    };
    const cases: Array<[string, (p: TownPack) => void, RegExp]> = [
      ["empty bbox", (p) => ((p.meta as { bbox: unknown }).bbox = {}), /bbox/],
      ["null polygon vertex", (p) => ((p.buildings[0]!.polygon as unknown[])[1] = null), /polygon/],
      ["two-vertex polygon", (p) => (p.buildings[0]!.polygon = p.buildings[0]!.polygon.slice(0, 2)), /polygon/],
      ["repeated vertices", (p) => (p.buildings[0]!.polygon = [p.buildings[0]!.polygon[0]!, p.buildings[0]!.polygon[0]!, p.buildings[0]!.polygon[1]!]), /polygon/],
      ["invalid start date", (p) => (p.meta.startDate = "2023-13-01"), /startDate/],
      ["impossible day", (p) => (p.meta.endDate = "2026-02-30"), /endDate/],
      ["empty building id", (p) => (p.buildings[0]!.id = ""), /building 0 has no id/],
      ["numeric business id", (p) => ((p.businesses[0] as { id: unknown }).id = 7), /business 0 has no id/],
      ["NaN square feet", (p) => (p.buildings[0]!.sqFeet = Number.NaN), /sqFeet/],
      ["negative height", (p) => (p.buildings[0]!.heightM = -3), /heightM/],
      ["short ATUS row", (p) => firstAtusRow(p).pop(), /atusSchedule/],
      ["infinite ATUS value", (p) => (firstAtusRow(p)[3] = Infinity), /atusSchedule/],
      ["null weather row", (p) => ((p.weather as unknown[])[5] = null), /weather row 5/],
      ["null business schedule", (p) => ((p.businesses[0] as { schedule: unknown }).schedule = null), /schedule/],
      ["bad min wage date", (p) => (p.economics.minWageSchedule[1]!.effectiveDate = "2023-07-32"), /minWageSchedule/],
      ["null road node", (p) => ((p.roads.nodes as unknown[])[3] = null), /road node 3/],
      ["null min wage step", (p) => ((p.economics.minWageSchedule as unknown[])[1] = null), /minWageSchedule 1 invalid/],
      ["zero tourist month", (p) => (p.economics.calendarEvents.monthlyTouristMultiplier[4] = 0), /monthlyTouristMultiplier/],
      ["missing ATUS day type", (p) => delete (p.economics.atusSchedule as Partial<TownPack["economics"]["atusSchedule"]>).sunday, /atusSchedule sunday missing/],
      ["missing ATUS persona", (p) => delete (p.economics.atusSchedule.saturday as Partial<TownPack["economics"]["atusSchedule"]["saturday"]>).student, /atusSchedule saturday\/student/],
      ["missing ATUS activity", (p) => delete (p.economics.atusSchedule.weekday.retiree as Partial<Record<string, number[]>>).dining, /atusSchedule weekday\/retiree/],
      ["empty minWageByYear", (p) => (p.economics.minWageByYear = {}), /minWageByYear/],
      ["duplicate open months", (p) => (p.businesses.find((b) => b.schedule.months)!.schedule.months = [7, 7, 8]), /bad months/],
    ];
    for (const [label, mutate, message] of cases) {
      const broken = clone();
      mutate(broken);
      let result: ReturnType<typeof validateTownPack> | undefined;
      expect(() => (result = validateTownPack(broken)), label).not.toThrow();
      expect(result!.ok, label).toBe(false);
      expect(result!.errors.join("\n"), label).toMatch(message);
    }
    // A null schedule step must not stop the checks that follow it.
    const nullStep = clone();
    (nullStep.economics.minWageSchedule as unknown[])[0] = null;
    nullStep.economics.minWageByYear = {};
    nullStep.weather.splice(10, 1);
    const errors = validateTownPack(nullStep).errors.join("\n");
    expect(errors).toMatch(/minWageSchedule 0 invalid/);
    expect(errors).toMatch(/minWageByYear invalid/);
    expect(errors).toMatch(/weather/);

    for (const junk of [null, undefined, 42, "pack", [], { schemaVersion: 1, meta: null }]) {
      expect(() => validateTownPack(junk)).not.toThrow();
      expect(validateTownPack(junk).ok).toBe(false);
    }
  });
});
