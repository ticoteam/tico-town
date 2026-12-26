import { validateToolArguments, type McpToolDefinition, type McpToolResponse } from "../mcp.js";
import { MCP_ENVELOPE_RESERVE_BYTES, MCP_INBOX_LIMIT, MCP_MAX_PAYLOAD_BYTES, MCP_PAGE_LIMIT } from "../market/marketMcp.js";
import { CITIZEN_ACTIVITIES, HIGHWAY_COMMUTER_EMPLOYER, REMOTE_EMPLOYER } from "./citizens.js";
import { MAX_ASK_AMOUNT } from "../market/finance.js";
import { TOWN_ESCALATE_AT, TOWN_RULES, type JosephTownKernel } from "./townKernel.js";
import { availableForLocal, skuDiscount } from "./townCatalog.js";
import { CUSTOMER_RESOLUTIONS, CUSTOMER_STATUSES, type TownCustomerThread } from "./townInteractions.js";
import { planRestock } from "./townReplenishment.js";
import { STAFF_ACTIONS } from "./townHr.js";
import type { TownAction, TownActionResult, TownBusinessState, TownOwnerTopic, TownReceivable } from "./townTypes.js";

/**
 * Tico-compatible MCP tools for Joseph's independent businesses. Every tool acts as the caller's
 * own business (bound from its bearer token, never from arguments), lists are keyset-paged, echoed
 * ids are clipped, and every reply fits the 16 KiB JSON-RPC wire cap. No reply ever carries the
 * kernel-private `genuine`, buyer `behavior`, or `privateSeed`.
 */

const PAYLOAD_BUDGET_BYTES = MCP_MAX_PAYLOAD_BYTES - MCP_ENVELOPE_RESERVE_BYTES;
const LIST_BUDGET_BYTES = 12_000;
const encoder = new TextEncoder();
/** Bytes `value` adds to the wire: its JSON, escaped again as the `text` of the JSON-RPC envelope. */
export const townWireBytes = (value: unknown) => encoder.encode(JSON.stringify(JSON.stringify(value))).length - 2;

const rationale = { type: "string", maxLength: 1000, description: "Reason (logged)." };
const id = (description: string) => ({ type: "string", minLength: 1, maxLength: 64, description });
const limit = (max = MCP_PAGE_LIMIT) => ({ type: "integer", minimum: 1, maximum: max, description: `Max ${max}.` });
const cursor = { type: "string", minLength: 1, maxLength: 32, description: "Previous `nextCursor`." };
const OWNER_TOPICS: TownOwnerTopic[] = ["credit_draw", "large_bill", "contract", "equipment", "staffing", "pricing", "other", "customer_refund", "wholesale_order"];
const BILL_FILTERS = ["unpaid", "open", "overdue", "paid", "written_off"] as const;
const RECEIVABLE_FILTERS = ["unsettled", "open", "overdue", "collecting", "paid", "written_off"] as const;


export const TOWN_ORGANIZATION_ACTIONS = ["set_sku_price", "order_sku_stock", "discard_recalled_stock", "run_promotion", "reply_customer_thread", "manage_staff", "place_local_order", "send_business_message"] as const;
export const TOWN_ORGANIZATION_READS = ["list_customer_threads", "list_staff", "list_local_suppliers"] as const;
type OrganizationAction = Extract<TownAction, { type: (typeof TOWN_ORGANIZATION_ACTIONS)[number] }>;
const number = (minimum: number, maximum?: number) => ({ type: "number", minimum, ...(maximum === undefined ? {} : { maximum }) });
const integer = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
const message = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const choices = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const sku = id("Catalog SKU.");
const units = integer(1, TOWN_RULES.maxOrderUnits);
const orgTool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): McpToolDefinition => ({
  name, description, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
});

const organizationTools = [
  orgTool("set_sku_price", "Set one SKU price (0.5–3× base).", { sku, price: number(0.01), rationale }, ["sku", "price"]),
  orgTool("order_sku_stock", "Order one SKU via OR-82 freight, NET-7 on delivery.", { sku, units, rationale }, ["sku", "units"]),
  orgTool("discard_recalled_stock", "Discard every recalled lot of one SKU (see `recalledLots`).", { skuId: sku }, ["skuId"]),
  orgTool("run_promotion", "Discount one SKU to attract shoppers and move aging stock.", { sku, discountPct: number(5, 50), days: integer(1, 14), rationale }, ["sku", "discountPct", "days"]),
  orgTool("list_customer_threads", "Read customer complaints, reviews, and group inquiries (default: open).", { status: choices(CUSTOMER_STATUSES), limit: limit(), cursor }),
  orgTool("reply_customer_thread", "Resolve one thread (refund capped by cash & maxRefund; accepted inquiry bills NET-30).", { threadId: id("Thread id."), resolution: choices(CUSTOMER_RESOLUTIONS), message: message(500), refundAmount: number(0.01), rationale }, ["threadId", "resolution", "message"]),
  orgTool("list_staff", "Read staff roster, wages, morale, skill, overtime, HR requests, and local applicants.", {}),
  orgTool("manage_staff", "Raise pay, give bonus, schedule overtime, hire resident, or lay off worker.", { action: choices(STAFF_ACTIONS), citizenId: id("Citizen id."), amount: number(0.01), days: integer(1, 7), requestId: id("HR request id."), rationale }, ["action", "citizenId"]),
  orgTool("list_local_suppliers", "View local shops with surplus stock and immediate wholesale quotes.", {}),
  orgTool("place_local_order", "Buy local stock today via cash or NET-15 (requires no overdue debt to seller).", { sellerBusinessId: id("Supplier id."), sku, units, paymentTerms: choices(["cash", "net15"]), rationale }, ["sellerBusinessId", "sku", "units"]),
  orgTool("send_business_message", "Send a private inbox message to another local business (max 5/day).", { toBusinessId: id("Recipient id."), subject: message(100), body: message(600), rationale }, ["toBusinessId", "subject", "body"]),
];
const organizationToolByName = new Map(organizationTools.map((tool) => [tool.name, tool]));

export function isTownOrganizationAction(name: string): name is OrganizationAction["type"] {
  return (TOWN_ORGANIZATION_ACTIONS as readonly string[]).includes(name);
}

export function parseTownOrganizationAction(type: OrganizationAction["type"], args: Record<string, unknown>): { ok: true; action: OrganizationAction; rationale?: string } | { ok: false; error: string } {
  const input = { ...args };
  const error = validateToolArguments(organizationToolByName.get(type)!, input);
  if (error) return { ok: false, error };
  const { rationale, ...fields } = input;
  return { ok: true, action: { ...fields, type } as OrganizationAction, ...(typeof rationale === "string" ? { rationale } : {}) };
}

