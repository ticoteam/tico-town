import type { McpToolDefinition, McpToolResponse } from "../mcp.js";
import { MARKET_RULES, minDeliveryEtaMinutes, type MarketKernel } from "./marketKernel.js";
import {
  PRODUCT_SKU_IDS,
  RAW_SKU_IDS,
  SKU_IDS,
  type LeaderboardEntry,
  type MarketAction,
  type MarketActionRecord,
  type MarketState,
  type ProductSkuId,
  type SkuId,
} from "./types.js";

const rationale = { type: "string", maxLength: 1000, description: "Why you are doing this (kept in the replay log)." };
const id = (description: string) => ({ type: "string", minLength: 1, maxLength: 64, description });

/**
 * Market tools. None takes an entity id for "who am I": the server binds every call to the
 * caller's own entity, so a business can only act as itself.
 */
export const MARKET_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_market_state",
    description:
      "Public view of Tico Town: clock, weather, every business's location, reputation and active listings (with stock), open orders waiting for couriers, and citizens on the street.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_my_org",
    description:
      "Your own business in full: cash, inventory, listings, scorecard, your orders (as buyer, seller, or courier), related delivery bids, your messages, and the market rules.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_listing",
    description:
      "Set your own price for a SKU (suppliers: raw goods wholesale; stands: lemonade/hotdog retail). active=false pauses the listing.",
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string", enum: [...SKU_IDS] },
        price: { type: "number", minimum: 0.01, maximum: MARKET_RULES.maxPrice },
        active: { type: "boolean" },
        rationale,
      },
      required: ["sku", "price"],
      additionalProperties: false,
    },
  },
  {
    name: "place_b2b_order",
    description:
      "Stands only: buy raw goods from a supplier at its listed price. Cash is held in escrow until delivery; the order then needs a courier (accept_delivery_bid) before its deadline or it is cancelled and refunded.",
    inputSchema: {
      type: "object",
      properties: {
        sellerId: id("Supplier entity id."),
        sku: { type: "string", enum: [...RAW_SKU_IDS] },
        quantity: { type: "integer", minimum: 1, maximum: MARKET_RULES.maxOrderQuantity },
        rationale,
      },
      required: ["sellerId", "sku", "quantity"],
      additionalProperties: false,
    },
  },
  {
    name: "bid_delivery",
    description: "Couriers only: offer to deliver an open order for a fee within etaMinutes (must cover travel time).",
    inputSchema: {
      type: "object",
      properties: {
        orderId: id("Order id."),
        fee: { type: "number", minimum: 0.01, maximum: MARKET_RULES.maxDeliveryFee },
        etaMinutes: { type: "integer", minimum: 1, maximum: MARKET_RULES.maxEtaMinutes },
        rationale,
      },
      required: ["orderId", "fee", "etaMinutes"],
      additionalProperties: false,
    },
  },
  {
    name: "accept_delivery_bid",
    description: "Hire a courier for one of your own orders. The fee goes into escrow and is paid to the courier on delivery.",
    inputSchema: {
      type: "object",
      properties: { bidId: id("Bid id."), rationale },
      required: ["bidId"],
      additionalProperties: false,
    },
  },
  {
    name: "produce_item",
    description: "Stands only: craft lemonade (1 lemon + 1 sugar + 1 ice + 1 cup) or a hotdog (1 hotdog_pack).",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", enum: [...PRODUCT_SKU_IDS] },
        quantity: { type: "integer", minimum: 1, maximum: MARKET_RULES.maxProduceQuantity },
        rationale,
      },
      required: ["item"],
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description: "Send another business a message (negotiation, pushback, partnership offers).",
    inputSchema: {
      type: "object",
      properties: {
        toId: id("Recipient entity id."),
        body: { type: "string", minLength: 1, maxLength: MARKET_RULES.maxMessageLength },
        rationale,
      },
      required: ["toId", "body"],
      additionalProperties: false,
    },
  },
];

/** What any business can see on the street. Never includes other businesses' cash, costs, or messages. */
export function buildMarketPublicView(state: MarketState, viewerId: string) {
  const byId = new Map(state.entities.map((e) => [e.id, e]));
  const viewer = byId.get(viewerId);
  return {
    you: viewerId,
    minute: state.minute,
    weather: state.weather,
    map: state.map,
    entities: state.entities.map((e) => ({
      id: e.id,
      name: e.name,
      type: e.type,
      location: e.location,
      reputation: e.reputation,
      listings: Object.values(e.listings)
        .filter((l) => l.active)
        .map((l) => ({ sku: l.sku, price: l.price, stock: e.inventory[l.sku] ?? 0 })),
    })),
    openOrders: state.orders
      .filter((o) => o.status === "open_for_bids")
      .map((o) => {
        const seller = byId.get(o.sellerId);
        const buyer = byId.get(o.buyerId);
        return {
          id: o.id,
          buyerId: o.buyerId,
          sellerId: o.sellerId,
          sku: o.sku,
          quantity: o.quantity,
          totalCost: o.totalCost,
          placedAtMinute: o.placedAtMinute,
          dueAtMinute: o.dueAtMinute,
          bidCount: state.bids.filter((b) => b.orderId === o.id && b.status === "open").length,
          ...(viewer?.type === "courier" && seller && buyer
            ? { yourMinEtaMinutes: minDeliveryEtaMinutes(viewer.location, seller.location, buyer.location) }
            : {}),
        };
      }),
    citizens: state.citizens.map((c) => ({ id: c.id, position: c.position, thirst: c.thirst, hunger: c.hunger })),
  };
}

