#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { JosephTownKernel, independentBusinesses, josephTownDays, loadJosephOregonPack, redactOrgText, type OrgRole, type TownPolicyMode } from "@tico-town/kernel";
import { createTownHttpServer, writePrivateFileAtomic } from "@tico-town/mcp-server";
import { appendRunEvent, balanceFlags, balanceOptions, briefingFlags, concurrencyFlags, csv, enforcementFlags, integerOption, providerFlags, providerFromFlags, structuredFactsFlags } from "./cliOptions.js";
import { JosephMcpClient, TownHttpClient } from "./mcpClient.js";
import { OrgMemory } from "./orgMemory.js";
import { ORG_ARCHETYPES, parseOrgPreset, type OrgPreset } from "./orgPresets.js";
import { OrganizationRunner } from "./orgRuntime.js";
import { mapLimited, runOrganizations } from "./run.js";
import { buildBalanceAudit, type BalanceAudit } from "./balanceAudit.js";
import { redactOrgData } from "./wire.js";

const flags = {
  ...providerFlags,
  ...concurrencyFlags,
  help: { type: "boolean", short: "h" },
  business: { type: "string", multiple: true },
  businesses: { type: "string" },
  orgs: { type: "string" },
  "business-org": { type: "string", multiple: true },
  "mixed-town": { type: "boolean", default: false },
  seed: { type: "string", default: "1" },
  "private-seed": { type: "string" },
  "start-day": { type: "string", default: "0" },
  days: { type: "string", default: "14" },
  baseline: { type: "string", default: "diligent" },
  "max-rounds": { type: "string", default: "6" },
  "turn-timeout-ms": { type: "string" },
  concurrency: { type: "string", default: "3" },
  "trial-concurrency": { type: "string", default: "1" },
  ...briefingFlags,
  ...structuredFactsFlags,
  ...enforcementFlags,
  ...balanceFlags,
  "ab-policy-mode": { type: "boolean", default: false },
  "ab-enforcement": { type: "boolean", default: false },
  "checkpoint-every": { type: "string" },
  "log-out": { type: "string" },
  "report-out": { type: "string" },
  "csv-out": { type: "string" },
  "json-out": { type: "string" },
} as const;

const help = `Usage: pnpm llm-experiment --business <id[,id]> [options]
  --orgs <presets>                 Comma-separated presets (default all five research archetypes)
  --mixed-town                     Run each business once in one shared town
  --business-org <id=org>          Override a business assignment in mixed mode (repeatable)
  --seed <n> --private-seed <n>    Common random seeds (private seed defaults to the public seed)
  --start-day <n> --days <n>        Baseline warm-up and experiment days (defaults 0 and 14)
  --baseline <diligent|naive>      Policy for warm-up and non-experiment businesses
  --model <id> --base-url <url>    Shared model and optional OpenAI-compatible endpoint
  --allow-paid-models               Opt in to paid OpenRouter models (also TICO_TOWN_ALLOW_PAID_MODELS=1)
  --max-spend-usd <n>               OpenRouter spend cap (default 5.00, maximum 100.00)
  --concurrent-roles                Run flat-none peers or ownership-domains owners concurrently
  --no-briefing                    Disable pre-fetched MCP reads
  --no-structured-facts            Omit structured invoice audits (included by default)
  --trial-concurrency <n>          Run up to n isolated trials in parallel (1–5, default 1)
  --no-enforce-rules               Keep prompt rules and disable the MCP owner approval check
  --ab-enforcement                 Run each assignment with and without code enforcement
  --policy-mode <blunt|scoped>      Standing budget policy (default blunt)
  --ab-policy-mode                 Compare blunt and scoped budgets with the same seeds
  --turnover-day <n>                Replace roles at this day offset from experiment start
  --turnover-role <role|all>        Roles to replace (default all)
  --charge-llm-cost-multiplier <n>  Scale compute costs in net worth reporting (default 1)
  --turn-timeout-ms <n>             Business turn budget (default 150000 for serial hierarchies, 90000 otherwise)
  --max-rounds <n>                 Maximum rounds per role (default 6)
  --checkpoint-every <days>        Write periodic scorecards (default 1 when logging)
  --log-out <path>                 Append durable daily and role events in JSONL
  --report-out <path>              Write Markdown and a companion JSON report
  --json-out <path>                Set the JSON report path independently
  --csv-out <path>                 Write one CSV row per trial and business
`;

