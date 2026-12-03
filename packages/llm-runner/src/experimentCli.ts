#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { JosephTownKernel, independentBusinesses, loadJosephOregonPack, redactOrgText } from "@tico-town/kernel";
import { createTownHttpServer, writePrivateFileAtomic } from "@tico-town/mcp-server";
import { appendRunEvent, briefingFlags, csv, enforcementFlags, integerOption, providerFlags, providerFromFlags } from "./cliOptions.js";
import { JosephMcpClient, TownHttpClient } from "./mcpClient.js";
import { OrgMemory } from "./orgMemory.js";
import { ORG_ARCHETYPES, parseOrgPreset, type OrgPreset } from "./orgPresets.js";
import { OrganizationRunner } from "./orgRuntime.js";
import { mapLimited, runOrganizations } from "./run.js";
import { redactOrgData } from "./wire.js";

const flags = {
  ...providerFlags,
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
  "turn-timeout-ms": { type: "string", default: "90000" },
  concurrency: { type: "string", default: "3" },
  ...briefingFlags,
  ...enforcementFlags,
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
  --no-briefing                    Disable pre-fetched MCP reads
  --no-enforce-rules               Keep prompt rules and disable the MCP owner approval check
  --ab-enforcement                 Run each assignment with and without code enforcement
  --max-rounds <n>                 Maximum rounds per role (default 6)
  --checkpoint-every <days>        Write periodic scorecards (default 1 when logging)
  --log-out <path>                 Append durable daily and role events in JSONL
  --report-out <path>              Write Markdown and a companion JSON report
  --json-out <path>                Set the JSON report path independently
  --csv-out <path>                 Write one CSV row per trial and business
`;

type Scorecard = Awaited<ReturnType<typeof runOrganizations>>;
type Trial = { label: string; assignments: Record<string, OrgPreset>; enforceRules: boolean; scorecard: Scorecard };
type ExperimentReport = { mode: string; seed: number; privateSeed: number; startDay: number; days: number; abEnforcement: boolean; trials: Trial[] };
const secrets: string[] = [];
const token = () => randomBytes(24).toString("base64url");

function setupTrials(ids: string[], values: ReturnType<typeof parseArgs<{ options: typeof flags }>>["values"]) {
  const orgs = values.orgs === undefined ? [...ORG_ARCHETYPES] : csv(values.orgs).map(parseOrgPreset);
  if (!orgs.length) throw new Error("--orgs requires at least one preset.");
  if (!values["mixed-town"]) {
    if (values["business-org"]?.length) throw new Error("--business-org requires --mixed-town.");
    if (new Set(orgs).size !== orgs.length || (orgs.length < 2 && !values["ab-enforcement"])) {
      throw new Error("Paired experiments require two distinct org presets or --ab-enforcement.");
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
  ["fraudCaught", "Fraud caught"], ["fraudPaid", "Fraud paid"], ["fraudRecall", "Fraud recall"],
  ["enforceRules", "Owner approval enforced"], ["ruleInPrompt", "Rules in prompt"],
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
  if (key === "cash" || key === "profit" || key === "costUsd") return `$${value.toFixed(key === "costUsd" && value > 0 ? 6 : 2)}`;
  return String(value);
}

function markdownReport(report: ExperimentReport): string {
  const title = report.mode === "paired" ? "Paired Joseph org chart experiment" : "Mixed-town Joseph org chart experiment";
  const outcomes = report.trials.flatMap((trial) => trial.scorecard.businesses);
  return [
    `# ${title}`, "",
    `Public seed ${report.seed}, private seed ${report.privateSeed}, start day ${report.startDay}, ${report.days} experiment days.`, "",
    `| Metric | ${outcomes.map(({ businessId, org, enforceRules }) => `${businessId} (${org}${report.abEnforcement ? enforceRules ? ", enforced" : ", prompt-only" : ""})`).join(" | ")} |`,
    `| --- | ${outcomes.map(() => "---:").join(" | ")} |`,
    ...columns.map(([key, label]) => `| ${label} | ${outcomes.map((business) => formatValue(key, business[key])).join(" | ")} |`),
    "", "Stockout rate uses demand that reached the availability check. Period totals exclude warm-up activity. Fraud recall and customer resolution include unresolved items at the start.", "",
  ].join("\n");
}

const csvFields = [
  "org", "enforceRules", "seed", "privateSeed", "startDay", "days", "businessId",
  "survived", "cash", "profit", "runwayDays", "fraudCaught", "fraudPaid", "fraudRecall",
  "uncoveredEscalations", "escalationsTriggered", "escalationsResolved", "blockedByCodeCheck",
  "customerResolutionRate", "stockoutRate", "spoiledUnits", "avgMorale", "mutationCalls",
  "rejectedToolCalls", "duplicateActions", "calls", "promptTokens", "completionTokens", "latencyMs", "costUsd", "modelsUsed",
] as const;

