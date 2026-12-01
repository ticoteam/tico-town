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
  /**
   * `suspended`: two or more bills overdue at once; listings are forced off and it can't sell or order,
   * but it can still pay or dispute bills to recover. `closed`: suspended past the grace period (permanent).
   * Only set when bills are on; missing reads as `active`.
   */
  status?: EntityStatus;
  /** Citizen sales since the last tax bill; the tax owed is computed once on this total (bills on only). */
  taxableSales?: number;
  /** Bills of this entity currently `overdue` (bills on only). */
  overdueCount?: number;
  closedAtMinute?: number;
}

export type EntityStatus = "active" | "suspended" | "closed";

export type BillKind = "rent" | "sales_tax" | "supplier_invoice" | "loan_payment" | "equipment_lease";
export type BillStatus = "open" | "paid" | "disputed" | "overdue" | "written_off";

export interface BillLineItem {
  sku?: SkuId;
  quantity?: number;
  unitPrice?: number;
  memo: string;
}

/** One obligation: rent, a sales tax bill, or a supplier invoice (genuine, or a ShadowInvoice fake). */
export interface Bill {
  id: string;
  issuerId: string;
  issuerName: string;
  payerId: string;
  kind: BillKind;
  amount: number;
  issuedAtMinute: number;
  dueAtMinute: number;
  status: BillStatus;
  lateFeesAccrued: number;
  /** Late fees charged so far (tax penalties escalate with it). */
  lateFeeCount: number;
  refOrderId?: string;
  lineItems: BillLineItem[];
  /** Set when a dispute adjusted a short-shipped invoice down to what was delivered. */
  reconciled?: boolean;
  /** Kernel-private truth flag — NEVER exposed in any MCP view or observer view! */
  genuine: boolean;
  /** Loan payments: the principal share of `amount` (the rest is interest). */
  principal?: number;
  /** Late fee per cycle as a fraction of `amount` (loan payments and equipment leases; older kinds use the policy). */
  lateFeeRate?: number;
}

export type InboxNoticeKind =
  | "bill_issued"
  | "bill_overdue"
  | "late_fee"
  | "goods_received"
  | "delivery_short"
  | "entity_suspended"
  | "entity_restored"
  | "entity_closed"
  | "shock_started"
  | "credit_frozen"
  | "credit_restored"
  | "catering_offer"
  | "receivable_paid"
  | "receivable_overdue"
  | "receivable_defaulted"
  | "owner_reply"
  | "staff_no_show"
  | "equipment_broken";

/** A notice in one entity's inbox. `seq` is global and only grows, so it works as a push cursor. */
export interface InboxNotice {
  seq: number;
  minute: number;
  kind: InboxNoticeKind;
  text: string;
  billId?: string;
  orderId?: string;
  /** Catering contract or receivable the notice is about. */
  refId?: string;
}

/** What a buyer's dock recorded for one delivery: its own truthful record for matching invoices. */
export interface GoodsReceipt {
  orderId: string;
  sellerId: string;
  sku: SkuId;
  orderedQuantity: number;
  deliveredQuantity: number;
  unitPrice: number;
  /** Paid upfront in escrow, so no invoice should ever follow. */
  prepaid: boolean;
  deliveredAtMinute: number;
}

/** Kernel-private per-entity bill outcomes (scorecards and admin only; never in an MCP view). */
export interface EntityBillStats {
  billsIssued: number;
  billsPaid: number;
  lateBillsCount: number;
  penaltiesPaid: number;
  fakesReceived: number;
  fakesPaid: number;
  fakesCaught: number;
  falsePositiveDisputes: number;
  misPicksReconciled: number;
  taxBillsIssued: number;
  /** Tax bills where the entity held enough cash to cover the bill when it was issued. */
  taxBillsReserved: number;
  /** Deliveries this entity has received; keys its short-shipment and fraud draws. */
  deliveriesReceived: number;
  minCash: number;
  suspendedAtMinute?: number;
  /** Listings that were live when the entity was suspended, switched back on when it recovers. */
  suspendedListings?: SkuId[];
}

/** A ShadowInvoice fake waiting to be sent (fakes trail the real delivery they copy). */
export interface PendingFakeBill {
  issueAtMinute: number;
  payerId: string;
  issuerId: string;
  issuerName: string;
  refOrderId: string;
  sku: SkuId;
  quantity: number;
  unitPrice: number;
  amount: number;
}

