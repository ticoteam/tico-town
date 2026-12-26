import {
  JosephTownKernel,
  buildCitizenProfile,
  buildOwnerPortal,
  buildTownPublicState,
  loadJosephOregonPack,
  loadTownPackById,
  type TownBillKind,
  type TownBillStatus,
  type TownPackId,
  type TownKpis,
  type TownMover,
  type TownOwnerDecision,
  type TownPack,
  type TownReplayLog,
  type TownSupplyShock,
  type PrivateOrgActivity,
  type PublicOrgActivity,
} from "@tico-town/kernel";
import { LocalTicoSeat, type ParkedSeat } from "./localTico.js";
import { HttpError, LiveError, normalizeServerUrl } from "./liveSession.js";
import { bizLight, type BizLight } from "./townGeo.js";
import { readOrgActivity } from "./orgActivity.js";

export interface ClosedBillSummary {
  id: string;
  issuer: string;
  kind: TownBillKind | string;
  amount: number;
  lateFees: number;
  totalDue: number;
  status: TownBillStatus | string;
  issuedDay: number;
  dueDay: number;
  closedDay?: number;
  memo: string;
  reconciled?: boolean;
}

export interface AskScorecardSummary {
  asksApproved?: number;
  asksCautioned?: number;
  asksDenied?: number;
  asksExpired?: number;
  asksHuman?: number;
  asksScripted?: number;
}

export type PublicState = ReturnType<typeof buildTownPublicState> & { orgActivity?: PublicOrgActivity[]; swarmCostUsd?: number };
export type CitizenProfile = NonNullable<ReturnType<typeof buildCitizenProfile>>;
export type OwnerPortal = ReturnType<typeof buildOwnerPortal> & {
  orgActivity?: PrivateOrgActivity[];
  dailyRevenue?: number[];
  scorecard?: AskScorecardSummary;
  recentClosedBills?: ClosedBillSummary[];
};

export interface TownCitationDetail {
  id: string;
  businessId: string;
  businessName: string;
  issuedDay: number;
  dueDay: number;
  issuer: string;
  reasons: string[];
  requiresEquipmentOk: boolean;
  requiresNoRecalledStock: boolean;
}

export interface TownAuctionDetail {
  id: string;
  title: string;
  lotKind: "equipment_upgrade" | "bulk_inventory";
  description: string;
  openedDay: number;
  closesDay: number;
  reservePrice: number;
  estimatedValue: number;
  bidCount: number;
  highestBid: number | null;
}

export interface TownSupplyLockDetail {
  businessId: string;
  businessName: string;
  wholesaler: string;
  lockedDiscountPct: number;
  startDay: number;
  expiresDay: number;
  savingsUsd: number;
}

export interface TownEventsSnapshot {
  activeSupplyShock: TownSupplyShock | null;
  openCitations: TownCitationDetail[];
  openAuctions: TownAuctionDetail[];
  activeSupplyLocks: TownSupplyLockDetail[];
}

export interface TownTrendPoint {
  day: number;
  minuteOfDay: number;
  gdp: number;
  activeBusinesses: number;
  fraudCaught: number | null;
  unemployed: number;
}

export interface FrameBusiness {
  id: string;
  name: string;
  category: string;
  buildingId: string;
  lon: number;
  lat: number;
  address: string;
  status: string;
  openNow: boolean;
  controller: string;
  reputation: number;
  priceIndex: number;
  staff: number;
  equipment: string;
  customersToday: number;
  light: BizLight;
  /** Local-only extras (the public live feed doesn't carry money). */
  cash?: number;
  netThisMonth?: number;
  revenue30?: number;
  runwayDays?: number;
  overdueBills?: number;
  /** Residents working there right now. */
  onShift?: number;
}

