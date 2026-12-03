import { setTimeout as delay } from "node:timers/promises";
import { FREE_OPENROUTER_MODELS, redactOrgText, type McpToolDefinition } from "@tico-town/kernel";
import { httpUrl, isRecord, requestSignal, requireSecureCredentialUrl } from "./wire.js";

export { FREE_OPENROUTER_MODELS };
export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
export const MAX_ROUND_TOOL_CALLS = 8;
const MAX_COMPLETION_BYTES = 256 * 1024;
const ACCOUNT_ERRORS = new Set([401, 402, 403]);
const MODEL_ERRORS = new Set([400, 404]);

export function isOpenRouterUrl(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
}

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  fallbacks: number;
  errors: number;
  latencyMs: number;
  modelUsed: string | null;
  costUsd?: number;
}

export function emptyUsage(): Usage {
  return { calls: 0, promptTokens: 0, completionTokens: 0, toolCalls: 0, fallbacks: 0, errors: 0, latencyMs: 0, modelUsed: null };
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
  reasoning_details?: unknown[];
}

export type ChatMessage = AssistantMessage
  | { role: "system" | "user"; content: string }
  | { role: "tool"; tool_call_id: string; content: string };

interface ChatInput {
  messages: ChatMessage[];
  tools: readonly McpToolDefinition[];
  usage: Usage;
  requireTool: boolean;
  preferredModel?: string;
  remainingBudgetMs?: number;
  signal: AbortSignal;
}

interface RouterOptions {
  apiKey?: string;
  allowPaidModels?: boolean;
  maxSpendUsd?: number;
  spendBudget?: OpenRouterSpendBudget;
  baseUrl?: string;
  allowInsecureHttp?: boolean;
  model?: string;
  fallbackModels?: readonly string[];
  referer?: string;
  maxTokens?: number;
  timeoutMs?: number;
  backoffMs?: number;
  now?: () => number;
  cooldownMs?: number;
}

export class CompletionError extends Error {
  constructor(message: string, readonly retryable = true, readonly quotaExhausted = false, readonly spendCapReached = false) { super(message); }
}

const dailyQuotaError = () => new CompletionError("OpenRouter daily free-model quota exhausted (HTTP 429).", false, true);

export const DEFAULT_MAX_SPEND_USD = 5;
const USD_SCALE = 1_000_000_000_000;
const spendCapError = () => new CompletionError("OpenRouter spend cap reached or insufficient budget for another completion.", false, false, true);
const freeModel = (model: string) => model === "openrouter/free" || model.endsWith(":free");
const ZERO_PRICE = { prompt: 0, completion: 0, request: 0, image: 0 };

export class OpenRouterSpendBudget {
  private readonly cap: number;
  private spent = 0;
  private reserved = 0;
  private readonly pending = new Set<Promise<void>>();
  private stopped = false;

  constructor(maxSpendUsd: number = DEFAULT_MAX_SPEND_USD) {
    if (!Number.isFinite(maxSpendUsd) || maxSpendUsd < 1 / USD_SCALE || maxSpendUsd > 100) {
      throw new Error("Maximum OpenRouter spend must be positive and no higher than $100.");
    }
    this.cap = Math.floor(maxSpendUsd * USD_SCALE);
  }

  get reached(): boolean { return this.stopped || this.spent >= this.cap; }

  async reserve(costUsd: number, signal: AbortSignal): Promise<(billedUsd?: number) => void> {
    const amount = Math.ceil(costUsd * USD_SCALE);
    while (!this.reached) {
      signal.throwIfAborted();
      if (this.spent + this.reserved + amount <= this.cap) {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => { release = resolve; });
        this.pending.add(promise);
        this.reserved += amount;
        return (billedUsd) => {
          const billed = billedUsd === undefined ? amount : Math.ceil(billedUsd * USD_SCALE);
          if (billed > amount) this.stopped = true;
          this.spent += billed;
          this.reserved -= amount;
          this.pending.delete(promise);
          release();
        };
      }
      if (this.pending.size === 0 || amount > this.cap - this.spent) break;
      await new Promise<void>((resolve, reject) => {
        const aborted = () => reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
        void Promise.race(this.pending).then(() => {
          signal.removeEventListener("abort", aborted);
          resolve();
        });
      });
    }
    this.stopped = true;
    throw spendCapError();
  }
}