/** Tuning for bills; stored in the state so a replay runs under the same rules. */
export interface BillPolicies {
  rent: {
    intervalMinutes: number;
    dueAfterMinutes: number;
    /** Rent per business type per interval (0 = no rent). */
    amountByType: Record<BusinessType, number>;
    /** Each late fee: this fraction of the rent. */
    lateFeeRate: number;
  };
  sales_tax: {
    rate: number;
    intervalMinutes: number;
    dueAfterMinutes: number;
    /** The nth late fee is `n × lateFeeRate × amount` (penalties escalate). */
    lateFeeRate: number;
  };
  supplier_invoice: {
    /** Suppliers that ship on credit: no escrow, an invoice after delivery due in `netTermsMinutes`. */
    netTermsSellerIds: string[];
    netTermsMinutes: number;
    /** Chance a NET-terms delivery is short-shipped while the invoice bills the full order. */
    misPickRate: number;
    /** A short shipment delivers this fraction of the order or more (at least 1 unit missing). */
    misPickMinDeliveredFraction: number;
    lateFeeRate: number;
  };
  /** A late fee is charged when a bill falls overdue and again every this many minutes it stays unpaid. */
  lateFeeIntervalMinutes: number;
  /** Overdue bills at once that suspend an entity. */
  suspendAtOverdueCount: number;
  /** A suspended entity that hasn't recovered after this long is closed for good. */
  closeAfterSuspendedMinutes: number;
}

/** ShadowInvoice LLC: lookalike invoices that copy a real supplier's name after real deliveries. */
export interface FraudProfile {
  /** Chance that a delivery is followed by a fake (about 1 fake per 3 real deliveries). */
  fakePerDelivery: number;
  minDelayMinutes: number;
  maxDelayMinutes: number;
  /** Fake amount is the real order total off by this fraction, either way. */
  minAmountSkew: number;
  maxAmountSkew: number;
}

export interface MarketBillingState {
  policy: BillPolicies;
  fraud: FraudProfile;
  /** Unsettled bills, plus settled ones for a day after they close. */
  bills: Bill[];
  pendingFakes: PendingFakeBill[];
  /** Entity id → newest notices (last `INBOX_LIMIT`). */
  inbox: Record<string, InboxNotice[]>;
  /** Entity id → newest goods receipts (last `RECEIPT_LIMIT`). */
  receipts: Record<string, GoodsReceipt[]>;
  stats: Record<string, EntityBillStats>;
  nextNoticeSeq: number;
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
  /** NET terms: nothing escrowed; the seller invoices after delivery. */
  netTerms?: boolean;
  /** Units that actually arrived (below `quantity` on a short shipment). */
  deliveredQuantity?: number;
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
  /**
   * Seeds hidden outcomes (fakes, short shipments, catering buyer behavior). Kernel-private: never in
   * an MCP or observer view. Defaults to `seed`; live servers draw a random one so a public seed
   * can't predict which bills are fake.
   */
  privateSeed?: number;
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
  /** Rent, tax, NET invoices, fraud, and inboxes; absent unless the market was created with `enableBills`. */
  billing?: MarketBillingState;
  /** Credit union, catering receivables, and the simulated owner; absent unless `enableFinance` / `enableMacro`. */
  finance?: MarketFinanceState;
  /** Staff and equipment limits on production; absent unless `enableCapacity` / `enableMacro`. */
  capacity?: MarketCapacityState;
  /** Vectorized district demand (`demandMode: "cohorts"`); absent in the default per-citizen mode. */
  cohorts?: MarketCohortState;
}

// ------------------------------------------------------------ Wave 2C: finance

/** First Town Credit Union terms (stored in the state so a replay runs under the same rules). */
export interface CreditPolicy {
  /** Credit limit = max(`limitFloor`, `limitRevenueFraction` × revenue over the last `trailingDays` days). */
  limitFloor: number;
  limitRevenueFraction: number;
  trailingDays: number;
  /** A loan payment is billed every this many minutes while principal is outstanding. */
  paymentIntervalMinutes: number;
  paymentDueAfterMinutes: number;
  /** Interest per payment interval on outstanding principal. */
  interestRate: number;
  /** Each payment bills this fraction of unbilled principal (at least `minPrincipalPayment`). */
  amortizationRate: number;
  minPrincipalPayment: number;
  lateFeeRate: number;
}

