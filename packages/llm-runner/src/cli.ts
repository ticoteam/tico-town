#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { JOSEPH_FOUR_YEAR_DAYS, redactOrgText } from "@tico-town/kernel";
import { JosephMcpClient, TownHttpClient } from "./mcpClient.js";
import { appendRunEvent, balanceFlags, balanceOptions, briefingFlags, concurrencyFlags, csv, enforcementFlags, integerOption as number, providerFlags, providerFromFlags, structuredFactsFlags } from "./cliOptions.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, FREE_OPENROUTER_MODELS } from "./openrouter.js";
import { OrgMemory } from "./orgMemory.js";
import { ORG_PRESETS, parseOrgPreset, type OrgPreset } from "./orgPresets.js";
import { OrganizationRunner } from "./orgRuntime.js";
import { mapLimited, runOrganizations } from "./run.js";
import { redactOrgData } from "./wire.js";

const flags = {
  help: { type: "boolean", short: "h" },
  url: { type: "string", default: "http://127.0.0.1:8787" },
  "tokens-dir": { type: "string" },
  businesses: { type: "string" },
  org: { type: "string", default: "auto" },
  "business-org": { type: "string", multiple: true },
  ...providerFlags,
  ...concurrencyFlags,
  "turn-timeout-ms": { type: "string", default: "90000" },
  "clock-wait-ms": { type: "string", default: "300000" },
  "max-rounds": { type: "string", default: "6" },
  ...briefingFlags,
  ...structuredFactsFlags,
  ...enforcementFlags,
  ...balanceFlags,
  "checkpoint-every": { type: "string" },
  days: { type: "string", default: "7" },
  concurrency: { type: "string", default: "3" },
  "drive-clock": { type: "boolean", default: false },
  "log-out": { type: "string" },
  "memory-dir": { type: "string" },
} as const;

const help = `Usage: pnpm llm-run --tokens-dir ./split [options]
  --url <origin>                     Joseph server (default http://127.0.0.1:8787)
  --businesses <ids>                 Comma-separated business IDs (default all Tico token files)
  --org <preset>                     Default composition (default auto)
                                    ${ORG_PRESETS.join(", ")}
  --business-org <id=composition>    Per-business override (repeatable, takes priority over JOSEPH_LLM_BUSINESS_ORGS)
  --model <id>                       Primary model (default ${FREE_OPENROUTER_MODELS[0]})
  --base-url <url>                   OpenAI-compatible API base (default OpenRouter)
  --fallback-models <ids>            Comma-separated fallback models
  --api-key-env <name>                API key environment variable (default OPENROUTER_API_KEY)
  --allow-insecure-http              Allow credentials over HTTP on a trusted private network
  --referer <url>                    Optional OpenRouter HTTP-Referer header
  --max-tokens <n> --max-rounds <n>   Model output and per-role round limits
  --request-timeout-ms <n>           Model request timeout (default ${DEFAULT_REQUEST_TIMEOUT_MS})
  --turn-timeout-ms <n>              Total business turn budget (default 90000)
  --days <n> --concurrency <n>        Run length and parallel businesses (defaults 7 and 3)
  --drive-clock                      Step one day after all MCP businesses finish
  --clock-wait-ms <n>                External clock wait in passive mode (default 300000)
  --allow-paid-models               Opt in to paid OpenRouter models (also TICO_TOWN_ALLOW_PAID_MODELS=1)
  --max-spend-usd <n>               OpenRouter spend cap (default 5.00, maximum 100.00)
  --concurrent-roles                Run flat-none peers or ownership-domains owners concurrently
  --no-briefing                      Skip pre-fetched morning reads
  --no-structured-facts              Omit structured invoice audits (included by default)
  --no-enforce-rules                 Keep prompt rules and disable the MCP owner approval check
  --policy-mode <blunt|scoped>       Require the remote server to use this standing budget policy
  --turnover-day <n>                 Replace roles at this day offset from run start
  --turnover-role <role|all>         Roles to replace (default all)
  --charge-llm-cost-multiplier <n>   Scale compute costs in net worth reporting (default 1)
  --checkpoint-every <days>         Write daily progress and periodic scorecards
  --log-out <path>                   Append private JSONL run events and the final scorecard
  --memory-dir <path>                Save rolling business memory between processes
`;

const validId = (id: string) => /^[a-z\d]+(?:-[a-z\d]+)*$/.test(id);

function businessOrgOverrides(entries: string[], selected: string[], source: "JOSEPH_LLM_BUSINESS_ORGS" | "--business-org") {
  const overrides = new Map<string, OrgPreset>();
  for (const entry of entries) {
    const [id, org, extra] = entry.split("=");
    if (!id || !validId(id) || !org || extra !== undefined) throw new Error(`Use id=preset in ${source}.`);
    const preset = parseOrgPreset(org);
    if (!selected.includes(id)) {
      if (source === "JOSEPH_LLM_BUSINESS_ORGS") continue;
      throw new Error(`Business "${id}" in ${source} must be selected.`);
    }
    if (overrides.has(id)) throw new Error(`Use each selected business at most once in ${source}.`);
    overrides.set(id, preset);
  }
  return overrides;
}