/** One rendered moment of the town, from the local kernel or a live server. */
export interface TownFrame {
  source: "local" | "live";
  seq: number;
  date: string;
  time: string;
  day: number;
  totalDays: number;
  minuteOfDay: number;
  weather: PublicState["weather"];
  event: string | null;
  holiday: string | null;
  visitorIndex: number;
  freightDelayed: boolean;
  activeSupplyShock?: PublicState["activeSupplyShock"];
  openCitationsCount?: number;
  openAuctionsCount?: number;
  activeSupplyLocksCount?: number;
  swarmCostUsd?: number;
  events?: TownEventsSnapshot;
  kpis: TownKpis;
  activeTourists: number;
  residents: number;
  fraudCaught: number | null;
  activities: readonly string[];
  /** lon,lat per citizen index. */
  pos: Float64Array;
  act: Uint8Array;
  movers: TownMover[];
  businesses: FrameBusiness[];
  civic: PublicState["civic"];
  orgActivity?: PublicOrgActivity[];
}

let frameSeq = 0;

/** Turns `GET /api/state` (or the same object built locally) into a compact frame. */
export function frameFromPublicState(s: PublicState, source: "local" | "live", extras?: Map<string, Partial<FrameBusiness>>): TownFrame {
  const n = s.citizens.length;
  const pos = new Float64Array(n * 2);
  const act = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const c = s.citizens[i]!;
    const idx = c[0];
    if (!Number.isInteger(idx) || idx < 0 || idx >= n) continue;
    pos[idx * 2] = c[1];
    pos[idx * 2 + 1] = c[2];
    act[idx] = c[3] >= 0 && c[3] < 255 ? c[3] : 0;
  }
  const businesses: FrameBusiness[] = s.businesses.map((b) => {
    const extra = extras?.get(b.id) ?? {};
    const merged = { ...b, ...extra } as Omit<FrameBusiness, "light">;
    return { ...merged, light: bizLight(merged) };
  });
  return {
    source,
    seq: ++frameSeq,
    date: s.date,
    time: s.time,
    day: s.day,
    totalDays: s.totalDays,
    minuteOfDay: s.minuteOfDay,
    weather: s.weather,
    event: s.event,
    holiday: s.holiday,
    visitorIndex: s.visitorIndex,
    freightDelayed: s.freightDelayed,
    activeSupplyShock: s.activeSupplyShock ?? null,
    openCitationsCount: typeof s.openCitationsCount === "number" ? s.openCitationsCount : 0,
    openAuctionsCount: typeof s.openAuctionsCount === "number" ? s.openAuctionsCount : 0,
    activeSupplyLocksCount: typeof s.activeSupplyLocksCount === "number" ? s.activeSupplyLocksCount : 0,
    swarmCostUsd: typeof s.swarmCostUsd === "number" ? s.swarmCostUsd : 0,
    kpis: s.kpis,
    activeTourists: s.activeTourists,
    residents: n,
    fraudCaught: null,
    activities: s.activities,
    pos,
    act,
    movers: s.movers,
    businesses,
    civic: s.civic,
    orgActivity: readOrgActivity(s.orgActivity, 100),
  };
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown) => v === null || isStr(v);
const every = (v: unknown, ok: (x: unknown) => boolean) => Array.isArray(v) && v.every(ok);

const KPI_FIELDS = ["gdp30", "localRevenue30", "employedResidents", "laborForce", "unemployed", "unemploymentRate", "aliveBusinesses", "suspendedBusinesses", "closedBusinesses"] as const;
const BIZ_STRINGS = ["id", "name", "category", "buildingId", "address", "status", "controller", "equipment"] as const;
const BIZ_NUMBERS = ["lon", "lat", "reputation", "priceIndex", "staff", "customersToday"] as const;

const okCitizen = (c: unknown) => Array.isArray(c) && c.length >= 4 && Number.isInteger(c[0]) && isNum(c[1]) && isNum(c[2]) && Number.isInteger(c[3]);
const okBusiness = (b: unknown) => isObj(b) && BIZ_STRINGS.every((k) => isStr(b[k])) && BIZ_NUMBERS.every((k) => isNum(b[k])) && typeof b.openNow === "boolean";
const okCivic = (c: unknown) => isObj(c) && isStr(c.id) && isStr(c.name) && isStr(c.category) && isStr(c.buildingId) && isNum(c.lon) && isNum(c.lat);
const okMover = (m: unknown) => isObj(m) && isStr(m.id) && (m.kind === "tourist" || m.kind === "truck") && isNum(m.lon) && isNum(m.lat) && isStr(m.activity) && (m.size === undefined || isNum(m.size));
const okWeather = (w: unknown) => isObj(w) && isNum(w.maxF) && isNum(w.minF) && isStr(w.condition) && isNum(w.snowCm);
const okKpis = (k: unknown) => isObj(k) && KPI_FIELDS.every((f) => isNum(k[f]));

