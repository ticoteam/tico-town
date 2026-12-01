import type { Point } from "../types.js";

/** Data-driven business roles. Rules for each live in `BUSINESS_TYPE_RULES`. */
export type BusinessType = "supplier" | "stand" | "courier";

export type SkuId = "lemons" | "sugar" | "ice" | "cups" | "hotdog_pack" | "lemonade" | "hotdog";

export type Weather = "sunny_hot" | "mild" | "rainy";

/** Raw goods suppliers sell wholesale to stands. */
export type RawSkuId = "lemons" | "sugar" | "ice" | "cups" | "hotdog_pack";

/** Finished goods stands craft and sell to citizens. */
export type ProductSkuId = "lemonade" | "hotdog";

export const SKU_IDS: readonly SkuId[] = ["lemons", "sugar", "ice", "cups", "hotdog_pack", "lemonade", "hotdog"];
export const RAW_SKU_IDS: readonly RawSkuId[] = ["lemons", "sugar", "ice", "cups", "hotdog_pack"];
export const PRODUCT_SKU_IDS: readonly ProductSkuId[] = ["lemonade", "hotdog"];
export const WEATHERS: readonly Weather[] = ["sunny_hot", "mild", "rainy"];

export interface MarketListing {
  sku: SkuId;
  price: number;
  active: boolean;
}

export interface BusinessEntity {
  id: string;
  name: string;
  type: BusinessType;
  location: Point;
  cash: number;
  /** Cash at the start of the run; `cash === startingCash + revenue - spend` always holds. */
  startingCash: number;
  inventory: Partial<Record<SkuId, number>>;
  /** Keyed by SKU id. */
  listings: Record<string, MarketListing>;
  reputation: number;
  revenue: number;
  spend: number;
  spoilageCount: number;
  stockoutCount: number;
  deliveriesCompleted: number;
}

export type B2BOrderStatus = "open_for_bids" | "in_transit" | "delivered" | "cancelled";

export interface B2BOrder {
  id: string;
  buyerId: string;
  sellerId: string;
  sku: SkuId;
  quantity: number;
  unitPrice: number;
  totalCost: number;
  placedAtMinute: number;
  /** Delivery deadline. An order still `open_for_bids` at this minute is cancelled and refunded. */
  dueAtMinute: number;
  status: B2BOrderStatus;
  assignedCourierId?: string;
  deliveryFee?: number;
  /** Set when a bid is accepted: minute the courier drops the goods at the buyer. */
  deliverAtMinute?: number;
  deliveredAtMinute?: number;
}

export interface DeliveryBid {
  id: string;
  orderId: string;
  courierId: string;
  fee: number;
  etaMinutes: number;
  /** `replaced` when the same courier re-bid on the order. */
  status: "open" | "accepted" | "rejected" | "replaced";
  placedAtMinute: number;
}

export interface MarketCitizen {
  id: string;
  name: string;
  position: Point;
  money: number;
  /** 0–100; above `NEED_THRESHOLD` the citizen wants a drink. */
  thirst: number;
  /** 0–100; above `NEED_THRESHOLD` the citizen wants food. */
  hunger: number;
  /** 0–100; drops while a need goes unmet, the citizen gives up at 0. */
  patience: number;
}

export interface MarketMessage {
  id: string;
  minute: number;
  fromId: string;
  toId: string;
  body: string;
}

export interface MarketMap {
  name: "Tico Town";
  width: 14;
  height: 10;
}

/** Weather switches to `weather` at `minute`. */
export interface WeatherChange {
  minute: number;
  weather: Weather;
}

export type MarketShockKind = "supply_shortage" | "supply_glut" | "demand_surge";

/**
 * A market-wide shock active for `startMinute <= minute < endMinute`. Supply shocks scale a raw SKU's
 * hourly restock; a demand surge scales how fast citizens want a product.
 */
export interface MarketShock {
  id: string;
  kind: MarketShockKind;
  startMinute: number;
  endMinute: number;
  sku: RawSkuId | ProductSkuId;
  multiplier: number;
}

/**
 * Weather and shocks drawn ahead of time from their own RNG streams, never from anything an agent
 * does, so paired A/B runs on one seed share them exactly (Common Random Numbers).
 */
export interface MarketSchedule {
  dynamicWeather: boolean;
  shocksEnabled: boolean;
  /** Upcoming weather changes, oldest first (applied ones are dropped). */
  weather: WeatherChange[];
  /** Active and upcoming shocks, by start minute (ended ones are dropped). */
  shocks: MarketShock[];
  /** Schedule is drawn up to (not including) this minute; extended a day at a time. */
  generatedUntil: number;
}

export interface MarketState {
  seed: number;
  /** Named RNG streams (stream name → Mulberry32 state), each seeded from `hash(seed, name)`. */
  rng: Record<string, number>;
  /** Legacy single stream from version 1 replays; when present every draw uses it, so old logs replay exactly. */
  rngState?: number;
  minute: number;
  weather: Weather;
  schedule: MarketSchedule;
  map: MarketMap;
  entities: BusinessEntity[];
  orders: B2BOrder[];
  bids: DeliveryBid[];
  citizens: MarketCitizen[];
  messages: MarketMessage[];
  nextId: number;
}

