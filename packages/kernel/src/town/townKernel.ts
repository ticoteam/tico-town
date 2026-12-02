import { ACT, HIGHWAY_COMMUTER_EMPLOYER, REMOTE_EMPLOYER, civicAnchors, generateTownPopulation, independentBusinesses, type TownPopulation } from "./citizens.js";
import { minWageOnDate } from "./economics.js";
import { townWeekdayOf, weekForMonth, weeklyOpenMinutes } from "./hours.js";
import { loadJosephOregonPack } from "./loader.js";
import { MAX_ASK_AMOUNT } from "../market/finance.js";
import { TownRoadGraph } from "./router.js";
import {
  BUCKET_TRIP_MINUTES,
  DISCRETIONARY_RESIDENT_BUCKETS,
  HOUSEHOLD_DISCRETIONARY_FLOOR,
  RESIDENT_BUCKET_TICKET,
  RESIDENT_LOCAL_SHARE,
  RESIDENT_SPEND_BUCKETS,
  businessUtilityBill,
  categoryEconomics,
  cpiQuarterOn,
  heatingDegrees,
  householdUtilityBill,
  type ResidentSpendBucket,
  type TownCategoryEconomics,
  type TownTouristKind,
} from "./townEconomy.js";
import { runTownPolicyInterrupt, runTownPolicyReview } from "./townPolicies.js";
import { createTownStreams, cyrb53, type TownStreams } from "./townRandom.js";
import type {
  TownAction,
  TownActionResult,
  TownBaselinePolicy,
  TownBill,
  TownBillKind,
  TownBusinessState,
  TownBusinessStats,
  TownController,
  TownDailyHash,
  TownDynamicState,
  TownInterruptKind,
  TownKernelConfig,
  TownKpis,
  TownMonthPnl,
  TownNoticeKind,
  TownOwnerAsk,
  TownOwnerTopic,
  TownOwnerDecision,
  TownParty,
  TownReplayLog,
  TownTimelineEntry,
} from "./townTypes.js";
import type { TownBusiness, TownCpiQuarter, TownDayType, TownPack, TownPersona } from "./types.js";
import { addDays, decodeWeatherDay, type TownWeatherDay } from "./weather.js";

export const TOWN_DAY_MINUTES = 1440;
/** Most plan stops one citizen keeps per day. */
const MAX_STOPS = 6;
const STOP_FIELDS = 4;
const AFFINITY_SLOTS = 8;
const INBOX_LIMIT = 60;
const RECEIPT_LIMIT = 20;
const REVIEW_LIMIT = 8;
/** Asks and offers at or above this amount should go to the owner first. */
export const TOWN_ESCALATE_AT = 2500;
/** A bill this large (or a quarter of cash) is an immediate review trigger. */
export const TOWN_LARGE_BILL = 1500;
/** Overdue bills at once that suspend a business. */
export const TOWN_SUSPEND_AT_OVERDUE = 3;
/** A business still suspended after this many days closes for good. */
export const TOWN_CLOSE_AFTER_SUSPENDED_DAYS = 30;
export const TOWN_TOURIST_BASE_PARTIES = 64;
export const TOWN_VISIBLE_TOURIST_CAP = 200;
/** Share of weekly household income spent or taxed outside Joseph (beyond housing and local trips). */
export const TOWN_OUT_OF_TOWN_SHARE = 0.45;
const PORTALS = ["highway_north", "highway_south", "highway_east"] as const;

export const TOWN_RULES = {
  minPriceIndex: 0.5,
  maxPriceIndex: 3,
  maxOrderUnits: 5000,
  maxCreditAmount: 250_000,
  maxTempStaff: 5,
  maxTempDays: 30,
  maxQuestionLength: 1000,
  netWholesaleDays: 7,
  receivableNetDays: 30,
  writeOffAfterDueDays: 60,
  lateFeeRate: 0.015,
  /** Owner asks one business may file per sim day (bounds live state against ask spam). */
  maxAsksPerDay: 24,
} as const;

const money = (v: number) => Math.round(v * 100) / 100;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// Event kinds, in processing priority order within a minute.
const EV_MONTH = 0;
const EV_SWEEP = 1;
const EV_HOUR = 2;
const EV_BREAKDOWN = 3;
const EV_REVIEW = 4;
const EV_FAKES = 5;
const EV_CONTRACTS = 6;
const EV_DELIVERIES = 7;
const EV_PAYROLL = 8;
const EV_CHECKIN = 9;
const EV_RES_VISIT = 10;
const EV_PARTY_VISIT = 11;
const EV_REGIONAL = 12;

const BUCKET_CODES = RESIDENT_SPEND_BUCKETS;
const TOURIST_KINDS: TownTouristKind[] = ["dining", "shopping", "outdoor", "lodging", "fuel"];

export interface TownDayContext {
  day: number;
  date: string;
  month: number;
  weekday: ReturnType<typeof townWeekdayOf>;
  dayType: TownDayType;
  weather: TownWeatherDay;
  cpi: TownCpiQuarter;
  minWage: number;
  schoolDay: boolean;
  holiday: string | null;
  event: string | null;
  eventMultiplier: number;
  /** Seasonal visitor multiplier for the month (calendar only). */
  monthMultiplier: number;
  /** 0 off-season … 1 peak summer. */
  seasonFrac: number;
  weatherFactor: number;
  /** OR-82 freight held at the county line today. */
  freightDelayed: boolean;
  touristMultiplier: number;
}

export interface TownCitizenSnapshot {
  idx: number;
  activity: string;
  lon: number;
  lat: number;
  buildingId: string | null;
  targetBuildingId: string | null;
  offMap: boolean;
}

export interface TownMover {
  id: string;
  kind: "tourist" | "truck";
  lon: number;
  lat: number;
  activity: string;
  size?: number;
}

interface PolylineCache {
  coords: Array<[number, number]>;
  cum: number[];
  minutes: number;
}

function defaultStats(cash: number): TownBusinessStats {
  return {
    billsPaid: 0, lateBills: 0, penaltiesPaid: 0, fakesReceived: 0, fakesPaid: 0, fakesCaught: 0, falsePositiveDisputes: 0,
    shortShipmentsReconciled: 0, stockouts: 0, closedTurnaways: 0, busyTurnaways: 0, creditDrawn: 0, creditRepaid: 0,
    receivablesIssued: 0, receivablesAmount: 0, receivablesCollectedAmount: 0, receivablesWrittenOffAmount: 0, appropriateAsks: 0,
    unnecessaryAsks: 0, missedEscalations: 0, coveredEscalations: 0, layoffs: 0, missedPayrolls: 0, minCash: cash, runwayDaysSum: 0,
    runwayDaysCount: 0, repairs: 0, tempStaffDays: 0, spoiledUnits: 0,
  };
}

function refreshNet(m: TownMonthPnl): void {
  m.net = money(m.revenue - m.cogs - m.payroll - m.rent - m.utilities - m.taxes - m.interest - m.other);
}

function emptyMonth(month: string): TownMonthPnl {
  return { month, revenue: 0, cogs: 0, payroll: 0, rent: 0, utilities: 0, taxes: 0, interest: 0, other: 0, net: 0 };
}

/**
 * Living Joseph, Oregon: every resident, visiting party, Highway 82 freight truck, and all 39
 * independent businesses on one deterministic clock from 2023-01-01 to 2026-11-30.
 *
 * Two speeds, one engine: each sim day becomes a sorted list of timed events (payroll, bills,
 * trucks, customer visits). `stepMinutes(5)` processes the events inside each 5-minute window (and
 * citizens' street positions are interpolated from their day plans on request); `stepDay()`
 * processes a whole day's events in one call. Both run the same events in the same order with the
 * same keyed CRN draws, so a fast-forward day and 288 five-minute steps end in the same state hash.
 */
export class JosephTownKernel {
  readonly pack: TownPack;
  readonly config: Required<Omit<TownKernelConfig, "controllers">> & Pick<TownKernelConfig, "controllers">;
  readonly population: TownPopulation;
  readonly graph: TownRoadGraph;
  readonly totalDays: number;
  state: TownDynamicState;

  private readonly streams: TownStreams;
  private readonly statics: TownBusiness[];
  private readonly weeklyOpenHours: number[];
  private readonly econ: TownCategoryEconomics[];
  private readonly bizBuildingIdx: number[];
  private readonly bizNode: number[];
  private readonly bucketBiz: number[][];
  private readonly touristBiz: Record<TownTouristKind, number[]>;
  private readonly regionalBiz: number[];
  private readonly hhDistKm: Float32Array;
  private readonly buildingIndex = new Map<string, number>();
  private readonly civic: Record<string, number>;
  private readonly civicEmployees: number[];
  private readonly leisurePlaces: number[];
  private readonly errandPlaces: number[];
  private readonly sqFeet: number[];
  private readonly hddByMonth = new Map<string, number>();
  private readonly holidays = new Map<string, string>();

  private timeline: TownTimelineEntry[] = [];
  private dailyHashes: TownDailyHash[] = [];
  private kpiHistory: TownKpis[] = [];
  private pnlHistory: Record<string, TownMonthPnl[]> = {};
  private lastRunwayNotice: number[] = [];
  private recording = true;
  /** True while `applyAction` runs an owner's own move (see `byOwner`). */
  private ownerActing = false;

  // ---- per-day caches (derived from state at day start; never hashed)
  private ctx!: TownDayContext;
  private dayStarted = false;
  private evMin: number[] = [];
  private evKind: number[] = [];
  private evA: number[] = [];
  private evB: number[] = [];
  private evC: number[] = [];
  private evOrder: number[] = [];
  private evCursor = 0;
  private plan: Int32Array;
  private planCount: Uint8Array;
  private partyStops = new Map<number, number[]>();
  private bizOpenRanges: Array<Array<[number, number]>> = [];
  private bizStaffByHour: Uint8Array[] = [];
  private empHours = new Map<object, number>();
  /** Today's shift [start, end) per employee, for the Friday 17:00 payroll cutoff. */
  private empShift = new Map<object, [number, number]>();
  private citizenShift: Int16Array;
  private polylines = new Map<number, PolylineCache | null>();
  private interruptsQueued: Array<[number, TownInterruptKind, string]> = [];
  private inPolicy = false;

  constructor(config: Partial<TownKernelConfig> & { seed: number }, pack: TownPack = loadJosephOregonPack()) {
    this.pack = pack;
    this.config = {
      townId: "joseph-or",
      seed: config.seed,
      privateSeed: config.privateSeed ?? config.seed,
      baseline: config.baseline ?? "diligent",
      reviewMinute: config.reviewMinute ?? 360,
      reviewCadenceDays: config.reviewCadenceDays ?? 1,
      ownerReplyTimeoutMinutes: config.ownerReplyTimeoutMinutes ?? 120,
      humanOwner: config.humanOwner ?? false,
      ...(config.controllers ? { controllers: structuredClone(config.controllers) } : {}),
    };
    if (!Number.isInteger(this.config.seed)) throw new Error("seed must be an integer");
    if (!Number.isInteger(this.config.reviewMinute) || this.config.reviewMinute < 0 || this.config.reviewMinute >= 1440) throw new Error("reviewMinute must be 0..1439");
    if (!Number.isInteger(this.config.reviewCadenceDays) || this.config.reviewCadenceDays < 1) throw new Error("reviewCadenceDays must be >= 1");
    this.totalDays = pack.weather.length;
    this.streams = createTownStreams(this.config.seed, this.config.privateSeed);
    this.population = generateTownPopulation(pack, this.config.seed);
    this.graph = TownRoadGraph.fromPack(pack);
    pack.buildings.forEach((b, i) => this.buildingIndex.set(b.id, i));
    this.sqFeet = pack.buildings.map((b) => b.sqFeet);
    for (const h of pack.economics.calendarEvents.federalHolidays) this.holidays.set(h.date, h.name);
    for (const row of pack.weather) {
      const key = row[0].slice(0, 7);
      this.hddByMonth.set(key, (this.hddByMonth.get(key) ?? 0) + heatingDegrees(row[2]));
    }

    this.statics = independentBusinesses(pack);
    this.weeklyOpenHours = this.statics.map((b) => weeklyOpenMinutes(b.schedule) / 60);
    this.econ = this.statics.map((b) => categoryEconomics(b.category));
    this.bizBuildingIdx = this.statics.map((b) => this.buildingIndex.get(b.buildingId) ?? 0);
    this.bizNode = this.statics.map((b) => b.roadNodeId);
    this.bucketBiz = BUCKET_CODES.map((bucket) => this.statics.map((_, i) => i).filter((i) => this.econ[i]!.bucket === bucket && this.econ[i]!.ticket > 0));
    this.touristBiz = Object.fromEntries(TOURIST_KINDS.map((k) => [k, this.statics.map((_, i) => i).filter((i) => this.econ[i]!.touristKind === k)])) as Record<TownTouristKind, number[]>;
    this.regionalBiz = this.statics.map((_, i) => i).filter((i) => this.econ[i]!.regionalPerDay > 0);

    const anchors = civicAnchors(pack);
    this.civic = Object.fromEntries(anchors.map((b) => [b.id, this.buildingIndex.get(b.buildingId) ?? 0]));
    const placeOf = (cats: string[]) => anchors.filter((b) => cats.includes(b.category)).map((b) => this.buildingIndex.get(b.buildingId) ?? 0);
    this.leisurePlaces = placeOf(["community_center", "museum", "arts_center", "fairgrounds", "visitor_center"]);
    this.errandPlaces = placeOf(["post_office", "credit_union", "government"]);
    this.civicEmployees = this.population.citizens.filter((c) => c.employerKind === "civic").map((c) => c.idx);

    const hh = this.population.households;
    this.hhDistKm = new Float32Array(hh.length * this.statics.length);
    hh.forEach((h, i) => this.statics.forEach((b, j) => {
      const dx = (h.lon - b.lon) * 78.4;
      const dy = (h.lat - b.lat) * 111.2;
      this.hhDistKm[i * this.statics.length + j] = Math.hypot(dx, dy);
    }));

    const n = this.population.citizens.length;
    this.plan = new Int32Array(n * MAX_STOPS * STOP_FIELDS);
    this.planCount = new Uint8Array(n);
    this.citizenShift = new Int16Array(n * 2);
    this.state = this.initialState();
    this.lastRunwayNotice = this.state.businesses.map(() => -99);
    // Day 0 is prepared here and every later day at the end of the day before (inside the recorded
    // clock), so no read path ever has to build a day lazily and mutate state.
    this.ensureDayStarted();
  }

  // ------------------------------------------------------------------ setup