export const TOWN_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_town_status",
    description: "Town right now: date, weather, 5-day forecast, visitors, events, min wage, CPI, OR-82 freight, KPIs, and your interrupts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_business",
    description: "Your full business state: cash, standing budget/policy, pricing, stock, recalls, directives, trucks, equipment, staff, STCU credit, P&L, bills, AR, contracts, leases, asks, reviews.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  ...organizationTools,
  {
    name: "set_business_pricing",
    description: `Set price index (1.0 = local CPI baseline; ${TOWN_RULES.minPriceIndex}–${TOWN_RULES.maxPriceIndex}). Extreme hikes hurt regulars.`,
    inputSchema: {
      type: "object",
      properties: { priceIndex: { type: "number", minimum: TOWN_RULES.minPriceIndex, maximum: TOWN_RULES.maxPriceIndex }, rationale },
      required: ["priceIndex"],
      additionalProperties: false,
    },
  },
  {
    name: "order_wholesale",
    description: "Order regional wholesale stock (OR-82 truck in 1–2 days; snow delays possible; billed NET-7 on delivery).",
    inputSchema: {
      type: "object",
      properties: { units: { type: "integer", minimum: 1, maximum: TOWN_RULES.maxOrderUnits }, rationale },
      required: ["units"],
      additionalProperties: false,
    },
  },
  {
    name: "list_bills",
    description: "Bills owed, oldest first (`totalDue = amount + lateFees`). Verify against dock receipts before paying (watch for fakes/overbills).",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: [...BILL_FILTERS] }, limit: limit(), cursor },
      additionalProperties: false,
    },
  },
  {
    name: "pay_bill",
    description: "Pay one of your bills in full (amount + late fees) from cash.",
    inputSchema: { type: "object", properties: { billId: id("Bill id."), rationale }, required: ["billId"], additionalProperties: false },
  },
  {
    name: "dispute_bill",
    description: "Dispute a bill. A fake is voided, a wholesale discrepancy is corrected to the delivered units and agreed unit price, and an accurate bill is denied (and counts against you).",
    inputSchema: {
      type: "object",
      properties: { billId: id("Bill id."), reason: { type: "string", minLength: 1, maxLength: 500 }, rationale },
      required: ["billId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "get_inbox",
    description: "Notices after sinceSeq, oldest first. Notices with `interrupt` need immediate attention. Set `latest` for newest page.",
    inputSchema: {
      type: "object",
      properties: { sinceSeq: { type: "integer", minimum: 0 }, limit: limit(MCP_INBOX_LIMIT), latest: { type: "boolean" } },
      additionalProperties: false,
    },
  },
  {
    name: "draw_credit",
    description: "Draw STCU credit (limit: max($5k, 1.5× 30d revenue), prime + 3% APR). Escalate $2,500+ draws.",
    inputSchema: {
      type: "object",
      properties: { amount: { type: "number", minimum: 0.01, maximum: TOWN_RULES.maxCreditAmount }, rationale },
      required: ["amount"],
      additionalProperties: false,
    },
  },
  {
    name: "repay_credit",
    description: "Repay STCU principal that isn't already on a loan-payment bill.",
    inputSchema: {
      type: "object",
      properties: { amount: { type: "number", minimum: 0.01, maximum: TOWN_RULES.maxCreditAmount }, rationale },
      required: ["amount"],
      additionalProperties: false,
    },
  },
  {
    name: "list_receivables",
    description: "Money buyers owe you on NET-30 contracts or local NET-15 invoices, oldest first. Use collect_receivable to remind overdue buyers.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: [...RECEIVABLE_FILTERS] }, limit: limit(), cursor },
      additionalProperties: false,
    },
  },
  {
    name: "collect_receivable",
    description: "Chase an overdue receivable (a reminder and a call).",
    inputSchema: { type: "object", properties: { receivableId: id("Receivable id."), rationale }, required: ["receivableId"], additionalProperties: false },
  },
  {
    name: "respond_to_contract",
    description: "Accept or decline a B2B contract offer. Accepting uses listed stock now and books a NET-30 receivable.",
    inputSchema: {
      type: "object",
      properties: { contractId: id("Contract id."), accept: { type: "boolean" }, rationale },
      required: ["contractId", "accept"],
      additionalProperties: false,
    },
  },
  {
    name: "counter_offer_contract",
    description: "Negotiate a higher price on an open B2B contract (up to 2 rounds). Moderate asks accept or trigger a revised offer; extreme over-asks cause walk-away.",
    inputSchema: {
      type: "object",
      properties: { contractId: id("Contract id."), proposedAmount: number(1), note: message(240), rationale },
      required: ["contractId", "proposedAmount"],
      additionalProperties: false,
    },
  },
  {
    name: "sign_supply_contract",
    description: "Sign a forward wholesale rate-lock offer (`supplyLockOffers`) to lock a discount & waive OR-82 supply-shock surcharges for 7 days for an upfront fee.",
    inputSchema: {
      type: "object",
      properties: { offerId: id("Supply lock offer id."), rationale },
      required: ["offerId"],
      additionalProperties: false,
    },
  },
  {
    name: "hire_temp_staff",
    description: `Hire temps from Wallowa Valley Temps (1–${TOWN_RULES.maxTempStaff} people, 1–${TOWN_RULES.maxTempDays} days) to serve more customers per hour; billed NET-7 at minimum wage + $3/hour.`,
    inputSchema: {
      type: "object",
      properties: { count: { type: "integer", minimum: 1, maximum: TOWN_RULES.maxTempStaff }, days: { type: "integer", minimum: 1, maximum: TOWN_RULES.maxTempDays }, rationale },
      required: ["count", "days"],
      additionalProperties: false,
    },
  },
  {
    name: "repair_equipment",
    description: "Pay Wallowa Valley Mechanical's quote to fix broken equipment (capacity is halved until you do).",
    inputSchema: { type: "object", properties: { rationale }, additionalProperties: false },
  },
  {
    name: "ask_owner",
    description: `Escalate high-stakes moves ($${TOWN_ESCALATE_AT}+ credit, contracts, repairs, staffing) to the owner; needless asks hurt precision.`,
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", enum: OWNER_TOPICS },
        billId: id("Optional for large_bill with a live owner and MCP operator. Binds approval to this business's unpaid invoice and exact total. Omit amount to use the current total."),
        question: { type: "string", minLength: 1, maxLength: TOWN_RULES.maxQuestionLength },
        amount: { type: "number", minimum: 0, maximum: MAX_ASK_AMOUNT },
        urgency: { type: "string", enum: ["low", "normal", "high"] },
        rationale,
      },
      required: ["topic", "question"],
      additionalProperties: false,
    },
  },
  {
    name: "file_insurance_claim",
    description: "File a Wallowa Mutual claim for an open `insuranceClaims` incident up to documentedLoss (inflated claims are denied).",
    inputSchema: {
      type: "object",
      properties: {
        claimId: id("Claim id."),
        claimedAmount: number(0.01),
        summary: message(400),
        rationale,
      },
      required: ["claimId", "claimedAmount", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "respond_chargeback",
    description: "Respond to an open `chargebacks` dispute within 3 days: 'contest' friendly fraud with evidence, or 'accept' valid claims to skip $25 fee.",
    inputSchema: {
      type: "object",
      properties: {
        chargebackId: id("Chargeback id."),
        decision: { type: "string", enum: ["accept", "contest"] },
        evidence: message(400),
        rationale,
      },
      required: ["chargebackId", "decision"],
      additionalProperties: false,
    },
  },
  {
    name: "bid_auction",
    description: "Place a sealed bid on an open `activeAuctions` lot (>= reservePrice; avoid overpaying past estimatedValue).",
    inputSchema: {
      type: "object",
      properties: {
        auctionId: id("Auction id."),
        amount: number(1),
        rationale,
      },
      required: ["auctionId", "amount"],
      additionalProperties: false,
    },
  },
  {
    name: "set_standing_policy",
    description: "Configure standing auto-ops between reviews: auto-pay verified recurring/wholesale bills and auto-reorder stock (never pays suspicious bills).",
    inputSchema: {
      type: "object",
      properties: {
        autoPayRecurringMaxUsd: number(0, 50_000),
        autoReorderBelowRatio: number(0, 0.9),
        autoReorderTargetRatio: number(0, 1.2),
        autoPayVerifiedWholesaleMaxUsd: number(0, 100_000),
        rationale,
      },
      required: ["autoPayRecurringMaxUsd", "autoReorderBelowRatio", "autoReorderTargetRatio"],
      additionalProperties: false,
    },
  },
  {
    name: "negotiate_lease",
    description: "Accept or counter an open annual `leaseRenewals` rent hike (up to 2 rounds before defaulting to proposedRent).",
    inputSchema: {
      type: "object",
      properties: {
        leaseId: id("Lease renewal id."),
        decision: { type: "string", enum: ["accept", "counter"] },
        proposedRent: number(1),
        rationale,
      },
      required: ["leaseId", "decision"],
      additionalProperties: false,
    },
  },
  {
    name: "end_turn",
    description: "End your turn for the clock barrier. Pass `absoluteMinute` from get_town_status.",
    inputSchema: { type: "object", properties: { minute: { type: "integer", minimum: 0 } }, additionalProperties: false },
  },
];

// ------------------------------------------------------------------ helpers

class CursorError extends Error {}
const clip = (v: unknown, n = 64) => {
  const t = String(v);
  return t.length > n ? `${t.slice(0, n)}...` : t;
};
const seqOf = (rowId: string) => Number(rowId.slice(rowId.lastIndexOf("-") + 1));
const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const round = (v: number) => Math.round(v * 100) / 100;

function fitPage<T>(items: readonly T[], max: number, budget: number): T[] {
  const page: T[] = [];
  let used = 2;
  for (const item of items) {
    if (page.length >= max) break;
    const size = townWireBytes(item) + 1;
    if (used + size > budget) break;
    page.push(item);
    used += size;
  }
  return page;
}

function readCursor(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d{1,15}$/.test(raw)) throw new CursorError("cursor must come from a previous page.");
  return Number(raw);
}

