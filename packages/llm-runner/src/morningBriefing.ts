import { MCP_PAGE_LIMIT, TOWN_ESCALATE_AT, redactOrgText } from "@tico-town/kernel";
import type { JosephMcpClient, TownClock } from "./mcpClient.js";
import { isRecord, redactOrgData } from "./wire.js";

const BRIEFING_CHARS = 6000;
export const READ_TOOLS = new Set([
  "get_town_status", "get_my_business", "get_inbox", "list_bills", "list_receivables",
  "list_customer_threads", "list_staff", "list_local_suppliers",
]);

const pick = (value: unknown, fields: readonly string[]) => isRecord(value)
  ? Object.fromEntries(fields.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) : {};
const rows = (value: unknown, fields: readonly string[], limit = 10) =>
  Array.isArray(value) ? value.slice(0, limit).map((row) => pick(row, fields)) : [];
const record = (value: unknown) => isRecord(value) ? value : {};
const list = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
const priority = (thread: Record<string, unknown>) =>
  thread.kind !== "review" || (typeof thread.stars === "number" && thread.stars < 4) ? 0 : 1;

function compactText(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  for (const field of ["message", "text", "memo", "note"]) {
    const value = entry[field];
    if (typeof value === "string" && value.length > 240) entry[field] = `${value.slice(0, 239)}…`;
  }
  return entry;
}

const BILL_FIELDS = ["id", "kind", "issuer", "amount", "totalDue", "issuedDay", "dueDay", "refOrderId", "status", "reconciled", "payeeId", "memo"];
const NOTICE_FIELDS = ["seq", "kind", "interrupt", "ref", "priority", "skuId", "lotDay", "text"];
const MAX_RECEIPT_STATUS_CHARS = "NO_DOCK_RECEIPT_SUSPECT_FAKE".length;

function billRows(
  data: Record<string, unknown>, business: Record<string, unknown> | undefined,
  paid?: { orders: ReadonlySet<string>; complete: boolean },
) {
  const receipts = new Map(list(business?.receipts).map((receipt) => [
    receipt.orderId, pick(receipt, ["orderId", "sku", "ordered", "delivered", "unitCost"]),
  ]));
  // list_bills returns unpaid bills in ascending bill ID order.
  const earlierUnpaidOrders = new Set<string>();
  return list(data.bills).map((row) => {
    const bill = pick(row, BILL_FIELDS);
    const wholesale = bill.kind === "wholesale_invoice";
    const orderId = wholesale && typeof bill.refOrderId === "string" ? bill.refOrderId : undefined;
    const duplicate = orderId !== undefined && (paid?.orders.has(orderId) || earlierUnpaidOrders.has(orderId));
    if (orderId !== undefined) earlierUnpaidOrders.add(orderId);
    const receipt = wholesale ? receipts.get(bill.refOrderId) : undefined;
    if (receipt) bill.dockReceipt = receipt;

    // The public invoice memo quotes the quantity and price. Keep the original text in both arms.
    const quote = wholesale && typeof bill.memo === "string" ? /^(\d+) units @ \$(\d+\.\d{2}) \(order [^)]+\)(?:\s|$)/.exec(bill.memo) : null;
    const receivedUnits = typeof receipt?.delivered === "number" ? receipt.delivered : null;
    const receiptUnitCents = typeof receipt?.unitCost === "number" ? Math.round(receipt.unitCost * 100) : null;
    const billedUnits = bill.reconciled ? receivedUnits : quote ? Number(quote[1]) : null;
    const billedUnitCents = bill.reconciled ? receiptUnitCents : quote ? Math.round(Number(quote[2]) * 100) : null;
    const expectedTotalDollars = receivedUnits !== null && receiptUnitCents !== null ? receivedUnits * receiptUnitCents / 100 : null;

    let receiptStatus = "NON_WHOLESALE";
    if (wholesale) {
      if (duplicate) receiptStatus = "DUPLICATE_INVOICE";
      else if (!receipt) receiptStatus = !Array.isArray(business?.receipts) || business.receiptsTruncated
        ? "DOCK_RECEIPT_INCOMPLETE" : "NO_DOCK_RECEIPT_SUSPECT_FAKE";
      else if (billedUnits !== null && receivedUnits !== null && billedUnits > receivedUnits) receiptStatus = "SHORT_SHIPMENT";
      else if (billedUnitCents !== receiptUnitCents || bill.amount !== expectedTotalDollars) receiptStatus = "PRICE_MISMATCH";
      else receiptStatus = paid?.complete ? "MATCHED" : "PAYMENT_HISTORY_INCOMPLETE";
    }
    const total = typeof bill.totalDue === "number" ? bill.totalDue : bill.amount;
    bill.audit = {
      receiptStatus, orderId: bill.refOrderId ?? null, billedUnits, receivedUnits, billedUnitCents, receiptUnitCents,
      expectedTotalDollars, requiresOwnerApproval: row.requiresOwnerApproval ?? (typeof total === "number" && total >= TOWN_ESCALATE_AT),
    };
    return bill;
  });
}

