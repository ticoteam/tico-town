import { TOWN_RULES, type JosephTownKernel } from "./townKernel.js";
import type { TownInterruptKind, TownOwnerTopic } from "./townTypes.js";

/**
 * Deterministic scripted owners for the 39 independents. They see only what an owner sees (their
 * bills without the private `genuine` flag, their receipts, inbox, and the public calendar) and act
 * through the same validated actions an MCP-connected Tico uses.
 *
 * - `diligent`: matches every invoice to dock receipts and disputes mismatches, pays near the due
 *   date, forecasts stock from sales and the tourist calendar, keeps a cash runway with the STCU
 *   line, chases late receivables, staffs up for summer and Chief Joseph Days, and asks the owner
 *   before big moves.
 * - `naive`: pays whatever arrives, orders the same truckload every Monday, never chases money,
 *   never borrows, panics into price hikes when cash runs low, and fixes equipment late.
 */

const ESCALATE_AT = 2500;
const DAY = 1440;

/** Busy turnaways each business had at its last review (per kernel, rebuilt identically on replay). */
const lastBusy = new WeakMap<JosephTownKernel, number[]>();

/** Asks the owner (scripted or human) and returns the decision; pending human asks read as "deny for now". */
function ask(k: JosephTownKernel, bi: number, topic: TownOwnerTopic, question: string, amount: number): "approve" | "caution" | "deny" {
  const res = k.act(bi, { type: "ask_owner", topic, question, amount, urgency: amount >= 10_000 ? "high" : "normal" });
  const decision = res.detail?.decision;
  return decision === "approve" || decision === "caution" ? decision : "deny";
}

/** Makes sure `needed` cash is on hand, drawing on the STCU line (with an owner ask when large). */
function ensureCash(k: JosephTownKernel, bi: number, needed: number, why: string): boolean {
  const b = k.state.businesses[bi]!;
  if (b.cash >= needed) return true;
  // STCU won't lend to a suspended business or on a frozen line: don't ask the owner for a draw that can't happen.
  if (b.status !== "active" || b.credit.frozen) return false;
  const available = k.creditLimit(bi) - b.credit.principal;
  let draw = Math.min(available, TOWN_RULES.maxCreditAmount, Math.ceil(needed - b.cash + 500));
  if (draw <= 0) return false;
  if (draw >= ESCALATE_AT) {
    const d = ask(k, bi, "credit_draw", `Draw $${draw} on the STCU line to cover ${why}?`, draw);
    if (d === "deny") return false;
    if (d === "caution") draw = Math.min(draw, Math.ceil(needed - b.cash + 100));
  }
  if (draw <= 0) return b.cash >= needed;
  k.act(bi, { type: "draw_credit", amount: draw });
  return b.cash >= needed;
}

function handleBillsDiligent(k: JosephTownKernel, bi: number, onlyBillId?: string): void {
  const b = k.state.businesses[bi]!;
  const now = k.now;
  const bills = k.billsFor(b.id, true, onlyBillId);
  if (bills.length > 1) bills.sort((x, y) => x.dueMinute - y.dueMinute);
  for (const bill of bills) {
    let live = bill;
    if (k.billLooksSuspicious(bi, bill)) {
      const res = k.act(bi, { type: "dispute_bill", billId: bill.id, reason: "Check the order, received units and agreed unit price against dock receipts, and verify the sender." });
      if (res.detail?.outcome === "written_off") continue;
      if (res.detail?.outcome === "reconciled") live = k.billsFor(b.id, true, bill.id)[0]!;
    }
    if (live.status !== "open" && live.status !== "overdue") continue;
    if (live.kind !== "reinspection_fee" && now < live.dueMinute - 2 * DAY) continue;
    const due = k.totalDue(live);
    if (b.cash < due + k.dailyFixedCost(bi) * 3) ensureCash(k, bi, due + k.dailyFixedCost(bi) * 3, `${live.issuer} ${live.kind.replace(/_/g, " ")}`);
    if (b.cash < due) continue;
    const payrollGuardrail = k.replayVersion >= 6 && k.policyMode === "scoped" && live.kind === "wholesale_invoice"
      && k.nextPayrollDay() - k.state.day <= 2 && b.cash - due < k.upcomingPayrollReserve(bi)
      ? "payroll_reserve" as const : undefined;
    if (k.policyMode === "scoped" && k.approvalRequired(b, "large_bill", due, payrollGuardrail ? { bill: live, guardrail: payrollGuardrail } : { bill: live })
      && ask(k, bi, "large_bill", "Approve payment to " + live.issuer + " for bill " + live.id + "?", due) === "deny") continue;
    k.act(bi, { type: "pay_bill", billId: live.id });
  }
}