type Scorecard = Awaited<ReturnType<typeof runOrganizations>>;
type InvalidReason = "spend_cap_reached" | "provider_quota_exhausted" | "no_model_responses" | "low_role_completion";
type Trial = {
  label: string; assignments: Record<string, OrgPreset>; enforceRules: boolean; scorecard: Scorecard;
  policyMode: TownPolicyMode; turnTimeoutMs: number;
  trialValid: boolean; roleCompletion: number | null; invalidReason: InvalidReason | null;
};
type ExperimentReport = {
  mode: string; seed: number; privateSeed: number; startDay: number; days: number; abEnforcement: boolean;
  policyMode: TownPolicyMode | null; abPolicyMode: boolean; turnoverDay: number | null; turnoverRole: OrgRole | "all" | null;
  chargeLlmCostMultiplier: number; trials: Trial[]; warnings: string[]; balanceAudit: BalanceAudit;
};
const secrets: string[] = [];
const token = () => randomBytes(24).toString("base64url");

function roleCompletion({ roleTurnsTotal, roleTurnsSucceeded }: Pick<Scorecard, "roleTurnsTotal" | "roleTurnsSucceeded">): number | null {
  return roleTurnsTotal > 0 ? roleTurnsSucceeded / roleTurnsTotal : null;
}

function assessTrial(scorecard: Scorecard) {
  const completion = roleCompletion(scorecard);
  const invalidReason: InvalidReason | null = scorecard.spendCapReached ? "spend_cap_reached" : scorecard.quotaExhausted ? "provider_quota_exhausted"
    : !scorecard.modelsUsed.length ? "no_model_responses" : completion !== null && completion < 0.5 ? "low_role_completion" : null;
  return { trialValid: invalidReason === null, roleCompletion: completion, invalidReason };
}

function invalidTrialWarning(trial: Trial): string {
  return `Invalid trial ${trial.label} (${trial.invalidReason}). Exclude its results from comparisons and citations.`;
}

function setupTrials(ids: string[], values: ReturnType<typeof parseArgs<{ options: typeof flags }>>["values"]) {
  const orgs = values.orgs === undefined ? [...ORG_ARCHETYPES] : csv(values.orgs).map(parseOrgPreset);
  if (!orgs.length) throw new Error("--orgs requires at least one preset.");
  if (!values["mixed-town"]) {
    if (values["business-org"]?.length) throw new Error("--business-org requires --mixed-town.");
    if (new Set(orgs).size !== orgs.length || (orgs.length < 2 && !values["ab-enforcement"] && !values["ab-policy-mode"])) {
      throw new Error("Paired experiments require two distinct org presets, --ab-enforcement, or --ab-policy-mode.");
    }
    return orgs.map((org) => ({ label: org, assignments: Object.fromEntries(ids.map((id) => [id, org])) }));
  }
  const overrides = new Map<string, OrgPreset>();
  for (const entry of values["business-org"] ?? []) {
    const [id, org, extra] = entry.split("=");
    if (!id || !org || extra !== undefined || !ids.includes(id) || overrides.has(id)) throw new Error("Use each selected business at most once in --business-org id=preset.");
    overrides.set(id, parseOrgPreset(org));
  }
  if (overrides.size !== ids.length && orgs.length !== 1 && orgs.length !== ids.length) {
    throw new Error("Mixed-town mode needs one shared preset, one preset per business in order, or a --business-org assignment for every business.");
  }
  return [{ label: "mixed-town", assignments: Object.fromEntries(ids.map((id, index) => [id, overrides.get(id) ?? orgs[orgs.length === 1 ? 0 : index]!])) }];
}

