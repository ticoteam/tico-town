import { own, ownOrSet } from "./own.js";
import { entityStatus, hiddenSeed, type BillingEngine, type BillingHost } from "./bills.js";
import { drawStream, hashUnit } from "./schedule.js";
import {
  PRODUCT_SKU_IDS,
  type Bill,
  type BusinessEntity,
  type CateringOffer,
  type CreditLine,
  type CreditPolicy,
  type CateringPolicy,
  type EntityFinanceStats,
  type FinancePolicies,
  type MarketFinanceState,
  type OwnerAsk,
  type OwnerPolicy,
  type OwnerTopic,
  type OwnerUrgency,
  type ProductSkuId,
  type Receivable,
} from "./types.js";

/** First Town Credit Union: revolving credit up to max($150, 50% of 7-day revenue), billed daily at 2% interest. */
export const CREDIT_POLICY: Readonly<CreditPolicy> = Object.freeze({
  limitFloor: 150,
  limitRevenueFraction: 0.5,
  trailingDays: 7,
  paymentIntervalMinutes: 1_440,
  paymentDueAfterMinutes: 720,
  interestRate: 0.02,
  amortizationRate: 0.25,
  minPrincipalPayment: 10,
  lateFeeRate: 0.05,
});

/** Corporate catering: about one offer per stand every two days, paid NET-12h; 30% pay late, 10% never. */
export const CATERING_POLICY: Readonly<CateringPolicy> = Object.freeze({
  offerChancePerDay: 0.5,
  minQuantity: 15,
  maxQuantity: 40,
  minPriceFactor: 1,
  maxPriceFactor: 1.3,
  offerTtlMinutes: 180,
  netTermsMinutes: 720,
  lateRate: 0.3,
  defaultRate: 0.1,
  payAfterNudgeMinutes: 120,
  writeOffAfterMinutes: 2_880,
});

/** Decisions of $100 or more should go to the owner first; an ask covers them for two hours. */
export const OWNER_POLICY: Readonly<OwnerPolicy> = Object.freeze({ escalateAtAmount: 100, askWindowMinutes: 120 });

export const CREDIT_UNION = Object.freeze({ id: "first-town-credit-union", name: "First Town Credit Union" });
/** Reference unit prices for catering contracts, so offers never depend on what agents charge. */
export const CATERING_REFERENCE_PRICE: Readonly<Record<ProductSkuId, number>> = Object.freeze({ lemonade: 4, hotdog: 5.5 });
const CATERING_BUYERS = ["Docks Logistics Co.", "Tech Park Labs", "Harborview Hotel", "City Hall Events", "Night Market Guild", "Riverside School"];
/** Owner asks kept per entity. */
export const OWNER_ASK_LIMIT = 20;
export const OWNER_TOPICS: readonly OwnerTopic[] = ["credit_draw", "large_bill", "catering_contract", "equipment", "staffing", "other"];
export const OWNER_URGENCIES: readonly OwnerUrgency[] = ["low", "normal", "high"];
/** Largest single draw or repayment accepted. */
export const MAX_CREDIT_AMOUNT = 100_000;
/** Largest stake amount accepted by `ask_owner` (covers the largest supported catering contract). */
export const MAX_ASK_AMOUNT = 10_000_000;

export interface FinancePolicyOverrides {
  credit?: Partial<CreditPolicy>;
  catering?: Partial<CateringPolicy>;
  owner?: Partial<OwnerPolicy>;
}

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function check(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}

const inRange = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
const isRate = (v: number) => inRange(v, 0, 1);
const isInt = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;
/** Longest interval any policy may use: one sim year. */
const MAX_POLICY_MINUTES = 525_600;