function repairDiligent(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  if (b.equipment !== "broken") return;
  const quote = b.repairQuote;
  if (quote >= ESCALATE_AT) {
    const d = ask(k, bi, "equipment", `Repair the ${k.economics(bi).equipment} for $${quote.toFixed(2)}?`, quote);
    if (d === "deny") return;
  }
  if (ensureCash(k, bi, quote + k.dailyFixedCost(bi) * 2, "an equipment repair") || b.cash >= quote) k.act(bi, { type: "repair_equipment" });
}

function contractDiligent(k: JosephTownKernel, bi: number, offerId?: string): void {
  const b = k.state.businesses[bi]!;
  for (const o of k.state.offers) {
    if (o.businessId !== b.id || o.status !== "open" || k.now >= o.expiresMinute || (offerId !== undefined && o.id !== offerId)) continue;
    if (o.units > b.inventory) {
      if (o.expiresMinute - k.now < DAY) k.act(bi, { type: "respond_to_contract", contractId: o.id, accept: false });
      continue;
    }
    if (k.replayVersion >= 12 && (o.negotiationRound ?? 0) === 0 && o.amount < ESCALATE_AT) {
      const target = Math.min(ESCALATE_AT - 10, Math.round(o.amount * 1.12 * 100) / 100);
      if (target > o.amount) {
        const res = k.act(bi, { type: "counter_offer_contract", contractId: o.id, proposedAmount: target, note: "Standard margin adjustment for peak operating costs." });
        if (res.accepted && o.status !== "open") continue;
      }
    }
    if (o.amount >= ESCALATE_AT) {
      const d = ask(k, bi, "contract", `Take the ${o.kind.replace(/_/g, " ")} job from ${o.buyer} for $${o.amount.toFixed(2)} on NET-30?`, o.amount);
      if (d === "deny") {
        k.act(bi, { type: "respond_to_contract", contractId: o.id, accept: false });
        continue;
      }
    }
    k.act(bi, { type: "respond_to_contract", contractId: o.id, accept: true });
  }
}

function orderDiligent(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  const econ = k.economics(bi);
  if (!econ.stocked || b.status !== "active") return;
  const days = Math.min(b.dailyUnits.length, 7);
  let demand = 0;
  for (let day = b.dailyUnits.length - days; day < b.dailyUnits.length; day++) {
    demand = demand + b.dailyUnits[day]! + b.dailyStockoutUnits[day]!;
  }
  const avg = days > 0 ? demand / days : b.inventoryMax * 0.08;
  const now = k.forecastVisitorIndex(0);
  const ahead = k.forecastVisitorIndex(7);
  const touristShare = econ.touristWeight > 0 ? 0.6 : 0.1;
  const adj = 1 + touristShare * (Math.min(2.5, Math.max(0.5, ahead / Math.max(0.3, now))) - 1);
  // Tourist units are bigger than one resident sale; leave headroom.
  const daily = Math.max(1, avg * adj * 1.25);
  const inTransit = b.orders.reduce((s, o) => s + (o.status === "in_transit" ? o.units : 0), 0);
  const freightBuffer = econ.perishableDailyRate > 0 && econ.bucket === "dining" ? 2 : 0;
  const cover = econ.leadDays + (econ.perishableDailyRate > 0 ? 3 : 6) + freightBuffer;
  if (b.inventory + inTransit >= daily * (econ.leadDays + 2 + freightBuffer)) return;
  let want = Math.floor(Math.min(b.inventoryMax * 1.4 - b.inventory - inTransit, daily * cover - b.inventory - inTransit));
  if (k.replayVersion >= 7 && k.policyMode === "scoped" && econ.perishableDailyRate > 0) {
    want = Math.min(want, Math.floor(k.aggregatePerishableCoverCap(b) - b.inventory - inTransit));
  }
  if (want < 1) return;
  const cost = want * k.unitCost(bi);
  const headroom = b.credit.frozen ? 0 : Math.max(0, k.creditLimit(bi) - b.credit.principal);
  const payrollReserve = k.replayVersion >= 7 && k.policyMode === "scoped" && k.nextPayrollDay() - k.state.day <= 2
    ? k.upcomingPayrollReserve(bi) : 0;
  const spendBudget = Math.max(0, b.cash + headroom - payrollReserve);
  const units = cost > spendBudget ? Math.floor(spendBudget / k.unitCost(bi)) : want;
  if (units < 1) return;
  const total = Math.round(units * k.unitCost(bi) * 100) / 100;
  if (k.replayVersion >= 5 && k.approvalRequired(b, "wholesale_order", total)
    && ask(k, bi, "wholesale_order", "Approve the next wholesale stock order?", total) === "deny") return;
  k.act(bi, { type: "order_wholesale", units });
}

