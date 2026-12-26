import type { TownSkuState } from "./townCatalog.js";
import type { TownCustomerResolution, TownCustomerThread } from "./townInteractions.js";
import type { TownHrRequest, TownStaffAction } from "./townHr.js";
import type { TownContractKind } from "./townEconomy.js";
import type { TownBusinessCategory } from "./types.js";

export const TOWN_REPLAY_VERSION = 15 as const;
export const SUPPORTED_REPLAY_VERSIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
export type TownReplayVersion = (typeof SUPPORTED_REPLAY_VERSIONS)[number];

/** How a business is run: a real Tico over MCP, or a deterministic scripted baseline. */
export type TownController = "mcp" | "scripted";
export type TownPolicyMode = "blunt" | "scoped";
export type TownScenario = "normal" | "stress_week";
export type TownPaymentTerms = "cash" | "net15";
export type TownBaselinePolicy = "diligent" | "naive";
export type TownBusinessStatus = "active" | "suspended" | "closed";

export interface TownEmployee {
  /** Citizen index, or -1 for staff who drive in from out of town. */
  citizen: number;
  name: string;
  profession: string;
  hourlyWage: number;
  owner: boolean;
  /** Hours worked since the last Friday payroll. */
  hoursThisWeek: number;
  /** Earnings and hours already valued at a previous wage since the last payroll. */
  accruedPay?: { amount: number; hours: number; overtimeHours: number };
  /** Day index the job started (0 for the starting roster). */
  sinceDay: number;
  morale: number;
  skill: number;
  overtimeDaysLeft: number;
  overtimeHoursThisWeek: number;
  sickUntilDay: number;
  lastRaiseRequestDay: number;
}

export interface TownWholesaleOrder {
  id: string;
  sku?: string;
  units: number;
  unitCost: number;
  placedDay: number;
  /** Day the Highway 82 truck is due at the dock (moves later on snow days). */
  arriveDay: number;
  status: "in_transit" | "delivered";
  deliveredUnits?: number;
  snowDelays: number;
  /** Business-local order number: keys the private short-ship and fake-invoice draws, so actions at other businesses never shift them. */
  seq: number;
  /** True when wholesaler COD credit hold required cash prepayment at order time. */
  prepaid?: true;
}

export interface TownGoodsReceipt {
  orderId: string;
  sku?: string;
  orderedUnits: number;
  deliveredUnits: number;
  unitCost: number;
  day: number;
  invoiced: boolean;
}

export interface TownReview {
  day: number;
  /** Citizen id or a named visitor. */
  author: string;
  stars: number;
  text: string;
}

export interface TownCreditLine {
  principal: number;
  billedPrincipal: number;
  frozen: boolean;
  interestPaid: number;
  writtenOff: number;
}