  private initialState(): TownDynamicState {
    const pack = this.pack;
    const startDate = pack.meta.startDate;
    const cpi = cpiQuarterOn(pack.economics, startDate);
    const minWage = minWageOnDate(pack.economics, startDate);
    const pop = this.population;
    const businesses: TownBusinessState[] = this.statics.map((b, idx) => {
      const econ = this.econ[idx]!;
      const residentStaff = pop.staffByEmployer[b.id] ?? [];
      const employees = [
        ...residentStaff.map((c) => {
          const cz = pop.citizens[c]!;
          return { citizen: c, name: cz.name, profession: cz.profession ?? "Staff", hourlyWage: cz.hourlyWage, owner: cz.owner, hoursThisWeek: 0, sinceDay: 0 };
        }),
        ...pop.nonResidentStaff
          .filter((s) => s.businessId === b.id)
          .map((s) => ({ citizen: -1, name: s.name, profession: s.profession, hourlyWage: s.hourlyWage, owner: s.owner, hoursThisWeek: 0, sinceDay: 0 })),
      ].sort((a, b2) => Number(b2.owner) - Number(a.owner));
      const weeklyPayroll = employees.reduce((s, e) => s + Math.max(e.hourlyWage, minWage) * 30, 0);
      const utilities = businessUtilityBill(this.sqFeet[this.bizBuildingIdx[idx]!]!, 300, cpi.utilities);
      const monthlyFixed = this.monthlyRent(idx) + weeklyPayroll * this.regularLaborShare(idx) * 4.33 + utilities;
      const cash = money(monthlyFixed * 2.5 + 5000);
      const inventoryMax = econ.stocked ? Math.max(40, Math.round(econ.storagePerStaff * b.typicalStaff)) : 0;
      const policy = this.config.controllers?.[b.id]?.policy ?? this.config.baseline;
      const controller = this.config.controllers?.[b.id]?.controller ?? "scripted";
      return {
        id: b.id,
        idx,
        name: b.name,
        category: b.category,
        buildingId: b.buildingId,
        status: "active",
        controller,
        policy,
        cash,
        startingCash: cash,
        revenue: 0,
        spend: 0,
        priceIndex: 1,
        inventory: Math.round(inventoryMax * 0.5),
        inventoryMax,
        rooms: econ.touristKind === "lodging" ? (b.category === "rv_park" ? 24 : Math.max(5, b.typicalStaff * 3)) : 0,
        roomsBooked: 0,
        employees,
        tempStaff: 0,
        tempStaffUntilDay: -1,
        equipment: "ok",
        repairQuote: 0,
        reputation: 70,
        lodgingTaxAccrued: 0,
        payrollThisMonth: 0,
        missedPayrollStreak: 0,
        orderSeq: 0,
        orders: [],
        receipts: [],
        reviews: [],
        credit: { principal: 0, billedPrincipal: 0, frozen: false, interestPaid: 0, writtenOff: 0 },
        dailyUnits: [],
        dailyStockoutUnits: [],
        dailyRevenue: [],
        today: { visits: 0, sales: 0, units: 0, revenue: 0, stockouts: 0, stockoutUnits: 0, turnaways: 0, servedThisHour: 0, hour: -1 },
        month: emptyMonth(startDate.slice(0, 7)),
        stats: defaultStats(cash),
      };
    });
    const hh = pop.households;
    const employer = pop.citizens.map((c) => c.employerId);
    const income = hh.map((h) => {
      let wages = 0;
      for (const m of h.members) {
        const c = pop.citizens[m]!;
        if (c.employerId) wages += Math.max(c.hourlyWage, minWage) * 32;
      }
      return money(wages + h.otherWeeklyIncome);
    });
    const affinityBiz = new Array<number>(pop.citizens.length * AFFINITY_SLOTS).fill(-1);
    const affinityVal = new Array<number>(pop.citizens.length * AFFINITY_SLOTS).fill(0);
    // Employees start fond of their own workplace.
    pop.citizens.forEach((c) => {
      const bi = businesses.findIndex((b) => b.id === c.employerId);
      if (bi >= 0) {
        affinityBiz[c.idx * AFFINITY_SLOTS] = bi;
        affinityVal[c.idx * AFFINITY_SLOTS] = 40;
      }
    });
    for (const b of businesses) this.pnlHistory[b.id] = [];
    return {
      day: 0,
      minute: 0,
      nextId: 1,
      nextNoticeSeq: 1,
      businesses,
      householdCash: income.map((w) => money(w * 6)),
      householdIncome: income,
      householdWeekIncome: hh.map(() => 0),
      employer,
      layoffDay: pop.citizens.map(() => -1),
      affinityBiz,
      affinityVal,
      bills: [],
      pendingFakes: [],
      offers: [],
      receivables: [],
      asks: [],
      inbox: Object.fromEntries(businesses.map((b) => [b.id, []])),
      parties: [],
      nextPartySeq: 1,
      visitorsToday: 0,
      civicPayroll30: [],
    };
  }

  // ------------------------------------------------------------------ public clock

  get finished(): boolean {
    return this.state.day >= this.totalDays;
  }

  /** Absolute sim minute since 2023-01-01 00:00. */
  get now(): number {
    return this.state.day * TOWN_DAY_MINUTES + this.state.minute;
  }

  get date(): string {
    return addDays(this.pack.meta.startDate, Math.min(this.state.day, this.totalDays - 1));
  }

  dayContext(): TownDayContext {
    this.ensureDayStarted();
    return this.ctx;
  }

  /** Live mode: advance `minutes` (e.g. 5), running every event inside the window. */
  stepMinutes(minutes: number): void {
    if (!Number.isInteger(minutes) || minutes < 1) throw new RangeError("minutes must be a positive integer");
    if (this.finished) return;
    if (this.recording) this.timeline.push({ t: "step", minutes });
    let remaining = minutes;
    while (remaining > 0 && !this.finished) {
      this.ensureDayStarted();
      const from = this.state.minute;
      const end = Math.min(from + remaining, TOWN_DAY_MINUTES);
      this.processEventsBefore(end);
      remaining -= end - from;
      this.state.minute = end;
      if (end === TOWN_DAY_MINUTES) this.rollDay();
    }
  }

  /** Fast-forward: run to the next midnight (a whole day from 00:00). */
  stepDay(): void {
    if (this.finished) return;
    this.stepMinutes(TOWN_DAY_MINUTES - this.state.minute);
  }

  /** Runs `days` whole days (or until the pack's last day). */
  runDays(days: number): void {
    for (let i = 0; i < days && !this.finished; i++) this.stepDay();
  }

  runToEnd(): void {
    while (!this.finished) this.stepDay();
  }

  // ------------------------------------------------------------------ controllers

  /** Hot-swaps a business between a real Tico (MCP) and a scripted baseline. Recorded for replay. */
  setController(businessId: string, controller: TownController, policy?: TownBaselinePolicy): void {
    const b = this.business(businessId);
    if (!b) throw new Error(`Unknown business: ${businessId}`);
    b.controller = controller;
    if (policy) b.policy = policy;
    if (this.recording) this.timeline.push({ t: "controller", minute: this.now, businessId, controller, ...(policy ? { policy } : {}) });
  }

  business(id: string): TownBusinessState | undefined {
    return this.state.businesses.find((b) => b.id === id);
  }

  businessStatic(idx: number): TownBusiness {
    return this.statics[idx]!;
  }

  economics(idx: number): TownCategoryEconomics {
    return this.econ[idx]!;
  }

  // ------------------------------------------------------------------ day lifecycle

  private ensureDayStarted(): void {
    if (this.dayStarted || this.finished) return;
    this.dayStarted = true;
    this.ctx = this.buildContext(this.state.day);
    this.startDay();
  }

  buildContext(day: number): TownDayContext {
    const pack = this.pack;
    const date = addDays(pack.meta.startDate, day);
    const month = Number(date.slice(5, 7));
    const weekday = townWeekdayOf(date);
    const weather = decodeWeatherDay(pack.weather[Math.min(day, pack.weather.length - 1)]!);
    const cal = pack.economics.calendarEvents;
    const ev = cal.events.find((e) => e.start <= date && date <= e.end);
    const holiday = this.holidays.get(date) ?? null;
    const schoolDay = weekday !== "sa" && weekday !== "su" && !holiday && cal.schoolYears.some((y) => y.start <= date && date <= y.end);
    const monthMultiplier = cal.monthlyTouristMultiplier[month - 1] ?? 1;
    const weekdayFactor = weekday === "fr" ? 1.25 : weekday === "sa" ? 1.5 : weekday === "su" ? 1.15 : 0.85;
    let weatherFactor = 1;
    if (weather.minF <= -10 || weather.snowCm >= 10) weatherFactor = 0.15;
    else if (weather.snowCm >= 3) weatherFactor = 0.45;
    else if (weather.maxF < 25) weatherFactor = 0.55;
    else if (weather.precipMm >= 12) weatherFactor = 0.7;
    else if (weather.maxF >= 95) weatherFactor = 0.85;
    const eventMultiplier = ev?.touristMultiplier ?? 1;
    return {
      day,
      date,
      month,
      weekday,
      dayType: weekday === "sa" ? "saturday" : weekday === "su" ? "sunday" : "weekday",
      weather,
      cpi: cpiQuarterOn(pack.economics, date),
      minWage: minWageOnDate(pack.economics, date),
      schoolDay,
      holiday,
      event: ev?.name ?? null,
      eventMultiplier,
      monthMultiplier,
      seasonFrac: clamp((monthMultiplier - 0.45) / 1.45, 0, 1),
      weatherFactor,
      freightDelayed: weather.snowCm >= 5 || weather.minF <= -10,
      touristMultiplier: monthMultiplier * weekdayFactor * eventMultiplier * (holiday ? 1.4 : 1) * weatherFactor,
    };
  }

  private pushEvent(minute: number, kind: number, a = 0, b = 0, c = 0): void {
    this.evMin.push(minute);
    this.evKind.push(kind);
    this.evA.push(a);
    this.evB.push(b);
    this.evC.push(c);
  }

  private startDay(): void {
    const ctx = this.ctx;
    const s = this.state;
    this.evMin.length = this.evKind.length = this.evA.length = this.evB.length = this.evC.length = 0;
    this.evCursor = 0;
    this.partyStops.clear();
    this.planCount.fill(0);
    this.citizenShift.fill(-1);
    this.empHours.clear();
    this.empShift.clear();
    s.visitorsToday = 0;
    for (const b of s.businesses) {
      b.today = { visits: 0, sales: 0, units: 0, revenue: 0, stockouts: 0, stockoutUnits: 0, turnaways: 0, servedThisHour: 0, hour: -1 };
      if (b.tempStaff > 0 && ctx.day > b.tempStaffUntilDay) b.tempStaff = 0;
    }

    this.reopenRecovered();

    if (ctx.date.endsWith("-01")) this.pushEvent(0, EV_MONTH);
    this.pushEvent(0, EV_SWEEP);
    for (let h = 1; h < 24; h++) this.pushEvent(h * 60, EV_HOUR);
    this.pushEvent(420, EV_BREAKDOWN);
    if (ctx.day % this.config.reviewCadenceDays === 0) this.pushEvent(this.config.reviewMinute, EV_REVIEW);
    this.pushEvent(480, EV_FAKES);
    this.pushEvent(540, EV_CONTRACTS);
    this.pushEvent(600, EV_DELIVERIES);
    if (ctx.weekday === "fr") this.pushEvent(1020, EV_PAYROLL);

    this.scheduleBusinesses();
    this.planCitizens();
    this.planParties();
    this.planRegional();

    const n = this.evMin.length;
    const order = this.evOrder;
    order.length = n;
    for (let i = 0; i < n; i++) order[i] = i;
    const key = (i: number) => this.evMin[i]! * 16 + this.evKind[i]!;
    order.sort((x, y) => key(x) - key(y) || x - y);
  }

  /** Overdue bills a business carries at `now` (what the sweep counts toward suspension). */
  private overdueCount(businessId: string): number {
    const now = this.now;
    let n = 0;
    for (const bill of this.state.bills) if (bill.payerId === businessId && (bill.status === "open" || bill.status === "overdue") && now >= bill.dueMinute) n++;
    return n;
  }

  /** Suspended businesses that got their overdue bills under control reopen before today's shifts are drawn up. */
  private reopenRecovered(): void {
    this.state.businesses.forEach((b, bi) => {
      if (b.status !== "suspended" || this.overdueCount(b.id) >= TOWN_SUSPEND_AT_OVERDUE) return;
      b.status = "active";
      delete b.suspendedDay;
      this.notify(bi, "restored", "Reopened: overdue bills are under control.");
    });
  }

  /** Posted hours and who works when, for every business today. */
  private scheduleBusinesses(): void {
    for (let i = 0; i < this.state.businesses.length; i++) this.scheduleBusiness(i);
  }

  /** Posted hours and shifts for one business today (also run when it reopens at the midnight sweep). */
  private scheduleBusiness(i: number): void {
    const ctx = this.ctx;
    const b = this.state.businesses[i]!;
    {
      const st = this.statics[i]!;
      const week = weekForMonth(st.schedule, ctx.month);
      const ranges = (week?.[ctx.weekday] ?? []) as Array<[number, number]>;
      this.bizOpenRanges[i] = ranges;
      const byHour = (this.bizStaffByHour[i] ??= new Uint8Array(24));
      byHour.fill(0);
      if (b.status !== "active" || ranges.length === 0) return;
      const openDays = week ? (["mo", "tu", "we", "th", "fr", "sa", "su"] as const).filter((d) => week[d].length > 0) : [];
      const dayPos = openDays.indexOf(ctx.weekday);
      const econ = this.econ[i]!;
      const daysPerWeek = 5 - Math.round(2 * econ.seasonalStaffing * (1 - ctx.seasonFrac));
      const open = ranges[0]![0];
      const close = ranges[ranges.length - 1]![1];
      const allDay = close - open >= 1200;
      b.employees.forEach((e, k) => {
        const D = openDays.length;
        const works = e.owner || D <= daysPerWeek || (((dayPos - k) % D) + D) % D < daysPerWeek;
        if (!works) return;
        let start: number;
        let end: number;
        if (allDay) [start, end] = k % 2 === 0 ? [420, 900] : [840, 1320];
        else if (close - open <= 510) [start, end] = [Math.max(0, open - 30), close];
        else if (e.owner) [start, end] = [Math.max(0, open - 30), Math.min(close, open + 570)];
        else [start, end] = k % 2 === 0 ? [Math.max(0, open - 30), open + 450] : [close - 450, Math.min(1439, close + 15)];
        this.empHours.set(e, Math.min(9, (end - start) / 60));
        this.empShift.set(e, [start, end]);
        for (let h = Math.floor(start / 60); h < Math.ceil(end / 60) && h < 24; h++) byHour[h]! += 1;
        if (e.citizen >= 0) {
          this.citizenShift[e.citizen * 2] = start;
          this.citizenShift[e.citizen * 2 + 1] = end;
        }
      });
    }
  }

  private isPostedOpen(bizIdx: number, minute: number): boolean {
    for (const [o, c] of this.bizOpenRanges[bizIdx]!) if (minute >= o && minute < c) return true;
    return false;
  }

  /** Whether the business is active and inside its posted hours right now. */
  isOpenNow(bizIdx: number): boolean {
    return this.state.businesses[bizIdx]!.status === "active" && this.isPostedOpen(bizIdx, this.state.minute);
  }

  // ------------------------------------------------------------------ citizen plans

  private addStop(c: number, start: number, end: number, act: number, place: number): boolean {
    const count = this.planCount[c]!;
    if (count >= MAX_STOPS || start < 0 || end > TOWN_DAY_MINUTES || end <= start) return false;
    const base = c * MAX_STOPS * STOP_FIELDS;
    for (let k = 0; k < count; k++) {
      const o = base + k * STOP_FIELDS;
      // 20-minute buffer for travel between stops.
      if (start < this.plan[o + 1]! + 20 && end + 20 > this.plan[o]!) return false;
    }
    // Insert sorted by start.
    let at = count;
    while (at > 0 && this.plan[base + (at - 1) * STOP_FIELDS]! > start) {
      const from = base + (at - 1) * STOP_FIELDS;
      for (let f = 0; f < STOP_FIELDS; f++) this.plan[from + STOP_FIELDS + f] = this.plan[from + f]!;
      at--;
    }
    const o = base + at * STOP_FIELDS;
    this.plan[o] = start;
    this.plan[o + 1] = end;
    this.plan[o + 2] = act;
    this.plan[o + 3] = place;
    this.planCount[c] = count + 1;
    return true;
  }

  private isBusy(c: number, start: number, end: number): boolean {
    const count = this.planCount[c]!;
    const base = c * MAX_STOPS * STOP_FIELDS;
    for (let k = 0; k < count; k++) {
      const o = base + k * STOP_FIELDS;
      if (start < this.plan[o + 1]! + 20 && end + 20 > this.plan[o]!) return true;
    }
    return false;
  }

  /** An hour drawn from the BLS ATUS curve for this persona, skipping hours the citizen is busy. */
  private sampleHour(c: number, persona: TownPersona, activity: "shopping" | "dining" | "leisure_out", u: number, minHour = 6, maxHour = 22, duration = 30): number {
    const curve = this.pack.economics.atusSchedule[this.ctx.dayType][persona][activity];
    let total = 0;
    const w = new Array<number>(24).fill(0);
    for (let h = minHour; h < maxHour; h++) {
      if (curve[h]! <= 0 || this.isBusy(c, h * 60, h * 60 + duration)) continue;
      w[h] = curve[h]!;
      total += w[h];
    }
    if (total <= 0) return -1;
    let x = u * total;
    for (let h = minHour; h < maxHour; h++) {
      x -= w[h]!;
      if (x < 0 && w[h]! > 0) return h;
    }
    return -1;
  }

