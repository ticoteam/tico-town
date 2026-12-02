import {
  TOWN_WEEKDAYS,
  type TownHoursRange,
  type TownSeasonalHours,
  type TownWeekHours,
  type TownWeekday,
  type WeeklyHoursSpec,
} from "./types.js";

const DAY_CODES: Record<string, TownWeekday> = { Mo: "mo", Tu: "tu", We: "we", Th: "th", Fr: "fr", Sa: "sa", Su: "su" };
const MONTH_CODES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const SUMMER_MONTHS = [6, 7, 8, 9];
const WINTER_MONTHS = [1, 2, 3, 11, 12];

const MONTH = `(?:${MONTH_CODES.join("|")})`;
const MONTH_SELECTOR = new RegExp(`^(${MONTH}(?:\\s*-\\s*${MONTH})?(?:\\s*,\\s*${MONTH}(?:\\s*-\\s*${MONTH})?)*)\\s*:?\\s*`);
const DAY = "(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)";
const DAY_SELECTOR = new RegExp(`^(${DAY}(?:\\s*-\\s*${DAY})?(?:\\s*,\\s*${DAY}(?:\\s*-\\s*${DAY})?)*)(?:\\s+|$)`);
const TIME_SPAN = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

type RuleState = { kind: "open"; ranges: TownHoursRange[] } | { kind: "closed" } | { kind: "unknown" };

interface ParsedRule {
  months: number[] | null;
  days: TownWeekday[] | null;
  state: RuleState;
}

export function emptyWeek(): TownWeekHours {
  return { mo: [], tu: [], we: [], th: [], fr: [], sa: [], su: [] };
}

function expandCycle<T>(all: readonly T[], from: T, to: T): T[] {
  const start = all.indexOf(from);
  const end = all.indexOf(to);
  const out: T[] = [];
  for (let i = start; ; i = (i + 1) % all.length) {
    out.push(all[i]!);
    if (i === end) return out;
  }
}

function parseMonths(selector: string): number[] {
  const out = new Set<number>();
  for (const part of selector.split(",")) {
    const [a, b] = part.split("-").map((s) => MONTH_CODES.indexOf(s.trim()) + 1);
    for (const m of b ? expandCycle(ALL_MONTHS, a!, b) : [a!]) out.add(m);
  }
  return [...out].sort((x, y) => x - y);
}

function parseDays(selector: string): TownWeekday[] {
  const out = new Set<TownWeekday>();
  for (const part of selector.split(",")) {
    const [a, b] = part.split("-").map((s) => s.trim());
    if (a === "PH" || b === "PH") continue;
    for (const d of b ? expandCycle(TOWN_WEEKDAYS, DAY_CODES[a!]!, DAY_CODES[b]!) : [DAY_CODES[a!]!]) out.add(d);
  }
  return TOWN_WEEKDAYS.filter((d) => out.has(d));
}

function parseTimes(body: string): TownHoursRange[] | null {
  if (body === "24/7") return [[0, 1440]];
  const ranges: TownHoursRange[] = [];
  for (const span of body.split(",")) {
    const m = TIME_SPAN.exec(span.trim());
    if (!m) return null;
    if (Number(m[2]) >= 60 || Number(m[4]) >= 60) return null;
    const open = Number(m[1]) * 60 + Number(m[2]);
    let close = Number(m[3]) * 60 + Number(m[4]);
    if (close === 0) close = 1440;
    if (open >= 1440 || close > 1440 || open === close) return null;
    ranges.push([open, close]);
  }
  return ranges.length > 0 ? ranges : null;
}

function parseRule(text: string): ParsedRule | null {
  let rest = text.trim();
  let months: number[] | null = null;
  let days: TownWeekday[] | null = null;
  const monthMatch = MONTH_SELECTOR.exec(rest);
  if (monthMatch) {
    months = parseMonths(monthMatch[1]!);
    rest = rest.slice(monthMatch[0].length).trim();
  }
  const dayMatch = DAY_SELECTOR.exec(rest);
  if (dayMatch) {
    days = parseDays(dayMatch[1]!);
    rest = rest.slice(dayMatch[0].length).trim();
  }
  if (rest === "off" || rest === "closed") return { months, days, state: { kind: "closed" } };
  if (rest === "unknown") return { months, days, state: { kind: "unknown" } };
  if (rest === "" && days) return null;
  const ranges = parseTimes(rest);
  return ranges ? { months, days, state: { kind: "open", ranges } } : null;
}

/**
 * Spills overnight spans (`17:00-02:00`) into the next morning. Spills are
 * added after every rule is applied, so a later rule for Saturday never wipes
 * Friday night's spill: `Fr-Sa 17:00-02:00` is open at 01:00 on both
 * Saturday and Sunday.
 */
function spillOvernight(own: TownWeekHours): TownWeekHours {
  const week = emptyWeek();
  TOWN_WEEKDAYS.forEach((day, i) => {
    for (const [open, close] of own[day]) {
      if (close > open) week[day].push([open, close]);
      else {
        week[day].push([open, 1440]);
        week[TOWN_WEEKDAYS[(i + 1) % 7]!].push([0, close]);
      }
    }
  });
  for (const day of TOWN_WEEKDAYS) week[day] = mergeRanges(week[day]);
  return week;
}

/**
 * The week for one month: every rule that applies to `month` (no month
 * selector, or one naming it), in order, each replacing the days it names.
 * Null when no rule with known hours touches the month.
 */
