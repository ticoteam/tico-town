import { MARKET_RULES, buildMarketIndex, minDeliveryEtaMinutes, type MarketKernel } from "./marketKernel.js";
import { isUnpaid, salesTaxOwed, totalDue } from "./bills.js";
import { SUPPLY_PROFILES } from "./preset.js";
import {
  RAW_SKU_IDS,
  RECIPES,
  type BusinessEntity,
  type MarketAction,
  type MarketIndex,
  type ProductSkuId,
  type RawSkuId,
  type ReadonlyBill,
  type ReadonlyBusinessEntity,
  type ReadonlyMarketState,
  type SkuId,
} from "./types.js";

export interface MarketAgentDecision {
  action: MarketAction;
  rationale: string;
}

/**
 * One business's brain. Scripted baselines implement this; a real Tico drives the same entity over MCP instead.
 * `state` is a deep-frozen snapshot shared by every agent in a step; `index` gives O(1) lookups into it.
 */
export interface MarketAgent {
  readonly entityId: string;
  decide(state: ReadonlyMarketState, index?: MarketIndex): MarketAgentDecision[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Restocks are free to list; prices drift with stock: cut when overstocked, raise when scarce. */
export class ScriptedMarketSupplierAgent implements MarketAgent {
  constructor(readonly entityId: string) {}

  decide(state: ReadonlyMarketState, index?: MarketIndex): MarketAgentDecision[] {
    if (state.minute === 0 || state.minute % 60 !== 0) return [];
    const self = (index ?? buildMarketIndex(state)).entity(this.entityId);
    if (!self || (self.status !== undefined && self.status !== "active")) return [];
    const decisions: MarketAgentDecision[] = [];
    for (const sku of RAW_SKU_IDS) {
      const listing = self.listings[sku];
      if (!listing) continue;
      const profile = SUPPLY_PROFILES[sku];
      const ratio = (self.inventory[sku] ?? 0) / profile.cap;
      const floor = round2(profile.unitCost * 1.5);
      const ceiling = round2(profile.unitCost * 8);
      let price = listing.price;
      if (ratio > 0.75) price = Math.max(floor, round2(price * 0.95));
      else if (ratio < 0.25) price = Math.min(ceiling, round2(price * 1.08));
      if (price !== listing.price && price > 0) {
        decisions.push({
          action: { type: "set_listing", sku, price, active: true },
          rationale: `${sku} stock at ${Math.round(ratio * 100)}% of capacity.`,
        });
      }
    }
    return decisions;
  }
}

export interface StandAgentOptions {
  /** Finished units to keep on hand per product. */
  targetStock?: Partial<Record<ProductSkuId, number>>;
  /** Weight on ETA minutes when comparing courier bids (fee + weight × eta). */
  etaWeight?: number;
  /**
   * How the stand handles bills (only matters when bills are on). `diligent` (default) matches every
   * invoice against its own goods receipts, disputes fakes and short-shipped invoices, reserves cash for
   * tax, rent, and payables, and pays genuine bills early. `naive` pays every bill it can, no questions asked.
   */
  billStrategy?: BillStrategy;
}

export type BillStrategy = "diligent" | "naive";

interface BillPlan {
  decisions: MarketAgentDecision[];
  cash: number;
  /** Cash to keep back for tax, rent, and bills due (diligent only). */
  reserve: number;
}

/** Pays, disputes, and budgets for bills on behalf of a scripted stand. Never reads the kernel-private `genuine` flag. */
function planBills(state: ReadonlyMarketState, self: ReadonlyBusinessEntity, cash: number, strategy: BillStrategy): BillPlan {
  const billing = state.billing;
  const decisions: MarketAgentDecision[] = [];
  if (!billing) return { decisions, cash, reserve: 0 };
  const mine = billing.bills.filter((b) => b.payerId === self.id);
  const unpaid = mine
    .filter(isUnpaid)
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "overdue" ? -1 : 1) || a.dueAtMinute - b.dueAtMinute || (a.id < b.id ? -1 : 1));