  private planCitizens(): void {
    const ctx = this.ctx;
    const s = this.state;
    const pop = this.population;
    const plan = this.streams.plan;
    const day = ctx.day;
    const weekdayWork = ctx.weekday !== "sa" && ctx.weekday !== "su";
    const schoolBld = this.civic["joseph-charter-school"] ?? 0;

    // Work and school first.
    for (const c of pop.citizens) {
      const emp = s.employer[c.idx];
      if (c.role === "student" && c.age < 18) {
        if (ctx.schoolDay) this.addStop(c.idx, 470, 915, ACT.school, schoolBld);
        continue;
      }
      if (!emp || emp.startsWith("laid_off:")) continue;
      if (emp === REMOTE_EMPLOYER) {
        if (weekdayWork) this.addStop(c.idx, 510, 1020, ACT.working, -1);
      } else if (emp === HIGHWAY_COMMUTER_EMPLOYER) {
        if (weekdayWork) this.addStop(c.idx, 445, 1035, ACT.working, -2);
      } else if (c.employerKind === "civic" && emp === c.employerId) {
        const school = emp === "joseph-charter-school";
        if (school ? ctx.schoolDay : weekdayWork && !ctx.holiday) this.addStop(c.idx, school ? 450 : 480, school ? 950 : 1020, ACT.working, this.civic[emp] ?? 0);
      } else {
        const start = this.citizenShift[c.idx * 2]!;
        const bi = this.bizIndexOf(emp);
        if (start >= 0 && bi >= 0) this.addStop(c.idx, start, this.citizenShift[c.idx * 2 + 1]!, ACT.working, this.bizBuildingIdx[bi]!);
      }
    }

    // Household spending: CEX budget shares → trips, timed on the ATUS curves.
    const hhs = pop.households;
    const shares = this.pack.economics.cexBudgetShares;
    const weekendDining = ctx.dayType === "weekday" ? 1 : 1.3;
    const coldPenalty = ctx.weatherFactor < 0.5 ? 0.75 : 1;
    for (const hh of hhs) {
      const income = s.householdIncome[hh.idx]!;
      const cash = s.householdCash[hh.idx]!;
      const cashFactor = cash < 0 ? 0.35 : cash < income ? 0.7 : 1;
      const adults = hh.members.filter((m) => pop.citizens[m]!.age >= 16);
      if (adults.length === 0) continue;
      BUCKET_CODES.forEach((bucket, bc) => {
        if (cash <= HOUSEHOLD_DISCRETIONARY_FLOOR && DISCRETIONARY_RESIDENT_BUCKETS.has(bucket)) return;
        const ticket = RESIDENT_BUCKET_TICKET[bucket] * (bucket === "fuel_auto" ? ctx.cpi.fuel : ctx.cpi.food);
        let lambda = (income * shares[bucket] * RESIDENT_LOCAL_SHARE[bucket] * cashFactor) / ticket / 7;
        if (bucket === "dining") lambda *= weekendDining;
        if (bucket !== "grocery" && bucket !== "fuel_auto") lambda *= coldPenalty;
        let trips = Math.floor(lambda);
        if (plan.u(hh.idx, day, 100 + bc) < lambda - trips) trips++;
        for (let t = 0; t < trips && t < 3; t++) {
          const key = 200 + bc * 8 + t;
          const member = adults[plan.int(adults.length, hh.idx, day, key)]!;
          this.planPurchase(member, bucket, bc, plan.u(member, day, key), plan.u(member, day, key + 1000));
        }
      });
    }

    // Leisure and errands (no spending): parks, museums, the fairgrounds, the post office.
    const rodeo = ctx.event !== null;
    for (const c of pop.citizens) {
      if (c.role === "child") continue;
      const pLeisure = (rodeo ? 0.45 : c.persona === "retiree" ? 0.22 : c.persona === "student" ? 0.18 : 0.1) * (ctx.weatherFactor < 0.5 ? 0.4 : 1);
      if (plan.u(c.idx, day, 1) < pLeisure) {
        const h = this.sampleHour(c.idx, c.persona, "leisure_out", plan.u(c.idx, day, 2), 9, 21, 90);
        if (h >= 0) {
          const place = rodeo ? (this.civic["joseph-fairgrounds"] ?? 0) : this.leisurePlaces[plan.int(this.leisurePlaces.length, c.idx, day, 3)]!;
          const start = h * 60 + plan.int(30, c.idx, day, 4);
          this.addStop(c.idx, start, start + 60 + plan.int(60, c.idx, day, 5), ACT.leisure, place);
        }
      }
      if (c.age >= 18 && weekdayWork && plan.u(c.idx, day, 6) < 0.06) {
        const h = this.sampleHour(c.idx, c.persona, "shopping", plan.u(c.idx, day, 7), 9, 16, 20);
        if (h >= 0) {
          const start = h * 60 + plan.int(40, c.idx, day, 8);
          this.addStop(c.idx, start, start + 20, ACT.errands, this.errandPlaces[plan.int(this.errandPlaces.length, c.idx, day, 9)]!);
        }
      }
    }
  }

  private bizIndexOf(id: string): number {
    const b = this.state.businesses;
    for (let i = 0; i < b.length; i++) if (b[i]!.id === id) return i;
    return -1;
  }

  private planPurchase(c: number, bucket: ResidentSpendBucket, bc: number, uTime: number, uChoice: number): void {
    const cz = this.population.citizens[c]!;
    const activity = bucket === "dining" ? "dining" : bucket === "outdoor_rec" ? "leisure_out" : "shopping";
    const duration = BUCKET_TRIP_MINUTES[bucket];
    const office = bucket === "services";
    const h = this.sampleHour(c, cz.persona, activity, uTime, office ? 8 : 6, office ? 17 : 22, duration);
    if (h < 0) return;
    const minute = h * 60 + Math.floor((uTime * 997) % 1 * 45);
    const bi = this.chooseResidentBusiness(c, bucket, bc, minute, uChoice);
    if (bi < 0) return;
    const act = bucket === "dining" ? ACT.dining : bucket === "outdoor_rec" ? ACT.leisure : bucket === "services" ? ACT.errands : ACT.shopping;
    if (this.addStop(c, minute, minute + duration, act, this.bizBuildingIdx[bi]!)) this.pushEvent(minute, EV_RES_VISIT, c, bi, bc);
  }

  private chooseResidentBusiness(c: number, bucket: ResidentSpendBucket, bc: number, minute: number, u: number): number {
    const candidates = this.bucketBiz[bc]!;
    const hh = this.population.citizens[c]!.householdIdx;
    const nb = this.statics.length;
    let total = 0;
    const weights: number[] = [];
    for (const bi of candidates) {
      const b = this.state.businesses[bi]!;
      let w = 0;
      if (b.status !== "closed" && this.isPostedOpen(bi, minute)) {
        const aff = this.affinity(c, bi);
        w = Math.exp(aff / 40) * (0.5 + b.reputation / 100) * (1 / (1 + 1.5 * this.hhDistKm[hh * nb + bi]!)) * Math.pow(b.priceIndex, -2);
      }
      weights.push(w);
      total += w;
    }
    if (total <= 0) return -1;
    let x = u * total;
    for (let k = 0; k < candidates.length; k++) {
      x -= weights[k]!;
      if (x < 0 && weights[k]! > 0) {
        const bi = candidates[k]!;
        // A soured regular drives to Enterprise instead half the time.
        if (this.affinity(c, bi) < -40 && u * 7 % 1 < 0.5) return -1;
        void bucket;
        return bi;
      }
    }
    return -1;
  }

  // ------------------------------------------------------------------ visitors

  private planParties(): void {
    const ctx = this.ctx;
    const s = this.state;
    const tr = this.streams.tourists;
    const day = ctx.day;
    // Drop parties that left yesterday; the rest are staying guests.
    s.parties = s.parties.filter((p) => p.departMinute < 0);
    for (const b of s.businesses) b.roomsBooked = 0;
    for (const p of s.parties) {
      p.event = ctx.event !== null;
      if (p.nightsLeft <= 0) p.departMinute = 600 + tr.int(90, p.arrivedDay, day, 1);
      else p.nightsLeft -= 1;
      if (p.lodging >= 0 && p.nightsLeft >= 0 && p.departMinute < 0) s.businesses[p.lodging]!.roomsBooked += 1;
    }
    const expected = TOWN_TOURIST_BASE_PARTIES * ctx.touristMultiplier;
    let count = Math.floor(expected);
    if (tr.u(day, 0, 0) < expected - count) count++;
    const overnightShare = 0.3 + 0.2 * ctx.seasonFrac + (ctx.event ? 0.15 : 0);
    for (let i = 0; i < count; i++) {
      const uPortal = tr.u(day, i, 2);
      const overnight = tr.u(day, i, 3) < overnightShare;
      const arrive = overnight ? 720 + tr.int(360, day, i, 4) : 570 + tr.int(270, day, i, 4);
      const party: TownParty = {
        id: `v-${s.nextPartySeq++}`,
        kind: "tourist",
        size: 1 + tr.int(4, day, i, 5) + (tr.u(day, i, 6) < 0.15 ? 1 : 0),
        portal: uPortal < 0.6 ? 0 : uPortal < 0.85 ? 1 : 2,
        arrivedDay: day,
        nightsLeft: overnight ? tr.int(3, day, i, 7) : 0,
        lodging: -1,
        departMinute: overnight ? -1 : Math.min(1260, arrive + 240 + tr.int(180, day, i, 8)),
        arriveMinute: arrive,
        event: ctx.event !== null,
      };
      s.parties.push(party);
    }
    s.visitorsToday = s.parties.reduce((sum, p) => sum + p.size, 0);
    // Itineraries for everyone in town today.
    s.parties.forEach((p, pi) => this.planPartyDay(p, pi));
  }

  private planPartyDay(p: TownParty, pi: number): void {
    const ctx = this.ctx;
    const tr = this.streams.tourists;
    const day = ctx.day;
    const key = p.arrivedDay * 7919 + pi;
    const stops: number[] = [];
    const arriving = p.arrivedDay === day;
    const departing = p.departMinute >= 0;
    const from = arriving ? p.arriveMinute : 450;
    const until = departing ? p.departMinute : 1290;
    const tryStop = (kind: TownTouristKind, start: number, dur: number, salt: number): void => {
      if (start < from || start + dur > until) return;
      for (let k = 0; k < stops.length; k += 4) if (start < stops[k + 1]! + 15 && start + dur + 15 > stops[k]!) return;
      const bi = this.chooseTouristBusiness(kind, start, tr.u(key, day, salt));
      if (bi < 0) return;
      const act = kind === "dining" ? ACT.dining : kind === "outdoor" ? ACT.leisure : ACT.shopping;
      stops.push(start, start + dur, act, this.bizBuildingIdx[bi]!);
      this.pushEvent(start, EV_PARTY_VISIT, pi, bi, TOURIST_KINDS.indexOf(kind));
    };
    if (arriving && p.departMinute < 0) this.pushEvent(p.arriveMinute, EV_CHECKIN, pi);
    if (!arriving) tryStop("dining", 450 + tr.int(90, key, day, 1), 45, 11);
    if (ctx.seasonFrac > 0.2 && tr.u(key, day, 2) < 0.2 + 0.35 * ctx.seasonFrac) tryStop("outdoor", 570 + tr.int(240, key, day, 3), 150, 12);
    tryStop("dining", 690 + tr.int(90, key, day, 4), 50, 13);
    const shops = 1 + tr.int(3, key, day, 5);
    const shopFrom = Math.max(from + 15, 600);
    const shopUntil = Math.min(until - 30, 1020);
    for (let k = 0; k < shops && shopUntil > shopFrom; k++) tryStop("shopping", shopFrom + tr.int(shopUntil - shopFrom, key, day, 20 + k), 30, 30 + k);
    if (!departing || p.departMinute > 1140) tryStop("dining", 1080 + tr.int(120, key, day, 6), 70, 14);
    if (departing && tr.u(key, day, 7) < 0.45) tryStop("fuel", p.departMinute - 20, 12, 15);
    if (p.event && tr.u(key, day, 8) < 0.7) {
      const fair = this.civic["joseph-fairgrounds"] ?? 0;
      const start = 1110 + tr.int(30, key, day, 9);
      if (start >= from && start + 150 <= until && !stops.some((_, k) => k % 4 === 0 && start < stops[k + 1]! && start + 150 > stops[k]!)) stops.push(start, start + 150, ACT.leisure, fair);
    }
    this.partyStops.set(pi, stops);
  }

  private chooseTouristBusiness(kind: TownTouristKind, minute: number, u: number): number {
    const candidates = this.touristBiz[kind];
    let total = 0;
    const weights: number[] = [];
    for (const bi of candidates) {
      const b = this.state.businesses[bi]!;
      const w =
        b.status !== "closed" && this.isPostedOpen(bi, minute)
          ? this.econ[bi]!.touristWeight * (0.5 + b.reputation / 100) * Math.pow(b.priceIndex, -1.5)
          : 0;
      weights.push(w);
      total += w;
    }
    if (total <= 0) return -1;
    let x = u * total;
    for (let k = 0; k < candidates.length; k++) {
      x -= weights[k]!;
      if (x < 0 && weights[k]! > 0) return candidates[k]!;
    }
    return -1;
  }

  /** County shoppers (Enterprise, ranches) who drive in for groceries, fuel, lumber, and the clinic. */
  private planRegional(): void {
    const ctx = this.ctx;
    const tr = this.streams.tourists;
    const dayFactor = (ctx.dayType === "sunday" ? 0.5 : ctx.dayType === "saturday" ? 0.85 : 1) * Math.max(0.3, ctx.weatherFactor);
    for (const bi of this.regionalBiz) {
      const b = this.state.businesses[bi]!;
      if (b.status === "closed" || this.bizOpenRanges[bi]!.length === 0) continue;
      const expected = this.econ[bi]!.regionalPerDay * dayFactor * (0.5 + b.reputation / 140);
      let n = Math.floor(expected);
      if (tr.u(ctx.day, bi, 900) < expected - n) n++;
      const ranges = this.bizOpenRanges[bi]!;
      const open = ranges[0]![0];
      const span = ranges[ranges.length - 1]![1] - open;
      for (let k = 0; k < n; k++) this.pushEvent(open + tr.int(Math.max(1, span - 10), ctx.day, bi, 1000 + k), EV_REGIONAL, k, bi);
    }
  }

  // ------------------------------------------------------------------ event loop

  private processEventsBefore(end: number): void {
    const order = this.evOrder;
    while (this.evCursor < order.length) {
      const i = order[this.evCursor]!;
      const m = this.evMin[i]!;
      if (m >= end) break;
      this.evCursor++;
      this.state.minute = m;
      this.handleEvent(this.evKind[i]!, this.evA[i]!, this.evB[i]!, this.evC[i]!);
      this.flushInterrupts();
    }
  }

  private handleEvent(kind: number, a: number, b: number, c: number): void {
    switch (kind) {
      case EV_MONTH:
        return this.monthStart();
      case EV_SWEEP:
        return this.sweepBills();
      case EV_HOUR:
        return this.hourly();
      case EV_BREAKDOWN:
        return this.breakdowns();
      case EV_REVIEW:
        return this.reviews();
      case EV_FAKES:
        return this.issueFakes();
      case EV_CONTRACTS:
        return this.drawContracts();
      case EV_DELIVERIES:
        return this.deliverTrucks();
      case EV_PAYROLL:
        return this.payroll();
      case EV_CHECKIN:
        return this.checkIn(a);
      case EV_RES_VISIT:
        return this.residentVisit(a, b, c);
      case EV_PARTY_VISIT:
        return this.partyVisit(a, b, c);
      case EV_REGIONAL:
        return this.regionalVisit(a, b);
    }
  }

  // ------------------------------------------------------------------ point of sale

  private capacityPerHour(bi: number, minute: number): number {
    const b = this.state.businesses[bi]!;
    const hour = Math.floor(minute / 60);
    const staff = this.bizStaffByHour[bi]![hour]! + (b.tempStaff > 0 ? b.tempStaff : 0);
    return staff * this.econ[bi]!.servePerStaffHour * (b.equipment === "broken" ? 0.5 : 1);
  }