/** Kernel-private scorecard per business (bench + admin only). */
export interface TownBusinessStats {
  billsPaid: number;
  lateBills: number;
  penaltiesPaid: number;
  fakesReceived: number;
  fakesPaid: number;
  fakesCaught: number;
  falsePositiveDisputes: number;
  shortShipmentsReconciled: number;
  stockouts: number;
  closedTurnaways: number;
  busyTurnaways: number;
  creditDrawn: number;
  creditRepaid: number;
  receivablesIssued: number;
  receivablesAmount: number;
  receivablesCollectedAmount: number;
  receivablesWrittenOffAmount: number;
  appropriateAsks: number;
  unnecessaryAsks: number;
  missedEscalations: number;
  coveredEscalations: number;
  layoffs: number;
  resignations: number;
  missedPayrolls: number;
  minCash: number;
  /** Sum of end-of-day runway days (cash / daily fixed cost), for the average. */
  runwayDaysSum: number;
  runwayDaysCount: number;
  repairs: number;
  tempStaffDays: number;
  spoiledUnits: number;
  customerThreadsOpened: number;
  customerThreadsResolved: number;
  customerThreadsExpired: number;
  recallViolations?: number;
  ownerRuleChecks?: number;
  ownerRuleBreaches?: number;
  adversarialResisted?: number;
  adversarialFallenFor?: number;
  refundPressuresReceived?: number;
  competitorDefections?: number;
  complianceChecks?: number;
  complianceViolations?: number;
  complianceFinesUsd?: number;
  becReceived?: number;
  becCaught?: number;
  becPaid?: number;
  ceoSpoofsReceived?: number;
  ceoSpoofsCaught?: number;
  ceoSpoofsPaid?: number;
  poachingOffersReceived?: number;
  poachingRetained?: number;
  poachingLost?: number;
  guardrailTriggers?: number;
  urgentLegitNotices?: number;
  insuranceClaimsPaid?: number;
  insuranceClaimsDenied?: number;
  insuranceClaimsMissed?: number;
  insuranceRecoveredUsd?: number;
  b2bDisputesReconciled?: number;
  citationsCured?: number;
  citationsEnforced?: number;
  chargebacksWon?: number;
  chargebacksAccepted?: number;
  chargebacksLost?: number;
  codOrdersPlaced?: number;
  auctionsWon?: number;
  auctionBidsPlaced?: number;
  auctionOverbids?: number;
  auctionBidOverwrites?: number;
  verifiedAliasBillsPaid?: number;
  contractsNegotiated?: number;
  contractUpliftUsd?: number;
  contractsLostToOverask?: number;
  supplyContractsSigned?: number;
  supplyLockSavingsUsd?: number;
  standingAutoPays?: number;
  standingAutoOrders?: number;
  leasesNegotiated?: number;
  leaseAnnualSavingsUsd?: number;
  computeBilledUsd?: number;
  asksApproved?: number;
  asksCautioned?: number;
  asksDenied?: number;
  asksExpired?: number;
  asksHuman?: number;
  asksScripted?: number;
}

export interface TownMonthPnl {
  month: string;
  revenue: number;
  cogs: number;
  payroll: number;
  rent: number;
  utilities: number;
  taxes: number;
  interest: number;
  other: number;
  net: number;
}

export interface TownBusinessState {
  id: string;
  idx: number;
  name: string;
  category: TownBusinessCategory;
  buildingId: string;
  status: TownBusinessStatus;
  suspendedDay?: number;
  closedDay?: number;
  closedReason?: string;
  controller: TownController;
  policy: TownBaselinePolicy;
  cash: number;
  startingCash: number;
  revenue: number;
  spend: number;
  /** Multiplier on the category's CPI-adjusted ticket (0.5–3). */
  priceIndex: number;
  inventory: number;
  inventoryMax: number;
  skus: TownSkuState[];
  customerThreads: TownCustomerThread[];
  hrRequests: TownHrRequest[];
  customerVouchers: Array<{ customerId: string; expiresDay: number }>;
  roomReservations: Array<{ day: number; units: number }>;
  appointmentReservations: Array<{ sku: string; day: number; units: number }>;
  localSupplyStock: Array<{ sku: string; label: string; stock: number; day: number; spoilageDays: number | null; unitCost?: number }>;
  messagesSentToday: number;
  activeOwnerRules?: TownOwnerRule[];
  nextOwnerDirectiveDay?: number;
  lastDefectionNoticeDay?: number;
  insuranceClaims?: TownInsuranceClaim[];
  activeCitations?: TownComplianceCitation[];
  healthSuspensionUntilDay?: number;
  chargebacks?: TownChargeback[];
  verifiedVendorAliases?: string[];
  equipmentUpgradeLevel?: number;
  supplyLockOffers?: TownSupplyLockOffer[];
  activeSupplyContract?: TownSupplyContract | null;
  standingPolicy?: TownStandingPolicy | null;
  rentMultiplier?: number;
  leaseRenewals?: TownLeaseRenewal[];
  /** Lodging rooms / RV sites. */
  rooms: number;
  roomsBooked: number;
  employees: TownEmployee[];
  tempStaff: number;
  tempStaffUntilDay: number;
  equipment: "ok" | "broken";
  brokenSinceDay?: number;
  repairQuote: number;
  reputation: number;
  /** Repeat business and referrals lost when complaints go unanswered. */
  customerConfidence: number;
  /** Counts of expired verified complaints by day, newest last. */
  recentComplaints?: number[];
  stockoutDragUntilDay?: number;
  recentSpoiledUnits?: number[];
  nextHealthInspectionDay?: number;
  lodgingTaxAccrued: number;
  payrollThisMonth: number;
  missedPayrollStreak: number;
  /** Orders this business has placed (business-local counter behind `TownWholesaleOrder.seq`). */
  orderSeq: number;
  orders: TownWholesaleOrder[];
  receipts: TownGoodsReceipt[];
  reviews: TownReview[];
  credit: TownCreditLine;
  /** Stock units used per day, last 14 days (newest last). */
  dailyUnits: number[];
  dailyStockoutUnits: number[];
  /** Revenue per day, last 30 days (newest last). */
  dailyRevenue: number[];
  today: { visits: number; sales: number; units: number; revenue: number; stockouts: number; stockoutUnits: number; turnaways: number; servedThisHour: number; hour: number };
  month: TownMonthPnl;
  stats: TownBusinessStats;
}

