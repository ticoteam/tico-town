import { describe, expect, it } from "vitest";
import {
  MARKET_MCP_TOOLS,
  MARKET_RULES,
  MarketKernel,
  TICO_TOWN_ENTITY_IDS,
  conversationKey,
  createScriptedMarketAgents,
  dispatchMarketMcpTool,
  runMarketAgentTurn,
  type BusinessEntity,
  type MarketEventType,
  type MarketState,
} from "../index.js";

function entity(kernel: MarketKernel, id: string): BusinessEntity {
  const e = kernel.getEntity(id);
  if (!e) throw new Error(`missing ${id}`);
  return e;
}

/** Total money in the closed system: entity cash + escrow + citizens' wallets. */
function escrow(state: MarketState): number {
  return state.orders
    .filter((o) => o.status === "open_for_bids" || o.status === "in_transit")
    .reduce((sum, o) => sum + o.totalCost + (o.status === "in_transit" ? (o.deliveryFee ?? 0) : 0), 0);
}

/** Places a lemon order from sunny-squeeze, gets a SwiftWheel bid, and returns the ids. */
function orderAndBid(kernel: MarketKernel) {
  const order = kernel.applyAction("sunny-squeeze", {
    type: "place_b2b_order",
    sellerId: "suncrest-citrus",
    sku: "lemons",
    quantity: 10,
  });
  expect(order.accepted).toBe(true);
  const orderId = order.createdId!;
  const bid = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 4, etaMinutes: 30 });
  expect(bid.accepted).toBe(true);
  return { orderId, bidId: bid.createdId! };
}