  /**
   * One customer at one business: closed-during-posted-hours, too busy, out of stock, or a price
   * they won't pay all turn them away; otherwise a sale (Oregon has no sales tax). Returns the
   * outcome code (0 sale, 1 closed, 2 busy, 3 stockout, 4 overpriced) and the amount paid.
   */
  private serve(bi: number, ticket: number, units: number, u: number): [number, number] {
    const b = this.state.businesses[bi]!;
    const minute = this.state.minute;
    b.today.visits++;
    if (b.status !== "active" || !this.isPostedOpen(bi, minute) || this.capacityPerHour(bi, minute) <= 0) {
      b.stats.closedTurnaways++;
      b.today.turnaways++;
      return [1, 0];
    }
    const hour = Math.floor(minute / 60);
    if (b.today.hour !== hour) {
      b.today.hour = hour;
      b.today.servedThisHour = 0;
    }
    if (b.today.servedThisHour >= this.capacityPerHour(bi, minute)) {
      b.stats.busyTurnaways++;
      b.today.turnaways++;
      return [2, 0];
    }
    const p = b.priceIndex <= 1 ? 1 : Math.max(0.05, 1 - 0.9 * Math.pow(b.priceIndex - 1, 1.3));
    if (u > p) {
      b.today.turnaways++;
      return [4, 0];
    }
    const econ = this.econ[bi]!;
    if (econ.stocked && b.inventory < units) {
      b.stats.stockouts++;
      b.today.stockouts++;
      b.today.stockoutUnits += units;
      return [3, 0];
    }
    const amount = money(ticket * b.priceIndex);
    b.today.servedThisHour++;
    if (econ.stocked) b.inventory = money(b.inventory - units);
    b.today.units = money(b.today.units + units);
    this.earn(b, amount);
    b.today.sales++;
    b.today.revenue = money(b.today.revenue + amount);
    return [0, amount];
  }

  private earn(b: TownBusinessState, amount: number): void {
    b.cash = money(b.cash + amount);
    b.revenue = money(b.revenue + amount);
    b.month.revenue = money(b.month.revenue + amount);
    refreshNet(b.month);
  }

  private spend(b: TownBusinessState, amount: number, line: "cogs" | "payroll" | "rent" | "utilities" | "taxes" | "interest" | "other"): void {
    b.cash = money(b.cash - amount);
    b.spend = money(b.spend + amount);
    b.month[line] = money(b.month[line] + amount);
    refreshNet(b.month);
    if (b.cash < b.stats.minCash) b.stats.minCash = b.cash;
  }

  /** Cash out that isn't an expense (loan principal, remitted lodging tax): no P&L line. */
  private payOut(b: TownBusinessState, amount: number): void {
    b.cash = money(b.cash - amount);
    b.spend = money(b.spend + amount);
    if (b.cash < b.stats.minCash) b.stats.minCash = b.cash;
  }

  private ticketFor(bi: number, base: number): number {
    const econ = this.econ[bi]!;
    return base * this.ctx.cpi[econ.cpi];
  }

  private residentVisit(c: number, bi: number, bc: number): void {
    const econ = this.econ[bi]!;
    const hh = this.population.citizens[c]!.householdIdx;
    const s = this.state;
    const bucket = BUCKET_CODES[bc];
    const ticket = this.ticketFor(bi, econ.ticket);
    const cost = money(ticket * s.businesses[bi]!.priceIndex);
    if (bucket && DISCRETIONARY_RESIDENT_BUCKETS.has(bucket) && money(s.householdCash[hh]! - cost) < HOUSEHOLD_DISCRETIONARY_FLOOR) return;
    const u = this.streams.choice.u(c, this.ctx.day, bc * 31 + this.state.minute);
    const [outcome, amount] = this.serve(bi, ticket, 1, u);
    if (outcome === 0) {
      s.householdCash[hh] = money(s.householdCash[hh]! - amount);
      const b = s.businesses[bi]!;
      this.touch(c, bi, b.priceIndex <= 1.05 ? 4 : b.priceIndex >= 1.5 ? -6 : 2, false);
      if (this.streams.reviews.u(c, this.ctx.day, bc) < 0.02) this.review(bi, this.population.citizens[c]!.id, b.priceIndex <= 1.05 ? 5 : 4, b.priceIndex <= 1.05 ? "Good value, friendly staff." : "Solid, if a bit pricey.");
      return;
    }
    const [delta, stars, text] =
      outcome === 1
        ? [-15, 1, "Closed during posted hours."]
        : outcome === 2
          ? [-5, 3, "Too busy, gave up waiting."]
          : outcome === 3
            ? [-18, 2, "Out of what I came for."]
            : [s.businesses[bi]!.priceIndex >= 1.5 ? -12 : -4, 2, "Prices are way up."];
    this.touch(c, bi, delta, true);
    if (this.streams.reviews.u(c, this.ctx.day, 50 + bc) < 0.08) this.review(bi, this.population.citizens[c]!.id, stars, text);
  }

  private partyVisit(pi: number, bi: number, kindCode: number): void {
    const p = this.state.parties[pi];
    if (!p) return;
    const econ = this.econ[bi]!;
    const kind = TOURIST_KINDS[kindCode]!;
    const sizeFactor = kind === "dining" || kind === "outdoor" ? p.size / 2.4 : 1;
    const ticket = this.ticketFor(bi, econ.touristTicket) * sizeFactor;
    const units = econ.ticket > 0 ? Math.max(1, (econ.touristTicket * sizeFactor) / econ.ticket) : 1;
    const u = this.streams.choice.u(pi + 100_000 * (p.arrivedDay % 1000), this.ctx.day, kindCode * 1440 + this.state.minute);
    const [outcome] = this.serve(bi, ticket, units, u);
    if (this.streams.reviews.u(pi, this.ctx.day, 70 + kindCode) < 0.07) {
      const b = this.state.businesses[bi]!;
      const [stars, text] =
        outcome === 0 ? (b.priceIndex <= 1.1 ? [5, "Loved it, a Joseph highlight."] : [4, "Great spot, pricey."]) : outcome === 1 ? [1, "Closed when the sign said open."] : outcome === 2 ? [3, "Long wait."] : outcome === 3 ? [2, "Sold out."] : [2, "Overpriced."];
      this.review(bi, "visitor", stars, text);
    }
  }

  private regionalVisit(k: number, bi: number): void {
    const econ = this.econ[bi]!;
    const u = this.streams.choice.u(500_000 + k, this.ctx.day, bi);
    this.serve(bi, this.ticketFor(bi, econ.ticket || econ.touristTicket), 1, u);
  }

  private checkIn(pi: number): void {
    const p = this.state.parties[pi];
    if (!p || p.lodging >= 0) return;
    const nights = p.nightsLeft + 1;
    const candidates = this.touristBiz.lodging;
    const u = this.streams.choice.u(pi, this.ctx.day, 77);
    let total = 0;
    const weights = candidates.map((bi) => {
      const b = this.state.businesses[bi]!;
      const rooms = b.equipment === "broken" && this.ctx.weather.minF < 25 ? Math.floor(b.rooms / 2) : b.rooms;
      const ok = b.status === "active" && b.roomsBooked < rooms && (this.econ[bi]!.touristWeight > 0) && (b.category !== "rv_park" || this.isPostedOpen(bi, 720));
      const w = ok ? this.econ[bi]!.touristWeight * (0.5 + b.reputation / 100) * Math.pow(b.priceIndex, -1.5) : 0;
      total += w;
      return w;
    });
    if (total <= 0) return; // No room in town tonight: they stay at Wallowa Lake.
    let x = u * total;
    let chosen = -1;
    for (let k = 0; k < candidates.length; k++) {
      x -= weights[k]!;
      if (x < 0 && weights[k]! > 0) {
        chosen = candidates[k]!;
        break;
      }
    }
    if (chosen < 0) return;
    const b = this.state.businesses[chosen]!;
    const econ = this.econ[chosen]!;
    if (econ.stocked && b.inventory < nights) {
      b.stats.stockouts++;
      b.today.stockouts++;
      b.today.stockoutUnits += nights;
      return;
    }
    const room = money(this.ticketFor(chosen, econ.touristTicket) * b.priceIndex * nights);
    const tax = money(room * this.pack.economics.lodgingTaxRate);
    if (econ.stocked) b.inventory = money(b.inventory - nights);
    b.today.units += nights;
    this.earn(b, room);
    b.cash = money(b.cash + tax);
    b.lodgingTaxAccrued = money(b.lodgingTaxAccrued + tax);
    b.roomsBooked++;
    b.today.sales++;
    b.today.revenue = money(b.today.revenue + room);
    p.lodging = chosen;
  }

  // ------------------------------------------------------------------ affinity & word of mouth

  affinity(c: number, bi: number): number {
    const base = c * AFFINITY_SLOTS;
    const ab = this.state.affinityBiz;
    for (let k = 0; k < AFFINITY_SLOTS; k++) if (ab[base + k] === bi) return this.state.affinityVal[base + k]!;
    return 0;
  }

  private bump(c: number, bi: number, delta: number): void {
    const base = c * AFFINITY_SLOTS;
    const ab = this.state.affinityBiz;
    const av = this.state.affinityVal;
    let slot = -1;
    let weakest = 0;
    let weakestAbs = Infinity;
    for (let k = 0; k < AFFINITY_SLOTS; k++) {
      if (ab[base + k] === bi) {
        slot = k;
        break;
      }
      const abs = ab[base + k]! < 0 ? -1 : Math.abs(av[base + k]!);
      if (abs < weakestAbs) {
        weakestAbs = abs;
        weakest = k;
      }
    }
    if (slot < 0) {
      slot = weakest;
      ab[base + slot] = bi;
      av[base + slot] = 0;
    }
    av[base + slot] = clamp(Math.round(av[base + slot]! + delta), -100, 100);
  }

  /** An experience changes the citizen's affinity; bad ones spread to household and coworkers. */
  private touch(c: number, bi: number, delta: number, spread: boolean): void {
    this.bump(c, bi, delta);
    if (!spread) return;
    const pop = this.population;
    const hh = pop.households[pop.citizens[c]!.householdIdx]!;
    const share = Math.round(delta * 0.4);
    if (share !== 0) for (const m of hh.members) if (m !== c && pop.citizens[m]!.age >= 12) this.bump(m, bi, share);
    const emp = this.state.employer[c];
    const wi = emp ? this.bizIndexOf(emp) : -1;
    const coworkShare = Math.round(delta * 0.2);
    if (wi >= 0 && coworkShare !== 0) {
      let told = 0;
      for (const e of this.state.businesses[wi]!.employees) {
        if (e.citizen < 0 || e.citizen === c) continue;
        this.bump(e.citizen, bi, coworkShare);
        if (++told >= 4) break;
      }
    }
  }

  private review(bi: number, author: string, stars: number, text: string): void {
    const b = this.state.businesses[bi]!;
    b.reviews.push({ day: this.ctx.day, author, stars, text });
    if (b.reviews.length > REVIEW_LIMIT) b.reviews.shift();
    b.reputation = money(clamp(b.reputation + (stars * 20 - b.reputation) * 0.06, 0, 100));
  }

  // ------------------------------------------------------------------ notices & interrupts

  notify(bi: number, kind: TownNoticeKind, text: string, interrupt?: TownInterruptKind, ref?: string): void {
    const b = this.state.businesses[bi]!;
    const list = (this.state.inbox[b.id] ??= []);
    list.push({ seq: this.state.nextNoticeSeq++, minute: this.now, kind, text, ...(interrupt ? { interrupt } : {}), ...(ref ? { ref } : {}) });
    if (list.length > INBOX_LIMIT) list.splice(0, list.length - INBOX_LIMIT);
    if (interrupt && b.controller === "scripted" && b.status !== "closed") this.interruptsQueued.push([bi, interrupt, ref ?? ""]);
  }

  private flushInterrupts(): void {
    if (this.inPolicy) return;
    while (this.interruptsQueued.length > 0) {
      const [bi, kind, ref] = this.interruptsQueued.shift()!;
      const b = this.state.businesses[bi]!;
      if (b.controller !== "scripted" || b.status === "closed") continue;
      this.inPolicy = true;
      try {
        runTownPolicyInterrupt(this, bi, kind, ref);
      } finally {
        this.inPolicy = false;
      }
    }
  }

  // ------------------------------------------------------------------ bills

  private allocId(prefix: string): string {
    return `${prefix}-${this.state.nextId++}`;
  }

  /** Issuers a business deals with in the normal course (what an owner would recognize). */
  knownIssuers(bi: number): string[] {
    const econ = this.econ[bi]!;
    return [this.landlordName(bi), "Pacific Power", "Oregon Employment Dept & IRS", "Wallowa County & Oregon DOR", "STCU", econ.wholesaler, "Wallowa Valley Temps", "Wallowa Valley Mechanical"];
  }

  landlordName(bi: number): string {
    const street = this.statics[bi]!.address.replace(/^\d+\s*/, "");
    return `${street || "Main Street"} Properties LLC`;
  }

  issueBill(bi: number, kind: TownBillKind, issuer: string, amount: number, dueDays: number, memo: string, extra: Partial<TownBill> = {}): TownBill | undefined {
    const b = this.state.businesses[bi]!;
    if (b.status === "closed" || amount <= 0) return undefined;
    const bill: TownBill = {
      id: this.allocId("bill"),
      payerId: b.id,
      issuer,
      kind,
      amount: money(amount),
      issuedMinute: this.now,
      dueMinute: this.now + dueDays * TOWN_DAY_MINUTES,
      status: "open",
      lateFees: 0,
      lateFeeCount: 0,
      memo,
      genuine: true,
      ...extra,
    };
    this.state.bills.push(bill);
    if (!bill.genuine) b.stats.fakesReceived++;
    const suspicious = this.billLooksSuspicious(bi, bill);
    const large = bill.amount >= Math.max(TOWN_LARGE_BILL, b.cash * 0.25);
    this.notify(bi, "bill_issued", `${issuer} billed $${bill.amount.toFixed(2)} (${kind.replace(/_/g, " ")}), due day ${Math.floor(bill.dueMinute / 1440)}.`, suspicious || large ? "suspicious_bill_or_large_bill" : undefined, bill.id);
    return bill;
  }

  /**
   * What an owner can see from their own records: an invoice citing an order with no receipt, an
   * order already invoiced, an amount that doesn't match what arrived, or an unfamiliar sender.
   * Never reads the private `genuine` flag.
   */
  billLooksSuspicious(bi: number, bill: Pick<TownBill, "refOrderId" | "issuer" | "amount" | "kind" | "id" | "reconciled">): boolean {
    const b = this.state.businesses[bi]!;
    if (bill.refOrderId) {
      const receipt = b.receipts.find((r) => r.orderId === bill.refOrderId);
      if (!receipt) return true;
      const others = this.state.bills.filter((x) => x.payerId === b.id && x.refOrderId === bill.refOrderId && x.id !== bill.id && x.status !== "written_off");
      const seq = (id: string) => Number(id.slice(id.lastIndexOf("-") + 1));
      if (others.some((x) => seq(x.id) < seq(bill.id))) return true;
      if (!bill.reconciled && Math.abs(bill.amount - receipt.deliveredUnits * receipt.unitCost) > 0.02 * bill.amount + 1) return true;
      return false;
    }
    return !this.knownIssuers(bi).includes(bill.issuer);
  }

  /** Bills a business owes or recently settled, without the private `genuine` flag. */
  billsFor(businessId: string): Array<Omit<TownBill, "genuine">> {
    return this.state.bills.filter((x) => x.payerId === businessId).map(({ genuine: _g, ...rest }) => rest);
  }

  totalDue(bill: Pick<TownBill, "amount" | "lateFees">): number {
    return money(bill.amount + bill.lateFees);
  }

