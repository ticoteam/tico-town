import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  buildMarketObserverView,
  createScriptedMarketAgents,
  dispatchMarketMcpTool,
  marketMcpTools,
  runMarketAgentTurn,
  type MarketAgent,
  type MarketKernel,
} from "@tico-town/kernel";
import {
  JSON_RPC_ERROR,
  MCP_PROTOCOL_VERSION,
  RpcError,
  clipName,
  handleJsonRpcMessage,
  isObject,
  toolResult,
  validateToolArguments,
  type JsonRpcResponse,
  type McpRequestHandler,
} from "./server.js";

export const MARKET_SERVER_INFO = { name: "tico-town-market", version: "0.1.0" } as const;
/** Single-message JSON-RPC only (no batches), so only the 2024-11-05 revision is offered. */
export const SUPPORTED_PROTOCOL_VERSIONS = [MCP_PROTOCOL_VERSION] as const;
/** Scripted baselines act after every step of this many minutes during `POST /api/tick`. */
export const TICK_STEP_MINUTES = 5;
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const MIN_TOKEN_LENGTH = 16;
const MAX_TICK_MINUTES_PER_REQUEST = 1440;
/** How long `POST /api/tick` with `waitForBarrier` waits for every Tico's `end_turn` by default. */
export const DEFAULT_TURN_TIMEOUT_MS = 30_000;
export const MAX_TURN_TIMEOUT_MS = 600_000;

export interface MarketMcpHandlerOptions {
  /** Offer `end_turn` (the server runs a turn barrier). */
  turnBarrier?: boolean;
  /** Called after this entity's `end_turn` succeeds. */
  onEndTurn?: (entityId: string) => void;
}

/**
 * MCP JSON-RPC handler for one market entity. The entity is fixed when the handler is made
 * (from the caller's token), so nothing in a request can switch which business it acts as.
 */
export function createMarketMcpHandler(kernel: MarketKernel, entityId: string, options: MarketMcpHandlerOptions = {}): McpRequestHandler {
  const entity = kernel.getEntity(entityId);
  if (!entity) throw new Error(`Unknown market entity: ${entityId}`);
  const tools = marketMcpTools({
    bills: kernel.billsEnabled,
    finance: kernel.financeEnabled,
    capacity: kernel.capacityEnabled,
    turnBarrier: options.turnBarrier,
  });
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));

  function callMethod(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          protocolVersion,
          serverInfo: MARKET_SERVER_INFO,
          capabilities: { tools: {} },
          instructions:
            `You run ${entity!.name} (${entity!.id}), a ${entity!.type} in Tico Town. ` +
            "Every tool acts as your business only. Start with get_my_org and get_market_state.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools };
      case "tools/call": {
        const { name, arguments: args = {} } = params;
        if (typeof name !== "string") {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call requires a string `name`.");
        }
        const tool = toolsByName.get(name);
        if (!tool) throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Unknown tool: ${clipName(name)}`);
        if (!isObject(args)) {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call `arguments` must be an object.");
        }
        const invalid = validateToolArguments(tool, args);
        if (invalid) return toolResult({ ok: false, error: `Invalid arguments: ${invalid}` });
        // Barrier turns are numbered by minute, so a late end_turn can never close a later turn.
        if (name === "end_turn" && options.turnBarrier && args.minute === undefined) {
          const minute = kernel.getReadOnlyView().minute;
          return toolResult({ ok: false, error: `end_turn needs minute (the turn you are ending, now ${minute}) while the turn barrier is on.` });
        }
        const response = dispatchMarketMcpTool(kernel, entityId, name, args);
        if (name === "end_turn" && response.ok) options.onEndTurn?.(entityId);
        return toolResult(response);
      }
      default:
        throw new RpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${clipName(method)}`);
    }
  }

  return (message) => handleJsonRpcMessage(message, callMethod);
}

