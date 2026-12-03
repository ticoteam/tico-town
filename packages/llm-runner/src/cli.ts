#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { redactOrgText } from "@tico-town/kernel";
import { JosephMcpClient, TownHttpClient } from "./mcpClient.js";
import { OPENROUTER_URL, OpenRouterClient, isOpenRouterUrl } from "./openrouter.js";
import { OrgMemory } from "./orgMemory.js";
import { ORG_PRESETS, type OrgPreset } from "./orgPresets.js";
import { OrganizationRunner } from "./orgRuntime.js";
import { mapLimited, runOrganizations } from "./run.js";
import { httpUrl, redactOrgData } from "./wire.js";

const flags = {
  help: { type: "boolean", short: "h" },
  url: { type: "string", default: "http://127.0.0.1:8787" },
  "tokens-dir": { type: "string" },
  businesses: { type: "string" },
  org: { type: "string", default: "auto" },
  "business-org": { type: "string", multiple: true },
  model: { type: "string" },
  "base-url": { type: "string", default: process.env.LLM_BASE_URL },
  "fallback-models": { type: "string" },
  "api-key-env": { type: "string" },
  "allow-insecure-http": { type: "boolean", default: false },
  referer: { type: "string" },
  "max-tokens": { type: "string", default: "1800" },
  "request-timeout-ms": { type: "string", default: "20000" },
  "turn-timeout-ms": { type: "string", default: "90000" },
  "clock-wait-ms": { type: "string", default: "300000" },
  "max-rounds": { type: "string", default: "6" },
  days: { type: "string", default: "7" },
  concurrency: { type: "string", default: "3" },
  "drive-clock": { type: "boolean", default: false },
  "log-out": { type: "string" },
  "memory-dir": { type: "string" },
} as const;

const help = `Usage: pnpm llm-run --tokens-dir ./split [options]
  --url <origin>                     Joseph server (default http://127.0.0.1:8787)
  --businesses <ids>                 Comma-separated business IDs (default all Tico token files)
  --org <auto|solo|duo|trio>          Default composition (default auto)
  --business-org <id=composition>    Per-business composition override (repeatable)
  --model <id>                       Primary model (default openrouter/free)
  --base-url <url>                   OpenAI-compatible API base (default OpenRouter)
  --fallback-models <ids>            Comma-separated fallback models
  --api-key-env <name>                API key environment variable (default OPENROUTER_API_KEY)
  --allow-insecure-http              Allow credentials over HTTP on a trusted private network
  --referer <url>                    Optional OpenRouter HTTP-Referer header
  --max-tokens <n> --max-rounds <n>   Model output and per-role round limits
  --request-timeout-ms <n>           Model request timeout (default 20000)
  --turn-timeout-ms <n>              Total business turn budget (default 90000)
  --days <n> --concurrency <n>        Run length and parallel businesses (defaults 7 and 3)
  --drive-clock                      Step one day after all MCP businesses finish
  --clock-wait-ms <n>                External clock wait in passive mode (default 300000)
  --log-out <path>                   Append private JSONL run events and the final scorecard
  --memory-dir <path>                Save rolling business memory between processes
`;

const validId = (id: string) => /^[a-z\d]+(?:-[a-z\d]+)*$/.test(id);
const csv = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
const number = (flag: string, value: string, min: number, max: number) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`--${flag} must be an integer from ${min} to ${max}.`);
  return n;
};

function preset(value: string): OrgPreset {
  if (!(ORG_PRESETS as readonly string[]).includes(value)) throw new Error("Use an org composition of auto, solo, duo, or trio.");
  return value as OrgPreset;
}

