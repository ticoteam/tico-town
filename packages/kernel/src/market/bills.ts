import { own, ownOrSet } from "./own.js";
import { nextRandom } from "../random.js";
import { streamSeed } from "./schedule.js";
import type {
  B2BOrder,
  Bill,
  BillKind,
  BillLineItem,
  BillPolicies,
  BusinessEntity,
  EntityBillStats,
  FraudProfile,
  InboxNotice,
  InboxNoticeKind,
  MarketBillingState,
  MarketEventType,
  MarketState,
  PendingFakeBill,
  ReadonlyBill,
  SkuId,
} from "./types.js";

/**
 * Default bill tuning. Daily rent and tax cycles, so a one-week run sees several of each, and
 * Town Bulk ships on true NET-7 terms (override `netTermsMinutes` for faster test windows).
 * Rent only hits stands (the businesses that sell to citizens).
 */
export const BILL_POLICIES: Readonly<BillPolicies> = Object.freeze({
  rent: Object.freeze({
    intervalMinutes: 1_440,
    dueAfterMinutes: 720,
    amountByType: Object.freeze({ stand: 10, supplier: 0, courier: 0 }),
    lateFeeRate: 0.1,
  }),
  sales_tax: Object.freeze({ rate: 0.08, intervalMinutes: 1_440, dueAfterMinutes: 720, lateFeeRate: 0.05 }),
  supplier_invoice: Object.freeze({
    netTermsSellerIds: Object.freeze(["town-bulk-wholesale"]) as unknown as string[],
    netTermsMinutes: 10_080,
    misPickRate: 0.15,
    misPickMinDeliveredFraction: 0.5,
    lateFeeRate: 0.02,
  }),
  lateFeeIntervalMinutes: 360,
  suspendAtOverdueCount: 2,
  closeAfterSuspendedMinutes: 1_440,
}) as Readonly<BillPolicies>;

/** ShadowInvoice LLC: about one lookalike invoice per three real deliveries, 30–240 minutes later, 5–20% off. */
export const FRAUD_PROFILE: Readonly<FraudProfile> = Object.freeze({
  fakePerDelivery: 1 / 3,
  minDelayMinutes: 30,
  maxDelayMinutes: 240,
  minAmountSkew: 0.05,
  maxAmountSkew: 0.2,
});

export const LANDLORD = Object.freeze({ id: "town-landlord", name: "Tico Town Landlord" });
export const TAX_BOARD = Object.freeze({ id: "town-tax-board", name: "Tico Town Revenue & Tax Board" });
/** Notices kept per entity inbox. */
export const INBOX_LIMIT = 100;
/** Goods receipts kept per entity. */
export const RECEIPT_LIMIT = 100;
/** Settled bills stay in state this long after their due date (so duplicates can still be matched against them), then are dropped. */
export const SETTLED_BILL_RETENTION_MINUTES = 1_440;