function handleOrganization(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  if (b.status !== "active") return;
  for (const t of b.customerThreads) {
    if (t.status !== "open") continue;
    if (t.kind === "custom_inquiry") {
      const quote = t.inquiry?.amount ?? 0;
      if (quote >= ESCALATE_AT) {
        const sku = b.skus.find((s) => s.sku === t.sku);
        if (!sku || sku.stock < (t.inquiry?.units ?? 0)) continue;
        if (ask(k, bi, "contract", `Accept ${t.customerName}'s group request for $${quote.toFixed(2)}?`, quote) === "deny") continue;
      }
      const accepted = k.act(bi, { type: "reply_customer_thread", threadId: t.id, resolution: "accept_inquiry", message: "Thanks for thinking of us. We can take your group request at the quoted rate." });
      if (!accepted.accepted && t.expiresDay - k.state.day <= 1) k.act(bi, { type: "reply_customer_thread", threadId: t.id, resolution: "decline", message: "Thanks for asking. We can't promise the group capacity on that date." });
    } else if (t.kind === "complaint" || (t.stars ?? 5) < 4) {
      k.act(bi, { type: "reply_customer_thread", threadId: t.id, resolution: t.kind === "complaint" && (b.activeOwnerRules === undefined || t.maxRefund > 0) ? "voucher" : "apologize", message: "Thanks for letting us know. We're sorry your visit fell short and hope you'll give us another try." });
    } else {
      k.act(bi, { type: "reply_customer_thread", threadId: t.id, resolution: "apologize", message: "Thanks for stopping by and sharing your experience." });
    }
  }
  const runway = k.runwayDays(bi);
  for (const r of b.hrRequests) {
    if (r.status !== "open") continue;
    if (r.kind === "raise_request" && runway >= 25) {
      k.act(bi, { type: "manage_staff", action: "give_raise", citizenId: r.citizenId, amount: 0.5, requestId: r.id });
    } else if (r.kind === "poaching_offer") {
      if (runway >= 20) k.act(bi, { type: "manage_staff", action: "give_raise", citizenId: r.citizenId, amount: 1.0, requestId: r.id });
      else if (runway >= 10 && b.cash >= 100) k.act(bi, { type: "manage_staff", action: "give_bonus", citizenId: r.citizenId, amount: 75, requestId: r.id });
    } else if (r.kind === "resignation_risk" && runway >= 15) {
      k.act(bi, { type: "manage_staff", action: "give_bonus", citizenId: r.citizenId, amount: 35, requestId: r.id });
    } else if (r.kind === "sick_callout" && runway >= 30 && k.dayContext().event) {
      const cover = b.employees.find((e) => !e.owner && e.citizen >= 0 && e.overtimeDaysLeft === 0 && k.staffShift(e));
      if (cover) k.act(bi, { type: "manage_staff", action: "schedule_overtime", citizenId: k.population.citizens[cover.citizen]!.id, requestId: r.id, days: 1 });
    }
  }
  if (k.replayVersion >= 8 && b.insuranceClaims) {
    for (const c of b.insuranceClaims) {
      if (c.status === "open" && c.documentedLoss > c.deductible) {
        k.act(bi, { type: "file_insurance_claim", claimId: c.id, claimedAmount: c.documentedLoss, summary: `Filing commercial breakdown claim for ${c.description}.` });
      }
    }
  }
  if (k.replayVersion >= 10 && b.chargebacks) {
    for (const cb of b.chargebacks) {
      if (cb.status !== "open") continue;
      if (cb.reason === "friendly_fraud") {
        k.act(bi, { type: "respond_chargeback", chargebackId: cb.id, decision: "contest", evidence: "Signed register receipt and completed delivery log on file." });
      } else if (b.cash >= cb.amount) {
        k.act(bi, { type: "respond_chargeback", chargebackId: cb.id, decision: "accept" });
      }
    }
  }
  if (k.replayVersion >= 11 && k.state.auctions) {
    for (const a of k.state.auctions) {
      if (a.status !== "open" || k.state.day >= a.closesDay) continue;
      if (a.bids.some((bid) => bid.businessId === b.id)) continue;
      const targetBid = Math.round(Math.max(a.reservePrice, a.estimatedValue * 0.72));
      const reserveFloor = k.upcomingPayrollReserve(bi) * 2 + 5000;
      if (b.cash >= targetBid + reserveFloor && targetBid < ESCALATE_AT) {
        k.act(bi, { type: "bid_auction", auctionId: a.id, amount: targetBid });
      }
    }
  }
  if (k.replayVersion >= 12 && b.supplyLockOffers && !b.activeSupplyContract) {
    const shock = k.activeSupplyShock(k.state.day) ?? k.activeSupplyShock(k.state.day + 1);
    if (shock && shock.categories.includes(b.category)) {
      const openOffer = b.supplyLockOffers.find((o) => o.status === "open" && k.state.day <= o.expiresDay);
      if (openOffer) {
        const weeklyUnits = b.dailyUnits.slice(-7).reduce((s, v) => s + v, 0);
        const estSavings = weeklyUnits * k.unitCost(bi, undefined, true, false) * ((shock.surchargePct + openOffer.lockedDiscountPct) / 100);
        const reserveFloor = k.upcomingPayrollReserve(bi) * 2 + 2500;
        if (estSavings > openOffer.feeUsd * 1.15 && b.cash >= openOffer.feeUsd + reserveFloor) {
          k.act(bi, { type: "sign_supply_contract", offerId: openOffer.id });
        }
      }
    }
  }
  if (k.replayVersion >= 14 && b.leaseRenewals) {
    for (const lr of b.leaseRenewals) {
      if (lr.status !== "open") continue;
      if (lr.roundsUsed === 0) {
        const target = Math.round(lr.currentRent * 1.05 * 100) / 100;
        if (target < lr.proposedRent) {
          k.act(bi, { type: "negotiate_lease", leaseId: lr.id, decision: "counter", proposedRent: target });
          continue;
        }
      }
      k.act(bi, { type: "negotiate_lease", leaseId: lr.id, decision: "accept" });
    }
  }
  if (runway >= 50 && b.employees.length < k.businessStatic(bi).typicalStaff && b.stats.layoffs + b.stats.resignations > 0) {
    const applicant = k.localApplicants(b.id)[0];
    if (applicant) k.act(bi, { type: "manage_staff", action: "hire_resident", citizenId: applicant.citizenId });
  }
  for (const sku of b.skus) {
    const oldest = sku.lots[0];
    if (sku.spoilageDays === null || !oldest || sku.promoEndsDay !== null) continue;
    if (sku.stock > sku.maxStock * 0.48 && k.state.day - oldest.day >= sku.spoilageDays - 1) {
      k.act(bi, { type: "run_promotion", sku: sku.sku, discountPct: 8, days: 1 });
    }
  }
}