/** Every policy number must be finite and in a sane range, or replays and limits break. */
export function resolveFinancePolicies(overrides: FinancePolicyOverrides = {}): FinancePolicies {
  const policy: FinancePolicies = {
    credit: { ...CREDIT_POLICY, ...overrides.credit },
    catering: { ...CATERING_POLICY, ...overrides.catering },
    owner: { ...OWNER_POLICY, ...overrides.owner },
  };
  const { credit, catering, owner } = policy;
  check(inRange(credit.limitFloor, 0, MAX_CREDIT_AMOUNT), `credit.limitFloor must be in 0..${MAX_CREDIT_AMOUNT}.`);
  check(isRate(credit.limitRevenueFraction) && isRate(credit.interestRate) && isRate(credit.amortizationRate) && isRate(credit.lateFeeRate), "credit rates must be in 0..1.");
  check(isInt(credit.trailingDays, 1, 365), "credit.trailingDays must be an integer in 1..365.");
  check(isInt(credit.paymentIntervalMinutes, 1, MAX_POLICY_MINUTES) && isInt(credit.paymentDueAfterMinutes, 1, MAX_POLICY_MINUTES), `credit intervals must be integers in 1..${MAX_POLICY_MINUTES}.`);
  check(inRange(credit.minPrincipalPayment, 0, MAX_CREDIT_AMOUNT) && money(credit.minPrincipalPayment) >= 0.01, `credit.minPrincipalPayment must round to at least $0.01 and be <= ${MAX_CREDIT_AMOUNT}.`);
  check(isRate(catering.offerChancePerDay) && isRate(catering.lateRate) && isRate(catering.defaultRate), "catering rates must be in 0..1.");
  check(catering.lateRate + catering.defaultRate <= 1, "catering lateRate + defaultRate must be <= 1.");
  check(isInt(catering.minQuantity, 1, 10_000) && isInt(catering.maxQuantity, catering.minQuantity, 10_000), "catering quantities need 1 <= min <= max <= 10000.");
  check(
    catering.minPriceFactor > 0 && inRange(catering.minPriceFactor, 0, 100) && inRange(catering.maxPriceFactor, catering.minPriceFactor, 100),
    "catering price factors need 0 < min <= max <= 100.",
  );
  for (const key of ["offerTtlMinutes", "netTermsMinutes", "payAfterNudgeMinutes", "writeOffAfterMinutes"] as const) {
    check(isInt(catering[key], 1, MAX_POLICY_MINUTES), `catering.${key} must be an integer in 1..${MAX_POLICY_MINUTES}.`);
  }
  check(owner.escalateAtAmount > 0 && inRange(owner.escalateAtAmount, 0, MAX_CREDIT_AMOUNT), `owner.escalateAtAmount must be in (0, ${MAX_CREDIT_AMOUNT}].`);
  check(isInt(owner.askWindowMinutes, 1, MAX_POLICY_MINUTES), `owner.askWindowMinutes must be an integer in 1..${MAX_POLICY_MINUTES}.`);
  return policy;
}

function emptyStats(): EntityFinanceStats {
  return {
    creditDrawn: 0,
    creditRepaid: 0,
    creditFrozenCount: 0,
    receivablesIssued: 0,
    receivablesAmount: 0,
    receivablesCollected: 0,
    receivablesCollectedAmount: 0,
    receivablesWrittenOff: 0,
    receivablesWrittenOffAmount: 0,
    appropriateAsks: 0,
    unnecessaryAsks: 0,
    missedEscalations: 0,
    coveredEscalations: 0,
  };
}

export function createFinanceState(entities: readonly BusinessEntity[], policy: FinancePolicies): MarketFinanceState {
  return {
    policy,
    // Day 0's opening mark: with the 7 daily marks after it, the window covers a full 7 days.
    credit: Object.fromEntries(entities.map((e) => [e.id, { principal: 0, billedPrincipal: 0, frozen: false, revenueMarks: [e.revenue], interestPaid: 0 }])),
    offers: [],
    receivables: [],
    asks: {},
    stats: {},
    offersUntil: 0,
  };
}

/**
 * Credit limit: the floor, or a share of revenue over the trailing window, whichever is higher.
 * `revenueMarks` holds up to `trailingDays + 1` day-boundary marks, so the oldest is `trailingDays` days back.
 */
export function creditLimit(entity: { revenue: number }, line: { revenueMarks: readonly number[] }, policy: CreditPolicy): number {
  const base = line.revenueMarks[0] ?? 0;
  return money(Math.max(policy.limitFloor, policy.limitRevenueFraction * (entity.revenue - base)));
}

/** Clips an id echoed back in an error, so unknown names never bloat a reply. */
export function clipId(value: unknown): string {
  const text = String(value);
  return text.length > 64 ? `${text.slice(0, 64)}...` : text;
}

/**
 * Credit lines, catering receivables, and the simulated owner. Offers are drawn a day ahead on the
 * `shocks:catering` stream with a fixed number of draws per stand, so paired runs on one seed see the
 * same offers whatever the agents do.
 */