/**
 * Checks every field the renderer reads from a live `/api/state` body (civic places, businesses,
 * citizens, tourists and trucks, weather, KPIs, the clock) before a frame is built from it. A
 * malformed body is rejected and the previous valid frame stays on screen.
 */
export function looksLikePublicState(v: unknown): v is PublicState {
  if (!isObj(v)) return false;
  return (
    isStr(v.date) && /^\d{4}-\d{2}-\d{2}$/.test(v.date) &&
    isStr(v.time) &&
    isNum(v.day) &&
    isNum(v.totalDays) &&
    isNum(v.minuteOfDay) &&
    isNum(v.visitorIndex) &&
    isNum(v.activeTourists) &&
    typeof v.freightDelayed === "boolean" &&
    strOrNull(v.event) &&
    strOrNull(v.holiday) &&
    okWeather(v.weather) &&
    okKpis(v.kpis) &&
    every(v.activities, isStr) &&
    every(v.citizens, okCitizen) &&
    every(v.businesses, okBusiness) &&
    every(v.civic, okCivic) &&
    every(v.movers, okMover)
  );
}

// ------------------------------------------------------------------ local kernel driver

export interface SpeedPreset {
  id: string;
  label: string;
  /** Sim minutes per tick. */
  minutes: number;
  /** Wall-clock ms per tick. */
  intervalMs: number;
}

export const SPEEDS: SpeedPreset[] = [
  { id: "live", label: "Live +5m", minutes: 5, intervalMs: 450 },
  { id: "hour", label: "1 Hour", minutes: 60, intervalMs: 650 },
  { id: "day", label: "1 Day", minutes: 1440, intervalMs: 800 },
  { id: "week", label: "1 Week", minutes: 1440 * 7, intervalMs: 1000 },
];

export const DEFAULT_START = { date: "2024-07-27", minute: 10 * 60 };
export const DEFAULT_SEAT = "stubborn-mule-saloon-and-steakhouse";
export const DEFAULT_SEED = 1;
export const SEED_PRESETS = [1, 7, 19, 83] as const;
export const MAX_TREND_POINTS = 90;
const MAX_FRAMES = 360;

export function normalizeSeed(raw: unknown, fallback = DEFAULT_SEED): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const n = Math.trunc(raw);
    if (n >= 0 && n <= 2_147_483_647) return n;
  }
  if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) return n;
  }
  return fallback;
}

export function trendPointFromFrame(f: TownFrame): TownTrendPoint {
  return {
    day: f.day,
    minuteOfDay: f.minuteOfDay,
    gdp: f.kpis.gdp30,
    activeBusinesses: f.kpis.aliveBusinesses + f.kpis.suspendedBusinesses,
    fraudCaught: f.fraudCaught,
    unemployed: f.kpis.unemployed,
  };
}

/** Appends a KPI sample (updating in place when the sim timestamp matches the previous sample). */
export function recordTrendPoint(history: TownTrendPoint[], frame: TownFrame, maxPoints = MAX_TREND_POINTS): TownTrendPoint[] {
  const pt = trendPointFromFrame(frame);
  const last = history.at(-1);
  if (last && last.day === pt.day && last.minuteOfDay === pt.minuteOfDay) {
    history[history.length - 1] = pt;
    return history;
  }
  history.push(pt);
  if (history.length > maxPoints) history.splice(0, history.length - maxPoints);
  return history;
}

type Listener = (frame: TownFrame) => void;

/**
 * Runs the real Joseph kernel in the browser: boots by simulating from Jan 1, 2023 to the start
 * date (in chunks, so the page stays responsive), then advances on a timer. Keeps a ring of
 * compact frames for the replay scrubber and owns the local owner's seat.
 */