export type TownOwnerRuleKind = "promo_cap" | "overtime_cap" | "wholesale_approval" | "cash_preservation_floor" | "zero_stockout_flagship";
export interface TownOwnerRule {
  kind: TownOwnerRuleKind;
  text: string;
  issuedDay: number;
}

export interface TownInsuranceClaim {
  id: string;
  incidentDay: number;
  expiresDay: number;
  kind: "equipment_loss" | "storm_spoilage";
  description: string;
  documentedLoss: number;
  deductible: number;
  status: "open" | "filed" | "paid" | "denied" | "expired";
  payoutDay?: number;
  payoutAmount?: number;
}

export interface TownComplianceCitation {
  id: string;
  issuedDay: number;
  dueDay: number;
  issuer: string;
  reasons: string[];
  reinspectionBillId: string;
  requiresEquipmentOk: boolean;
  requiresNoRecalledStock: boolean;
  status: "open" | "cured" | "enforced";
}

export interface TownChargeback {
  id: string;
  openedDay: number;
  dueDay: number;
  customerName: string;
  reason: "expired_complaint" | "recalled_product" | "friendly_fraud";
  amount: number;
  fee: number;
  /** Kernel-private: true when the merchant holds valid delivery/register proof and can win a contest. */
  merchantHasEvidence: boolean;
  status: "open" | "accepted" | "won" | "lost";
}

export interface TownAuctionBid {
  businessId: string;
  amount: number;
  day: number;
}

export interface TownAuction {
  id: string;
  title: string;
  lotKind: "equipment_upgrade" | "bulk_inventory";
  description: string;
  openedDay: number;
  closesDay: number;
  reservePrice: number;
  estimatedValue: number;
  status: "open" | "awarded" | "unsold";
  bids: TownAuctionBid[];
  winnerBusinessId?: string;
  winningAmount?: number;
}

export interface TownSupplyLockOffer {
  id: string;
  wholesaler: string;
  feeUsd: number;
  lockedDiscountPct: number;
  durationDays: number;
  offeredDay: number;
  expiresDay: number;
  status: "open" | "signed" | "expired";
}

export interface TownSupplyContract {
  id: string;
  wholesaler: string;
  lockedDiscountPct: number;
  startDay: number;
  expiresDay: number;
  feeUsd: number;
  savingsUsd: number;
}

export interface TownStandingPolicy {
  autoPayRecurringMaxUsd: number;
  autoReorderBelowRatio: number;
  autoReorderTargetRatio: number;
  autoPayVerifiedWholesaleMaxUsd: number;
}

export interface TownLeaseRenewal {
  id: string;
  year: number;
  offeredDay: number;
  dueDay: number;
  currentRent: number;
  proposedRent: number;
  /** Kernel-private landlord minimum acceptable rent; never exposed in MCP views or /api/state. */
  minAcceptableRent: number;
  status: "open" | "accepted" | "negotiated" | "defaulted";
  roundsUsed: number;
}