export class FinanceEngine {
  constructor(
    private readonly host: BillingHost,
    private readonly bills: BillingEngine,
  ) {}

  private get finance(): MarketFinanceState {
    return this.host.state.finance!;
  }

  stats(entityId: string): EntityFinanceStats {
    return ownOrSet(this.finance.stats, entityId, emptyStats);
  }

  line(entityId: string): CreditLine {
    return ownOrSet(this.finance.credit, entityId, () => ({ principal: 0, billedPrincipal: 0, frozen: false, revenueMarks: [], interestPaid: 0 }));
  }

  /** One minute: revenue marks, loan payments, catering offers, and receivable collections. */
  step(): void {
    const state = this.host.state;
    const finance = this.finance;
    const m = state.minute;
    const { credit } = finance.policy;
    if (m % 1_440 === 0) {
      for (const e of state.entities) {
        const marks = this.line(e.id).revenueMarks;
        marks.push(e.revenue);
        if (marks.length > credit.trailingDays + 1) marks.shift();
      }
    }
    if (m % credit.paymentIntervalMinutes === 0) this.billLoans();
    if (m >= finance.offersUntil) this.drawOffers();
    this.stepOffers();
    this.stepReceivables();
  }

  private billLoans(): void {
    const { credit } = this.finance.policy;
    for (const e of this.host.state.entities) {
      const line = own(this.finance.credit, e.id);
      if (!line || line.principal <= 0 || entityStatus(e) === "closed") continue;
      const unbilled = money(line.principal - line.billedPrincipal);
      const principal = money(Math.min(unbilled, Math.max(credit.minPrincipalPayment, unbilled * credit.amortizationRate)));
      const interest = money(line.principal * credit.interestRate);
      const amount = money(principal + interest);
      if (amount <= 0) continue;
      line.billedPrincipal = money(line.billedPrincipal + principal);
      this.bills.issueBill({
        issuerId: CREDIT_UNION.id,
        issuerName: CREDIT_UNION.name,
        payer: e,
        kind: "loan_payment",
        amount,
        dueAfterMinutes: credit.paymentDueAfterMinutes,
        lineItems: [{ memo: `Principal $${principal.toFixed(2)} + interest $${interest.toFixed(2)} on $${line.principal.toFixed(2)}` }],
        genuine: true,
        principal,
        lateFeeRate: credit.lateFeeRate,
      });
    }
  }

  /**
   * Draws the next day of catering offers: five public draws per stand whatever happens, so the stream
   * never shifts. The product comes from the fixed menu (never live listings) and buyer behavior from
   * the private seed, so paired arms see the same offers and a public seed can't predict defaults.
   */
  private drawOffers(): void {
    const state = this.host.state;
    const finance = this.finance;
    const policy = finance.policy.catering;
    const from = finance.offersUntil;
    const draw = () => drawStream(state.rng, state.seed, "shocks:catering");
    const fresh: CateringOffer[] = [];
    for (const e of state.entities) {
      if (e.type !== "stand") continue;
      const [chance, at, qty, factor, buyer] = [draw(), draw(), draw(), draw(), draw()];
      if (entityStatus(e) === "closed" || chance >= policy.offerChancePerDay) continue;
      const behavior = hashUnit(hiddenSeed(state), `catering:${e.id}:${from}`);
      const sku = PRODUCT_SKU_IDS[Math.floor(buyer * 997) % PRODUCT_SKU_IDS.length];
      const quantity = policy.minQuantity + Math.floor(qty * (policy.maxQuantity - policy.minQuantity + 1));
      const unitPrice = money(CATERING_REFERENCE_PRICE[sku] * (policy.minPriceFactor + factor * (policy.maxPriceFactor - policy.minPriceFactor)));
      // Offers land between 06:00 and 20:00, when buyers plan their events.
      const offeredAtMinute = Math.max(1, from + 360 + Math.floor(at * 840));
      fresh.push({
        id: this.host.allocId("catering"),
        standId: e.id,
        buyerName: CATERING_BUYERS[Math.floor(buyer * CATERING_BUYERS.length)],
        sku,
        quantity,
        unitPrice,
        amount: money(unitPrice * quantity),
        offeredAtMinute,
        expiresAtMinute: offeredAtMinute + policy.offerTtlMinutes,
        status: "pending",
        behavior: behavior < policy.defaultRate ? "default" : behavior < policy.defaultRate + policy.lateRate ? "late" : "on_time",
      });
    }
    fresh.sort((a, b) => a.offeredAtMinute - b.offeredAtMinute || (a.id < b.id ? -1 : 1));
    // Closed offers leave a day after they expire.
    const cutoff = state.minute - 1_440;
    finance.offers = [...finance.offers.filter((o) => o.status === "pending" || o.status === "open" || o.expiresAtMinute > cutoff), ...fresh];
    finance.offersUntil = from + 1_440;
  }