describe("Tico Town market", () => {
  it("creates the 10-entity, 3-type Tico Town lineup", () => {
    const state = MarketKernel.createTicoTown(7).getState();
    expect(state.map).toEqual({ name: "Tico Town", width: 14, height: 10 });
    expect(state.entities.map((e) => e.id)).toEqual([...TICO_TOWN_ENTITY_IDS]);
    expect(state.entities).toHaveLength(10);
    const count = (type: string) => state.entities.filter((e) => e.type === type).length;
    expect({ supplier: count("supplier"), stand: count("stand"), courier: count("courier") }).toEqual({
      supplier: 3,
      stand: 5,
      courier: 2,
    });
    expect(state.entities.find((e) => e.id === "pier-dogs")?.name).toBe("Square Dogs");
    expect(JSON.stringify(state)).not.toMatch(/Harbor/);
    for (const e of state.entities) {
      expect(e.location.x).toBeGreaterThanOrEqual(0);
      expect(e.location.x).toBeLessThan(14);
      expect(e.location.y).toBeLessThan(10);
    }
    expect(state.citizens.length).toBeGreaterThan(0);
  });

  it("scales from 2 entities up to 10+", () => {
    const small = MarketKernel.createTicoTown(1, { entityIds: ["sunny-squeeze", "suncrest-citrus"] });
    expect(small.getState().entities.map((e) => e.id)).toEqual(["sunny-squeeze", "suncrest-citrus"]);
    const big = MarketKernel.createTicoTown(1, {
      extraEntities: [{ id: "lemon-lab", name: "Lemon Lab", type: "stand", location: { x: 6, y: 6 }, cash: 100, reputation: 50, listings: { lemonade: 3 } }],
    });
    expect(big.getState().entities).toHaveLength(11);
    expect(() => MarketKernel.createTicoTown(1, { entityIds: ["sunny-squeeze"] })).toThrow(/at least 2/);
    expect(() => MarketKernel.createTicoTown(1, { entityIds: ["sunny-squeeze", "nope"] })).toThrow(/Unknown/);
    expect(() => MarketKernel.createTicoTown(1, { entityIds: ["sunny-squeeze", "sunny-squeeze"] })).toThrow(/unique/);
  });

  it("enforces tenant isolation: an entity only changes its own business", () => {
    const kernel = MarketKernel.createTicoTown(3);
    const before = entity(kernel, "craft-lemonade").listings.lemonade.price;

    // Sunny Squeeze can set its own lemonade price…
    expect(kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemonade", price: 2.75 }).accepted).toBe(true);
    expect(entity(kernel, "sunny-squeeze").listings.lemonade.price).toBe(2.75);
    // …but nothing it sends can touch Craft Lemonade's listing.
    expect(entity(kernel, "craft-lemonade").listings.lemonade.price).toBe(before);

    // Role rules: stands can't list raw goods, couriers can't order, stands can't bid.
    expect(kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemons", price: 0.1 }).accepted).toBe(false);
    expect(kernel.applyAction("swiftwheel", { type: "place_b2b_order", sellerId: "suncrest-citrus", sku: "lemons", quantity: 1 }).accepted).toBe(false);
    const { orderId, bidId } = orderAndBid(kernel);
    expect(kernel.applyAction("craft-lemonade", { type: "bid_delivery", orderId, fee: 1, etaMinutes: 60 }).accepted).toBe(false);

    // Craft Lemonade cannot accept a bid on Sunny Squeeze's order.
    const stolen = kernel.applyAction("craft-lemonade", { type: "accept_delivery_bid", bidId });
    expect(stolen).toMatchObject({ accepted: false, reason: "You can only accept bids on your own orders." });
    expect(kernel.getState().orders.find((o) => o.id === orderId)?.status).toBe("open_for_bids");

    // Unknown actors are rejected outright; invalid prices are rejected.
    expect(kernel.applyAction("ghost", { type: "set_listing", sku: "lemonade", price: 1 }).accepted).toBe(false);
    for (const price of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemonade", price }).accepted).toBe(false);
    }
    expect(kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: Number.NaN, etaMinutes: 60 }).accepted).toBe(false);

    // MCP dispatch is bound to the caller too.
    const viaMcp = dispatchMarketMcpTool(kernel, "craft-lemonade", "accept_delivery_bid", { bidId });
    expect(viaMcp.ok).toBe(false);
    const org = dispatchMarketMcpTool(kernel, "craft-lemonade", "get_my_org").result as { entity: BusinessEntity; bids: unknown[] };
    expect(org.entity.id).toBe("craft-lemonade");
    expect(org.bids).toEqual([]);
  });

  it("runs B2B order → courier bid → accept → a single courier payout on delivery", () => {
    const kernel = MarketKernel.createTicoTown(5);
    const start = kernel.getState();
    const startTotal = start.entities.reduce((s, e) => s + e.cash, 0) + start.citizens.reduce((s, c) => s + c.money, 0);
    const buyerCash = entity(kernel, "sunny-squeeze").cash;
    const supplierLemons = entity(kernel, "suncrest-citrus").inventory.lemons!;

    const { orderId, bidId } = orderAndBid(kernel);
    // Escrow: buyer paid $5.00 (10 × $0.50), supplier reserved 10 lemons.
    expect(entity(kernel, "sunny-squeeze").cash).toBe(buyerCash - 5);
    expect(entity(kernel, "suncrest-citrus").inventory.lemons).toBe(supplierLemons - 10);

    const rival = kernel.applyAction("budget-vans", { type: "bid_delivery", orderId, fee: 2, etaMinutes: 80 });
    expect(rival.accepted).toBe(true);
    // An ETA faster than travel time is rejected.
    expect(kernel.applyAction("budget-vans", { type: "bid_delivery", orderId, fee: 2, etaMinutes: 1 }).accepted).toBe(false);

    expect(kernel.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId }).accepted).toBe(true);
    let state = kernel.getState();
    expect(state.orders[0]).toMatchObject({ status: "in_transit", assignedCourierId: "swiftwheel", deliveryFee: 4, deliverAtMinute: 30 });
    expect(state.bids.map((b) => b.status)).toEqual(["accepted", "rejected"]);
    expect(entity(kernel, "sunny-squeeze").cash).toBe(buyerCash - 9);
    // A second accept (or accepting the rejected rival) does nothing.
    expect(kernel.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId }).accepted).toBe(false);
    expect(kernel.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId: rival.createdId! }).accepted).toBe(false);

    const lemonsBefore = entity(kernel, "sunny-squeeze").inventory.lemons ?? 0;
    kernel.tick(29);
    expect(kernel.getState().orders[0].status).toBe("in_transit");
    expect(entity(kernel, "swiftwheel").cash).toBe(100);
    kernel.tick(1);
    state = kernel.getState();
    expect(state.orders[0]).toMatchObject({ status: "delivered", deliveredAtMinute: 30 });
    const courier = entity(kernel, "swiftwheel");
    expect(courier).toMatchObject({ cash: 104, revenue: 4, deliveriesCompleted: 1 });
    expect(entity(kernel, "suncrest-citrus").revenue).toBe(5);
    // Delivered lemons arrive (spoilage at minute 15/30 can only shave the old + new stock slightly).
    expect(entity(kernel, "sunny-squeeze").inventory.lemons).toBeGreaterThanOrEqual(lemonsBefore + 10 - 2);

    // Paid exactly once: more time passing changes nothing for the courier.
    kernel.tick(120);
    expect(entity(kernel, "swiftwheel")).toMatchObject({ revenue: 4, deliveriesCompleted: 1 });
    expect(kernel.getEvents().filter((e) => e.type === "order_delivered")).toHaveLength(1);

    // Bookkeeping: cash = startingCash + revenue - spend for every entity.
    for (const e of kernel.getState().entities) {
      expect(e.cash).toBeCloseTo(e.startingCash + e.revenue - e.spend, 2);
    }
    // Money only leaves the closed system through supplier restock costs.
    const end = kernel.getState();
    const restockCost = kernel
      .getEvents()
      .filter((e) => e.type === "stock_replenished")
      .reduce((s, e) => s + (e.data?.cost as number), 0);
    const citizenIncome = end.citizens.length * 4 * 2; // two hourly paydays (capped at 200, never reached here)
    const endTotal = end.entities.reduce((s, e) => s + e.cash, 0) + end.citizens.reduce((s, c) => s + c.money, 0) + escrow(end);
    expect(endTotal).toBeCloseTo(startTotal + citizenIncome - restockCost, 2);
  });

  it("cancels and refunds an order no courier was hired for by its deadline", () => {
    const kernel = MarketKernel.createTicoTown(5, {
      entityIds: ["sunny-squeeze", "suncrest-citrus", "swiftwheel"],
      citizenCount: 0,
    });
    const cash = entity(kernel, "sunny-squeeze").cash;
    const { bidId } = orderAndBid(kernel);
    kernel.tick(90);
    expect(kernel.getState().orders[0].status).toBe("cancelled");
    expect(entity(kernel, "sunny-squeeze")).toMatchObject({ cash, spend: 0 });
    expect(kernel.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId }).accepted).toBe(false);
  });

  it("produces items only from available ingredients", () => {
    const kernel = MarketKernel.createTicoTown(2);
    const before = entity(kernel, "sunny-squeeze").inventory;
    expect(kernel.applyAction("sunny-squeeze", { type: "produce_item", item: "lemonade", quantity: 3 }).accepted).toBe(true);
    const after = entity(kernel, "sunny-squeeze").inventory;
    expect(after.lemonade).toBe(before.lemonade! + 3);
    for (const sku of ["lemons", "sugar", "ice", "cups"] as const) expect(after[sku]).toBe(before[sku]! - 3);
    const short = kernel.applyAction("sunny-squeeze", { type: "produce_item", item: "lemonade", quantity: 50 });
    expect(short).toMatchObject({ accepted: false });
    expect(short.reason).toMatch(/Not enough/);
    expect(kernel.applyAction("sunny-squeeze", { type: "produce_item", item: "hotdog" }).accepted).toBe(false);
    expect(kernel.applyAction("suncrest-citrus", { type: "produce_item", item: "lemonade" }).accepted).toBe(false);
  });

  it("keeps messages to 500 characters between real entities", () => {
    const kernel = MarketKernel.createTicoTown(2);
    expect(kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "suncrest-citrus", body: "Lemons at $0.40?" }).accepted).toBe(true);
    expect(kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "suncrest-citrus", body: "x".repeat(501) }).accepted).toBe(false);
    expect(kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "sunny-squeeze", body: "hi" }).accepted).toBe(false);
    expect(kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "nobody", body: "hi" }).accepted).toBe(false);
    const view = dispatchMarketMcpTool(kernel, "suncrest-citrus", "get_my_org").result as { messages: Array<{ body: string }> };
    expect(view.messages.map((m) => m.body)).toEqual(["Lemons at $0.40?"]);
    const other = dispatchMarketMcpTool(kernel, "craft-lemonade", "get_my_org").result as { messages: unknown[] };
    expect(other.messages).toEqual([]);
  });

  it("melts ice faster in sunny_hot weather and drives more drink demand", () => {
    const run = (weather: "sunny_hot" | "rainy") => {
      const kernel = MarketKernel.createTicoTown(11, { weather });
      kernel.tick(240);
      const events = kernel.getEvents();
      return {
        iceLost: events.filter((e) => e.type === "spoilage" && e.data?.sku === "ice").reduce((s, e) => s + (e.data?.lost as number), 0),
        lemonadeDemand:
          events.filter((e) => (e.type === "citizen_purchase" || e.type === "stockout") && e.data?.sku === "lemonade").length,
      };
    };
    const hot = run("sunny_hot");
    const rainy = run("rainy");
    expect(hot.iceLost).toBeGreaterThan(rainy.iceLost * 2);
    expect(hot.lemonadeDemand).toBeGreaterThan(rainy.lemonadeDemand);
  });

  it("citizens buy from the best-value stocked stand and record stockouts at a sold-out favourite", () => {
    const kernel = MarketKernel.createTicoTown(4, {
      entityIds: ["sunny-squeeze", "craft-lemonade", "suncrest-citrus"],
      weather: "sunny_hot",
      citizenCount: 6,
    });
    // Sunny Squeeze becomes the obvious value pick but has nothing to sell.
    kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemonade", price: 1 });
    kernel.applyAction("craft-lemonade", { type: "set_listing", sku: "lemonade", price: 6.5 });
    const state = kernel.getState();
    const squeeze = state.entities.find((e) => e.id === "sunny-squeeze")!;
    squeeze.inventory = {};
    const k2 = new MarketKernel(state);
    k2.tick(60);
    const purchases = k2.getEvents().filter((e) => e.type === "citizen_purchase");
    expect(purchases.length).toBeGreaterThan(0);
    expect(purchases.every((e) => e.data?.entityId === "craft-lemonade")).toBe(true);
    expect(entity(k2, "sunny-squeeze").stockoutCount).toBeGreaterThan(0);
    expect(entity(k2, "craft-lemonade").stockoutCount).toBe(0);
  });

  it("restocks suppliers hourly, with a smaller lemon harvest in the rain", () => {
    const added = (weather: "sunny_hot" | "rainy") => {
      const kernel = MarketKernel.createTicoTown(1, { weather });
      kernel.tick(60);
      return kernel.getEvents().find((e) => e.type === "stock_replenished" && e.data?.sku === "lemons")?.data?.added;
    };
    expect(added("sunny_hot")).toBe(30);
    expect(added("rainy")).toBe(12);
  });

  it("ranks a leaderboard by net profit", () => {
    const kernel = MarketKernel.createTicoTown(1);
    const agents = createScriptedMarketAgents(kernel.getState());
    for (let i = 0; i < 24; i++) {
      runMarketAgentTurn(kernel, agents);
      kernel.tick(5);
    }
    const board = kernel.getLeaderboard();
    expect(board).toHaveLength(10);
    expect(board.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (let i = 1; i < board.length; i++) expect(board[i - 1].netProfit).toBeGreaterThanOrEqual(board[i].netProfit);
    for (const row of board) expect(row.netProfit).toBeCloseTo(row.revenue - row.spend, 2);
  });

  it("runs all 10 entities for 8 sim hours and replays bit-for-bit", () => {
    const kernel = MarketKernel.createTicoTown(2026, { weather: "sunny_hot" });
    const agents = createScriptedMarketAgents(kernel.getState());
    runMarketAgentTurn(kernel, agents);
    for (let i = 0; i < 96; i++) {
      kernel.tick(5);
      runMarketAgentTurn(kernel, agents);
    }
    const boardAt96 = kernel.getLeaderboard();
    // Some MCP traffic in the log too, including a rejected cross-tenant attempt.
    dispatchMarketMcpTool(kernel, "pier-dogs", "set_listing", { sku: "hotdog", price: 4.25, rationale: "lunch rush" });
    dispatchMarketMcpTool(kernel, "pier-dogs", "accept_delivery_bid", { bidId: "bid-1" });
    kernel.tick(5);

    const events = kernel.getEvents();
    const types = new Set(events.map((e) => e.type));
    for (const type of ["order_placed", "bid_placed", "bid_accepted", "order_delivered", "item_produced", "citizen_purchase", "spoilage", "stock_replenished"]) {
      expect(types.has(type as MarketEventType)).toBe(true);
    }
    expect(kernel.getState().minute).toBe(485);
    const board = kernel.getLeaderboard();
    expect(board.filter((e) => e.type === "courier").every((e) => e.deliveriesCompleted > 0)).toBe(true);
    expect(board.filter((e) => e.type === "stand").every((e) => e.revenue > 0)).toBe(true);

    const replay = JSON.parse(JSON.stringify(kernel.exportReplay()));
    const replayed = MarketKernel.fromReplay(replay);
    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getLeaderboard()).toEqual(board);
    expect(replayed.getActions()).toEqual(kernel.getActions());
    expect(replayed.getEvents()).toEqual(events);
    expect(JSON.stringify(replayed.exportReplay())).toBe(JSON.stringify(kernel.exportReplay()));

    // Same seed, same agents → same world; different seed → different world.
    const again = MarketKernel.createTicoTown(2026, { weather: "sunny_hot" });
    const againAgents = createScriptedMarketAgents(again.getState());
    runMarketAgentTurn(again, againAgents);
    for (let i = 0; i < 96; i++) {
      again.tick(5);
      runMarketAgentTurn(again, againAgents);
    }
    expect(MarketKernel.createTicoTown(2027).getState().citizens).not.toEqual(MarketKernel.createTicoTown(2026).getState().citizens);
    expect(again.getLeaderboard()).toEqual(boardAt96);
    expect(() => MarketKernel.fromReplay({ ...replay, kind: "other" })).toThrow();
  });

  it("exposes MCP tools that never take an acting entity id", () => {
    const names = MARKET_MCP_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      "get_market_state",
      "search_listings",
      "list_open_orders",
      "get_my_org",
      "set_listing",
      "place_b2b_order",
      "bid_delivery",
      "accept_delivery_bid",
      "produce_item",
      "send_message",
    ]);
    for (const tool of MARKET_MCP_TOOLS) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of ["entityId", "actorId", "actor"]) expect(tool.inputSchema.properties).not.toHaveProperty(key);
    }
    const kernel = MarketKernel.createTicoTown(1);
    const view = dispatchMarketMcpTool(kernel, "swiftwheel", "get_market_state").result as Record<string, unknown>;
    const text = JSON.stringify(view);
    expect(text).not.toMatch(/"cash"|rngState|"messages"/);
    expect(dispatchMarketMcpTool(kernel, "ghost", "get_my_org").ok).toBe(false);
  });

  describe("Sol round 1 regressions", () => {
    it("S3: keeps messages per conversation pair, so a noisy pair cannot evict another pair", () => {
      const kernel = MarketKernel.createTicoTown(2);
      kernel.applyAction("pier-dogs", { type: "send_message", toId: "town-bulk-wholesale", body: "Bulk buns deal?" });
      for (let i = 0; i < 80; i++) {
        const [from, to] = i % 2 === 0 ? ["sunny-squeeze", "suncrest-citrus"] : ["suncrest-citrus", "sunny-squeeze"];
        kernel.applyAction(from, { type: "send_message", toId: to, body: `spam ${i}` });
      }
      const messages = kernel.getState().messages;
      expect(messages.filter((m) => m.body === "Bulk buns deal?")).toHaveLength(1);
      const noisy = messages.filter((m) => conversationKey(m.fromId, m.toId) === conversationKey("sunny-squeeze", "suncrest-citrus"));
      expect(noisy).toHaveLength(MARKET_RULES.maxMessagesPerPair);
      expect(noisy[0].body).toBe("spam 30");
      expect(noisy.at(-1)?.body).toBe("spam 79");
      expect(MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay()))).getState()).toEqual(kernel.getState());
    });

    it("S4: a courier can replace its own open bid, and stale ETAs are rejected at accept", () => {
      const kernel = MarketKernel.createTicoTown(5, { citizenCount: 0 });
      const { orderId, bidId } = orderAndBid(kernel);
      const revised = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 3, etaMinutes: 40 });
      expect(revised.accepted).toBe(true);
      const bids = kernel.getState().bids;
      expect(bids.map((b) => [b.id, b.status])).toEqual([
        [bidId, "replaced"],
        [revised.createdId, "open"],
      ]);
      expect(kernel.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId }).accepted).toBe(false);

      // SwiftWheel bid the fastest legal ETA (24 min from (7,1)), then drove across town.
      const fast = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 3, etaMinutes: 24 });
      expect(fast.accepted).toBe(true);
      const moved = kernel.getState();
      moved.entities.find((e) => e.id === "swiftwheel")!.location = { x: 13, y: 9 };
      const stale = new MarketKernel(moved);
      const res = stale.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId: fast.createdId! });
      expect(res.accepted).toBe(false);
      expect(res.reason).toMatch(/stale/);
      expect(stale.getState().orders[0].status).toBe("open_for_bids");
      // A fresh bid from the new spot can still be accepted.
      const fresh = stale.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 3, etaMinutes: 60 });
      expect(stale.applyAction("sunny-squeeze", { type: "accept_delivery_bid", bidId: fresh.createdId! }).accepted).toBe(true);
    });

    it("S5: stores actions in JSON form so undefined fields survive a JSON replay", () => {
      const kernel = MarketKernel.createTicoTown(3);
      const record = kernel.applyAction("sunny-squeeze", { type: "set_listing", sku: "lemonade", price: 2.5, active: undefined });
      expect(record.accepted).toBe(true);
      expect(Object.hasOwn(record.action, "active")).toBe(false);
      kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId: "order-404", fee: Number.NaN, etaMinutes: 10 });
      kernel.tick(10);
      const replayed = MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
      expect(replayed.getActions()).toStrictEqual(kernel.getActions());
      expect(replayed.getEvents()).toStrictEqual(kernel.getEvents());
      expect(replayed.getState()).toStrictEqual(kernel.getState());
    });

    it("S3 (R2): get_my_org retains messages across overlapping conversations without global truncation", () => {
      const kernel = MarketKernel.createTicoTown(5);
      kernel.applyAction("pier-dogs", { type: "send_message", toId: "town-bulk-wholesale", body: "urgent hotdog quote" });
      for (let i = 0; i < 55; i++) {
        kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "town-bulk-wholesale", body: `chatter ${i}` });
      }
      // Every kept message is reachable by paging newest first with messagesCursor.
      const msgs: Array<{ fromId: string; body: string }> = [];
      let messagesCursor: string | null = null;
      do {
        const res = dispatchMarketMcpTool(kernel, "town-bulk-wholesale", "get_my_org", messagesCursor ? { messagesCursor } : {});
        expect(res.ok).toBe(true);
        const org = res.result as { messages: typeof msgs; page: { nextMessagesCursor: string | null } };
        msgs.push(...org.messages);
        messagesCursor = org.page.nextMessagesCursor;
      } while (messagesCursor);
      expect(msgs).toHaveLength(51);
      expect(msgs.some((m) => m.fromId === "pier-dogs" && m.body === "urgent hotdog quote")).toBe(true);
    });
  });
});