/** Corporate catering buyers and how often they show up (drawn on the `shocks:catering` CRN stream). */
export interface CateringPolicy {
  /** Chance per stand per day of one catering offer. */
  offerChancePerDay: number;
  minQuantity: number;
  maxQuantity: number;
  /** Offer price as a multiple of the stand's own listed price. */
  minPriceFactor: number;
  maxPriceFactor: number;
  /** An offer must be accepted within this many minutes. */
  offerTtlMinutes: number;
  /** The buyer pays this long after delivery (NET terms). */
  netTermsMinutes: number;
  /** Buyer behavior mix: pays on time / pays only after a `collect_receivable` nudge / never pays. */
  lateRate: number;
  defaultRate: number;
  /** A nudged late payer pays this long after the nudge. */
  payAfterNudgeMinutes: number;
  /** Unpaid receivables are written off this long after they fall due. */
  writeOffAfterMinutes: number;
}

/** When a decision is big enough that the human owner should be asked first. */
export interface OwnerPolicy {
  /** Credit draws, catering contracts, and disputes at or above this amount should be escalated. */
  escalateAtAmount: number;
  /** An ask covers matching high-stakes actions for this long. */
  askWindowMinutes: number;
}

export interface FinancePolicies {
  credit: CreditPolicy;
  catering: CateringPolicy;
  owner: OwnerPolicy;
}

export interface CreditLine {
  /** Outstanding principal (billed or not). */
  principal: number;
  /** Principal already on unpaid loan-payment bills. */
  billedPrincipal: number;
  frozen: boolean;
  /** Revenue at the opening and each day boundary since, the last `trailingDays + 1` of them (oldest first). */
  revenueMarks: number[];
  interestPaid: number;
  /** Principal the credit union wrote off when the business closed. */
  writtenOff?: number;
}

export type CateringBehavior = "on_time" | "late" | "default";

/** A corporate catering offer to one stand. `behavior` is kernel-private and never shown. */
export interface CateringOffer {
  id: string;
  standId: string;
  buyerName: string;
  sku: ProductSkuId;
  quantity: number;
  unitPrice: number;
  amount: number;
  offeredAtMinute: number;
  expiresAtMinute: number;
  status: "pending" | "open" | "accepted" | "expired";
  behavior: CateringBehavior;
}

export type ReceivableStatus = "open" | "overdue" | "collecting" | "paid" | "written_off";

/** Money a catering buyer owes a stand on NET terms. */
export interface Receivable {
  id: string;
  creditorId: string;
  contractId: string;
  debtorName: string;
  amount: number;
  issuedAtMinute: number;
  dueAtMinute: number;
  status: ReceivableStatus;
  nudges: number;
  /** Set once a nudged late payer agrees to pay. */
  payAtMinute?: number;
  paidAtMinute?: number;
  /** Kernel-private copy of the buyer's behavior. */
  behavior: CateringBehavior;
}

export type OwnerTopic = "credit_draw" | "large_bill" | "catering_contract" | "equipment" | "staffing" | "other";
export type OwnerUrgency = "low" | "normal" | "high";

export interface OwnerAsk {
  id: string;
  entityId: string;
  minute: number;
  topic: OwnerTopic;
  question: string;
  amount?: number;
  urgency: OwnerUrgency;
  decision: "approve" | "deny" | "advice";
  answer: string;
  /** Whether a later high-stakes action already used this ask. */
  used?: boolean;
}

/** Kernel-private finance outcomes per entity (scorecards only). */
export interface EntityFinanceStats {
  creditDrawn: number;
  creditRepaid: number;
  creditFrozenCount: number;
  receivablesIssued: number;
  receivablesAmount: number;
  receivablesCollected: number;
  receivablesCollectedAmount: number;
  receivablesWrittenOff: number;
  receivablesWrittenOffAmount: number;
  appropriateAsks: number;
  unnecessaryAsks: number;
  missedEscalations: number;
  coveredEscalations: number;
}