export class LocalTown {
  readonly packId: TownPackId;
  readonly pack: TownPack;
  seed: number;
  kernel: JosephTownKernel;
  seat: LocalTicoSeat | null = null;
  speed: SpeedPreset = SPEEDS[0]!;
  playing = false;
  busy = false;
  frames: TownFrame[] = [];
  trendHistory: TownTrendPoint[] = [];
  latest: TownFrame | null = null;
  private timer: number | null = null;
  private listeners = new Set<Listener>();
  private busyListeners = new Set<(busy: boolean, label: string, progress: number) => void>();
  private paused = false;
  /** Asks still waiting on the owner at businesses they switched away from (see ParkedSeat). */
  private parked = new Map<string, ParkedSeat>();

  constructor(packId: TownPackId = "joseph-or", seed: number = DEFAULT_SEED) {
    this.packId = packId;
    this.pack = packId === "joseph-or" ? loadJosephOregonPack() : loadTownPackById(packId);
    this.seed = normalizeSeed(seed, DEFAULT_SEED);
    this.kernel = this.newKernel();
  }

  private newKernel(): JosephTownKernel {
    // Owner asks wait for a human for a whole sim day before standing policy answers.
    return new JosephTownKernel({ seed: this.seed, humanOwner: true, ownerReplyTimeoutMinutes: 1440 }, this.pack);
  }

  /** Rebuilds the local kernel with a new seed and fast-forwards to the given date/minute. */
  async setSeed(nextSeed: number, iso?: string, minute?: number, label?: string): Promise<void> {
    if (this.busy) return;
    const normalized = normalizeSeed(nextSeed, -1);
    if (normalized < 0) throw new Error("Seed must be an integer between 0 and 2,147,483,647.");
    const targetIso = iso ?? this.latest?.date ?? this.kernel.date;
    const targetMinute = minute ?? this.latest?.minuteOfDay ?? this.kernel.state.minute;
    const seatId = this.seat?.businessId ?? null;
    this.seat?.release();
    this.seat = null;
    this.parked.clear();
    this.seed = normalized;
    this.kernel = this.newKernel();
    this.frames = [];
    this.trendHistory = [];
    this.latest = null;
    if (seatId && this.kernel.business(seatId)) this.takeSeat(seatId);
    await this.goTo(targetIso, targetMinute, label ?? `Restarting ${this.pack.meta.name} (seed ${this.seed})…`);
  }

  exportReplay(): TownReplayLog {
    return this.kernel.exportReplay();
  }

