import { describe, expect, it } from "vitest";
import {
  MARKET_RULES,
  MCP_MAX_PAYLOAD_BYTES,
  MarketKernel,
  TICO_TOWN_ENTITY_IDS,
  buildMarketIndex,
  createScriptedMarketAgent,
  createScriptedMarketAgents,
  createTicoTownMarket,
  dispatchMarketMcpTool,
  runMarketAgentTurn,
  type MarketAgent,
  type MarketReplayLogV1,
  type MarketState,
  type ReadonlyMarketState,
} from "../index.js";

function run(kernel: MarketKernel, agents: MarketAgent[], steps: number): void {
  runMarketAgentTurn(kernel, agents);
  for (let i = 0; i < steps; i++) {
    kernel.tick(5);
    runMarketAgentTurn(kernel, agents);
  }
}

/** The JSON-RPC response that carries `res` on the wire, with a worst-case 128-character escaped request id. */
const wireBytes = (res: { ok: boolean }) =>
  Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "\u0001".repeat(128),
      result: { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok },
    }),
    "utf8",
  );

describe("scaled Tico Town", () => {
  it("generates scaleCount businesses around the 10 named ones, deterministically per seed", () => {
    const state = createTicoTownMarket(3, { scaleCount: 250 });
    expect(state.entities).toHaveLength(250);
    expect(state.entities.slice(0, 10).map((e) => e.id)).toEqual([...TICO_TOWN_ENTITY_IDS]);
    expect(new Set(state.entities.map((e) => e.id)).size).toBe(250);
    const count = (type: string) => state.entities.filter((e) => e.type === type).length;
    expect(count("supplier")).toBeGreaterThan(60);
    expect(count("stand")).toBeGreaterThan(110);
    expect(count("courier")).toBeGreaterThan(40);
    for (const e of state.entities) {
      expect(e.location.x).toBeGreaterThanOrEqual(0);
      expect(e.location.x).toBeLessThan(14);
      expect(e.location.y).toBeLessThan(10);
    }
    expect(state.citizens).toHaveLength(500);
    expect(createTicoTownMarket(3, { scaleCount: 250 })).toEqual(state);
    expect(createTicoTownMarket(4, { scaleCount: 250 }).entities).not.toEqual(state.entities);
    expect(createTicoTownMarket(3).entities).toHaveLength(10);
    expect(() => createTicoTownMarket(3, { scaleCount: 5 })).toThrow(/scaleCount/);
    expect(() => createTicoTownMarket(3, { scaleCount: 20, entityIds: ["sunny-squeeze", "swiftwheel"] })).toThrow(/entityIds/);
  });

  it("keeps indexes in sync and archives closed orders out of hot state", () => {
    const kernel = MarketKernel.createTicoTown(8, { scaleCount: 60 });
    run(kernel, createScriptedMarketAgents(kernel.getState()), 288);
    const state = kernel.getState();
    const rebuilt = buildMarketIndex(state);
    for (const e of state.entities) {
      expect(kernel.index.entity(e.id)).toEqual(e);
      expect(kernel.index.openOrderCount(e.id)).toBe(rebuilt.openOrderCount(e.id));
      expect(kernel.index.inTransitCount(e.id)).toBe(rebuilt.inTransitCount(e.id));
    }
    for (const o of state.orders) expect(kernel.index.bidsForOrder(o.id)).toEqual(rebuilt.bidsForOrder(o.id));
    expect(state.bids.every((b) => state.orders.some((o) => o.id === b.orderId))).toBe(true);

    // Hot state only holds live orders and ones closed within the last hour.
    const cutoff = state.minute - MARKET_RULES.archiveAfterMinutes - MARKET_RULES.spoilageStepMinutes;
    for (const o of state.orders) {
      if (o.status === "delivered") expect(o.deliveredAtMinute!).toBeGreaterThan(cutoff);
      if (o.status === "cancelled") expect(o.dueAtMinute).toBeGreaterThan(cutoff);
    }
    const archived = kernel.getArchivedOrders();
    expect(archived.length).toBeGreaterThan(state.orders.length);
    expect(archived.every((o) => o.status === "delivered" || o.status === "cancelled")).toBe(true);
    expect(kernel.getArchivedBids().every((b) => b.status !== "open")).toBe(true);

    // Rebuilt from a replay, the indexes and archive match too.
    const replayed = MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
    expect(replayed.getArchivedOrders()).toEqual(archived);
    for (const e of state.entities) expect(replayed.index.openOrderCount(e.id)).toBe(kernel.index.openOrderCount(e.id));
  });

  it("runs one simultaneous step: agents share one view, decisions apply in entityId order", () => {
    const kernel = MarketKernel.createTicoTown(2, { weather: "mild" });
    let seenPrice: number | undefined;
    let sharedView: ReadonlyMarketState | undefined;
    const agents: MarketAgent[] = [
      {
        entityId: "sunny-squeeze",
        decide: (state) => {
          sharedView = state;
          return [{ action: { type: "set_listing", sku: "lemonade", price: 2 }, rationale: "cut" }];
        },
      },
      {
        entityId: "craft-lemonade",
        decide: (state) => {
          expect(state).toBe(sharedView); // the same object: no per-agent copy
          seenPrice = state.entities.find((e) => e.id === "sunny-squeeze")!.listings.lemonade.price;
          return [{ action: { type: "send_message", toId: "sunny-squeeze", body: "hi" }, rationale: "hello" }];
        },
      },
    ];
    runMarketAgentTurn(kernel, agents);
    expect(seenPrice).toBe(3); // decided before anyone's move applied
    expect(kernel.getActions().map((a) => a.actorId)).toEqual(["craft-lemonade", "sunny-squeeze"]);
    // getState stays a safe copy.
    const copy = kernel.getState();
    copy.entities[0].cash = -1;
    expect(kernel.getEntity(copy.entities[0].id)!.cash).not.toBe(-1);
  });
});

