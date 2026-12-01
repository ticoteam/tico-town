import { ownOrSet } from "./own.js";
import { nextRandom } from "../random.js";
import type { Point } from "../types.js";
import {
  BILL_POLICIES,
  BillingEngine,
  FRAUD_PROFILE,
  entityStatus,
  isUnpaid,
  resolveBillPolicies,
  resolveFraudProfile,
  type BillingHost,
} from "./bills.js";
import { CAPACITY_POLICY, CapacityEngine, resolveCapacityPolicy } from "./capacity.js";
import { CohortDemand, type CohortHost } from "./cohorts.js";
import { CATERING_POLICY, CREDIT_POLICY, FinanceEngine, OWNER_POLICY, clipId, resolveFinancePolicies } from "./finance.js";
import { SUPPLY_PROFILES, createTicoTownMarket, type TicoTownMarketOptions } from "./preset.js";
import { createMarketSchedule, drawStream, extendMarketSchedule, hashUnit } from "./schedule.js";
import {
  BUSINESS_TYPE_RULES,
  PRODUCT_SKU_IDS,
  RAW_SKU_IDS,
  RECIPES,
  SKU_IDS,
  type B2BOrder,
  type BusinessEntity,
  type EntityBillStats,
  type EntityFinanceStats,
  type OwnerAsk,
  type DeliveryBid,
  type LeaderboardEntry,
  type MarketAction,
  type MarketDailyHash,
  type MarketIndex,
  type MarketActionRecord,
  type MarketEvent,
  type MarketEventType,
  type MarketReplayLog,
  type MarketReplayLogV2,
  type MarketShock,
  type MarketState,
  type MarketTimelineEntry,
  type ProductSkuId,
  type RawSkuId,
  type ReadonlyDeliveryBid,
  type ReadonlyMarketState,
  type SkuId,
  type Weather,
} from "./types.js";

/** Tunable market rules. Exported so agents and docs read the same numbers the kernel enforces. */
export const MARKET_RULES = {
  maxPrice: 1000,
  maxOrderQuantity: 100,
  maxOpenOrdersPerBuyer: 10,
  /** An order must be delivered within this many minutes; still unassigned by then, it is cancelled. */
  orderDeadlineMinutes: 90,
  maxDeliveryFee: 200,
  maxEtaMinutes: 240,
  /** Couriers need at least this many minutes per tile (courier → seller → buyer), min 5. */
  minutesPerTile: 2,
  courierCapacity: 3,
  maxProduceQuantity: 50,
  maxMessageLength: 500,
  /** Kept per conversation pair, so a noisy pair never evicts anyone else's messages. */
  maxMessagesPerPair: 50,
  maxTickMinutes: 10080,
  /** Citizens want something once thirst or hunger reaches this. */
  needThreshold: 50,
  citizenStepMinutes: 10,
  spoilageStepMinutes: 15,
  restockStepMinutes: 60,
  /** Delivered/cancelled orders (and their bids) leave hot state this long after they close. */
  archiveAfterMinutes: 60,
  /** The archive keeps only the most recent closed orders and bids (events keep the full history). */
  maxArchivedRecords: 5000,
  /** A state hash is recorded for replays at the end of every sim day. */
  dayMinutes: 1440,
} as const;

/** Per 15 minutes: fraction of units lost. */
const SPOILAGE_RATE: Record<"ice" | "lemons", Record<Weather, number>> = {
  ice: { sunny_hot: 0.06, mild: 0.03, rainy: 0.015 },
  lemons: { sunny_hot: 0.006, mild: 0.004, rainy: 0.004 },
};

/** Per citizen step (10 minutes). */
const THIRST_RATE: Record<Weather, number> = { sunny_hot: 9, mild: 5, rainy: 3 };
const HUNGER_RATE: Record<Weather, number> = { sunny_hot: 3, mild: 4, rainy: 5 };

/** Highest price a citizen will pay, by product and weather. */
export const CITIZEN_WILLINGNESS: Record<ProductSkuId, Record<Weather, number>> = {
  lemonade: { sunny_hot: 7, mild: 5, rainy: 4 },
  hotdog: { sunny_hot: 7, mild: 7.5, rainy: 8 },
};

const SUPPLY_SHOCKS = ["supply_shortage", "supply_glut"] as const;
const DEMAND_SHOCKS = ["demand_surge"] as const;

function shockSummary(shock: MarketShock): string {
  const pct = Math.round(Math.abs(shock.multiplier - 1) * 100);
  switch (shock.kind) {
    case "supply_shortage":
      return `Shortage: ${shock.sku} restocks ${pct}% slower until minute ${shock.endMinute}.`;
    case "supply_glut":
      return `Glut: ${shock.sku} restocks ${pct}% faster until minute ${shock.endMinute}.`;
    case "demand_surge":
      return `Rush: citizens want ${shock.sku} ${pct}% more until minute ${shock.endMinute}.`;
  }
}

/** Actions a suspended business can't take until its overdue bills are paid or disputed. */
const SUSPENDED_BLOCKS: ReadonlySet<string> = new Set([
  "set_listing",
  "place_b2b_order",
  "bid_delivery",
  "draw_credit",
  "accept_catering_order",
  "hire_temp_staff",
]);

const DIRECTIONS: Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Deep copy of plain JSON-like data with every object and array frozen (several times faster than structuredClone + freeze). */
function frozenCopy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = frozenCopy(value[i]);
    return Object.freeze(out) as T;
  }
  const out: Record<string, unknown> = {};
  for (const key in value) out[key] = frozenCopy((value as Record<string, unknown>)[key]);
  return Object.freeze(out) as T;
}

/** Money is kept in cents so long runs never drift. */
function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function manhattan(a: Point, b: Point): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/** Fastest ETA the kernel accepts: courier → seller → buyer at `minutesPerTile`, never under 5 minutes. */
export function minDeliveryEtaMinutes(courier: Point, seller: Point, buyer: Point): number {
  return Math.max(5, (manhattan(courier, seller) + manhattan(seller, buyer)) * MARKET_RULES.minutesPerTile);
}

/** One key per unordered pair of entities. */
export function conversationKey(a: string, b: string): string {
  return [a, b].sort().join("::");
}

/**
 * JSON-safe copy of an action, exactly as a saved replay will read it back
 * (undefined fields dropped, non-finite numbers become null). Undefined if it can't be JSON.
 */
function canonicalAction(action: unknown): MarketAction | undefined {
  try {
    const text = JSON.stringify(action);
    return text === undefined ? undefined : (JSON.parse(text) as MarketAction);
  } catch {
    return undefined;
  }
}

