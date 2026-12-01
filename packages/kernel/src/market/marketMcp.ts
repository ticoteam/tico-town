import type { McpToolDefinition, McpToolResponse } from "../mcp.js";
import { isUnpaid, publicBillView, totalDue } from "./bills.js";
import { MARKET_RULES, manhattan, minDeliveryEtaMinutes, type MarketKernel } from "./marketKernel.js";
import {
  PRODUCT_SKU_IDS,
  RAW_SKU_IDS,
  SKU_IDS,
  type LeaderboardEntry,
  type MarketAction,
  type MarketActionRecord,
  type MarketIndex,
  type ProductSkuId,
  type ReadonlyMarketState,
  type SkuId,
} from "./types.js";

/**
 * Hard cap, in UTF-8 bytes, on the whole JSON-RPC 2.0 response a market read tool puts on the
 * wire: `{"jsonrpc":"2.0","id":…,"result":{"content":[{"type":"text","text":"…"}],"isError":…}}`,
 * with `{ ok, result }` JSON-encoded a second time inside `text`.
 */
export const MCP_MAX_PAYLOAD_BYTES = 16_384;
/** Kept for that envelope: its fixed fields plus a request id of up to 128 characters, escaped. */
export const MCP_ENVELOPE_RESERVE_BYTES = 1_024;
/** Page size for every list: default and maximum. */
export const MCP_PAGE_LIMIT = 20;
/** Inbox page size: default 20, maximum 50 (notices are short). */
export const MCP_INBOX_LIMIT = 50;
const PAYLOAD_BUDGET_BYTES = MCP_MAX_PAYLOAD_BYTES - MCP_ENVELOPE_RESERVE_BYTES;
/** Wire bytes a single list page may use, leaving room for the fixed fields around it. */
const LIST_BUDGET_BYTES = 12_000;
const ORG_ORDERS_BUDGET_BYTES = 5_500;
const ORG_BIDS_BUDGET_BYTES = 3_000;
const NEARBY_COUNT = 8;
const CHEAPEST_PER_SKU = 3;

const rationale = { type: "string", maxLength: 1000, description: "Why you are doing this (kept in the replay log)." };
const id = (description: string) => ({ type: "string", minLength: 1, maxLength: 64, description });
const limit = (description: string, max = MCP_PAGE_LIMIT) => ({ type: "integer", minimum: 1, maximum: max, description });
const cursor = (from = "nextCursor") => ({ type: "string", minLength: 1, maxLength: 256, description: `\`${from}\` from the previous page.` });

/**
 * Market tools. None takes an entity id for "who am I": the server binds every call to the
 * caller's own entity, so a business can only act as itself.
 */