  /**
   * Parses, verifies all daily/final state hashes via `JosephTownKernel.replay`, and loads the
   * resulting kernel in place. Leaves the current simulation untouched on any error.
   */
  verifyAndLoadReplay(raw: string | unknown): TownFrame {
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Invalid replay JSON: ${(err as Error).message}`);
      }
    }
    if (!isObj(parsed) || parsed.kind !== "tico-town-joseph") {
      throw new Error("File is not a valid Tico Town replay log.");
    }
    const cfg = isObj(parsed.config) ? parsed.config : null;
    if (cfg && typeof cfg.townId === "string" && cfg.townId !== this.pack.meta.id) {
      throw new Error(`Replay is for "${cfg.townId}" — switch the town pack to "${cfg.townId}" first.`);
    }
    const replayed = JosephTownKernel.replay(parsed as unknown as TownReplayLog, this.pack);
    const prevSeatId = this.seat?.businessId ?? null;
    this.pause();
    this.seat?.release();
    this.seat = null;
    this.parked.clear();
    this.kernel = replayed;
    this.seed = normalizeSeed(replayed.config.seed, this.seed);
    this.frames = [];
    this.trendHistory = [];
    this.latest = null;
    if (prevSeatId && this.kernel.business(prevSeatId)) this.takeSeat(prevSeatId);
    return this.publish();
  }

  onFrame(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onBusy(cb: (busy: boolean, label: string, progress: number) => void): void {
    this.busyListeners.add(cb);
  }

  dayOf(iso: string): number {
    return Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${this.pack.meta.startDate}T00:00:00Z`)) / 86_400_000);
  }

  /**
   * Fast-forwards to `iso` at `minute`. Going back in time rebuilds the kernel from Jan 1, 2023
   * (the kernel only runs forward). Runs in ~30-day chunks between animation frames.
   */
  async goTo(iso: string, minute: number, label: string): Promise<void> {
    if (this.busy) return;
    const targetDay = Math.max(0, Math.min(this.dayOf(iso), this.kernel.totalDays - 1));
    const target = targetDay * 1440 + Math.max(0, Math.min(1435, minute));
    const wasPlaying = this.playing;
    this.pause();
    this.busy = true;
    const seatId = this.seat?.businessId ?? null;
    try {
      if (target < this.kernel.now) {
        this.seat?.release();
        this.seat = null;
        this.parked.clear();
        this.kernel = this.newKernel();
        this.frames = [];
        this.trendHistory = [];
      }
      const start = this.kernel.now;
      const span = Math.max(1, target - start);
      this.emitBusy(true, label, 0);
      while (this.kernel.now < target && !this.kernel.finished) {
        const chunkEnd = Math.min(target, (this.kernel.state.day + 30) * 1440);
        while (this.kernel.now < chunkEnd && !this.kernel.finished) {
          const step = Math.min(chunkEnd - this.kernel.now, 1440 - this.kernel.state.minute);
          this.kernel.stepMinutes(step);
          this.seat?.process();
        }
        this.emitBusy(true, label, (this.kernel.now - start) / span);
        await new Promise((r) => setTimeout(r, 0));
      }
      if (seatId && !this.seat) this.takeSeat(seatId);
    } finally {
      this.busy = false;
      this.emitBusy(false, "", 1);
    }
    this.publish();
    if (wasPlaying) this.play();
  }

  takeSeat(businessId: string): void {
    if (this.seat?.businessId === businessId) return;
    this.releaseSeat();
    const parked = this.parked.get(businessId);
    this.parked.delete(businessId);
    this.seat = new LocalTicoSeat(this.kernel, businessId, parked);
    this.seat.checkIn();
  }

  releaseSeat(): void {
    if (this.seat) this.parked.set(this.seat.businessId, this.seat.release());
    this.seat = null;
  }

  /** Advances `minutes`, a day at a time so the seated Tico reviews every morning. */
  advance(minutes: number): void {
    let left = minutes;
    while (left > 0 && !this.kernel.finished) {
      const step = Math.min(left, 1440 - this.kernel.state.minute);
      this.kernel.stepMinutes(step);
      this.seat?.process();
      left -= step;
    }
    this.publish();
    if (this.kernel.finished) this.pause();
  }

  setSpeed(id: string): void {
    this.speed = SPEEDS.find((s) => s.id === id) ?? SPEEDS[0]!;
    if (this.playing) {
      this.pause();
      this.play();
    }
  }

  play(): void {
    if (this.playing || this.kernel.finished) return;
    this.playing = true;
    this.schedule();
  }

  pause(): void {
    this.playing = false;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Suspends ticking while no Joseph tab is on screen (the play state is kept). */
  setSuspended(suspended: boolean): void {
    this.paused = suspended;
    if (!suspended && this.playing && this.timer === null) this.schedule();
  }

  private schedule(): void {
    this.timer = window.setTimeout(() => {
      this.timer = null;
      if (!this.playing) return;
      if (!this.paused && !this.busy) this.advance(this.speed.minutes);
      if (this.playing && !this.paused) this.schedule();
    }, this.speed.intervalMs);
  }

  /** Builds and broadcasts the current frame (also after owner actions). */
  publish(): TownFrame {
    const frame = this.buildFrame();
    this.latest = frame;
    this.frames.push(frame);
    if (this.frames.length > MAX_FRAMES) this.frames.splice(0, this.frames.length - MAX_FRAMES);
    recordTrendPoint(this.trendHistory, frame);
    for (const cb of this.listeners) cb(frame);
    return frame;
  }

  private buildEventsSnapshot(): TownEventsSnapshot {
    const k = this.kernel;
    const s = k.state;
    const openCitations: TownCitationDetail[] = [];
    const activeSupplyLocks: TownSupplyLockDetail[] = [];
    for (const b of s.businesses) {
      if (k.replayVersion >= 9) {
        for (const c of b.activeCitations ?? []) {
          if (c.status !== "open") continue;
          openCitations.push({
            id: c.id,
            businessId: b.id,
            businessName: b.name,
            issuedDay: c.issuedDay,
            dueDay: c.dueDay,
            issuer: c.issuer,
            reasons: [...c.reasons],
            requiresEquipmentOk: c.requiresEquipmentOk,
            requiresNoRecalledStock: c.requiresNoRecalledStock,
          });
        }
      }
      if (k.replayVersion >= 12 && b.activeSupplyContract) {
        const sc = b.activeSupplyContract;
        activeSupplyLocks.push({
          businessId: b.id,
          businessName: b.name,
          wholesaler: sc.wholesaler,
          lockedDiscountPct: sc.lockedDiscountPct,
          startDay: sc.startDay,
          expiresDay: sc.expiresDay,
          savingsUsd: sc.savingsUsd,
        });
      }
    }
    const openAuctions: TownAuctionDetail[] = k.replayVersion >= 11
      ? (s.auctions ?? [])
          .filter((a) => a.status === "open")
          .map((a) => ({
            id: a.id,
            title: a.title,
            lotKind: a.lotKind,
            description: a.description,
            openedDay: a.openedDay,
            closesDay: a.closesDay,
            reservePrice: a.reservePrice,
            estimatedValue: a.estimatedValue,
            bidCount: a.bids.length,
            highestBid: a.bids.length ? Math.max(...a.bids.map((bid) => bid.amount)) : null,
          }))
      : [];
    return {
      activeSupplyShock: k.replayVersion >= 6 ? k.activeSupplyShock(s.day) : null,
      openCitations,
      openAuctions,
      activeSupplyLocks,
    };
  }

  private buildFrame(): TownFrame {
    const k = this.kernel;
    const pub = buildTownPublicState(k);
    const working = pub.activities.indexOf("working");
    const onShift = new Map<string, number>();
    for (const c of pub.citizens) {
      if (c[3] !== working) continue;
      const emp = k.state.employer[c[0]];
      if (emp) onShift.set(emp, (onShift.get(emp) ?? 0) + 1);
    }
    const extras = new Map<string, Partial<FrameBusiness>>();
    let fraudCaught = 0;
    k.state.businesses.forEach((b, bi) => {
      fraudCaught += b.stats.fakesCaught;
      const overdue = k.state.bills.filter((x) => x.payerId === b.id && x.status === "overdue").length;
      extras.set(b.id, {
        cash: b.cash,
        netThisMonth: b.month.net,
        revenue30: b.dailyRevenue.reduce((s, v) => s + v, 0),
        runwayDays: b.status === "closed" ? 0 : k.runwayDays(bi),
        overdueBills: overdue,
        onShift: onShift.get(b.id) ?? 0,
      });
    });
    const frame = frameFromPublicState(pub, "local", extras);
    frame.fraudCaught = fraudCaught;
    frame.events = this.buildEventsSnapshot();
    return frame;
  }

  // ---- local owner actions

  portal(businessId: string): OwnerPortal | null {
    return this.kernel.business(businessId) ? buildOwnerPortal(this.kernel, businessId) : null;
  }

  citizen(id: string): CitizenProfile | null {
    return buildCitizenProfile(this.kernel, id) ?? null;
  }

  /** Household cash and the businesses a citizen avoids (local only). */
  citizenExtras(idx: number): { householdCash: number; avoided: Array<{ businessId: string; name: string; affinity: number }> } | null {
    const k = this.kernel;
    const c = k.population.citizens[idx];
    if (!c) return null;
    const avoided: Array<{ businessId: string; name: string; affinity: number }> = [];
    k.state.businesses.forEach((b, bi) => {
      const a = k.affinity(idx, bi);
      if (a < 0) avoided.push({ businessId: b.id, name: b.name, affinity: a });
    });
    avoided.sort((x, y) => x.affinity - y.affinity);
    return { householdCash: k.state.householdCash[c.householdIdx] ?? 0, avoided: avoided.slice(0, 3) };
  }

  /** The local owner acting directly (a button in My Business): never the Tico's missed escalation. */
  act(businessId: string, action: Parameters<JosephTownKernel["applyAction"]>[1]) {
    const res = this.kernel.applyAction(businessId, action, { byOwner: true });
    this.seat?.process();
    this.publish();
    return res;
  }

  ownerReply(businessId: string, askId: string, decision: TownOwnerDecision, note: string) {
    const res = this.kernel.ownerReply(businessId, askId, decision, note);
    this.seat?.process();
    const held = this.seat?.businessId === businessId ? this.seat.notes : [];
    this.publish();
    // e.g. an approved bill payment held back because a late fee raised the total since the ask.
    return held.length && res.accepted ? { ...res, detail: { ...(res.detail ?? {}), note: held.join(" ") } } : res;
  }

  private emitBusy(busy: boolean, label: string, progress: number): void {
    for (const cb of this.busyListeners) cb(busy, label, progress);
  }
}