async function tokenFile(path: string, optional = false): Promise<string | undefined> {
  const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === "ENOENT") return undefined;
    throw new Error("Could not read a required Joseph bearer token file.");
  });
  if (content === undefined) return undefined;
  const token = content.trim();
  if (!/^[\w.+/~=-]{16,512}$/.test(token)) throw new Error("A Joseph bearer token file was invalid.");
  return token;
}

const secrets: string[] = [];

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({ options: flags }));
  } catch {
    throw new Error("Invalid runner options. Run pnpm llm-run --help.");
  }
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const tokensDir = values["tokens-dir"];
  if (!tokensDir) throw new Error("--tokens-dir is required.");
  const invocationDir = process.env.INIT_CWD || process.cwd();
  const root = resolve(invocationDir, tokensDir);
  const { createClient, allowInsecureHttp, allowPaidModels, maxSpendUsd } = providerFromFlags(values, secrets);
  const llm = createClient();
  const town = new TownHttpClient(values.url, { allowInsecureHttp });
  const turnTimeoutMs = number("turn-timeout-ms", values["turn-timeout-ms"], 5001, 600_000);
  const maxRounds = number("max-rounds", values["max-rounds"], 1, 12);
  const concurrency = number("concurrency", values.concurrency, 1, 39);
  const days = number("days", values.days, 1, JOSEPH_FOUR_YEAR_DAYS);
  const { policyMode, turnover, chargeLlmCostMultiplier } = balanceOptions(values, days);
  const clockWaitMs = number("clock-wait-ms", values["clock-wait-ms"], 500, 600_000);
  const defaultOrg = parseOrgPreset(values.org);
  const ticoDir = join(root, "tico");
  const ids = values.businesses !== undefined ? csv(values.businesses) : (await readdir(ticoDir)).filter((name) => name.endsWith(".token")).map((name) => name.slice(0, -6)).sort();
  if (!ids.length || ids.length > 39 || ids.some((id) => !validId(id)) || new Set(ids).size !== ids.length) throw new Error("Select unique Joseph business IDs with corresponding Tico token files.");
  const overrides = new Map([
    ...businessOrgOverrides(csv(process.env.JOSEPH_LLM_BUSINESS_ORGS ?? ""), ids, "JOSEPH_LLM_BUSINESS_ORGS"),
    ...businessOrgOverrides(values["business-org"] ?? [], ids, "--business-org"),
  ]);
  const statsToken = await tokenFile(join(root, "admin.token"), !values["drive-clock"]);
  const adminToken = values["drive-clock"] ? statsToken : undefined;
  const tokens = await Promise.all(ids.map(async (id) => (await tokenFile(join(ticoDir, `${id}.token`)))!));
  secrets.push(...tokens, ...(statsToken ? [statsToken] : []));
  if (new Set(tokens).size !== tokens.length || (statsToken && tokens.includes(statsToken))) throw new Error("Use a distinct token for every business and for the clock.");
  const log = values["log-out"] && resolve(invocationDir, values["log-out"]);
  const checkpointEvery = values["checkpoint-every"] === undefined
    ? undefined : number("checkpoint-every", values["checkpoint-every"], 1, JOSEPH_FOUR_YEAR_DAYS);
  const memoryDir = values["memory-dir"] && resolve(invocationDir, values["memory-dir"]);
  const emit = (event: Record<string, unknown>) => {
    if (log) appendRunEvent(log, event, secrets, checkpointEvery !== undefined);
    if (event.type === "scorecard" || !log) process.stdout.write(`${JSON.stringify(redactOrgData(event, secrets))}\n`);
  };
  const enforceRules = values["enforce-rules"] && !values["no-enforce-rules"];
  const structuredFacts = values["structured-facts"] && !values["no-structured-facts"];
  const organizations = await mapLimited(ids, concurrency, async (id) => OrganizationRunner.create({
    businessId: id, preset: overrides.get(id) ?? defaultOrg,
    mcp: new JosephMcpClient(town, tokens[ids.indexOf(id)]!, { enforceRules }), llm, maxRounds, turnTimeoutMs, secrets, emit, briefing: values.briefing && !values["no-briefing"],
    structuredFacts, chargeLlmCostMultiplier, concurrentRoles: values["concurrent-roles"], memory: await OrgMemory.open(id, secrets, memoryDir || undefined),
  }));
  emit({ type: "run_start", organizations: organizations.map(({ businessId, composition, enforceRules }) => ({ businessId, composition, enforceRules })), days, policyMode: organizations[0]?.policyMode, turnoverDay: turnover?.day ?? null, turnoverRole: turnover?.role ?? null, chargeLlmCostMultiplier, structuredFacts, concurrentRoles: values["concurrent-roles"], allowPaidModels, maxSpendUsd });
  emit(await runOrganizations({
    town, organizations, adminToken, statsToken, days, concurrency, turnTimeoutMs, clockWaitMs, checkpointEvery, policyMode, turnover,
    ...(checkpointEvery === undefined ? {} : { emit }),
  }));
}

void main().catch((error: unknown) => {
  process.stderr.write(`${redactOrgText(error instanceof Error ? error.message : "Joseph runner failed.", secrets)}\n`);
  process.exitCode = 1;
});
