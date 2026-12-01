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

export interface MarketState {
  seed: number;
  rngState: number;
  minute: number;
  weather: Weather;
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
  | "action_rejected";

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

export interface MarketReplayLog {
  kind: "tico-town-market";
  version: 1;
  initialState: MarketState;
  finalMinute: number;
  actions: MarketActionRecord[];
  events: MarketEvent[];
  timeline: MarketTimelineEntry[];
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
