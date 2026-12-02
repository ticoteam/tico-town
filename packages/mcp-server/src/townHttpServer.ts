import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  TOWN_MCP_TOOLS,
  buildCitizenProfile,
  buildOwnerPortal,
  buildTownPublicState,
  dispatchTownMcpTool,
  type JosephTownKernel,
  type TownOwnerDecision,
} from "@tico-town/kernel";
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TURN_TIMEOUT_MS,
  MAX_TURN_TIMEOUT_MS,
  MIN_TOKEN_LENGTH,
  SUPPORTED_PROTOCOL_VERSIONS,
  bearer,
  makeTokenMatcher,
  readBody,
} from "./httpServer.js";
import {
  JSON_RPC_ERROR,
  RpcError,
  clipName,
  handleJsonRpcMessage,
  isObject,
  toolResult,
  validateToolArguments,
  type JsonRpcResponse,
  type McpRequestHandler,
} from "./server.js";

export const TOWN_SERVER_INFO = { name: "tico-town-joseph", version: "0.1.0" } as const;
const MAX_TICK_MINUTES = 1440;

export interface TownMcpHandlerOptions {
  /** Called after this business's `end_turn` succeeds, with the absolute minute it ended. */
  onEndTurn?: (businessId: string, minute: number) => void;
  /** Turn barrier on: `end_turn` must name the minute it ends. */
  turnBarrier?: boolean;
}

/** MCP JSON-RPC handler bound to one Joseph business (fixed from the bearer token). */
export function createTownMcpHandler(kernel: JosephTownKernel, businessId: string, options: TownMcpHandlerOptions = {}): McpRequestHandler {
  const business = kernel.business(businessId);
  if (!business) throw new Error(`Unknown business: ${businessId}`);
  const toolsByName = new Map(TOWN_MCP_TOOLS.map((tool) => [tool.name, tool]));

  function callMethod(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion;
        const protocolVersion =
          typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          protocolVersion,
          serverInfo: TOWN_SERVER_INFO,
          capabilities: { tools: {} },
          instructions:
            `You are the Tico running ${business!.name} (${business!.id}), a ${business!.category.replace(/_/g, " ")} in Joseph, Oregon. ` +
            "Every tool acts as your business only. Start with get_town_status and get_my_business, then work your inbox: match invoices to dock receipts before paying, keep a cash runway, and ask the owner before big moves.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOWN_MCP_TOOLS };
      case "tools/call": {
        const { name, arguments: args = {} } = params;
        if (typeof name !== "string") throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call requires a string `name`.");
        const tool = toolsByName.get(name);
        if (!tool) throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Unknown tool: ${clipName(name)}`);
        if (!isObject(args)) throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call `arguments` must be an object.");
        const invalid = validateToolArguments(tool, args);
        if (invalid) return toolResult({ ok: false, error: `Invalid arguments: ${invalid}` });
        if (name === "end_turn" && options.turnBarrier && args.minute === undefined) {
          return toolResult({ ok: false, error: `end_turn needs minute (the turn you are ending, now ${kernel.now}) while the turn barrier is on.` });
        }
        const minute = kernel.now;
        const response = dispatchTownMcpTool(kernel, businessId, name, args);
        if (name === "end_turn" && response.ok) options.onEndTurn?.(businessId, minute);
        return toolResult(response);
      }
      default:
        throw new RpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${clipName(method)}`);
    }
  }
  return (message) => handleJsonRpcMessage(message, callMethod);
}

export interface TownHttpServerOptions {
  kernel: JosephTownKernel;
  /** Tico bearer token → business id. Each bound business is switched to MCP control. */
  tokens: Map<string, string>;
  /** Owner bearer token → business id, for `GET /api/my-business` and `POST /api/owner-reply`. */
  ownerTokens?: Map<string, string>;
  /** Bearer token for `POST /api/tick` and `GET /api/admin/stats`. */
  adminToken?: string;
  corsOrigin?: string;
  maxBodyBytes?: number;
  /** `POST /api/tick` with `waitForBarrier` waits for every MCP business's `end_turn`. Default off. */
  turnBarrier?: boolean;
  turnTimeoutMs?: number;
}

/**
 * HTTP server for the Joseph, OR living town:
 * - `POST /mcp`: Tico MCP tools for the business bound to the bearer token.
 * - `GET /health`, `GET /api/state`, `GET /api/citizen/:id`: public god view (no private seeds, bill truth, or buyer behavior).
 * - `GET /api/my-business`, `POST /api/owner-reply`: owner portal (owner bearer token).
 * - `POST /api/tick` `{ minutes? | days?, waitForBarrier?, timeoutMs? }`, `GET /api/admin/stats`: admin token.
 */