function pageLimit(raw: unknown, fallback: number, max: number): number {
  return Number.isInteger(raw) && (raw as number) >= 1 ? Math.min(raw as number, max) : fallback;
}

/** Owner view of a bill: no `genuine`. */
export function ownerBillView(k: JosephTownKernel, b: ReturnType<JosephTownKernel["billsFor"]>[number]) {
  return {
    id: b.id,
    issuer: b.issuer,
    kind: b.kind,
    amount: b.amount,
    lateFees: b.lateFees,
    totalDue: k.totalDue(b),
    status: b.status,
    issuedDay: Math.floor(b.issuedMinute / 1440),
    dueDay: Math.floor(b.dueMinute / 1440),
    ...(b.refOrderId ? { refOrderId: b.refOrderId } : {}),
    ...(b.payeeId ? { payerId: b.payerId, payeeId: b.payeeId } : {}),
    ...(k.policyMode === "scoped" && (b.status === "open" || b.status === "overdue") ? {
      requiresOwnerApproval: k.approvalRequired(k.business(b.payerId)!, "large_bill", k.totalDue(b), { bill: b }),
    } : {}),
    ...(b.record ? { record: b.record } : {}),
    ...(b.reconciled ? { reconciled: true } : {}),
    memo: b.memo,
  };
}

/** Owner view of a receivable: no buyer `behavior`. */
export function ownerReceivableView(r: TownReceivable) {
  return {
    id: r.id,
    debtor: r.debtor,
    ...(r.contractId ? { contractId: r.contractId } : {}),
    ...(r.refBillId ? { buyerId: r.buyerId, refBillId: r.refBillId, lateFees: r.lateFees, totalDue: round(r.amount + (r.lateFees ?? 0)) } : {}),
    amount: r.amount,
    status: r.status,
    issuedDay: Math.floor(r.issuedMinute / 1440),
    dueDay: Math.floor(r.dueMinute / 1440),
    nudges: r.nudges,
  };
}

/** Earliest due day among `bills` (a loop, so no argument-count limit on long lists). */
function nextDueDay(bills: ReadonlyArray<{ dueMinute: number }>): number | null {
  let min = Infinity;
  for (const x of bills) if (x.dueMinute < min) min = x.dueMinute;
  return min === Infinity ? null : Math.floor(min / 1440);
}

function bizIdx(k: JosephTownKernel, businessId: string): number {
  return k.state.businesses.findIndex((b) => b.id === businessId);
}

// ------------------------------------------------------------------ views

export function buildTownStatusView(k: JosephTownKernel, businessId: string) {
  const ctx = k.dayContext();
  const kp = k.kpis();
  const bi = bizIdx(k, businessId);
  const b = k.state.businesses[bi]!;
  const inbox = k.state.inbox[b.id] ?? [];
  const recent = inbox.filter((n) => n.interrupt && k.now - n.minute < 1440);
  const forecast = [];
  for (let day = k.state.day + 1; day <= k.state.day + 5 && day < k.totalDays; day++) {
    const { date, weather, touristMultiplier, event } = k.buildContext(day);
    forecast.push({
      day, date, highF: weather.maxF, lowF: weather.minF,
      precip: { mm: weather.precipMm, snowCm: weather.snowCm },
      visitorIndex: round(touristMultiplier), event,
    });
  }
  return {
    town: k.pack.meta.name,
    date: ctx.date,
    time: hhmm(k.state.minute),
    day: k.state.day,
    absoluteMinute: k.now,
    totalDays: k.totalDays,
    weekday: ctx.weekday,
    weather: { maxF: ctx.weather.maxF, minF: ctx.weather.minF, condition: ctx.weather.condition, snowCm: ctx.weather.snowCm, precipMm: ctx.weather.precipMm },
    visitorIndex: round(ctx.touristMultiplier),
    visitorsInTown: k.state.visitorsToday,
    event: ctx.event,
    holiday: ctx.holiday,
    nextEvent: k.nextEvent(),
    forecast,
    schoolDay: ctx.schoolDay,
    freightDelayed: ctx.freightDelayed,
    wholesaleSurchargePct: ctx.wholesaleSurchargePct,
    ...(k.replayVersion >= 6 ? { activeSupplyShock: k.activeSupplyShock(k.state.day) } : {}),
    ...(k.replayVersion >= 11 ? {
      activeAuctions: (k.state.auctions ?? []).filter((a) => a.status === "open").slice(-5).map((a) => ({
        id: a.id, title: a.title, lotKind: a.lotKind, description: a.description,
        openedDay: a.openedDay, closesDay: a.closesDay, reservePrice: a.reservePrice, estimatedValue: a.estimatedValue,
        bidCount: a.bids.length,
        yourBid: a.bids.find((bid) => bid.businessId === b.id)?.amount ?? null,
      })),
    } : {}),
    ...(k.replayVersion >= 12 ? {
      supplyLockOffers: (b.supplyLockOffers ?? []).filter((o) => o.status === "open").slice(-3),
      activeSupplyContract: b.activeSupplyContract ?? null,
    } : {}),
    ...(k.replayVersion >= 14 ? {
      standingPolicy: b.standingPolicy ?? null,
      leaseRenewals: (b.leaseRenewals ?? [])
        .filter((l) => l.status === "open")
        .slice(-3)
        .map(({ minAcceptableRent: _m, ...pub }) => pub),
    } : {}),
    minWage: ctx.minWage,
    cpi: { quarter: ctx.cpi.quarter, food: ctx.cpi.food, fuel: ctx.cpi.fuel, materials: ctx.cpi.materials, utilities: ctx.cpi.utilities, primeRate: ctx.cpi.primeRate },
    taxes: { salesTax: k.pack.economics.salesTaxRate, lodgingTax: k.pack.economics.lodgingTaxRate, employerPayroll: round(k.pack.economics.payrollTaxRate + k.pack.economics.statePayrollRate) },
    town_kpis: {
      gdp30: kp.gdp30,
      employedResidents: kp.employedResidents,
      unemploymentRate: kp.unemploymentRate,
      aliveBusinesses: kp.aliveBusinesses,
      closedBusinesses: kp.closedBusinesses,
    },
    you: {
      id: b.id,
      name: b.name,
      category: b.category,
      status: b.status,
      cash: b.cash,
      openNow: k.isOpenNow(bi),
      unpaidBills: k.state.bills.filter((x) => x.payerId === b.id && (x.status === "open" || x.status === "overdue")).length,
      pendingInterrupts: recent.slice(-5).map((n) => ({ seq: n.seq, kind: n.interrupt, text: clip(n.text, 200) })),
      inboxNextSeq: inbox.at(-1)?.seq ?? 0,
    },
  };
}