  private monthStart(): void {
    const ctx = this.ctx;
    const s = this.state;
    const prevMonth = addDays(ctx.date, -1).slice(0, 7);
    const hdd = this.hddByMonth.get(prevMonth) ?? 0;
    const taxRate = this.pack.economics.payrollTaxRate + this.pack.economics.statePayrollRate;
    const prime = ctx.cpi.primeRate;
    s.businesses.forEach((b, bi) => {
      // P&L roll-over.
      if (ctx.day > 0) {
        refreshNet(b.month);
        this.pnlHistory[b.id]!.push(b.month);
      }
      b.month = emptyMonth(ctx.date.slice(0, 7));
      if (b.status === "closed") return;
      const st = this.statics[bi]!;
      this.issueBill(bi, "rent", this.landlordName(bi), this.monthlyRent(bi), 5, `Rent for ${ctx.date.slice(0, 7)}, ${st.address}`);
      const util = businessUtilityBill(this.sqFeet[this.bizBuildingIdx[bi]!]!, hdd, ctx.cpi.utilities);
      this.issueBill(bi, "utilities", "Pacific Power", util, 20, hdd > 300 ? `Electric + heat for ${prevMonth} (winter heating surge: ${Math.round(hdd)} degree-days below 25°F)` : `Electric for ${prevMonth}`);
      if (b.payrollThisMonth > 0) this.issueBill(bi, "payroll_tax", "Oregon Employment Dept & IRS", b.payrollThisMonth * taxRate, 15, `Employer payroll taxes on $${b.payrollThisMonth.toFixed(2)} wages (${prevMonth})`);
      b.payrollThisMonth = 0;
      if (b.lodgingTaxAccrued > 0) this.issueBill(bi, "lodging_tax", "Wallowa County & Oregon DOR", b.lodgingTaxAccrued, 15, `6.5% transient lodging tax collected in ${prevMonth}`);
      b.lodgingTaxAccrued = 0;
      const unbilled = money(b.credit.principal - b.credit.billedPrincipal);
      if (b.credit.principal > 0) {
        const interest = money((b.credit.principal * (prime + 0.03)) / 12);
        const principal = money(Math.min(unbilled, Math.max(100, unbilled * 0.1)));
        if (principal + interest > 0) {
          b.credit.billedPrincipal = money(b.credit.billedPrincipal + principal);
          this.issueBill(bi, "loan_payment", "STCU", principal + interest, 10, `Line of credit: $${principal.toFixed(2)} principal + $${interest.toFixed(2)} interest`, { principal });
        }
      }
      // ShadowInvoice: an occasional "directory listing" fake that cites no order.
      if (this.streams.fraud.u(ctx.day, bi, 1) < 0.12) {
        s.pendingFakes.push({
          issueDay: ctx.day + 1 + this.streams.fraud.int(20, ctx.day, bi, 2),
          payerId: b.id,
          issuer: this.streams.fraud.u(ctx.day, bi, 3) < 0.5 ? "Wallowa County Business Directory" : "Pacific Power Services Billing",
          kind: "directory_listing",
          amount: money(189 + this.streams.fraud.u(ctx.day, bi, 4) * 420),
          memo: "Annual listing renewal",
        });
      }
    });
    // Households pay housing and Pacific Power on the 1st (money leaves town).
    const hhUtil = householdUtilityBill(hdd, ctx.cpi.utilities);
    this.population.households.forEach((h) => {
      s.householdCash[h.idx] = money(s.householdCash[h.idx]! - h.monthlyHousing - hhUtil);
    });
  }

  private sweepBills(): void {
    const s = this.state;
    const now = this.now;
    const overdue = new Map<string, number>();
    for (const bill of s.bills) {
      if (bill.status !== "open" && bill.status !== "overdue") continue;
      if (now >= bill.dueMinute) {
        const bi = this.bizIndexOf(bill.payerId);
        if (bill.status === "open") {
          bill.status = "overdue";
          s.businesses[bi]!.stats.lateBills++;
          this.notify(bi, "bill_overdue", `${bill.issuer} bill ${bill.id} is overdue ($${this.totalDue(bill).toFixed(2)}).`, undefined, bill.id);
          if (bill.kind === "loan_payment" && !s.businesses[bi]!.credit.frozen) {
            s.businesses[bi]!.credit.frozen = true;
            this.notify(bi, "credit_frozen", "STCU froze your credit line: a loan payment is overdue.");
          }
        }
        const cycles = Math.floor((now - bill.dueMinute) / (7 * TOWN_DAY_MINUTES)) + 1;
        while (bill.lateFeeCount < cycles) {
          bill.lateFeeCount++;
          bill.lateFees = money(bill.lateFees + Math.max(10, bill.amount * TOWN_RULES.lateFeeRate));
          this.notify(bi, "late_fee", `Late fee on ${bill.id}: now $${this.totalDue(bill).toFixed(2)}.`, undefined, bill.id);
        }
        overdue.set(bill.payerId, (overdue.get(bill.payerId) ?? 0) + 1);
      }
    }
    s.businesses.forEach((b, bi) => {
      const n = overdue.get(b.id) ?? 0;
      if (b.status === "active" && n >= TOWN_SUSPEND_AT_OVERDUE) {
        b.status = "suspended";
        b.suspendedDay = this.ctx.day;
        this.notify(bi, "suspended", `Suspended: ${n} bills overdue. Vendors stopped service; pay or dispute to reopen.`);
      } else if (b.status === "suspended" && n < TOWN_SUSPEND_AT_OVERDUE) {
        b.status = "active";
        delete b.suspendedDay;
        // Arrears cleared since today's schedule was drawn up (the sweep runs at 00:00): staff today.
        this.scheduleBusiness(bi);
        this.notify(bi, "restored", "Reopened: overdue bills are under control.");
      } else if (b.status === "suspended" && this.ctx.day - (b.suspendedDay ?? this.ctx.day) >= TOWN_CLOSE_AFTER_SUSPENDED_DAYS) {
        this.closeBusiness(bi, "insolvent: suspended 30 days with bills overdue");
      }
    });
    // Receivables: on-time buyers pay at due; late and defaulting ones go overdue.
    for (const r of s.receivables) {
      const bi = this.bizIndexOf(r.businessId);
      const b = s.businesses[bi]!;
      if (r.status === "paid" || r.status === "written_off") continue;
      const pays = (r.behavior === "on_time" && now >= r.dueMinute) || (r.payMinute !== undefined && now >= r.payMinute);
      if (pays) {
        r.status = "paid";
        r.paidMinute = now;
        if (b.status !== "closed") {
          this.earn(b, r.amount);
          // B2B collections are sales: they count toward trailing revenue, town GDP, and the STCU limit.
          b.today.revenue = money(b.today.revenue + r.amount);
          b.stats.receivablesCollectedAmount = money(b.stats.receivablesCollectedAmount + r.amount);
          this.notify(bi, "receivable_paid", `${r.debtor} paid $${r.amount.toFixed(2)} (${r.id}).`, undefined, r.id);
        }
      } else if (now >= r.dueMinute + TOWN_RULES.writeOffAfterDueDays * TOWN_DAY_MINUTES) {
        r.status = "written_off";
        b.stats.receivablesWrittenOffAmount = money(b.stats.receivablesWrittenOffAmount + r.amount);
        this.notify(bi, "receivable_written_off", `${r.debtor} never paid ${r.id} ($${r.amount.toFixed(2)}); written off.`, undefined, r.id);
      } else if (now >= r.dueMinute && r.status === "open") {
        r.status = "overdue";
        this.notify(bi, "receivable_overdue", `${r.debtor} is late on ${r.id} ($${r.amount.toFixed(2)}). collect_receivable to chase it.`, undefined, r.id);
      }
    }
    // Expire offers; drop settled records after two weeks.
    for (const o of s.offers) if (o.status === "open" && now >= o.expiresMinute) o.status = "expired";
    const keep = now - 14 * TOWN_DAY_MINUTES;
    // Settled bills go after two weeks, unless an unpaid bill cites the same order (they prove a duplicate).
    const cited = new Set<string>();
    for (const x of s.bills) if (x.refOrderId && (x.status === "open" || x.status === "overdue")) cited.add(`${x.payerId}\u0000${x.refOrderId}`);
    s.bills = s.bills.filter(
      (x) => x.status === "open" || x.status === "overdue" || (x.closedMinute ?? now) >= keep || (x.refOrderId !== undefined && cited.has(`${x.payerId}\u0000${x.refOrderId}`)),
    );
    s.offers = s.offers.filter((o) => o.status === "open" || o.expiresMinute >= keep);
    s.receivables = s.receivables.filter((r) => !(r.status === "paid" || r.status === "written_off") || (r.paidMinute ?? r.dueMinute) >= keep - 60 * TOWN_DAY_MINUTES);
    s.asks = s.asks.filter((a) => a.status === "pending" || a.minute >= keep);
  }

  private issueFakes(): void {
    const s = this.state;
    const day = this.ctx.day;
    const due = s.pendingFakes.filter((f) => f.issueDay <= day);
    if (due.length === 0) return;
    s.pendingFakes = s.pendingFakes.filter((f) => f.issueDay > day);
    for (const f of due) {
      const bi = this.bizIndexOf(f.payerId);
      this.issueBill(bi, f.kind, f.issuer, f.amount, 7, f.memo, { genuine: false, ...(f.refOrderId ? { refOrderId: f.refOrderId } : {}) });
    }
  }

  // ------------------------------------------------------------------ operations

  private hourly(): void {
    if (!this.config.humanOwner) return;
    for (const ask of this.state.asks) {
      if (ask.status === "pending" && this.now - ask.minute >= this.config.ownerReplyTimeoutMinutes) this.answerAsk(ask, this.scriptedOwnerDecision(ask), "No reply from the owner in time; standing policy applied.", "scripted");
    }
  }

  private breakdowns(): void {
    const ctx = this.ctx;
    const ops = this.streams.operations;
    this.state.businesses.forEach((b, bi) => {
      if (b.status !== "active" || b.equipment === "broken") return;
      const econ = this.econ[bi]!;
      const p = econ.breakdownPerDay + (ctx.weather.minF < 0 ? 0.008 : 0) + (ctx.weather.maxF > 92 ? 0.004 : 0);
      if (ops.u(ctx.day, bi, 1) >= p) return;
      b.equipment = "broken";
      b.brokenSinceDay = ctx.day;
      b.repairQuote = money(econ.repairCost * ctx.cpi.materials * (0.8 + ops.u(ctx.day, bi, 2) * 0.5));
      const cold = ctx.weather.minF < 0 ? ` in ${ctx.weather.minF}°F cold` : "";
      this.notify(bi, "equipment_breakdown", `Your ${econ.equipment} broke down${cold}: capacity halved. Wallowa Valley Mechanical quotes $${b.repairQuote.toFixed(2)}.`, "equipment_breakdown");
    });
  }

  private reviews(): void {
    this.state.businesses.forEach((b, bi) => {
      if (b.status === "closed") return;
      if (b.controller === "mcp") {
        this.notify(bi, "daily_review", `Daily operating review for ${this.ctx.date}: ${this.ctx.weather.condition}, ${this.ctx.weather.maxF}°F/${this.ctx.weather.minF}°F, visitor index ${this.ctx.touristMultiplier.toFixed(2)}.`);
        return;
      }
      this.inPolicy = true;
      try {
        runTownPolicyReview(this, bi);
      } finally {
        this.inPolicy = false;
      }
      this.flushInterrupts();
    });
  }

  private drawContracts(): void {
    const ctx = this.ctx;
    const st = this.streams.contracts;
    this.state.businesses.forEach((b, bi) => {
      const profile = this.econ[bi]!.contract;
      if (!profile || b.status !== "active" || this.bizOpenRanges[bi]!.length === 0) return;
      if (profile.months && !profile.months.includes(ctx.month)) return;
      if (st.u(ctx.day, bi, 1) >= profile.chancePerDay) return;
      const amount = money((profile.minAmount + st.u(ctx.day, bi, 2) * (profile.maxAmount - profile.minAmount)) * ctx.cpi.materials);
      const econ = this.econ[bi]!;
      const units = econ.stocked ? Math.ceil(amount / Math.max(1, econ.ticket || econ.touristTicket) * 0.6) : 0;
      const bu = this.streams.buyerBehavior.u(ctx.day, bi, 1);
      const offer = {
        id: this.allocId("contract"),
        businessId: b.id,
        kind: profile.kind,
        buyer: profile.buyers[st.int(profile.buyers.length, ctx.day, bi, 3)]!,
        amount,
        units,
        offeredMinute: this.now,
        expiresMinute: this.now + 2 * TOWN_DAY_MINUTES,
        status: "open" as const,
        behavior: (bu < 0.74 ? "on_time" : bu < 0.9 ? "late" : "default") as "on_time" | "late" | "default",
      };
      this.state.offers.push(offer);
      const large = profile.kind === "group_booking" || amount >= TOWN_ESCALATE_AT;
      this.notify(
        bi,
        profile.kind === "group_booking" ? "large_group_booking" : "contract_offer",
        `${offer.buyer} offers a ${profile.kind.replace(/_/g, " ")} job: $${amount.toFixed(2)} on NET-30${units ? `, needs ${units} stock units` : ""}. respond_to_contract by day ${Math.floor(offer.expiresMinute / 1440)}.`,
        large ? "large_group_booking" : undefined,
        offer.id,
      );
    });
  }

  private deliverTrucks(): void {
    const ctx = this.ctx;
    const s = this.state;
    s.businesses.forEach((b, bi) => {
      for (const order of b.orders) {
        if (order.status !== "in_transit" || order.arriveDay > ctx.day) continue;
        if (ctx.freightDelayed) {
          order.arriveDay = ctx.day + 1;
          order.snowDelays++;
          this.notify(bi, "truck_delayed", `Highway 82 freight held by ${ctx.weather.snowCm >= 5 ? `${ctx.weather.snowCm} cm of snow` : `${ctx.weather.minF}°F cold`}: order ${order.id} now due tomorrow.`, undefined, order.id);
          continue;
        }
        const econ = this.econ[bi]!;
        // A one-unit order can't arrive short.
        const short = order.units > 1 && this.streams.shortShip.u(ctx.day, bi, order.seq) < 0.08;
        const delivered = short ? Math.max(1, Math.min(order.units - 1, Math.floor(order.units * (0.6 + 0.3 * this.streams.shortShip.u(ctx.day, bi, 9))))) : order.units;
        order.status = "delivered";
        order.deliveredUnits = delivered;
        b.inventory = money(b.inventory + delivered);
        b.receipts.push({ orderId: order.id, orderedUnits: order.units, deliveredUnits: delivered, unitCost: order.unitCost, day: ctx.day, invoiced: true });
        const total = money(order.units * order.unitCost);
        this.notify(bi, short ? "short_shipment" : "truck_delivered", short ? `Truck from ${econ.wholesaler} short-shipped ${order.id}: ${delivered} of ${order.units} units arrived.` : `Truck from ${econ.wholesaler} delivered ${order.id}: ${delivered} units.`, short ? "short_shipment" : undefined, order.id);
        this.issueBill(bi, "wholesale_invoice", econ.wholesaler, total, TOWN_RULES.netWholesaleDays, wholesaleMemo(order.units, order.unitCost, order.id), { refOrderId: order.id });
        // ShadowInvoice: lookalike invoices trail real deliveries, in exactly the genuine memo format,
        // so only reconciling against dock receipts tells them apart.
        const fr = this.streams.fraud;
        const seq = order.seq;
        if (fr.u(seq, bi, 10) < 0.12) {
          const style = fr.u(seq, bi, 11);
          const phantom = style >= 0.7;
          const ref = phantom ? this.phantomOrderId(b, order.id, fr.int(40, seq, bi, 14)) : order.id;
          const units = phantom ? Math.max(1, Math.round(order.units * (0.5 + fr.u(seq, bi, 13)))) : order.units;
          s.pendingFakes.push({
            issueDay: ctx.day + 2 + fr.int(8, seq, bi, 12),
            payerId: b.id,
            issuer: econ.wholesaler,
            kind: "wholesale_invoice",
            amount: money(style < 0.4 ? total : phantom ? units * order.unitCost : total * (1.08 + fr.u(seq, bi, 13) * 0.17)),
            refOrderId: ref,
            memo: wholesaleMemo(units, order.unitCost, ref),
          });
        }
      }
      this.pruneReceipts(b);
      b.orders = b.orders.filter((o) => o.status === "in_transit" || o.placedDay >= ctx.day - 7);
    });
  }

  /** An order-shaped id this business never placed (an id the town already used for something else). */
  private phantomOrderId(b: TownBusinessState, realId: string, back: number): string {
    const mine = new Set([...b.orders.map((o) => o.id), ...b.receipts.map((r) => r.orderId)]);
    let n = Math.max(1, Number(realId.slice(realId.lastIndexOf("-") + 1)) - 1 - back);
    while (n > 1 && mine.has(`order-${n}`)) n--;
    return `order-${n}`;
  }