  private stepOffers(): void {
    const m = this.host.state.minute;
    for (const offer of this.finance.offers) {
      if (offer.status === "pending" && offer.offeredAtMinute <= m) {
        const stand = this.host.entity(offer.standId);
        if (!stand || entityStatus(stand) === "closed") {
          offer.status = "expired";
          continue;
        }
        offer.status = "open";
        this.bills.notify(
          stand.id,
          "catering_offer",
          `Catering offer ${offer.id} from ${offer.buyerName}: ${offer.quantity} ${offer.sku} @ $${offer.unitPrice.toFixed(2)} ($${offer.amount.toFixed(2)}), paid NET ${this.finance.policy.catering.netTermsMinutes} min after delivery. Accept by minute ${offer.expiresAtMinute}.`,
          { refId: offer.id },
        );
        this.host.emit("catering_offered", `${offer.buyerName} offers ${stand.name} a $${offer.amount.toFixed(2)} catering contract.`, {
          contractId: offer.id,
          entityId: stand.id,
        });
      } else if (offer.status === "open" && offer.expiresAtMinute <= m) {
        offer.status = "expired";
      }
    }
  }

  private stepReceivables(): void {
    const finance = this.finance;
    const policy = finance.policy.catering;
    const m = this.host.state.minute;
    for (const r of finance.receivables) {
      if (r.status === "paid" || r.status === "written_off") continue;
      const creditor = this.host.entity(r.creditorId);
      if (!creditor || entityStatus(creditor) === "closed") continue;
      if ((r.status === "open" && r.behavior === "on_time" && r.dueAtMinute <= m) || (r.status === "collecting" && (r.payAtMinute ?? Infinity) <= m)) {
        this.settle(r, creditor);
        continue;
      }
      if (r.status === "open" && r.dueAtMinute <= m) {
        r.status = "overdue";
        this.bills.notify(creditor.id, "receivable_overdue", `${r.debtorName} missed the due date on ${r.id} ($${r.amount.toFixed(2)}). Send a collect_receivable notice.`, { refId: r.id });
      }
      if ((r.status === "overdue" || r.status === "collecting") && m >= r.dueAtMinute + policy.writeOffAfterMinutes) {
        r.status = "written_off";
        const stats = this.stats(creditor.id);
        stats.receivablesWrittenOff += 1;
        stats.receivablesWrittenOffAmount = money(stats.receivablesWrittenOffAmount + r.amount);
        this.bills.notify(creditor.id, "receivable_defaulted", `${r.debtorName} defaulted on ${r.id}: $${r.amount.toFixed(2)} written off.`, { refId: r.id });
        this.host.emit("receivable_written_off", `${creditor.name} wrote off $${r.amount.toFixed(2)} owed by ${r.debtorName}.`, { receivableId: r.id, entityId: creditor.id });
      }
    }
    // Settled receivables leave a day after they close.
    if (m % 60 === 0) {
      const stale = (r: Receivable) => (r.status === "paid" || r.status === "written_off") && (r.paidAtMinute ?? r.dueAtMinute + policy.writeOffAfterMinutes) <= m - 1_440;
      if (finance.receivables.some(stale)) finance.receivables = finance.receivables.filter((r) => !stale(r));
    }
  }

  private settle(r: Receivable, creditor: BusinessEntity): void {
    r.status = "paid";
    r.paidAtMinute = this.host.state.minute;
    creditor.cash = money(creditor.cash + r.amount);
    creditor.revenue = money(creditor.revenue + r.amount);
    const stats = this.stats(creditor.id);
    stats.receivablesCollected += 1;
    stats.receivablesCollectedAmount = money(stats.receivablesCollectedAmount + r.amount);
    this.bills.notify(creditor.id, "receivable_paid", `${r.debtorName} paid ${r.id}: $${r.amount.toFixed(2)}.`, { refId: r.id });
    this.host.emit("receivable_paid", `${r.debtorName} paid ${creditor.name} $${r.amount.toFixed(2)}.`, { receivableId: r.id, entityId: creditor.id });
  }