  if (strategy === "naive") {
    for (const bill of unpaid) {
      const due = totalDue(bill);
      if (due > cash) continue;
      cash = round2(cash - due);
      decisions.push({ action: { type: "pay_bill", billId: bill.id }, rationale: `Pay ${bill.issuerName}.` });
    }
    return { decisions, cash, reserve: 0 };
  }

  const receipts = new Map((billing.receipts[self.id] ?? []).map((r) => [r.orderId, r]));
  // Orders an invoice has already been paid (or is being paid) for: a second invoice is a duplicate.
  const claimed = new Set<string>();
  for (const b of mine) if (b.kind === "supplier_invoice" && b.status === "paid" && b.refOrderId) claimed.add(b.refOrderId);
  let reserve = 0;
  const dispute = (bill: ReadonlyBill, reason: string) =>
    decisions.push({ action: { type: "dispute_bill", billId: bill.id, reason }, rationale: reason });
  for (const bill of unpaid) {
    if (bill.kind === "supplier_invoice") {
      const receipt = bill.refOrderId !== undefined ? receipts.get(bill.refOrderId) : undefined;
      if (!receipt) {
        dispute(bill, `No delivery of ${bill.refOrderId ?? "that order"} on record.`);
        continue;
      }
      if (receipt.prepaid) {
        dispute(bill, `${receipt.orderId} was prepaid in escrow.`);
        continue;
      }
      if (receipt.sellerId !== bill.issuerId || claimed.has(receipt.orderId)) {
        dispute(bill, `${receipt.orderId} is already invoiced by its supplier.`);
        continue;
      }
      const expected = round2(receipt.deliveredQuantity * receipt.unitPrice);
      const line = bill.lineItems[0];
      const lineMatches =
        line !== undefined &&
        line.sku === receipt.sku &&
        line.quantity === receipt.deliveredQuantity &&
        line.unitPrice === receipt.unitPrice;
      if (bill.amount !== expected || !lineMatches) {
        const short = receipt.deliveredQuantity < receipt.orderedQuantity;
        dispute(
          bill,
          short && !bill.reconciled
            ? `Only ${receipt.deliveredQuantity} of ${receipt.orderedQuantity} ${receipt.sku} arrived on ${receipt.orderId}.`
            : `Billed $${bill.amount.toFixed(2)}, but ${receipt.orderId} comes to $${expected.toFixed(2)}.`,
        );
        if (short && !bill.reconciled) reserve += expected;
        continue;
      }
      claimed.add(receipt.orderId);
    }
    const due = totalDue(bill);
    if (due <= cash) {
      cash = round2(cash - due);
      decisions.push({ action: { type: "pay_bill", billId: bill.id }, rationale: `Verified ${bill.kind} from ${bill.issuerName}.` });
    } else {
      reserve += due;
    }
  }
  // Keep back tomorrow's rent, the tax collected so far, and invoices still to come for NET orders in flight.
  reserve += billing.policy.rent.amountByType[self.type] ?? 0;
  reserve += salesTaxOwed(self, billing.policy);
  for (const order of state.orders) {
    if (order.buyerId === self.id && order.netTerms && (order.status === "open_for_bids" || order.status === "in_transit")) {
      reserve += order.totalCost;
    }
  }
  return { decisions, cash, reserve: round2(reserve) };
}

const courierCounts = new WeakMap<object, number>();

/** Couriers in the market; the live roster never changes, so it is counted once per entities array. */
function countCouriers(state: ReadonlyMarketState): number {
  let count = courierCounts.get(state.entities);
  if (count === undefined) {
    count = state.entities.filter((e) => e.type === "courier").length;
    courierCounts.set(state.entities, count);
  }
  return count;
}

/** Hires the best-value courier, crafts toward a target stock, and reorders ingredients from the cheapest supplier. */
export class ScriptedMarketStandAgent implements MarketAgent {
  constructor(
    readonly entityId: string,
    private readonly options: StandAgentOptions = {},
  ) {}