export interface MarketHttpServerOptions {
  kernel: MarketKernel;
  /** Bearer token → entity id. Each token acts as exactly one business. */
  tokens: Map<string, string>;
  /** Bearer token for `POST /api/tick`. Without one, the admin endpoint always returns 401. */
  adminToken?: string;
  /** Adds `Access-Control-Allow-Origin` (e.g. the local Vite dev server). */
  corsOrigin?: string;
  /** Request body limit; larger bodies get 413. Default 256 KiB. */
  maxBodyBytes?: number;
  /** Baselines `POST /api/tick` runs when `runScriptedOthers` is on. Default: every entity without a token. */
  scriptedAgents?: MarketAgent[];
  /**
   * Turn barrier: token holders get `end_turn`, and `POST /api/tick` with `waitForBarrier: true` waits
   * until every MCP-controlled business still open has ended its turn (or the timeout passes), so a
   * slow model never loses sim time to latency. Default off.
   */
  turnBarrier?: boolean;
  /** Default wait for `waitForBarrier` ticks (default 30 s). */
  turnTimeoutMs?: number;
}

export function digest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** Constant-time lookup over every token (no early exit), so timing never reveals a near miss. */
export function makeTokenMatcher(tokens: Map<string, string>): (presented: string | undefined) => string | undefined {
  const entries = [...tokens].map(([token, entityId]) => ({ digest: digest(token), entityId }));
  return (presented) => {
    if (presented === undefined) return undefined;
    const candidate = digest(presented);
    let match: string | undefined;
    for (const entry of entries) {
      if (timingSafeEqual(candidate, entry.digest) && match === undefined) match = entry.entityId;
    }
    return match;
  };
}

export function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}

export type BodyResult = { ok: true; text: string } | { ok: false; status: 400 | 413 };

/** Bytes we will quietly drain past the limit so a normal client still reads the 413 response. */
const DRAIN_ALLOWANCE_BYTES = 1024 * 1024;

/**
 * Reads the body up to `max` bytes. Past the limit it keeps draining (bounded) and answers 413;
 * past `max + DRAIN_ALLOWANCE_BYTES` (or a declared Content-Length that large) it stops reading.
 */
export function readBody(req: IncomingMessage, max: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const hardCap = max + DRAIN_ALLOWANCE_BYTES;
    const declared = Number(req.headers["content-length"]);
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const finish = (result: BodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    if (Number.isFinite(declared) && declared > hardCap) {
      req.pause();
      return finish({ ok: false, status: 413 });
    }
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else chunks.length = 0;
      if (size > hardCap) {
        req.pause();
        finish({ ok: false, status: 413 });
      }
    });
    req.on("end", () => finish(size > max ? { ok: false, status: 413 } : { ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400 }));
  });
}

/**
 * One generic HTTP server for any Tico Town market:
 * - `POST /mcp` — MCP over JSON-RPC 2.0, scoped to the entity bound to the bearer token.
 * - `GET /health`, `GET /api/state` — read-only public observer view (no tokens, cash, inventory, bids, or messages).
 * - `POST /api/tick` — admin-only clock advance (`{ minutes?, runScriptedOthers?, waitForBarrier?, timeoutMs? }`).
 * - `GET /api/admin/stats` — admin-only counters (turn timeouts, bill outcomes).
 */