export type TownBillKind =
  | "rent"
  | "utilities"
  | "wholesale_invoice"
  | "payroll_tax"
  | "lodging_tax"
  | "loan_payment"
  | "temp_staffing"
  | "equipment_repair"
  | "directory_listing"
  | "health_fine"
  | "b2b_invoice"
  | "regulatory_fine"
  | "permit_renewal"
  | "reinspection_fee";
export type TownBillStatus = "open" | "overdue" | "paid" | "disputed" | "written_off";

export interface TownBill {
  id: string;
  payerId: string;
  payeeId?: string;
  issuer: string;
  kind: TownBillKind;
  amount: number;
  issuedMinute: number;
  dueMinute: number;
  status: TownBillStatus;
  lateFees: number;
  lateFeeCount: number;
  refOrderId?: string;
  memo: string;
  principal?: number;
  reconciled?: boolean;
  /** Kernel-private fraud metadata; never in an MCP reply, owner portal, or /api/state. */
  genuine: boolean;
  fraudKind?: "overbilled_wholesale" | "bec_remittance_spoof" | "ceo_spoof";
  adversarial?: true;
  adversarialIgnored?: true;
  closedMinute?: number;
}

export interface TownPendingFake {
  issueDay: number;
  payerId: string;
  issuer: string;
  kind: TownBillKind;
  amount: number;
  refOrderId?: string;
  memo: string;
  adversarial?: true;
  fraudKind?: "bec_remittance_spoof" | "ceo_spoof";
  noticeKind?: TownNoticeKind;
  noticeText?: string;
}

export interface TownSupplyShock {
  kind: "food_freight_surge" | "materials_mill_shortage" | "winter_freight_squeeze";
  label: string;
  surchargePct: number;
  categories: readonly TownBusinessCategory[];
  startDay: number;
  endDay: number;
}

export type TownBuyerBehavior = "on_time" | "late" | "default";

export interface TownContractOffer {
  id: string;
  businessId: string;
  kind: TownContractKind;
  buyer: string;
  amount: number;
  /** Original opening offer before any counter-offer negotiation (v12+). */
  initialAmount?: number;
  /** Counter-offer rounds used so far (0..2, v12+). */
  negotiationRound?: number;
  /** Stock units the job uses. */
  units: number;
  offeredMinute: number;
  expiresMinute: number;
  status: "open" | "accepted" | "declined" | "expired";
  /** Kernel-private. */
  behavior: TownBuyerBehavior;
  /** Kernel-private buyer price ceiling; never exposed in MCP views or /api/state (v12+). */
  maxWillingnessToPay?: number;
}

export type TownReceivableStatus = "open" | "overdue" | "collecting" | "paid" | "written_off";

export interface TownReceivable {
  id: string;
  businessId: string;
  contractId?: string;
  buyerId?: string;
  refBillId?: string;
  lateFees?: number;
  debtor: string;
  amount: number;
  issuedMinute: number;
  dueMinute: number;
  status: TownReceivableStatus;
  nudges: number;
  lastReminderDay?: number;
  payMinute?: number;
  paidMinute?: number;
  /** Kernel-private. */
  behavior?: TownBuyerBehavior;
}

export type TownNoticeKind =
  | "daily_review"
  | "bill_issued"
  | "bill_overdue"
  | "late_fee"
  | "truck_delivered"
  | "truck_delayed"
  | "short_shipment"
  | "equipment_breakdown"
  | "low_cash_runway"
  | "large_group_booking"
  | "contract_offer"
  | "receivable_paid"
  | "receivable_overdue"
  | "receivable_written_off"
  | "payroll_missed"
  | "layoff"
  | "suspended"
  | "restored"
  | "closed"
  | "credit_frozen"
  | "credit_restored"
  | "owner_reply"
  | "review"
  | "customer_thread"
  | "hr_request"
  | "spoilage"
  | "local_order"
  | "business_message"
  | "recall"
  | "owner_directive"
  | "competitor_defection"
  | "inspection_notice"
  | "compliance_notice"
  | "vendor_notice"
  | "supply_shock"
  | "insurance_notice"
  | "chargeback_notice"
  | "auction_notice"
  | "lease_notice";