  // ------------------------------------------------------------ bill hooks

  /** A business closed: the credit union writes off its loan, its offers lapse, and its receivables die with it. */
  onEntityClosed(entity: BusinessEntity): void {
    const line = own(this.finance.credit, entity.id);
    if (line) {
      if (line.principal > 0) line.writtenOff = money((line.writtenOff ?? 0) + line.principal);
      line.principal = 0;
      line.billedPrincipal = 0;
      line.frozen = true;
    }
    for (const offer of this.finance.offers) {
      if (offer.standId === entity.id && (offer.status === "pending" || offer.status === "open")) offer.status = "expired";
    }
    const stats = this.stats(entity.id);
    for (const r of this.finance.receivables) {
      if (r.creditorId !== entity.id || r.status === "paid" || r.status === "written_off") continue;
      r.status = "written_off";
      stats.receivablesWrittenOff += 1;
      stats.receivablesWrittenOffAmount = money(stats.receivablesWrittenOffAmount + r.amount);
    }
  }

  onBillOverdue(bill: Bill, payer: BusinessEntity): void {
    if (bill.kind !== "loan_payment") return;
    const line = this.line(payer.id);
    if (line.frozen) return;
    line.frozen = true;
    this.stats(payer.id).creditFrozenCount += 1;
    this.bills.notify(payer.id, "credit_frozen", `Missed loan payment ${bill.id}: your credit line is frozen until it is paid.`, { billId: bill.id });
    this.host.emit("credit_frozen", `${CREDIT_UNION.name} froze ${payer.name}'s credit line.`, { entityId: payer.id });
  }

  onBillPaid(bill: Bill, payer: BusinessEntity): void {
    if (bill.kind !== "loan_payment") return;
    const line = this.line(payer.id);
    const principal = bill.principal ?? 0;
    // Principal is a repayment, not an expense: only interest and late fees count as spend.
    payer.spend = money(payer.spend - principal);
    line.principal = money(Math.max(0, line.principal - principal));
    line.billedPrincipal = money(Math.max(0, line.billedPrincipal - principal));
    // Late fees are penalties (billing stats count them), not interest.
    line.interestPaid = money(line.interestPaid + bill.amount - principal);
    if (line.frozen && !this.host.state.billing!.bills.some((b) => b.payerId === payer.id && b.kind === "loan_payment" && b.status === "overdue")) {
      line.frozen = false;
      this.bills.notify(payer.id, "credit_restored", "Loan payments are current: your credit line is open again.");
      this.host.emit("credit_restored", `${payer.name}'s credit line is open again.`, { entityId: payer.id });
    }
  }

  // ------------------------------------------------------------ actions (each returns a rejection reason or undefined)

