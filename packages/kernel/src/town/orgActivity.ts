export const ORG_ROLES = ["controller", "ops-lead", "general-manager"] as const;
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