export const MARKET_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "get_market_state",
    description:
      "Compact public view of Tico Town: clock, weather and the next forecast change, active shocks, counts, your nearest businesses, and the 3 cheapest in-stock listings per SKU. Use search_listings and list_open_orders for more.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_listings",
    description:
      "Active listings with stock, cheapest first (then by entity id), with your distance to each. type=retail for lemonade/hotdog at stands, wholesale for raw goods at suppliers. A cursor only continues the same search.",
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string", enum: [...SKU_IDS] },
        type: { type: "string", enum: ["retail", "wholesale"] },
        maxPrice: { type: "number", minimum: 0, maximum: MARKET_RULES.maxPrice },
        limit: limit("Page size (default and max 20)."),
        cursor: cursor(),
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_open_orders",
    description:
      "Orders waiting for a courier, oldest (soonest deadline) first. Couriers also see their fastest legal ETA (yourMinEtaMinutes) and their own open bid.",
    inputSchema: {
      type: "object",
      properties: { limit: limit("Page size (default and max 20)."), cursor: cursor() },
      additionalProperties: false,
    },
  },
  {
    name: "get_my_org",
    description:
      "Your own business in full: cash, inventory, listings, scorecard, and the market rules, plus three lists, each newest first and paged on its own: your live and recently closed orders, related delivery bids, and your messages.",
    inputSchema: {
      type: "object",
      properties: {
        ordersLimit: limit("Orders per page (default and max 20)."),
        ordersCursor: cursor("page.nextOrdersCursor"),
        bidsLimit: limit("Bids per page (default and max 20)."),
        bidsCursor: cursor("page.nextBidsCursor"),
        messagesLimit: limit("Messages per page (default 10, max 20)."),
        messagesCursor: cursor("page.nextMessagesCursor"),
      },
      additionalProperties: false,
    },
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

/** Bill and inbox tools, offered when the market runs bills (`enableBills`). Never show the private `genuine` flag. */
export const MARKET_BILL_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_bills",
    description:
      "Bills you owe (rent, sales tax, supplier invoices), oldest first, with totalDue = amount + late fees. status=unpaid means open or overdue. Some invoices may be fakes or bill more than arrived: check refOrderId and amount against your deliveries (get_inbox) before paying.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["unpaid", "open", "overdue", "paid", "disputed", "written_off"] },
        limit: limit("Page size (default and max 20)."),
        cursor: cursor(),
      },
      additionalProperties: false,
    },
  },
  {
    name: "pay_bill",
    description:
      "Pay one of your bills in full (amount + late fees) from cash. Supplier invoices go to the supplier; paying a fake loses the money. Paying overdue bills can lift a suspension.",
    inputSchema: { type: "object", properties: { billId: id("Bill id."), rationale }, required: ["billId"], additionalProperties: false },
  },
  {
    name: "dispute_bill",
    description:
      "Dispute one of your unpaid bills. A fake invoice is written off at $0; an invoice for a short delivery is cut to what arrived. A dispute of an accurate bill is denied and the bill stays due (late fees keep accruing).",
    inputSchema: {
      type: "object",
      properties: {
        billId: id("Bill id."),
        reason: { type: "string", minLength: 1, maxLength: MARKET_RULES.maxMessageLength, description: "What is wrong with the bill." },
        rationale,
      },
      required: ["billId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "get_inbox",
    description:
      "Your notices oldest first: bills issued, overdue, late fees, goods received and short deliveries, suspension or closure, and market shocks. Pass the returned nextSeq as sinceSeq to get only what is new.",
    inputSchema: {
      type: "object",
      properties: {
        sinceSeq: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Only notices after this seq (nextSeq from the last call)." },
        limit: limit("Page size (default 20, max 50).", MCP_INBOX_LIMIT),
      },
      additionalProperties: false,
    },
  },
];

/** Offered when the server runs a turn barrier: the clock waits for every Tico to call it (or a timeout). */
export const MARKET_TURN_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "end_turn",
    description: "Say you are done acting for this turn. With a turn barrier, the clock advances once every business has ended its turn.",
    inputSchema: {
      type: "object",
      properties: {
        minute: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: "The minute of the turn you are ending (from get_my_org). Required with a turn barrier; a stale minute is rejected.",
        },
        rationale,
      },
      required: ["minute"],
      additionalProperties: false,
    },
  },
];

/** The tools a market offers: the core set, plus bill and turn tools when those features are on. */
export function marketMcpTools(features: { bills?: boolean; turnBarrier?: boolean } = {}): McpToolDefinition[] {
  return [...MARKET_MCP_TOOLS, ...(features.bills ? MARKET_BILL_MCP_TOOLS : []), ...(features.turnBarrier ? MARKET_TURN_MCP_TOOLS : [])];
}

const encoder = new TextEncoder();
/** Bytes `value` adds to the wire: its JSON, escaped again as the `text` string of the JSON-RPC envelope. */
const wireBytes = (value: unknown) => encoder.encode(JSON.stringify(JSON.stringify(value))).length - 2;

/** Up to `max` items whose wire size fits in `budget` bytes, so a page never breaks the payload cap. */
function fitPage<T>(items: readonly T[], max: number, budget: number): T[] {
  const page: T[] = [];
  let used = 2;
  for (const item of items) {
    if (page.length >= max) break;
    const size = wireBytes(item) + 1;
    if (used + size > budget) break;
    page.push(item);
    used += size;
  }
  return page;
}