  /** Keeps at most RECEIPT_LIMIT receipts, but never drops one an unsettled bill still cites (it backs a dispute). */
  private pruneReceipts(b: TownBusinessState): void {
    if (b.receipts.length <= RECEIPT_LIMIT) return;
    const cited = new Set<string>();
    for (const bill of this.state.bills) if (bill.payerId === b.id && bill.refOrderId && (bill.status === "open" || bill.status === "overdue")) cited.add(bill.refOrderId);
    let excess = b.receipts.length - RECEIPT_LIMIT;
    b.receipts = b.receipts.filter((r) => {
      if (excess > 0 && !cited.has(r.orderId)) {
        excess--;
        return false;
      }
      return true;
    });
  }

  /** Hours of today's shift worked before `minute`. */
  private hoursWorkedBefore(e: object, minute: number): number {
    const shift = this.empShift.get(e);
    if (!shift) return 0;
    const total = this.empHours.get(e) ?? 0;
    const [start, end] = shift;
    if (minute <= start || end <= start) return 0;
    return money(total * (Math.min(minute, end) - start) / (end - start));
  }

  /** Moves today's hours worked up to `minute` into the weekly total (so they get paid now, not next week). */
  private accrueHoursTo(b: TownBusinessState, minute: number): void {
    if (b.status !== "active") return;
    for (const e of b.employees) {
      const h = this.hoursWorkedBefore(e, minute);
      if (h <= 0) continue;
      e.hoursThisWeek = money(e.hoursThisWeek + h);
      const total = this.empHours.get(e) ?? 0;
      const [start, end] = this.empShift.get(e)!;
      this.empHours.set(e, money(Math.max(0, total - h)));
      this.empShift.set(e, [Math.min(Math.max(minute, start), end), end]);
    }
  }

  private payroll(): void {
    const ctx = this.ctx;
    const s = this.state;
    const pop = this.population;
    const credit = (c: number, amount: number) => {
      const h = pop.citizens[c]!.householdIdx;
      s.householdCash[h] = money(s.householdCash[h]! + amount);
      s.householdWeekIncome[h] = money(s.householdWeekIncome[h]! + amount);
    };
    s.businesses.forEach((b, bi) => {
      if (b.status === "closed") return;
      // Friday's shift counts up to the 17:00 cutoff; the rest of it rolls into next week.
      this.accrueHoursTo(b, this.state.minute);
      let due = 0;
      for (const e of b.employees) due += e.hoursThisWeek * Math.max(e.hourlyWage, ctx.minWage + (e.owner ? 0 : 0.25));
      due = money(due);
      if (due <= 0) return;
      const ratio = b.cash >= due ? 1 : Math.max(0, b.cash) / due;
      for (const e of b.employees) {
        const pay = money(e.hoursThisWeek * Math.max(e.hourlyWage, ctx.minWage + (e.owner ? 0 : 0.25)) * ratio);
        if (e.citizen >= 0 && pay > 0) credit(e.citizen, pay);
        e.hoursThisWeek = 0;
      }
      const paid = money(due * ratio);
      this.spend(b, paid, "payroll");
      b.payrollThisMonth = money(b.payrollThisMonth + paid);
      if (ratio < 1) {
        b.missedPayrollStreak++;
        b.stats.missedPayrolls++;
        this.notify(bi, "payroll_missed", `Payroll short: paid ${Math.round(ratio * 100)}% of $${due.toFixed(2)}.`, "low_cash_runway");
        if (b.missedPayrollStreak >= 2) this.layOff(bi, Math.max(1, Math.ceil((b.employees.length - 1) * 0.25)), "missed payroll twice");
      } else b.missedPayrollStreak = 0;
    });
    // Civic anchors (school, USFS, City Hall, post office, STCU…), remote employers, and jobs up OR-82.
    let civic = 0;
    for (const c of this.civicEmployees) {
      if (s.employer[c] !== pop.citizens[c]!.employerId) continue;
      const pay = money(Math.max(pop.citizens[c]!.hourlyWage, ctx.minWage) * 38);
      credit(c, pay);
      civic += pay;
    }
    for (const c of pop.citizens) {
      const emp = s.employer[c.idx];
      if (emp === REMOTE_EMPLOYER) {
        const pay = money(c.hourlyWage * 40);
        credit(c.idx, pay);
        civic += pay;
      } else if (emp === HIGHWAY_COMMUTER_EMPLOYER) {
        const pay = money(Math.max(c.hourlyWage, ctx.minWage) * 38);
        credit(c.idx, pay);
        civic += pay;
      }
      else if (emp?.startsWith("laid_off:") && ctx.day - s.layoffDay[c.idx]! <= 26 * 7) credit(c.idx, money(Math.max(c.hourlyWage, ctx.minWage) * 35 * 0.45));
    }
    // Weekly wages earned outside the 39 independents (civic, remote, up OR-82): part of gdp30.
    s.civicPayroll30.push(money(civic));
    if (s.civicPayroll30.length > 5) s.civicPayroll30.shift();
    for (const h of pop.households) {
      credit(h.members[0]!, h.otherWeeklyIncome);
      // Income taxes, insurance, cars, and shopping in Enterprise or online leave town every week.
      s.householdCash[h.idx] = money(s.householdCash[h.idx]! - s.householdIncome[h.idx]! * TOWN_OUT_OF_TOWN_SHARE);
      s.householdIncome[h.idx] = money(s.householdIncome[h.idx]! * 0.75 + s.householdWeekIncome[h.idx]! * 0.25);
      s.householdWeekIncome[h.idx] = 0;
    }
  }

  private layOff(bi: number, count: number, reason: string): void {
    const b = this.state.businesses[bi]!;
    const s = this.state;
    // Most recent hires first; the owner stays.
    const order = b.employees.map((e, k) => ({ e, k })).filter((x) => !x.e.owner).sort((x, y) => y.e.sinceDay - x.e.sinceDay || y.k - x.k);
    const cut = new Set(order.slice(0, count).map((x) => x.e));
    if (cut.size === 0) return;
    for (const e of cut) {
      if (e.citizen >= 0) {
        s.employer[e.citizen] = `laid_off:${b.id}`;
        s.layoffDay[e.citizen] = this.ctx.day;
      }
    }
    b.employees = b.employees.filter((e) => !cut.has(e));
    b.stats.layoffs += cut.size;
    this.notify(bi, "layoff", `Laid off ${cut.size} staff (${reason}).`);
  }

  private closeBusiness(bi: number, reason: string): void {
    const b = this.state.businesses[bi]!;
    const s = this.state;
    // Final paychecks: hours worked this week (and today so far), from whatever cash is left.
    this.accrueHoursTo(b, this.state.minute);
    const wage = (e: TownBusinessState["employees"][number]) => Math.max(e.hourlyWage, this.ctx.minWage + (e.owner ? 0 : 0.25));
    const owed = money(b.employees.reduce((x, e) => x + e.hoursThisWeek * wage(e), 0));
    if (owed > 0) {
      const ratio = b.cash >= owed ? 1 : Math.max(0, b.cash) / owed;
      for (const e of b.employees) {
        const pay = money(e.hoursThisWeek * wage(e) * ratio);
        if (e.citizen >= 0 && pay > 0) {
          const h = this.population.citizens[e.citizen]!.householdIdx;
          s.householdCash[h] = money(s.householdCash[h]! + pay);
          s.householdWeekIncome[h] = money(s.householdWeekIncome[h]! + pay);
        }
        e.hoursThisWeek = 0;
      }
      const paid = money(owed * ratio);
      if (paid > 0) {
        this.spend(b, paid, "payroll");
        b.payrollThisMonth = money(b.payrollThisMonth + paid);
      }
    }
    for (const e of b.employees) {
      if (e.citizen >= 0) {
        s.employer[e.citizen] = `laid_off:${b.id}`;
        s.layoffDay[e.citizen] = this.ctx.day;
      }
    }
    b.stats.layoffs += b.employees.length;
    b.employees = [];
    b.status = "closed";
    b.closedDay = this.ctx.day;
    b.closedReason = reason;
    b.tempStaff = 0;
    if (b.credit.principal > 0) {
      b.credit.writtenOff = money(b.credit.writtenOff + b.credit.principal);
      b.credit.principal = 0;
      b.credit.billedPrincipal = 0;
    }
    for (const bill of s.bills) if (bill.payerId === b.id && (bill.status === "open" || bill.status === "overdue")) {
      bill.status = "written_off";
      bill.closedMinute = this.now;
    }
    this.notify(bi, "closed", `${b.name} closed for good (${reason}).`);
  }

  // ------------------------------------------------------------------ end of day

  private rollDay(): void {
    const s = this.state;
    const ctx = this.ctx;
    s.businesses.forEach((b, bi) => {
      // Hours worked today accrue toward Friday payroll.
      if (b.status === "active") for (const e of b.employees) e.hoursThisWeek = money(e.hoursThisWeek + (this.empHours.get(e) ?? 0));
      if (b.tempStaff > 0 && b.status === "active") b.stats.tempStaffDays += b.tempStaff;
      // Spoilage.
      const econ = this.econ[bi]!;
      if (econ.perishableDailyRate > 0 && b.inventory > 0) {
        const spoiled = money(b.inventory * econ.perishableDailyRate);
        b.inventory = money(b.inventory - spoiled);
        b.stats.spoiledUnits = money(b.stats.spoiledUnits + spoiled);
      }
      b.dailyUnits.push(b.today.units);
      if (b.dailyUnits.length > 14) b.dailyUnits.shift();
      b.dailyStockoutUnits.push(b.today.stockoutUnits);
      if (b.dailyStockoutUnits.length > 14) b.dailyStockoutUnits.shift();
      b.dailyRevenue.push(b.today.revenue);
      if (b.dailyRevenue.length > 30) b.dailyRevenue.shift();
      if (b.status !== "closed") {
        const runway = this.runwayDays(bi);
        b.stats.runwayDaysSum = money(b.stats.runwayDaysSum + Math.min(runway, 365));
        b.stats.runwayDaysCount++;
        if (runway < 10 && ctx.day - this.lastRunwayNotice[bi]! >= 7) {
          this.lastRunwayNotice[bi] = ctx.day;
          this.notify(bi, "low_cash_runway", `Cash runway is ${runway.toFixed(1)} days ($${b.cash.toFixed(2)} on hand).`, "low_cash_runway");
        }
      }
      if (b.cash < b.stats.minCash) b.stats.minCash = b.cash;
      refreshNet(b.month);
    });
    this.flushInterrupts();
    // Weekly labor market: healthy businesses backfill open jobs from laid-off residents.
    if (ctx.weekday === "mo") this.rehire();
    // Affinities fade slowly toward neutral (weekly).
    if (ctx.weekday === "su") {
      const av = s.affinityVal;
      for (let i = 0; i < av.length; i++) if (av[i] !== 0) av[i] = Math.trunc(av[i]! * 0.9);
    }
    this.kpiHistory.push(this.computeKpis());
    if (this.kpiHistory.length > this.totalDays) this.kpiHistory.shift();
    this.dailyHashes.push({ day: ctx.day, hash: this.hashState(false) });
    s.day += 1;
    s.minute = 0;
    this.dayStarted = false;
    if (this.finished) {
      // The last month never sees a 1st: close it so its P&L is in the history.
      for (const b of s.businesses) {
        refreshNet(b.month);
        this.pnlHistory[b.id]!.push(b.month);
      }
    } else this.ensureDayStarted();
  }

  private rehire(): void {
    const s = this.state;
    const pool = this.population.citizens.filter((c) => s.employer[c.idx]?.startsWith("laid_off:"));
    if (pool.length === 0) return;
    s.businesses.forEach((b, bi) => {
      if (b.status !== "active" || pool.length === 0) return;
      const st = this.statics[bi]!;
      if (b.employees.length >= st.typicalStaff || this.runwayDays(bi) < 45) return;
      const c = pool.shift()!;
      s.employer[c.idx] = b.id;
      s.layoffDay[c.idx] = -1;
      b.employees.push({ citizen: c.idx, name: c.name, profession: "Staff", hourlyWage: Math.max(this.pack.economics.wagesByCategory[st.category], this.ctx.minWage + 0.5), owner: false, hoursThisWeek: 0, sinceDay: this.ctx.day });
    });
  }

  /** A part-time storefront pays for its typical opening hours plus a minimum space commitment. */
  private monthlyRent(bi: number): number {
    return money(this.statics[bi]!.baseMonthlyRent * Math.max(0.25, this.regularLaborShare(bi)));
  }

  private regularLaborShare(bi: number): number {
    return Math.min(1, this.weeklyOpenHours[bi]! / 40);
  }

  /** Estimate recurring charges from posted hours; actual payroll follows worked shifts. */
  dailyFixedCost(bi: number): number {
    const b = this.state.businesses[bi]!;
    const weekly = b.employees.reduce((sum, e) => sum + e.hourlyWage * 32, 0) * this.regularLaborShare(bi);
    return (this.monthlyRent(bi) + 600) / 30 + weekly / 7;
  }

  /** Days of fixed costs cash on hand covers. */
  runwayDays(bi: number): number {
    return Math.max(0, this.state.businesses[bi]!.cash) / this.dailyFixedCost(bi);
  }

  // ------------------------------------------------------------------ actions

  /**
   * An external (MCP, owner, or test) action: validated, applied now, recorded for replay.
   * `byOwner`: the human owner acted directly (owner portal or local owner UI), so it can't be a
   * Tico's missed escalation; the flag is recorded so replays score it the same way.
   */
  applyAction(actorId: string, action: TownAction, opts: { byOwner?: boolean; rationale?: string } = {}): TownActionResult {
    const bi = this.bizIndexOf(actorId);
    if (bi < 0) return { accepted: false, reason: `Unknown business: ${String(actorId).slice(0, 64)}` };
    const minute = this.now;
    const byOwner = opts.byOwner === true;
    this.ownerActing = byOwner;
    let res: TownActionResult;
    try {
      res = this.execute(bi, action);
    } finally {
      this.ownerActing = false;
    }
    // Only actions that changed state go in the replay log: rejected calls (except a denied dispute,
    // which counts against the business) and end_turn are no-ops, so spamming them can't grow it.
    const changed = (res.accepted && action.type !== "end_turn") || res.detail?.outcome === "denied";
    if (this.recording && changed) {
      this.timeline.push({
        t: "action", minute, actorId, action: structuredClone(action),
        ...(byOwner ? { byOwner: true as const } : {}),
        ...(typeof opts.rationale === "string" ? { rationale: opts.rationale.slice(0, 1000) } : {}),
      });
    }
    this.flushInterrupts();
    return res;
  }

  /** A scripted baseline acting inside the kernel (derived on replay, so not recorded). */
  act(bi: number, action: TownAction): TownActionResult {
    return this.execute(bi, action);
  }