describe("Common Random Numbers", () => {
  it("paired runs see the exact same weather and shock schedule whatever the agents do", () => {
    const scheduleEvents = (kernel: MarketKernel) =>
      kernel
        .getEvents()
        .filter((e) => e.type === "weather_changed" || e.type === "shock_started" || e.type === "shock_ended")
        .map(({ minute, type, data }) => ({ minute, type, data }));

    const baseline = MarketKernel.createTicoTown(42);
    run(baseline, createScriptedMarketAgents(baseline.getState()), 864);

    // Arm B: Sunny Squeeze prices wildly and over-orders ice every hour.
    const variant = MarketKernel.createTicoTown(42);
    const rogue: MarketAgent = {
      entityId: "sunny-squeeze",
      decide: (state) =>
        state.minute % 60 === 0
          ? [
              { action: { type: "set_listing", sku: "lemonade", price: 9.99 }, rationale: "premium" },
              { action: { type: "place_b2b_order", sellerId: "frostline-ice", sku: "ice", quantity: 40 }, rationale: "hoard" },
            ]
          : [],
    };
    const agents = variant.getState().entities.map((e) => (e.id === "sunny-squeeze" ? rogue : createScriptedMarketAgent(e)));
    run(variant, agents, 864);

    // The worlds diverged…
    expect(variant.getLeaderboard()).not.toEqual(baseline.getLeaderboard());
    expect(variant.getEntity("sunny-squeeze")!.listings.lemonade.price).toBe(9.99);
    // …but weather and shocks match exactly, and there were plenty of both over 3 days.
    const a = scheduleEvents(baseline);
    const b = scheduleEvents(variant);
    expect(b).toEqual(a);
    expect(a.filter((e) => e.type === "weather_changed").length).toBeGreaterThanOrEqual(8);
    expect(a.filter((e) => e.type === "shock_started").length).toBeGreaterThan(0);
    expect(variant.getState().schedule).toEqual(baseline.getState().schedule);
    expect(variant.getState().weather).toBe(baseline.getState().weather);

    // Weather spells last 240–360 minutes.
    const changes = a.filter((e) => e.type === "weather_changed").map((e) => e.minute);
    for (let i = 1; i < changes.length; i++) {
      expect(changes[i] - changes[i - 1]).toBeGreaterThanOrEqual(240);
      expect(changes[i] - changes[i - 1]).toBeLessThanOrEqual(360);
    }
  });

  it("pins weather when it is set explicitly (legacy runs)", () => {
    const kernel = MarketKernel.createTicoTown(42, { weather: "rainy" });
    kernel.tick(1440);
    expect(kernel.getState().weather).toBe("rainy");
    expect(kernel.getEvents().some((e) => e.type === "weather_changed" || e.type === "shock_started")).toBe(false);
    expect(Object.keys(kernel.getState().rng).sort()).toEqual(["citizens", "demand"]);
    const dynamic = MarketKernel.createTicoTown(42, { weather: "rainy", dynamicWeather: true });
    dynamic.tick(1440);
    expect(dynamic.getEvents().some((e) => e.type === "weather_changed")).toBe(true);
  });
});