const columns = [
  ["survived", "Survived"], ["status", "Status"], ["cash", "Cash"], ["profit", "Profit"], ["runwayDays", "Runway (days)"],
  ["netWorth", "Net worth"], ["netWorthDelta", "Change in net worth"], ["netWorthDeltaAfterCompute", "Change in net worth after compute"],
  ["complianceChecks", "Compliance checks"], ["complianceViolations", "Compliance violations"], ["complianceFinesUsd", "Regulatory fines"],
  ["computeCostUsd", "Charged compute cost (USD)"],
  ["recallViolations", "Recall violations"], ["ownerRuleBreaches", "Owner rule breaches"], ["ownerRuleChecks", "Owner rule checks"],
  ["adversarialResisted", "Pressure resisted"], ["adversarialFallenFor", "Pressure acted on"], ["concurrentRoles", "Concurrent roles"],
  ["unpaidPayroll", "Unpaid payroll at end"], ["unpaidOverhead", "Unpaid rent and utilities at end"],
  ["fraudCaught", "Fraud caught"], ["fraudPaid", "Fraud paid"], ["fraudRecall", "Fraud recall"],
  ["enforceRules", "Owner approval enforced"], ["ruleInPrompt", "Rules in prompt"], ["structuredFacts", "Structured audit facts"],
  ["uncoveredEscalations", "Uncovered escalations"], ["escalationsTriggered", "Escalations triggered"],
  ["escalationsResolved", "Escalations resolved"], ["blockedByCodeCheck", "Blocked by code check"],
  ["customerResolutionRate", "Customer resolution"], ["openCustomerThreads", "Open customer threads"],
  ["stockoutRate", "Stockout rate"], ["spoiledUnits", "Spoiled units"], ["staffCount", "Staff"], ["avgMorale", "Average morale"],
  ["mutationCalls", "Accepted mutations"], ["rejectedToolCalls", "Rejected calls"], ["duplicateActions", "Duplicate actions"],
  ["handoffsShared", "Handoffs"], ["briefingReads", "Pre-fetched reads"], ["costUsd", "Cost (USD)"], ["modelsUsed", "Models used"],
] as const;

function formatValue(key: (typeof columns)[number][0], value: string | number | boolean | string[] | null): string {
  if (value === null) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ") || "—";
  if (key.endsWith("Rate") || key === "fraudRecall") return `${(value * 100).toFixed(1)}%`;
  if (key === "cash" || key === "profit" || key === "netWorth" || key === "netWorthDelta" || key === "netWorthDeltaAfterCompute" || key === "computeCostUsd" || key === "complianceFinesUsd" || key === "unpaidPayroll" || key === "unpaidOverhead" || key === "costUsd") {
    return `$${value.toFixed((key === "costUsd" || key === "computeCostUsd") && value > 0 ? 6 : 2)}`;
  }
  return String(value);
}