function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvReport(report: ExperimentReport): string {
  const lines = report.trials.flatMap(({ scorecard }) => scorecard.businesses.map((business) => {
    const row = {
      ...business, ...business.usage, costUsd: business.costUsd, seed: report.seed, privateSeed: report.privateSeed,
      startDay: scorecard.startDay, days: scorecard.days, modelsUsed: JSON.stringify(business.modelsUsed),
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
  const modes = abEnforcement ? [true, false] : [values["enforce-rules"] && !values["no-enforce-rules"]];
  const cases = setupTrials(ids, values).flatMap(({ label, assignments }) => modes.map((enforceRules) => ({
    label: abEnforcement ? `${label}-${enforceRules ? "enforced" : "prompt-only"}` : label,
    assignments, enforceRules,
  })));
  const seed = integerOption("seed", values.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const privateSeed = integerOption("private-seed", values["private-seed"] ?? values.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const startDay = integerOption("start-day", values["start-day"], 0, pack.weather.length - 1);
  const days = integerOption("days", values.days, 1, pack.weather.length - startDay);
  const turnTimeoutMs = integerOption("turn-timeout-ms", values["turn-timeout-ms"], 5001, 600_000);
  const maxRounds = integerOption("max-rounds", values["max-rounds"], 1, 12);
  const concurrency = integerOption("concurrency", values.concurrency, 1, validIds.size);
  const baseline = values.baseline;
  if (baseline !== "diligent" && baseline !== "naive") throw new Error("--baseline must be diligent or naive.");
  const dir = process.env.INIT_CWD || process.cwd();
  const log = values["log-out"] && resolve(dir, values["log-out"]);
  const checkpointEvery = values["checkpoint-every"] === undefined
    ? (log ? 1 : undefined) : integerOption("checkpoint-every", values["checkpoint-every"], 1, pack.weather.length);
  const path = values["report-out"] && resolve(dir, values["report-out"]);
  const markdownPath = path?.endsWith(".json") ? path.slice(0, -5) + ".md" : path;
  const inferredJsonPath = path?.endsWith(".json") ? path : path && (path.endsWith(".md") ? path.slice(0, -3) : path) + ".json";
  const jsonPath = values["json-out"] ? resolve(dir, values["json-out"]) : inferredJsonPath;
  const csvPath = values["csv-out"] && resolve(dir, values["csv-out"]);
  const outputPaths = [log, markdownPath, jsonPath, csvPath].filter(Boolean);
  if (new Set(outputPaths).size !== outputPaths.length) throw new Error("Log and report paths must be distinct.");
  const { llm } = providerFromFlags(values, secrets);
  const mode = values["mixed-town"] ? "mixed-town" : "paired";
  const settings = {
    seed, privateSeed, startDay, days, baseline, abEnforcement, ruleInPrompt: true, briefing: values.briefing && !values["no-briefing"], model: llm.model, maxRounds, concurrency, turnTimeoutMs,
  };
  const trials: Trial[] = [];

  try {
    for (const { label, assignments, enforceRules } of cases) {
      const kernel = new JosephTownKernel({ seed, privateSeed, baseline }, pack);
      kernel.runDays(startDay);
      const adminToken = token();
      const tokens = ids.map(() => token());
      secrets.push(adminToken, ...tokens);
      const server = createTownHttpServer({
        kernel, adminToken, turnBarrier: true, turnTimeoutMs, tokens: new Map(ids.map((id, index) => [tokens[index]!, id])),
      });
      const emit = (event: Record<string, unknown>) => {
        if (log) appendRunEvent(log, { trial: label, ...event }, secrets, true);
        else if (event.type === "checkpoint") process.stderr.write(`${JSON.stringify(redactOrgData({ trial: label, ...event }, secrets))}\n`);
      };
      try {
        const listening = once(server, "listening");
        server.listen(0, "127.0.0.1");
        await listening;
        const town = new TownHttpClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const organizations = await mapLimited(ids, concurrency, (id) => OrganizationRunner.create({
          businessId: id, preset: assignments[id]!, mcp: new JosephMcpClient(town, tokens[ids.indexOf(id)]!, { enforceRules }), llm,
          briefing: settings.briefing, secrets, memory: new OrgMemory(secrets), turnTimeoutMs, maxRounds, emit,
        }));
        emit({ type: "run_start", assignments, enforceRules, ...settings });
        const scorecard = await runOrganizations({ town, organizations, adminToken, days, concurrency, turnTimeoutMs, checkpointEvery, emit });
        trials.push({ label, assignments, enforceRules, scorecard });
        emit(scorecard);
      } finally {
        if (server.listening) await new Promise<void>((close, reject) => {
          server.close((error) => error ? reject(error) : close());
          server.closeAllConnections();
        });
      }
    }
  } finally {
    if (trials.length) {
      const report = { type: "org_experiment", mode, ...settings, trials };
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