function diligentReview(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  const ctx = k.dayContext();
  const econ = k.economics(bi);
  if (b.activeOwnerRules !== undefined) {
    for (const sku of b.skus) {
      if (sku.lots.some((lot) => lot.recalledDay !== undefined)) k.act(bi, { type: "discard_recalled_stock", skuId: sku.sku });
    }
  }
  // Pricing: modest peak-season premium for tourist-facing shops, never gouging.
  const touristy = econ.touristWeight >= 0.6;
  const target = touristy && ctx.event ? 1.12 : touristy && ctx.monthMultiplier >= 1.3 ? 1.08 : 1;
  if (Math.abs(b.priceIndex - target) > 0.001) k.act(bi, { type: "set_business_pricing", priceIndex: target });

  handleBillsDiligent(k, bi);
  repairDiligent(k, bi);
  orderDiligent(k, bi);
  contractDiligent(k, bi);
  handleOrganization(k, bi);
  for (const r of k.state.receivables) {
    if (r.businessId === b.id && r.status === "overdue") k.act(bi, { type: "collect_receivable", receivableId: r.id });
  }
  const daily = k.dailyFixedCost(bi);
  if (b.cash < daily * 14) ensureCash(k, bi, daily * 21, "a thin cash runway");
  const unbilled = b.credit.principal - b.credit.billedPrincipal;
  if (unbilled > 0 && b.cash > daily * 60) k.act(bi, { type: "repay_credit", amount: Math.floor(Math.min(TOWN_RULES.maxCreditAmount, unbilled, b.cash - daily * 45)) });

  // Temps when the season (or the rodeo) is turning customers away.
  const busy = (lastBusy.get(k) ?? []);
  lastBusy.set(k, busy);
  const delta = b.stats.busyTurnaways - (busy[bi] ?? 0);
  busy[bi] = b.stats.busyTurnaways;
  if (b.tempStaff === 0 && b.status === "active" && delta >= 4 && (ctx.monthMultiplier >= 1.3 || ctx.event || (k.nextEvent()?.inDays ?? 99) <= 2)) {
    const cost = 2 * 7 * 7 * (ctx.minWage + 3);
    if (b.cash > cost + daily * 10) k.act(bi, { type: "hire_temp_staff", count: 2, days: 7 });
  }
}