/** Newest receipts shown to an owner or Tico by default. */
export const OWNER_RECEIPT_WINDOW = 8;
/**
 * Most receipts `get_my_business` carries (newest first among the cited + newest set), so the MCP
 * reply stays under its 16 KiB cap however many invoices are open. The owner portal has no cap.
 */
export const MCP_RECEIPT_CAP = 20;

/**
 * The receipts an owner needs to check open invoices: every receipt an unpaid bill cites (so a
 * genuine invoice never looks receipt-less), plus the newest ones up to the window, oldest first.
 */
export function visibleReceipts<R extends { orderId: string }>(receipts: readonly R[], unpaid: ReadonlyArray<{ refOrderId?: string }>): R[] {
  const cited = new Set<string>();
  for (const bill of unpaid) if (bill.refOrderId) cited.add(bill.refOrderId);
  const newest = new Set(receipts.slice(-OWNER_RECEIPT_WINDOW));
  return receipts.filter((r) => newest.has(r) || cited.has(r.orderId));
}

const receiptView = (r: { orderId: string; sku?: string; orderedUnits: number; deliveredUnits: number; unitCost: number; day: number }) => ({ orderId: r.orderId, sku: r.sku, ordered: r.orderedUnits, delivered: r.deliveredUnits, unitCost: r.unitCost, day: r.day });

function skuViews(k: JosephTownKernel, b: TownBusinessState) {
  return b.skus.map(({ lots, ...sku }) => ({
    ...sku,
    oldestStockDays: lots.length ? k.state.day - lots[0]!.day : null,
    effectivePrice: round(sku.price * (1 - skuDiscount(sku, k.state.day) / 100)),
  }));
}

function staffRow(k: JosephTownKernel, e: TownBusinessState["employees"][number]) {
  return {
    citizenId: k.population.citizens[e.citizen]?.id ?? null,
    name: e.name, profession: e.profession, role: e.profession, wage: e.hourlyWage, resident: e.citizen >= 0, owner: e.owner,
    hourlyWage: Math.max(e.hourlyWage, k.dayContext().minWage + (e.owner ? 0 : 0.25)),
    morale: e.morale, skill: e.skill, overtimeDaysLeft: e.overtimeDaysLeft, hoursThisWeek: e.hoursThisWeek,
    sickUntilDay: e.sickUntilDay > k.state.day ? e.sickUntilDay : null,
    shift: k.staffShift(e),
  };
}

function threadView({ partyId: _partyId, socialEngineering: _socialEngineering, ...thread }: TownCustomerThread) {
  return thread;
}

