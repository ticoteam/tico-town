export const ORG_ROLES = [
  "controller", "ops-lead", "general-manager", "peer-1", "peer-2", "peer-3",
  "ceo", "finance-clerk", "ops-specialist", "customer-rep",
  "owner-cash", "owner-customers", "owner-operations",
] as const;
export const ORG_ARCHETYPES = [
  "flat-none", "traditional-hierarchy", "ownership-domains", "ownership-pod-ceo", "solo-founder",
] as const;
export const ORG_CHARTS = ["solo", "duo", "trio", ...ORG_ARCHETYPES] as const;

export const ORG_COUNT_FIELDS = [
  "mutationCalls", "rejectedToolCalls", "duplicateActions", "handoffsShared", "briefingReads", "blockedByCodeCheck",
] as const;
export type OrgTelemetry = Record<(typeof ORG_COUNT_FIELDS)[number], number> & { costUsd: number };

export function emptyOrgTelemetry(): OrgTelemetry {
  return { mutationCalls: 0, rejectedToolCalls: 0, duplicateActions: 0, handoffsShared: 0, briefingReads: 0, blockedByCodeCheck: 0, costUsd: 0 };
}

export function addOrgTelemetry(target: OrgTelemetry, entry: OrgTelemetry): void {
  for (const field of ORG_COUNT_FIELDS) target[field] += entry[field];
  target.costUsd += entry.costUsd;
}
export type OrgRole = (typeof ORG_ROLES)[number];

export const FREE_OPENROUTER_MODELS = [
  "openrouter/free",
  "google/gemma-4-31b-it:free",
  "nvidia/nemotron-3.5-lightning:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-26b-a4b-it:free",
] as const;

export interface PublicOrgActivity {
  id: number;
  businessId: string;
  businessName: string;
  role: OrgRole;
  orgChart?: string;
  model: string;
  day: number;
  summary: string;
  toolsCalled: string[];
  latencyMs: number;
}

export interface PrivateOrgActivity extends PublicOrgActivity {
  handoff?: string;
}

/** Strip credentials before persisting or showing organization-generated text. */
export function redactOrgText(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, "[redacted]");
  }
  return text
    .replace(/\b(?:bearer\s+|sk-(?:or-)?)[a-z\d._~+\/=-]+/gi, "[redacted]")
    .replace(/\b(?:api[_ -]?key|(?:owner|tico|admin|access|bearer)[_ -]?token)\s*[:=]\s*["']?[^\s"',;]+/gi, "[redacted]");
}