type PriceLimits = { prompt: number; completion: number; request: number; context: number; routes: string[] };
const PRICE_CACHE_MS = 60_000;
const asPrice = (value: unknown): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : undefined;
};

function endpointPriceLimits(body: unknown): PriceLimits | undefined {
  if (!isRecord(body) || !isRecord(body.data) || !Array.isArray(body.data.endpoints) || !body.data.endpoints.length) return;
  const limits: PriceLimits = { prompt: 0, completion: 0, request: 0, context: 0, routes: [] };
  for (const endpoint of body.data.endpoints) {
    if (!isRecord(endpoint) || !isRecord(endpoint.pricing) || !tokenCount(endpoint.context_length)) return;
    const { pricing } = endpoint;
    if (typeof endpoint.tag === "string") limits.routes.push(endpoint.tag);
    if (asPrice(pricing.prompt) === undefined || asPrice(pricing.completion) === undefined) return;
    limits.context = Math.max(limits.context, tokenCount(endpoint.context_length));
    for (const tier of [pricing, ...(Array.isArray(pricing.overrides) ? pricing.overrides : [])]) {
      if (!isRecord(tier)) return;
      for (const [key, raw] of Object.entries(tier)) {
        const category = key === "prompt" || key.startsWith("input_cache_") ? "prompt"
          : key === "completion" || key === "internal_reasoning" ? "completion" : key === "request" ? "request" : undefined;
        if (!category) continue;
        const rate = asPrice(raw);
        if (rate === undefined) return;
        limits[category] = Math.max(limits[category], rate);
      }
    }
  }
  return limits;
}

const modelId = (value: unknown): value is string => typeof value === "string" && /^[\w.:/@+~-]{1,160}$/.test(value);
const tokenCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const bound = (value: number, max: number) => Number.isSafeInteger(value) && value >= 1 && value <= max;

function assistantMessage(value: unknown, requireTool: boolean): AssistantMessage {
  if (!isRecord(value)) throw new CompletionError("Provider returned a malformed assistant message.");
  const rawCalls = value.tool_calls ?? [];
  if (!Array.isArray(rawCalls) || rawCalls.length > MAX_ROUND_TOOL_CALLS) throw new CompletionError("Provider returned an invalid tool batch.");
  const ids = new Set<string>();
  const toolCalls = rawCalls.map((call): ToolCall => {
    if (!isRecord(call) || call.type !== "function" || typeof call.id !== "string" || !/^[\w.:/@+=-]{1,128}$/.test(call.id) || ids.has(call.id) ||
        !isRecord(call.function) || typeof call.function.name !== "string" || !/^[\w-]{1,64}$/.test(call.function.name) ||
        typeof call.function.arguments !== "string" || call.function.arguments.length > 8192) {
      throw new CompletionError("Provider returned a malformed tool call.");
    }
    ids.add(call.id);
    return { id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } };
  });
  const content = typeof value.content === "string" ? value.content.trim().slice(0, 4000) : null;
  if (!toolCalls.length && (requireTool || !content)) throw new CompletionError("Provider returned no usable tool calls or handoff.");
  return {
    role: "assistant", content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(Array.isArray(value.reasoning_details) ? { reasoning_details: value.reasoning_details } : {}),
  };
}