describe("replay version 2", () => {
  it("stores no events or actions, rebuilds them, and checks daily state hashes", () => {
    const kernel = MarketKernel.createTicoTown(5);
    run(kernel, createScriptedMarketAgents(kernel.getState()), 300);
    const log = JSON.parse(JSON.stringify(kernel.exportReplay()));
    expect(log.version).toBe(2);
    expect(Object.keys(log).sort()).toEqual(["dailyStateHashes", "finalMinute", "finalStateHash", "initialState", "kind", "timeline", "version"]);
    expect(log.dailyStateHashes).toEqual([{ day: 1, minute: 1440, hash: expect.stringMatching(/^[0-9a-f]{14}$/) }]);

    const replayed = MarketKernel.fromReplay(log);
    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getEvents()).toEqual(kernel.getEvents());
    expect(replayed.getActions()).toEqual(kernel.getActions());

    const tampered = structuredClone(log);
    tampered.dailyStateHashes[0].hash = "00000000000000";
    expect(() => MarketKernel.fromReplay(tampered)).toThrow(/drift/);
    const edited = structuredClone(log);
    edited.timeline.splice(1, 0, { type: "tick", minutes: 5 });
    expect(() => MarketKernel.fromReplay(edited)).toThrow(/drift/);
  });

  it("still replays version 1 logs on their single legacy RNG stream", () => {
    const legacy = createTicoTownMarket(9, { weather: "mild" }) as Partial<MarketState>;
    delete legacy.rng;
    delete legacy.schedule;
    legacy.rngState = 123456789;
    const kernel = new MarketKernel(legacy as MarketState);
    run(kernel, createScriptedMarketAgents(kernel.getState()), 60);
    expect(kernel.getState().rngState).not.toBe(123456789);
    expect(kernel.getState().rng).toEqual({});

    const v1: MarketReplayLogV1 = {
      kind: "tico-town-market",
      version: 1,
      initialState: legacy as MarketState,
      finalMinute: kernel.getState().minute,
      actions: kernel.getActions(),
      events: kernel.getEvents(),
      timeline: kernel.exportReplay().timeline,
    };
    const replayed = MarketKernel.fromReplay(JSON.parse(JSON.stringify(v1)));
    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getEvents()).toEqual(v1.events);
  });
});