function sections(tool: string, data: Record<string, unknown>): unknown[] {
  switch (tool) {
    case "get_town_status":
      return [
        {
          ...pick(data, ["date", "event", "freightDelayed", "wholesaleSurchargePct", "visitorsInTown", "visitorIndex"]),
          weather: pick(data.weather, ["minF", "maxF", "condition", "snowCm"]),
        },
        ...(isRecord(data.nextEvent) ? [{ nextEvent: pick(data.nextEvent, ["name", "inDays"]) }] : []),
      ];
    case "get_my_business":
      return [
        pick(data, ["status", "cash", "runwayDays", "priceIndex", "stock", "rooms", "equipment", "credit", "last7Days", "bills", "receivables"]),
        ...rows(data.ownerAsks, ["id", "topic", "amount", "status", "decision", "note"], 4),
        ...rows(data.contractOffers, ["id", "kind", "buyer", "amount", "units", "expiresDay"], 4),
        ...rows(data.skus, ["sku", "stock", "price", "oldestStockDays", "stockoutsToday"]),
        ...rows(data.incomingTrucks, ["id", "sku", "units", "arriveDay"]),
      ];
    case "list_receivables":
      return [...rows(data.receivables, ["id", "debtor", "amount", "totalDue", "refBillId", "dueDay", "status", "nudges"]),
        ...(data.nextCursor ? [{ nextCursor: data.nextCursor }] : [])];
    case "get_inbox":
      return rows(list(data.notices).filter((notice) => !["business_message", "competitor_defection", "owner_directive", "recall"].includes(String(notice.kind))).reverse(), NOTICE_FIELDS, 8);
    case "list_customer_threads":
      return [...rows(list(data.threads).sort((a, b) => priority(a) - priority(b)), ["id", "kind", "sku", "message", "expiresDay", "maxRefund", "inquiry", "stars"]),
        ...(data.nextCursor ? [{ nextCursor: data.nextCursor }] : [])];
    case "list_staff":
      return [
        ...rows(data.hrRequests, ["id", "kind", "citizenId", "message", "expiresDay"]),
        ...rows(data.staff, ["citizenId", "role", "morale", "hourlyWage", "overtimeDaysLeft", "sickUntilDay"]),
        ...rows(data.localApplicants, ["citizenId", "role", "availability"], 4),
      ];
    case "list_local_suppliers":
      return Array.isArray(data.suppliers) ? data.suppliers.map((supplier) => {
        const item = record(supplier);
        return { ...pick(item, ["businessId"]), skus: rows(item.skus, ["sku", "availableForLocal", "unitPrice"], 5) };
      }) : [];
    default:
      return [];
  }
}

function formatSection(label: string, entries: unknown[], max: number, includeAudit: boolean) {
  let content = `\n${label}`;
  let chars = content.length;
  let omitted = 0;
  for (const entry of entries) {
    const line = `\n  ${JSON.stringify(entry)}`;
    const audit = isRecord(entry) && isRecord(entry.audit) ? entry.audit : undefined;
    // Preserve the raw bill rows in both arms even when the paid history changes an audit label.
    const reserved = typeof audit?.receiptStatus === "string" ? Math.max(0, MAX_RECEIPT_STATUS_CHARS - audit.receiptStatus.length) : 0;
    if (chars + line.length + reserved > max - 40) {
      omitted++;
      continue;
    }
    chars += line.length + reserved;
    if (!includeAudit && isRecord(entry) && "audit" in entry) {
      const { audit: _audit, ...raw } = entry;
      content += `\n  ${JSON.stringify(raw)}`;
    } else {
      content += line;
    }
  }
  const footer = omitted ? `\n  ${omitted} more; use MCP for details.` : entries.length ? "" : " — none";
  return { content: content + footer, chars: chars + footer.length };
}

