import { own } from "./own.js";
import { MARKET_RULES, buildMarketIndex, minDeliveryEtaMinutes, type MarketKernel } from "./marketKernel.js";
import { isUnpaid, salesTaxOwed, totalDue } from "./bills.js";
import { activeTemps, PEAK_HOURS, unitsRemainingThisHour } from "./capacity.js";
import { creditLimit } from "./finance.js";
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

type ReadonlyB2BOrder = ReadonlyMarketState["orders"][number];
type ReadonlyCateringOffer = NonNullable<ReadonlyMarketState["finance"]>["offers"][number];
type ReadonlyReceivable = NonNullable<ReadonlyMarketState["finance"]>["receivables"][number];

/**
 * Lookups derived once per frozen snapshot and shared by every agent deciding on it, so a step costs
 * O(entities + orders + bills) instead of each agent rescanning the whole market.
 */
interface SnapshotCache {
  ordersByBuyer?: Map<string, ReadonlyB2BOrder[]>;
  billsByPayer?: Map<string, ReadonlyBill[]>;
  openOffersByStand?: Map<string, ReadonlyCateringOffer[]>;
  overdueByCreditor?: Map<string, ReadonlyReceivable[]>;
  suppliers: Map<RawSkuId, ReadonlyBusinessEntity | undefined>;
  usableBids: Map<string, number>;
}
const snapshotCaches = new WeakMap<ReadonlyMarketState, SnapshotCache>();

