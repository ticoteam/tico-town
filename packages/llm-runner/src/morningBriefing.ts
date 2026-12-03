import { redactOrgText } from "@tico-town/kernel";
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

function sections(tool: string, data: Record<string, unknown>): unknown[] {
  switch (tool) {
    case "get_town_status":
      return [
        {
          ...pick(data, ["date", "event", "freightDelayed", "visitorsInTown", "visitorIndex"]),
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
    case "list_bills":
      return [
        ...rows(data.bills, ["id", "kind", "issuer", "totalDue", "issuedDay", "dueDay", "refOrderId", "status", "memo"]),
        ...(data.nextCursor ? [{ nextCursor: data.nextCursor }] : []),
      ];
    case "list_receivables":
      return [...rows(data.receivables, ["id", "debtor", "amount", "dueDay", "status", "nudges"]),
        ...(data.nextCursor ? [{ nextCursor: data.nextCursor }] : [])];
    case "get_inbox":
      return rows(Array.isArray(data.notices) ? data.notices.slice().reverse() : [], ["seq", "kind", "interrupt", "text"], 8);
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

function formatSection(label: string, entries: unknown[], max: number): string {
  let output = `\n${label}`;
  let omitted = 0;
  for (const entry of entries) {
    const line = `\n  ${JSON.stringify(entry)}`;
    if (output.length + line.length > max - 40) omitted++;
    else output += line;
  }
  if (omitted) return `${output}\n  ${omitted} more; use MCP for details.`;
  return entries.length ? output : `${output} — none`;
}

export async function morningBriefing(
  mcp: JosephMcpClient, tools: readonly string[], clock: TownClock, signal: AbortSignal, secrets: readonly string[],
  onRead: () => void,
): Promise<string> {
  const allowed = [...READ_TOOLS].filter((name) => tools.includes(name));
  async function read(name: string, args: Record<string, unknown> = {}) {
    if (signal.aborted) return undefined;
    onRead();
    const result = await mcp.call(name, args, signal, clock.absoluteMinute).catch(() => undefined);
    return result?.ok && isRecord(result.result) ? result.result : undefined;
  }
  const results = await Promise.all(allowed.map((name) => read(name, name === "get_inbox" ? { latest: true, limit: 8 } : {})));
  let output = "Morning Briefing (pre-fetched MCP readings)";
  const weights = allowed.map((name) => name === "get_my_business" ? 4 : name === "get_town_status" ? 1 : 2);
  const weight = weights.reduce((sum, w) => sum + w, 0);
  const available = BRIEFING_CHARS - output.length;
  for (const [index, name] of allowed.entries()) {
    const data = results[index];
    const budget = Math.floor(available * weights[index]! / weight);
    const entries = data ? sections(name, data) : ["Unavailable; retry if needed."];
    if (name === "list_bills" && data) {
      const business = results[allowed.indexOf("get_my_business")];
      const orderIds = new Set(rows(data.bills, ["refOrderId"]).map(({ refOrderId }) => refOrderId).filter(Boolean));
      const receipts = Array.isArray(business?.receipts) ? business.receipts.filter((row) => orderIds.has(record(row).orderId)) : [];
      const matches = rows(receipts, ["orderId", "sku", "ordered", "delivered", "unitCost"]);
      // Keep bill IDs and their corroborating evidence together when space is tight.
      const byOrder = new Map(matches.map((row) => [row.orderId, row]));
      for (const entry of entries) {
        if (isRecord(entry) && byOrder.has(entry.refOrderId)) entry.dockReceipt = byOrder.get(entry.refOrderId);
      }
    }
    const redacted = redactOrgData(entries, secrets) as unknown[];
    output += formatSection(name, redacted.map(compactText), budget);
  }
  return redactOrgText(output, secrets).slice(0, BRIEFING_CHARS);
}