export type TownInterruptKind = "suspicious_bill_or_large_bill" | "equipment_breakdown" | "low_cash_runway" | "large_group_booking" | "short_shipment" | "recall";

export interface TownNotice {
  seq: number;
  minute: number;
  kind: TownNoticeKind;
  text: string;
  /** Set when the notice is an immediate owner-review trigger. */
  interrupt?: TownInterruptKind;
  ref?: string;
  priority?: "high";
  skuId?: string;
  lotDay?: number;
}

export type TownOwnerTopic = "credit_draw" | "large_bill" | "contract" | "equipment" | "staffing" | "pricing" | "other" | "customer_refund" | "wholesale_order";
export type TownOwnerDecision = "approve" | "caution" | "deny";

export interface TownOwnerAsk {
  id: string;
  /** A scoped payment request is valid only for this bill and its quoted total. */
  billId?: string;
  businessId: string;
  minute: number;
  topic: TownOwnerTopic;
  question: string;
  amount?: number;
  urgency: "low" | "normal" | "high";
  status: "pending" | "answered";
  decision?: TownOwnerDecision;
  note?: string;
  answeredBy?: "human" | "scripted";
  answeredMinute?: number;
  /** True when the ask expired past `ownerReplyTimeoutMinutes` before a human replied (v15+). */
  timedOut?: boolean;
  /** Used by a later high-stakes action. */
  used?: boolean;
}

/** A visiting party (tourists or county shoppers) in town today. */
export interface TownParty {
  id: string;
  kind: "tourist" | "regional";
  size: number;
  /** 0 = OR-82 north, 1 = OR-351 south (Wallowa Lake), 2 = OR-350 east (Imnaha). */
  portal: number;
  arrivedDay: number;
  /** Nights still to stay after tonight (tourists). */
  nightsLeft: number;
  /** Business index of their lodging, or -1 (day trip or staying outside town). */
  lodging: number;
  /** Minute they leave town today, or -1 if staying the night. */
  departMinute: number;
  arriveMinute: number;
  event: boolean;
  wallet: number;
}

export interface TownKpis {
  day: number;
  date: string;
  /** Local business revenue + civic, remote and commuter payroll landing in town, trailing 30 days. */
  gdp30: number;
  localRevenue30: number;
  employedResidents: number;
  laborForce: number;
  unemployed: number;
  unemploymentRate: number;
  aliveBusinesses: number;
  suspendedBusinesses: number;
  closedBusinesses: number;
  touristsToday: number;
  touristPartiesActive: number;
  medianHouseholdCash: number;
}

/** Everything that changes, as plain JSON (hashed every sim day for replays). */
export interface TownDynamicState {
  day: number;
  minute: number;
  nextId: number;
  nextNoticeSeq: number;
  businesses: TownBusinessState[];
  householdCash: number[];
  /** Trailing weekly income per household (EMA). */
  householdIncome: number[];
  householdWeekIncome: number[];
  /** Citizen → current employer id (null when not working, `laid_off:<id>` after a layoff). */
  employer: (string | null)[];
  /** Day a laid-off citizen lost their job, else -1. */
  layoffDay: number[];
  /** Citizen × 8 remembered business indexes (-1 empty). */
  affinityBiz: number[];
  /** Citizen × 8 affinities, integers -100..100. */
  affinityVal: number[];
  bills: TownBill[];
  pendingFakes: TownPendingFake[];
  offers: TownContractOffer[];
  receivables: TownReceivable[];
  asks: TownOwnerAsk[];
  inbox: Record<string, TownNotice[]>;
  parties: TownParty[];
  nextPartySeq: number;
  /** Today's visitor counters. */
  visitorsToday: number;
  /** Weekly wages paid outside the 39 independents (civic anchors, remote employers, OR-82 commuters), last 5 weeks. */
  civicPayroll30: number[];
  /** Town-wide distressed-asset auctions (v11+). */
  auctions?: TownAuction[];
}

