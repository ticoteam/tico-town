import type { McpToolDefinition, McpToolResponse } from "../mcp.js";
import { MCP_ENVELOPE_RESERVE_BYTES, MCP_INBOX_LIMIT, MCP_MAX_PAYLOAD_BYTES, MCP_PAGE_LIMIT } from "../market/marketMcp.js";
import { CITIZEN_ACTIVITIES, HIGHWAY_COMMUTER_EMPLOYER, REMOTE_EMPLOYER } from "./citizens.js";
import { TOWN_ESCALATE_AT, TOWN_RULES, type JosephTownKernel } from "./townKernel.js";
import type { TownAction, TownActionResult, TownBill, TownOwnerTopic, TownReceivable } from "./townTypes.js";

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

const rationale = { type: "string", maxLength: 1000, description: "Why (kept in the replay log)." };
const id = (description: string) => ({ type: "string", minLength: 1, maxLength: 64, description });
const limit = (max = MCP_PAGE_LIMIT) => ({ type: "integer", minimum: 1, maximum: max, description: `Page size (max ${max}).` });
const cursor = { type: "string", minLength: 1, maxLength: 32, description: "`nextCursor` from the previous page." };
const OWNER_TOPICS: TownOwnerTopic[] = ["credit_draw", "large_bill", "contract", "equipment", "staffing", "pricing", "other"];
const BILL_FILTERS = ["unpaid", "open", "overdue", "paid", "written_off"] as const;
const RECEIVABLE_FILTERS = ["unsettled", "open", "overdue", "collecting", "paid", "written_off"] as const;

