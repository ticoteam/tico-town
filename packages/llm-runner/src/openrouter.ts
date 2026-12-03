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
  signal: AbortSignal;
}

interface RouterOptions {
  apiKey?: string;
  baseUrl?: string;
  allowInsecureHttp?: boolean;
  model?: string;
  fallbackModels?: readonly string[];
  referer?: string;
  maxTokens?: number;
  timeoutMs?: number;
  backoffMs?: number;
}

class CompletionError extends Error {
  constructor(message: string, readonly retryable = true) { super(message); }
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

export class OpenRouterClient {
  readonly model: string;
  private readonly models: string[];
  private readonly endpoint: string;
  private readonly openRouter: boolean;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly backoffMs: number;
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
    this.endpoint = `${url.href.replace(/\/+$/, "")}/chat/completions`;
    this.model = options.model ?? FREE_OPENROUTER_MODELS[0];
    this.models = [...new Set([this.model, ...(options.fallbackModels ?? (this.openRouter ? FREE_OPENROUTER_MODELS : []))])];
    if (this.models.length > 10 || !this.models.every((name) => modelId(name) &&
        (!this.openRouter || name === "openrouter/free" || name.endsWith(":free")))) {
      throw new Error("Use valid model IDs and only free models on OpenRouter (maximum 10 models).");
    }
    this.maxTokens = options.maxTokens ?? 1800;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.backoffMs = options.backoffMs ?? 300;
    if (!bound(this.maxTokens, 8192) || !bound(this.timeoutMs, 120_000) || !bound(this.backoffMs, 5000)) {
      throw new Error("Model token, request timeout, or retry backoff is outside its supported range.");
    }
  }

  async complete(input: ChatInput): Promise<{ message: AssistantMessage; requestedModel: string }> {
    const { usage, signal } = input;
    const tools = input.tools.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } }));
    const preferred = input.preferredModel;
    const first = preferred && this.models.includes(preferred) ? preferred : this.model;
    const chain = [...new Set([first, ...this.models])];
    // A single-model configuration still gets one retry for transient failures.
    if (chain.length === 1) chain.push(first);
    for (let attempt = 0; attempt < chain.length; attempt++) {
      signal.throwIfAborted();
      const model = chain[attempt]!;
      if (attempt > 0) {
        await delay(Math.min(this.backoffMs * 2 ** (attempt - 1), 5000), undefined, { signal });
        if (model !== chain[attempt - 1]) usage.fallbacks++;
      }
      const started = performance.now();
      usage.calls++;
      try {
        // The free router can change the backing model without changing the requested model ID.
        const messages = model === input.preferredModel && model !== FREE_OPENROUTER_MODELS[0] ? input.messages : input.messages.map((message) => {
          if (message.role !== "assistant") return message;
          const { reasoning_details: _reasoning, ...portable } = message;
          return portable;
        });
        const response = await fetch(this.endpoint, {
          method: "POST", redirect: "error", signal: requestSignal(this.timeoutMs, signal),
          headers: {
            "Content-Type": "application/json",
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...(this.referer ? { "HTTP-Referer": this.referer } : {}),
            ...(this.openRouter ? { "X-Title": "Tico Town" } : {}),
          },
          body: JSON.stringify({
            model, messages, tools, max_tokens: this.maxTokens,
            ...(this.openRouter ? { provider: { require_parameters: true } } : {}),
          }),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          const retryable = !ACCOUNT_ERRORS.has(response.status) &&
            (!MODEL_ERRORS.has(response.status) || chain[attempt + 1] !== model);
          throw new CompletionError(`Model endpoint returned HTTP ${response.status}.`, retryable);
        }
        const body = await decodeCompletion(response);
        if (!isRecord(body)) throw new CompletionError("Provider returned malformed completion data.");
        if (isRecord(body.usage)) {
          usage.promptTokens += tokenCount(body.usage.prompt_tokens);
          usage.completionTokens += tokenCount(body.usage.completion_tokens);
          const cost = body.usage.cost;
          if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) usage.costUsd = (usage.costUsd ?? 0) + cost;
        }
        const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
        const message = assistantMessage(isRecord(choice) ? choice.message : undefined, input.requireTool);
        const reported = modelId(body.model) ? body.model : model;
        usage.modelUsed = redactOrgText(reported, this.apiKey ? [this.apiKey] : []);
        return { message, requestedModel: model };
      } catch (error) {
        usage.errors++;
        if (signal.aborted || (error instanceof CompletionError && !error.retryable) || attempt + 1 === chain.length) {
          throw error instanceof CompletionError ? error : new CompletionError("Model completion failed.");
        }
      } finally {
        usage.latencyMs += Math.round(performance.now() - started);
      }
    }
    throw new CompletionError("No usable model configured.");
  }
}