/**
 * What a live observer (the web view) may see: positions, public prices, couriers on the road,
 * citizens, and a scoreboard. Never cash, profit, inventory, wholesale prices, bids, messages, or rngState.
 */
export function buildMarketObserverView(state: MarketState, leaderboard: LeaderboardEntry[]) {
  return {
    minute: state.minute,
    weather: state.weather,
    map: state.map,
    entities: state.entities.map((e) => ({
      id: e.id,
      name: e.name,
      type: e.type,
      location: e.location,
      reputation: e.reputation,
      listings: Object.values(e.listings)
        .filter((l) => l.active && (PRODUCT_SKU_IDS as readonly string[]).includes(l.sku))
        .map((l) => ({ sku: l.sku, price: l.price })),
    })),
    transits: state.orders
      .filter((o) => o.status === "in_transit")
      .map((o) => ({
        orderId: o.id,
        courierId: o.assignedCourierId,
        sellerId: o.sellerId,
        buyerId: o.buyerId,
        sku: o.sku,
        quantity: o.quantity,
        deliverAtMinute: o.deliverAtMinute,
      })),
    citizens: state.citizens.map((c) => ({ id: c.id, name: c.name, position: c.position, thirst: c.thirst, hunger: c.hunger })),
    // No money figures: with public prices, net profit per tick would reveal a business's exact cash.
    leaderboard: leaderboard.map((e) => ({
      rank: e.rank,
      entityId: e.entityId,
      name: e.name,
      type: e.type,
      reputation: e.reputation,
      deliveriesCompleted: e.deliveriesCompleted,
    })),
  };
}

/** The caller's own business in full, plus only the orders, bids, and messages it is party to. */
export function buildMarketOrgView(state: MarketState, entityId: string) {
  const entity = state.entities.find((e) => e.id === entityId);
  if (!entity) return undefined;
  const orders = state.orders.filter(
    (o) => o.buyerId === entityId || o.sellerId === entityId || o.assignedCourierId === entityId,
  );
  const myOrderIds = new Set(state.orders.filter((o) => o.buyerId === entityId).map((o) => o.id));
  return {
    minute: state.minute,
    weather: state.weather,
    entity: { ...entity, netProfit: Math.round((entity.revenue - entity.spend) * 100) / 100 },
    orders,
    bids: state.bids.filter((b) => b.courierId === entityId || myOrderIds.has(b.orderId)),
    messages: state.messages.filter((m) => m.fromId === entityId || m.toId === entityId),
    rules: MARKET_RULES,
  };
}

function str(value: unknown): value is string {
  return typeof value === "string";
}

function fromRecord(record: MarketActionRecord): McpToolResponse {
  return record.accepted ? { ok: true, result: record } : { ok: false, error: record.reason, result: record };
}

/**
 * Runs one market MCP tool as `actorEntityId`. The actor comes from the caller (e.g. a bearer
 * token), never from `args`, so cross-tenant writes are impossible by construction.
 */
export function dispatchMarketMcpTool(
  kernel: MarketKernel,
  actorEntityId: string,
  toolName: string,
  args: Record<string, unknown> = {},
): McpToolResponse {
  if (!kernel.getEntity(actorEntityId)) return { ok: false, error: `Unknown entity: ${actorEntityId}` };
  const opts = { rationale: str(args.rationale) ? args.rationale : undefined };
  const act = (action: MarketAction) => fromRecord(kernel.applyAction(actorEntityId, action, opts));
  const invalid = (message: string): McpToolResponse => ({ ok: false, error: `Invalid arguments: ${message}` });

  switch (toolName) {
    case "get_market_state":
      return { ok: true, result: buildMarketPublicView(kernel.getState(), actorEntityId) };
    case "get_my_org":
      return { ok: true, result: buildMarketOrgView(kernel.getState(), actorEntityId) };
    case "set_listing":
      if (!str(args.sku) || typeof args.price !== "number") return invalid("sku (string) and price (number) required.");
      if (args.active !== undefined && typeof args.active !== "boolean") return invalid("active must be a boolean.");
      return act({
        type: "set_listing",
        sku: args.sku as SkuId,
        price: args.price,
        ...(args.active !== undefined ? { active: args.active as boolean } : {}),
      });
    case "place_b2b_order":
      if (!str(args.sellerId) || !str(args.sku) || typeof args.quantity !== "number") {
        return invalid("sellerId (string), sku (string), and quantity (integer) required.");
      }
      return act({ type: "place_b2b_order", sellerId: args.sellerId, sku: args.sku as SkuId, quantity: args.quantity });
    case "bid_delivery":
      if (!str(args.orderId) || typeof args.fee !== "number" || typeof args.etaMinutes !== "number") {
        return invalid("orderId (string), fee (number), and etaMinutes (integer) required.");
      }
      return act({ type: "bid_delivery", orderId: args.orderId, fee: args.fee, etaMinutes: args.etaMinutes });
    case "accept_delivery_bid":
      if (!str(args.bidId)) return invalid("bidId (string) required.");
      return act({ type: "accept_delivery_bid", bidId: args.bidId });
    case "produce_item":
      if (!str(args.item) || (args.quantity !== undefined && typeof args.quantity !== "number")) {
        return invalid("item (string) and optional quantity (integer) required.");
      }
      return act({
        type: "produce_item",
        item: args.item as ProductSkuId,
        ...(args.quantity !== undefined ? { quantity: args.quantity as number } : {}),
      });
    case "send_message":
      if (!str(args.toId) || !str(args.body)) return invalid("toId (string) and body (string) required.");
      return act({ type: "send_message", toId: args.toId, body: args.body });
    default:
      return { ok: false, error: `Unknown MCP tool: ${toolName}` };
  }
}