export function createTownHttpServer(options: TownHttpServerOptions): Server {
  const { kernel, tokens, adminToken, corsOrigin } = options;
  const ownerTokens = options.ownerTokens ?? new Map<string, string>();
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const allTokens = [...tokens.keys(), ...ownerTokens.keys()];
  for (const [token, id] of [...tokens, ...ownerTokens]) {
    if (token.length < MIN_TOKEN_LENGTH) throw new Error(`Tokens must be at least ${MIN_TOKEN_LENGTH} characters.`);
    if (!kernel.business(id)) throw new Error(`Token bound to unknown business: ${id}`);
  }
  if (new Set(allTokens).size !== allTokens.length) throw new Error("Tico and owner tokens must all differ.");
  if (adminToken !== undefined) {
    if (adminToken.length < MIN_TOKEN_LENGTH) throw new Error(`Admin token must be at least ${MIN_TOKEN_LENGTH} characters.`);
    if (allTokens.includes(adminToken)) throw new Error("Admin token must differ from every business token.");
  }
  const mcpBusinessIds = [...new Set(tokens.values())].sort();
  for (const id of mcpBusinessIds) if (kernel.business(id)!.controller !== "mcp") kernel.setController(id, "mcp");

  const ticoFor = makeTokenMatcher(tokens);
  const ownerFor = makeTokenMatcher(ownerTokens);
  const isAdmin = makeTokenMatcher(adminToken !== undefined ? new Map([[adminToken, "admin"]]) : new Map());

  // ---- turn barrier
  const turnBarrier = options.turnBarrier ?? false;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > MAX_TURN_TIMEOUT_MS) {
    throw new Error(`turnTimeoutMs must be an integer from 1 to ${MAX_TURN_TIMEOUT_MS}.`);
  }
  /** Business → the absolute sim minute whose turn it ended. Only an ack for the current minute counts. */
  const endedTurn = new Map<string, number>();
  const turnTimeouts: Record<string, number> = Object.fromEntries(mcpBusinessIds.map((id) => [id, 0]));
  let barrierCheck: (() => void) | undefined;
  const waitingOn = () =>
    kernel.finished ? [] : mcpBusinessIds.filter((id) => endedTurn.get(id) !== kernel.now && kernel.business(id)!.controller === "mcp" && kernel.business(id)!.status !== "closed");
  const onEndTurn = (id: string, minute: number) => {
    endedTurn.set(id, minute);
    barrierCheck?.();
  };
  const waitForBarrier = (timeoutMs: number) =>
    new Promise<string[]>((resolve) => {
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

  const handlers = new Map<string, McpRequestHandler>();
  const handlerFor = (id: string) => {
    let h = handlers.get(id);
    if (!h) handlers.set(id, (h = createTownMcpHandler(kernel, id, { onEndTurn, turnBarrier })));
    return h;
  };

  function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, {
      ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin, Vary: "Origin" } : {}),
      ...headers,
    });
    res.end(body === undefined ? "" : JSON.stringify(body));
  }
  const unauthorized = (res: ServerResponse) => send(res, 401, { error: "Missing or invalid bearer token." }, { "WWW-Authenticate": 'Bearer realm="tico-town"' });
  const bodyError = (res: ServerResponse, status: 400 | 413) => send(res, status, { error: status === 413 ? "Request body too large." : "Bad request." }, { Connection: "close" });
  const notAllowed = (res: ServerResponse, allow: string) => send(res, 405, { error: "Method not allowed." }, { Allow: allow });

  async function readJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
    const body = await readBody(req, maxBodyBytes);
    if (!body.ok) return void bodyError(res, body.status);
    if (body.text.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return void send(res, 400, { error: "Body must be JSON." });
    }
    if (!isObject(parsed)) return void send(res, 400, { error: "Body must be a JSON object." });
    return parsed;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return notAllowed(res, "POST");
    const id = ticoFor(bearer(req));
    if (!id) {
      req.resume();
      return unauthorized(res);
    }
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      req.resume();
      return send(res, 415, { error: "Content-Type must be application/json." });
    }
    const body = await readBody(req, maxBodyBytes);
    if (!body.ok) return bodyError(res, body.status);
    const response: JsonRpcResponse | null = handlerFor(id)(body.text);
    if (response === null) return send(res, 202);
    const malformed = "error" in response && (response.error.code === JSON_RPC_ERROR.PARSE_ERROR || response.error.code === JSON_RPC_ERROR.INVALID_REQUEST);
    send(res, malformed ? 400 : 200, response);
  }

  async function handleTick(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return notAllowed(res, "POST");
    if (!isAdmin(bearer(req))) {
      req.resume();
      return unauthorized(res);
    }
    const params = await readJson(req, res);
    if (!params) return;
    const unknown = Object.keys(params).find((k) => !["minutes", "days", "waitForBarrier", "timeoutMs"].includes(k));
    if (unknown) return send(res, 400, { error: `Unknown field: ${clipName(unknown)}` });
    const { minutes, days, waitForBarrier: wait = false, timeoutMs = turnTimeoutMs } = params;
    if (minutes !== undefined && days !== undefined) return send(res, 400, { error: "Send minutes or days, not both." });
    if (minutes !== undefined && (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > MAX_TICK_MINUTES)) {
      return send(res, 400, { error: `minutes must be an integer from 1 to ${MAX_TICK_MINUTES}.` });
    }
    if (days !== undefined && (!Number.isInteger(days) || (days as number) < 1 || (days as number) > kernel.totalDays)) {
      return send(res, 400, { error: `days must be an integer from 1 to ${kernel.totalDays}.` });
    }
    if (typeof wait !== "boolean") return send(res, 400, { error: "waitForBarrier must be a boolean." });
    if (wait && !turnBarrier) return send(res, 400, { error: "waitForBarrier needs a server started with the turn barrier on." });
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > MAX_TURN_TIMEOUT_MS) {
      return send(res, 400, { error: `timeoutMs must be an integer from 1 to ${MAX_TURN_TIMEOUT_MS}.` });
    }
    if (barrierCheck) return send(res, 409, { error: "A tick is already waiting on the turn barrier." });
    let timedOut: string[] = [];
    if (wait) {
      timedOut = await waitForBarrier(timeoutMs as number);
      for (const id of timedOut) turnTimeouts[id] = (turnTimeouts[id] ?? 0) + 1;
    }
    if (turnBarrier) endedTurn.clear();
    if (days !== undefined) kernel.runDays(days as number);
    else kernel.stepMinutes((minutes as number | undefined) ?? 5);
    send(res, 200, { date: kernel.date, day: kernel.state.day, minute: kernel.state.minute, finished: kernel.finished, kpis: kernel.kpis(), ...(turnBarrier ? { timedOut, turnTimeouts: { ...turnTimeouts } } : {}) });
  }

  function handleAdminStats(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    if (req.method !== "GET") return notAllowed(res, "GET");
    if (!isAdmin(bearer(req))) return unauthorized(res);
    send(res, 200, {
      date: kernel.date,
      day: kernel.state.day,
      minute: kernel.state.minute,
      mcpBusinesses: mcpBusinessIds,
      turnBarrier,
      endedTurn: [...endedTurn].filter(([, m]) => m === kernel.now).map(([id]) => id).sort(),
      turnTimeouts: { ...turnTimeouts },
      businesses: kernel.state.businesses.map((b) => ({ id: b.id, status: b.status, controller: b.controller, policy: b.policy, cash: b.cash, stats: b.stats })),
    });
  }

  async function handleOwner(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const id = ownerFor(bearer(req));
    if (path === "/api/my-business") {
      req.resume();
      if (req.method !== "GET") return notAllowed(res, "GET");
      if (!id) return unauthorized(res);
      return send(res, 200, buildOwnerPortal(kernel, id));
    }
    if (req.method !== "POST") return notAllowed(res, "POST");
    if (!id) {
      req.resume();
      return unauthorized(res);
    }
    const params = await readJson(req, res);
    if (!params) return;
    const { askId, decision, note = "" } = params;
    if (typeof askId !== "string" || typeof note !== "string" || (decision !== "approve" && decision !== "caution" && decision !== "deny")) {
      return send(res, 400, { error: "Send { askId, decision: approve | caution | deny, note? }." });
    }
    const result = kernel.ownerReply(id, askId, decision as TownOwnerDecision, note);
    send(res, result.accepted ? 200 : 409, result);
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
    if (path.startsWith("/api/citizen/")) {
      req.resume();
      if (req.method !== "GET") return notAllowed(res, "GET");
      let citizenId: string;
      try {
        citizenId = decodeURIComponent(path.slice("/api/citizen/".length));
      } catch {
        return send(res, 400, { error: "Invalid citizen id." });
      }
      const profile = buildCitizenProfile(kernel, citizenId);
      return profile ? send(res, 200, profile) : send(res, 404, { error: "Unknown citizen." });
    }
    switch (path) {
      case "/mcp":
        return handleMcp(req, res);
      case "/api/tick":
        return handleTick(req, res);
      case "/api/admin/stats":
        return handleAdminStats(req, res);
      case "/api/my-business":
      case "/api/owner-reply":
        return handleOwner(req, res, path);
      case "/health":
        req.resume();
        if (req.method !== "GET") return notAllowed(res, "GET");
        return send(res, 200, { ok: true, town: kernel.pack.meta.id, date: kernel.date, minute: kernel.state.minute, finished: kernel.finished });
      case "/api/state":
        req.resume();
        if (req.method !== "GET") return notAllowed(res, "GET");
        return send(res, 200, buildTownPublicState(kernel));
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