export function createMarketHttpServer(options: MarketHttpServerOptions): Server {
  const { kernel, tokens, adminToken, corsOrigin } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  for (const [token, entityId] of tokens) {
    if (token.length < MIN_TOKEN_LENGTH) throw new Error(`Tokens must be at least ${MIN_TOKEN_LENGTH} characters.`);
    if (!kernel.getEntity(entityId)) throw new Error(`Token bound to unknown entity: ${entityId}`);
  }
  if (adminToken !== undefined) {
    if (adminToken.length < MIN_TOKEN_LENGTH) throw new Error(`Admin token must be at least ${MIN_TOKEN_LENGTH} characters.`);
    if (tokens.has(adminToken)) throw new Error("Admin token must differ from every entity token.");
  }

  const entityFor = makeTokenMatcher(tokens);
  const isAdmin = makeTokenMatcher(adminToken !== undefined ? new Map([[adminToken, "admin"]]) : new Map());
  const handlers = new Map<string, McpRequestHandler>();
  const handlerFor = (entityId: string) => {
    let handler = handlers.get(entityId);
    if (!handler) {
      handler = createMarketMcpHandler(kernel, entityId, { turnBarrier, onEndTurn });
      handlers.set(entityId, handler);
    }
    return handler;
  };
  const scriptedAgents = options.scriptedAgents ?? createScriptedMarketAgents(kernel.getState(), tokens.values());

  // ---- turn barrier
  const turnBarrier = options.turnBarrier ?? false;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > MAX_TURN_TIMEOUT_MS) {
    throw new Error(`turnTimeoutMs must be an integer from 1 to ${MAX_TURN_TIMEOUT_MS}.`);
  }
  const mcpEntityIds = [...new Set(tokens.values())].sort();
  /** MCP businesses that called `end_turn` since the last tick. */
  const endedTurn = new Set<string>();
  /** Cumulative turns each MCP business let time out. */
  const turnTimeouts: Record<string, number> = Object.fromEntries(mcpEntityIds.map((id) => [id, 0]));
  /** Set while a `waitForBarrier` tick waits; re-checked on every `end_turn`. */
  let barrierCheck: (() => void) | undefined;
  /** Businesses the barrier still waits on: MCP-controlled, not yet ended, and not closed. */
  const waitingOn = () =>
    mcpEntityIds.filter((id) => !endedTurn.has(id) && kernel.index.entity(id)?.status !== "closed");
  const onEndTurn = (entityId: string) => {
    endedTurn.add(entityId);
    barrierCheck?.();
  };
  /** Resolves with the businesses that timed out (empty when everyone ended the turn). */
  function waitForBarrier(timeoutMs: number): Promise<string[]> {
    return new Promise((resolve) => {
      if (waitingOn().length === 0) return resolve([]);
      const timer = setTimeout(() => {
        barrierCheck = undefined;
        resolve(waitingOn());
      }, timeoutMs);
      timer.unref?.();
      barrierCheck = () => {
        if (waitingOn().length > 0) return;
        clearTimeout(timer);
        barrierCheck = undefined;
        resolve([]);
      };
    });
  }

  function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    const payload = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, {
      ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin, Vary: "Origin" } : {}),
      ...headers,
    });
    res.end(payload);
  }
  const unauthorized = (res: ServerResponse) =>
    send(res, 401, { error: "Missing or invalid bearer token." }, { "WWW-Authenticate": 'Bearer realm="tico-town"' });
  /** Body errors close the connection: the rest of the request may still be on the wire. */
  const bodyError = (res: ServerResponse, status: 400 | 413) =>
    send(res, status, { error: status === 413 ? "Request body too large." : "Bad request." }, { Connection: "close" });
  const notAllowed = (res: ServerResponse, allow: string) => send(res, 405, { error: "Method not allowed." }, { Allow: allow });

  /** Public projection only: no cash, inventory, bids, messages, or rngState. */
  const snapshot = () => buildMarketObserverView(kernel.getReadOnlyView(), kernel.getLeaderboard());

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return notAllowed(res, "POST");
    const entityId = entityFor(bearer(req));
    if (!entityId) return unauthorized(res);
    const contentType = req.headers["content-type"] ?? "";
    if (!/^application\/json\b/i.test(contentType)) {
      req.resume();
      return send(res, 415, { error: "Content-Type must be application/json." });
    }
    const body = await readBody(req, maxBodyBytes);
    if (!body.ok) return bodyError(res, body.status);
    const response: JsonRpcResponse | null = handlerFor(entityId)(body.text);
    if (response === null) return send(res, 202);
    const malformed =
      "error" in response &&
      (response.error.code === JSON_RPC_ERROR.PARSE_ERROR || response.error.code === JSON_RPC_ERROR.INVALID_REQUEST);
    send(res, malformed ? 400 : 200, response);
  }

  async function handleTick(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return notAllowed(res, "POST");
    if (!isAdmin(bearer(req))) {
      req.resume();
      return unauthorized(res);
    }
    const body = await readBody(req, maxBodyBytes);
    if (!body.ok) return bodyError(res, body.status);
    let params: unknown = {};
    if (body.text.trim() !== "") {
      try {
        params = JSON.parse(body.text);
      } catch {
        return send(res, 400, { error: "Body must be JSON." });
      }
    }
    if (!isObject(params)) return send(res, 400, { error: "Body must be a JSON object." });
    const known = ["minutes", "runScriptedOthers", "waitForBarrier", "timeoutMs"];
    const unknown = Object.keys(params).find((k) => !known.includes(k));
    if (unknown) return send(res, 400, { error: `Unknown field: ${clipName(unknown)}` });
    const { minutes = 5, runScriptedOthers = true, waitForBarrier: wait = false, timeoutMs = turnTimeoutMs } = params;
    if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > MAX_TICK_MINUTES_PER_REQUEST) {
      return send(res, 400, { error: `minutes must be an integer from 1 to ${MAX_TICK_MINUTES_PER_REQUEST}.` });
    }
    if (typeof runScriptedOthers !== "boolean") return send(res, 400, { error: "runScriptedOthers must be a boolean." });
    if (typeof wait !== "boolean") return send(res, 400, { error: "waitForBarrier must be a boolean." });
    if (wait && !turnBarrier) return send(res, 400, { error: "waitForBarrier needs a server started with the turn barrier on." });
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > MAX_TURN_TIMEOUT_MS) {
      return send(res, 400, { error: `timeoutMs must be an integer from 1 to ${MAX_TURN_TIMEOUT_MS}.` });
    }
    // One turn at a time: no clock moves while a barrier tick waits.
    if (barrierCheck) return send(res, 409, { error: "A tick is already waiting on the turn barrier." });
    let timedOut: string[] = [];
    if (wait) {
      timedOut = await waitForBarrier(timeoutMs as number);
      for (const id of timedOut) turnTimeouts[id] += 1;
    }
    if (turnBarrier) endedTurn.clear();
    if (!runScriptedOthers) {
      kernel.tick(minutes as number);
    } else {
      // Small steps so scripted businesses can bid and hire couriers before order deadlines pass.
      for (let remaining = minutes as number; remaining > 0; remaining -= TICK_STEP_MINUTES) {
        kernel.tick(Math.min(TICK_STEP_MINUTES, remaining));
        runMarketAgentTurn(kernel, scriptedAgents);
      }
    }
    send(res, 200, {
      minute: kernel.getReadOnlyView().minute,
      leaderboard: kernel.getLeaderboard(),
      ...(turnBarrier ? { timedOut, turnTimeouts: { ...turnTimeouts } } : {}),
    });
  }

  /** `GET /api/admin/stats`: operator-only counters (turn barrier, and kernel-private bill outcomes). */
  function handleAdminStats(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    if (req.method !== "GET") return notAllowed(res, "GET");
    if (!isAdmin(bearer(req))) return unauthorized(res);
    const view = kernel.getReadOnlyView();
    send(res, 200, {
      minute: view.minute,
      entities: view.entities.length,
      mcpEntities: mcpEntityIds,
      turnBarrier,
      turnTimeoutMs,
      endedTurn: [...endedTurn].sort(),
      waitingOnBarrier: barrierCheck !== undefined,
      turnTimeouts: { ...turnTimeouts },
      billsEnabled: kernel.billsEnabled,
      ...(kernel.billsEnabled ? { billStats: kernel.getBillStats() } : {}),
      ...(kernel.financeEnabled ? { financeStats: kernel.getFinanceStats() } : {}),
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "OPTIONS" && corsOrigin) {
      req.resume();
      return send(res, 204, undefined, {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version",
        "Access-Control-Max-Age": "600",
      });
    }
    switch (path) {
      case "/mcp":
        return handleMcp(req, res);
      case "/api/tick":
        return handleTick(req, res);
      case "/api/admin/stats":
        return handleAdminStats(req, res);
      case "/health":
        req.resume();
        if (req.method !== "GET") return notAllowed(res, "GET");
        return send(res, 200, { ok: true, entities: kernel.getReadOnlyView().entities.length, minute: kernel.getReadOnlyView().minute });
      case "/api/state":
        req.resume();
        if (req.method !== "GET") return notAllowed(res, "GET");
        return send(res, 200, snapshot());
      default:
        req.resume();
        return send(res, 404, { error: "Not found." });
    }
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, { error: "Internal server error." });
      else res.destroy(err as Error);
    });
  });
}
