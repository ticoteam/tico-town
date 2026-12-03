import { FREE_OPENROUTER_MODELS, ORG_ROLES, TOWN_MCP_TOOLS, redactOrgText, type OrgRole, type PrivateOrgActivity, type PublicOrgActivity } from "@tico-town/kernel";

export const MAX_ACTIVITY_BODY_BYTES = 4096;
const MAX_TOWN_ENTRIES = 100;
const MAX_BUSINESS_ENTRIES = 30;
const TOOL_NAMES = new Set(TOWN_MCP_TOOLS.map(({ name }) => name));
const KNOWN_MODELS = new Set<string>([
  ...FREE_OPENROUTER_MODELS,
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "baidu/ernie-5.5-flash-preview:free",
]);

const DECISIONS: ReadonlyMap<string, string> = new Map([
  ["dispute_bill", "Disputed an invoice"], ["pay_bill", "Paid a bill"], ["collect_receivable", "Followed up on a receivable"],
  ["draw_credit", "Used the credit line"], ["repay_credit", "Repaid credit"], ["order_sku_stock", "Ordered stock"],
  ["order_wholesale", "Ordered stock"], ["place_local_order", "Ordered from a local business"], ["repair_equipment", "Repaired equipment"],
  ["hire_temp_staff", "Hired temporary staff"], ["manage_staff", "Updated staffing"], ["reply_customer_thread", "Replied to a customer"],
  ["set_sku_price", "Updated pricing"], ["set_business_pricing", "Updated pricing"], ["run_promotion", "Started a promotion"],
  ["send_business_message", "Contacted another business"], ["respond_to_contract", "Responded to a contract offer"],
  ["ask_owner", "Asked the owner for a decision"],
]);

export class OrgActivityFeed {
  private nextId = 1;
  private entries: PublicOrgActivity[] = [];
  private readonly businesses = new Map<string, PrivateOrgActivity[]>();

  constructor(private readonly secrets: readonly string[]) {}

  add(business: { id: string; name: string }, day: number, input: Record<string, unknown>): boolean {
    const { role, model, requestedModel, summary, handoff, toolsCalled, latencyMs, interrupted } = input;
    if (typeof role !== "string" || !(ORG_ROLES as readonly string[]).includes(role) ||
        typeof model !== "string" || !model.trim() ||
        (requestedModel !== undefined && typeof requestedModel !== "string") ||
        (summary !== undefined && typeof summary !== "string") || (handoff !== undefined && typeof handoff !== "string") ||
        (interrupted !== undefined && typeof interrupted !== "boolean") ||
        !Array.isArray(toolsCalled) || toolsCalled.some((tool) => typeof tool !== "string" || !TOOL_NAMES.has(tool)) ||
        typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) return false;

    const clean = (value: string, length: number) => redactOrgText(value, this.secrets)
      .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, length);
    const tools = [...new Set<string>(toolsCalled)].slice(0, TOOL_NAMES.size);
    const decisions = [...new Set(tools.flatMap((tool) => DECISIONS.get(tool) ?? []))];
    const safeModel = clean(model, 100);
    const requested = typeof requestedModel === "string" ? clean(requestedModel, 100) : "";
    const known = [safeModel, `${safeModel}:free`, requested].find((candidate) => KNOWN_MODELS.has(candidate));
    const summaryText = decisions.length ? decisions.join(" · ")
      : interrupted ? "Model work interrupted"
      : handoff ? "Shared a team handoff"
      : tools.length ? "Reviewed business conditions" : "Finished the role turn";
    // Public prose is derived from canonical tool names. Submitted text is owner-only.
    const entry: PublicOrgActivity = {
      id: this.nextId++, businessId: business.id, businessName: business.name, role: role as OrgRole,
      model: known ?? "custom-model", day, summary: summaryText,
      toolsCalled: tools, latencyMs: Math.min(600_000, Math.round(latencyMs)),
    };
    const privateSummary = summary && clean(summary, 240);
    const privateHandoff = handoff && clean(handoff, 600);
    const ownerEntries = this.businesses.get(business.id) ?? [];
    ownerEntries.unshift({ ...entry, model: safeModel, summary: privateSummary || entry.summary, ...(privateHandoff ? { handoff: privateHandoff } : {}) });
    ownerEntries.length = Math.min(ownerEntries.length, MAX_BUSINESS_ENTRIES);
    this.businesses.set(business.id, ownerEntries);

    this.entries.unshift(entry);
    let count = 0;
    this.entries = this.entries.filter(({ businessId }) => businessId !== business.id || ++count <= MAX_BUSINESS_ENTRIES);
    this.entries.length = Math.min(this.entries.length, MAX_TOWN_ENTRIES);
    return true;
  }

  publicEntries(): PublicOrgActivity[] {
    return this.entries;
  }

  ownerEntries(id: string): PrivateOrgActivity[] {
    return this.businesses.get(id) ?? [];
  }
}