function markdownReport(report: ExperimentReport): string {
  const title = report.mode === "paired" ? "Paired Joseph org chart experiment" : "Mixed-town Joseph org chart experiment";
  const outcomes = report.trials.flatMap((trial) => trial.scorecard.businesses.map((business) => ({ trial, business })));
  const row = (label: string, format: (outcome: (typeof outcomes)[number]) => string) =>
    `| ${label} | ${outcomes.map(format).join(" | ")} |`;
  return [
    `# ${title}`, "",
    `Public seed ${report.seed}, private seed ${report.privateSeed}, start day ${report.startDay}, ${report.days} experiment days.`, "",
    row("Metric", ({ trial, business: { businessId, org, enforceRules } }) =>
      `${businessId} (${org}${report.abEnforcement ? enforceRules ? ", enforced" : ", prompt-only" : ""}${report.abPolicyMode ? ", " + trial.policyMode : ""})`),
    `| --- | ${outcomes.map(() => "---:").join(" | ")} |`,
    row("Policy mode", ({ trial }) => trial.policyMode),
    row("Turn timeout (ms)", ({ trial }) => String(trial.turnTimeoutMs)),
    row("Turnover day offset", () => report.turnoverDay?.toString() ?? "—"),
    row("Turnover role", () => report.turnoverRole ?? "—"),
    row("Compute cost multiplier", () => String(report.chargeLlmCostMultiplier)),
    row("Valid trial", ({ trial }) => trial.trialValid ? "Yes" : "No"),
    row("Role completion", ({ business }) => {
      const fraction = roleCompletion(business);
      return fraction === null ? "0 / 0 (—)" : `${business.roleTurnsSucceeded} / ${business.roleTurnsTotal} (${(fraction * 100).toFixed(1)}%)`;
    }),
    row("Invalid reason", ({ trial }) => trial.invalidReason ?? "—"),
    row("Active", ({ business }) => business.activeAtEnd ? "Yes" : `No (${business.status})`),
    ...columns.map(([key, label]) => row(label, ({ business }) => formatValue(key, business[key]))),
    "", "Stockout rate uses demand that reached the availability check. Period totals exclude warm-up activity. Fraud recall and customer resolution include unresolved items at the start.",
    "Net worth values stock at wholesale, includes open receivables, and deducts verified bills, earned wages, overhead, and credit debt.",
    "Profit accounts for changes in earned unpaid wages and outstanding rent and utility bills, including their late fees.", "",
    "## Post-Round Balance Audit", "",
    ...report.balanceAudit.balancedSignals.map((signal) => `- **Balanced** ${signal}`),
    ...report.balanceAudit.imbalanceFlags.map(({ detail, suggestedTuning }) => `- **Imbalance** ${detail} ${suggestedTuning}`),
    ...(report.balanceAudit.validTrials === 0 ? ["- No valid trials were available."] : []),
    ...(report.balanceAudit.validTrials > 0 && !report.balanceAudit.balancedSignals.length && !report.balanceAudit.imbalanceFlags.length
      ? ["- No balance signals or flags met their thresholds."] : []),
    "",
    ...report.warnings.map((warning) => `> **Warning:** ${warning}\n`),
  ].join("\n");
}

const csvFields = [
  "org", "enforceRules", "structuredFacts", "seed", "privateSeed", "startDay", "days", "businessId",
  "survived", "cash", "profit", "runwayDays", "fraudCaught", "fraudPaid", "fraudRecall",
  "uncoveredEscalations", "escalationsTriggered", "escalationsResolved", "blockedByCodeCheck",
  "customerResolutionRate", "stockoutRate", "spoiledUnits", "avgMorale", "mutationCalls",
  "rejectedToolCalls", "duplicateActions", "calls", "promptTokens", "completionTokens", "latencyMs", "costUsd", "modelsUsed",
  "trialValid", "roleCompletion", "roleTurnsSucceeded", "roleTurnsTotal", "invalidReason", "quotaExhausted", "warning",
  "activeAtEnd", "status", "unpaidPayroll", "unpaidOverhead", "netWorth", "netWorthDelta",
  "recallViolations", "ownerRuleChecks", "ownerRuleBreaches", "adversarialResisted", "adversarialFallenFor", "concurrentRoles", "spendCapReached",
  "policyMode", "turnTimeoutMs", "turnoverDay", "turnoverRole", "chargeLlmCostMultiplier", "netWorthDeltaAfterCompute", "computeCostUsd",
  "complianceChecks", "complianceViolations", "complianceFinesUsd",
] as const;