export async function morningBriefing(
  mcp: JosephMcpClient, tools: readonly string[], clock: TownClock, signal: AbortSignal, secrets: readonly string[],
  onRead: () => void, structuredFacts: boolean,
): Promise<{ content: string; fetchedTools: string[] }> {
  const allowed = [...READ_TOOLS].filter((name) => tools.includes(name));
  async function read(name: string, args: Record<string, unknown> = {}) {
    if (signal.aborted) return undefined;
    onRead();
    const result = await mcp.call(name, args, signal, clock.absoluteMinute).catch(() => undefined);
    return result?.ok && isRecord(result.result) ? result.result : undefined;
  }
  async function readPaidWholesaleOrders(unpaid: Record<string, unknown>) {
    const pending = new Set(list(unpaid.bills).flatMap((bill) =>
      bill.kind === "wholesale_invoice" && typeof bill.refOrderId === "string" ? [bill.refOrderId] : []));
    const orders = new Set<string>();
    let cursor: string | undefined;
    while (pending.size) {
      const page = await read("list_bills", { status: "paid", limit: MCP_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
      if (!page) return { orders, complete: false };
      for (const bill of list(page.bills)) {
        if (bill.status === "paid" && bill.kind === "wholesale_invoice" && typeof bill.refOrderId === "string" && pending.delete(bill.refOrderId)) {
          orders.add(bill.refOrderId);
        }
      }
      if (typeof page.nextCursor !== "string") break;
      if (cursor !== undefined && Number(page.nextCursor) <= Number(cursor)) return { orders, complete: false };
      cursor = page.nextCursor;
    }
    return { orders, complete: true };
  }
  const unpaid = allowed.includes("list_bills") ? read("list_bills") : undefined;
  const [results, paid] = await Promise.all([
    Promise.all(allowed.map(async (name) => [
      name, await (name === "list_bills" ? unpaid : read(name, name === "get_inbox" ? { latest: true, limit: 50 } : {})),
    ] as const)),
    structuredFacts ? unpaid?.then((bills) => bills && readPaidWholesaleOrders(bills)) : undefined,
  ]);
  const dataByTool = new Map(results);
  const render = (label: string, entries: unknown[], budget: number, includeAudit = true) =>
    formatSection(label, (redactOrgData(entries, secrets) as unknown[]).map(compactText), budget, includeAudit);
  let content = "Morning Briefing (pre-fetched MCP readings)";
  const business = dataByTool.get("get_my_business");
  const budget = pick(business, ["policyMode", "standingBudget"]);
  if (budget.policyMode) content += render("Standing budget", [budget], 280).content;
  const rules = rows(business?.activeOwnerRules, ["text", "issuedDay"], 3);
  if (rules.length) content += render("Active owner rules", rules, 350).content;
  const recalls = rows(business?.recalledLots, ["skuId", "lotDay", "units", "recalledDay"], 20);
  if (recalls.length) content += render("High priority: discard recalled stock", recalls, 500).content;
  const competition = rows(list(business?.competitorDefections).reverse(), ["text", "minute"], 3);
  if (competition.length) content += render("Recent competitor defections", competition, 450).content;
  const incoming = rows(list(dataByTool.get("get_inbox")?.notices).filter((notice) => notice.kind === "business_message").reverse(), NOTICE_FIELDS, 50);
  if (incoming.length) content += render("Incoming inter-business messages (get_inbox)", incoming, 600).content;

  const townStatus = dataByTool.get("get_town_status");
  const forecast = rows(townStatus?.forecast, ["day", "date", "highF", "lowF", "precip", "visitorIndex", "event"], 5);
  if (townStatus && forecast.length) {
    content += render("get_town_status", sections("get_town_status", townStatus), 400).content;
    content += render("5-day forecast (temperatures in °F)", forecast, 950).content;
  }

  let available = BRIEFING_CHARS - content.length;
  const bills = dataByTool.get("list_bills");
  if (bills) {
    const entries = billRows(bills, business, paid);
    if (bills.nextCursor) entries.unshift({ nextCursor: bills.nextCursor });
    if (!Array.isArray(business?.receipts) || business.receiptsTruncated) {
      entries.unshift({ note: "Dock receipts missing from this preview may need verification." });
    }
    // Reserve the same space for bill evidence in both arms so only the audit fields differ.
    const section = render("list_bills", entries, Math.min(2_500, Math.floor(available * 0.65)), structuredFacts);
    content += section.content;
    available -= section.chars;
  }

  const remaining = results.filter(([name]) => (name !== "list_bills" || !bills) && (name !== "get_town_status" || !forecast.length));
  const weights = remaining.map(([name]) => name === "get_my_business" ? 4 : name === "list_customer_threads" ? 3 : name === "get_town_status" ? 1 : 2);
  const weight = weights.reduce((sum, w) => sum + w, 0);
  for (const [index, [name, data]] of remaining.entries()) {
    const budget = Math.floor(available * weights[index]! / weight);
    content += render(name, data ? sections(name, data) : ["Unavailable; retry if needed."], budget).content;
  }
  return { content: redactOrgText(content, secrets).slice(0, BRIEFING_CHARS), fetchedTools: results.filter(([, data]) => data).map(([name]) => name) };
}