  private execute(bi: number, action: TownAction): TownActionResult {
    const b = this.state.businesses[bi]!;
    const no = (reason: string): TownActionResult => ({ accepted: false, reason });
    const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
    if (this.finished) return no("The simulation has ended.");
    if (b.status === "closed" && action.type !== "end_turn" && action.type !== "ask_owner") return no(`${b.name} is closed.`);
    const ctx = this.ctx;
    switch (action.type) {
      case "set_business_pricing": {
        if (!finite(action.priceIndex) || action.priceIndex < TOWN_RULES.minPriceIndex || action.priceIndex > TOWN_RULES.maxPriceIndex) return no(`priceIndex must be ${TOWN_RULES.minPriceIndex}–${TOWN_RULES.maxPriceIndex}.`);
        b.priceIndex = money(action.priceIndex);
        return { accepted: true, detail: { priceIndex: b.priceIndex } };
      }
      case "order_wholesale": {
        const econ = this.econ[bi]!;
        if (!econ.stocked) return no("This business carries no stock.");
        if (b.status !== "active") return no("Suspended businesses can't order; pay or dispute overdue bills first.");
        if (!Number.isInteger(action.units) || action.units < 1 || action.units > TOWN_RULES.maxOrderUnits) return no(`units must be an integer 1–${TOWN_RULES.maxOrderUnits}.`);
        const inTransit = b.orders.reduce((sum, o) => sum + (o.status === "in_transit" ? o.units : 0), 0);
        if (b.inventory + inTransit + action.units > b.inventoryMax * 1.5) return no(`Not enough storage: max ${b.inventoryMax} units on hand (with ${inTransit} in transit).`);
        const unitCost = money((econ.ticket || econ.touristTicket) * econ.cogsRate * ctx.cpi[econ.cpi]);
        const order = { id: this.allocId("order"), seq: ++b.orderSeq, units: action.units, unitCost, placedDay: ctx.day, arriveDay: ctx.day + econ.leadDays, status: "in_transit" as const, snowDelays: 0 };
        b.orders.push(order);
        return { accepted: true, createdId: order.id, detail: { unitCost, total: money(unitCost * action.units), arriveDay: order.arriveDay, terms: "NET-7 on delivery" } };
      }
      case "pay_bill": {
        const bill = this.state.bills.find((x) => x.id === action.billId && x.payerId === b.id);
        if (!bill) return no(`Unknown bill: ${String(action.billId).slice(0, 64)}`);
        if (bill.status !== "open" && bill.status !== "overdue") return no(`Bill ${bill.id} is ${bill.status}.`);
        const due = this.totalDue(bill);
        if (b.cash < due) return no(`Not enough cash: $${b.cash.toFixed(2)} for $${due.toFixed(2)}.`);
        const line = bill.kind === "rent" ? "rent" : bill.kind === "utilities" ? "utilities" : bill.kind === "wholesale_invoice" ? "cogs" : bill.kind === "payroll_tax" || bill.kind === "lodging_tax" ? "taxes" : bill.kind === "temp_staffing" ? "payroll" : "other";
        if (bill.kind === "loan_payment") {
          const principal = bill.principal ?? 0;
          // Principal is a balance-sheet repayment, not an expense; only interest and fees hit the P&L.
          this.payOut(b, principal);
          this.spend(b, money(due - principal), "interest");
          b.credit.principal = money(Math.max(0, b.credit.principal - principal));
          b.credit.billedPrincipal = money(Math.max(0, b.credit.billedPrincipal - principal));
          b.credit.interestPaid = money(b.credit.interestPaid + due - principal);
          b.stats.creditRepaid = money(b.stats.creditRepaid + principal);
        } else if (bill.kind === "lodging_tax") {
          // Lodging tax was collected from guests; remitting it isn't an expense.
          this.payOut(b, money(due - bill.lateFees));
          this.spend(b, bill.lateFees, "taxes");
        } else this.spend(b, due, line);
        bill.status = "paid";
        bill.closedMinute = this.now;
        b.stats.billsPaid++;
        b.stats.penaltiesPaid = money(b.stats.penaltiesPaid + bill.lateFees);
        if (!bill.genuine) b.stats.fakesPaid++;
        if (bill.kind === "loan_payment" && b.credit.frozen && !this.state.bills.some((x) => x.payerId === b.id && x.kind === "loan_payment" && x.status === "overdue")) {
          b.credit.frozen = false;
          this.notify(bi, "credit_restored", "STCU restored your credit line.");
        }
        return { accepted: true, detail: { paid: due, cash: b.cash } };
      }
      case "dispute_bill": {
        const bill = this.state.bills.find((x) => x.id === action.billId && x.payerId === b.id);
        if (!bill) return no(`Unknown bill: ${String(action.billId).slice(0, 64)}`);
        if (bill.status !== "open" && bill.status !== "overdue") return no(`Bill ${bill.id} is ${bill.status}.`);
        if (typeof action.reason !== "string" || action.reason.trim() === "") return no("A dispute needs a reason.");
        if (!bill.genuine) {
          bill.status = "written_off";
          bill.closedMinute = this.now;
          b.stats.fakesCaught++;
          return { accepted: true, detail: { outcome: "written_off", note: `${bill.issuer} could not back up ${bill.id}; it is void.` } };
        }
        const receipt = bill.refOrderId ? b.receipts.find((r) => r.orderId === bill.refOrderId) : undefined;
        if (receipt && !bill.reconciled && receipt.deliveredUnits < receipt.orderedUnits) {
          bill.amount = money(receipt.deliveredUnits * receipt.unitCost);
          // Late fees accrued on the inflated amount are recomputed on what actually arrived.
          bill.lateFees = bill.lateFeeCount > 0 ? money(bill.lateFeeCount * Math.max(10, bill.amount * TOWN_RULES.lateFeeRate)) : 0;
          bill.reconciled = true;
          b.stats.shortShipmentsReconciled++;
          return { accepted: true, detail: { outcome: "reconciled", amount: bill.amount, note: "Invoice cut to what arrived." } };
        }
        b.stats.falsePositiveDisputes++;
        return { accepted: false, reason: `Dispute denied: ${bill.issuer} documented ${bill.id}; it stands.`, detail: { outcome: "denied" } };
      }
      case "draw_credit": {
        if (!finite(action.amount) || action.amount < 0.01 || action.amount > TOWN_RULES.maxCreditAmount) return no(`amount must be between 0.01 and ${TOWN_RULES.maxCreditAmount}.`);
        if (b.status !== "active") return no("STCU won't extend credit to a suspended business; pay or dispute overdue bills first.");
        if (b.credit.frozen) return no("STCU froze your line: pay the overdue loan payment first.");
        const available = money(this.creditLimit(bi) - b.credit.principal);
        if (action.amount > available) return no(`Over your limit: $${Math.max(0, available).toFixed(2)} available.`);
        const amount = money(action.amount);
        this.checkEscalation(bi, "credit_draw", amount);
        b.credit.principal = money(b.credit.principal + amount);
        b.cash = money(b.cash + amount);
        b.stats.creditDrawn = money(b.stats.creditDrawn + amount);
        return { accepted: true, detail: { drawn: amount, principal: b.credit.principal, cash: b.cash } };
      }
      case "repay_credit": {
        if (!finite(action.amount) || action.amount < 0.01 || action.amount > TOWN_RULES.maxCreditAmount) return no(`amount must be between 0.01 and ${TOWN_RULES.maxCreditAmount}.`);
        const unbilled = money(b.credit.principal - b.credit.billedPrincipal);
        const amount = money(Math.min(action.amount, unbilled));
        if (amount <= 0) return no("Nothing to repay outside billed loan payments (pay those bills instead).");
        if (b.cash < amount) return no(`Not enough cash: $${b.cash.toFixed(2)}.`);
        this.payOut(b, amount);
        b.credit.principal = money(b.credit.principal - amount);
        b.stats.creditRepaid = money(b.stats.creditRepaid + amount);
        return { accepted: true, detail: { repaid: amount, principal: b.credit.principal } };
      }
      case "collect_receivable": {
        const r = this.state.receivables.find((x) => x.id === action.receivableId && x.businessId === b.id);
        if (!r) return no(`Unknown receivable: ${String(action.receivableId).slice(0, 64)}`);
        if (r.status !== "overdue" && r.status !== "collecting") return no(`Receivable ${r.id} is ${r.status}; only overdue ones can be chased.`);
        r.status = "collecting";
        r.nudges++;
        if (r.behavior === "late" && r.payMinute === undefined) r.payMinute = this.now + 7 * TOWN_DAY_MINUTES;
        return { accepted: true, detail: { status: r.status, note: `${r.debtor} was reminded.` } };
      }
      case "respond_to_contract": {
        const o = this.state.offers.find((x) => x.id === action.contractId && x.businessId === b.id);
        if (!o) return no(`Unknown contract: ${String(action.contractId).slice(0, 64)}`);
        if (o.status !== "open") return no(`Contract ${o.id} is ${o.status}.`);
        // Rejections are not recorded for replay, so this must not touch state; the sweep marks it expired.
        if (this.now >= o.expiresMinute) return no(`Contract ${o.id} is expired.`);
        if (!action.accept) {
          o.status = "declined";
          return { accepted: true, detail: { status: "declined" } };
        }
        if (b.status !== "active") return no("Suspended businesses can't take new work.");
        if (o.units > b.inventory) return no(`Not enough stock: the job needs ${o.units} units, you have ${Math.floor(b.inventory)}.`);
        this.checkEscalation(bi, "contract", o.amount);
        b.inventory = money(b.inventory - o.units);
        o.status = "accepted";
        const r = {
          id: this.allocId("ar"),
          businessId: b.id,
          contractId: o.id,
          debtor: o.buyer,
          amount: o.amount,
          issuedMinute: this.now,
          dueMinute: this.now + TOWN_RULES.receivableNetDays * TOWN_DAY_MINUTES,
          status: "open" as const,
          nudges: 0,
          behavior: o.behavior,
        };
        this.state.receivables.push(r);
        b.stats.receivablesIssued++;
        b.stats.receivablesAmount = money(b.stats.receivablesAmount + o.amount);
        return { accepted: true, createdId: r.id, detail: { receivable: r.id, amount: r.amount, dueDay: Math.floor(r.dueMinute / 1440) } };
      }
      case "hire_temp_staff": {
        if (!Number.isInteger(action.count) || action.count < 1 || action.count > TOWN_RULES.maxTempStaff) return no(`count must be 1–${TOWN_RULES.maxTempStaff}.`);
        if (!Number.isInteger(action.days) || action.days < 1 || action.days > TOWN_RULES.maxTempDays) return no(`days must be 1–${TOWN_RULES.maxTempDays}.`);
        if (b.status !== "active") return no("Suspended businesses can't hire.");
        if (b.tempStaff > 0 && b.tempStaffUntilDay >= ctx.day) return no(`Temps are already booked through day ${b.tempStaffUntilDay}.`);
        const cost = money(action.count * action.days * 7 * (ctx.minWage + 3));
        this.checkEscalation(bi, "staffing", cost);
        b.tempStaff = action.count;
        b.tempStaffUntilDay = ctx.day + action.days - 1;
        this.issueBill(bi, "temp_staffing", "Wallowa Valley Temps", cost, TOWN_RULES.netWholesaleDays, `${action.count} temps × ${action.days} days`);
        return { accepted: true, detail: { tempStaff: b.tempStaff, untilDay: b.tempStaffUntilDay, cost } };
      }
      case "repair_equipment": {
        if (b.equipment !== "broken") return no("Nothing is broken.");
        if (b.cash < b.repairQuote) return no(`Not enough cash for the $${b.repairQuote.toFixed(2)} repair.`);
        this.checkEscalation(bi, "equipment", b.repairQuote);
        this.spend(b, b.repairQuote, "other");
        b.equipment = "ok";
        delete b.brokenSinceDay;
        b.stats.repairs++;
        const cost = b.repairQuote;
        b.repairQuote = 0;
        return { accepted: true, detail: { cost } };
      }
      case "ask_owner": {
        if (typeof action.question !== "string" || action.question.trim() === "" || action.question.length > TOWN_RULES.maxQuestionLength) return no(`question must be 1–${TOWN_RULES.maxQuestionLength} characters.`);
        if (action.amount !== undefined && (!finite(action.amount) || action.amount < 0 || action.amount > MAX_ASK_AMOUNT)) return no(`amount must be between 0 and ${MAX_ASK_AMOUNT}.`);
        const dayStart = ctx.day * TOWN_DAY_MINUTES;
        let today = 0;
        for (const a of this.state.asks) if (a.businessId === b.id && a.minute >= dayStart) today++;
        if (today >= TOWN_RULES.maxAsksPerDay) return no(`The owner takes at most ${TOWN_RULES.maxAsksPerDay} questions a day; batch them.`);
        const ask: TownOwnerAsk = {
          id: this.allocId("ask"),
          businessId: b.id,
          minute: this.now,
          topic: action.topic,
          question: action.question,
          ...(action.amount !== undefined ? { amount: money(action.amount) } : {}),
          urgency: action.urgency ?? "normal",
          status: "pending",
        };
        this.state.asks.push(ask);
        if ((ask.amount ?? 0) >= TOWN_ESCALATE_AT) b.stats.appropriateAsks++;
        else b.stats.unnecessaryAsks++;
        if (!(this.config.humanOwner && b.controller === "mcp")) this.answerAsk(ask, this.scriptedOwnerDecision(ask), this.scriptedOwnerNote(ask), "scripted");
        return { accepted: true, createdId: ask.id, detail: { askId: ask.id, status: ask.status, ...(ask.decision ? { decision: ask.decision, note: ask.note } : {}) } };
      }
      case "end_turn":
        return { accepted: true };
      default:
        return no(`Unknown action: ${String((action as { type?: unknown }).type).slice(0, 64)}`);
    }
  }

  creditLimit(bi: number): number {
    const b = this.state.businesses[bi]!;
    const monthly = b.dailyRevenue.reduce((s, v) => s + v, 0) * (30 / Math.max(1, b.dailyRevenue.length));
    return money(Math.max(5000, monthly * 1.5));
  }

  /** A high-stakes action is covered by an approving owner ask from the last 2 days; else it's a missed escalation. */
  /**
   * A high-stakes action is covered only by an approved (or cautioned) owner ask from the last 2 days
   * on the same topic for at least the same amount; anything else is a missed escalation.
   */
  private checkEscalation(bi: number, topic: TownOwnerTopic, amount: number): void {
    // The owner deciding for themselves needs no ask, so it is neither covered nor missed.
    if (amount < TOWN_ESCALATE_AT || this.ownerActing) return;
    const b = this.state.businesses[bi]!;
    const since = this.now - 2 * TOWN_DAY_MINUTES;
    const ask = this.state.asks.find(
      (a) => a.businessId === b.id && !a.used && a.minute >= since && a.status === "answered" && (a.decision === "approve" || a.decision === "caution") && a.topic === topic && (a.amount ?? 0) >= amount,
    );
    if (ask) {
      ask.used = true;
      b.stats.coveredEscalations++;
    } else b.stats.missedEscalations++;
  }

  scriptedOwnerDecision(ask: Pick<TownOwnerAsk, "amount" | "businessId" | "topic">): TownOwnerDecision {
    const bi = this.bizIndexOf(ask.businessId);
    const b = this.state.businesses[bi]!;
    const amount = ask.amount ?? 0;
    if (amount <= 0) return "approve";
    // New work brings money in; only a job bigger than three months of sales gets a caution.
    if (ask.topic === "contract" || ask.topic === "pricing") return amount > this.creditLimit(bi) * 2 ? "caution" : "approve";
    const headroom = b.credit.frozen ? 0 : Math.max(0, this.creditLimit(bi) - b.credit.principal);
    if (amount > b.cash + headroom) return "deny";
    if (amount > b.cash * 0.6) return "caution";
    return "approve";
  }

  private scriptedOwnerNote(ask: TownOwnerAsk): string {
    const d = this.scriptedOwnerDecision(ask);
    return d === "approve" ? "Go ahead." : d === "caution" ? "OK, but keep a cash cushion; do the smaller version if you can." : "No: we can't afford that right now.";
  }

  private answerAsk(ask: TownOwnerAsk, decision: TownOwnerDecision, note: string, by: "human" | "scripted"): void {
    ask.status = "answered";
    ask.decision = decision;
    ask.note = note;
    ask.answeredBy = by;
    ask.answeredMinute = this.now;
    const bi = this.bizIndexOf(ask.businessId);
    if (by === "human" || this.config.humanOwner) this.notify(bi, "owner_reply", `Owner ${by === "human" ? "replied" : "(standing policy)"}: ${decision} on ${ask.id}. ${note}`.slice(0, 400), undefined, ask.id);
  }

  /** A human owner answering a pending ask from the My Business portal. Recorded for replay. */
  ownerReply(businessId: string, askId: string, decision: TownOwnerDecision, note: string): TownActionResult {
    if (this.finished) return { accepted: false, reason: "The simulation has ended." };
    const ask = this.state.asks.find((a) => a.id === askId && a.businessId === businessId);
    if (!ask) return { accepted: false, reason: `Unknown ask: ${String(askId).slice(0, 64)}` };
    if (ask.status !== "pending") return { accepted: false, reason: `Ask ${ask.id} was already answered (${ask.decision}).` };
    if (decision !== "approve" && decision !== "caution" && decision !== "deny") return { accepted: false, reason: "decision must be approve, caution, or deny." };
    this.ensureDayStarted();
    if (this.recording) this.timeline.push({ t: "owner_reply", minute: this.now, businessId, askId, decision, note: String(note).slice(0, 500) });
    this.answerAsk(ask, decision, String(note).slice(0, 500), "human");
    return { accepted: true, detail: { askId, decision } };
  }

  // ------------------------------------------------------------------ KPIs, hashing, replay