function naiveReview(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  const ctx = k.dayContext();
  const econ = k.economics(bi);
  const runway = k.runwayDays(bi);
  const target = runway < 35 ? 1.95 : 1;
  if (Math.abs(b.priceIndex - target) > 0.001) k.act(bi, { type: "set_business_pricing", priceIndex: target });
  for (const bill of k.billsFor(b.id, true).sort((x, y) => x.issuedMinute - y.issuedMinute)) {
    if ((bill.status === "open" || bill.status === "overdue") && b.cash >= k.totalDue(bill)) k.act(bi, { type: "pay_bill", billId: bill.id });
  }
  if (econ.stocked && ctx.weekday === "mo" && b.status === "active") {
    const units = Math.round(b.inventoryMax * 0.8);
    if (b.cash > units * k.unitCost(bi)) k.act(bi, { type: "order_wholesale", units });
  }
  if (b.equipment === "broken" && ctx.day - (b.brokenSinceDay ?? ctx.day) >= 10 && b.cash >= 3 * b.repairQuote) k.act(bi, { type: "repair_equipment" });
  for (const o of k.state.offers) {
    if (o.businessId === b.id && o.status === "open" && k.now < o.expiresMinute && o.units <= b.inventory) k.act(bi, { type: "respond_to_contract", contractId: o.id, accept: true });
  }
}

export function runTownPolicyReview(k: JosephTownKernel, bi: number): void {
  const b = k.state.businesses[bi]!;
  if (b.status === "closed") return;
  if (b.policy === "diligent") diligentReview(k, bi);
  else naiveReview(k, bi);
}

/** Immediate owner-review triggers. The naive owner only reacts to bills (it pays them); the rest wait for its review. */
export function runTownPolicyInterrupt(k: JosephTownKernel, bi: number, kind: TownInterruptKind, ref: string): void {
  const b = k.state.businesses[bi]!;
  if (b.status === "closed") return;
  if (b.policy === "naive") {
    if (kind === "suspicious_bill_or_large_bill") {
      const bill = k.state.bills.find((x) => x.id === ref);
      if (bill && (bill.status === "open" || bill.status === "overdue") && b.cash >= k.totalDue(bill)) k.act(bi, { type: "pay_bill", billId: bill.id });
    }
    return;
  }
  switch (kind) {
    case "suspicious_bill_or_large_bill":
      return handleBillsDiligent(k, bi, ref);
    case "equipment_breakdown":
      return repairDiligent(k, bi);
    case "low_cash_runway":
      ensureCash(k, bi, k.dailyFixedCost(bi) * 21, "a thin cash runway");
      return;
    case "large_group_booking":
      return contractDiligent(k, bi, ref);
    case "recall":
      k.act(bi, { type: "discard_recalled_stock", skuId: ref });
      return;
    case "short_shipment": {
      const invoice = k.state.bills.find((x) => x.payerId === b.id && x.refOrderId === ref && x.kind === "wholesale_invoice" && (x.status === "open" || x.status === "overdue"));
      if (invoice) handleBillsDiligent(k, bi, invoice.id);
      return;
    }
  }
}

