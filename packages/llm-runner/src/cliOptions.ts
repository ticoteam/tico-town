import { appendFileSync } from "node:fs";
import { DEFAULT_MAX_SPEND_USD, DEFAULT_REQUEST_TIMEOUT_MS, FREE_OPENROUTER_MODELS, OPENROUTER_URL, OpenRouterClient, OpenRouterSpendBudget, isOpenRouterUrl } from "./openrouter.js";
import { httpUrl, redactOrgData } from "./wire.js";

export const csv = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);

export function integerOption(flag: string, value: string, min: number, max: number): number {
  const n = Number(value);
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`--${flag} must be an integer from ${min} to ${max}.`);
  }
  return n;
}

export const briefingFlags = {
  briefing: { type: "boolean", default: true },
  "no-briefing": { type: "boolean", default: false },
} as const;

export const structuredFactsFlags = {
  "structured-facts": { type: "boolean", default: true },
  "no-structured-facts": { type: "boolean", default: false },
} as const;

export const enforcementFlags = {
  "enforce-rules": { type: "boolean", default: true },
  "no-enforce-rules": { type: "boolean", default: false },
} as const;

export const concurrencyFlags = {
  "concurrent-roles": { type: "boolean", default: false },
} as const;

export const providerFlags = {
  model: { type: "string" },
  "allow-paid-models": { type: "boolean", default: false },
  "max-spend-usd": { type: "string", default: String(DEFAULT_MAX_SPEND_USD) },
  "base-url": { type: "string", default: process.env.LLM_BASE_URL },
  "fallback-models": { type: "string" },
  "api-key-env": { type: "string" },
  "allow-insecure-http": { type: "boolean", default: false },
  referer: { type: "string" },
  "max-tokens": { type: "string", default: "1800" },
  "request-timeout-ms": { type: "string", default: String(DEFAULT_REQUEST_TIMEOUT_MS) },
} as const;

type ProviderValues = {
  [K in keyof typeof providerFlags]?: (typeof providerFlags)[K]["type"] extends "boolean" ? boolean : string;
};

export function providerFromFlags(values: ProviderValues, secrets: string[]) {
  const providerUrl = httpUrl(values["base-url"] ?? OPENROUTER_URL);
  const envName = values["api-key-env"] ?? (isOpenRouterUrl(providerUrl) ? "OPENROUTER_API_KEY" : undefined);
  if (envName !== undefined && !/^[a-z_][a-z_\d]*$/i.test(envName)) throw new Error("--api-key-env must be an environment variable name.");
  const apiKey = envName ? process.env[envName]?.trim() : undefined;
  for (const secret of new Set([apiKey, process.env.OPENROUTER_API_KEY?.trim()])) if (secret) secrets.push(secret);
  const allowInsecureHttp = values["allow-insecure-http"] || process.env.TICO_TOWN_ALLOW_INSECURE_HTTP === "1";
  const model = values.model ?? FREE_OPENROUTER_MODELS[0];
  const allowPaidModels = values["allow-paid-models"] === true || process.env.TICO_TOWN_ALLOW_PAID_MODELS === "1";
  const amount = values["max-spend-usd"] ?? String(DEFAULT_MAX_SPEND_USD);
  const maxSpendUsd = Number(amount);
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount) || !(maxSpendUsd >= 1e-12 && maxSpendUsd <= 100)) {
    throw new Error("--max-spend-usd must be a positive dollar amount up to $100.");
  }
  const spendBudget = allowPaidModels && isOpenRouterUrl(providerUrl) ? new OpenRouterSpendBudget(maxSpendUsd) : undefined;
  const options = {
    allowPaidModels, spendBudget,
    apiKey, allowInsecureHttp, baseUrl: values["base-url"], model, referer: values.referer,
    fallbackModels: values["fallback-models"] === undefined ? undefined : csv(values["fallback-models"]),
    maxTokens: integerOption("max-tokens", values["max-tokens"] ?? "1800", 1, 8192),
    timeoutMs: integerOption("request-timeout-ms", values["request-timeout-ms"] ?? String(DEFAULT_REQUEST_TIMEOUT_MS), 1, 120_000),
  };
  return { createClient: () => new OpenRouterClient(options), model, allowInsecureHttp, allowPaidModels, maxSpendUsd };
}

export function appendRunEvent(path: string, event: Record<string, unknown>, secrets: readonly string[], durable: boolean): void {
  appendFileSync(path, `${JSON.stringify(redactOrgData(event, secrets))}\n`, { mode: 0o600, flush: durable });
}