// ------------------------------------------------------------------ live server client

export { HttpError, LiveError, normalizeServerUrl };

/**
 * GET/POST JSON with a timeout. `init.signal` (a session's signal) aborts the request too; an
 * aborted request rejects with a LiveError the caller drops as stale.
 */
export async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 6000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const outer = init.signal;
  const onOuterAbort = () => ctrl.abort();
  if (outer?.aborted) ctrl.abort();
  else outer?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, headers: { Accept: "application/json", ...(init.headers ?? {}) } });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      const msg = `Server sent non-JSON (${res.status}).`;
      throw res.ok ? new LiveError(msg) : new HttpError(msg, res.status);
    }
    if (!res.ok) {
      const msg = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : typeof (body as { reason?: unknown })?.reason === "string" ? (body as { reason: string }).reason : `HTTP ${res.status}`;
      throw new HttpError(msg.slice(0, 200), res.status);
    }
    return body;
  } catch (err) {
    if (err instanceof LiveError) throw err;
    if (outer?.aborted) throw new LiveError("Request cancelled.");
    if ((err as Error).name === "AbortError") throw new LiveError("Server timed out.");
    throw new LiveError("Can't reach the server (is it running with --cors-origin for this page?).");
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

/** Polls a live `tico-town --town joseph-or` server's public god view. */
export class LiveTown {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Aborts whatever request is in flight when the client stops. */
  private readonly ctrl = new AbortController();
  latest: TownFrame | null = null;

  constructor(
    readonly base: string,
    private readonly onFrame: (f: TownFrame) => void,
    private readonly onError: (msg: string) => void,
    readonly intervalMs = 2000,
  ) {}

  async start(): Promise<void> {
    await this.poll(true);
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
    this.ctrl.abort();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private async poll(first = false): Promise<void> {
    if (this.stopped) return;
    try {
      const body = await fetchJson(`${this.base}/api/state`, { signal: this.ctrl.signal });
      if (this.stopped) return;
      // A malformed frame is rejected; `latest` (and the screen) keep the last valid one.
      if (!looksLikePublicState(body)) throw new LiveError(first ? "That server isn't a Joseph, OR town (no /api/state god view)." : "Skipped a malformed town update from the server.");
      this.latest = frameFromPublicState(body, "live");
      this.onFrame(this.latest);
    } catch (err) {
      if (first) throw err;
      if (this.stopped) return;
      this.onError((err as Error).message);
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.poll(), this.intervalMs);
  }

  async citizen(id: string): Promise<CitizenProfile> {
    const body = await fetchJson(`${this.base}/api/citizen/${encodeURIComponent(id)}`, { signal: this.ctrl.signal });
    if (!body || typeof body !== "object" || typeof (body as { name?: unknown }).name !== "string") throw new LiveError("Bad citizen profile.");
    return body as CitizenProfile;
  }
}

export function citizenId(idx: number): string {
  return `c-${String(idx + 1).padStart(4, "0")}`;
}
