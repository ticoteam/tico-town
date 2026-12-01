import {
  TICO_TOWN_MCP_TOOLS,
  dispatchMcpToolCall,
  type CityKernel,
  type McpToolDefinition,
  type McpToolResponse,
} from "@tico-town/kernel";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "tico-town", version: "0.1.0" } as const;

export const JSON_RPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
} as const;

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };

/** Handles one JSON-RPC message (raw JSON text or a parsed object). Returns `null` for notifications. */
export type McpRequestHandler = (message: unknown) => JsonRpcResponse | null;

export interface McpRequestHandlerOptions {
  /** Runs after every `sim/tick` clock advance, e.g. to let scripted suppliers and drivers act. */
  onTick?: (kernel: CityKernel) => void;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Request ids are echoed in every response, so they are capped to keep replies within their byte budget. */
export const MAX_REQUEST_ID_LENGTH = 128;

function isRequestId(value: unknown): value is string | number {
  return (typeof value === "string" && value.length <= MAX_REQUEST_ID_LENGTH) || (typeof value === "number" && Number.isFinite(value));
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

interface PropertySchema {
  type?: "string" | "number" | "integer" | "boolean";
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  enum?: unknown[];
}

/** Longest caller-supplied name echoed back in an error. */
export const MAX_ECHOED_NAME_LENGTH = 64;

/** A caller-supplied name, cut to `MAX_ECHOED_NAME_LENGTH` characters so an error can never blow the reply budget. */
export function clipName(value: string): string {
  return value.length > MAX_ECHOED_NAME_LENGTH ? `${value.slice(0, MAX_ECHOED_NAME_LENGTH)}...` : value;
}

/** Checks tool arguments against the subset of JSON Schema the Tico Town tools use. */
export function validateToolArguments(tool: McpToolDefinition, args: Record<string, unknown>): string | null {
  for (const key of tool.inputSchema.required ?? []) {
    if (args[key] === undefined) return `Missing required argument: ${key}`;
  }
  if (tool.inputSchema.additionalProperties === false) {
    const unknown = Object.keys(args).find((key) => !Object.hasOwn(tool.inputSchema.properties, key));
    if (unknown !== undefined) return `Unknown argument: ${clipName(unknown)}`;
  }
  for (const [key, raw] of Object.entries(tool.inputSchema.properties)) {
    const value = args[key];
    if (value === undefined) continue;
    const schema = raw as PropertySchema;
    const typeOk =
      schema.type === undefined ||
      (schema.type === "integer"
        ? Number.isInteger(value)
        : schema.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : typeof value === schema.type);
    if (!typeOk) return `Argument ${key} must be of type ${schema.type}.`;
    if (schema.minimum !== undefined && (value as number) < schema.minimum) {
      return `Argument ${key} must be >= ${schema.minimum}.`;
    }
    if (schema.maximum !== undefined && (value as number) > schema.maximum) {
      return `Argument ${key} must be <= ${schema.maximum}.`;
    }
    if (schema.minLength !== undefined && (value as string).length < schema.minLength) {
      return `Argument ${key} must be at least ${schema.minLength} characters.`;
    }
    if (schema.maxLength !== undefined && (value as string).length > schema.maxLength) {
      return `Argument ${key} must be at most ${schema.maxLength} characters.`;
    }
    if (schema.enum && !schema.enum.includes(value)) {
      return `Argument ${key} must be one of: ${schema.enum.join(", ")}.`;
    }
  }
  return null;
}

export function toolResult(res: McpToolResponse) {
  return { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok };
}

const TOOLS = new Map(TICO_TOWN_MCP_TOOLS.map((tool) => [tool.name, tool]));
const NOTIFICATION_PREFIX = "notifications/";

/**
 * MCP (2024-11-05) request handler over JSON-RPC 2.0 for one Harbor Flats kernel.
 * Tool calls act as `actor`. `sim/tick` advances the deterministic clock.
 */
export function createMcpRequestHandler(
  kernel: CityKernel,
  actor = "mcp-agent",
  options: McpRequestHandlerOptions = {},
): McpRequestHandler {
  function callMethod(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          capabilities: { tools: {} },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: TICO_TOWN_MCP_TOOLS };
      case "tools/call": {
        const { name, arguments: args = {} } = params;
        if (typeof name !== "string") {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call requires a string `name`.");
        }
        const tool = TOOLS.get(name);
        if (!tool) throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Unknown tool: ${clipName(name)}`);
        if (!isObject(args)) {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "tools/call `arguments` must be an object.");
        }
        const invalid = validateToolArguments(tool, args);
        if (invalid) return toolResult({ ok: false, error: `Invalid arguments: ${invalid}` });
        return toolResult(dispatchMcpToolCall(kernel, actor, name, args));
      }
      case "sim/tick": {
        const { minutes = 5, forceLateJobId, delayMinutes } = params;
        if (!isPositiveInteger(minutes)) {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "sim/tick `minutes` must be a positive integer.");
        }
        if (forceLateJobId === undefined && delayMinutes !== undefined) {
          throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, "sim/tick `delayMinutes` requires `forceLateJobId`.");
        }
        if (forceLateJobId !== undefined) {
          if (typeof forceLateJobId !== "string" || (delayMinutes !== undefined && !isPositiveInteger(delayMinutes))) {
            throw new RpcError(
              JSON_RPC_ERROR.INVALID_PARAMS,
              "sim/tick `forceLateJobId` must be a string and `delayMinutes` a positive integer.",
            );
          }
          if (!kernel.forceLateDelivery(forceLateJobId, delayMinutes)) {
            throw new RpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Job ${forceLateJobId} is not an active delivery.`);
          }
        }
        kernel.tick(minutes);
        options.onTick?.(kernel);
        return { minute: kernel.getState().minute };
      }
      default:
        throw new RpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${clipName(method)}`);
    }
  }

  return (message) => handleJsonRpcMessage(message, callMethod);
}

/**
 * JSON-RPC 2.0 envelope shared by the stdio and HTTP servers: parses, validates the request
 * shape and id, drops notifications (returns `null`), and maps `RpcError`s to error responses.
 */
export function handleJsonRpcMessage(
  message: unknown,
  callMethod: (method: string, params: Record<string, unknown>) => unknown,
): JsonRpcResponse | null {
  let request: unknown = message;
  if (typeof message === "string") {
    try {
      request = JSON.parse(message);
    } catch {
      return errorResponse(null, JSON_RPC_ERROR.PARSE_ERROR, "Parse error");
    }
  }

  if (Array.isArray(request)) {
    return errorResponse(null, JSON_RPC_ERROR.INVALID_REQUEST, "Batch requests are not supported.");
  }
  const id = isObject(request) && isRequestId(request.id) ? request.id : null;
  if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return errorResponse(id, JSON_RPC_ERROR.INVALID_REQUEST, "Invalid Request");
  }

  const hasId = "id" in request;
  if (request.method.startsWith(NOTIFICATION_PREFIX)) {
    // Notifications never get a response; unknown ones are ignored.
    return hasId ? errorResponse(id, JSON_RPC_ERROR.INVALID_REQUEST, "Notifications must not include an id.") : null;
  }
  if (!isRequestId(request.id)) {
    return errorResponse(null, JSON_RPC_ERROR.INVALID_REQUEST, `Requests need a string (up to ${MAX_REQUEST_ID_LENGTH} characters) or finite number id.`);
  }

  const params = request.params;
  if (params !== undefined && !isObject(params)) {
    return errorResponse(request.id, JSON_RPC_ERROR.INVALID_PARAMS, "`params` must be an object.");
  }
  try {
    return { jsonrpc: "2.0", id: request.id, result: callMethod(request.method, params ?? {}) };
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    return errorResponse(request.id, err.code, err.message);
  }
}