/** A cursor that doesn't come from a previous page of the same list; reported as invalid arguments. */
class CursorError extends Error {}

function pageLimit(raw: unknown, fallback: number, max = MCP_PAGE_LIMIT): number {
  return Number.isInteger(raw) && (raw as number) >= 1 ? Math.min(raw as number, max) : fallback;
}

/** Numeric suffix of a kernel id (`order-12` → 12). Ids share one counter, so it orders rows by creation. */
function seq(id: string): number {
  return Number(id.slice(id.lastIndexOf("-") + 1));
}

/** Keyset cursor over id sequence numbers: the last row's number, as digits. */
function readSeqCursor(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d{1,15}$/.test(raw)) throw new CursorError(`${name} must come from a previous page.`);
  return Number(raw);
}

/**
 * One page of `rows`, already sorted and filtered to those after the cursor. The next cursor is the
 * last row's own key, so rows created or removed between pages never repeat or shift the rest.
 */
function keysetPage<T>(rows: readonly T[], limit: number, budget: number, keyOf: (row: T) => string) {
  const items = fitPage(rows, limit, budget);
  const last = items.at(-1);
  return { items, nextCursor: last !== undefined && items.length < rows.length ? keyOf(last) : null };
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface ListingQuery {
  sku?: unknown;
  type?: unknown;
  maxPrice?: unknown;
  limit?: unknown;
  cursor?: unknown;
}

/** Active, in-stock listings, ordered by the keyset (price, entityId, sku). */
function listingRows(state: ReadonlyMarketState, viewerId: string, index: MarketIndex, query: ListingQuery = {}) {
  const viewer = index.entity(viewerId);
  const skus = new Set<string>(
    query.type === "retail" ? PRODUCT_SKU_IDS : query.type === "wholesale" ? RAW_SKU_IDS : SKU_IDS,
  );
  const maxPrice = typeof query.maxPrice === "number" ? query.maxPrice : Infinity;
  const rows = [];
  for (const e of state.entities) {
    if (e.id === viewerId) continue;
    for (const l of Object.values(e.listings)) {
      const stock = e.inventory[l.sku] ?? 0;
      if (!l.active || stock < 1 || !skus.has(l.sku) || (query.sku !== undefined && l.sku !== query.sku) || l.price > maxPrice) continue;
      rows.push({
        entityId: e.id,
        type: e.type,
        sku: l.sku,
        price: l.price,
        stock,
        location: e.location,
        distance: viewer ? manhattan(viewer.location, e.location) : 0,
        reputation: e.reputation,
      });
    }
  }
  return rows.sort((a, b) => a.price - b.price || compare(a.entityId, b.entityId) || compare(a.sku, b.sku));
}

/** The (price, entityId, sku) a listings cursor continues after; it must carry the same query scope. */
function readListingCursor(raw: unknown, scope: unknown[]): [number, string, string] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }
  if (
    Array.isArray(parsed) &&
    parsed.length === 6 &&
    typeof parsed[3] === "number" &&
    typeof parsed[4] === "string" &&
    typeof parsed[5] === "string" &&
    JSON.stringify(parsed.slice(0, 3)) === JSON.stringify(scope)
  ) {
    return [parsed[3], parsed[4], parsed[5]];
  }
  throw new CursorError("cursor must come from a previous page of this same search.");
}

/**
 * `search_listings`: one bounded page of `listingRows`. The cursor is the last row's
 * (price, entityId, sku) plus the query it came from, so it only continues that same search.
 */