function weekOfMonth(rules: ParsedRule[], month: number): TownWeekHours | null {
  const own = emptyWeek();
  let touched = false;
  for (const rule of rules) {
    if (rule.state.kind === "unknown" || (rule.months !== null && !rule.months.includes(month))) continue;
    touched = true;
    for (const day of rule.days ?? TOWN_WEEKDAYS) own[day] = rule.state.kind === "open" ? rule.state.ranges.map(([o, c]) => [o, c]) : [];
  }
  return touched ? spillOvernight(own) : null;
}

function mergeRanges(ranges: TownHoursRange[]): TownHoursRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: TownHoursRange[] = [];
  for (const [open, close] of sorted) {
    const last = out.at(-1);
    if (last && open <= last[1]) last[1] = Math.max(last[1], close);
    else out.push([open, close]);
  }
  return out;
}

const sameWeek = (a: TownWeekHours, b: TownWeekHours) => TOWN_WEEKDAYS.every((d) => JSON.stringify(a[d]) === JSON.stringify(b[d]));
const isClosedWeek = (week: TownWeekHours) => TOWN_WEEKDAYS.every((d) => week[d].length === 0);

/**
 * Parses the common subset of OSM `opening_hours` used by small-town shops:
 * day ranges (with wrap-around like `Th-Tu`), comma time spans, overnight
 * spans, `off`/`closed`, month selectors (`Jun-Aug: 07:00-22:00`, `Oct-Jun off`),
 * `24/7`, and "Summer only" comments. An explicit `off`/`closed` yields a
 * closed schedule; returns null only when nothing usable can be derived
 * (e.g. `unknown` or free text), so callers fall back to category defaults.
 */
export function parseOpeningHours(raw: string): WeeklyHoursSpec | null {
  const comments = [...raw.matchAll(/"([^"]*)"/g)].map((m) => m[1]!.toLowerCase());
  const rules = raw
    .replace(/"[^"]*"/g, "")
    .split(/;|\|\|/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map(parseRule);
  if (rules.length === 0 || rules.some((r) => r === null)) return null;
  const parsed = rules as ParsedRule[];

  // Evaluate the rules in order for each month, as OSM does: `Oct-Jun off; Dec: Mo-Fr 10:00-14:00`
  // reopens December, `Jun-Aug: 07:00-22:00; Jul: Su off` closes July Sundays only.
  const monthWeeks = ALL_MONTHS.map((m) => weekOfMonth(parsed, m));
  if (monthWeeks.every((w) => w !== null && isClosedWeek(w))) return { week: emptyWeek(), source: "osm" };

  // The typical week covers the most months (earliest month breaks ties).
  const counts: Array<{ week: TownWeekHours; count: number }> = [];
  for (const w of monthWeeks) {
    if (!w || isClosedWeek(w)) continue;
    const entry = counts.find((c) => sameWeek(c.week, w));
    if (entry) entry.count++;
    else counts.push({ week: w, count: 1 });
  }
  if (counts.length === 0) return null;
  const week = counts.reduce((best, c) => (c.count > best.count ? c : best)).week;

  // Months a rule closes outright are closed; months no rule mentions (or only `unknown`) keep the typical week.
  let months = new Set(ALL_MONTHS.filter((m) => !(monthWeeks[m - 1] && isClosedWeek(monthWeeks[m - 1]!))));
  if (months.size === 12) {
    if (comments.some((c) => c.includes("summer"))) months = new Set(SUMMER_MONTHS);
    else if (comments.some((c) => c.includes("winter"))) months = new Set(WINTER_MONTHS);
  }

  const seasonal: TownSeasonalHours[] = [];
  for (const m of months) {
    const w = monthWeeks[m - 1];
    if (!w || sameWeek(w, week)) continue;
    const entry = seasonal.find((e) => sameWeek(e.week, w));
    if (entry) entry.months.push(m);
    else seasonal.push({ months: [m], week: w });
  }
  const spec: WeeklyHoursSpec = { week, source: "osm" };
  if (seasonal.length > 0) spec.seasonal = seasonal;
  if (months.size < 12) spec.months = [...months].sort((a, b) => a - b);
  return spec;
}

/** The week in force for `month` (1-12), or null when closed that month. */
export function weekForMonth(spec: WeeklyHoursSpec, month: number): TownWeekHours | null {
  if (spec.months && !spec.months.includes(month)) return null;
  return spec.seasonal?.find((s) => s.months.includes(month))?.week ?? spec.week;
}

/** True when the spec is open at `minute` (0-1439) of `day`; pass `month` (1-12) to apply seasons. */
export function isOpenAt(spec: WeeklyHoursSpec, day: TownWeekday, minute: number, month?: number): boolean {
  const week = month === undefined ? spec.week : weekForMonth(spec, month);
  return week !== null && week[day].some(([open, close]) => minute >= open && minute < close);
}

/** Weekly open minutes of the typical week (ignores seasons). */
export function weeklyOpenMinutes(spec: WeeklyHoursSpec): number {
  let total = 0;
  for (const day of TOWN_WEEKDAYS) for (const [open, close] of spec.week[day]) total += close - open;
  return total;
}

/** Day code for an ISO `YYYY-MM-DD` date (UTC calendar, so no timezone drift). */
export function townWeekdayOf(isoDate: string): TownWeekday {
  const jsDay = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return TOWN_WEEKDAYS[(jsDay + 6) % 7]!;
}
