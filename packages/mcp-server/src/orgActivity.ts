import { FREE_OPENROUTER_MODELS, ORG_CHARTS, ORG_COUNT_FIELDS, ORG_ROLES, addOrgTelemetry, emptyOrgTelemetry, TOWN_MCP_TOOLS, redactOrgText, type OrgRole, type OrgTelemetry, type PrivateOrgActivity, type PublicOrgActivity } from "@tico-town/kernel";

export const MAX_ACTIVITY_BODY_BYTES = 4096;
const MAX_TOWN_ENTRIES = 100;
const MAX_BUSINESS_ENTRIES = 30;
const TOOL_NAMES = new Set(TOWN_MCP_TOOLS.map(({ name }) => name));
const KNOWN_MODELS = new Set<string>([
  ...FREE_OPENROUTER_MODELS,
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "recursive/flint-v1.1:free",
  "liquid/lfm-3-1.7b:free",
  "upstage/solar-mini-4-5",
  "inclusionai/ling-3.0-flash",
  "deepseek/deepseek-v4.1-flash-1017",
  "qwen/qwen3.7-flash",
  "nvidia/nemotron-3.5-lightning",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "gpt-6.2-sol",
]);

const DECISIONS: ReadonlyMap<string, string> = new Map([
  ["dispute_bill", "Disputed an invoice"], ["pay_bill", "Paid a bill"], ["collect_receivable", "Followed up on a receivable"],
  ["draw_credit", "Used the credit line"], ["repay_credit", "Repaid credit"], ["order_sku_stock", "Ordered stock"],
  ["discard_recalled_stock", "Discarded recalled stock"], ["order_wholesale", "Ordered stock"], ["place_local_order", "Ordered from a local business"], ["repair_equipment", "Repaired equipment"],
  ["hire_temp_staff", "Hired temporary staff"], ["manage_staff", "Updated staffing"], ["reply_customer_thread", "Replied to a customer"],
  ["set_sku_price", "Updated pricing"], ["set_business_pricing", "Updated pricing"], ["run_promotion", "Started a promotion"],
  ["send_business_message", "Contacted another business"], ["respond_to_contract", "Responded to a contract offer"],
  ["ask_owner", "Asked the owner for a decision"],
]);

export class OrgActivityFeed {
  private nextId = 1;
  private entries: PublicOrgActivity[] = [];
  private readonly businesses = new Map<string, PrivateOrgActivity[]>();

  private readonly metrics = new Map<string, { org: string | null; telemetry: OrgTelemetry; enforceRules?: boolean; modelsUsed: Set<string> }>();

  constructor(private readonly secrets: readonly string[]) {}

  add(business: { id: string; name: string }, day: number, input: Record<string, unknown>): boolean {
    const { role, orgChart, telemetry, enforceRules, modelsUsed, model, requestedModel, summary, handoff, toolsCalled, latencyMs, interrupted } = input;
    const counts = readOrgTelemetry(telemetry);
    if (typeof role !== "string" || !(ORG_ROLES as readonly string[]).includes(role) ||
        (orgChart !== undefined && !(ORG_CHARTS as readonly unknown[]).includes(orgChart)) ||
        (telemetry !== undefined && !counts) ||
        (enforceRules !== undefined && typeof enforceRules !== "boolean") ||
        (modelsUsed !== undefined && (!Array.isArray(modelsUsed) || modelsUsed.length > 12 ||
          modelsUsed.some((id) => typeof id !== "string" || id.length < 1 || id.length > 160))) ||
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
      ...(typeof orgChart === "string" ? { orgChart } : {}),
      model: known ?? "custom-model", day, summary: summaryText,
      toolsCalled: tools, latencyMs: Math.min(600_000, Math.round(latencyMs)),
    };
    const privateSummary = summary && clean(summary, 240);
    const privateHandoff = handoff && clean(handoff, 600);
    const ownerEntries = this.businesses.get(business.id) ?? [];
    ownerEntries.unshift({ ...entry, model: safeModel, summary: privateSummary || entry.summary, ...(privateHandoff ? { handoff: privateHandoff } : {}) });
    ownerEntries.length = Math.min(ownerEntries.length, MAX_BUSINESS_ENTRIES);
    this.businesses.set(business.id, ownerEntries);

    const metrics = this.metrics.get(business.id) ?? { org: null, telemetry: emptyOrgTelemetry(), enforceRules: undefined, modelsUsed: new Set<string>() };
    if (typeof enforceRules === "boolean") metrics.enforceRules = enforceRules;
    if (Array.isArray(modelsUsed)) {
      for (const id of modelsUsed) {
        const modelId = clean(id, 160);
        if (modelId) metrics.modelsUsed.add(modelId);
      }
    }
    if (typeof orgChart === "string") metrics.org = orgChart;
    if (counts) addOrgTelemetry(metrics.telemetry, counts);
    this.metrics.set(business.id, metrics);

    this.entries.unshift(entry);
    let count = 0;
    this.entries = this.entries.filter(({ businessId }) => businessId !== business.id || ++count <= MAX_BUSINESS_ENTRIES);
    this.entries.length = Math.min(this.entries.length, MAX_TOWN_ENTRIES);
    return true;
  }

  businessMetrics(id: string) {
    const metrics = this.metrics.get(id);
    return {
      org: metrics?.org ?? null, ...(metrics?.telemetry ?? emptyOrgTelemetry()),
      enforceRules: metrics?.enforceRules ?? null, ruleInPrompt: metrics?.enforceRules === undefined ? null : true,
      modelsUsed: metrics ? [...metrics.modelsUsed].sort() : [],
    };
  }

  publicEntries(): PublicOrgActivity[] {
    return this.entries;
  }

  ownerEntries(id: string): PrivateOrgActivity[] {
    return this.businesses.get(id) ?? [];
  }
}

function readOrgTelemetry(input: unknown): OrgTelemetry | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const telemetry: Record<string, unknown> = { blockedByCodeCheck: 0, ...input };
  const valid = Object.keys(telemetry).length === ORG_COUNT_FIELDS.length + 1 &&
    ORG_COUNT_FIELDS.every((name) => {
      const value = telemetry[name];
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    }) &&
    typeof telemetry.costUsd === "number" && Number.isFinite(telemetry.costUsd) && telemetry.costUsd >= 0;
  return valid ? telemetry as OrgTelemetry : undefined;
}