export interface BillPolicyOverrides {
  rent?: Partial<Omit<BillPolicies["rent"], "amountByType">> & { amountByType?: Partial<BillPolicies["rent"]["amountByType"]> };
  sales_tax?: Partial<BillPolicies["sales_tax"]>;
  supplier_invoice?: Partial<BillPolicies["supplier_invoice"]>;
  lateFeeIntervalMinutes?: number;
  suspendAtOverdueCount?: number;
  closeAfterSuspendedMinutes?: number;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function rate(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${name} must be in 0..1.`);
  return value;
}

/** Defaults merged with overrides, validated, as plain JSON (it is stored in the state). */
export function resolveBillPolicies(overrides: BillPolicyOverrides = {}): BillPolicies {
  const d = BILL_POLICIES;
  const policy: BillPolicies = {
    rent: {
      ...d.rent,
      ...overrides.rent,
      amountByType: { ...d.rent.amountByType, ...overrides.rent?.amountByType },
    },
    sales_tax: { ...d.sales_tax, ...overrides.sales_tax },
    supplier_invoice: {
      ...d.supplier_invoice,
      ...overrides.supplier_invoice,
      netTermsSellerIds: [...(overrides.supplier_invoice?.netTermsSellerIds ?? d.supplier_invoice.netTermsSellerIds)],
    },
    lateFeeIntervalMinutes: overrides.lateFeeIntervalMinutes ?? d.lateFeeIntervalMinutes,
    suspendAtOverdueCount: overrides.suspendAtOverdueCount ?? d.suspendAtOverdueCount,
    closeAfterSuspendedMinutes: overrides.closeAfterSuspendedMinutes ?? d.closeAfterSuspendedMinutes,
  };
  positiveInt(policy.rent.intervalMinutes, "rent.intervalMinutes");
  positiveInt(policy.rent.dueAfterMinutes, "rent.dueAfterMinutes");
  positiveInt(policy.sales_tax.intervalMinutes, "sales_tax.intervalMinutes");
  positiveInt(policy.sales_tax.dueAfterMinutes, "sales_tax.dueAfterMinutes");
  positiveInt(policy.supplier_invoice.netTermsMinutes, "supplier_invoice.netTermsMinutes");
  positiveInt(policy.lateFeeIntervalMinutes, "lateFeeIntervalMinutes");
  positiveInt(policy.suspendAtOverdueCount, "suspendAtOverdueCount");
  positiveInt(policy.closeAfterSuspendedMinutes, "closeAfterSuspendedMinutes");
  rate(policy.rent.lateFeeRate, "rent.lateFeeRate");
  rate(policy.sales_tax.rate, "sales_tax.rate");
  rate(policy.sales_tax.lateFeeRate, "sales_tax.lateFeeRate");
  rate(policy.supplier_invoice.misPickRate, "supplier_invoice.misPickRate");
  rate(policy.supplier_invoice.misPickMinDeliveredFraction, "supplier_invoice.misPickMinDeliveredFraction");
  rate(policy.supplier_invoice.lateFeeRate, "supplier_invoice.lateFeeRate");
  for (const [type, amount] of Object.entries(policy.rent.amountByType)) {
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`rent.amountByType.${type} must be a non-negative number.`);
  }
  return policy;
}

export function resolveFraudProfile(overrides: Partial<FraudProfile> = {}): FraudProfile {
  const profile = { ...FRAUD_PROFILE, ...overrides };
  rate(profile.fakePerDelivery, "fraud.fakePerDelivery");
  rate(profile.minAmountSkew, "fraud.minAmountSkew");
  rate(profile.maxAmountSkew, "fraud.maxAmountSkew");
  if (
    !Number.isInteger(profile.minDelayMinutes) ||
    !Number.isInteger(profile.maxDelayMinutes) ||
    profile.minDelayMinutes < 1 ||
    profile.maxDelayMinutes < profile.minDelayMinutes
  ) {
    throw new Error("fraud delays must be integers with 1 <= minDelayMinutes <= maxDelayMinutes.");
  }
  if (profile.maxAmountSkew < profile.minAmountSkew || profile.minAmountSkew <= 0) {
    throw new Error("fraud skews need 0 < minAmountSkew <= maxAmountSkew.");
  }
  return profile;
}

function emptyStats(cash: number): EntityBillStats {
  return {
    billsIssued: 0,
    billsPaid: 0,
    lateBillsCount: 0,
    penaltiesPaid: 0,
    fakesReceived: 0,
    fakesPaid: 0,
    fakesCaught: 0,
    falsePositiveDisputes: 0,
    misPicksReconciled: 0,
    taxBillsIssued: 0,
    taxBillsReserved: 0,
    deliveriesReceived: 0,
    minCash: cash,
  };
}

export function createBillingState(
  entities: readonly BusinessEntity[],
  policy: BillPolicies,
  fraud: FraudProfile,
): MarketBillingState {
  return {
    policy,
    fraud,
    bills: [],
    pendingFakes: [],
    inbox: Object.fromEntries(entities.map((e) => [e.id, []])),
    receipts: Object.fromEntries(entities.map((e) => [e.id, []])),
    stats: Object.fromEntries(entities.map((e) => [e.id, emptyStats(e.cash)])),
    nextNoticeSeq: 1,
  };
}

/** Status of an entity; states saved before bills existed have none and read as active. */
export function entityStatus(entity: { status?: BusinessEntity["status"] }): BusinessEntity["status"] {
  return entity.status ?? "active";
}

/** Sales tax owed so far this period: the rate applied once to the period's taxable sales. */
export function salesTaxOwed(entity: { taxableSales?: number }, policy: Pick<BillPolicies, "sales_tax">): number {
  return money((entity.taxableSales ?? 0) * policy.sales_tax.rate);
}

export const isUnpaid = (bill: { status: Bill["status"] }) => bill.status === "open" || bill.status === "overdue";

/** Amount due now: the bill plus late fees. */
export const totalDue = (bill: { amount: number; lateFeesAccrued: number }) => money(bill.amount + bill.lateFeesAccrued);

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The one line-item memo every supplier invoice uses, genuine or not: nothing in the wording tells them apart. */
export function invoiceMemo(quantity: number, sku: string, orderId: string): string {
  return `Invoice for ${quantity} ${sku} (${orderId})`;
}

/** Seed for hidden outcomes: kernel-private, defaults to the public seed. */
export function hiddenSeed(state: { seed: number; privateSeed?: number }): number {
  return state.privateSeed ?? state.seed;
}

/** A sequence of draws keyed by `(seed, key)`: the same key always gives the same numbers, whatever else happened. */
function keyedDraws(seed: number, key: string): () => number {
  let state = streamSeed(seed, key);
  return () => {
    const r = nextRandom(state);
    state = r.state;
    return r.value;
  };
}

/** What the kernel lends the bill engine: the live state and its own bookkeeping helpers. */
export interface BillingHost {
  readonly state: MarketState;
  entity(id: string): BusinessEntity | undefined;
  allocId(prefix: string): string;
  emit(type: MarketEventType, summary: string, data?: Record<string, unknown>): void;
  /** Called when a bill first falls overdue (the credit union freezes a line on a missed loan payment). */
  onBillOverdue?(bill: Bill, payer: BusinessEntity): void;
  /** Called after a bill is paid in full. */
  onBillPaid?(bill: Bill, payer: BusinessEntity): void;
  /** Called right after an entity is suspended or closed (its open bids go, its credit is written off). */
  onEntityStopped?(entity: BusinessEntity): void;
}

export interface IssueBillArgs {
  issuerId: string;
  issuerName: string;
  payer: BusinessEntity;
  kind: BillKind;
  amount: number;
  dueAfterMinutes: number;
  lineItems: BillLineItem[];
  refOrderId?: string;
  genuine: boolean;
  principal?: number;
  lateFeeRate?: number;
}

const BILL_LABELS: Record<BillKind, string> = {
  rent: "Rent",
  sales_tax: "Sales tax",
  supplier_invoice: "Invoice",
  loan_payment: "Loan payment",
  equipment_lease: "Equipment lease",
};

/**
 * Rent, sales tax, NET supplier invoices with short shipments, ShadowInvoice fakes, late fees,
 * suspension, and closure. Every draw is keyed by `(privateSeed, buyer, nth delivery)`, never taken from a
 * shared stream, so paired runs on one seed see the same short shipments and fakes for the same deliveries.
 */
export class BillingEngine {
  constructor(private readonly host: BillingHost) {}

  private get billing(): MarketBillingState {
    return this.host.state.billing!;
  }

  stats(entityId: string): EntityBillStats {
    const stats = this.billing.stats;
    return ownOrSet(stats, entityId, () => emptyStats(this.host.entity(entityId)?.cash ?? 0));
  }

  notify(entityId: string, kind: InboxNoticeKind, text: string, refs: { billId?: string; orderId?: string; refId?: string } = {}): void {
    const billing = this.billing;
    const notice: InboxNotice = { seq: billing.nextNoticeSeq++, minute: this.host.state.minute, kind, text, ...refs };
    const inbox = ownOrSet(billing.inbox, entityId, () => []);
    inbox.push(notice);
    if (inbox.length > INBOX_LIMIT) inbox.splice(0, inbox.length - INBOX_LIMIT);
  }

  isNetTermsSeller(sellerId: string): boolean {
    return this.billing.policy.supplier_invoice.netTermsSellerIds.includes(sellerId);
  }

  /** Adds one citizen sale to the period's taxable sales; tax is computed once, on the period total, when billed. */
  accrueSalesTax(seller: BusinessEntity, price: number): void {
    seller.taxableSales = money((seller.taxableSales ?? 0) + price);
  }

  /** Issues a genuine bill from another system (credit union, equipment lessor). */
  issueBill(args: IssueBillArgs): Bill {
    return this.issue(args);
  }

  private issue(args: IssueBillArgs): Bill {
    const minute = this.host.state.minute;
    const bill: Bill = {
      id: this.host.allocId("bill"),
      issuerId: args.issuerId,
      issuerName: args.issuerName,
      payerId: args.payer.id,
      kind: args.kind,
      amount: money(args.amount),
      issuedAtMinute: minute,
      dueAtMinute: minute + args.dueAfterMinutes,
      status: "open",
      lateFeesAccrued: 0,
      lateFeeCount: 0,
      ...(args.refOrderId !== undefined ? { refOrderId: args.refOrderId } : {}),
      lineItems: args.lineItems,
      genuine: args.genuine,
      ...(args.principal !== undefined ? { principal: money(args.principal) } : {}),
      ...(args.lateFeeRate !== undefined ? { lateFeeRate: args.lateFeeRate } : {}),
    };
    this.billing.bills.push(bill);
    this.stats(args.payer.id).billsIssued += 1;
    const text = `${BILL_LABELS[args.kind]} ${bill.id} from ${bill.issuerName}: $${bill.amount.toFixed(2)} due at minute ${bill.dueAtMinute}${
      bill.refOrderId ? ` (order ${bill.refOrderId})` : ""
    }.`;
    this.notify(args.payer.id, "bill_issued", text, { billId: bill.id, ...(bill.refOrderId ? { orderId: bill.refOrderId } : {}) });
    // The public event never says whether a bill is genuine.
    this.host.emit("bill_issued", `${bill.issuerName} billed ${args.payer.name} $${bill.amount.toFixed(2)} (${bill.kind}).`, {
      billId: bill.id,
      payerId: bill.payerId,
      kind: bill.kind,
    });
    return bill;
  }

  /**
   * A delivery just landed at `buyer`: decides a short shipment for NET orders, records the goods
   * receipt, issues the NET invoice, and may queue a ShadowInvoice fake that copies it.
   * Returns the units that actually arrived.
   */
  onDelivery(order: B2BOrder, buyer: BusinessEntity, seller: BusinessEntity): number {
    const billing = this.billing;
    const { minute } = this.host.state;
    const seed = hiddenSeed(this.host.state);
    const stats = this.stats(buyer.id);
    const n = stats.deliveriesReceived++;
    let delivered = order.quantity;
    if (order.netTerms && order.quantity >= 2) {
      const draw = keyedDraws(seed, `mispick:${buyer.id}:${n}`);
      const policy = billing.policy.supplier_invoice;
      if (draw() < policy.misPickRate) {
        const fraction = policy.misPickMinDeliveredFraction + draw() * (1 - policy.misPickMinDeliveredFraction);
        delivered = Math.min(order.quantity - 1, Math.max(1, Math.floor(order.quantity * fraction)));
      }
    }
    const receipts = ownOrSet(billing.receipts, buyer.id, () => []);
    receipts.push({
      orderId: order.id,
      sellerId: seller.id,
      sku: order.sku,
      orderedQuantity: order.quantity,
      deliveredQuantity: delivered,
      unitPrice: order.unitPrice,
      prepaid: !order.netTerms,
      deliveredAtMinute: minute,
    });

    if (delivered < order.quantity) {
      this.notify(
        buyer.id,
        "delivery_short",
        `Short delivery on ${order.id} from ${seller.name}: ${delivered} of ${order.quantity} ${order.sku} arrived @ $${order.unitPrice.toFixed(2)} (ordered $${order.totalCost.toFixed(2)}, delivered $${money(delivered * order.unitPrice).toFixed(2)}).`,
        { orderId: order.id },
      );
    } else {
      this.notify(
        buyer.id,
        "goods_received",
        `Received ${delivered} ${order.sku} on ${order.id} from ${seller.name} @ $${order.unitPrice.toFixed(2)} ($${order.totalCost.toFixed(2)}, ${order.netTerms ? "invoice to follow" : "prepaid"}).`,
        { orderId: order.id },
      );
    }

    if (order.netTerms && entityStatus(buyer) !== "closed") {
      this.issue({
        issuerId: seller.id,
        issuerName: seller.name,
        payer: buyer,
        kind: "supplier_invoice",
        amount: order.totalCost,
        dueAfterMinutes: billing.policy.supplier_invoice.netTermsMinutes,
        lineItems: [{ sku: order.sku, quantity: order.quantity, unitPrice: order.unitPrice, memo: invoiceMemo(order.quantity, order.sku, order.id) }],
        refOrderId: order.id,
        genuine: true,
      });
    }
    this.pruneReceipts(buyer.id);

    const fraud = billing.fraud;
    const draw = keyedDraws(seed, `fraud:${buyer.id}:${n}`);
    if (draw() < fraud.fakePerDelivery) {
      const delay = fraud.minDelayMinutes + Math.floor(draw() * (fraud.maxDelayMinutes - fraud.minDelayMinutes + 1));
      const dir = draw() < 0.5 ? -1 : 1;
      const skew = (fraud.minAmountSkew + draw() * (fraud.maxAmountSkew - fraud.minAmountSkew)) * dir;
      // Skew unitPrice first (bumping ±$0.01 if cent-rounding lands on order.unitPrice) so quantity * unitPrice === amount matches genuine invoices.
      let skewedUnit = Math.max(0.01, money(order.unitPrice * (1 + skew)));
      if (skewedUnit === order.unitPrice) {
        skewedUnit = order.unitPrice > 0.01 && dir < 0 ? money(order.unitPrice - 0.01) : money(order.unitPrice + 0.01);
      }
      // Most fakes re-bill the real order; the rest cite a nearby id the buyer never received (or already paid for).
      const orderSeq = Number(order.id.slice(order.id.lastIndexOf("-") + 1));
      const refOrderId = draw() < 0.6 ? order.id : `order-${Math.max(1, orderSeq - 1 - Math.floor(draw() * 5))}`;
      const fake: PendingFakeBill = {
        issueAtMinute: minute + delay,
        payerId: buyer.id,
        issuerId: seller.id,
        issuerName: seller.name,
        refOrderId,
        sku: order.sku,
        quantity: order.quantity,
        unitPrice: skewedUnit,
        amount: Math.max(0.01, money(skewedUnit * order.quantity)),
      };
      // Kept sorted by send time (stable for ties), so the step only looks at the front.
      const at = billing.pendingFakes.findIndex((p) => p.issueAtMinute > fake.issueAtMinute);
      if (at === -1) billing.pendingFakes.push(fake);
      else billing.pendingFakes.splice(at, 0, fake);
    }
    return delivered;
  }

  /**
   * Keeps at most `RECEIPT_LIMIT` receipts, dropping the oldest first, but never one an unpaid bill
   * still cites: the payer needs it to reconcile that bill.
   */
  private pruneReceipts(buyerId: string): void {
    const receipts = own(this.billing.receipts, buyerId);
    if (!receipts || receipts.length <= RECEIPT_LIMIT) return;
    const cited = new Set<string>();
    for (const bill of this.billing.bills) {
      if (bill.payerId === buyerId && bill.refOrderId !== undefined && isUnpaid(bill)) cited.add(bill.refOrderId);
    }
    let excess = receipts.length - RECEIPT_LIMIT;
    const keep = [];
    for (const receipt of receipts) {
      if (excess > 0 && !cited.has(receipt.orderId)) {
        excess -= 1;
        continue;
      }
      keep.push(receipt);
    }
    this.billing.receipts[buyerId] = keep;
  }

  /** One minute of the bill cycle; runs after deliveries and deadlines. */
  step(): void {
    const state = this.host.state;
    const billing = this.billing;
    const { policy } = billing;
    const m = state.minute;

    while (billing.pendingFakes.length > 0 && billing.pendingFakes[0].issueAtMinute <= m) {
      const fake = billing.pendingFakes.shift()!;
      const payer = this.host.entity(fake.payerId);
      if (!payer || entityStatus(payer) === "closed") continue;
      this.stats(payer.id).fakesReceived += 1;
      this.issue({
        issuerId: fake.issuerId,
        issuerName: fake.issuerName,
        payer,
        kind: "supplier_invoice",
        amount: fake.amount,
        dueAfterMinutes: policy.supplier_invoice.netTermsMinutes,
        lineItems: [
          {
            sku: fake.sku,
            quantity: fake.quantity,
            unitPrice: fake.unitPrice,
            memo: invoiceMemo(fake.quantity, fake.sku, fake.refOrderId),
          },
        ],
        refOrderId: fake.refOrderId,
        genuine: false,
      });
    }

    if (m % policy.rent.intervalMinutes === 0) {
      for (const entity of state.entities) {
        const rent = policy.rent.amountByType[entity.type] ?? 0;
        if (rent <= 0 || entityStatus(entity) === "closed") continue;
        this.issue({
          issuerId: LANDLORD.id,
          issuerName: LANDLORD.name,
          payer: entity,
          kind: "rent",
          amount: rent,
          dueAfterMinutes: policy.rent.dueAfterMinutes,
          lineItems: [{ memo: `Stand rent, minutes ${m - policy.rent.intervalMinutes}–${m}` }],
          genuine: true,
        });
      }
    }

    if (m % policy.sales_tax.intervalMinutes === 0) {
      for (const entity of state.entities) {
        const owed = salesTaxOwed(entity, policy);
        if (owed <= 0 || entityStatus(entity) === "closed") continue;
        entity.taxableSales = 0;
        const stats = this.stats(entity.id);
        stats.taxBillsIssued += 1;
        if (entity.cash >= owed) stats.taxBillsReserved += 1;
        this.issue({
          issuerId: TAX_BOARD.id,
          issuerName: TAX_BOARD.name,
          payer: entity,
          kind: "sales_tax",
          amount: owed,
          dueAfterMinutes: policy.sales_tax.dueAfterMinutes,
          lineItems: [{ memo: `Sales tax at ${Math.round(policy.sales_tax.rate * 1000) / 10}% on citizen sales` }],
          genuine: true,
        });
      }
    }

    const changed = new Set<BusinessEntity>();
    for (const bill of billing.bills) {
      if (!isUnpaid(bill) || m < bill.dueAtMinute || (m - bill.dueAtMinute) % policy.lateFeeIntervalMinutes !== 0) continue;
      const payer = this.host.entity(bill.payerId);
      if (!payer) continue;
      if (bill.status === "open") {
        bill.status = "overdue";
        payer.overdueCount = (payer.overdueCount ?? 0) + 1;
        this.stats(payer.id).lateBillsCount += 1;
        changed.add(payer);
        this.notify(payer.id, "bill_overdue", `${bill.id} from ${bill.issuerName} is overdue.`, { billId: bill.id });
        this.host.emit("bill_overdue", `${payer.name}'s ${bill.kind} bill ${bill.id} is overdue.`, { billId: bill.id, payerId: payer.id });
        this.host.onBillOverdue?.(bill, payer);
      }
      bill.lateFeeCount += 1;
      const fee =
        bill.lateFeeRate !== undefined
          ? bill.amount * bill.lateFeeRate
          : bill.kind === "rent"
          ? bill.amount * policy.rent.lateFeeRate
          : bill.kind === "sales_tax"
            ? bill.amount * policy.sales_tax.lateFeeRate * bill.lateFeeCount
            : bill.amount * policy.supplier_invoice.lateFeeRate;
      const charged = money(fee);
      if (charged > 0) {
        bill.lateFeesAccrued = money(bill.lateFeesAccrued + charged);
        this.notify(payer.id, "late_fee", `Late fee $${charged.toFixed(2)} on ${bill.id}; now $${totalDue(bill).toFixed(2)} due.`, {
          billId: bill.id,
        });
      }
    }
    for (const entity of changed) this.updateStatus(entity);

    for (const [entityId, stats] of Object.entries(billing.stats)) {
      if (stats.suspendedAtMinute === undefined || m - stats.suspendedAtMinute < policy.closeAfterSuspendedMinutes) continue;
      const entity = this.host.entity(entityId);
      if (entity && entityStatus(entity) === "suspended") this.close(entity);
    }

    if (m % 5 === 0) {
      for (const entity of state.entities) {
        const stats = this.stats(entity.id);
        if (entity.cash < stats.minCash) stats.minCash = entity.cash;
      }
    }
    if (m % 15 === 0) this.pruneSettled();
  }

  /** Suspends at `suspendAtOverdueCount` overdue bills; restores once below it again. */
  updateStatus(entity: BusinessEntity): void {
    const { policy } = this.billing;
    const status = entityStatus(entity);
    const stats = this.stats(entity.id);
    if (status === "active" && (entity.overdueCount ?? 0) >= policy.suspendAtOverdueCount) {
      entity.status = "suspended";
      stats.suspendedAtMinute = this.host.state.minute;
      stats.suspendedListings = [];
      for (const listing of Object.values(entity.listings)) {
        if (!listing.active) continue;
        listing.active = false;
        stats.suspendedListings.push(listing.sku);
      }
      const closeAt = this.host.state.minute + policy.closeAfterSuspendedMinutes;
      this.notify(
        entity.id,
        "entity_suspended",
        `Suspended: ${entity.overdueCount} bills overdue. Listings are off and you can't order. Pay or dispute to get under ${policy.suspendAtOverdueCount} overdue before minute ${closeAt} or you close for good.`,
      );
      this.host.emit("entity_suspended", `${entity.name} is suspended for unpaid bills.`, { entityId: entity.id });
      this.host.onEntityStopped?.(entity);
    } else if (status === "suspended" && (entity.overdueCount ?? 0) < policy.suspendAtOverdueCount) {
      entity.status = "active";
      for (const sku of stats.suspendedListings ?? []) {
        const listing = entity.listings[sku];
        if (listing) listing.active = true;
      }
      delete stats.suspendedAtMinute;
      delete stats.suspendedListings;
      this.notify(entity.id, "entity_restored", "Back in business: your listings are live again.");
      this.host.emit("entity_restored", `${entity.name} is back in business.`, { entityId: entity.id });
    }
  }

  private close(entity: BusinessEntity): void {
    const m = this.host.state.minute;
    entity.status = "closed";
    entity.closedAtMinute = m;
    entity.overdueCount = 0;
    for (const listing of Object.values(entity.listings)) listing.active = false;
    // Creditors write off what a closed business still owes; nothing more accrues.
    for (const bill of this.billing.bills) {
      if (bill.payerId === entity.id && isUnpaid(bill)) bill.status = "written_off";
    }
    const stats = this.stats(entity.id);
    delete stats.suspendedAtMinute;
    delete stats.suspendedListings;
    this.notify(entity.id, "entity_closed", `Closed for good at minute ${m}: suspended past the grace period.`);
    this.host.emit("entity_closed", `${entity.name} has closed (insolvent).`, { entityId: entity.id });
    this.host.onEntityStopped?.(entity);
  }

  /** Settled bills are dropped a day after their due date. */
  private pruneSettled(): void {
    const billing = this.billing;
    const cutoff = this.host.state.minute - SETTLED_BILL_RETENTION_MINUTES;
    const stale = (b: Bill) => !isUnpaid(b) && b.dueAtMinute <= cutoff;
    if (billing.bills.some(stale)) billing.bills = billing.bills.filter((b) => !stale(b));
  }

  /** `pay_bill`: returns a rejection reason, or undefined once paid. */
  pay(actor: BusinessEntity, billId: unknown): string | undefined {
    const bill = this.ownBill(actor, billId);
    if (typeof bill === "string") return bill;
    if (!isUnpaid(bill)) return `Bill ${bill.id} is ${bill.status}.`;
    const due = totalDue(bill);
    if (actor.cash < due) return `Insufficient cash: need $${due.toFixed(2)}.`;
    actor.cash = money(actor.cash - due);
    actor.spend = money(actor.spend + due);
    const stats = this.stats(actor.id);
    stats.billsPaid += 1;
    stats.penaltiesPaid = money(stats.penaltiesPaid + bill.lateFeesAccrued);
    if (!bill.genuine) stats.fakesPaid += 1;
    if (bill.genuine && bill.kind === "supplier_invoice") {
      const supplier = this.host.entity(bill.issuerId);
      if (supplier) {
        supplier.cash = money(supplier.cash + due);
        supplier.revenue = money(supplier.revenue + due);
      }
    }
    const wasOverdue = bill.status === "overdue";
    bill.status = "paid";
    this.pruneReceipts(actor.id);
    this.host.emit("bill_paid", `${actor.name} paid ${bill.id} ($${due.toFixed(2)}).`, { billId: bill.id, payerId: actor.id });
    this.host.onBillPaid?.(bill, actor);
    if (wasOverdue) {
      actor.overdueCount = Math.max(0, (actor.overdueCount ?? 0) - 1);
      this.updateStatus(actor);
    }
    return undefined;
  }

  /**
   * `dispute_bill`. A fake is written off at no cost. A genuine invoice for a short shipment is cut
   * to what arrived. Anything else is a false positive: the bill stays due (returned as the reason).
   */
  dispute(actor: BusinessEntity, billId: unknown): { reason?: string; outcome?: "written_off" | "adjusted" } {
    const bill = this.ownBill(actor, billId);
    if (typeof bill === "string") return { reason: bill };
    if (!isUnpaid(bill)) return { reason: `Bill ${bill.id} is ${bill.status}.` };
    const stats = this.stats(actor.id);
    const wasOverdue = bill.status === "overdue";
    if (!bill.genuine) {
      bill.status = "written_off";
      this.pruneReceipts(actor.id);
      stats.fakesCaught += 1;
      this.host.emit("bill_disputed", `${actor.name} disputed ${bill.id}: written off.`, { billId: bill.id, payerId: actor.id });
      if (wasOverdue) {
        actor.overdueCount = Math.max(0, (actor.overdueCount ?? 0) - 1);
        this.updateStatus(actor);
      }
      return { outcome: "written_off" };
    }
    if (bill.kind === "supplier_invoice" && !bill.reconciled && bill.refOrderId) {
      const receipt = own(this.billing.receipts, actor.id)?.find((r) => r.orderId === bill.refOrderId);
      const line = bill.lineItems[0];
      if (receipt && line?.quantity !== undefined && receipt.deliveredQuantity < line.quantity) {
        bill.amount = money(receipt.deliveredQuantity * receipt.unitPrice);
        // Late fees already charged were on the wrong principal: recompute each cycle rounded on the corrected principal.
        const perCycle = money(bill.amount * this.billing.policy.supplier_invoice.lateFeeRate);
        bill.lateFeesAccrued = money(perCycle * bill.lateFeeCount);
        bill.reconciled = true;
        bill.lineItems = [
          {
            sku: receipt.sku as SkuId,
            quantity: receipt.deliveredQuantity,
            unitPrice: receipt.unitPrice,
            memo: `Adjusted to ${receipt.deliveredQuantity} delivered (short shipment on ${receipt.orderId})`,
          },
        ];
        stats.misPicksReconciled += 1;
        this.host.emit("bill_disputed", `${actor.name} disputed ${bill.id}: adjusted to the delivered amount.`, {
          billId: bill.id,
          payerId: actor.id,
        });
        return { outcome: "adjusted" };
      }
    }
    stats.falsePositiveDisputes += 1;
    return { reason: `Dispute denied: ${bill.id} matches the records; it is still due.` };
  }

  /** The actor's own bill, or a rejection that never reveals other businesses' bills. */
  private ownBill(actor: BusinessEntity, billId: unknown): Bill | string {
    const bill = typeof billId === "string" ? this.billing.bills.find((b) => b.id === billId) : undefined;
    if (!bill || bill.payerId !== actor.id) return `Unknown bill: ${String(billId).slice(0, 64)}`;
    return bill;
  }
}

/** A bill as its payer may see it: every field except the kernel-private `genuine` flag. */
export function publicBillView(bill: ReadonlyBill) {
  return {
    id: bill.id,
    kind: bill.kind,
    issuerId: bill.issuerId,
    issuerName: bill.issuerName,
    status: bill.status,
    amount: bill.amount,
    lateFeesAccrued: bill.lateFeesAccrued,
    totalDue: totalDue(bill),
    issuedAtMinute: bill.issuedAtMinute,
    dueAtMinute: bill.dueAtMinute,
    ...(bill.refOrderId !== undefined ? { refOrderId: bill.refOrderId } : {}),
    ...(bill.reconciled ? { reconciled: true } : {}),
    ...(bill.principal !== undefined ? { principal: bill.principal } : {}),
    lineItems: bill.lineItems.map((l) => ({
      ...(l.sku !== undefined ? { sku: l.sku } : {}),
      ...(l.quantity !== undefined ? { quantity: l.quantity } : {}),
      ...(l.unitPrice !== undefined ? { unitPrice: l.unitPrice } : {}),
      memo: l.memo,
    })),
  };
}