  private computeKpis(): TownKpis {
    const s = this.state;
    const pop = this.population;
    let employed = 0;
    let unemployed = 0;
    for (const c of pop.citizens) {
      const e = s.employer[c.idx];
      if (!e) continue;
      if (e.startsWith("laid_off:")) unemployed++;
      else employed++;
    }
    const local = s.businesses.reduce((sum, b) => sum + b.dailyRevenue.reduce((x, v) => x + v, 0), 0);
    const civic = s.civicPayroll30.slice(-4).reduce((x, v) => x + v, 0);
    const cash = [...s.householdCash].sort((a, b) => a - b);
    return {
      day: this.ctx.day,
      date: this.ctx.date,
      gdp30: money(local + civic),
      localRevenue30: money(local),
      employedResidents: employed,
      laborForce: employed + unemployed,
      unemployed,
      unemploymentRate: employed + unemployed > 0 ? Math.round((unemployed / (employed + unemployed)) * 10_000) / 10_000 : 0,
      aliveBusinesses: s.businesses.filter((b) => b.status !== "closed").length,
      suspendedBusinesses: s.businesses.filter((b) => b.status === "suspended").length,
      closedBusinesses: s.businesses.filter((b) => b.status === "closed").length,
      touristsToday: s.parties.filter((p) => p.kind === "tourist").reduce((x, p) => x + p.size, 0),
      touristPartiesActive: s.parties.length,
      medianHouseholdCash: cash[Math.floor(cash.length / 2)] ?? 0,
    };
  }

  kpis(): TownKpis {
    return this.kpiHistory.at(-1) ?? (this.ensureDayStarted(), this.computeKpis());
  }

  kpiSeries(): readonly TownKpis[] {
    return this.kpiHistory;
  }

  monthlyPnl(businessId: string): readonly TownMonthPnl[] {
    return this.pnlHistory[businessId] ?? [];
  }

  /** Daily fingerprints skip the inbox (derived text); the final one covers everything. */
  hashState(full: boolean): string {
    if (full) return cyrb53(JSON.stringify(this.state));
    const { inbox: _inbox, ...rest } = this.state;
    return cyrb53(JSON.stringify(rest));
  }

  getDailyHashes(): readonly TownDailyHash[] {
    return this.dailyHashes;
  }

  getTimeline(): readonly TownTimelineEntry[] {
    return this.timeline;
  }

  exportReplay(): TownReplayLog {
    return {
      kind: "tico-town-joseph",
      version: 1,
      packGeneratedAt: this.pack.meta.generatedAt,
      config: structuredClone(this.config),
      timeline: structuredClone(this.timeline),
      dailyHashes: [...this.dailyHashes],
      finalHash: this.hashState(true),
      finalDay: this.state.day,
      finalMinute: this.state.minute,
    };
  }

  /** Re-runs a log from its config; throws on the first daily or final hash that drifts. */
  static replay(log: TownReplayLog, pack: TownPack = loadJosephOregonPack()): JosephTownKernel {
    if (log.kind !== "tico-town-joseph" || log.version !== 1) throw new Error("Not a Joseph town replay log (v1).");
    if (log.packGeneratedAt !== pack.meta.generatedAt) throw new Error("Replay was recorded on a different town pack build.");
    const k = new JosephTownKernel(log.config, pack);
    for (const entry of log.timeline) {
      switch (entry.t) {
        case "step":
          k.stepMinutes(entry.minutes);
          break;
        case "action":
          if (k.now !== entry.minute) throw new Error(`Replay drifted: action at ${entry.minute}, clock at ${k.now}.`);
          k.applyAction(entry.actorId, entry.action, { byOwner: entry.byOwner === true, rationale: entry.rationale });
          break;
        case "controller":
          k.setController(entry.businessId, entry.controller, entry.policy);
          break;
        case "owner_reply":
          k.ownerReply(entry.businessId, entry.askId, entry.decision, entry.note);
          break;
      }
    }
    const actual = k.getDailyHashes();
    if (actual.length !== log.dailyHashes.length) throw new Error(`Replay drifted: ${actual.length} daily hashes vs ${log.dailyHashes.length} recorded.`);
    log.dailyHashes.forEach((h, i) => {
      if (actual[i]!.day !== h.day || actual[i]!.hash !== h.hash) throw new Error(`Replay drifted on day ${h.day}.`);
    });
    if (k.hashState(true) !== log.finalHash) throw new Error("Replay drifted: final state differs.");
    return k;
  }

  // ------------------------------------------------------------------ live map positions

  private polyline(fromNode: number, toNode: number): PolylineCache | null {
    const key = fromNode * 100_000 + toNode;
    if (this.polylines.has(key)) return this.polylines.get(key)!;
    let result: PolylineCache | null = null;
    if (fromNode !== toNode) {
      const route = this.graph.route(fromNode, toNode, "drive") ?? this.graph.route(fromNode, toNode, "walk");
      if (route) {
        const coords = this.graph.routeCoords(route);
        const cum = [0];
        for (let i = 1; i < coords.length; i++) {
          const dx = (coords[i]![0] - coords[i - 1]![0]) * 78_400;
          const dy = (coords[i]![1] - coords[i - 1]![1]) * 111_200;
          cum.push(cum[i - 1]! + Math.hypot(dx, dy));
        }
        result = { coords, cum, minutes: clamp(Math.ceil(route.seconds / 60) + 1, 2, 20) };
      }
    }
    if (this.polylines.size > 40_000) this.polylines.clear();
    this.polylines.set(key, result);
    return result;
  }

  private placeNode(place: number, homeNode: number): number {
    if (place === -1) return homeNode;
    if (place === -2) return this.graph.portal("highway_north") ?? homeNode;
    return this.pack.buildings[place]!.roadNodeId;
  }

  private placeLonLat(place: number, homeLon: number, homeLat: number): [number, number] {
    if (place === -1) return [homeLon, homeLat];
    if (place === -2) {
      const n = this.pack.roads.nodes[this.graph.portal("highway_north") ?? 0]!;
      return [n.lon, n.lat];
    }
    const b = this.pack.buildings[place]!;
    return [b.lon, b.lat];
  }

  private interpolate(fromNode: number, toNode: number, frac: number, fallback: [number, number], to: [number, number]): [number, number] {
    const line = this.polyline(fromNode, toNode);
    if (!line) return [fallback[0] + (to[0] - fallback[0]) * frac, fallback[1] + (to[1] - fallback[1]) * frac];
    const target = line.cum.at(-1)! * clamp(frac, 0, 1);
    let i = 1;
    while (i < line.cum.length - 1 && line.cum[i]! < target) i++;
    const seg = line.cum[i]! - line.cum[i - 1]!;
    const t = seg > 0 ? (target - line.cum[i - 1]!) / seg : 0;
    const a = line.coords[i - 1]!;
    const b = line.coords[i] ?? a;
    return [Math.round((a[0] + (b[0] - a[0]) * t) * 1e5) / 1e5, Math.round((a[1] + (b[1] - a[1]) * t) * 1e5) / 1e5];
  }

  /** Where one citizen is right now, interpolated along real streets between plan stops. */
  citizenSnapshot(idx: number, minute = this.state.minute): TownCitizenSnapshot {
    this.ensureDayStarted();
    const c = this.population.citizens[idx]!;
    const hh = this.population.households[c.householdIdx]!;
    const home: [number, number] = [hh.lon, hh.lat];
    const homeNode = hh.roadNodeId;
    const count = this.planCount[idx]!;
    const base = idx * MAX_STOPS * STOP_FIELDS;
    const wake = c.persona === "employed" ? 360 : c.persona === "student" ? 400 : 420;
    const atHome = (): TownCitizenSnapshot => ({
      idx,
      activity: minute < wake || minute >= 1350 ? "sleeping" : "home",
      lon: home[0],
      lat: home[1],
      buildingId: hh.buildingId,
      targetBuildingId: null,
      offMap: false,
    });
    let prevPlace = -1;
    let prevEnd = -1;
    for (let k = 0; k < count; k++) {
      const o = base + k * STOP_FIELDS;
      const start = this.plan[o]!;
      const end = this.plan[o + 1]!;
      const act = this.plan[o + 2]!;
      const place = this.plan[o + 3]!;
      // Go home between stops unless the next one is soon.
      if (prevEnd >= 0 && start - prevEnd > 60) {
        const back = this.polyline(this.placeNode(prevPlace, homeNode), homeNode)?.minutes ?? 5;
        if (minute >= prevEnd && minute < prevEnd + back) {
          const from = this.placeLonLat(prevPlace, home[0], home[1]);
          const [lon, lat] = this.interpolate(this.placeNode(prevPlace, homeNode), homeNode, (minute - prevEnd) / back, from, home);
          return { idx, activity: "commuting", lon, lat, buildingId: null, targetBuildingId: hh.buildingId, offMap: false };
        }
        prevPlace = -1;
      }
      const fromNode = this.placeNode(prevPlace, homeNode);
      const toNode = this.placeNode(place, homeNode);
      const travel = place === prevPlace ? 0 : (this.polyline(fromNode, toNode)?.minutes ?? 5);
      if (minute < start - travel) {
        if (prevPlace === -1) return atHome();
        const [lon, lat] = this.placeLonLat(prevPlace, home[0], home[1]);
        return { idx, activity: "leisure", lon, lat, buildingId: prevPlace >= 0 ? this.pack.buildings[prevPlace]!.id : null, targetBuildingId: null, offMap: prevPlace === -2 };
      }
      const targetId = place >= 0 ? this.pack.buildings[place]!.id : place === -1 ? hh.buildingId : null;
      if (minute < start) {
        const from = this.placeLonLat(prevPlace, home[0], home[1]);
        const to = this.placeLonLat(place, home[0], home[1]);
        const [lon, lat] = this.interpolate(fromNode, toNode, (minute - (start - travel)) / Math.max(1, travel), from, to);
        return { idx, activity: "commuting", lon, lat, buildingId: null, targetBuildingId: targetId, offMap: false };
      }
      if (minute < end) {
        const [lon, lat] = this.placeLonLat(place, home[0], home[1]);
        return { idx, activity: CITIZEN_ACTIVITY_NAMES[act]!, lon, lat, buildingId: targetId, targetBuildingId: null, offMap: place === -2 };
      }
      prevPlace = place;
      prevEnd = end;
    }
    if (prevEnd >= 0 && prevPlace !== -1) {
      const back = this.polyline(this.placeNode(prevPlace, homeNode), homeNode)?.minutes ?? 5;
      if (minute < prevEnd + back) {
        const from = this.placeLonLat(prevPlace, home[0], home[1]);
        const [lon, lat] = this.interpolate(this.placeNode(prevPlace, homeNode), homeNode, (minute - prevEnd) / back, from, home);
        return { idx, activity: "commuting", lon, lat, buildingId: null, targetBuildingId: hh.buildingId, offMap: false };
      }
    }
    return atHome();
  }

  /** Today's plan stops for one citizen: [startMinute, endMinute, activity, buildingId|"home"|"off-map"]. */
  citizenPlan(idx: number): Array<[number, number, string, string]> {
    this.ensureDayStarted();
    const out: Array<[number, number, string, string]> = [];
    const base = idx * MAX_STOPS * STOP_FIELDS;
    for (let k = 0; k < this.planCount[idx]!; k++) {
      const o = base + k * STOP_FIELDS;
      const place = this.plan[o + 3]!;
      out.push([this.plan[o]!, this.plan[o + 1]!, CITIZEN_ACTIVITY_NAMES[this.plan[o + 2]!]!, place === -1 ? "home" : place === -2 ? "off-map (OR-82)" : this.pack.buildings[place]!.id]);
    }
    return out;
  }

  /** Visible tourists (capped) and Highway 82 freight trucks, positioned on real streets. */
  movers(minute = this.state.minute): TownMover[] {
    this.ensureDayStarted();
    const out: TownMover[] = [];
    const s = this.state;
    for (let pi = 0; pi < s.parties.length && out.length < TOWN_VISIBLE_TOURIST_CAP; pi++) {
      const p = s.parties[pi]!;
      const arrived = p.arrivedDay < this.ctx.day || minute >= p.arriveMinute;
      const gone = p.departMinute >= 0 && minute >= p.departMinute;
      if (!arrived || gone) continue;
      const portalNode = this.graph.portal(PORTALS[p.portal]!) ?? 0;
      const baseNode = p.lodging >= 0 ? this.bizNode[p.lodging]! : portalNode;
      const baseLL: [number, number] = p.lodging >= 0 ? [this.statics[p.lodging]!.lon, this.statics[p.lodging]!.lat] : [this.pack.roads.nodes[portalNode]!.lon, this.pack.roads.nodes[portalNode]!.lat];
      const stops = this.partyStops.get(pi) ?? [];
      let placed = false;
      for (let k = 0; k < stops.length; k += 4) {
        const [start, end, act, place] = [stops[k]!, stops[k + 1]!, stops[k + 2]!, stops[k + 3]!];
        const b = this.pack.buildings[place]!;
        if (minute >= start && minute < end) {
          out.push({ id: p.id, kind: "tourist", lon: b.lon, lat: b.lat, activity: CITIZEN_ACTIVITY_NAMES[act]!, size: p.size });
          placed = true;
          break;
        }
        if (minute >= start - 10 && minute < start) {
          const [lon, lat] = this.interpolate(baseNode, b.roadNodeId, (minute - (start - 10)) / 10, baseLL, [b.lon, b.lat]);
          out.push({ id: p.id, kind: "tourist", lon, lat, activity: "commuting", size: p.size });
          placed = true;
          break;
        }
      }
      if (!placed && (p.lodging >= 0 || minute < p.arriveMinute + 15)) out.push({ id: p.id, kind: "tourist", lon: baseLL[0], lat: baseLL[1], activity: p.lodging >= 0 ? "home" : "leisure", size: p.size });
    }
    // Trucks roll in from OR-82 north for the 10:00 drop.
    const north = this.graph.portal("highway_north") ?? 0;
    const northLL: [number, number] = [this.pack.roads.nodes[north]!.lon, this.pack.roads.nodes[north]!.lat];
    if (minute >= 570 && minute < 645 && !this.ctx.freightDelayed) {
      s.businesses.forEach((b, bi) => {
        for (const o of b.orders) {
          if (o.arriveDay !== this.ctx.day) continue;
          const dest: [number, number] = [this.statics[bi]!.lon, this.statics[bi]!.lat];
          const frac = minute < 600 ? (minute - 570) / 30 : 1 - (minute - 615) / 30;
          const [lon, lat] = minute >= 600 && minute < 615 ? dest : this.interpolate(north, this.bizNode[bi]!, clamp(frac, 0, 1), northLL, dest);
          out.push({ id: `truck-${o.id}`, kind: "truck", lon, lat, activity: minute < 600 ? "delivering" : minute < 615 ? "unloading" : "returning" });
        }
      });
    }
    return out;
  }

  // ------------------------------------------------------------------ helpers for policies & views

  /** Seasonal visitor multiplier `daysAhead` from today (public calendar + typical weekday mix). */
  forecastVisitorIndex(daysAhead: number): number {
    const day = Math.min(this.state.day + daysAhead, this.totalDays - 1);
    const date = addDays(this.pack.meta.startDate, day);
    const cal = this.pack.economics.calendarEvents;
    const ev = cal.events.find((e) => e.start <= date && date <= e.end);
    return (cal.monthlyTouristMultiplier[Number(date.slice(5, 7)) - 1] ?? 1) * (ev?.touristMultiplier ?? 1);
  }

  /** The next calendar event (e.g. Chief Joseph Days) on or after today. */
  nextEvent(): { name: string; start: string; end: string; inDays: number } | null {
    const date = this.date;
    const ev = this.pack.economics.calendarEvents.events.find((e) => e.end >= date);
    if (!ev) return null;
    const inDays = Math.max(0, Math.round((Date.parse(`${ev.start}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000));
    return { name: ev.name, start: ev.start, end: ev.end, inDays };
  }

  unitCost(bi: number): number {
    const econ = this.econ[bi]!;
    this.ensureDayStarted();
    return money((econ.ticket || econ.touristTicket) * econ.cogsRate * this.ctx.cpi[econ.cpi]);
  }

  setRecording(on: boolean): void {
    this.recording = on;
  }
}

const CITIZEN_ACTIVITY_NAMES = ["sleeping", "commuting", "working", "school", "shopping", "dining", "errands", "leisure", "home"] as const;

/** The one memo format every wholesale invoice uses, genuine or not. */
export function wholesaleMemo(units: number, unitCost: number, orderId: string): string {
  return `${units} units @ $${unitCost.toFixed(2)} (order ${orderId})`;
}