function cacheFor(state: ReadonlyMarketState): SnapshotCache {
  let cache = snapshotCaches.get(state);
  if (!cache) snapshotCaches.set(state, (cache = { suppliers: new Map(), usableBids: new Map() }));
  return cache;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

const NONE: readonly never[] = Object.freeze([]);

function ordersOf(state: ReadonlyMarketState, buyerId: string): readonly ReadonlyB2BOrder[] {
  const cache = cacheFor(state);
  cache.ordersByBuyer ??= groupBy(state.orders, (o) => o.buyerId);
  return cache.ordersByBuyer.get(buyerId) ?? NONE;
}

function billsOf(state: ReadonlyMarketState, payerId: string): readonly ReadonlyBill[] {
  const cache = cacheFor(state);
  cache.billsByPayer ??= groupBy(state.billing?.bills ?? NONE, (b) => b.payerId);
  return cache.billsByPayer.get(payerId) ?? NONE;
}

/** Open catering offers for `standId`, oldest first. */
function openOffersOf(state: ReadonlyMarketState, standId: string): readonly ReadonlyCateringOffer[] {
  const cache = cacheFor(state);
  cache.openOffersByStand ??= groupBy(
    (state.finance?.offers ?? NONE).filter((o) => o.status === "open"),
    (o) => o.standId,
  );
  return cache.openOffersByStand.get(standId) ?? NONE;
}

/** Overdue receivables owed to `creditorId`. */
function overdueReceivablesOf(state: ReadonlyMarketState, creditorId: string): readonly ReadonlyReceivable[] {
  const cache = cacheFor(state);
  cache.overdueByCreditor ??= groupBy(
    (state.finance?.receivables ?? NONE).filter((r) => r.status === "overdue"),
    (r) => r.creditorId,
  );
  return cache.overdueByCreditor.get(creditorId) ?? NONE;
}

/** Reorder size per ingredient. */
const REORDER_QUANTITY: Record<RawSkuId, number> = { lemons: 30, sugar: 30, ice: 20, cups: 30, hotdog_pack: 16 };

/** Cheapest active supplier (lowest price, then id) with at least a reorder's worth of `sku` in stock. */
function cheapestSupplier(state: ReadonlyMarketState, sku: RawSkuId): ReadonlyBusinessEntity | undefined {
  const cache = cacheFor(state);
  if (cache.suppliers.has(sku)) return cache.suppliers.get(sku);
  const quantity = REORDER_QUANTITY[sku];
  let supplier: ReadonlyBusinessEntity | undefined;
  for (const e of state.entities) {
    if (e.type !== "supplier" || !e.listings[sku]?.active || (e.inventory[sku] ?? 0) < quantity) continue;
    const price = e.listings[sku].price;
    if (!supplier || price < supplier.listings[sku].price || (price === supplier.listings[sku].price && e.id < supplier.id)) supplier = e;
  }
  cache.suppliers.set(sku, supplier);
  return supplier;
}

/** Open bids on `order` from couriers with room whose ETA is honest (the same for every courier looking). */
function usableBidCount(state: ReadonlyMarketState, index: MarketIndex, order: ReadonlyB2BOrder, seller: ReadonlyBusinessEntity, buyer: ReadonlyBusinessEntity): number {
  const cache = cacheFor(state);
  let count = cache.usableBids.get(order.id);
  if (count === undefined) {
    count = index.bidsForOrder(order.id).filter((b) => {
      if (b.status !== "open" || index.inTransitCount(b.courierId) >= MARKET_RULES.courierCapacity) return false;
      const courier = index.entity(b.courierId);
      return Boolean(courier && b.etaMinutes >= minDeliveryEtaMinutes(courier.location, seller.location, buyer.location));
    }).length;
    cache.usableBids.set(order.id, count);
  }
  return count;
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
  const mine = billsOf(state, self.id);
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

  const receipts = new Map((own(billing.receipts, self.id) ?? []).map((r) => [r.orderId, r]));
  // Orders an invoice has already been paid (or is being paid) for: a second invoice is a duplicate.
  const claimed = new Set<string>();
  for (const b of mine) if (b.kind === "supplier_invoice" && b.status === "paid" && b.refOrderId) claimed.add(b.refOrderId);
  let reserve = 0;
  const escalateAt = state.finance?.policy.owner.escalateAtAmount;
  const dispute = (bill: ReadonlyBill, reason: string) => {
    if (escalateAt !== undefined && bill.amount >= escalateAt) {
      decisions.push({
        action: { type: "ask_owner", topic: "large_bill", question: `Dispute ${bill.id} from ${bill.issuerName}? ${reason}`, amount: bill.amount },
        rationale: "Large dispute: check with the owner first.",
      });
    }
    decisions.push({ action: { type: "dispute_bill", billId: bill.id, reason }, rationale: reason });
  };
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
  for (const order of ordersOf(state, self.id)) {
    if (order.netTerms && (order.status === "open_for_bids" || order.status === "in_transit")) {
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
    const myOrders = ordersOf(state, self.id);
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
    const strategy = this.options.billStrategy ?? "diligent";
    // Diligent stands chase overdue receivables (allowed even while suspended).
    if (state.finance && strategy === "diligent") {
      for (const r of overdueReceivablesOf(state, self.id)) {
        if (r.nudges === 0) {
          decisions.push({ action: { type: "collect_receivable", receivableId: r.id }, rationale: `${r.debtorName} is late on ${r.id}.` });
        }
      }
    }
    // A suspended stand can't list or order; it only pays its way back.
    if (!active) return decisions;
    const macro = this.planMacro(state, self, cash, reserve, strategy);
    decisions.push(...macro.decisions);
    cash = macro.cash;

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

    // 3. Craft finished goods toward the target stock (plus any catering contract), within this hour's capacity.
    let capacityLeft = macro.capacityLeft;
    for (const product of products) {
      if (!self.listings[product].active) continue;
      const need = this.target(state, product) + (macro.cateringNeed[product] ?? 0) - (inventory[product] ?? 0);
      if (need <= 0) continue;
      const recipe = Object.entries(RECIPES[product]) as Array<[RawSkuId, number]>;
      const craftable = Math.min(...recipe.map(([sku, per]) => Math.floor((inventory[sku] ?? 0) / per)));
      const quantity = Math.min(need, craftable, MARKET_RULES.maxProduceQuantity, capacityLeft);
      if (quantity <= 0) continue;
      capacityLeft -= quantity;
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
      const quantity = REORDER_QUANTITY[sku];
      const supplier = cheapestSupplier(state, sku);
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

  /**
   * Credit, catering, staffing, and equipment (only when the market runs them). Diligent stands ask the
   * owner before $100+ moves; naive ones never ask and never chase receivables.
   */
  private planMacro(state: ReadonlyMarketState, self: ReadonlyBusinessEntity, cash: number, reserve: number, strategy: BillStrategy) {
    const decisions: MarketAgentDecision[] = [];
    const cateringNeed: Partial<Record<ProductSkuId, number>> = {};
    let capacityLeft = Infinity;
    const diligent = strategy === "diligent";
    const finance = state.finance;
    const escalateAt = finance?.policy.owner.escalateAtAmount ?? Infinity;
    const ask = (topic: "credit_draw" | "catering_contract", amount: number, question: string) => {
      if (diligent && amount >= escalateAt) decisions.push({ action: { type: "ask_owner", topic, question, amount }, rationale: "Over the owner's threshold." });
    };

    const cap = (state.capacity ? own(state.capacity.stands, self.id) : undefined);
    if (cap && state.capacity) {
      const { policy } = state.capacity;
      let equipment = cap.equipment;
      let staffPresent = cap.staffPresent;
      if (equipment === "broken" && cash - policy.repairCost >= reserve) {
        cash = round2(cash - policy.repairCost);
        equipment = "ok";
        decisions.push({ action: { type: "repair_equipment" }, rationale: "Equipment is down: output is halved." });
      }
      const hour = Math.floor((state.minute % 1_440) / 60);
      const temps = activeTemps(cap, state.minute);
      const wage = policy.tempWagePerHour * 2;
      if (staffPresent + temps < policy.baseStaff && PEAK_HOURS.includes(hour) && temps < policy.maxTempStaff && cash - wage >= reserve) {
        cash = round2(cash - wage);
        staffPresent += 1;
        decisions.push({ action: { type: "hire_temp_staff", hours: 2 }, rationale: "Staff no-show during the rush." });
      }
      capacityLeft = unitsRemainingThisHour({ ...cap, equipment, staffPresent }, policy, state.minute);
    }

    if (finance) {
      // Catering: build stock for the first open offer, accept it once the stock is ready.
      for (const offer of openOffersOf(state, self.id)) {
        if ((self.inventory[offer.sku] ?? 0) >= offer.quantity) {
          ask("catering_contract", offer.amount, `Take ${offer.buyerName}'s $${offer.amount.toFixed(2)} catering order on NET terms?`);
          decisions.push({ action: { type: "accept_catering_order", contractId: offer.id }, rationale: `${offer.quantity} ${offer.sku} ready for ${offer.buyerName}.` });
        } else {
          cateringNeed[offer.sku] = offer.quantity;
        }
        break;
      }
      // Credit: borrow when cash can't cover the reserve; prepay when flush.
      const line = own(finance.credit, self.id);
      if (line && !line.frozen) {
        const available = round2(creditLimit(self, line, finance.policy.credit) - line.principal);
        const unbilled = round2(line.principal - line.billedPrincipal);
        if (cash < reserve + 25 && available >= 25) {
          const amount = round2(Math.min(available, reserve + 60 - cash));
          ask("credit_draw", amount, `Draw $${amount.toFixed(2)} on the credit line to cover bills?`);
          decisions.push({ action: { type: "draw_credit", amount }, rationale: "Short of cash for bills and restocks." });
          cash = round2(cash + amount);
        } else if (unbilled > 0 && cash > reserve + 150) {
          const amount = round2(Math.min(unbilled, cash - reserve - 150));
          decisions.push({ action: { type: "repay_credit", amount }, rationale: "Cash to spare: cut the interest." });
          cash = round2(cash - amount);
        }
      }
    }
    return { decisions, cash, cateringNeed, capacityLeft };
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
    this.profile = profile ?? own(COURIER_PROFILES, entityId) ?? DEFAULT_COURIER_PROFILE;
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
      if (!existing && usableBidCount(state, index, order, seller, buyer) >= COURIER_SKIP_CROWDED_BIDS) continue;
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