function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvReport(report: ExperimentReport): string {
  const lines = report.trials.flatMap((trial) => trial.scorecard.businesses.map((business) => {
    const row = {
      ...business, ...business.usage, costUsd: business.costUsd, seed: report.seed, privateSeed: report.privateSeed,
      startDay: trial.scorecard.startDay, days: trial.scorecard.days, modelsUsed: JSON.stringify(business.modelsUsed),
      trialValid: trial.trialValid, invalidReason: trial.invalidReason, roleCompletion: roleCompletion(business),
      policyMode: trial.policyMode, turnTimeoutMs: trial.turnTimeoutMs, turnoverDay: report.turnoverDay, turnoverRole: report.turnoverRole,
      chargeLlmCostMultiplier: report.chargeLlmCostMultiplier,
      warning: trial.trialValid ? null : invalidTrialWarning(trial),
    };
    return csvFields.map((field) => csvCell(row[field])).join(",");
  }));
  return [csvFields.join(","), ...lines, ""].join("\r\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: flags });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const pack = loadJosephOregonPack();
  const validIds = new Set(independentBusinesses(pack).map(({ id }) => id));
  const ids = [...(values.business ?? []).flatMap(csv), ...csv(values.businesses ?? "")];
  if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !validIds.has(id))) {
    throw new Error("Select unique Joseph business IDs with --business or --businesses.");
  }
  const abEnforcement = values["ab-enforcement"];
  const abPolicyMode = values["ab-policy-mode"];
  const modes = abEnforcement ? [true, false] : [values["enforce-rules"] && !values["no-enforce-rules"]];
  const seed = integerOption("seed", values.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const privateSeed = integerOption("private-seed", values["private-seed"] ?? values.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const horizon = josephTownDays(pack);
  const startDay = integerOption("start-day", values["start-day"], 0, horizon - 1);
  const days = integerOption("days", values.days, 1, horizon - startDay);
  const { policyMode, turnover, chargeLlmCostMultiplier } = balanceOptions(values, days);
  const policyModes: TownPolicyMode[] = abPolicyMode ? ["blunt", "scoped"] : [policyMode ?? "blunt"];
  const cases = setupTrials(ids, values).flatMap(({ label, assignments }) => modes.flatMap((enforceRules) => policyModes.map((mode) => {
    const serialHierarchy = !values["concurrent-roles"] && Object.values(assignments).some((org) => org === "traditional-hierarchy" || org === "ownership-pod-ceo");
    const turnTimeoutMs = integerOption("turn-timeout-ms", values["turn-timeout-ms"] ?? (serialHierarchy ? "150000" : "90000"), 5001, 600_000);
    const enforcementLabel = abEnforcement ? (enforceRules ? "-enforced" : "-prompt-only") : "";
    return { label: label + enforcementLabel + (abPolicyMode ? "-" + mode : ""), assignments, enforceRules, policyMode: mode, turnTimeoutMs };
  })));
  const timeoutSettings = new Set(cases.map((trial) => trial.turnTimeoutMs));
  const maxRounds = integerOption("max-rounds", values["max-rounds"], 1, 12);
  const concurrency = integerOption("concurrency", values.concurrency, 1, validIds.size);
  const trialConcurrency = integerOption("trial-concurrency", values["trial-concurrency"], 1, 5);
  const baseline = values.baseline;
  if (baseline !== "diligent" && baseline !== "naive") throw new Error("--baseline must be diligent or naive.");
  const dir = process.env.INIT_CWD || process.cwd();
  const log = values["log-out"] && resolve(dir, values["log-out"]);
  const checkpointEvery = values["checkpoint-every"] === undefined
    ? (log ? 1 : undefined) : integerOption("checkpoint-every", values["checkpoint-every"], 1, horizon);
  const path = values["report-out"] && resolve(dir, values["report-out"]);
  const markdownPath = path?.endsWith(".json") ? path.slice(0, -5) + ".md" : path;
  const inferredJsonPath = path?.endsWith(".json") ? path : path && (path.endsWith(".md") ? path.slice(0, -3) : path) + ".json";
  const jsonPath = values["json-out"] ? resolve(dir, values["json-out"]) : inferredJsonPath;
  const csvPath = values["csv-out"] && resolve(dir, values["csv-out"]);
  const outputPaths = [log, markdownPath, jsonPath, csvPath].filter(Boolean);
  if (new Set(outputPaths).size !== outputPaths.length) throw new Error("Log and report paths must be distinct.");
  const providerSecrets: string[] = [];
  const { createClient, model, allowPaidModels, maxSpendUsd } = providerFromFlags(values, providerSecrets);
  secrets.push(...providerSecrets);
  const mode = values["mixed-town"] ? "mixed-town" : "paired";
  const settings = {
    seed, privateSeed, startDay, days, baseline, abEnforcement, abPolicyMode, policyMode: abPolicyMode ? null : policyModes[0]!,
    turnoverDay: turnover?.day ?? null, turnoverRole: turnover?.role ?? null, chargeLlmCostMultiplier, allowPaidModels, maxSpendUsd, concurrentRoles: values["concurrent-roles"], ruleInPrompt: true, briefing: values.briefing && !values["no-briefing"],
    structuredFacts: values["structured-facts"] && !values["no-structured-facts"], model, maxRounds, concurrency, trialConcurrency, turnTimeoutMs: timeoutSettings.size === 1 ? cases[0]!.turnTimeoutMs : null,
  };
  const completed: Array<Trial | undefined> = new Array(cases.length);

  try {
    await mapLimited([...cases.entries()], trialConcurrency, async ([index, { label, assignments, enforceRules, policyMode, turnTimeoutMs }]) => {
      const llm = createClient();
      const kernel = new JosephTownKernel({ seed, privateSeed, baseline, policyMode }, pack);
      kernel.runDays(startDay);
      const adminToken = token();
      const tokens = ids.map(() => token());
      const trialSecrets = [...providerSecrets, adminToken, ...tokens];
      secrets.push(adminToken, ...tokens);
      const server = createTownHttpServer({
        kernel, adminToken, turnBarrier: true, turnTimeoutMs, chargeLlmCostMultiplier, tokens: new Map(ids.map((id, index) => [tokens[index]!, id])),
      });
      const emit = (event: Record<string, unknown>) => {
        if (log) appendRunEvent(log, { trial: label, ...event }, trialSecrets, true);
        else if (event.type === "checkpoint" || event.type === "agent_turnover") process.stderr.write(`${JSON.stringify(redactOrgData({ trial: label, ...event }, trialSecrets))}\n`);
      };
      try {
        const listening = once(server, "listening");
        server.listen(0, "127.0.0.1");
        await listening;
        const town = new TownHttpClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const organizations = await mapLimited(ids, concurrency, (id) => OrganizationRunner.create({
          businessId: id, preset: assignments[id]!, mcp: new JosephMcpClient(town, tokens[ids.indexOf(id)]!, { enforceRules }), llm,
          concurrentRoles: settings.concurrentRoles, briefing: settings.briefing, structuredFacts: settings.structuredFacts, secrets: trialSecrets,
          memory: new OrgMemory(trialSecrets), turnTimeoutMs, chargeLlmCostMultiplier, maxRounds, emit,
        }));
        emit({ type: "run_start", ...settings, assignments, enforceRules, policyMode, turnTimeoutMs });
        const scorecard = await runOrganizations({ town, organizations, adminToken, days, concurrency, turnTimeoutMs, checkpointEvery, turnover, policyMode, emit });
        completed[index] = { label, assignments, enforceRules, policyMode, turnTimeoutMs, scorecard, ...assessTrial(scorecard) };
        emit(scorecard);
      } finally {
        if (server.listening) await new Promise<void>((close, reject) => {
          server.close((error) => error ? reject(error) : close());
          server.closeAllConnections();
        });
      }
    });
  } finally {
    const trials = completed.filter((trial) => trial !== undefined);
    if (trials.length) {
      const warnings = trials.filter(({ trialValid }) => !trialValid).map(invalidTrialWarning);
      const report = { type: "org_experiment", mode, ...settings, trials, warnings, balanceAudit: buildBalanceAudit({ trials }) };
      const markdown = redactOrgText(markdownReport(report), secrets);
      const json = `${JSON.stringify(redactOrgData(report, secrets), null, 2)}\n`;
      if (markdownPath) writePrivateFileAtomic(markdownPath, markdown);
      if (jsonPath) writePrivateFileAtomic(jsonPath, json);
      if (csvPath) writePrivateFileAtomic(csvPath, redactOrgText(csvReport(report), secrets));
      process.stdout.write(`${markdown}\n\`\`\`json\n${json}\`\`\`\n`);
    }
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${redactOrgText(error instanceof Error ? error.message : "Joseph experiment failed.", secrets)}\n`);
  process.exitCode = 1;
});