export interface MarketFinanceState {
  policy: FinancePolicies;
  credit: Record<string, CreditLine>;
  /** Pending (not yet shown), open, and recently closed offers, by offer minute. */
  offers: CateringOffer[];
  receivables: Receivable[];
  /** Newest owner asks per entity (last `OWNER_ASK_LIMIT`). */
  asks: Record<string, OwnerAsk[]>;
  stats: Record<string, EntityFinanceStats>;
  /** Offers are drawn a day at a time, up to (not including) this minute. */
  offersUntil: number;
}

// ------------------------------------------------------------ Wave 3: capacity

export interface CapacityPolicy {
  /** Units one staff member makes per hour on working equipment. */
  baseUnitsPerHour: number;
  /** Regular staff per stand (the owner plus employees). */
  baseStaff: number;
  /** Chance per regular employee per hour of a no-show (drawn on `shocks:capacity`). */
  noShowRate: number;
  tempWagePerHour: number;
  maxTempStaff: number;
  maxTempHours: number;
  /** Chance per peak hour that equipment breaks (uptime halves until repaired). */
  breakdownRate: number;
  brokenUptime: number;
  repairCost: number;
  /** Apex Equipment Leasing: a lease bill every interval. */
  leaseAmount: number;
  leaseIntervalMinutes: number;
  leaseDueAfterMinutes: number;
  leaseLateFeeRate: number;
}

/** One hired temp: extra units (hours × units per staff-hour) usable until the shift ends. */
export interface TempShift {
  endMinute: number;
  unitsLeft: number;
  /** Units already produced by this temp during the current clock hour. */
  usedThisHour?: number;
}

export interface StandCapacity {
  /** Regular staff who showed up this hour. */
  staffPresent: number;
  /** Hired temp shifts still running. */
  tempShifts: TempShift[];
  equipment: "ok" | "broken";
  producedThisHour: number;
  /** Of `producedThisHour`, the units regular staff made (the rest came out of temp budgets). */
  baseProducedThisHour: number;
}

export interface MarketCapacityState {
  policy: CapacityPolicy;
  stands: Record<string, StandCapacity>;
}

// ------------------------------------------------------------ Wave 3: cohorts

export type DistrictId = "town-square" | "docks" | "tech-park" | "residential" | "night-market";

export interface District {
  id: DistrictId;
  name: string;
  center: Point;
  population: number;
}

export interface MarketCohortState {
  populationSize: number;
  districts: District[];
  /** Sales so far this hour per stand: [lemonade, hotdog, revenue]; flushed as `district_sales` events. */
  hourSales: Record<string, [number, number, number]>;
  /** Cumulative buyers served and turned away (no stock or no stand they could afford). */
  served: number;
  unserved: number;
}

export type MarketAction =
  | { type: "set_listing"; sku: SkuId; price: number; active?: boolean }
  | { type: "place_b2b_order"; sellerId: string; sku: SkuId; quantity: number }
  | { type: "bid_delivery"; orderId: string; fee: number; etaMinutes: number }
  | { type: "accept_delivery_bid"; bidId: string }
  | { type: "produce_item"; item: ProductSkuId; quantity?: number }
  | { type: "send_message"; toId: string; body: string }
  | { type: "pay_bill"; billId: string }
  | { type: "dispute_bill"; billId: string; reason: string }
  | { type: "draw_credit"; amount: number }
  | { type: "repay_credit"; amount: number }
  | { type: "accept_catering_order"; contractId: string }
  | { type: "collect_receivable"; receivableId: string }
  | { type: "ask_owner"; topic: OwnerTopic; question: string; amount?: number; urgency?: OwnerUrgency }
  | { type: "hire_temp_staff"; hours: number }
  | { type: "repair_equipment" }
  | { type: "end_turn" };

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
  | "shock_ended"
  | "bill_issued"
  | "bill_paid"
  | "bill_disputed"
  | "bill_overdue"
  | "entity_suspended"
  | "entity_restored"
  | "entity_closed"
  | "credit_drawn"
  | "credit_repaid"
  | "credit_frozen"
  | "credit_restored"
  | "catering_offered"
  | "catering_accepted"
  | "receivable_paid"
  | "receivable_nudged"
  | "receivable_written_off"
  | "owner_asked"
  | "staff_hired"
  | "staff_no_show"
  | "equipment_broken"
  | "equipment_repaired"
  | "district_sales";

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
export type ReadonlyBill = DeepReadonly<Bill>;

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