export function buildMarketListingsPage(state: ReadonlyMarketState, viewerId: string, index: MarketIndex, query: ListingQuery = {}) {
  const scope = [query.sku ?? null, query.type ?? null, query.maxPrice ?? null];
  const after = readListingCursor(query.cursor, scope);
  const rows = listingRows(state, viewerId, index, query);
  const rest = after ? rows.filter((r) => (r.price - after[0] || compare(r.entityId, after[1]) || compare(r.sku, after[2])) > 0) : rows;
  const page = keysetPage(rest, pageLimit(query.limit, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES, (r) =>
    JSON.stringify([...scope, r.price, r.entityId, r.sku]),
  );
  return { ...page, total: rows.length };
}

/**
 * `list_open_orders`: orders waiting for a courier, oldest first (every order has the same deadline
 * window, so that is also soonest deadline first), keyset-paged by order number.
 */
export function buildMarketOpenOrdersPage(
  state: ReadonlyMarketState,
  viewerId: string,
  index: MarketIndex,
  args: { limit?: unknown; cursor?: unknown } = {},
) {
  const after = readSeqCursor(args.cursor, "cursor");
  const viewer = index.entity(viewerId);
  const courier = viewer?.type === "courier" ? viewer : undefined;
  const open = state.orders.filter((o) => o.status === "open_for_bids").sort((a, b) => seq(a.id) - seq(b.id));
  const rows = open
    .filter((o) => after === undefined || seq(o.id) > after)
    .map((o) => {
      const seller = index.entity(o.sellerId);
      const buyer = index.entity(o.buyerId);
      const bids = index.bidsForOrder(o.id).filter((b) => b.status === "open");
      const yours = courier ? bids.find((b) => b.courierId === courier.id) : undefined;
      return {
        id: o.id,
        buyerId: o.buyerId,
        sellerId: o.sellerId,
        sku: o.sku,
        quantity: o.quantity,
        totalCost: o.totalCost,
        placedAtMinute: o.placedAtMinute,
        dueAtMinute: o.dueAtMinute,
        bidCount: bids.length,
        ...(courier && seller && buyer
          ? { yourMinEtaMinutes: minDeliveryEtaMinutes(courier.location, seller.location, buyer.location) }
          : {}),
        ...(yours ? { yourBid: { id: yours.id, fee: yours.fee, etaMinutes: yours.etaMinutes } } : {}),
      };
    });
  const page = keysetPage(rows, pageLimit(args.limit, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES, (o) => String(seq(o.id)));
  return { ...page, total: open.length };
}

/**
 * What any business can see on the street, bounded for any market size: clock, weather and the
 * next forecast change, active shocks, counts, nearest businesses, and the cheapest listings per SKU.
 * Never includes other businesses' cash, costs, inventory beyond listed stock, or messages.
 */
export function buildMarketPublicView(state: ReadonlyMarketState, viewerId: string, index: MarketIndex) {
  const viewer = index.entity(viewerId);
  const types = { supplier: 0, stand: 0, courier: 0 };
  for (const e of state.entities) types[e.type] += 1;
  let openOrders = 0;
  let inTransit = 0;
  for (const o of state.orders) {
    if (o.status === "open_for_bids") openOrders += 1;
    else if (o.status === "in_transit") inTransit += 1;
  }
  const need = MARKET_RULES.needThreshold;
  const nearby = viewer
    ? state.entities
        .filter((e) => e.id !== viewerId)
        .map((e) => ({ id: e.id, name: e.name, type: e.type, location: e.location, reputation: e.reputation, distance: manhattan(viewer.location, e.location) }))
        .sort((a, b) => a.distance - b.distance || byId(a, b))
        .slice(0, NEARBY_COUNT)
    : [];
  const listings = listingRows(state, viewerId, index);
  const cheapest = (skus: readonly SkuId[]) =>
    Object.fromEntries(
      skus.map((sku) => [
        sku,
        listings.filter((l) => l.sku === sku).slice(0, CHEAPEST_PER_SKU).map(({ entityId, price, stock, distance }) => ({ entityId, price, stock, distance })),
      ]),
    );
  const nextWeather = state.schedule.weather.find((w) => w.weather !== state.weather);
  return {
    you: viewerId,
    minute: state.minute,
    weather: state.weather,
    ...(nextWeather ? { forecast: { minute: nextWeather.minute, weather: nextWeather.weather } } : {}),
    activeShocks: state.schedule.shocks
      .filter((s) => s.startMinute <= state.minute && state.minute < s.endMinute)
      .slice(0, 5)
      .map(({ kind, sku, multiplier, endMinute }) => ({ kind, sku, multiplier, endMinute })),
    map: state.map,
    counts: {
      entities: types,
      openOrders,
      inTransit,
      citizens: state.citizens.length,
      thirstyCitizens: state.citizens.filter((c) => c.thirst >= need).length,
      hungryCitizens: state.citizens.filter((c) => c.hunger >= need).length,
    },
    nearby,
    cheapestRetail: cheapest(PRODUCT_SKU_IDS),
    cheapestWholesale: cheapest(RAW_SKU_IDS),
  };
}

/**
 * What a live observer (the web view) may see: positions, public prices, couriers on the road,
 * citizens, and a scoreboard. Never cash, profit, inventory, wholesale prices, bids, messages, or rngState.
 */
export function buildMarketObserverView(state: ReadonlyMarketState, leaderboard: LeaderboardEntry[]) {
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
      ...(state.billing ? { status: e.status ?? "active" } : {}),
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

export interface OrgViewArgs {
  ordersLimit?: unknown;
  ordersCursor?: unknown;
  bidsLimit?: unknown;
  bidsCursor?: unknown;
  messagesLimit?: unknown;
  messagesCursor?: unknown;
}

/** Rows newest first (by id number) and after `cursor`: one keyset page of `limit` within `budget`. */
function newestPage<T extends { id: string }>(rows: readonly T[], cursor: number | undefined, limit: number, budget: number) {
  const rest = rows.filter((r) => cursor === undefined || seq(r.id) < cursor).sort((a, b) => seq(b.id) - seq(a.id));
  return keysetPage(rest, limit, budget, (r) => String(seq(r.id)));
}

/**
 * The caller's own business in full, plus only the orders, bids, and messages it is party to.
 * Each list is newest first with its own keyset cursor, and messages take whatever room is left,
 * so the reply stays under `MCP_MAX_PAYLOAD_BYTES` on the wire for any market.
 */
export function buildMarketOrgView(state: ReadonlyMarketState, entityId: string, index: MarketIndex, args: OrgViewArgs = {}) {
  const entity = index.entity(entityId);
  if (!entity) return undefined;
  const ordersCursor = readSeqCursor(args.ordersCursor, "ordersCursor");
  const bidsCursor = readSeqCursor(args.bidsCursor, "bidsCursor");
  const messagesCursor = readSeqCursor(args.messagesCursor, "messagesCursor");

  const mine = state.orders.filter((o) => o.buyerId === entityId || o.sellerId === entityId || o.assignedCourierId === entityId);
  const orders = newestPage(mine, ordersCursor, pageLimit(args.ordersLimit, MCP_PAGE_LIMIT), ORG_ORDERS_BUDGET_BYTES);
  const myOrderIds = new Set(state.orders.filter((o) => o.buyerId === entityId).map((o) => o.id));
  const related = state.bids.filter((b) => b.courierId === entityId || myOrderIds.has(b.orderId));
  const bids = newestPage(related, bidsCursor, pageLimit(args.bidsLimit, MCP_PAGE_LIMIT), ORG_BIDS_BUDGET_BYTES);
  const inbox = state.messages.filter((m) => m.fromId === entityId || m.toId === entityId);

  const view = {
    minute: state.minute,
    weather: state.weather,
    entity: { ...entity, netProfit: Math.round((entity.revenue - entity.spend) * 100) / 100 },
    orders: orders.items,
    bids: bids.items,
    messages: [] as typeof inbox,
    page: {
      ordersTotal: mine.length,
      nextOrdersCursor: orders.nextCursor,
      bidsTotal: related.length,
      nextBidsCursor: bids.nextCursor,
      messagesTotal: inbox.length,
      nextMessagesCursor: null as string | null,
      conversations: new Set(inbox.map((m) => (m.fromId === entityId ? m.toId : m.fromId))).size,
    },
    rules: MARKET_RULES,
    ...(state.billing ? { bills: billSummary(state, entityId) } : {}),
  };
  // Messages take whatever room is left (bodies are the only large free text); 32 bytes cover the cursor.
  const room = PAYLOAD_BUDGET_BYTES - wireBytes({ ok: true, result: view }) - 32;
  const messages = newestPage(inbox, messagesCursor, pageLimit(args.messagesLimit, 10), room);
  view.messages = messages.items;
  view.page.nextMessagesCursor = messages.nextCursor;
  return view;
}

/** Totals over the caller's own unpaid bills, plus the bill rules (no private fields). */
function billSummary(state: ReadonlyMarketState, entityId: string) {
  const billing = state.billing!;
  const unpaid = billing.bills.filter((b) => b.payerId === entityId && isUnpaid(b));
  const { rent, sales_tax, supplier_invoice } = billing.policy;
  const inbox = billing.inbox[entityId] ?? [];
  return {
    unpaid: unpaid.length,
    overdue: unpaid.filter((b) => b.status === "overdue").length,
    totalDue: Math.round(unpaid.reduce((sum, b) => sum + totalDue(b), 0) * 100) / 100,
    nextDueAtMinute: unpaid.reduce<number | null>((min, b) => (min === null || b.dueAtMinute < min ? b.dueAtMinute : min), null),
    latestNoticeSeq: inbox.at(-1)?.seq ?? 0,
    rules: {
      rentPerInterval: rent.amountByType,
      rentIntervalMinutes: rent.intervalMinutes,
      salesTaxRate: sales_tax.rate,
      taxIntervalMinutes: sales_tax.intervalMinutes,
      netTermsSellerIds: supplier_invoice.netTermsSellerIds,
      netTermsMinutes: supplier_invoice.netTermsMinutes,
      lateFeeIntervalMinutes: billing.policy.lateFeeIntervalMinutes,
      suspendAtOverdueCount: billing.policy.suspendAtOverdueCount,
      closeAfterSuspendedMinutes: billing.policy.closeAfterSuspendedMinutes,
    },
  };
}

const BILL_STATUS_FILTERS = ["unpaid", "open", "overdue", "paid", "disputed", "written_off"] as const;

/**
 * `list_bills`: the caller's own bills (never anyone else's), oldest first, keyset-paged by bill
 * number. Each row is `publicBillView`, which has no `genuine` field.
 */
export function buildMarketBillsPage(
  state: ReadonlyMarketState,
  entityId: string,
  args: { status?: unknown; limit?: unknown; cursor?: unknown } = {},
) {
  const billing = state.billing;
  if (!billing) return undefined;
  const after = readSeqCursor(args.cursor, "cursor");
  const status = args.status;
  const mine = billing.bills
    .filter((b) => b.payerId === entityId && (status === undefined || (status === "unpaid" ? isUnpaid(b) : b.status === status)))
    .sort((a, b) => seq(a.id) - seq(b.id));
  const rows = mine.filter((b) => after === undefined || seq(b.id) > after).map(publicBillView);
  const page = keysetPage(rows, pageLimit(args.limit, MCP_PAGE_LIMIT), LIST_BUDGET_BYTES, (b) => String(seq(b.id)));
  return { minute: state.minute, ...page, total: mine.length };
}

/** `get_inbox`: the caller's notices after `sinceSeq`, oldest first. `nextSeq` is the cursor for the next call. */
export function buildMarketInboxPage(state: ReadonlyMarketState, entityId: string, args: { sinceSeq?: unknown; limit?: unknown } = {}) {
  const billing = state.billing;
  if (!billing) return undefined;
  if (args.sinceSeq !== undefined && !(Number.isSafeInteger(args.sinceSeq) && (args.sinceSeq as number) >= 0)) {
    throw new CursorError("sinceSeq must be a non-negative integer.");
  }
  const since = (args.sinceSeq as number | undefined) ?? 0;
  const inbox = billing.inbox[entityId] ?? [];
  const fresh = inbox.filter((n) => n.seq > since);
  const notices = fitPage(fresh, pageLimit(args.limit, 20, MCP_INBOX_LIMIT), LIST_BUDGET_BYTES);
  return {
    minute: state.minute,
    notices,
    nextSeq: notices.at(-1)?.seq ?? since,
    more: notices.length < fresh.length,
    /** Older notices than this may have rolled out of the inbox (it keeps the last 100). */
    oldestSeq: inbox[0]?.seq ?? null,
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
  const noBills: McpToolResponse = { ok: false, error: "Bills are not enabled in this market." };
  // Views come from the kernel's frozen snapshot; the copy hands callers plain objects they own.
  // Every page is fitted to the cap; the final check keeps the bound true by construction.
  const read = (build: () => unknown): McpToolResponse => {
    try {
      const res = { ok: true, result: structuredClone(build()) };
      return wireBytes(res) <= PAYLOAD_BUDGET_BYTES ? res : { ok: false, error: "Response too large; ask for a smaller page." };
    } catch (err) {
      if (err instanceof CursorError) return invalid(err.message);
      throw err;
    }
  };

  switch (toolName) {
    case "get_market_state":
      return read(() => buildMarketPublicView(kernel.getReadOnlyView(), actorEntityId, kernel.index));
    case "search_listings":
      if (args.sku !== undefined && !(SKU_IDS as readonly unknown[]).includes(args.sku)) return invalid("unknown sku.");
      if (args.type !== undefined && args.type !== "retail" && args.type !== "wholesale") return invalid("type must be retail or wholesale.");
      if (args.maxPrice !== undefined && (typeof args.maxPrice !== "number" || !Number.isFinite(args.maxPrice))) {
        return invalid("maxPrice must be a number.");
      }
      return read(() => buildMarketListingsPage(kernel.getReadOnlyView(), actorEntityId, kernel.index, args));
    case "list_open_orders":
      return read(() => buildMarketOpenOrdersPage(kernel.getReadOnlyView(), actorEntityId, kernel.index, args));
    case "get_my_org":
      return read(() => buildMarketOrgView(kernel.getReadOnlyView(), actorEntityId, kernel.index, args));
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
    case "list_bills":
      if (!kernel.billsEnabled) return noBills;
      if (args.status !== undefined && !(BILL_STATUS_FILTERS as readonly unknown[]).includes(args.status)) {
        return invalid(`status must be one of ${BILL_STATUS_FILTERS.join(", ")}.`);
      }
      return read(() => buildMarketBillsPage(kernel.getReadOnlyView(), actorEntityId, args));
    case "get_inbox":
      if (!kernel.billsEnabled) return noBills;
      return read(() => buildMarketInboxPage(kernel.getReadOnlyView(), actorEntityId, args));
    case "pay_bill":
      if (!kernel.billsEnabled) return noBills;
      if (!str(args.billId)) return invalid("billId (string) required.");
      return act({ type: "pay_bill", billId: args.billId });
    case "dispute_bill":
      if (!kernel.billsEnabled) return noBills;
      if (!str(args.billId) || !str(args.reason)) return invalid("billId (string) and reason (string) required.");
      return act({ type: "dispute_bill", billId: args.billId, reason: args.reason });
    case "end_turn": {
      const now = kernel.getReadOnlyView().minute;
      if (args.minute !== undefined && args.minute !== now) {
        return { ok: false, error: `Stale end_turn: it is minute ${now}, not ${String(args.minute).slice(0, 20)}.` };
      }
      return act({ type: "end_turn" });
    }
    default:
      return { ok: false, error: `Unknown MCP tool: ${toolName}` };
  }
}
