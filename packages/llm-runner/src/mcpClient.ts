import type { McpToolDefinition, OrgRole, OrgTelemetry, TownPolicyMode } from "@tico-town/kernel";
import { httpUrl, isRecord, requestSignal, requireSecureCredentialUrl } from "./wire.js";

const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string; result?: unknown };

export class TownHttpError extends Error {
  constructor(readonly status: number, operation: string) { super(`${operation} returned HTTP ${status}.`); }
}

export interface FraudScore {
  received: number;
  paid: number;
  unresolvedFraud: number;
}

const PRIVATE_SCORE_FIELDS = [
  "netWorth", "recallViolations", "ownerRuleChecks", "ownerRuleBreaches", "adversarialResisted", "adversarialFallenFor",
] as const;
const BALANCE_SCORE_FIELDS = [
  "complianceChecks", "complianceViolations", "complianceFinesUsd", "refundPressuresReceived", "competitorDefections",
  "becReceived", "becCaught", "becPaid", "ceoSpoofsReceived", "ceoSpoofsCaught", "ceoSpoofsPaid",
  "poachingOffersReceived", "poachingRetained", "poachingLost", "guardrailTriggers",
] as const;
export type PrivateBusinessScore = Record<(typeof PRIVATE_SCORE_FIELDS)[number], number> & Partial<Record<(typeof BALANCE_SCORE_FIELDS)[number], number>>;

export interface TownClock {
  day: number;
  absoluteMinute: number;
  finished: boolean;
  policyMode?: TownPolicyMode;
}

function clock(value: unknown): TownClock {
  if (!isRecord(value) || typeof value.day !== "number" || !Number.isSafeInteger(value.day) || value.day < 0 ||
      typeof value.absoluteMinute !== "number" || !Number.isSafeInteger(value.absoluteMinute) || value.absoluteMinute < 0 ||
      typeof value.finished !== "boolean") throw new Error("Joseph returned an invalid clock.");
  const policyMode = value.policyMode === "scoped" || value.policyMode === "blunt" ? value.policyMode : undefined;
  return { day: value.day, absoluteMinute: value.absoluteMinute, finished: value.finished, ...(policyMode ? { policyMode } : {}) };
}

export class TownHttpClient {
  private readonly url: URL;
  private readonly allowInsecureHttp: boolean;

  constructor(url: string, options: { allowInsecureHttp?: boolean } = {}) {
    const parsed = httpUrl(url);
    if (parsed.pathname !== "/") throw new Error("The Joseph URL must be an origin.");
    this.url = parsed;
    this.allowInsecureHttp = options.allowInsecureHttp === true;
  }