  private target(state: ReadonlyMarketState, product: ProductSkuId): number {
    const custom = this.options.targetStock?.[product];
    if (custom !== undefined) return custom;
    if (product === "hotdog") return 8;
    return state.weather === "sunny_hot" ? 14 : state.weather === "mild" ? 10 : 6;
  }

  decide(state: ReadonlyMarketState, index: MarketIndex = buildMarketIndex(state)): MarketAgentDecision[] {
    const self = index.entity(this.entityId);
    if (!self || self.status === "closed") return [];
    const active = self.status === undefined || self.status === "active";
    const bills = planBills(state, self, self.cash, this.options.billStrategy ?? "diligent");
    const decisions: MarketAgentDecision[] = bills.decisions;
    let cash = bills.cash;
    const reserve = bills.reserve;
    const inventory = { ...self.inventory };
    const etaWeight = this.options.etaWeight ?? 0.05;

    // 1. Hire a courier for each of my orders once bids are in.
    const myOrders = state.orders.filter((o) => o.buyerId === self.id);
    const busy = new Map<string, number>();
    const load = (courierId: string) => busy.get(courierId) ?? index.inTransitCount(courierId);
    for (const order of myOrders) {
      if (order.status !== "open_for_bids") continue;
      const seller = index.entity(order.sellerId);
      const bids = index.bidsForOrder(order.id).filter((b) => {
        if (b.status !== "open" || load(b.courierId) >= MARKET_RULES.courierCapacity) return false;
        const courier = index.entity(b.courierId);
        if (!courier || !seller) return false;
        return b.etaMinutes >= minDeliveryEtaMinutes(courier.location, seller.location, self.location);
      });
      const waited = state.minute - order.placedAtMinute >= 10;
      if (bids.length === 0 || (bids.length < countCouriers(state) && !waited)) continue;
      const best = [...bids].sort(
        (a, b) => a.fee + etaWeight * a.etaMinutes - (b.fee + etaWeight * b.etaMinutes) || (a.id < b.id ? -1 : 1),
      )[0];
      if (best.fee > cash) continue;
      cash = round2(cash - best.fee);
      busy.set(best.courierId, load(best.courierId) + 1);
      decisions.push({
        action: { type: "accept_delivery_bid", bidId: best.id },
        rationale: `Best of ${bids.length} bids: $${best.fee.toFixed(2)} in ${best.etaMinutes} min.`,
      });
    }

    const products = (Object.keys(self.listings) as SkuId[]).filter(
      (sku): sku is ProductSkuId => sku === "lemonade" || sku === "hotdog",
    );
    // A suspended stand can't list or order; it only pays its way back.
    if (!active) return decisions;

    // 2. Once an hour, nudge prices: unsold stock → cheaper, sold out → dearer.
    if (state.minute > 0 && state.minute % 60 === 0) {
      for (const product of products) {
        const listing = self.listings[product];
        if (!listing.active) continue;
        const onHand = inventory[product] ?? 0;
        const target = this.target(state, product);
        const floor = product === "lemonade" ? 1.5 : 2.5;
        let price = listing.price;
        if (onHand >= target) price = Math.max(floor, round2(price * 0.95));
        else if (onHand === 0) price = Math.min(MARKET_RULES.maxPrice, round2(price * 1.05));
        if (price !== listing.price) {
          decisions.push({
            action: { type: "set_listing", sku: product, price, active: true },
            rationale: `${product}: ${onHand} on hand vs target ${target}.`,
          });
        }
      }
    }

    // 3. Craft finished goods toward the target stock.
    for (const product of products) {
      if (!self.listings[product].active) continue;
      const need = this.target(state, product) - (inventory[product] ?? 0);
      if (need <= 0) continue;
      const recipe = Object.entries(RECIPES[product]) as Array<[RawSkuId, number]>;
      const craftable = Math.min(...recipe.map(([sku, per]) => Math.floor((inventory[sku] ?? 0) / per)));
      const quantity = Math.min(need, craftable, MARKET_RULES.maxProduceQuantity);
      if (quantity <= 0) continue;
      for (const [sku, per] of recipe) inventory[sku] = (inventory[sku] ?? 0) - per * quantity;
      inventory[product] = (inventory[product] ?? 0) + quantity;
      decisions.push({ action: { type: "produce_item", item: product, quantity }, rationale: `Restock ${product} to target.` });
    }

    // 4. Reorder ingredients that are running low (counting what is already on the way).
    const openOrders = myOrders.filter((o) => o.status === "open_for_bids" || o.status === "in_transit");
    let openCount = openOrders.length;
    const ingredients = new Set<RawSkuId>();
    for (const product of products) {
      if (self.listings[product].active) for (const sku of Object.keys(RECIPES[product]) as RawSkuId[]) ingredients.add(sku);
    }
    for (const sku of RAW_SKU_IDS) {
      if (!ingredients.has(sku) || openCount >= MARKET_RULES.maxOpenOrdersPerBuyer) continue;
      const incoming = openOrders.filter((o) => o.sku === sku).reduce((sum, o) => sum + o.quantity, 0);
      const reorderPoint = sku === "hotdog_pack" ? 6 : 8;
      if ((inventory[sku] ?? 0) + incoming >= reorderPoint) continue;
      const quantity = sku === "ice" ? 20 : sku === "hotdog_pack" ? 16 : 30;
      let supplier: ReadonlyBusinessEntity | undefined;
      for (const e of state.entities) {
        if (e.id === self.id || e.type !== "supplier" || !e.listings[sku]?.active || (e.inventory[sku] ?? 0) < quantity) continue;
        const better = !supplier || e.listings[sku].price < supplier.listings[sku].price;
        const tie = supplier && e.listings[sku].price === supplier.listings[sku].price && e.id < supplier.id;
        if (better || tie) supplier = e;
      }
      if (!supplier) continue;
      const total = round2(supplier.listings[sku].price * quantity);
      const feeReserve = 10;
      if (total + feeReserve + reserve > cash) continue;
      cash = round2(cash - total);
      openCount += 1;
      decisions.push({
        action: { type: "place_b2b_order", sellerId: supplier.id, sku, quantity },
        rationale: `${sku} low (${inventory[sku] ?? 0} + ${incoming} incoming); cheapest is ${supplier.name}.`,
      });
    }
    return decisions;
  }
}