describe("bounded MCP views", () => {
  it(`keeps every read tool under ${MCP_MAX_PAYLOAD_BYTES} wire bytes on a 1,000-entity market`, () => {
    const kernel = MarketKernel.createTicoTown(11, { scaleCount: 1000 });
    run(kernel, createScriptedMarketAgents(kernel.getState()), 24);
    const state = kernel.getState();
    const stand = "stand-12";
    // Worst-case inbox: hundreds of senders, max-length bodies of characters that escape twice on the wire.
    const bodies = ["\u0001".repeat(500), '"\\\n'.repeat(125), "\\".repeat(500), '"'.repeat(500)];
    for (const sender of state.entities.slice(0, 300)) {
      if (sender.id === stand) continue;
      for (const body of bodies) kernel.applyAction(sender.id, { type: "send_message", toId: stand, body });
    }
    const courier = state.entities.find((e) => e.type === "courier")!.id;
    const supplier = state.entities.find((e) => e.type === "supplier")!.id;
    expect(state.orders.filter((o) => o.status === "open_for_bids").length).toBeGreaterThan(0);

    const calls: Array<[string, string, Record<string, unknown>]> = [];
    for (const viewer of [stand, courier, supplier]) {
      calls.push([viewer, "get_market_state", {}]);
      calls.push([viewer, "get_my_org", {}]);
      calls.push([viewer, "get_my_org", { ordersLimit: 20, bidsLimit: 20, messagesLimit: 20 }]);
      calls.push([viewer, "search_listings", {}]);
      calls.push([viewer, "search_listings", { type: "wholesale", limit: 20 }]);
      calls.push([viewer, "list_open_orders", { limit: 20 }]);
    }
    for (const [viewer, tool, args] of calls) {
      const res = dispatchMarketMcpTool(kernel, viewer, tool, args);
      expect(res.ok, `${viewer} ${tool}`).toBe(true);
      expect(wireBytes(res), `${viewer} ${tool}`).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
    }

    const org = dispatchMarketMcpTool(kernel, stand, "get_my_org").result as {
      messages: unknown[];
      page: { messagesTotal: number; conversations: number };
    };
    expect(org.page.conversations).toBeGreaterThan(200);
    expect(org.messages.length).toBeGreaterThan(0);
    expect(org.messages.length).toBeLessThan(org.page.messagesTotal);

    const market = dispatchMarketMcpTool(kernel, courier, "get_market_state").result as Record<string, unknown>;
    expect(JSON.stringify(market)).not.toMatch(/"cash"|rngState|"messages"/);
    expect(market).toMatchObject({ counts: { entities: { supplier: expect.any(Number) } }, nearby: expect.any(Array) });
  }, 60_000);

  it("pages listings and open orders with deterministic cursors", () => {
    const kernel = MarketKernel.createTicoTown(4, { scaleCount: 200 });
    run(kernel, createScriptedMarketAgents(kernel.getState()), 3);
    type Page = { items: Array<{ entityId?: string; id?: string; sku?: string; price?: number }>; total: number; nextCursor: string | null };
    const pages = (viewer: string, tool: string, args: Record<string, unknown>) => {
      const seen: Page["items"] = [];
      let cursor: string | null | undefined;
      do {
        const page = dispatchMarketMcpTool(kernel, viewer, tool, { ...args, ...(cursor ? { cursor } : {}) }).result as Page;
        expect(page.items.length).toBeLessThanOrEqual(20);
        seen.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return seen;
    };
    const listings = pages("swiftwheel", "search_listings", { sku: "lemonade", limit: 7 });
    expect(listings.length).toBeGreaterThan(20);
    expect(listings.every((l) => l.sku === "lemonade")).toBe(true);
    expect(new Set(listings.map((l) => l.entityId)).size).toBe(listings.length);
    for (let i = 1; i < listings.length; i++) expect(listings[i].price!).toBeGreaterThanOrEqual(listings[i - 1].price!);
    expect(pages("swiftwheel", "search_listings", { sku: "lemonade", limit: 7 })).toEqual(listings);
    const cheap = dispatchMarketMcpTool(kernel, "swiftwheel", "search_listings", { maxPrice: 0.2 }).result as Page;
    expect(cheap.items.every((l) => l.price! <= 0.2)).toBe(true);

    const orders = pages("swiftwheel", "list_open_orders", {});
    const open = kernel.getState().orders.filter((o) => o.status === "open_for_bids");
    expect(orders.map((o) => o.id).sort()).toEqual(open.map((o) => o.id).sort());
    expect(dispatchMarketMcpTool(kernel, "swiftwheel", "search_listings", { sku: "gold" }).ok).toBe(false);
  });
});

describe("review round 1 regressions", () => {
  it("S1: an agent cannot mutate the shared step snapshot or corrupt kernel state", () => {
    const kernel = MarketKernel.createTicoTown(3, { weather: "mild" });
    const orderId = kernel.applyAction("sunny-squeeze", { type: "place_b2b_order", sellerId: "suncrest-citrus", sku: "lemons", quantity: 5 }).createdId!;
    const before = kernel.getState();
    const outcomes: string[] = [];
    const vandal: MarketAgent = {
      entityId: "swiftwheel",
      decide: (state, index) => {
        const attacks = [
          () => Object.assign(state.orders[0], { status: "delivered" }),
          () => Object.assign(index!.entity("swiftwheel")!, { cash: 1e9 }),
          () => Object.assign(state.entities[0].inventory, { lemons: 999 }),
          () => (state.bids as unknown[]).push({ id: "bid-forged" }),
          () => Object.assign(index!.bidsForOrder(orderId), { length: 0 }),
          () => ((index as unknown as { entity: unknown }).entity = () => undefined),
        ];
        for (const attack of attacks) {
          try {
            attack();
            outcomes.push("mutated");
          } catch (err) {
            outcomes.push(err instanceof TypeError ? "blocked" : "other");
          }
        }
        return [];
      },
    };
    runMarketAgentTurn(kernel, [vandal]);
    expect(outcomes).toEqual(["blocked", "blocked", "blocked", "blocked", "blocked", "blocked"]);
    expect(kernel.getState()).toEqual(before);
    // Indexes are intact: the order is still open for bids and the courier can bid on it.
    expect(kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 2, etaMinutes: 120 }).accepted).toBe(true);
    kernel.tick(30);
    const replayed = MarketKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
    expect(replayed.getState()).toEqual(kernel.getState());
  });

  it("S3: version 1 replays keep closed orders, so late bids get the same rejection", () => {
    const legacy = createTicoTownMarket(9, { weather: "mild" }) as Partial<MarketState>;
    delete legacy.rng;
    delete legacy.schedule;
    legacy.rngState = 987654321;
    const kernel = new MarketKernel(legacy as MarketState);
    const orderId = kernel.applyAction("sunny-squeeze", { type: "place_b2b_order", sellerId: "suncrest-citrus", sku: "lemons", quantity: 5 }).createdId!;
    kernel.tick(240); // expires at minute 90, long past the v2 archive window
    const late = kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId, fee: 2, etaMinutes: 120 });
    expect(late.reason).toBe(`Order ${orderId} is not open for bids.`);

    const v1: MarketReplayLogV1 = {
      kind: "tico-town-market",
      version: 1,
      initialState: legacy as MarketState,
      finalMinute: 240,
      actions: kernel.getActions(),
      events: kernel.getEvents(),
      timeline: kernel.exportReplay().timeline,
    };
    const replayed = MarketKernel.fromReplay(JSON.parse(JSON.stringify(v1)));
    expect(replayed.getActions()).toEqual(v1.actions);
    expect(replayed.getEvents()).toEqual(v1.events);
    expect(replayed.getState().orders).toEqual([expect.objectContaining({ id: orderId, status: "cancelled" })]);
  });

  it("S4: emptying one SKU never shifts another SKU's spoilage between paired runs (seed 2)", () => {
    // Paired arms differ only in Sunny Squeeze's ice bin: full in A, empty in B. Both hold 83 lemons.
    const arm = (ice: number) => {
      const state = createTicoTownMarket(2, { weather: "sunny_hot" });
      const stand = state.entities.find((e) => e.id === "sunny-squeeze")!;
      stand.inventory.lemons = 83; // 83 × 0.006 ≈ 0.5: whether a lemon spoils hinges on the draw
      stand.inventory.ice = ice;
      const kernel = new MarketKernel(state);
      kernel.tick(59); // three spoilage steps before the hourly restock
      return kernel;
    };
    const a = arm(40);
    const b = arm(0);
    const lemonSpoilage = (kernel: MarketKernel) =>
      kernel
        .getEvents()
        .filter((e) => e.type === "spoilage" && e.data?.sku === "lemons")
        .map(({ minute, data }) => ({ minute, data }));
    expect(a.getEvents().some((e) => e.type === "spoilage" && e.data?.entityId === "sunny-squeeze" && e.data?.sku === "ice")).toBe(true);
    expect(lemonSpoilage(a).filter((e) => e.data?.entityId === "sunny-squeeze").length).toBeGreaterThan(0);
    expect(lemonSpoilage(b)).toEqual(lemonSpoilage(a));
    expect(b.getEntity("sunny-squeeze")!.inventory.lemons).toBe(a.getEntity("sunny-squeeze")!.inventory.lemons);
  });

  it("S5: get_my_org pages orders, bids, and messages on independent keyset cursors", () => {
    const kernel = MarketKernel.createTicoTown(3, { weather: "mild" });
    const order = (sellerId: string, sku: "lemons" | "ice" | "sugar" | "cups") =>
      kernel.applyAction("sunny-squeeze", { type: "place_b2b_order", sellerId, sku, quantity: 2 }).createdId!;
    const o1 = order("suncrest-citrus", "lemons");
    const o2 = order("frostline-ice", "ice");
    const o3 = order("town-bulk-wholesale", "sugar");
    for (const courier of ["swiftwheel", "budget-vans"]) {
      for (const orderId of [o1, o2, o3]) kernel.applyAction(courier, { type: "bid_delivery", orderId, fee: 3, etaMinutes: 200 });
    }
    for (let i = 0; i < 4; i++) kernel.applyAction("craft-lemonade", { type: "send_message", toId: "sunny-squeeze", body: `m${i}` });
    type Org = {
      orders: Array<{ id: string }>;
      bids: Array<{ id: string }>;
      messages: Array<{ id: string; body: string }>;
      page: { nextOrdersCursor: string | null; nextBidsCursor: string | null; nextMessagesCursor: string | null };
    };
    const org = (args: Record<string, unknown>) => dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_my_org", args).result as Org;
    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

    const first = org({ ordersLimit: 2, bidsLimit: 4, messagesLimit: 3 });
    expect(ids(first.orders)).toEqual([o3, o2]);
    expect(first.messages.map((m) => m.body)).toEqual(["m3", "m2", "m1"]);
    // A newer order, bid, and message arrive between pages…
    const o4 = order("town-bulk-wholesale", "cups");
    kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId: o4, fee: 3, etaMinutes: 200 });
    kernel.applyAction("craft-lemonade", { type: "send_message", toId: "sunny-squeeze", body: "m4" });
    // …and each list's next page continues exactly where it stopped, without touching the others.
    const orders2 = org({ ordersLimit: 2, ordersCursor: first.page.nextOrdersCursor });
    expect(ids(orders2.orders)).toEqual([o1]);
    expect(orders2.page.nextOrdersCursor).toBeNull();
    expect(orders2.messages.map((m) => m.body)).toEqual(["m4", "m3", "m2", "m1", "m0"]);
    const bids2 = org({ bidsLimit: 4, bidsCursor: first.page.nextBidsCursor });
    expect(bids2.bids).toHaveLength(2);
    expect(ids(bids2.orders)[0]).toBe(o4);
    const allBids = [...ids(first.bids), ...ids(bids2.bids)];
    expect(new Set(allBids).size).toBe(6);
    expect(allBids).toEqual(kernel.getState().bids.filter((b) => b.orderId !== o4).map((b) => b.id).reverse());
    const messages2 = org({ messagesLimit: 3, messagesCursor: first.page.nextMessagesCursor });
    expect(messages2.messages.map((m) => m.body)).toEqual(["m0"]);
    expect(messages2.page.nextMessagesCursor).toBeNull();
    // Cursors are validated, not silently reset.
    expect(dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_my_org", { bidsCursor: "bid-3" })).toMatchObject({ ok: false });
  });

  it("S6: open orders and listings page by stable keys, never repeating rows when new ones arrive", () => {
    const kernel = MarketKernel.createTicoTown(4, { scaleCount: 200 });
    run(kernel, createScriptedMarketAgents(kernel.getState()), 3);
    type Page = { items: Array<{ id?: string; entityId?: string; sku?: string; price?: number }>; nextCursor: string | null };
    const call = (tool: string, args: Record<string, unknown>) => dispatchMarketMcpTool(kernel, "swiftwheel", tool, args);

    const openBefore = kernel.getState().orders.filter((o) => o.status === "open_for_bids").map((o) => o.id);
    expect(openBefore.length).toBeGreaterThan(5);
    const first = call("list_open_orders", { limit: 5 }).result as Page;
    const stand = kernel.getState().entities.find((e) => e.type === "stand" && kernel.index.openOrderCount(e.id) === 0)!;
    const newOrder = kernel.applyAction(stand.id, { type: "place_b2b_order", sellerId: "town-bulk-wholesale", sku: "cups", quantity: 1 }).createdId!;
    const seen = first.items.map((o) => o.id!);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = call("list_open_orders", { limit: 5, cursor }).result as Page;
      seen.push(...page.items.map((o) => o.id!));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([...openBefore, newOrder]);

    const search = { sku: "lemonade", limit: 7 };
    const page1 = call("search_listings", search).result as Page;
    const key = (l: Page["items"][number]) => `${l.entityId}:${l.sku}`;
    const firstKeys = new Set(page1.items.map(key));
    const before = (call("search_listings", { sku: "lemonade", limit: 20 }).result as Page).items.map(key);
    // A business not yet seen undercuts everyone: a new row lands before the cursor.
    const undercut = kernel.getState().entities.find((e) => e.listings.lemonade?.active && !firstKeys.has(`${e.id}:lemonade`) && (e.inventory.lemonade ?? 0) > 0)!;
    kernel.applyAction(undercut.id, { type: "set_listing", sku: "lemonade", price: 0.01 });
    const rest: Page["items"] = [];
    cursor = page1.nextCursor;
    while (cursor) {
      const page = call("search_listings", { ...search, cursor }).result as Page;
      rest.push(...page.items);
      cursor = page.nextCursor;
    }
    const restKeys = rest.map(key);
    expect(restKeys.some((k) => firstKeys.has(k))).toBe(false);
    for (const k of before.slice(7)) if (k !== `${undercut.id}:lemonade`) expect(restKeys).toContain(k);

    // A cursor only continues the search it came from, and garbage is rejected.
    expect(call("search_listings", { sku: "hotdog", cursor: page1.nextCursor })).toMatchObject({ ok: false, error: expect.stringMatching(/same search/) });
    expect(call("search_listings", { cursor: "not-a-cursor" }).ok).toBe(false);
    expect(call("list_open_orders", { cursor: "-1" }).ok).toBe(false);
  });

  it("S7: v2 replays check a final state hash, catching edits after the last daily checkpoint", () => {
    const tamperLastMessage = (log: { timeline: Array<{ type: string; record?: { action: { type: string; body?: string } } }> }) => {
      const entry = log.timeline.filter((e) => e.type === "action" && e.record!.action.type === "send_message").at(-1)!;
      entry.record!.action.body = "forged";
    };
    const sendAndExport = (kernel: MarketKernel) => {
      kernel.applyAction("sunny-squeeze", { type: "send_message", toId: "craft-lemonade", body: "deal?" });
      kernel.tick(5);
      return JSON.parse(JSON.stringify(kernel.exportReplay()));
    };

    const long = MarketKernel.createTicoTown(5, { weather: "mild" });
    run(long, createScriptedMarketAgents(long.getState()), 300); // minute 1500, past day 1
    const log = sendAndExport(long);
    expect(log.finalStateHash).toMatch(/^[0-9a-f]{14}$/);
    expect(MarketKernel.fromReplay(log).getState()).toEqual(long.getState());
    tamperLastMessage(log);
    expect(() => MarketKernel.fromReplay(log)).toThrow(/final state differs/);

    const short = MarketKernel.createTicoTown(6, { weather: "mild" });
    short.tick(60);
    const shortLog = sendAndExport(short);
    expect(shortLog.dailyStateHashes).toEqual([]);
    tamperLastMessage(shortLog);
    expect(() => MarketKernel.fromReplay(shortLog)).toThrow(/final state differs/);
  });

  it("N2: get_my_org never starves a worst-case 500-char escape-heavy message even with full orders and bids", () => {
    const kernel = MarketKernel.createTicoTown(7, { weather: "mild" });
    for (let i = 0; i < 6; i++) {
      const o = kernel.applyAction("sunny-squeeze", { type: "place_b2b_order", sellerId: "suncrest-citrus", sku: "lemons", quantity: 1 });
      if (o.createdId) {
        kernel.applyAction("swiftwheel", { type: "bid_delivery", orderId: o.createdId, fee: 3, etaMinutes: 60 });
        kernel.applyAction("budget-vans", { type: "bid_delivery", orderId: o.createdId, fee: 2, etaMinutes: 90 });
      }
    }
    const worstBody = "\u0001".repeat(500);
    expect(kernel.applyAction("craft-lemonade", { type: "send_message", toId: "sunny-squeeze", body: worstBody }).accepted).toBe(true);
    const res = dispatchMarketMcpTool(kernel, "sunny-squeeze", "get_my_org", {});
    expect(res.ok).toBe(true);
    const view = res.result as { messages: Array<{ body: string }> };
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0].body).toBe(worstBody);
  });
});