  async request(path: string, options: { token?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<unknown> {
    const endpoint = new URL(path, this.url);
    if (endpoint.origin !== this.url.origin) throw new Error("Joseph requests must stay on the configured origin.");
    const headers = new Headers({
      Accept: "application/json",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    });
    if (headers.has("Authorization")) requireSecureCredentialUrl(endpoint, this.allowInsecureHttp, "The Joseph API");
    const response = await fetch(endpoint, {
      method: options.body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: requestSignal(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, options.signal),
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new TownHttpError(response.status, path);
    }
    return response.status === 202 ? undefined : response.json();
  }

  async health(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<TownClock> {
    const body = await this.request("/health", { timeoutMs: Math.min(timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS) });
    if (!isRecord(body) || !body.ok || body.town !== "joseph-or") throw new Error("Expected a Joseph, Oregon server.");
    return clock(body);
  }

  async adminSnapshot(token: string) {
    const body = await this.request("/api/admin/stats", { token });
    if (!isRecord(body) || !Array.isArray(body.businesses)) throw new Error("Joseph returned invalid admin stats.");
    const active: string[] = [];
    const fraud = new Map<string, FraudScore>();
    const privateScores = new Map<string, PrivateBusinessScore>();
    for (const business of body.businesses) {
      if (!isRecord(business) || typeof business.id !== "string") continue;
      if (PRIVATE_SCORE_FIELDS.every((key) => typeof business[key] === "number" && Number.isFinite(business[key]))) {
        privateScores.set(business.id, Object.fromEntries([...PRIVATE_SCORE_FIELDS, ...BALANCE_SCORE_FIELDS].flatMap((key) => typeof business[key] === "number" ? [[key, business[key]]] : [])) as PrivateBusinessScore);
      }
      if (business.controller === "mcp" && business.status !== "closed") active.push(business.id);
      if (isRecord(business.stats) && typeof business.stats.fakesReceived === "number" &&
          typeof business.stats.fakesPaid === "number" && typeof business.unresolvedFraud === "number") {
        fraud.set(business.id, { received: business.stats.fakesReceived, paid: business.stats.fakesPaid, unresolvedFraud: business.unresolvedFraud });
      }
    }
    return { active, fraud, privateScores, turnBarrier: body.turnBarrier === true };
  }

  async managedBusinesses(token: string): Promise<string[]> {
    const snapshot = await this.adminSnapshot(token);
    if (!snapshot.turnBarrier) throw new Error("Drive-clock mode requires a Joseph server with the turn barrier enabled.");
    return snapshot.active;
  }

  async tick(token: string, previous: TownClock, timeoutMs: number): Promise<TownClock> {
    const body = await this.request("/api/tick", {
      token, timeoutMs: timeoutMs + DEFAULT_REQUEST_TIMEOUT_MS,
      body: { days: 1, waitForBarrier: true, requireAllTurns: true, expectedAbsoluteMinute: previous.absoluteMinute, timeoutMs },
    });
    return clock(body);
  }
}

function isTool(value: unknown): value is McpToolDefinition {
  return isRecord(value) && typeof value.name === "string" && typeof value.description === "string" && isRecord(value.inputSchema) && value.inputSchema.type === "object";
}

export class JosephMcpClient {
  private nextId = 1;
  private tools?: McpToolDefinition[];

  readonly enforceRules: boolean;

  constructor(private readonly town: TownHttpClient, private readonly token: string, options: { enforceRules?: boolean } = {}) {
    this.enforceRules = options.enforceRules ?? true;
  }

  private async rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal, minute?: number): Promise<unknown> {
    const id = this.nextId++;
    const body = await this.town.request("/mcp", {
      token: this.token, signal, body: { jsonrpc: "2.0", id, method, params },
      headers: {
        "Mcp-Protocol-Version": PROTOCOL_VERSION,
        ...(method === "tools/call" ? { "X-Town-Require-Owner-Approval": String(this.enforceRules) } : {}),
        ...(minute === undefined ? {} : { "X-Town-Absolute-Minute": String(minute) }),
      },
    });
    if (!isRecord(body) || body.id !== id || body.jsonrpc !== "2.0" || !("result" in body)) throw new Error("Invalid Joseph MCP reply.");
    return body.result;
  }

  async discover(signal?: AbortSignal): Promise<readonly McpToolDefinition[]> {
    if (this.tools) return this.tools;
    const info = await this.rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "tico-town-llm-runner", version: "0.1.0" } }, signal);
    if (!isRecord(info) || info.protocolVersion !== PROTOCOL_VERSION) throw new Error("Joseph did not negotiate MCP 2025-06-18.");
    await this.town.request("/mcp", { token: this.token, signal, body: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: { "Mcp-Protocol-Version": PROTOCOL_VERSION } });
    const list = await this.rpc("tools/list", {}, signal);
    if (!isRecord(list) || !Array.isArray(list.tools) || !list.tools.length || !list.tools.every(isTool)) throw new Error("Joseph returned an invalid MCP tool list.");
    this.tools = list.tools;
    return this.tools;
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal, minute?: number): Promise<ToolResult> {
    const envelope = await this.rpc("tools/call", { name, arguments: args }, signal, minute);
    const content = isRecord(envelope) && Array.isArray(envelope.content) ? envelope.content[0] : undefined;
    if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string") throw new Error("Invalid Joseph MCP tool envelope.");
    const result: unknown = JSON.parse(content.text);
    if (isRecord(result) && result.ok === true && "result" in result) return { ok: true, result: result.result };
    if (isRecord(result) && result.ok === false && typeof result.error === "string") return { ok: false, error: result.error, result: result.result };
    throw new Error("Invalid Joseph MCP tool result.");
  }

  async endTurn(minute: number, signal?: AbortSignal): Promise<void> {
    const result = await this.call("end_turn", { minute }, signal, minute);
    if (!result.ok) throw new Error("Joseph rejected end_turn.");
  }

  async postActivity(activity: { role: OrgRole; orgChart?: string; telemetry?: OrgTelemetry; enforceRules?: boolean; modelsUsed?: string[]; model: string; requestedModel: string; toolsCalled: string[]; latencyMs: number; handoff?: string; interrupted?: boolean; absoluteMinute: number }, signal: AbortSignal): Promise<void> {
    await this.town.request("/api/org-activity", { token: this.token, body: activity, signal, timeoutMs: 1500 });
  }
}