async function decodeCompletion(response: Response): Promise<unknown> {
  if (!response.body) throw new CompletionError("Provider returned an empty response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_COMPLETION_BYTES) {
        void reader.cancel().catch(() => {});
        throw new CompletionError("Provider response exceeded the completion size limit.");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 18_000;

export class OpenRouterClient {
  readonly model: string;
  private readonly models: string[];
  private readonly endpoint: string;
  private readonly baseUrl: string;
  private readonly budget?: OpenRouterSpendBudget;
  private readonly pricing = new Map<string, { limits: PriceLimits; expiresAt: number }>();
  private readonly openRouter: boolean;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly backoffMs: number;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly health = new Map<string, { consecutiveFailures: number; cooldownUntil: number }>();
  private quotaResetAt = 0;
  private readonly apiKey?: string;
  private readonly referer?: string;

  constructor(options: RouterOptions = {}) {
    const url = httpUrl(options.baseUrl ?? OPENROUTER_URL);
    this.openRouter = isOpenRouterUrl(url);
    if (this.openRouter && url.protocol !== "https:") throw new Error("OpenRouter requires HTTPS.");
    if (this.openRouter && !options.apiKey) throw new Error("An OpenRouter API key is required.");
    this.apiKey = options.apiKey;
    if (this.apiKey) requireSecureCredentialUrl(url, options.allowInsecureHttp === true, "The model API");
    this.referer = options.referer;
    this.baseUrl = url.href.replace(/\/+$/, "");
    this.endpoint = `${this.baseUrl}/chat/completions`;
    if (this.openRouter && options.allowPaidModels) {
      this.budget = options.spendBudget ?? new OpenRouterSpendBudget(options.maxSpendUsd);
    }
    this.model = options.model ?? FREE_OPENROUTER_MODELS[0];
    this.models = [...new Set([this.model, ...(options.fallbackModels ?? (this.openRouter ? FREE_OPENROUTER_MODELS : []))])];
    if (this.models.length > 10 || !this.models.every((name) => modelId(name) &&
        (!this.openRouter || freeModel(name) || (!!this.budget && /^[\w.-]+\/[\w.:+~-]+$/.test(name))))) {
      throw new Error("Use valid model IDs (maximum 10). OpenRouter is free-only unless --allow-paid-models is enabled.");
    }
    this.maxTokens = options.maxTokens ?? 1800;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.backoffMs = options.backoffMs ?? 300;
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? 120_000;
    if (!bound(this.maxTokens, 8192) || !bound(this.timeoutMs, 120_000) || !bound(this.backoffMs, 5000)) {
      throw new Error("Model token, request timeout, or retry backoff is outside its supported range.");
    }
  }

  get quotaExhausted(): boolean { return this.freeQuotaExhausted && this.models.every(freeModel); }
  private get freeQuotaExhausted(): boolean { return this.quotaResetAt > this.now(); }

  get spendCapReached(): boolean { return this.budget?.reached === true; }

  private async priceLimits(model: string, signal: AbortSignal): Promise<PriceLimits> {
    const cached = this.pricing.get(model);
    if (cached && cached.expiresAt > this.now()) return cached.limits;
    const path = model.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(`${this.baseUrl}/models/${path}/endpoints`, {
      redirect: "error", signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new CompletionError(`Could not verify OpenRouter pricing for ${model} (HTTP ${response.status}).`, false);
    }
    const limits = endpointPriceLimits(await decodeCompletion(response));
    if (!limits) throw new CompletionError(`OpenRouter did not publish bounded endpoint pricing for ${model}.`, false);
    this.pricing.set(model, { limits, expiresAt: this.now() + PRICE_CACHE_MS });
    return limits;
  }

  private async isDailyQuotaLimit(response: Response): Promise<boolean> {
    if (!this.openRouter) return false;
    const body = await decodeCompletion(response).catch(() => undefined);
    const error = isRecord(body) ? body.error : undefined;
    if (isRecord(error)) {
      const source = isRecord(error.metadata) ? error.metadata.limit_source : undefined;
      if (source !== undefined) return typeof source === "string" && source.toLowerCase().includes("daily");
      if (typeof error.message === "string" && /\bfree-models-per-day\b/i.test(error.message)) return true;
    }
    // The free quota is 50 or 1,000 per day, while the account's per-minute limit is 20.
    return response.headers.get("x-ratelimit-remaining") === "0" && Number(response.headers.get("x-ratelimit-limit")) >= 50;
  }

  async complete(input: ChatInput): Promise<{ message: AssistantMessage; requestedModel: string }> {
    const { usage, signal } = input;
    if (this.spendCapReached) throw spendCapError();
    if (this.quotaExhausted) throw dailyQuotaError();
    const tools = input.tools.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } }));
    const preferred = input.preferredModel;
    const first = preferred && this.models.includes(preferred) ? preferred : this.model;
    const candidates = [first, ...this.models.filter((model) => model !== first)];
    const now = this.now();
    const healthy: string[] = [];
    const cooling: string[] = [];
    for (const model of candidates) {
      if (this.freeQuotaExhausted && freeModel(model)) continue;
      const health = this.health.get(model);
      (health && health.cooldownUntil > now ? cooling : healthy).push(model);
    }
    const chain = [...healthy, ...cooling];
    const completionStarted = performance.now();
    const { remainingBudgetMs } = input;
    // A single-model configuration still gets one retry for transient failures.
    if (chain.length === 1) chain.push(chain[0]!);
    for (let attempt = 0; attempt < chain.length; attempt++) {
      signal.throwIfAborted();
      const model = chain[attempt]!;
      if (this.freeQuotaExhausted && freeModel(model)) continue;
      if (attempt > 0) {
        const backoffMs = Math.min(this.backoffMs * 2 ** (attempt - 1), 5000);
        if (remainingBudgetMs !== undefined && performance.now() - completionStarted + backoffMs >= remainingBudgetMs) {
          throw new CompletionError("Model completion ran out of role time.", false);
        }
        await delay(backoffMs, undefined, { signal });
        if (this.quotaExhausted) throw dailyQuotaError();
      }
      const started = performance.now();
      const elapsed = attempt === 0 ? 0 : started - completionStarted;
      const timeoutMs = remainingBudgetMs === undefined ? this.timeoutMs
        : Math.min(this.timeoutMs, Math.floor((remainingBudgetMs - elapsed) * 0.45));
      if (!(timeoutMs > 0)) throw new CompletionError("Model completion ran out of role time.", false);
      if (attempt > 0 && model !== chain[attempt - 1]) usage.fallbacks++;
      let settle: ((billedUsd?: number) => void) | undefined;
      let billedUsd: number | undefined;
      let startedRequest = false;
      let reservationUsd = 0;
      try {
        // The free router can change the backing model without changing the requested model ID.
        const messages = model === input.preferredModel && model !== "openrouter/free" ? input.messages : input.messages.map((message) => {
          if (message.role !== "assistant") return message;
          const { reasoning_details: _reasoning, ...portable } = message;
          return portable;
        });
        const requestDeadline = requestSignal(timeoutMs, signal);
        const budget = this.budget && !freeModel(model) ? this.budget : undefined;
        const price = budget ? await this.priceLimits(model, requestDeadline) : undefined;
        if (price) {
          // Bound prompt tokens by UTF-8 byte length (+ framing overhead) and the endpoint's context window
          // so 1M-context models do not over-reserve an entire $1+ cap on a small prompt while remaining an upper bound.
          const maxPromptTokens = Math.min(price.context, Buffer.byteLength(JSON.stringify({ messages, tools }), "utf8") + 1024);
          reservationUsd = maxPromptTokens * price.prompt + this.maxTokens * price.completion + price.request;
        }
        if (this.budget) settle = await this.budget.reserve(reservationUsd, requestDeadline);
        requestDeadline.throwIfAborted();
        const maxPrice = price ? { prompt: price.prompt * 1e6, completion: price.completion * 1e6, request: price.request, image: 0 } : ZERO_PRICE;
        usage.calls++;
        startedRequest = true;
        const response = await fetch(this.endpoint, {
          method: "POST", redirect: "error", signal: requestDeadline,
          headers: {
            "Content-Type": "application/json",
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...(this.referer ? { "HTTP-Referer": this.referer } : {}),
            ...(this.openRouter ? { "X-Title": "Tico Town" } : {}),
          },
          body: JSON.stringify({
            model, messages, tools, max_tokens: this.maxTokens,
            ...(this.openRouter ? {
              provider: { require_parameters: true, max_price: maxPrice, ...(price ? { allow_fallbacks: false, ...(price.routes.length ? { only: price.routes } : {}) } : {}) },
              ...(price ? { usage: { include: true } } : {}),
            } : {}),
          }),
        });
        if (!response.ok) {
          if (settle) {
            settle(0);
            settle = undefined;
          }
          const quotaExhausted = response.status === 429 && freeModel(model) && await this.isDailyQuotaLimit(response);
          void response.body?.cancel().catch(() => {});
          if (quotaExhausted) {
            const timestamp = Number(response.headers.get("x-ratelimit-reset"));
            const reset = timestamp > 1e12 ? timestamp : timestamp > 1e9 && timestamp < 1e12 ? timestamp * 1000 : 0;
            const now = this.now();
            const utcDayMs = 86_400_000;
            this.quotaResetAt = Math.max(this.quotaResetAt, Number.isFinite(reset) && reset > now
              ? reset : (Math.floor(now / utcDayMs) + 1) * utcDayMs);
            if (this.quotaExhausted) throw dailyQuotaError();
            throw new CompletionError("OpenRouter daily free-model quota exhausted. Trying an eligible paid model.");
          }
          const retryable = !ACCOUNT_ERRORS.has(response.status) &&
            (!MODEL_ERRORS.has(response.status) || chain[attempt + 1] !== model);
          throw new CompletionError(`Model endpoint returned HTTP ${response.status}.`, retryable);
        }
        const body = await decodeCompletion(response);
        if (!isRecord(body)) throw new CompletionError("Provider returned malformed completion data.");
        if (isRecord(body.usage)) {
          const prompt = tokenCount(body.usage.prompt_tokens);
          const completion = tokenCount(body.usage.completion_tokens);
          usage.promptTokens += prompt;
          usage.completionTokens += completion;
          billedUsd = asPrice(body.usage.cost);
          if (billedUsd === undefined && price && prompt > 0 && Number.isSafeInteger(body.usage.completion_tokens) && (body.usage.completion_tokens as number) >= 0) {
            billedUsd = prompt * price.prompt + completion * price.completion + price.request;
          }
        }
        if (settle) {
          settle(billedUsd);
          settle = undefined;
          billedUsd ??= reservationUsd;
        }
        if (billedUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + billedUsd;
        if (this.spendCapReached) throw spendCapError();
        const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
        const message = assistantMessage(isRecord(choice) ? choice.message : undefined, input.requireTool);
        const reported = modelId(body.model) ? body.model : model;
        usage.modelUsed = redactOrgText(reported, this.apiKey ? [this.apiKey] : []);
        this.health.delete(model);
        return { message, requestedModel: model };
      } catch (error) {
        usage.errors++;
        if (!signal.aborted && !(error instanceof CompletionError && (error.quotaExhausted || error.spendCapReached))) {
          const consecutiveFailures = (this.health.get(model)?.consecutiveFailures ?? 0) + 1;
          this.health.set(model, { consecutiveFailures, cooldownUntil: consecutiveFailures >= 2 ? this.now() + this.cooldownMs : 0 });
        }
        if (signal.aborted || (error instanceof CompletionError && !error.retryable) || attempt + 1 === chain.length) {
          throw error instanceof CompletionError ? error : new CompletionError("Model completion failed.");
        }
      } finally {
        if (settle) {
          settle(startedRequest ? undefined : 0);
          if (startedRequest) usage.costUsd = (usage.costUsd ?? 0) + reservationUsd;
        }
        usage.latencyMs += Math.round(performance.now() - started);
      }
    }
    throw new CompletionError("No usable model configured.");
  }
}