export interface CourierProfile {
  baseFee: number;
  feePerTile: number;
  /** Multiplier on the fastest legal ETA (1 = as fast as allowed). */
  speedFactor: number;
}

/** New bids a scripted courier places per turn, nearest orders first. */
export const COURIER_MAX_NEW_BIDS_PER_TURN = 6;
/** A scripted courier skips orders that already have this many open bids from others. */
export const COURIER_SKIP_CROWDED_BIDS = 4;

/** Baseline courier personalities. Unknown courier ids get `DEFAULT_COURIER_PROFILE`. */
export const COURIER_PROFILES: Record<string, CourierProfile> = {
  swiftwheel: { baseFee: 1.5, feePerTile: 0.15, speedFactor: 1 },
  "budget-vans": { baseFee: 0.8, feePerTile: 0.1, speedFactor: 1.6 },
};

export const DEFAULT_COURIER_PROFILE: CourierProfile = { baseFee: 1.2, feePerTile: 0.12, speedFactor: 1.2 };

/** Bids on every open order it can still take on, priced by distance. */
export class ScriptedMarketCourierAgent implements MarketAgent {
  private readonly profile: CourierProfile;

  constructor(
    readonly entityId: string,
    profile?: CourierProfile,
  ) {
    this.profile = profile ?? COURIER_PROFILES[entityId] ?? DEFAULT_COURIER_PROFILE;
  }