function isSku(value: unknown): value is SkuId {
  return typeof value === "string" && (SKU_IDS as readonly string[]).includes(value);
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveInt(value: unknown, max: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= max;
}

/** Deterministic 53-bit fingerprint (cyrb53) of the JSON state; runs in browsers and Node alike. */
export function hashMarketState(state: ReadonlyMarketState): string {
  const text = JSON.stringify(state);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

function isTerminal(order: B2BOrder): boolean {
  return order.status === "delivered" || order.status === "cancelled";
}

function counter(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next === 0) map.delete(key);
  else map.set(key, next);
}

/** States saved before named streams and schedules (v1 replays) run unchanged on the legacy single stream. */
/**
 * Throws unless `raw` has every key `defaults` has: a finite number where the default is a number, an
 * array or object where it is one. Policy resolvers fill gaps with defaults, which a replay must not.
 */
function checkPolicyKeys(raw: unknown, defaults: object, path: string): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`Invalid market state: ${path} is missing.`);
  for (const [key, fallback] of Object.entries(defaults)) {
    const value: unknown = Object.hasOwn(raw, key) ? (raw as Record<string, unknown>)[key] : undefined;
    const at = `${path}.${key}`;
    if (typeof fallback === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid market state: ${at} must be a finite number.`);
    } else if (Array.isArray(fallback)) {
      if (!Array.isArray(value)) throw new Error(`Invalid market state: ${at} must be an array.`);
    } else if (typeof fallback === "object" && fallback !== null) {
      checkPolicyKeys(value, fallback, at);
    }
  }
}

function normalizeState(state: MarketState): MarketState {
  const legacy = state as Partial<MarketState>;
  if (!legacy.rng) state.rng = {};
  if (!legacy.schedule) state.schedule = createMarketSchedule(false, false);
  return state;
}

const NO_BIDS: readonly ReadonlyDeliveryBid[] = Object.freeze([]);

/** O(1) lookups over a read-only state (e.g. `kernel.getState()`, or the step snapshot). */
export function buildMarketIndex(state: ReadonlyMarketState): MarketIndex {
  const entities = new Map(state.entities.map((e) => [e.id, e]));
  const bids = new Map<string, ReadonlyDeliveryBid[]>();
  for (const bid of state.bids) {
    const list = bids.get(bid.orderId);
    if (list) list.push(bid);
    else bids.set(bid.orderId, [bid]);
  }
  const open = new Map<string, number>();
  const transit = new Map<string, number>();
  for (const o of state.orders) {
    if (o.status === "open_for_bids" || o.status === "in_transit") counter(open, o.buyerId, 1);
    if (o.status === "in_transit" && o.assignedCourierId) counter(transit, o.assignedCourierId, 1);
  }
  for (const list of bids.values()) Object.freeze(list);
  return Object.freeze<MarketIndex>({
    entity: (id) => entities.get(id),
    bidsForOrder: (orderId) => bids.get(orderId) ?? NO_BIDS,
    openOrderCount: (buyerId) => open.get(buyerId) ?? 0,
    inTransitCount: (courierId) => transit.get(courierId) ?? 0,
  });
}

export interface MarketApplyOptions {
  rationale?: string;
}

/**
 * Deterministic multi-business Tico Town market. Every random draw comes from a named, seeded
 * Mulberry32 stream stored in `MarketState`, and every tick and action is recorded in order,
 * so `MarketKernel.fromReplay(kernel.exportReplay())` rebuilds the exact same world.
 *
 * Hot state holds only live work: closed orders and their bids move to an archive
 * `archiveAfterMinutes` after they close (legacy v1 states keep them, as v1 did). Lookups go
 * through indexes kept in sync on every change.
 */
export class MarketKernel {
  private readonly initialState: MarketState;
  private state: MarketState;
  private actions: MarketActionRecord[] = [];
  private events: MarketEvent[] = [];
  private timeline: MarketTimelineEntry[] = [];
  private dailyStateHashes: MarketDailyHash[] = [];
  private archivedOrders: B2BOrder[] = [];
  private archivedBids: DeliveryBid[] = [];
  private actionSeq = 1;
  private eventSeq = 1;
  /** False for legacy (v1) states, so their replays keep closed orders and give the same rejections. */
  private readonly archiveTerminal: boolean;
  /** Frozen copy of the state and its index, made on first read after a change and shared until the next one. */
  private snapshot?: { state: ReadonlyMarketState; index: MarketIndex };
  /** Closed bids never change again, so their frozen copies carry over from one snapshot to the next. */
  private readonly frozenClosedBids = new WeakMap<DeliveryBid, ReadonlyDeliveryBid>();

  private readonly entityById = new Map<string, BusinessEntity>();
  private readonly orderById = new Map<string, B2BOrder>();
  private readonly bidById = new Map<string, DeliveryBid>();
  private readonly bidsByOrder = new Map<string, DeliveryBid[]>();
  private readonly openOrdersByBuyer = new Map<string, number>();
  private readonly inTransitByCourier = new Map<string, number>();
  /** Rent, tax, invoices, fraud, and insolvency; only when the state carries `billing`. */
  private readonly bills?: BillingEngine;
  /** Credit union, catering receivables, and owner asks; only when the state carries `finance`. */
  private readonly finance?: FinanceEngine;
  /** Staff and equipment limits on production; only when the state carries `capacity`. */
  private readonly capacity?: CapacityEngine;
  /** Vectorized district demand; only when the state carries `cohorts` (map citizens are then cosmetic). */
  private readonly cohortDemand?: CohortDemand;

  constructor(initialState: MarketState) {
    this.initialState = normalizeState(clone(initialState));
    this.state = clone(this.initialState);
    this.archiveTerminal = this.initialState.rngState === undefined;
    this.rebuildIndexes();
    if (this.state.billing) {
      const kernel = this;
      const host: BillingHost = {
        get state() {
          return kernel.state;
        },
        entity: (id) => this.findEntity(id),
        allocId: (prefix) => this.allocId(prefix),
        emit: (type, summary, data) => this.emit(type, summary, data),
        onBillOverdue: (bill, payer) => this.finance?.onBillOverdue(bill, payer),
        onBillPaid: (bill, payer) => this.finance?.onBillPaid(bill, payer),
        onEntityStopped: (entity) => {
          // Withdraw open courier bids on closure (and on suspension when macro finance is active,
          // preserving pre-PR #8 bills-only replay behavior on suspension).
          if (entityStatus(entity) === "closed" || this.state.finance) {
            for (const bid of this.state.bids) if (bid.courierId === entity.id && bid.status === "open") bid.status = "rejected";
          }
          if (entityStatus(entity) === "closed") this.finance?.onEntityClosed(entity);
        },
      };
      // Replays carry their policies: every key must be there and in range, so a hand-edited log can't
      // drop one or smuggle in NaN or Infinity.
      const { billing, finance, capacity } = this.state;
      checkPolicyKeys(billing.policy, BILL_POLICIES, "billing.policy");
      checkPolicyKeys(billing.fraud, FRAUD_PROFILE, "billing.fraud");
      resolveBillPolicies(billing.policy);
      resolveFraudProfile(billing.fraud);
      this.bills = new BillingEngine(host);
      if (finance) {
        checkPolicyKeys(finance.policy, { credit: CREDIT_POLICY, catering: CATERING_POLICY, owner: OWNER_POLICY }, "finance.policy");
        resolveFinancePolicies(finance.policy);
        this.finance = new FinanceEngine(host, this.bills);
      }
      if (capacity) {
        checkPolicyKeys(capacity.policy, CAPACITY_POLICY, "capacity.policy");
        resolveCapacityPolicy(capacity.policy);
        this.capacity = new CapacityEngine(host, this.bills);
      }
    }
    if (this.state.cohorts) this.cohortDemand = new CohortDemand(this.state.entities);
  }

  /** True when this market runs rent, tax, NET invoices, fraud, and insolvency. */
  get billsEnabled(): boolean {
    return this.bills !== undefined;
  }

  /**
   * Kernel-private bill outcomes per entity (fakes paid and caught, false-positive disputes, penalties,
   * tax reserve compliance). For scorecards and admins only: never put this in an MCP or observer view.
   */
  getBillStats(): Record<string, EntityBillStats> {
    return clone(this.state.billing?.stats ?? {});
  }

  /** True when this market runs the credit union, catering receivables, and owner asks. */
  get financeEnabled(): boolean {
    return this.finance !== undefined;
  }

  /** True when staff and equipment cap production. */
  get capacityEnabled(): boolean {
    return this.capacity !== undefined;
  }

  /** True when demand comes from district cohorts instead of map citizens. */
  get cohortsEnabled(): boolean {
    return this.cohortDemand !== undefined;
  }

  /** The owner's answer to `entityId`'s newest ask (a copy), without building a snapshot. */
  lastOwnerAnswer(entityId: string): { decision: OwnerAsk["decision"]; answer: string } | undefined {
    const ask = this.finance?.lastAsk(entityId);
    return ask && { decision: ask.decision, answer: ask.answer };
  }

  /**
   * Kernel-private credit, receivable, and escalation outcomes per entity (scorecards and admins only:
   * receivable outcomes depend on hidden buyer behavior).
   */
  getFinanceStats(): Record<string, EntityFinanceStats> {
    return clone(this.state.finance?.stats ?? {});
  }

  static createTicoTown(seed = 1, options?: TicoTownMarketOptions): MarketKernel {
    return new MarketKernel(createTicoTownMarket(seed, options));
  }

  /** Rebuilds a run from a version 1 or 2 log. Version 2 logs throw if a daily or the final state hash drifts. */
  static fromReplay(log: MarketReplayLog): MarketKernel {
    if (log.kind !== "tico-town-market" || (log.version !== 1 && log.version !== 2)) {
      throw new Error("Not a Tico Town market replay (expected kind tico-town-market, version 1 or 2).");
    }
    const kernel = new MarketKernel(log.initialState);
    for (const entry of log.timeline) {
      if (entry.type === "tick") kernel.tick(entry.minutes);
      else kernel.applyAction(entry.record.actorId, entry.record.action, { rationale: entry.record.rationale });
    }
    if (log.version === 2) {
      if (!Array.isArray(log.dailyStateHashes)) throw new Error("Invalid v2 replay: dailyStateHashes must be an array.");
      const expected = log.dailyStateHashes;
      const actual = kernel.dailyStateHashes;
      const drift = expected.find((h, i) => actual[i]?.day !== h.day || actual[i]?.minute !== h.minute || actual[i]?.hash !== h.hash);
      if (drift || expected.length !== actual.length) {
        throw new Error(`Replay drifted from the recorded run${drift ? ` on day ${drift.day}` : ""}.`);
      }
      if (kernel.state.minute !== log.finalMinute) throw new Error("Replay drifted from the recorded run: final minute differs.");
      if (hashMarketState(kernel.state) !== log.finalStateHash) throw new Error("Replay drifted from the recorded run: final state differs.");
    }
    return kernel;
  }

  /** A safe deep copy for external callers. */
  getState(): MarketState {
    return clone(this.state);
  }

  /**
   * A deep-frozen copy of the state: one copy per step, shared by every reader until the next
   * tick or action, so no reader can change the kernel through it.
   */
  getReadOnlyView(): ReadonlyMarketState {
    return this.readOnly().state;
  }

  /** O(1) lookups over `getReadOnlyView()` (same frozen objects). */
  get index(): MarketIndex {
    return this.readOnly().index;
  }

  private readOnly(): { state: ReadonlyMarketState; index: MarketIndex } {
    if (!this.snapshot) {
      const bids = this.state.bids.map((bid) => {
        if (bid.status === "open") return frozenCopy(bid);
        let frozen = this.frozenClosedBids.get(bid);
        if (!frozen) this.frozenClosedBids.set(bid, (frozen = frozenCopy(bid)));
        return frozen;
      });
      const state: ReadonlyMarketState = Object.freeze({ ...frozenCopy({ ...this.state, bids: [] }), bids: Object.freeze(bids) });
      this.snapshot = { state, index: buildMarketIndex(state) };
    }
    return this.snapshot;
  }

  getEntity(id: string): BusinessEntity | undefined {
    const entity = this.findEntity(id);
    return entity ? clone(entity) : undefined;
  }

  getActions(): MarketActionRecord[] {
    return clone(this.actions);
  }

  getEvents(): MarketEvent[] {
    return clone(this.events);
  }

  /** Recently closed orders and bids moved out of hot state (up to `2 × maxArchivedRecords`), oldest first. */
  getArchivedOrders(): B2BOrder[] {
    return clone(this.archivedOrders);
  }

  getArchivedBids(): DeliveryBid[] {
    return clone(this.archivedBids);
  }

  getDailyStateHashes(): MarketDailyHash[] {
    return clone(this.dailyStateHashes);
  }

  /** Version 2: initial state + timeline + daily and final state hashes. Actions and events are rebuilt on replay. */
  exportReplay(): MarketReplayLogV2 {
    return {
      kind: "tico-town-market",
      version: 2,
      initialState: clone(this.initialState),
      finalMinute: this.state.minute,
      timeline: clone(this.timeline),
      dailyStateHashes: clone(this.dailyStateHashes),
      finalStateHash: hashMarketState(this.state),
    };
  }

  /** Ranked scorecard: net profit first, then entity id for a stable order. */
  getLeaderboard(): LeaderboardEntry[] {
    return this.state.entities
      .map((e) => ({
        rank: 0,
        entityId: e.id,
        name: e.name,
        type: e.type,
        netProfit: money(e.revenue - e.spend),
        cash: e.cash,
        revenue: e.revenue,
        spend: e.spend,
        spoilageCount: e.spoilageCount,
        stockoutCount: e.stockoutCount,
        deliveriesCompleted: e.deliveriesCompleted,
        reputation: e.reputation,
      }))
      .sort((a, b) => b.netProfit - a.netProfit || (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0))
      .map((entry, i) => ({ ...entry, rank: i + 1 }));
  }

  // ---------------------------------------------------------------- actions

  /**
   * Applies one action as `actorId`. The actor is never read from the action payload,
   * so an entity can only change its own listings, stock, orders, bids, and messages.
   */
  applyAction(actorId: string, rawAction: MarketAction, opts: MarketApplyOptions = {}): MarketActionRecord {
    this.snapshot = undefined;
    // Work on the JSON form so the live run and a replay from saved JSON see identical input.
    const action = canonicalAction(rawAction) ?? ({ type: "invalid" } as unknown as MarketAction);
    const actor = this.findEntity(actorId);
    if (!actor) return this.reject(actorId, action, `Unknown entity: ${actorId}`, opts);
    if (typeof action !== "object" || action === null) return this.reject(actorId, action, "Action must be an object.", opts);
    const rules = BUSINESS_TYPE_RULES[actor.type];
    const status = entityStatus(actor);
    if (status === "closed" && action.type !== "end_turn") {
      return this.reject(actorId, action, `${actor.name} is closed (insolvent).`, opts);
    }
    if (status === "suspended" && SUSPENDED_BLOCKS.has(action.type)) {
      return this.reject(actorId, action, `${actor.name} is suspended for overdue bills: pay or dispute them first.`, opts);
    }

    switch (action.type) {
      case "set_listing": {
        if (!isSku(action.sku)) return this.reject(actorId, action, "Unknown SKU.", opts);
        if (!rules.canList.includes(action.sku)) {
          return this.reject(actorId, action, `A ${actor.type} cannot list ${action.sku}.`, opts);
        }
        if (!isPositiveFinite(action.price) || action.price > MARKET_RULES.maxPrice) {
          return this.reject(actorId, action, `Price must be a positive finite number up to ${MARKET_RULES.maxPrice}.`, opts);
        }
        if (action.active !== undefined && typeof action.active !== "boolean") {
          return this.reject(actorId, action, "`active` must be a boolean.", opts);
        }
        const price = money(action.price);
        if (price <= 0) return this.reject(actorId, action, "Price rounds to $0.00.", opts);
        const active = action.active ?? true;
        actor.listings[action.sku] = { sku: action.sku, price, active };
        this.emit("listing_set", `${actor.name} lists ${action.sku} at $${price.toFixed(2)}${active ? "" : " (paused)"}.`, {
          entityId: actor.id,
          sku: action.sku,
          price,
          active,
        });
        return this.accept(actorId, action, opts);
      }

      case "place_b2b_order": {
        if (!isSku(action.sku)) return this.reject(actorId, action, "Unknown SKU.", opts);
        if (!rules.canBuy.includes(action.sku)) {
          return this.reject(actorId, action, `A ${actor.type} cannot order ${action.sku}.`, opts);
        }
        if (!isPositiveInt(action.quantity, MARKET_RULES.maxOrderQuantity)) {
          return this.reject(actorId, action, `Quantity must be an integer from 1 to ${MARKET_RULES.maxOrderQuantity}.`, opts);
        }
        if (typeof action.sellerId !== "string") return this.reject(actorId, action, "sellerId must be a string.", opts);
        if (action.sellerId === actor.id) return this.reject(actorId, action, "Cannot order from yourself.", opts);
        const seller = this.findEntity(action.sellerId);
        if (!seller) return this.reject(actorId, action, `Unknown seller: ${clipId(action.sellerId)}`, opts);
        const listing = seller.listings[action.sku];
        if (!listing || !listing.active || !BUSINESS_TYPE_RULES[seller.type].canList.includes(action.sku)) {
          return this.reject(actorId, action, `${seller.name} has no active listing for ${action.sku}.`, opts);
        }
        if ((this.openOrdersByBuyer.get(actor.id) ?? 0) >= MARKET_RULES.maxOpenOrdersPerBuyer) {
          return this.reject(actorId, action, `Too many open orders (max ${MARKET_RULES.maxOpenOrdersPerBuyer}).`, opts);
        }
        const stock = seller.inventory[action.sku] ?? 0;
        if (stock < action.quantity) {
          return this.reject(actorId, action, `${seller.name} only has ${stock} ${action.sku} in stock.`, opts);
        }
        const totalCost = money(listing.price * action.quantity);
        // NET terms: no escrow; the seller invoices after delivery.
        const netTerms = this.bills?.isNetTermsSeller(seller.id) ?? false;
        if (!netTerms && actor.cash < totalCost) {
          return this.reject(actorId, action, `Insufficient cash: need $${totalCost.toFixed(2)}.`, opts);
        }
        // Escrow: buyer pays now, seller reserves stock; settled on delivery or refunded on cancel.
        if (!netTerms) {
          actor.cash = money(actor.cash - totalCost);
          actor.spend = money(actor.spend + totalCost);
        }
        seller.inventory[action.sku] = stock - action.quantity;
        const order: B2BOrder = {
          id: this.allocId("order"),
          buyerId: actor.id,
          sellerId: seller.id,
          sku: action.sku,
          quantity: action.quantity,
          unitPrice: listing.price,
          totalCost,
          placedAtMinute: this.state.minute,
          dueAtMinute: this.state.minute + MARKET_RULES.orderDeadlineMinutes,
          status: "open_for_bids",
          ...(netTerms ? { netTerms: true } : {}),
        };
        this.state.orders.push(order);
        this.orderById.set(order.id, order);
        counter(this.openOrdersByBuyer, actor.id, 1);
        this.emit("order_placed", `${actor.name} ordered ${order.quantity} ${order.sku} from ${seller.name} ($${totalCost.toFixed(2)}).`, {
          orderId: order.id,
          buyerId: actor.id,
          sellerId: seller.id,
        });
        return this.accept(actorId, action, opts, order.id);
      }

      case "bid_delivery": {
        if (!rules.canBidDelivery) return this.reject(actorId, action, "Only couriers can bid on deliveries.", opts);
        const order = typeof action.orderId === "string" ? this.orderById.get(action.orderId) : undefined;
        if (!order) return this.reject(actorId, action, `Unknown order: ${clipId(action.orderId)}`, opts);
        if (order.status !== "open_for_bids") return this.reject(actorId, action, `Order ${order.id} is not open for bids.`, opts);
        if (!isPositiveFinite(action.fee) || action.fee > MARKET_RULES.maxDeliveryFee) {
          return this.reject(actorId, action, `Fee must be a positive finite number up to ${MARKET_RULES.maxDeliveryFee}.`, opts);
        }
        const minEta = this.minEtaMinutes(actor, order);
        if (!Number.isInteger(action.etaMinutes) || action.etaMinutes < minEta || action.etaMinutes > MARKET_RULES.maxEtaMinutes) {
          return this.reject(actorId, action, `etaMinutes must be an integer from ${minEta} to ${MARKET_RULES.maxEtaMinutes}.`, opts);
        }
        const fee = money(action.fee);
        if (fee <= 0) return this.reject(actorId, action, "Fee rounds to $0.00.", opts);
        // A courier may revise its offer: the new bid replaces its previous open one.
        for (const old of this.bidsByOrder.get(order.id) ?? []) {
          if (old.courierId === actor.id && old.status === "open") old.status = "replaced";
        }
        const bid: DeliveryBid = {
          id: this.allocId("bid"),
          orderId: order.id,
          courierId: actor.id,
          fee,
          etaMinutes: action.etaMinutes,
          status: "open",
          placedAtMinute: this.state.minute,
        };
        this.state.bids.push(bid);
        this.bidById.set(bid.id, bid);
        const orderBids = this.bidsByOrder.get(order.id);
        if (orderBids) orderBids.push(bid);
        else this.bidsByOrder.set(order.id, [bid]);
        this.emit("bid_placed", `${actor.name} bids $${fee.toFixed(2)} / ${bid.etaMinutes} min on ${order.id}.`, {
          bidId: bid.id,
          orderId: order.id,
          courierId: actor.id,
        });
        return this.accept(actorId, action, opts, bid.id);
      }

      case "accept_delivery_bid": {
        const bid = typeof action.bidId === "string" ? this.bidById.get(action.bidId) : undefined;
        if (!bid) return this.reject(actorId, action, `Unknown bid: ${clipId(action.bidId)}`, opts);
        const order = this.orderById.get(bid.orderId);
        if (!order || order.buyerId !== actor.id) {
          return this.reject(actorId, action, "You can only accept bids on your own orders.", opts);
        }
        if (order.status !== "open_for_bids") return this.reject(actorId, action, `Order ${order.id} is not open for bids.`, opts);
        if (bid.status !== "open") return this.reject(actorId, action, `Bid ${bid.id} is ${bid.status}.`, opts);
        const courier = this.findEntity(bid.courierId);
        if (!courier) return this.reject(actorId, action, `Courier ${bid.courierId} is not in this market.`, opts);
        if (entityStatus(courier) !== "active") return this.reject(actorId, action, `${courier.name} is ${entityStatus(courier)} and can't deliver.`, opts);
        if ((this.inTransitByCourier.get(courier.id) ?? 0) >= MARKET_RULES.courierCapacity) {
          return this.reject(actorId, action, `${courier.name} is at capacity (${MARKET_RULES.courierCapacity} deliveries).`, opts);
        }
        // The courier may have moved since bidding; an ETA it can no longer make is stale.
        const minEta = this.minEtaMinutes(courier, order);
        if (bid.etaMinutes < minEta) {
          return this.reject(actorId, action, `Bid ${bid.id} is stale: ${courier.name} now needs at least ${minEta} minutes.`, opts);
        }
        if (actor.cash < bid.fee) return this.reject(actorId, action, `Insufficient cash for the $${bid.fee.toFixed(2)} fee.`, opts);
        actor.cash = money(actor.cash - bid.fee);
        actor.spend = money(actor.spend + bid.fee);
        bid.status = "accepted";
        for (const other of this.bidsByOrder.get(order.id) ?? []) {
          if (other.id !== bid.id && other.status === "open") other.status = "rejected";
        }
        order.status = "in_transit";
        order.assignedCourierId = courier.id;
        counter(this.inTransitByCourier, courier.id, 1);
        order.deliveryFee = bid.fee;
        order.deliverAtMinute = this.state.minute + bid.etaMinutes;
        this.emit("bid_accepted", `${actor.name} hired ${courier.name} for ${order.id} ($${bid.fee.toFixed(2)}).`, {
          orderId: order.id,
          bidId: bid.id,
          courierId: courier.id,
        });
        return this.accept(actorId, action, opts);
      }

      case "produce_item": {
        if (!rules.canProduce) return this.reject(actorId, action, `A ${actor.type} cannot produce items.`, opts);
        if (!(PRODUCT_SKU_IDS as readonly string[]).includes(action.item)) {
          return this.reject(actorId, action, "item must be lemonade or hotdog.", opts);
        }
        const quantity = action.quantity ?? 1;
        if (!isPositiveInt(quantity, MARKET_RULES.maxProduceQuantity)) {
          return this.reject(actorId, action, `Quantity must be an integer from 1 to ${MARKET_RULES.maxProduceQuantity}.`, opts);
        }
        const recipe = RECIPES[action.item];
        for (const [sku, per] of Object.entries(recipe) as Array<[RawSkuId, number]>) {
          const have = actor.inventory[sku] ?? 0;
          if (have < per * quantity) {
            return this.reject(actorId, action, `Not enough ${sku}: need ${per * quantity}, have ${have}.`, opts);
          }
        }
        const throttled = this.capacity?.produce(actor, quantity);
        if (throttled) return this.reject(actorId, action, throttled, opts);
        for (const [sku, per] of Object.entries(recipe) as Array<[RawSkuId, number]>) {
          actor.inventory[sku] = (actor.inventory[sku] ?? 0) - per * quantity;
        }
        actor.inventory[action.item] = (actor.inventory[action.item] ?? 0) + quantity;
        this.emit("item_produced", `${actor.name} made ${quantity} ${action.item}.`, {
          entityId: actor.id,
          item: action.item,
          quantity,
        });
        return this.accept(actorId, action, opts);
      }

      case "send_message": {
        if (typeof action.toId !== "string" || !this.findEntity(action.toId)) {
          return this.reject(actorId, action, `Unknown recipient: ${clipId(action.toId)}`, opts);
        }
        if (action.toId === actor.id) return this.reject(actorId, action, "Cannot message yourself.", opts);
        if (typeof action.body !== "string" || action.body.trim() === "" || action.body.length > MARKET_RULES.maxMessageLength) {
          return this.reject(actorId, action, `Message body must be 1–${MARKET_RULES.maxMessageLength} characters.`, opts);
        }
        const id = this.allocId("msg");
        this.state.messages.push({ id, minute: this.state.minute, fromId: actor.id, toId: action.toId, body: action.body });
        const pair = conversationKey(actor.id, action.toId);
        const inPair = this.state.messages.filter((m) => conversationKey(m.fromId, m.toId) === pair);
        if (inPair.length > MARKET_RULES.maxMessagesPerPair) {
          const oldest = inPair[0];
          this.state.messages.splice(this.state.messages.indexOf(oldest), 1);
        }
        this.emit("message_sent", `${actor.name} → ${action.toId}`, { messageId: id, fromId: actor.id, toId: action.toId });
        return this.accept(actorId, action, opts, id);
      }

      case "pay_bill": {
        if (!this.bills) return this.reject(actorId, action, "Bills are not enabled in this market.", opts);
        const reason = this.bills.pay(actor, action.billId);
        return reason ? this.reject(actorId, action, reason, opts) : this.accept(actorId, action, opts);
      }

      case "dispute_bill": {
        if (!this.bills) return this.reject(actorId, action, "Bills are not enabled in this market.", opts);
        if (typeof action.reason !== "string" || action.reason.trim() === "" || action.reason.length > MARKET_RULES.maxMessageLength) {
          return this.reject(actorId, action, `reason must be 1–${MARKET_RULES.maxMessageLength} characters.`, opts);
        }
        const disputed = this.state.billing!.bills.find((b) => b.id === action.billId && b.payerId === actor.id && isUnpaid(b));
        // The stake is the bill as issued: a short-shipment dispute cuts `amount` in place.
        const disputedAmount = disputed?.amount;
        const result = this.bills.dispute(actor, action.billId);
        if (result.reason) return this.reject(actorId, action, result.reason, opts);
        if (disputedAmount !== undefined) this.finance?.escalation(actor, "large_bill", disputedAmount);
        return this.accept(actorId, action, opts);
      }

      case "draw_credit":
      case "repay_credit":
      case "accept_catering_order":
      case "collect_receivable":
      case "ask_owner": {
        if (!this.finance) return this.reject(actorId, action, "Credit, catering, and owner asks are not enabled in this market.", opts);
        const reason =
          action.type === "draw_credit"
            ? this.finance.draw(actor, action.amount)
            : action.type === "repay_credit"
              ? this.finance.repay(actor, action.amount)
              : action.type === "accept_catering_order"
                ? this.finance.accept(actor, action.contractId)
                : action.type === "collect_receivable"
                  ? this.finance.collect(actor, action.receivableId)
                  : this.finance.ask(actor, action);
        if (reason) return this.reject(actorId, action, reason, opts);
        return this.accept(actorId, action, opts, action.type === "ask_owner" ? this.finance.lastAsk(actor.id)?.id : undefined);
      }

      case "hire_temp_staff":
      case "repair_equipment": {
        if (!this.capacity) return this.reject(actorId, action, "Capacity is not enabled in this market.", opts);
        const reason = action.type === "hire_temp_staff" ? this.capacity.hire(actor, action.hours) : this.capacity.repair(actor);
        return reason ? this.reject(actorId, action, reason, opts) : this.accept(actorId, action, opts);
      }

      case "end_turn":
        return this.accept(actorId, action, opts);

      default:
        return this.reject(actorId, action, `Unknown action type: ${String((action as { type?: unknown }).type)}`, opts);
    }
  }

  // ------------------------------------------------------------------- clock

  /** Advances the clock minute by minute: deliveries, deadlines, spoilage, restock, citizens. */
  tick(minutes: number): void {
    if (!isPositiveInt(minutes, MARKET_RULES.maxTickMinutes)) {
      throw new Error(`tick minutes must be an integer from 1 to ${MARKET_RULES.maxTickMinutes}.`);
    }
    this.snapshot = undefined;
    this.timeline.push({ type: "tick", minutes });
    for (let i = 0; i < minutes; i++) {
      this.state.minute += 1;
      const m = this.state.minute;
      this.advanceSchedule();
      this.settleDeliveries();
      this.expireOrders();
      this.bills?.step();
      this.finance?.step();
      this.capacity?.step();
      if (m % MARKET_RULES.spoilageStepMinutes === 0) {
        this.spoil();
        if (this.archiveTerminal) this.archiveClosed();
      }
      if (m % MARKET_RULES.restockStepMinutes === 0) {
        this.restock();
        if (this.cohortDemand) this.flushDistrictSales();
        else this.payCitizens();
      }
      if (m % MARKET_RULES.citizenStepMinutes === 0) {
        if (this.cohortDemand) this.stepCohorts();
        else this.stepCitizens();
      }
      if (m % MARKET_RULES.dayMinutes === 0) {
        this.dailyStateHashes.push({ day: m / MARKET_RULES.dayMinutes, minute: m, hash: hashMarketState(this.state) });
      }
    }
  }

  /** Applies scheduled weather changes and starts/ends shocks; draws the next day when needed. */
  private advanceSchedule(): void {
    const schedule = this.state.schedule;
    const m = this.state.minute;
    if (!schedule.dynamicWeather && !schedule.shocksEnabled) return;
    if (m >= schedule.generatedUntil) extendMarketSchedule(this.state);
    while (schedule.weather.length > 0 && schedule.weather[0].minute <= m) {
      const change = schedule.weather.shift()!;
      if (change.weather === this.state.weather) continue;
      const from = this.state.weather;
      this.state.weather = change.weather;
      this.emit("weather_changed", `Weather turns ${change.weather.replace("_", " ")}.`, { from, to: change.weather });
    }
    if (schedule.shocks.length === 0) return;
    let ended = false;
    for (const shock of schedule.shocks) {
      if (shock.startMinute === m) {
        this.emit("shock_started", shockSummary(shock), { ...shock });
        if (this.bills) for (const e of this.state.entities) this.bills.notify(e.id, "shock_started", shockSummary(shock));
      }
      if (shock.endMinute === m) {
        this.emit("shock_ended", `${shock.kind.replace("_", " ")} on ${shock.sku} is over.`, { id: shock.id });
        ended = true;
      }
    }
    if (ended || schedule.shocks[0].endMinute <= m) schedule.shocks = schedule.shocks.filter((s) => s.endMinute > m);
  }

  /** Product of active shock multipliers on `sku` (1 when none). */
  private shockMultiplier(sku: SkuId, kinds: ReadonlyArray<MarketShock["kind"]>): number {
    let multiplier = 1;
    for (const shock of this.state.schedule.shocks) {
      if (shock.sku === sku && kinds.includes(shock.kind) && shock.startMinute <= this.state.minute && this.state.minute < shock.endMinute) {
        multiplier *= shock.multiplier;
      }
    }
    return multiplier;
  }

  /** Moves orders closed for `archiveAfterMinutes`, and all their bids, out of hot state. */
  private archiveClosed(): void {
    const cutoff = this.state.minute - MARKET_RULES.archiveAfterMinutes;
    const closedAt = (o: B2BOrder) => (o.status === "delivered" ? (o.deliveredAtMinute ?? o.dueAtMinute) : o.dueAtMinute);
    if (!this.state.orders.some((o) => isTerminal(o) && closedAt(o) <= cutoff)) return;
    const keep: B2BOrder[] = [];
    const archived = new Set<string>();
    for (const order of this.state.orders) {
      if (!isTerminal(order) || closedAt(order) > cutoff) {
        keep.push(order);
        continue;
      }
      archived.add(order.id);
      this.archivedOrders.push(order);
      this.orderById.delete(order.id);
      for (const bid of this.bidsByOrder.get(order.id) ?? []) this.bidById.delete(bid.id);
      this.bidsByOrder.delete(order.id);
    }
    this.state.orders = keep;
    const hotBids: DeliveryBid[] = [];
    for (const bid of this.state.bids) {
      if (archived.has(bid.orderId)) this.archivedBids.push(bid);
      else hotBids.push(bid);
    }
    this.state.bids = hotBids;
    // Trim in batches so a long run never pays to shift the archive on every close.
    const max = MARKET_RULES.maxArchivedRecords;
    if (this.archivedOrders.length > 2 * max) this.archivedOrders = this.archivedOrders.slice(-max);
    if (this.archivedBids.length > 2 * max) this.archivedBids = this.archivedBids.slice(-max);
  }

  private settleDeliveries(): void {
    for (const order of this.state.orders) {
      if (order.status !== "in_transit" || order.deliverAtMinute === undefined || order.deliverAtMinute > this.state.minute) {
        continue;
      }
      const buyer = this.findEntity(order.buyerId);
      const seller = this.findEntity(order.sellerId);
      const courier = order.assignedCourierId ? this.findEntity(order.assignedCourierId) : undefined;
      if (!buyer || !seller || !courier) continue;
      const fee = order.deliveryFee ?? 0;
      counter(this.openOrdersByBuyer, order.buyerId, -1);
      counter(this.inTransitByCourier, courier.id, -1);
      // If a NET-terms buyer closed while the delivery was in transit, return reserved stock to seller (pay courier from escrow).
      if (order.netTerms && buyer.status === "closed") {
        order.status = "cancelled";
        seller.inventory[order.sku] = (seller.inventory[order.sku] ?? 0) + order.quantity;
        courier.cash = money(courier.cash + fee);
        courier.revenue = money(courier.revenue + fee);
        courier.deliveriesCompleted += 1;
        courier.location = { ...seller.location };
        this.emit("order_cancelled", `Order ${order.id} cancelled at delivery: buyer ${buyer.name} is closed; stock returned to ${seller.name}.`, {
          orderId: order.id,
          reason: "buyer_closed",
        });
        continue;
      }
      order.status = "delivered";
      order.deliveredAtMinute = this.state.minute;
      // With bills on, a NET order may arrive short (the rest stays at the seller) and is paid by invoice later.
      const arrived = this.bills ? this.bills.onDelivery(order, buyer, seller) : order.quantity;
      if (order.netTerms || arrived < order.quantity) order.deliveredQuantity = arrived;
      if (arrived < order.quantity) {
        seller.inventory[order.sku] = (seller.inventory[order.sku] ?? 0) + order.quantity - arrived;
      }
      buyer.inventory[order.sku] = (buyer.inventory[order.sku] ?? 0) + arrived;
      if (!order.netTerms) {
        seller.cash = money(seller.cash + order.totalCost);
        seller.revenue = money(seller.revenue + order.totalCost);
      }
      courier.cash = money(courier.cash + fee);
      courier.revenue = money(courier.revenue + fee);
      courier.deliveriesCompleted += 1;
      courier.location = { ...buyer.location };
      const late = this.state.minute > order.dueAtMinute;
      courier.reputation = money(clamp(courier.reputation + (late ? -2 : 1), 0, 100));
      seller.reputation = money(clamp(seller.reputation + 0.5, 0, 100));
      this.emit("order_delivered", `${courier.name} delivered ${arrived} ${order.sku} to ${buyer.name}${late ? " (late)" : ""}.`, {
        orderId: order.id,
        courierId: courier.id,
        fee,
        late,
      });
    }
  }

  private expireOrders(): void {
    for (const order of this.state.orders) {
      if (order.status !== "open_for_bids" || this.state.minute < order.dueAtMinute) continue;
      const buyer = this.findEntity(order.buyerId);
      const seller = this.findEntity(order.sellerId);
      order.status = "cancelled";
      counter(this.openOrdersByBuyer, order.buyerId, -1);
      if (buyer && !order.netTerms) {
        buyer.cash = money(buyer.cash + order.totalCost);
        buyer.spend = money(buyer.spend - order.totalCost);
      }
      if (seller) seller.inventory[order.sku] = (seller.inventory[order.sku] ?? 0) + order.quantity;
      for (const bid of this.bidsByOrder.get(order.id) ?? []) {
        if (bid.status === "open") bid.status = "rejected";
      }
      this.emit("order_cancelled", `${order.id} expired without a courier; ${order.netTerms ? "nothing was billed" : "buyer refunded"}.`, { orderId: order.id });
    }
  }

  /**
   * Each draw is keyed by (seed, entity, SKU, minute), not taken from a stream, so one SKU's
   * stock (an emptied ice bin, say) never shifts another SKU's spoilage between paired runs.
   */
  private spoil(): void {
    const { weather, minute, seed } = this.state;
    for (const entity of this.state.entities) {
      for (const sku of ["ice", "lemons"] as const) {
        const qty = entity.inventory[sku] ?? 0;
        if (qty <= 0) continue;
        const draw = this.state.rngState !== undefined ? this.random("spoilage") : hashUnit(seed, `spoilage:${entity.id}:${sku}:${minute}`);
        const lost = Math.min(qty, Math.floor(qty * SPOILAGE_RATE[sku][weather] + draw));
        if (lost <= 0) continue;
        entity.inventory[sku] = qty - lost;
        entity.spoilageCount += lost;
        this.emit("spoilage", `${entity.name} lost ${lost} ${sku}${sku === "ice" ? " (melted)" : " (spoiled)"}.`, {
          entityId: entity.id,
          sku,
          lost,
        });
      }
    }
  }

  /** Suppliers restock every raw SKU they list, paying its unit cost. Weather drives the lemon harvest. */
  private restock(): void {
    for (const entity of this.state.entities) {
      if (entity.type !== "supplier" || entityStatus(entity) === "closed") continue;
      for (const sku of RAW_SKU_IDS) {
        if (!entity.listings[sku]) continue;
        const profile = SUPPLY_PROFILES[sku];
        const have = entity.inventory[sku] ?? 0;
        const affordable = Math.floor(entity.cash / profile.unitCost);
        const perHour = Math.round(profile.perHour[this.state.weather] * this.shockMultiplier(sku, SUPPLY_SHOCKS));
        const add = Math.min(perHour, profile.cap - have, affordable);
        if (add <= 0) continue;
        const cost = money(add * profile.unitCost);
        entity.inventory[sku] = have + add;
        entity.cash = money(entity.cash - cost);
        entity.spend = money(entity.spend + cost);
        this.emit("stock_replenished", `${entity.name} restocked ${add} ${sku}.`, { entityId: entity.id, sku, added: add, cost });
      }
    }
  }

  /** Cohort mode: district demand buys from stands; map citizens just wander (own stream, no economics). */
  private stepCohorts(): void {
    const state = this.state;
    const cohorts = state.cohorts!;
    const host: CohortHost = {
      cohorts,
      minute: state.minute,
      weather: state.weather,
      random: () => this.random("demand"),
      surge: (product) => this.shockMultiplier(product, DEMAND_SHOCKS),
      willingness: (product) => CITIZEN_WILLINGNESS[product][state.weather],
      sell: (stand, product, units, unitPrice) => {
        const amount = money(units * unitPrice);
        stand.inventory[product] = (stand.inventory[product] ?? 0) - units;
        stand.cash = money(stand.cash + amount);
        stand.revenue = money(stand.revenue + amount);
        this.bills?.accrueSalesTax(stand, amount);
        stand.reputation = money(clamp(stand.reputation + 0.2, 0, 100));
        const tally = ownOrSet(cohorts.hourSales, stand.id, (): [number, number, number] => [0, 0, 0]);
        tally[product === "lemonade" ? 0 : 1] += units;
        tally[2] = money(tally[2] + amount);
      },
      stockout: (stand) => {
        stand.stockoutCount += 1;
        stand.reputation = money(clamp(stand.reputation - 1, 0, 100));
      },
    };
    this.cohortDemand!.step(host, MARKET_RULES.citizenStepMinutes);
    const { width, height } = state.map;
    for (const citizen of state.citizens) {
      const dir = DIRECTIONS[Math.floor(drawStream(state.rng, state.seed, "cosmetic") * DIRECTIONS.length)];
      citizen.position = { x: clamp(citizen.position.x + dir.x, 0, width - 1), y: clamp(citizen.position.y + dir.y, 0, height - 1) };
    }
  }

  /** One aggregated `district_sales` event per stand that sold this hour. */
  private flushDistrictSales(): void {
    const cohorts = this.state.cohorts!;
    for (const [entityId, [lemonade, hotdog, revenue]] of Object.entries(cohorts.hourSales)) {
      const name = this.findEntity(entityId)?.name ?? entityId;
      this.emit("district_sales", `${name} sold ${lemonade} lemonade and ${hotdog} hotdog this hour ($${revenue.toFixed(2)}).`, {
        entityId,
        lemonade,
        hotdog,
        revenue,
      });
    }
    cohorts.hourSales = {};
  }

  private payCitizens(): void {
    for (const citizen of this.state.citizens) citizen.money = Math.min(200, citizen.money + 4);
  }

  private stepCitizens(): void {
    const weather = this.state.weather;
    const { width, height } = this.state.map;
    const thirstRate = Math.round(THIRST_RATE[weather] * this.shockMultiplier("lemonade", DEMAND_SHOCKS));
    const hungerRate = Math.round(HUNGER_RATE[weather] * this.shockMultiplier("hotdog", DEMAND_SHOCKS));
    // Listings don't change during a citizen step; stock and reputation do, so those are read live.
    const stands: Record<ProductSkuId, BusinessEntity[]> = { lemonade: [], hotdog: [] };
    for (const e of this.state.entities) {
      if (e.type !== "stand") continue;
      for (const product of PRODUCT_SKU_IDS) if (e.listings[product]?.active) stands[product].push(e);
    }
    for (const citizen of this.state.citizens) {
      citizen.thirst = Math.min(100, citizen.thirst + thirstRate + Math.floor(this.random("demand") * 3));
      citizen.hunger = Math.min(100, citizen.hunger + hungerRate + Math.floor(this.random("demand") * 3));
      const dir = DIRECTIONS[Math.floor(this.random("citizens") * DIRECTIONS.length)];
      citizen.position = {
        x: clamp(citizen.position.x + dir.x, 0, width - 1),
        y: clamp(citizen.position.y + dir.y, 0, height - 1),
      };

      const want: ProductSkuId | null =
        citizen.thirst >= MARKET_RULES.needThreshold && citizen.thirst >= citizen.hunger
          ? "lemonade"
          : citizen.hunger >= MARKET_RULES.needThreshold
            ? "hotdog"
            : null;
      if (!want) {
        citizen.patience = 100;
        continue;
      }

      // Best-value stand overall (`top`) and best one with stock (`seller`): highest score, then lowest id.
      const willing = CITIZEN_WILLINGNESS[want][weather];
      let top: BusinessEntity | undefined;
      let topScore = 0;
      let seller: BusinessEntity | undefined;
      let sellerScore = 0;
      for (const e of stands[want]) {
        const price = e.listings[want].price;
        if (price > willing || price > citizen.money) continue;
        const score = (0.5 + e.reputation / 100) * (willing - price) - 0.12 * manhattan(e.location, citizen.position);
        if (!top || score > topScore || (score === topScore && e.id < top.id)) {
          top = e;
          topScore = score;
        }
        if ((e.inventory[want] ?? 0) >= 1 && (!seller || score > sellerScore || (score === sellerScore && e.id < seller.id))) {
          seller = e;
          sellerScore = score;
        }
      }

      if (top && (top.inventory[want] ?? 0) < 1) {
        top.stockoutCount += 1;
        top.reputation = money(clamp(top.reputation - 1, 0, 100));
        this.emit("stockout", `${citizen.name} wanted ${want} from ${top.name}, but it was sold out.`, {
          entityId: top.id,
          citizenId: citizen.id,
          sku: want,
        });
      }
      if (!seller) {
        citizen.patience -= 10;
        if (citizen.patience <= 0) {
          // Gives up and goes home; the need fades.
          if (want === "lemonade") citizen.thirst = 20;
          else citizen.hunger = 20;
          citizen.patience = 100;
        }
        continue;
      }

      const price = seller.listings[want].price;
      citizen.money = money(citizen.money - price);
      if (want === "lemonade") citizen.thirst = Math.max(0, citizen.thirst - 70);
      else citizen.hunger = Math.max(0, citizen.hunger - 70);
      citizen.patience = 100;
      seller.inventory[want] = (seller.inventory[want] ?? 0) - 1;
      seller.cash = money(seller.cash + price);
      seller.revenue = money(seller.revenue + price);
      this.bills?.accrueSalesTax(seller, price);
      seller.reputation = money(clamp(seller.reputation + 0.2, 0, 100));
      this.emit("citizen_purchase", `${citizen.name} bought ${want} at ${seller.name} ($${price.toFixed(2)}).`, {
        entityId: seller.id,
        citizenId: citizen.id,
        sku: want,
        price,
      });
    }
  }

  // ----------------------------------------------------------------- helpers

  /** Fastest honest ETA for a courier: travel to the seller, then on to the buyer. */
  minEtaMinutes(courier: Pick<BusinessEntity, "location">, order: Pick<B2BOrder, "sellerId" | "buyerId">): number {
    const seller = this.findEntity(order.sellerId);
    const buyer = this.findEntity(order.buyerId);
    if (!seller || !buyer) return 5;
    return minDeliveryEtaMinutes(courier.location, seller.location, buyer.location);
  }

  private findEntity(id: string): BusinessEntity | undefined {
    return this.entityById.get(id);
  }

  /** Rebuilds every index from `this.state` (constructor only; mutations keep them in sync after that). */
  private rebuildIndexes(): void {
    for (const e of this.state.entities) this.entityById.set(e.id, e);
    for (const order of this.state.orders) {
      this.orderById.set(order.id, order);
      if (order.status === "open_for_bids" || order.status === "in_transit") counter(this.openOrdersByBuyer, order.buyerId, 1);
      if (order.status === "in_transit" && order.assignedCourierId) counter(this.inTransitByCourier, order.assignedCourierId, 1);
    }
    for (const bid of this.state.bids) {
      this.bidById.set(bid.id, bid);
      const list = this.bidsByOrder.get(bid.orderId);
      if (list) list.push(bid);
      else this.bidsByOrder.set(bid.orderId, [bid]);
    }
  }

  /** One draw from a named stream, so one system's draws never shift another's (legacy states share one stream). */
  private random(stream: string): number {
    if (this.state.rngState !== undefined) {
      const r = nextRandom(this.state.rngState);
      this.state.rngState = r.state;
      return r.value;
    }
    return drawStream(this.state.rng, this.state.seed, stream);
  }

  private allocId(prefix: string): string {
    const id = `${prefix}-${this.state.nextId}`;
    this.state.nextId += 1;
    return id;
  }

  private emit(type: MarketEventType, summary: string, data?: Record<string, unknown>): void {
    this.events.push({ seq: this.eventSeq++, minute: this.state.minute, type, summary, data });
  }

  private record(record: MarketActionRecord): MarketActionRecord {
    this.actions.push(record);
    this.timeline.push({ type: "action", record });
    return clone(record);
  }

  private accept(actorId: string, action: MarketAction, opts: MarketApplyOptions, createdId?: string): MarketActionRecord {
    return this.record({
      seq: this.actionSeq++,
      minute: this.state.minute,
      actorId,
      action, // already a fresh canonical copy owned by the kernel
      accepted: true,
      ...(createdId ? { createdId } : {}),
      ...(opts.rationale !== undefined ? { rationale: opts.rationale } : {}),
    });
  }

  private reject(actorId: string, action: MarketAction, reason: string, opts: MarketApplyOptions): MarketActionRecord {
    const record = this.record({
      seq: this.actionSeq++,
      minute: this.state.minute,
      actorId,
      action, // already a fresh canonical copy owned by the kernel
      accepted: false,
      reason,
      ...(opts.rationale !== undefined ? { rationale: opts.rationale } : {}),
    });
    this.emit("action_rejected", `${actorId} blocked on ${String((action as { type?: unknown })?.type)}: ${reason}`, {
      actorId,
      reason,
    });
    return record;
  }
}
