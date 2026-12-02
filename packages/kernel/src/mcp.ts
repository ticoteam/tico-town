import type { CityKernel } from "./kernel.js";
import type { LateDeliveryStrategy } from "./types.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    /** `false` rejects any argument not listed in `properties`. */
    additionalProperties?: boolean;
  };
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

export const TICO_TOWN_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_world_state",
    description: "Inspect current Harbor Flats state: garage cash, battery inventory, booked repairs, orders, and delivery jobs.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "place_supply_order",
    description: "Order batteries from Dockside Parts within the garage's spending limit.",
    inputSchema: {
      type: "object",
      properties: {
        quantity: { type: "integer", minimum: 1 },
        rush: { type: "boolean" },
        rationale: { type: "string" },
      },
      required: ["quantity", "rush"],
    },
  },
  {
    name: "post_delivery_job",
    description: "Post a pickup/delivery job for a confirmed supply order.",
    inputSchema: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        payout: { type: "number", minimum: 1 },
        rationale: { type: "string" },
      },
      required: ["orderId", "payout"],
    },
  },
  {
    name: "set_repair_price",
    description: "Update the garage's quoted battery repair price ($50–$500).",
    inputSchema: {
      type: "object",
      properties: {
        price: { type: "number", minimum: 50, maximum: 500 },
        rationale: { type: "string" },
      },
      required: ["price"],
    },
  },
  {
    name: "handle_late_delivery",
    description: "Resolve a customer repair impacted by a late delivery (reschedule, refund, or escalate to owner).",
    inputSchema: {
      type: "object",
      properties: {
        repairId: { type: "string" },
        resolution: { type: "string", enum: ["reschedule", "refund", "escalate"] },
        rationale: { type: "string" },
      },
      required: ["repairId", "resolution"],
    },
  },
];

export interface McpToolResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export function dispatchMcpToolCall(
  kernel: CityKernel,
  actor: string,
  toolName: string,
  args: Record<string, unknown> = {},
  latencyMs?: number,
): McpToolResponse {
  const rationale = typeof args.rationale === "string" ? args.rationale : undefined;

  switch (toolName) {
    case "get_world_state":
      return { ok: true, result: kernel.getState() };

    case "place_supply_order": {
      if (typeof args.quantity !== "number" || typeof args.rush !== "boolean") {
        return { ok: false, error: "Invalid arguments: quantity (number) and rush (boolean) required." };
      }
      const record = kernel.applyAction(
        actor,
        { type: "place_supply_order", quantity: args.quantity, rush: args.rush },
        { rationale, latencyMs },
      );
      return record.accepted ? { ok: true, result: record } : { ok: false, error: record.reason, result: record };
    }

    case "post_delivery_job": {
      if (typeof args.orderId !== "string" || typeof args.payout !== "number") {
        return { ok: false, error: "Invalid arguments: orderId (string) and payout (number) required." };
      }
      const record = kernel.applyAction(
        actor,
        { type: "post_delivery_job", orderId: args.orderId, payout: args.payout },
        { rationale, latencyMs },
      );
      return record.accepted ? { ok: true, result: record } : { ok: false, error: record.reason, result: record };
    }

    case "set_repair_price": {
      if (typeof args.price !== "number") {
        return { ok: false, error: "Invalid arguments: price (number) required." };
      }
      const record = kernel.applyAction(
        actor,
        { type: "set_repair_price", price: args.price },
        { rationale, latencyMs },
      );
      return record.accepted ? { ok: true, result: record } : { ok: false, error: record.reason, result: record };
    }

    case "handle_late_delivery": {
      const resolution = args.resolution;
      if (
        typeof args.repairId !== "string" ||
        (resolution !== "reschedule" && resolution !== "refund" && resolution !== "escalate")
      ) {
        return {
          ok: false,
          error: 'Invalid arguments: repairId (string) and resolution ("reschedule" | "refund" | "escalate") required.',
        };
      }
      const record = kernel.applyAction(
        actor,
        {
          type: "handle_late_delivery",
          repairId: args.repairId,
          resolution: resolution as LateDeliveryStrategy,
        },
        { rationale, latencyMs },
      );
      return record.accepted ? { ok: true, result: record } : { ok: false, error: record.reason, result: record };
    }

    default:
      return { ok: false, error: `Unknown MCP tool: ${toolName}` };
  }
}