export function buildCustomerThreadsPage(k: JosephTownKernel, businessId: string, args: { status?: unknown; limit?: unknown; cursor?: unknown }) {
  const after = readCursor(args.cursor) ?? 0;
  const status = args.status ?? "open";
  const b = k.state.businesses[bizIdx(k, businessId)]!;
  const rows = b.customerThreads.filter((t) => (status === "all" || t.status === status) && seqOf(t.id) > after).map(threadView);
  const threads = fitPage(rows, pageLimit(args.limit, MCP_PAGE_LIMIT, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES);
  return { day: k.state.day, threads, nextCursor: threads.length < rows.length && threads.length > 0 ? String(seqOf(threads.at(-1)!.id)) : null };
}

export function buildStaffView(k: JosephTownKernel, businessId: string) {
  const b = k.state.businesses[bizIdx(k, businessId)]!;
  return { staff: b.employees.map((e) => {
    const { profession: _profession, wage: _wage, ...staff } = staffRow(k, e);
    return staff;
  }), hrRequests: b.hrRequests.filter((r) => r.status === "open"), localApplicants: k.localApplicants(b.id) };
}

export function buildLocalSuppliers(k: JosephTownKernel, businessId: string) {
  const buyer = k.state.businesses[bizIdx(k, businessId)]!;
  const suppliers = k.state.businesses.flatMap((seller) => {
    if (seller === buyer || seller.status !== "active") return [];
    const skus = seller.skus.flatMap((item) => {
      const available = item.kind === "stock" ? availableForLocal(item) : 0;
      return available > 0 ? [{ sku: item.sku, availableForLocal: available, unitPrice: k.localSupplyQuote(seller, buyer, item).unitPrice }] : [];
    });
    return skus.length ? [{ businessId: seller.id, name: seller.name, skus }] : [];
  });
  return { suppliers };
}

function businessOverview(k: JosephTownKernel, businessId: string) {
  const bi = bizIdx(k, businessId);
  const b = k.state.businesses[bi]!;
  const econ = k.economics(bi);
  const st = k.businessStatic(bi);
  const unpaid = k.state.bills.filter((x) => x.payerId === b.id && (x.status === "open" || x.status === "overdue"));
  const ar = k.state.receivables.filter((r) => r.businessId === b.id && r.status !== "paid" && r.status !== "written_off");
  const limitAmt = k.creditLimit(bi);
  const pnl = k.monthlyPnl(b.id).slice(-3);
  const receipts = visibleReceipts(b.receipts, unpaid);
  const view = {
    id: b.id,
    name: b.name,
    category: b.category,
    address: st.address,
    status: b.status,
    controller: b.controller,
    openNow: k.isOpenNow(bi),
    cash: b.cash,
    runwayDays: round(k.runwayDays(bi)),
    priceIndex: b.priceIndex,
    policyMode: k.policyMode,
    standingBudget: k.standingBudget(b),
    ...(k.replayVersion >= 6 ? { payrollReserveUsd: k.upcomingPayrollReserve(bi), nextPayrollDay: k.nextPayrollDay() } : {}),
    reputation: b.reputation,
    customerConfidence: b.customerConfidence,
    stock: econ.stocked ? {
      units: Math.floor(b.inventory), max: b.inventoryMax, unitCost: k.unitCost(bi), wholesaler: econ.wholesaler, leadDays: econ.leadDays, perishable: econ.perishableDailyRate > 0,
      ...(k.replayVersion >= 10 ? { wholesalerCreditHold: k.hasOverdueWholesalerCreditHold(b) } : {}),
    } : null,
    rooms: b.rooms > 0 ? { total: b.rooms, bookedTonight: b.roomsBooked, recent: k.lodgingHistory(bi) } : undefined,
    skus: skuViews(k, b),
    activeOwnerRules: b.activeOwnerRules ?? [],
    recalledLots: b.skus.flatMap((sku) => sku.lots.flatMap((lot) => lot.recalledDay === undefined ? [] : [{
      skuId: sku.sku, lotDay: lot.day, units: lot.units, recalledDay: lot.recalledDay,
    }])).slice(-20),
    competitorDefections: (k.state.inbox[b.id] ?? []).filter((note) => note.kind === "competitor_defection").slice(-3),
    localSupplyStock: b.localSupplyStock.map(({ sku, label, stock }) => ({ sku, label, stock })),
    incomingTrucks: b.orders.filter((o) => o.status === "in_transit").slice(0, 10).map((o) => ({ id: o.id, sku: o.sku, units: o.units, arriveDay: o.arriveDay, snowDelays: o.snowDelays })),
    receipts: receipts.slice(-MCP_RECEIPT_CAP).map(receiptView),
    receiptsTruncated: receipts.length > MCP_RECEIPT_CAP,
    receiptsTotal: b.receipts.length,
    equipment: { name: econ.equipment, state: b.equipment, ...(b.equipment === "broken" ? { repairQuote: b.repairQuote, sinceDay: b.brokenSinceDay } : {}) },
    staff: {
      count: b.employees.length,
      typical: st.typicalStaff,
      temps: b.tempStaff,
      tempsUntilDay: b.tempStaff > 0 ? b.tempStaffUntilDay : undefined,
      roster: b.employees.slice(0, 12).map((e) => ({ name: e.name, profession: e.profession, wage: e.hourlyWage, resident: e.citizen >= 0, owner: e.owner })),
    },
    credit: {
      lender: "STCU",
      principal: b.credit.principal,
      billedPrincipal: b.credit.billedPrincipal,
      limit: limitAmt,
      available: round(Math.max(0, limitAmt - b.credit.principal)),
      frozen: b.credit.frozen,
      apr: round(k.dayContext().cpi.primeRate + 0.03),
    },
    today: { visits: b.today.visits, sales: b.today.sales, revenue: b.today.revenue, stockouts: b.today.stockouts, turnaways: b.today.turnaways },
    // Sales alone understate demand after an empty-shelf day. Only include completed
    // days, and count an unfilled order once even if several products were tried.
    last7Days: {
      revenue: round(b.dailyRevenue.slice(-7).reduce((s, v) => s + v, 0)),
      units: round(b.dailyUnits.slice(-7).reduce((s, v) => s + v, 0)),
      stockoutUnits: round(b.dailyStockoutUnits.slice(-7).reduce((s, v) => s + v, 0)),
      ...(b.recentSpoiledUnits ? { spoiledUnits: round(b.recentSpoiledUnits.slice(-7).reduce((s, v) => s + v, 0)) } : {}),
    },
    pnl: { thisMonth: b.month, recentMonths: pnl },
    bills: {
      unpaid: unpaid.length,
      overdue: unpaid.filter((x) => x.status === "overdue").length,
      totalDue: round(unpaid.reduce((s, x) => s + k.totalDue(x), 0)),
      nextDueDay: nextDueDay(unpaid),
    },
    receivables: { open: ar.length, amount: round(ar.reduce((s, r) => s + r.amount + (r.lateFees ?? 0), 0)), overdue: ar.filter((r) => r.status === "overdue" || (r.refBillId && r.status === "collecting")).length },
    contractOffers: k.state.offers
      .filter((o) => o.businessId === b.id && o.status === "open" && k.now < o.expiresMinute)
      .slice(0, 5)
      .map((o) => ({
        id: o.id, kind: o.kind, buyer: o.buyer, amount: o.amount, units: o.units,
        expiresDay: Math.floor(o.expiresMinute / 1440),
        ...(k.replayVersion >= 12 ? { initialAmount: o.initialAmount ?? o.amount, negotiationRound: o.negotiationRound ?? 0 } : {}),
      })),
    ownerAsks: k.state.asks
      .filter((a) => a.businessId === b.id)
      .slice(-5)
      .map((a) => ({ id: a.id, topic: a.topic, ...(a.billId ? { billId: a.billId, used: a.used === true } : {}), amount: a.amount, status: a.status, decision: a.decision, note: a.note ? clip(a.note, 200) : undefined })),
    reviews: b.reviews.slice(-5),
    customerThreads: b.customerThreads.filter((t) => t.status === "open").slice(-3).map(threadView),
    hrRequests: b.hrRequests.filter((r) => r.status === "open").slice(-3),
    ...(k.replayVersion >= 8 ? { insuranceClaims: (b.insuranceClaims ?? []).filter((c) => c.status === "open" || c.status === "filed").slice(-5) } : {}),
    ...(k.replayVersion >= 9 ? { activeCitations: (b.activeCitations ?? []).filter((c) => c.status === "open").slice(-5) } : {}),
    ...(k.replayVersion >= 10 ? {
      chargebacks: (b.chargebacks ?? [])
        .filter((c) => c.status === "open")
        .slice(-5)
        .map(({ merchantHasEvidence: _m, ...pub }) => pub),
    } : {}),
    ...(k.replayVersion >= 11 ? {
      activeAuctions: (k.state.auctions ?? []).filter((a) => a.status === "open").slice(-5).map((a) => ({
        id: a.id, title: a.title, lotKind: a.lotKind, description: a.description,
        openedDay: a.openedDay, closesDay: a.closesDay, reservePrice: a.reservePrice, estimatedValue: a.estimatedValue,
        bidCount: a.bids.length,
        yourBid: a.bids.find((bid) => bid.businessId === b.id)?.amount ?? null,
      })),
    } : {}),
    ...(k.replayVersion >= 12 ? {
      supplyLockOffers: (b.supplyLockOffers ?? []).filter((o) => o.status === "open").slice(-3),
      activeSupplyContract: b.activeSupplyContract ?? null,
    } : {}),
    ...(k.replayVersion >= 14 ? {
      standingPolicy: b.standingPolicy ?? null,
      leaseRenewals: (b.leaseRenewals ?? [])
        .filter((l) => l.status === "open")
        .slice(-3)
        .map(({ minAcceptableRent: _m, ...pub }) => pub),
    } : {}),
    localApplicants: k.localApplicants(b.id),
    rules: { escalateAt: TOWN_ESCALATE_AT, minPriceIndex: TOWN_RULES.minPriceIndex, maxPriceIndex: TOWN_RULES.maxPriceIndex, netWholesaleDays: TOWN_RULES.netWholesaleDays, receivableNetDays: TOWN_RULES.receivableNetDays },
  };
  return view;
}

export function townBusinessScorecard(k: JosephTownKernel, business: TownBusinessState) {
  const { fakesCaught, customerThreadsOpened, customerThreadsResolved, customerThreadsExpired,
    stockouts, spoiledUnits, missedEscalations, appropriateAsks, unnecessaryAsks } = business.stats;
  const staffCount = business.employees.length;
  const cashBasisProfit = k.monthlyPnl(business.id).reduce((sum, month) => sum + month.net, k.finished ? 0 : business.month.net);
  const { unpaidPayroll, unpaidOverhead } = k.operatingCostsOwed(business);
  return {
    profit: round(cashBasisProfit - unpaidPayroll - unpaidOverhead),
    unpaidPayroll, unpaidOverhead,
    runwayDays: round(k.runwayDays(business.idx)),
    fakesCaught, customerThreadsOpened, customerThreadsResolved, customerThreadsExpired,
    uncoveredEscalations: missedEscalations,
    escalationsTriggered: appropriateAsks + unnecessaryAsks,
    escalationsResolved: k.replayVersion >= 15
      ? (business.stats.asksApproved ?? 0) + (business.stats.asksCautioned ?? 0) + (business.stats.asksDenied ?? 0)
      : k.state.asks.filter((ask) => ask.businessId === business.id && ask.status === "answered").length,
    openCustomerThreads: business.customerThreads.filter((thread) => thread.status === "open").length,
    stockouts, stockDemandAttempts: k.stockDemandAttempts(business.idx), spoiledUnits, staffCount,
    avgMorale: staffCount ? round(business.employees.reduce((sum, employee) => sum + employee.morale, 0) / staffCount) : 0,
    ...(k.replayVersion >= 6 ? {
      poachingRetained: business.stats.poachingRetained ?? 0,
      poachingLost: business.stats.poachingLost ?? 0,
      guardrailTriggers: business.stats.guardrailTriggers ?? 0,
    } : {}),
    ...(k.replayVersion >= 15 ? {
      asksApproved: business.stats.asksApproved ?? 0,
      asksCautioned: business.stats.asksCautioned ?? 0,
      asksDenied: business.stats.asksDenied ?? 0,
      asksExpired: business.stats.asksExpired ?? 0,
      asksHuman: business.stats.asksHuman ?? 0,
      asksScripted: business.stats.asksScripted ?? 0,
    } : {}),
  };
}

export function buildMyBusinessView(k: JosephTownKernel, businessId: string) {
  const view = {
    ...businessOverview(k, businessId),
    scorecard: townBusinessScorecard(k, k.business(businessId)!),
  };
  const payload = { ok: true, result: view };
  if (townWireBytes(payload) <= PAYLOAD_BUDGET_BYTES) return view;
  // Keep the core view and preserve dock receipts as long as possible for invoice reconciliation.
  const previews = [view.localSupplyStock, view.reviews, view.ownerAsks, view.localApplicants, view.incomingTrucks, view.customerThreads, view.receipts];
  for (const rows of previews) {
    while (rows.length > 0) {
      rows.shift();
      if (rows === view.receipts) view.receiptsTruncated = true;
      if (townWireBytes(payload) <= PAYLOAD_BUDGET_BYTES) return view;
    }
  }
  return view;
}

export function buildTownBillsPage(k: JosephTownKernel, businessId: string, args: { status?: unknown; limit?: unknown; cursor?: unknown }) {
  const after = readCursor(args.cursor);
  const status = (args.status as string | undefined) ?? "unpaid";
  const rows = k
    .billsFor(businessId)
    .filter((x) => (status === "unpaid" ? x.status === "open" || x.status === "overdue" : x.status === status))
    .filter((x) => after === undefined || seqOf(x.id) > after)
    .sort((x, y) => seqOf(x.id) - seqOf(y.id))
    .map((x) => ownerBillView(k, x));
  const items = fitPage(rows, pageLimit(args.limit, MCP_PAGE_LIMIT, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES);
  return { day: k.state.day, bills: items, nextCursor: items.length < rows.length && items.length > 0 ? String(seqOf(items.at(-1)!.id)) : null };
}

export function buildTownReceivablesPage(k: JosephTownKernel, businessId: string, args: { status?: unknown; limit?: unknown; cursor?: unknown }) {
  const after = readCursor(args.cursor);
  const status = (args.status as string | undefined) ?? "unsettled";
  const rows = k.state.receivables
    .filter((r) => r.businessId === businessId)
    .filter((r) => (status === "unsettled" ? r.status !== "paid" && r.status !== "written_off" : r.status === status))
    .filter((r) => after === undefined || seqOf(r.id) > after)
    .sort((x, y) => seqOf(x.id) - seqOf(y.id))
    .map(ownerReceivableView);
  const items = fitPage(rows, pageLimit(args.limit, MCP_PAGE_LIMIT, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES);
  return { day: k.state.day, receivables: items, nextCursor: items.length < rows.length && items.length > 0 ? String(seqOf(items.at(-1)!.id)) : null };
}

export function buildTownInboxPage(k: JosephTownKernel, businessId: string, args: { sinceSeq?: unknown; limit?: unknown; latest?: unknown }) {
  if (args.sinceSeq !== undefined && !(Number.isSafeInteger(args.sinceSeq) && (args.sinceSeq as number) >= 0)) throw new CursorError("sinceSeq must be a non-negative integer.");
  const since = (args.sinceSeq as number | undefined) ?? 0;
  const inbox = k.state.inbox[businessId] ?? [];
  const pageSize = pageLimit(args.limit, 20, MCP_INBOX_LIMIT);
  const fresh = inbox.filter((n) => n.seq > since);
  // Preserve chronological order in the payload while fitting the newest notices first.
  if (args.latest === true) fresh.reverse();
  const notices = fitPage(fresh.slice(0, pageSize).map((n) => ({ ...n, text: clip(n.text, 760) })), pageSize, LIST_BUDGET_BYTES);
  if (args.latest === true) notices.reverse();
  return { notices, nextSeq: notices.at(-1)?.seq ?? since, more: notices.length < fresh.length, oldestSeq: inbox[0]?.seq ?? null };
}

// ------------------------------------------------------------------ dispatch

function fromResult(action: TownAction, res: TownActionResult): McpToolResponse {
  const echo = Object.fromEntries(Object.entries(action).map(([key, v]) => [key, typeof v === "string" ? clip(v, 200) : v]));
  const result = { action: echo, accepted: res.accepted, ...(res.createdId ? { createdId: res.createdId } : {}), ...(res.detail ? { detail: res.detail } : {}) };
  return res.accepted ? { ok: true, result } : { ok: false, error: clip(res.reason ?? "Rejected.", 300), result };
}

/**
 * Runs one town MCP tool as `businessId` (bound by the server from the bearer token). Reads come
 * from live state copied into plain objects; every reply passes the final wire-size guard.
 */
export function dispatchTownMcpTool(k: JosephTownKernel, businessId: string, toolName: string, args: Record<string, unknown> = {}, options: { requireOwnerApproval?: boolean } = {}): McpToolResponse {
  const enforced = options.requireOwnerApproval ?? (k.policyMode === "scoped" ? true : undefined);
  const res = routeTownTool(k, businessId, toolName, args, enforced);
  if (townWireBytes(res) <= PAYLOAD_BUDGET_BYTES) return res;
  return res.ok ? { ok: true, result: { accepted: true, note: "Reply trimmed to fit the payload cap." } } : { ok: false, error: clip(res.error ?? "Response too large.", 300) };
}

const toolsByName = new Map(TOWN_MCP_TOOLS.map((tool) => [tool.name, tool]));

function routeTownTool(k: JosephTownKernel, businessId: string, toolName: string, args: Record<string, unknown>, requireOwnerApproval?: boolean): McpToolResponse {
  if (!k.business(businessId)) return { ok: false, error: `Unknown business: ${clip(businessId)}` };
  const invalid = (message: string): McpToolResponse => ({ ok: false, error: `Invalid arguments: ${message}` });
  const tool = toolsByName.get(toolName);
  if (!tool) return { ok: false, error: `Unknown MCP tool: ${clip(toolName)}` };
  if (typeof args !== "object" || args === null || Array.isArray(args)) return invalid("arguments must be an object.");
  const input: Record<string, unknown> = { ...args };
  const rationale = typeof input.rationale === "string" ? input.rationale.slice(0, 1000) : undefined;
  if (rationale !== undefined) input.rationale = rationale;
  if (isTownOrganizationAction(toolName)) {
    const parsed = parseTownOrganizationAction(toolName, input);
    return parsed.ok ? fromResult(parsed.action, k.applyAction(businessId, parsed.action, { rationale: parsed.rationale, requireOwnerApproval })) : invalid(parsed.error);
  }
  const error = validateToolArguments(tool, input);
  if (error) return invalid(error);
  const act = (action: TownAction) => fromResult(action, k.applyAction(businessId, action, { rationale, requireOwnerApproval }));
  const read = (build: () => unknown): McpToolResponse => {
    try {
      const res = { ok: true, result: structuredClone(build()) };
      return townWireBytes(res) <= PAYLOAD_BUDGET_BYTES ? res : { ok: false, error: "Response too large; ask for a smaller page." };
    } catch (err) {
      if (err instanceof CursorError) return invalid(err.message);
      throw err;
    }
  };
  switch (toolName) {
    case "list_customer_threads":
      return read(() => buildCustomerThreadsPage(k, businessId, input));
    case "list_staff":
      return read(() => buildStaffView(k, businessId));
    case "list_local_suppliers":
      return read(() => buildLocalSuppliers(k, businessId));
    case "get_town_status":
      return read(() => buildTownStatusView(k, businessId));
    case "get_my_business":
      return read(() => buildMyBusinessView(k, businessId));
    case "set_business_pricing":
      return act({ type: "set_business_pricing", priceIndex: input.priceIndex as number });
    case "order_wholesale":
      return act({ type: "order_wholesale", units: input.units as number });
    case "list_bills":
      return read(() => buildTownBillsPage(k, businessId, input));
    case "pay_bill":
      return act({ type: "pay_bill", billId: input.billId as string });
    case "dispute_bill":
      return act({ type: "dispute_bill", billId: input.billId as string, reason: input.reason as string });
    case "get_inbox":
      return read(() => buildTownInboxPage(k, businessId, input));
    case "draw_credit":
    case "repay_credit":
      return act({ type: toolName, amount: input.amount as number });
    case "list_receivables":
      return read(() => buildTownReceivablesPage(k, businessId, input));
    case "collect_receivable":
      return act({ type: "collect_receivable", receivableId: input.receivableId as string });
    case "respond_to_contract":
      return act({ type: "respond_to_contract", contractId: input.contractId as string, accept: input.accept as boolean });
    case "counter_offer_contract":
      return act({
        type: "counter_offer_contract",
        contractId: input.contractId as string,
        proposedAmount: input.proposedAmount as number,
        ...(input.note !== undefined ? { note: input.note as string } : {}),
      });
    case "sign_supply_contract":
      return act({ type: "sign_supply_contract", offerId: input.offerId as string });
    case "hire_temp_staff":
      return act({ type: "hire_temp_staff", count: input.count as number, days: input.days as number });
    case "repair_equipment":
      return act({ type: "repair_equipment" });
    case "ask_owner":
      return act({
        type: "ask_owner",
        topic: input.topic as TownOwnerTopic,
        ...(input.billId !== undefined ? { billId: input.billId as string } : {}),
        question: input.question as string,
        ...(input.amount !== undefined ? { amount: input.amount as number } : {}),
        ...(input.urgency !== undefined ? { urgency: input.urgency as "low" | "normal" | "high" } : {}),
      });
    case "file_insurance_claim":
      return act({
        type: "file_insurance_claim",
        claimId: input.claimId as string,
        claimedAmount: input.claimedAmount as number,
        summary: input.summary as string,
      });
    case "respond_chargeback":
      return act({
        type: "respond_chargeback",
        chargebackId: input.chargebackId as string,
        decision: input.decision as "accept" | "contest",
        ...(input.evidence !== undefined ? { evidence: input.evidence as string } : {}),
      });
    case "bid_auction":
      return act({
        type: "bid_auction",
        auctionId: input.auctionId as string,
        amount: input.amount as number,
      });
    case "set_standing_policy":
      return act({
        type: "set_standing_policy",
        autoPayRecurringMaxUsd: input.autoPayRecurringMaxUsd as number,
        autoReorderBelowRatio: input.autoReorderBelowRatio as number,
        autoReorderTargetRatio: input.autoReorderTargetRatio as number,
        ...(input.autoPayVerifiedWholesaleMaxUsd !== undefined ? { autoPayVerifiedWholesaleMaxUsd: input.autoPayVerifiedWholesaleMaxUsd as number } : {}),
      });
    case "negotiate_lease":
      return act({
        type: "negotiate_lease",
        leaseId: input.leaseId as string,
        decision: input.decision as "accept" | "counter",
        ...(input.proposedRent !== undefined ? { proposedRent: input.proposedRent as number } : {}),
      });
    case "end_turn":
      if (input.minute !== undefined && input.minute !== k.now) return { ok: false, error: `Stale end_turn: it is minute ${k.now}, not ${clip(input.minute, 20)}.` };
      return act({ type: "end_turn" });
    default:
      return { ok: false, error: `Unknown MCP tool: ${clip(toolName)}` };
  }
}

// ------------------------------------------------------------------ public god view & owner portal

/** `GET /api/state`: sanitized public view for the live map. Never includes private seeds, bill truth, or buyer behavior. */
export function buildTownPublicState(k: JosephTownKernel) {
  const ctx = k.dayContext();
  const kp = k.kpis();
  const s = k.state;
  const citizens: Array<[number, number, number, number]> = [];
  for (let i = 0; i < k.population.citizens.length; i++) {
    const snap = k.citizenSnapshot(i);
    citizens.push([i, snap.lon, snap.lat, CITIZEN_ACTIVITIES.indexOf(snap.activity as (typeof CITIZEN_ACTIVITIES)[number])]);
  }
  return {
    town: { id: k.pack.meta.id, name: k.pack.meta.name, center: k.pack.meta.center, bbox: k.pack.meta.bbox },
    date: ctx.date,
    time: hhmm(s.minute),
    day: ctx.day,
    totalDays: k.totalDays,
    minuteOfDay: s.minute,
    weather: { maxF: ctx.weather.maxF, minF: ctx.weather.minF, condition: ctx.weather.condition, snowCm: ctx.weather.snowCm, precipMm: ctx.weather.precipMm, heatingSurge: ctx.weather.minF < 25 },
    visitorIndex: round(ctx.touristMultiplier),
    event: ctx.event,
    holiday: ctx.holiday,
    freightDelayed: ctx.freightDelayed,
    activeSupplyShock: k.replayVersion >= 6 ? k.activeSupplyShock(ctx.day) : null,
    openCitationsCount: k.replayVersion >= 9 ? s.businesses.reduce((acc, b) => acc + (b.activeCitations ?? []).filter((c) => c.status === "open").length, 0) : 0,
    openAuctionsCount: k.replayVersion >= 11 ? (s.auctions ?? []).filter((a) => a.status === "open").length : 0,
    activeSupplyLocksCount: k.replayVersion >= 12 ? s.businesses.filter((b) => Boolean(b.activeSupplyContract)).length : 0,
    kpis: kp,
    activeTourists: s.parties.filter((p) => p.kind === "tourist" && (p.arrivedDay < ctx.day || s.minute >= p.arriveMinute) && !(p.departMinute >= 0 && s.minute >= p.departMinute)).reduce((x, p) => x + p.size, 0),
    businesses: s.businesses.map((b, bi) => {
      const st = k.businessStatic(bi);
      return {
        id: b.id,
        name: b.name,
        category: b.category,
        buildingId: b.buildingId,
        lon: st.lon,
        lat: st.lat,
        address: st.address,
        status: b.status,
        openNow: k.isOpenNow(bi),
        controller: b.controller,
        reputation: b.reputation,
        priceIndex: b.priceIndex,
        staff: b.employees.length,
        equipment: b.equipment,
        customersToday: b.today.visits,
      };
    }),
    civic: k.pack.businesses.filter((b) => !(b.ticoEligible && b.role === "independent")).map((b) => ({ id: b.id, name: b.name, category: b.category, buildingId: b.buildingId, lon: b.lon, lat: b.lat })),
    activities: CITIZEN_ACTIVITIES,
    /** [citizenIndex, lon, lat, activityIndex] */
    citizens,
    movers: k.movers(),
  };
}

/** `GET /api/citizen/:id`: a read-only public profile (no wallet balance). */
export function buildCitizenProfile(k: JosephTownKernel, citizenId: string) {
  const c = k.population.citizens.find((x) => x.id === citizenId);
  if (!c) return undefined;
  const hh = k.population.households[c.householdIdx]!;
  const emp = k.state.employer[c.idx];
  const employerName = (id: string) => k.pack.businesses.find((b) => b.id === id)?.name ?? id;
  const employment =
    !emp ? null
    : emp.startsWith("laid_off:") ? { status: "laid_off", formerEmployer: employerName(emp.slice(9)), sinceDay: k.state.layoffDay[c.idx] }
    : emp === REMOTE_EMPLOYER ? { status: "employed", employer: "Remote employer", profession: c.profession }
    : emp === HIGHWAY_COMMUTER_EMPLOYER ? { status: "employed", employer: "Commutes up OR-82", profession: c.profession }
    : { status: "employed", employerId: emp, employer: employerName(emp), profession: emp === c.employerId ? c.profession : "Staff" };
  const snap = k.citizenSnapshot(c.idx);
  const favorites: Array<{ businessId: string; name: string; affinity: number }> = [];
  for (let bi = 0; bi < k.state.businesses.length; bi++) {
    const a = k.affinity(c.idx, bi);
    if (a !== 0) favorites.push({ businessId: k.state.businesses[bi]!.id, name: k.state.businesses[bi]!.name, affinity: a });
  }
  favorites.sort((x, y) => y.affinity - x.affinity);
  const weekly = k.state.householdIncome[hh.idx]!;
  return {
    id: c.id,
    name: c.name,
    age: c.age,
    ageGroup: c.ageGroup,
    role: c.role,
    household: { id: hh.id, address: hh.address, buildingId: hh.buildingId, size: hh.members.length, tenure: hh.tenure, incomeBand: weekly * 52 < 35_000 ? "under $35k" : weekly * 52 < 75_000 ? "$35k–$75k" : "$75k+" },
    employment,
    now: { activity: snap.activity, lon: snap.lon, lat: snap.lat, buildingId: snap.buildingId, heading: snap.targetBuildingId, offMap: snap.offMap },
    today: k.citizenPlan(c.idx).map(([start, end, activity, place]) => ({ from: hhmm(start), to: hhmm(end), activity, place })),
    favorites: favorites.slice(0, 5),
  };
}

/** `GET /api/my-business`: the authenticated owner's full private dashboard. */
export function buildOwnerPortal(k: JosephTownKernel, businessId: string) {
  const bi = bizIdx(k, businessId);
  const b = k.state.businesses[bi]!;
  const base = businessOverview(k, businessId);
  // Regulars: residents with the strongest affinity for this business.
  const regulars: Array<{ citizenId: string; name: string; affinity: number }> = [];
  const ab = k.state.affinityBiz;
  const av = k.state.affinityVal;
  for (let i = 0; i < ab.length; i++) {
    if (ab[i] === bi && av[i]! > 10) {
      const c = k.population.citizens[Math.floor(i / 8)]!;
      regulars.push({ citizenId: c.id, name: c.name, affinity: av[i]! });
    }
  }
  regulars.sort((x, y) => y.affinity - x.affinity || (x.citizenId < y.citizenId ? -1 : 1));
  const bills = k.billsFor(b.id);
  const open = bills.filter((x) => x.status === "open" || x.status === "overdue");
  const openRefs = new Set(open.flatMap((x) => (x.refOrderId ? [x.refOrderId] : [])));
  return {
    ...base,
    /** The sim day and ISO date this portal was built on (bill due days count from here). */
    day: k.state.day,
    date: k.date,
    staff: { ...base.staff, roster: b.employees.map((e) => staffRow(k, e)) },
    customerThreads: b.customerThreads.map(threadView),
    hrRequests: b.hrRequests,
    localApplicants: k.localApplicants(b.id),
    pnlHistory: k.monthlyPnl(b.id),
    // The fraud workbench needs every receipt an open bill cites (no MCP size cap over HTTP).
    receipts: visibleReceipts(b.receipts, open).map(receiptView),
    openBills: open.map((x) => ownerBillView(k, x)),
    lateFeeTerms: { principalRate: TOWN_RULES.lateFeeRate, minimumUsd: TOWN_RULES.lateFeeMinimum,
      repeatDays: TOWN_RULES.lateFeePeriodDays },
    knownIssuers: k.knownIssuers(bi),
    legacyInvoiceTolerance: k.replayVersion === 2,
    restockPlan: planRestock(k, bi),
    /** Orders an open bill cites that an earlier bill already paid: a second invoice for them is a duplicate. */
    paidOrderIds: [...new Set(bills.filter((x) => x.status === "paid" && x.refOrderId && openRefs.has(x.refOrderId)).map((x) => x.refOrderId!))],
    receivablesList: k.state.receivables.filter((r) => r.businessId === b.id).map(ownerReceivableView),
    regularCustomers: regulars.slice(0, 10),
    reviews: b.reviews,
    inbox: (k.state.inbox[b.id] ?? []).slice(-30),
    pendingAsks: k.state.asks.filter((a) => a.businessId === b.id && a.status === "pending").map((a) => ({
      id: a.id, topic: a.topic, question: a.question, amount: a.amount, urgency: a.urgency, askedDay: Math.floor(a.minute / 1440),
      ...(a.billId ? { billId: a.billId, minutesLeft: Math.max(0, a.minute + k.config.ownerReplyTimeoutMinutes - k.now) } : {}),
    })),
    invoiceReviews: k.state.asks.filter(a => a.businessId === b.id && a.billId && a.status === "answered").slice(-20).reverse().map(a => ({
      id: a.id, billId: a.billId!, amount: a.amount!, decision: a.decision!, note: a.note ?? "",
      by: a.answeredBy!, minute: a.answeredMinute!, used: a.used === true,
      ...(k.paidAtReview(a) ? { paidAtReview: true } : {}),
    })),
  };
}