async function tokenFile(path: string): Promise<string> {
  const token = (await readFile(path, "utf8").catch(() => { throw new Error("Could not read a required Joseph bearer token file."); })).trim();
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
  const providerUrl = httpUrl(values["base-url"] ?? OPENROUTER_URL);
  const envName = values["api-key-env"] ?? (isOpenRouterUrl(providerUrl) ? "OPENROUTER_API_KEY" : undefined);
  if (envName !== undefined && !/^[a-z_][a-z_\d]*$/i.test(envName)) throw new Error("--api-key-env must be an environment variable name.");
  const apiKey = envName ? process.env[envName]?.trim() : undefined;
  for (const secret of new Set([apiKey, process.env.OPENROUTER_API_KEY?.trim()])) if (secret) secrets.push(secret);
  const allowInsecureHttp = values["allow-insecure-http"] || process.env.TICO_TOWN_ALLOW_INSECURE_HTTP === "1";
  const llm = new OpenRouterClient({
    apiKey, allowInsecureHttp, baseUrl: values["base-url"], model: values.model, referer: values.referer,
    fallbackModels: values["fallback-models"] === undefined ? undefined : csv(values["fallback-models"]),
    maxTokens: number("max-tokens", values["max-tokens"], 1, 8192),
    timeoutMs: number("request-timeout-ms", values["request-timeout-ms"], 1, 120_000),
  });
  const town = new TownHttpClient(values.url, { allowInsecureHttp });
  const turnTimeoutMs = number("turn-timeout-ms", values["turn-timeout-ms"], 5001, 600_000);
  const maxRounds = number("max-rounds", values["max-rounds"], 1, 12);
  const concurrency = number("concurrency", values.concurrency, 1, 39);
  const days = number("days", values.days, 1, 1430);
  const clockWaitMs = number("clock-wait-ms", values["clock-wait-ms"], 500, 600_000);
  const defaultOrg = preset(values.org);
  const ticoDir = join(root, "tico");
  const ids = values.businesses !== undefined ? csv(values.businesses) : (await readdir(ticoDir)).filter((name) => name.endsWith(".token")).map((name) => name.slice(0, -6)).sort();
  if (!ids.length || ids.length > 39 || ids.some((id) => !validId(id)) || new Set(ids).size !== ids.length) throw new Error("Select unique Joseph business IDs with corresponding Tico token files.");
  const overrides = new Map<string, OrgPreset>();
  for (const override of values["business-org"] ?? []) {
    const [id, org, extra] = override.split("=");
    if (!id || !org || extra !== undefined || !ids.includes(id) || overrides.has(id)) throw new Error("Use each selected business at most once in --business-org id=composition.");
    overrides.set(id, preset(org));
  }
  const adminToken = values["drive-clock"] ? await tokenFile(join(root, "admin.token")) : undefined;
  const tokens = await Promise.all(ids.map((id) => tokenFile(join(ticoDir, `${id}.token`))));
  secrets.push(...tokens, ...(adminToken ? [adminToken] : []));
  if (new Set(tokens).size !== tokens.length || (adminToken && tokens.includes(adminToken))) throw new Error("Use a distinct token for every business and for the clock.");
  const log = values["log-out"] && resolve(invocationDir, values["log-out"]);
  const memoryDir = values["memory-dir"] && resolve(invocationDir, values["memory-dir"]);
  const emit = (event: Record<string, unknown>) => {
    const line = `${JSON.stringify(redactOrgData(event, secrets))}\n`;
    if (log) appendFileSync(log, line, { mode: 0o600 });
    if (event.type === "scorecard" || !log) process.stdout.write(line);
  };
  const organizations = await mapLimited(ids, concurrency, async (id) => OrganizationRunner.create({
    businessId: id, preset: overrides.get(id) ?? defaultOrg,
    mcp: new JosephMcpClient(town, tokens[ids.indexOf(id)]!), llm, maxRounds, turnTimeoutMs, secrets, emit,
    memory: await OrgMemory.open(id, secrets, memoryDir || undefined),
  }));
  emit({ type: "run_start", organizations: organizations.map(({ businessId, composition }) => ({ businessId, composition })), days });
  emit(await runOrganizations({ town, organizations, adminToken, days, concurrency, turnTimeoutMs, clockWaitMs }));
}

void main().catch((error: unknown) => {
  process.stderr.write(`${redactOrgText(error instanceof Error ? error.message : "Joseph runner failed.", secrets)}\n`);
  process.exitCode = 1;
});
