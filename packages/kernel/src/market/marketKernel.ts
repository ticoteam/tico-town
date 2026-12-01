import { nextRandom } from "../random.js";
import type { Point } from "../types.js";
import { SUPPLY_PROFILES, createTicoTownMarket, type TicoTownMarketOptions } from "./preset.js";
import {
  BUSINESS_TYPE_RULES,
  PRODUCT_SKU_IDS,
  RAW_SKU_IDS,
  RECIPES,
  SKU_IDS,
  type B2BOrder,
  type BusinessEntity,
  type DeliveryBid,
  type LeaderboardEntry,
  type MarketAction,
  type MarketActionRecord,
  type MarketEvent,
  type MarketEventType,
  type MarketReplayLog,
  type MarketState,
  type MarketTimelineEntry,
  type ProductSkuId,
  type RawSkuId,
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

const DIRECTIONS: Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

function clone<T>(value: T): T {
  return structuredClone(value);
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

export interface MarketApplyOptions {
  rationale?: string;
}

/**
 * Deterministic multi-business Tico Town market. Every random draw comes from the seeded
 * Mulberry32 state stored in `MarketState`, and every tick and action is recorded in order,
 * so `MarketKernel.fromReplay(kernel.exportReplay())` rebuilds the exact same world.
 */
export class MarketKernel {
  private readonly initialState: MarketState;
  private state: MarketState;
  private actions: MarketActionRecord[] = [];
  private events: MarketEvent[] = [];
  private timeline: MarketTimelineEntry[] = [];
  private actionSeq = 1;
  private eventSeq = 1;

  constructor(initialState: MarketState) {
    this.initialState = clone(initialState);
    this.state = clone(initialState);
  }

  static createTicoTown(seed = 1, options?: TicoTownMarketOptions): MarketKernel {
    return new MarketKernel(createTicoTownMarket(seed, options));
  }

  static fromReplay(log: MarketReplayLog): MarketKernel {
    if (log.kind !== "tico-town-market" || log.version !== 1) {
      throw new Error("Not a Tico Town market replay (expected kind tico-town-market, version 1).");
    }
    const kernel = new MarketKernel(log.initialState);
    for (const entry of log.timeline) {
      if (entry.type === "tick") kernel.tick(entry.minutes);
      else kernel.applyAction(entry.record.actorId, entry.record.action, { rationale: entry.record.rationale });
    }
    return kernel;
  }

  getState(): MarketState {
    return clone(this.state);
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

  exportReplay(): MarketReplayLog {
    return {
      kind: "tico-town-market",
      version: 1,
      initialState: clone(this.initialState),
      finalMinute: this.state.minute,
      actions: clone(this.actions),
      events: clone(this.events),
      timeline: clone(this.timeline),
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
    // Work on the JSON form so the live run and a replay from saved JSON see identical input.
    const action = canonicalAction(rawAction) ?? ({ type: "invalid" } as unknown as MarketAction);
    const actor = this.findEntity(actorId);
    if (!actor) return this.reject(actorId, action, `Unknown entity: ${actorId}`, opts);
    if (typeof action !== "object" || action === null) return this.reject(actorId, action, "Action must be an object.", opts);
    const rules = BUSINESS_TYPE_RULES[actor.type];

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
        if (!seller) return this.reject(actorId, action, `Unknown seller: ${action.sellerId}`, opts);
        const listing = seller.listings[action.sku];
        if (!listing || !listing.active || !BUSINESS_TYPE_RULES[seller.type].canList.includes(action.sku)) {
          return this.reject(actorId, action, `${seller.name} has no active listing for ${action.sku}.`, opts);
        }
        const openOrders = this.state.orders.filter(
          (o) => o.buyerId === actor.id && (o.status === "open_for_bids" || o.status === "in_transit"),
        ).length;
        if (openOrders >= MARKET_RULES.maxOpenOrdersPerBuyer) {
          return this.reject(actorId, action, `Too many open orders (max ${MARKET_RULES.maxOpenOrdersPerBuyer}).`, opts);
        }
        const stock = seller.inventory[action.sku] ?? 0;
        if (stock < action.quantity) {
          return this.reject(actorId, action, `${seller.name} only has ${stock} ${action.sku} in stock.`, opts);
        }
        const totalCost = money(listing.price * action.quantity);
        if (actor.cash < totalCost) {
          return this.reject(actorId, action, `Insufficient cash: need $${totalCost.toFixed(2)}.`, opts);
        }
        // Escrow: buyer pays now, seller reserves stock; settled on delivery or refunded on cancel.
        actor.cash = money(actor.cash - totalCost);
        actor.spend = money(actor.spend + totalCost);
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
        };
        this.state.orders.push(order);
        this.emit("order_placed", `${actor.name} ordered ${order.quantity} ${order.sku} from ${seller.name} ($${totalCost.toFixed(2)}).`, {
          orderId: order.id,
          buyerId: actor.id,
          sellerId: seller.id,
        });
        return this.accept(actorId, action, opts, order.id);
      }

      case "bid_delivery": {
        if (!rules.canBidDelivery) return this.reject(actorId, action, "Only couriers can bid on deliveries.", opts);
        const order = this.state.orders.find((o) => o.id === action.orderId);
        if (!order) return this.reject(actorId, action, `Unknown order: ${String(action.orderId)}`, opts);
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
        for (const old of this.state.bids) {
          if (old.orderId === order.id && old.courierId === actor.id && old.status === "open") old.status = "replaced";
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
        this.emit("bid_placed", `${actor.name} bids $${fee.toFixed(2)} / ${bid.etaMinutes} min on ${order.id}.`, {
          bidId: bid.id,
          orderId: order.id,
          courierId: actor.id,
        });
        return this.accept(actorId, action, opts, bid.id);
      }

      case "accept_delivery_bid": {
        const bid = this.state.bids.find((b) => b.id === action.bidId);
        if (!bid) return this.reject(actorId, action, `Unknown bid: ${String(action.bidId)}`, opts);
        const order = this.state.orders.find((o) => o.id === bid.orderId);
        if (!order || order.buyerId !== actor.id) {
          return this.reject(actorId, action, "You can only accept bids on your own orders.", opts);
        }
        if (order.status !== "open_for_bids") return this.reject(actorId, action, `Order ${order.id} is not open for bids.`, opts);
        if (bid.status !== "open") return this.reject(actorId, action, `Bid ${bid.id} is ${bid.status}.`, opts);
        const courier = this.findEntity(bid.courierId);
        if (!courier) return this.reject(actorId, action, `Courier ${bid.courierId} is not in this market.`, opts);
        const active = this.state.orders.filter((o) => o.status === "in_transit" && o.assignedCourierId === courier.id).length;
        if (active >= MARKET_RULES.courierCapacity) {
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
        for (const other of this.state.bids) {
          if (other.orderId === order.id && other.id !== bid.id && other.status === "open") other.status = "rejected";
        }
        order.status = "in_transit";
        order.assignedCourierId = courier.id;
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
          return this.reject(actorId, action, `Unknown recipient: ${String(action.toId)}`, opts);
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
    this.timeline.push({ type: "tick", minutes });
    for (let i = 0; i < minutes; i++) {
      this.state.minute += 1;
      const m = this.state.minute;
      this.settleDeliveries();
      this.expireOrders();
      if (m % MARKET_RULES.spoilageStepMinutes === 0) this.spoil();
      if (m % MARKET_RULES.restockStepMinutes === 0) {
        this.restock();
        this.payCitizens();
      }
      if (m % MARKET_RULES.citizenStepMinutes === 0) this.stepCitizens();
    }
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
      order.status = "delivered";
      order.deliveredAtMinute = this.state.minute;
      buyer.inventory[order.sku] = (buyer.inventory[order.sku] ?? 0) + order.quantity;
      seller.cash = money(seller.cash + order.totalCost);
      seller.revenue = money(seller.revenue + order.totalCost);
      courier.cash = money(courier.cash + fee);
      courier.revenue = money(courier.revenue + fee);
      courier.deliveriesCompleted += 1;
      courier.location = { ...buyer.location };
      const late = this.state.minute > order.dueAtMinute;
      courier.reputation = money(clamp(courier.reputation + (late ? -2 : 1), 0, 100));
      seller.reputation = money(clamp(seller.reputation + 0.5, 0, 100));
      this.emit("order_delivered", `${courier.name} delivered ${order.quantity} ${order.sku} to ${buyer.name}${late ? " (late)" : ""}.`, {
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
      if (buyer) {
        buyer.cash = money(buyer.cash + order.totalCost);
        buyer.spend = money(buyer.spend - order.totalCost);
      }
      if (seller) seller.inventory[order.sku] = (seller.inventory[order.sku] ?? 0) + order.quantity;
      for (const bid of this.state.bids) {
        if (bid.orderId === order.id && bid.status === "open") bid.status = "rejected";
      }
      this.emit("order_cancelled", `${order.id} expired without a courier; buyer refunded.`, { orderId: order.id });
    }
  }

  private spoil(): void {
    const weather = this.state.weather;
    for (const entity of this.state.entities) {
      for (const sku of ["ice", "lemons"] as const) {
        const qty = entity.inventory[sku] ?? 0;
        if (qty <= 0) continue;
        const lost = Math.min(qty, Math.floor(qty * SPOILAGE_RATE[sku][weather] + this.random()));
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
      if (entity.type !== "supplier") continue;
      for (const sku of RAW_SKU_IDS) {
        if (!entity.listings[sku]) continue;
        const profile = SUPPLY_PROFILES[sku];
        const have = entity.inventory[sku] ?? 0;
        const affordable = Math.floor(entity.cash / profile.unitCost);
        const add = Math.min(profile.perHour[this.state.weather], profile.cap - have, affordable);
        if (add <= 0) continue;
        const cost = money(add * profile.unitCost);
        entity.inventory[sku] = have + add;
        entity.cash = money(entity.cash - cost);
        entity.spend = money(entity.spend + cost);
        this.emit("stock_replenished", `${entity.name} restocked ${add} ${sku}.`, { entityId: entity.id, sku, added: add, cost });
      }
    }
  }

  private payCitizens(): void {
    for (const citizen of this.state.citizens) citizen.money = Math.min(200, citizen.money + 4);
  }

  private stepCitizens(): void {
    const weather = this.state.weather;
    const { width, height } = this.state.map;
    for (const citizen of this.state.citizens) {
      citizen.thirst = Math.min(100, citizen.thirst + THIRST_RATE[weather] + Math.floor(this.random() * 3));
      citizen.hunger = Math.min(100, citizen.hunger + HUNGER_RATE[weather] + Math.floor(this.random() * 3));
      const dir = DIRECTIONS[Math.floor(this.random() * DIRECTIONS.length)];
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

      const willing = CITIZEN_WILLINGNESS[want][weather];
      const candidates = this.state.entities
        .filter((e) => {
          const listing = e.listings[want];
          return e.type === "stand" && listing?.active && listing.price <= willing && listing.price <= citizen.money;
        })
        .map((e) => ({
          entity: e,
          score: (0.5 + e.reputation / 100) * (willing - e.listings[want].price) - 0.12 * manhattan(e.location, citizen.position),
        }))
        .sort((a, b) => b.score - a.score || (a.entity.id < b.entity.id ? -1 : 1));

      const top = candidates[0]?.entity;
      if (top && (top.inventory[want] ?? 0) < 1) {
        top.stockoutCount += 1;
        top.reputation = money(clamp(top.reputation - 1, 0, 100));
        this.emit("stockout", `${citizen.name} wanted ${want} from ${top.name}, but it was sold out.`, {
          entityId: top.id,
          citizenId: citizen.id,
          sku: want,
        });
      }
      const seller = candidates.find((c) => (c.entity.inventory[want] ?? 0) >= 1)?.entity;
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
    return this.state.entities.find((e) => e.id === id);
  }

  private random(): number {
    const r = nextRandom(this.state.rngState);
    this.state.rngState = r.state;
    return r.value;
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
      action: clone(action),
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
      action: clone(action),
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