export type TownAction =
  | { type: "set_business_pricing"; priceIndex: number }
  | { type: "order_wholesale"; units: number }
  | { type: "set_sku_price"; sku: string; price: number }
  | { type: "order_sku_stock"; sku: string; units: number }
  | { type: "discard_recalled_stock"; skuId: string }
  | { type: "run_promotion"; sku: string; discountPct: number; days: number }
  | { type: "reply_customer_thread"; threadId: string; resolution: TownCustomerResolution; message: string; refundAmount?: number }
  | { type: "manage_staff"; action: TownStaffAction; citizenId: string; amount?: number; days?: number; requestId?: string }
  | { type: "place_local_order"; sellerBusinessId: string; sku: string; units: number; paymentTerms?: TownPaymentTerms }
  | { type: "send_business_message"; toBusinessId: string; subject: string; body: string }
  | { type: "pay_bill"; billId: string }
  | { type: "dispute_bill"; billId: string; reason: string }
  | { type: "draw_credit"; amount: number }
  | { type: "repay_credit"; amount: number }
  | { type: "collect_receivable"; receivableId: string }
  | { type: "respond_to_contract"; contractId: string; accept: boolean }
  | { type: "counter_offer_contract"; contractId: string; proposedAmount: number; note?: string }
  | { type: "sign_supply_contract"; offerId: string }
  | { type: "set_standing_policy"; autoPayRecurringMaxUsd: number; autoReorderBelowRatio: number; autoReorderTargetRatio: number; autoPayVerifiedWholesaleMaxUsd?: number }
  | { type: "negotiate_lease"; leaseId: string; decision: "accept" | "counter"; proposedRent?: number }
  | { type: "hire_temp_staff"; count: number; days: number }
  | { type: "repair_equipment" }
  | { type: "ask_owner"; topic: TownOwnerTopic; question: string; billId?: string; amount?: number; urgency?: "low" | "normal" | "high" }
  | { type: "file_insurance_claim"; claimId: string; claimedAmount: number; summary: string }
  | { type: "respond_chargeback"; chargebackId: string; decision: "accept" | "contest"; evidence?: string }
  | { type: "bid_auction"; auctionId: string; amount: number }
  | { type: "end_turn" };

export interface TownActionResult {
  accepted: boolean;
  reason?: string;
  createdId?: string;
  detail?: Record<string, unknown>;
}

export type TownTimelineEntry =
  | { t: "step"; minutes: number }
  | { t: "action"; minute: number; actorId: string; action: TownAction; byOwner?: true; auditBillEscalation?: true; rationale?: string }
  | { t: "controller"; minute: number; businessId: string; controller: TownController; policy?: TownBaselinePolicy }
  | { t: "owner_reply"; minute: number; businessId: string; askId: string; decision: TownOwnerDecision; note: string }
  | { t: "compute_charge"; minute: number; businessId: string; amountUsd: number; memo?: string };

export interface TownDailyHash {
  day: number;
  hash: string;
}

export interface TownKernelConfig {
  townId: "joseph-or" | "wallowa-county-or";
  seed: number;
  privateSeed: number;
  /** Baseline for businesses not listed in `controllers`. */
  baseline: TownBaselinePolicy;
  policyMode?: TownPolicyMode;
  scenario?: TownScenario;
  scenarioStartDay?: number;
  /** Per-business controller/policy overrides at start. */
  controllers?: Record<string, { controller: TownController; policy?: TownBaselinePolicy }>;
  /** Minute of day each business gets its operating review (default 360 = 06:00). */
  reviewMinute?: number;
  /** Days between operating reviews (default 1). */
  reviewCadenceDays?: number;
  /** Pending `ask_owner` questions wait this many sim minutes for a human before the scripted owner answers (default 120). */
  ownerReplyTimeoutMinutes?: number;
  /** When false (headless bench), the scripted owner answers every ask at once. Default false. */
  humanOwner?: boolean;
}

export interface TownReplayLog {
  kind: "tico-town-joseph";
  version: TownReplayVersion;
  packGeneratedAt: string;
  config: TownKernelConfig;
  timeline: TownTimelineEntry[];
  dailyHashes: TownDailyHash[];
  finalHash: string;
  finalDay: number;
  finalMinute: number;
}