export type MarketAction =
  | { type: "set_listing"; sku: SkuId; price: number; active?: boolean }
  | { type: "place_b2b_order"; sellerId: string; sku: SkuId; quantity: number }
  | { type: "bid_delivery"; orderId: string; fee: number; etaMinutes: number }
  | { type: "accept_delivery_bid"; bidId: string }
  | { type: "produce_item"; item: ProductSkuId; quantity?: number }
  | { type: "send_message"; toId: string; body: string };

export interface MarketActionRecord {
  seq: number;
  minute: number;
  actorId: string;
  action: MarketAction;
  accepted: boolean;
  reason?: string;
  /** Id of the order, bid, or message the action created (when it created one). */
  createdId?: string;
  rationale?: string;
}

export type MarketEventType =
  | "listing_set"
  | "order_placed"
  | "bid_placed"
  | "bid_accepted"
  | "order_delivered"
  | "order_cancelled"
  | "item_produced"
  | "message_sent"
  | "stock_replenished"
  | "spoilage"
  | "citizen_purchase"
  | "stockout"
  | "action_rejected"
  | "weather_changed"
  | "shock_started"
  | "shock_ended";

export interface MarketEvent {
  seq: number;
  minute: number;
  type: MarketEventType;
  summary: string;
  data?: Record<string, unknown>;
}

export type MarketTimelineEntry =
  | { type: "tick"; minutes: number }
  | { type: "action"; record: MarketActionRecord };

/** State fingerprint at the end of each sim day, so a replay can prove it never drifted. */
export interface MarketDailyHash {
  day: number;
  minute: number;
  hash: string;
}

/** Version 1 logs (still readable): actions and events stored alongside the timeline. */
export interface MarketReplayLogV1 {
  kind: "tico-town-market";
  version: 1;
  initialState: MarketState;
  finalMinute: number;
  actions: MarketActionRecord[];
  events: MarketEvent[];
  timeline: MarketTimelineEntry[];
}

/** Version 2: actions and events are rebuilt by replaying `timeline`; daily hashes catch drift. */
export interface MarketReplayLogV2 {
  kind: "tico-town-market";
  version: 2;
  initialState: MarketState;
  finalMinute: number;
  timeline: MarketTimelineEntry[];
  dailyStateHashes: MarketDailyHash[];
  /** State hash at `finalMinute`, so edits after the last daily checkpoint (or in runs under a day) are caught. */
  finalStateHash: string;
}

export type MarketReplayLog = MarketReplayLogV1 | MarketReplayLogV2;

type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

/** A read-only market (at runtime, a deep-frozen snapshot shared by every scripted agent in a step). */
export type ReadonlyMarketState = DeepReadonly<MarketState>;
export type ReadonlyBusinessEntity = DeepReadonly<BusinessEntity>;
export type ReadonlyDeliveryBid = DeepReadonly<DeliveryBid>;

/** O(1) lookups over the live market, kept in sync by the kernel on every change. */
export interface MarketIndex {
  entity(id: string): ReadonlyBusinessEntity | undefined;
  /** Hot bids on an order, oldest first. */
  bidsForOrder(orderId: string): readonly ReadonlyDeliveryBid[];
  /** Orders a buyer has `open_for_bids` or `in_transit`. */
  openOrderCount(buyerId: string): number;
  /** Orders a courier has `in_transit`. */
  inTransitCount(courierId: string): number;
}

export interface LeaderboardEntry {
  rank: number;
  entityId: string;
  name: string;
  type: BusinessType;
  /** `revenue - spend`, which equals `cash - startingCash` (escrowed cash counts as spent). */
  netProfit: number;
  cash: number;
  revenue: number;
  spend: number;
  spoilageCount: number;
  stockoutCount: number;
  deliveriesCompleted: number;
  reputation: number;
}

/** What each business type may do. Enforced by the kernel, so swapping in a real Tico can't widen it. */
export interface BusinessTypeRules {
  /** SKUs this type may list for sale. */
  canList: readonly SkuId[];
  /** SKUs this type may order wholesale. */
  canBuy: readonly SkuId[];
  canProduce: boolean;
  canBidDelivery: boolean;
}

export const BUSINESS_TYPE_RULES: Readonly<Record<BusinessType, Readonly<BusinessTypeRules>>> = Object.freeze({
  supplier: Object.freeze({ canList: Object.freeze([...RAW_SKU_IDS]), canBuy: Object.freeze([]), canProduce: false, canBidDelivery: false }),
  stand: Object.freeze({ canList: Object.freeze([...PRODUCT_SKU_IDS]), canBuy: Object.freeze([...RAW_SKU_IDS]), canProduce: true, canBidDelivery: false }),
  courier: Object.freeze({ canList: Object.freeze([]), canBuy: Object.freeze([]), canProduce: false, canBidDelivery: true }),
});

/** Ingredients for one unit of each finished product. */
export const RECIPES: Readonly<Record<ProductSkuId, Readonly<Partial<Record<RawSkuId, number>>>>> = Object.freeze({
  lemonade: Object.freeze({ lemons: 1, sugar: 1, ice: 1, cups: 1 }),
  hotdog: Object.freeze({ hotdog_pack: 1 }),
});