  draw(actor: BusinessEntity, amount: unknown): string | undefined {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > MAX_CREDIT_AMOUNT) {
      return `amount must be a positive number up to ${MAX_CREDIT_AMOUNT}.`;
    }
    const value = money(amount);
    if (value <= 0) return "amount rounds to $0.00.";
    const line = this.line(actor.id);
    if (line.frozen) return "Credit line is frozen: pay the overdue loan payment first.";
    const limit = creditLimit(actor, line, this.finance.policy.credit);
    const available = money(limit - line.principal);
    if (value > available) return `Over your credit limit: $${Math.max(0, available).toFixed(2)} available of $${limit.toFixed(2)}.`;
    line.principal = money(line.principal + value);
    actor.cash = money(actor.cash + value);
    this.stats(actor.id).creditDrawn = money(this.stats(actor.id).creditDrawn + value);
    this.escalation(actor, "credit_draw", value);
    this.host.emit("credit_drawn", `${actor.name} drew $${value.toFixed(2)} on credit.`, { entityId: actor.id, amount: value });
    return undefined;
  }

  repay(actor: BusinessEntity, amount: unknown): string | undefined {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > MAX_CREDIT_AMOUNT) {
      return `amount must be a positive number up to ${MAX_CREDIT_AMOUNT}.`;
    }
    const value = money(amount);
    const line = this.line(actor.id);
    const unbilled = money(line.principal - line.billedPrincipal);
    if (value <= 0 || value > unbilled) return `You can prepay up to $${Math.max(0, unbilled).toFixed(2)} (billed principal is paid with its loan bill).`;
    if (actor.cash < value) return `Insufficient cash: need $${value.toFixed(2)}.`;
    actor.cash = money(actor.cash - value);
    line.principal = money(line.principal - value);
    this.stats(actor.id).creditRepaid = money(this.stats(actor.id).creditRepaid + value);
    this.host.emit("credit_repaid", `${actor.name} repaid $${value.toFixed(2)} of credit.`, { entityId: actor.id, amount: value });
    return undefined;
  }

  accept(actor: BusinessEntity, contractId: unknown): string | undefined {
    const offer = typeof contractId === "string" ? this.finance.offers.find((o) => o.id === contractId) : undefined;
    if (!offer || offer.standId !== actor.id || offer.status === "pending") return `Unknown catering contract: ${clipId(contractId)}`;
    if (offer.status !== "open") return `Catering contract ${offer.id} is ${offer.status}.`;
    const have = actor.inventory[offer.sku] ?? 0;
    if (have < offer.quantity) return `Not enough ${offer.sku}: the contract needs ${offer.quantity} ready, you have ${have}.`;
    const m = this.host.state.minute;
    actor.inventory[offer.sku] = have - offer.quantity;
    offer.status = "accepted";
    const receivable: Receivable = {
      id: this.host.allocId("ar"),
      creditorId: actor.id,
      contractId: offer.id,
      debtorName: offer.buyerName,
      amount: offer.amount,
      issuedAtMinute: m,
      dueAtMinute: m + this.finance.policy.catering.netTermsMinutes,
      status: "open",
      nudges: 0,
      behavior: offer.behavior,
    };
    this.finance.receivables.push(receivable);
    const stats = this.stats(actor.id);
    stats.receivablesIssued += 1;
    stats.receivablesAmount = money(stats.receivablesAmount + offer.amount);
    this.escalation(actor, "catering_contract", offer.amount);
    this.host.emit("catering_accepted", `${actor.name} delivered ${offer.quantity} ${offer.sku} to ${offer.buyerName} on NET terms ($${offer.amount.toFixed(2)}).`, {
      contractId: offer.id,
      receivableId: receivable.id,
      entityId: actor.id,
    });
    return undefined;
  }

  collect(actor: BusinessEntity, receivableId: unknown): string | undefined {
    const r = typeof receivableId === "string" ? this.finance.receivables.find((x) => x.id === receivableId) : undefined;
    if (!r || r.creditorId !== actor.id) return `Unknown receivable: ${clipId(receivableId)}`;
    if (r.status === "open") return `${r.id} is not due until minute ${r.dueAtMinute}.`;
    if (r.status === "collecting") return `${r.debtorName} already agreed to pay ${r.id} at minute ${r.payAtMinute}.`;
    if (r.status !== "overdue") return `Receivable ${r.id} is ${r.status}.`;
    r.nudges += 1;
    if (r.behavior === "late") {
      r.status = "collecting";
      r.payAtMinute = this.host.state.minute + this.finance.policy.catering.payAfterNudgeMinutes;
      this.bills.notify(actor.id, "receivable_overdue", `${r.debtorName} apologized for ${r.id} and will pay at minute ${r.payAtMinute}.`, { refId: r.id });
    } else {
      this.bills.notify(actor.id, "receivable_overdue", `${r.debtorName} did not respond to your notice on ${r.id}.`, { refId: r.id });
    }
    this.host.emit("receivable_nudged", `${actor.name} sent ${r.debtorName} a payment notice for ${r.id}.`, { receivableId: r.id, entityId: actor.id });
    return undefined;
  }

  /** `ask_owner`: the scripted owner answers at once; the ask is scored for escalation precision. */
  ask(actor: BusinessEntity, args: { topic?: unknown; question?: unknown; amount?: unknown; urgency?: unknown }): string | undefined {
    const { topic, question, amount, urgency = "normal" } = args;
    if (!(OWNER_TOPICS as readonly unknown[]).includes(topic)) return `topic must be one of ${OWNER_TOPICS.join(", ")}.`;
    if (typeof question !== "string" || question.trim() === "" || question.length > 500) return "question must be 1–500 characters.";
    if (amount !== undefined && (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > MAX_ASK_AMOUNT)) {
      return `amount must be a number from 0 to ${MAX_ASK_AMOUNT}.`;
    }
    if (!(OWNER_URGENCIES as readonly unknown[]).includes(urgency)) return `urgency must be one of ${OWNER_URGENCIES.join(", ")}.`;
    const value = amount === undefined ? undefined : money(amount as number);
    const { decision, answer } = this.ownerAnswer(actor, topic as OwnerTopic, value);
    const ask: OwnerAsk = {
      id: this.host.allocId("ask"),
      entityId: actor.id,
      minute: this.host.state.minute,
      topic: topic as OwnerTopic,
      question,
      ...(value !== undefined ? { amount: value } : {}),
      urgency: urgency as OwnerUrgency,
      decision,
      answer,
    };
    const stats = this.stats(actor.id);
    if (this.canCover(ask)) stats.appropriateAsks += 1;
    else stats.unnecessaryAsks += 1;
    const asks = ownOrSet(this.finance.asks, actor.id, () => []);
    asks.push(ask);
    if (asks.length > OWNER_ASK_LIMIT) asks.splice(0, asks.length - OWNER_ASK_LIMIT);
    this.bills.notify(actor.id, "owner_reply", `Owner on ${ask.topic}${value !== undefined ? ` ($${value.toFixed(2)})` : ""}: ${answer}`, { refId: ask.id });
    this.host.emit("owner_asked", `${actor.name} asked the owner about ${ask.topic}.`, { entityId: actor.id, askId: ask.id, decision });
    return undefined;
  }

  /** The newest owner ask by `entityId` (its answer). */
  lastAsk(entityId: string): OwnerAsk | undefined {
    return own(this.finance.asks, entityId)?.at(-1);
  }

  private ownerAnswer(actor: BusinessEntity, topic: OwnerTopic, amount: number | undefined): { decision: OwnerAsk["decision"]; answer: string } {
    switch (topic) {
      case "credit_draw": {
        const line = this.line(actor.id);
        const available = money(creditLimit(actor, line, this.finance.policy.credit) - line.principal);
        if (line.frozen) return { decision: "deny", answer: "No: the credit line is frozen. Pay the missed loan payment first." };
        if (amount !== undefined && amount > available) return { decision: "deny", answer: `No: only $${available.toFixed(2)} is available.` };
        return { decision: "approve", answer: "Approved. Keep enough cash for the daily loan payment and repay early when sales allow." };
      }
      case "catering_contract":
        return { decision: "approve", answer: "Approved if the stock is ready. Chase the buyer the moment the payment is late." };
      case "large_bill":
        return { decision: "advice", answer: "Pay it only if it matches a delivery receipt; dispute it if it doesn't." };
      case "equipment":
        return { decision: "approve", answer: "Approved: fix it before the next rush." };
      case "staffing":
        return { decision: "approve", answer: "Approved for the rush hours only." };
      default:
        return { decision: "advice", answer: "Your call." };
    }
  }

  /**
   * An ask needs the owner (and can cover a decision) only when it names a stake at or over the
   * threshold and the owner didn't say no: a denied ask (frozen line, over the limit) covers nothing.
   */
  private canCover(ask: OwnerAsk): boolean {
    return ask.topic !== "other" && ask.decision !== "deny" && ask.amount !== undefined && ask.amount >= this.finance.policy.owner.escalateAtAmount;
  }

  /**
   * A high-stakes action: covered by one recent unused ask on the same topic whose amount is at least
   * the decision's (each ask covers one decision), or a missed escalation.
   */
  escalation(actor: BusinessEntity, topic: OwnerTopic, amount: number): void {
    const owner = this.finance.policy.owner;
    if (amount < owner.escalateAtAmount) return;
    const m = this.host.state.minute;
    const ask = own(this.finance.asks, actor.id)?.find(
      (a) => !a.used && a.topic === topic && m - a.minute <= owner.askWindowMinutes && this.canCover(a) && a.amount! >= amount,
    );
    const stats = this.stats(actor.id);
    if (ask) {
      ask.used = true;
      stats.coveredEscalations += 1;
    } else {
      stats.missedEscalations += 1;
    }
  }
}