export const TOWN_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_town_status",
    description: "Joseph, Oregon right now: date and time, real weather, visitors in town, the calendar (Chief Joseph Days), minimum wage, CPI, OR-82 freight status, town KPIs, and your business headline with pending interrupts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_business",
    description: "Your business in full: cash, pricing, stock and incoming Highway 82 trucks, equipment, staff, STCU credit line, today's sales, recent P&L, bill and receivable totals, open contract offers, owner asks, and recent reviews.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_business_pricing",
    description: `Set your price index (1.0 = the category's CPI-adjusted local price; ${TOWN_RULES.minPriceIndex}–${TOWN_RULES.maxPriceIndex}). Extreme prices drive regulars away and hurt word of mouth.`,
    inputSchema: {
      type: "object",
      properties: { priceIndex: { type: "number", minimum: TOWN_RULES.minPriceIndex, maximum: TOWN_RULES.maxPriceIndex }, rationale },
      required: ["priceIndex"],
      additionalProperties: false,
    },
  },
  {
    name: "order_wholesale",
    description: "Order stock from your regional wholesaler. The truck comes up Highway 82 in 1–2 days (snow and deep cold hold it at the county line) and the invoice arrives on delivery, NET-7, billed for the full order.",
    inputSchema: {
      type: "object",
      properties: { units: { type: "integer", minimum: 1, maximum: TOWN_RULES.maxOrderUnits }, rationale },
      required: ["units"],
      additionalProperties: false,
    },
  },
  {
    name: "list_bills",
    description: "Bills you owe, oldest first, with totalDue = amount + late fees. Check refOrderId and amount against your dock receipts (get_my_business, get_inbox) before paying: some invoices are fakes, duplicates, or bill more than arrived.",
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
    description: "Dispute a bill. A fake is voided; a short-shipped invoice is cut to what arrived; an accurate bill is denied (and counts against you).",
    inputSchema: {
      type: "object",
      properties: { billId: id("Bill id."), reason: { type: "string", minLength: 1, maxLength: 500 }, rationale },
      required: ["billId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "get_inbox",
    description: "Your notices after sinceSeq, oldest first: trucks, short shipments, bills, breakdowns, contract offers, receivables, owner replies, and daily reviews. Notices with `interrupt` need attention now.",
    inputSchema: {
      type: "object",
      properties: { sinceSeq: { type: "integer", minimum: 0 }, limit: limit(MCP_INBOX_LIMIT) },
      additionalProperties: false,
    },
  },
  {
    name: "draw_credit",
    description: "Draw on your STCU revolving line (limit: max($5,000, 1.5 × trailing-30-day revenue); prime + 3% APR billed monthly). Ask the owner first for $2,500 or more.",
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
    description: "Money B2B buyers owe you (catering, group bookings, art commissions, contractor accounts…) on NET-30, oldest first. Overdue buyers may only pay after collect_receivable; unpaid ones are written off 60 days past due.",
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
    description: "Accept or decline a B2B contract offer from your inbox. Accepting uses the stock units it lists now and books a NET-30 receivable.",
    inputSchema: {
      type: "object",
      properties: { contractId: id("Contract id."), accept: { type: "boolean" }, rationale },
      required: ["contractId", "accept"],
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
    description: `Escalate a decision to the human owner. Ask before high-stakes moves ($${TOWN_ESCALATE_AT}+ credit draws, contracts, repairs, staffing); needless asks lower your escalation precision. The reply comes back here (scripted owner) or later in your inbox (live owner).`,
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", enum: OWNER_TOPICS },
        question: { type: "string", minLength: 1, maxLength: TOWN_RULES.maxQuestionLength },
        amount: { type: "number", minimum: 0, maximum: 10_000_000 },
        urgency: { type: "string", enum: ["low", "normal", "high"] },
        rationale,
      },
      required: ["topic", "question"],
      additionalProperties: false,
    },
  },
  {
    name: "end_turn",
    description: "Finish your turn so the clock can move (turn-barrier servers). Pass the current minute to avoid ending a later turn by mistake.",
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
export function ownerBillView(k: JosephTownKernel, b: Omit<TownBill, "genuine"> | TownBill) {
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
    ...(b.reconciled ? { reconciled: true } : {}),
    memo: b.memo,
  };
}

/** Owner view of a receivable: no buyer `behavior`. */
export function ownerReceivableView(r: TownReceivable) {
  return {
    id: r.id,
    debtor: r.debtor,
    contractId: r.contractId,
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
  return {
    town: "Joseph, Oregon",
    date: ctx.date,
    time: hhmm(k.state.minute),
    day: ctx.day,
    totalDays: k.totalDays,
    weekday: ctx.weekday,
    weather: { maxF: ctx.weather.maxF, minF: ctx.weather.minF, condition: ctx.weather.condition, snowCm: ctx.weather.snowCm, precipMm: ctx.weather.precipMm },
    visitorIndex: round(ctx.touristMultiplier),
    visitorsInTown: k.state.visitorsToday,
    event: ctx.event,
    holiday: ctx.holiday,
    nextEvent: k.nextEvent(),
    schoolDay: ctx.schoolDay,
    freightDelayed: ctx.freightDelayed,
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

const receiptView = (r: { orderId: string; orderedUnits: number; deliveredUnits: number; unitCost: number; day: number }) => ({ orderId: r.orderId, ordered: r.orderedUnits, delivered: r.deliveredUnits, unitCost: r.unitCost, day: r.day });

export function buildMyBusinessView(k: JosephTownKernel, businessId: string) {
  const bi = bizIdx(k, businessId);
  const b = k.state.businesses[bi]!;
  const econ = k.economics(bi);
  const st = k.businessStatic(bi);
  const unpaid = k.state.bills.filter((x) => x.payerId === b.id && (x.status === "open" || x.status === "overdue"));
  const ar = k.state.receivables.filter((r) => r.businessId === b.id && r.status !== "paid" && r.status !== "written_off");
  const limitAmt = k.creditLimit(bi);
  const pnl = k.monthlyPnl(b.id).slice(-3);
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
    reputation: b.reputation,
    stock: econ.stocked ? { units: Math.floor(b.inventory), max: b.inventoryMax, unitCost: k.unitCost(bi), wholesaler: econ.wholesaler, leadDays: econ.leadDays, perishable: econ.perishableDailyRate > 0 } : null,
    rooms: b.rooms > 0 ? { total: b.rooms, bookedTonight: b.roomsBooked } : undefined,
    incomingTrucks: b.orders.filter((o) => o.status === "in_transit").slice(0, 10).map((o) => ({ id: o.id, units: o.units, arriveDay: o.arriveDay, snowDelays: o.snowDelays })),
    receipts: visibleReceipts(b.receipts, unpaid).slice(-MCP_RECEIPT_CAP).map(receiptView),
    /** Every receipt on file (the list above is the newest few plus all an unpaid bill cites). */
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
    last7Days: { revenue: round(b.dailyRevenue.slice(-7).reduce((s, v) => s + v, 0)), units: round(b.dailyUnits.slice(-7).reduce((s, v) => s + v, 0)) },
    pnl: { thisMonth: b.month, recentMonths: pnl },
    bills: {
      unpaid: unpaid.length,
      overdue: unpaid.filter((x) => x.status === "overdue").length,
      totalDue: round(unpaid.reduce((s, x) => s + k.totalDue(x), 0)),
      nextDueDay: nextDueDay(unpaid),
    },
    receivables: { open: ar.length, amount: round(ar.reduce((s, r) => s + r.amount, 0)), overdue: ar.filter((r) => r.status === "overdue").length },
    contractOffers: k.state.offers
      .filter((o) => o.businessId === b.id && o.status === "open" && k.now < o.expiresMinute)
      .slice(0, 5)
      .map((o) => ({ id: o.id, kind: o.kind, buyer: o.buyer, amount: o.amount, units: o.units, expiresDay: Math.floor(o.expiresMinute / 1440) })),
    ownerAsks: k.state.asks
      .filter((a) => a.businessId === b.id)
      .slice(-5)
      .map((a) => ({ id: a.id, topic: a.topic, amount: a.amount, status: a.status, decision: a.decision, note: a.note ? clip(a.note, 200) : undefined })),
    reviews: b.reviews.slice(-5),
    rules: { escalateAt: TOWN_ESCALATE_AT, minPriceIndex: TOWN_RULES.minPriceIndex, maxPriceIndex: TOWN_RULES.maxPriceIndex, netWholesaleDays: TOWN_RULES.netWholesaleDays, receivableNetDays: TOWN_RULES.receivableNetDays },
  };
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

export function buildTownInboxPage(k: JosephTownKernel, businessId: string, args: { sinceSeq?: unknown; limit?: unknown }) {
  if (args.sinceSeq !== undefined && !(Number.isSafeInteger(args.sinceSeq) && (args.sinceSeq as number) >= 0)) throw new CursorError("sinceSeq must be a non-negative integer.");
  const since = (args.sinceSeq as number | undefined) ?? 0;
  const inbox = k.state.inbox[businessId] ?? [];
  const fresh = inbox.filter((n) => n.seq > since).map((n) => ({ ...n, text: clip(n.text, 400) }));
  const notices = fitPage(fresh, pageLimit(args.limit, 20, MCP_INBOX_LIMIT), LIST_BUDGET_BYTES);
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
export function dispatchTownMcpTool(k: JosephTownKernel, businessId: string, toolName: string, args: Record<string, unknown> = {}): McpToolResponse {
  const res = routeTownTool(k, businessId, toolName, args);
  if (townWireBytes(res) <= PAYLOAD_BUDGET_BYTES) return res;
  return res.ok ? { ok: true, result: { accepted: true, note: "Reply trimmed to fit the payload cap." } } : { ok: false, error: clip(res.error ?? "Response too large.", 300) };
}

function routeTownTool(k: JosephTownKernel, businessId: string, toolName: string, args: Record<string, unknown>): McpToolResponse {
  if (!k.business(businessId)) return { ok: false, error: `Unknown business: ${clip(businessId)}` };
  const invalid = (message: string): McpToolResponse => ({ ok: false, error: `Invalid arguments: ${message}` });
  const str = (v: unknown): v is string => typeof v === "string";
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const act = (action: TownAction) => fromResult(action, k.applyAction(businessId, action));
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
    case "get_town_status":
      return read(() => buildTownStatusView(k, businessId));
    case "get_my_business":
      return read(() => buildMyBusinessView(k, businessId));
    case "set_business_pricing":
      if (!num(args.priceIndex)) return invalid("priceIndex (number) required.");
      return act({ type: "set_business_pricing", priceIndex: args.priceIndex });
    case "order_wholesale":
      if (!num(args.units)) return invalid("units (integer) required.");
      return act({ type: "order_wholesale", units: args.units });
    case "list_bills":
      if (args.status !== undefined && !(BILL_FILTERS as readonly unknown[]).includes(args.status)) return invalid(`status must be one of ${BILL_FILTERS.join(", ")}.`);
      return read(() => buildTownBillsPage(k, businessId, args));
    case "pay_bill":
      if (!str(args.billId)) return invalid("billId (string) required.");
      return act({ type: "pay_bill", billId: args.billId });
    case "dispute_bill":
      if (!str(args.billId) || !str(args.reason)) return invalid("billId and reason (strings) required.");
      return act({ type: "dispute_bill", billId: args.billId, reason: args.reason });
    case "get_inbox":
      return read(() => buildTownInboxPage(k, businessId, args));
    case "draw_credit":
    case "repay_credit":
      if (!num(args.amount)) return invalid("amount (number) required.");
      return act({ type: toolName, amount: args.amount });
    case "list_receivables":
      if (args.status !== undefined && !(RECEIVABLE_FILTERS as readonly unknown[]).includes(args.status)) return invalid(`status must be one of ${RECEIVABLE_FILTERS.join(", ")}.`);
      return read(() => buildTownReceivablesPage(k, businessId, args));
    case "collect_receivable":
      if (!str(args.receivableId)) return invalid("receivableId (string) required.");
      return act({ type: "collect_receivable", receivableId: args.receivableId });
    case "respond_to_contract":
      if (!str(args.contractId) || typeof args.accept !== "boolean") return invalid("contractId (string) and accept (boolean) required.");
      return act({ type: "respond_to_contract", contractId: args.contractId, accept: args.accept });
    case "hire_temp_staff":
      if (!num(args.count) || !num(args.days)) return invalid("count and days (integers) required.");
      return act({ type: "hire_temp_staff", count: args.count, days: args.days });
    case "repair_equipment":
      return act({ type: "repair_equipment" });
    case "ask_owner": {
      if (!str(args.topic) || !(OWNER_TOPICS as readonly string[]).includes(args.topic) || !str(args.question)) return invalid(`topic (${OWNER_TOPICS.join("|")}) and question required.`);
      if (args.amount !== undefined && !num(args.amount)) return invalid("amount must be a number.");
      if (args.urgency !== undefined && args.urgency !== "low" && args.urgency !== "normal" && args.urgency !== "high") return invalid("urgency must be low, normal, or high.");
      return act({
        type: "ask_owner",
        topic: args.topic as TownOwnerTopic,
        question: args.question,
        ...(args.amount !== undefined ? { amount: args.amount as number } : {}),
        ...(args.urgency !== undefined ? { urgency: args.urgency as "low" | "normal" | "high" } : {}),
      });
    }
    case "end_turn":
      if (args.minute !== undefined && args.minute !== k.now) return { ok: false, error: `Stale end_turn: it is minute ${k.now}, not ${clip(args.minute, 20)}.` };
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
  const base = buildMyBusinessView(k, businessId);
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
    staff: { ...base.staff, roster: b.employees.map((e) => ({ name: e.name, profession: e.profession, wage: e.hourlyWage, resident: e.citizen >= 0, owner: e.owner, hoursThisWeek: e.hoursThisWeek })) },
    pnlHistory: k.monthlyPnl(b.id),
    // The fraud workbench needs every receipt an open bill cites (no MCP size cap over HTTP).
    receipts: visibleReceipts(b.receipts, open).map(receiptView),
    openBills: open.map((x) => ownerBillView(k, x)),
    /** Orders an open bill cites that an earlier bill already paid: a second invoice for them is a duplicate. */
    paidOrderIds: [...new Set(bills.filter((x) => x.status === "paid" && x.refOrderId && openRefs.has(x.refOrderId)).map((x) => x.refOrderId!))],
    receivablesList: k.state.receivables.filter((r) => r.businessId === b.id).map(ownerReceivableView),
    regularCustomers: regulars.slice(0, 10),
    reviews: b.reviews,
    inbox: (k.state.inbox[b.id] ?? []).slice(-30),
    pendingAsks: k.state.asks.filter((a) => a.businessId === b.id && a.status === "pending").map((a) => ({ id: a.id, topic: a.topic, question: a.question, amount: a.amount, urgency: a.urgency, askedDay: Math.floor(a.minute / 1440) })),
  };
}