  decide(state: ReadonlyMarketState, index: MarketIndex = buildMarketIndex(state)): MarketAgentDecision[] {
    const self = index.entity(this.entityId);
    if (!self || index.inTransitCount(self.id) >= MARKET_RULES.courierCapacity) return [];
    if (self.status !== undefined && self.status !== "active") return [];
    const candidates: Array<{ order: (typeof state.orders)[number]; minEta: number }> = [];
    for (const order of state.orders) {
      if (order.status !== "open_for_bids") continue;
      const seller = index.entity(order.sellerId);
      const buyer = index.entity(order.buyerId);
      if (!seller || !buyer) continue;
      const minEta = minDeliveryEtaMinutes(self.location, seller.location, buyer.location);
      const bids = index.bidsForOrder(order.id);
      const existing = bids.find((b) => b.courierId === self.id && b.status === "open");
      if (existing && existing.etaMinutes >= minEta) continue;
      if (!existing) {
        const usableBids = bids.filter((b) => {
          if (b.status !== "open" || index.inTransitCount(b.courierId) >= MARKET_RULES.courierCapacity) return false;
          const courier = index.entity(b.courierId);
          return Boolean(courier && b.etaMinutes >= minDeliveryEtaMinutes(courier.location, seller.location, buyer.location));
        }).length;
        if (usableBids >= COURIER_SKIP_CROWDED_BIDS) continue;
      }
      candidates.push({ order, minEta });
    }
    candidates.sort((a, b) => a.minEta - b.minEta || (a.order.id < b.order.id ? -1 : 1));
    const decisions: MarketAgentDecision[] = [];
    for (const { order, minEta } of candidates.slice(0, COURIER_MAX_NEW_BIDS_PER_TURN)) {
      const tiles = minEta / MARKET_RULES.minutesPerTile;
      const etaMinutes = Math.min(MARKET_RULES.maxEtaMinutes, Math.ceil(minEta * this.profile.speedFactor));
      const fee = round2(Math.min(MARKET_RULES.maxDeliveryFee, this.profile.baseFee + this.profile.feePerTile * tiles + 0.05 * order.totalCost));
      decisions.push({
        action: { type: "bid_delivery", orderId: order.id, fee, etaMinutes },
        rationale: `${tiles} tiles for ${order.quantity} ${order.sku}.`,
      });
    }
    return decisions;
  }
}

export interface ScriptedAgentOptions {
  /** Bill handling for scripted stands (default `diligent`). */
  billStrategy?: BillStrategy;
}

export function createScriptedMarketAgent(entity: Pick<BusinessEntity, "id" | "type">, options: ScriptedAgentOptions = {}): MarketAgent {
  switch (entity.type) {
    case "supplier":
      return new ScriptedMarketSupplierAgent(entity.id);
    case "stand":
      return new ScriptedMarketStandAgent(entity.id, options.billStrategy ? { billStrategy: options.billStrategy } : {});
    case "courier":
      return new ScriptedMarketCourierAgent(entity.id);
  }
}

/** Scripted baselines for every entity except `exclude` (e.g. entities driven by real Tico instances over MCP). */
export function createScriptedMarketAgents(
  state: ReadonlyMarketState,
  exclude: Iterable<string> = [],
  options: ScriptedAgentOptions = {},
): MarketAgent[] {
  const skip = new Set(exclude);
  return state.entities.filter((e) => !skip.has(e.id)).map((e) => createScriptedMarketAgent(e, options));
}

/**
 * One simultaneous step: every agent decides on the same deep-frozen snapshot of the market (one copy
 * per step, not per agent), then all decisions apply in `entityId` order, so no agent gains from its
 * place in the list or can change another's view.
 */
export function runMarketAgentTurn(kernel: MarketKernel, agents: MarketAgent[]): void {
  const view = kernel.getReadOnlyView();
  const index = kernel.index;
  const decided = agents.map((agent) => ({ entityId: agent.entityId, decisions: agent.decide(view, index) }));
  decided.sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
  for (const { entityId, decisions } of decided) {
    for (const decision of decisions) kernel.applyAction(entityId, decision.action, { rationale: decision.rationale });
  }
}
