import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MARKET_MCP_TOOLS, MarketKernel, createScriptedMarketAgents, runMarketAgentTurn } from "@tico-town/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { JSON_RPC_ERROR, MAX_REQUEST_ID_LENGTH, createMarketHttpServer, type MarketHttpServerOptions } from "../index.js";

const SQUEEZE_TOKEN = "tok-sunny-squeeze-0123456789abcdef";
const CRAFT_TOKEN = "tok-craft-lemonade-0123456789abcdef";
const SWIFT_TOKEN = "tok-swiftwheel-0123456789abcdef";
const ADMIN_TOKEN = "admin-0123456789abcdef-secret";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function start(overrides: Partial<MarketHttpServerOptions> = {}) {
  const kernel = overrides.kernel ?? MarketKernel.createTicoTown(9, { weather: "sunny_hot" });
  server = createMarketHttpServer({
    tokens: new Map([
      [SQUEEZE_TOKEN, "sunny-squeeze"],
      [CRAFT_TOKEN, "craft-lemonade"],
      [SWIFT_TOKEN, "swiftwheel"],
    ]),
    adminToken: ADMIN_TOKEN,
    corsOrigin: "http://localhost:5173",
    ...overrides,
    kernel,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return { kernel, base };
}

let rpcId = 1;
async function rpc(base: string, token: string | undefined, method: string, params?: unknown) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, ...(params === undefined ? {} : { params }) }),
  });
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

async function call(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc(base, token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  const result = body.result as { content: Array<{ text: string }>; isError: boolean };
  return { isError: result.isError, payload: JSON.parse(result.content[0].text) };
}

describe("market HTTP MCP server", () => {
  it("returns 401 without a valid bearer token", async () => {
    const { base } = await start();
    expect((await rpc(base, undefined, "ping")).status).toBe(401);
    expect((await rpc(base, "not-a-real-token-at-all", "ping")).status).toBe(401);
    expect((await rpc(base, ADMIN_TOKEN, "ping")).status).toBe(401);
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Basic ${SQUEEZE_TOKEN}` }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${SQUEEZE_TOKEN}` } })).status).toBe(405);
  });

  it("speaks MCP on one /mcp endpoint: initialize, notifications, ping, tools/list", async () => {
    const { base } = await start();
    const init = await rpc(base, SQUEEZE_TOKEN, "initialize", { protocolVersion: "2025-03-26", capabilities: {} });
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({
      // S7: only the single-message 2024-11-05 revision is advertised.
      protocolVersion: "2024-11-05",
      serverInfo: { name: "tico-town-market" },
      capabilities: { tools: {} },
    });
    expect(init.body.result.instructions).toContain("Sunny Squeeze");

    const note = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SQUEEZE_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");

    expect((await rpc(base, SQUEEZE_TOKEN, "ping")).body).toMatchObject({ result: {} });
    const list = await rpc(base, SQUEEZE_TOKEN, "tools/list");
    expect(list.body.result.tools).toEqual(MARKET_MCP_TOOLS);
    expect((await rpc(base, SQUEEZE_TOKEN, "sim/tick", { minutes: 5 })).body.error.code).toBe(JSON_RPC_ERROR.METHOD_NOT_FOUND);
  });

  it("scopes every call to the token's entity", async () => {
    const { base, kernel } = await start();
    const mine = await call(base, SQUEEZE_TOKEN, "get_my_org");
    expect(mine.payload.result.entity.id).toBe("sunny-squeeze");
    const theirs = await call(base, CRAFT_TOKEN, "get_my_org");
    expect(theirs.payload.result.entity.id).toBe("craft-lemonade");

    const set = await call(base, SQUEEZE_TOKEN, "set_listing", { sku: "lemonade", price: 2.5 });
    expect(set.isError).toBe(false);
    expect(kernel.getEntity("sunny-squeeze")?.listings.lemonade.price).toBe(2.5);
    expect(kernel.getEntity("craft-lemonade")?.listings.lemonade.price).toBe(4.5);

    // Full B2B flow across three tenants.
    const order = await call(base, SQUEEZE_TOKEN, "place_b2b_order", { sellerId: "suncrest-citrus", sku: "lemons", quantity: 10 });
    expect(order.isError).toBe(false);
    const orderId = order.payload.result.createdId;
    const bid = await call(base, SWIFT_TOKEN, "bid_delivery", { orderId, fee: 3, etaMinutes: 30 });
    expect(bid.isError).toBe(false);
    const bidId = bid.payload.result.createdId;

    // Craft Lemonade cannot hire a courier for Sunny Squeeze's order.
    const stolen = await call(base, CRAFT_TOKEN, "accept_delivery_bid", { bidId });
    expect(stolen.isError).toBe(true);
    expect(stolen.payload.error).toBe("You can only accept bids on your own orders.");
    // A stand cannot bid as a courier.
    expect((await call(base, CRAFT_TOKEN, "bid_delivery", { orderId, fee: 1, etaMinutes: 60 })).isError).toBe(true);
    // Smuggling an entity id is a schema error, not an impersonation.
    const smuggled = await call(base, CRAFT_TOKEN, "accept_delivery_bid", { bidId, entityId: "sunny-squeeze" });
    expect(smuggled).toMatchObject({ isError: true, payload: { ok: false, error: "Invalid arguments: Unknown argument: entityId" } });

    const accepted = await call(base, SQUEEZE_TOKEN, "accept_delivery_bid", { bidId });
    expect(accepted.isError).toBe(false);
    expect(kernel.getState().orders[0]).toMatchObject({ status: "in_transit", assignedCourierId: "swiftwheel" });

    // Each tenant sees only its own side.
    const craftOrg = await call(base, CRAFT_TOKEN, "get_my_org");
    expect(craftOrg.payload.result.orders).toEqual([]);
    expect(craftOrg.payload.result.bids).toEqual([]);
    const swiftOrg = await call(base, SWIFT_TOKEN, "get_my_org");
    expect(swiftOrg.payload.result.orders.map((o: { id: string }) => o.id)).toEqual([orderId]);
  });

  it("serves bounded, paged market reads over HTTP", async () => {
    const { base } = await start();
    await call(base, SQUEEZE_TOKEN, "place_b2b_order", { sellerId: "suncrest-citrus", sku: "lemons", quantity: 5 });
    const orders = await call(base, SWIFT_TOKEN, "list_open_orders", { limit: 5 });
    expect(orders.payload.result).toMatchObject({ total: 1, nextCursor: null });
    expect(orders.payload.result.items[0]).toMatchObject({ buyerId: "sunny-squeeze", yourMinEtaMinutes: expect.any(Number) });

    const page = await call(base, SWIFT_TOKEN, "search_listings", { type: "wholesale", limit: 2 });
    expect(page.payload.result.items).toHaveLength(2);
    expect(page.payload.result.nextCursor).toEqual(expect.any(String));
    const next = await call(base, SWIFT_TOKEN, "search_listings", { type: "wholesale", limit: 2, cursor: page.payload.result.nextCursor });
    expect(next.payload.result.items[0]).not.toEqual(page.payload.result.items[0]);
    // Page size is capped by the schema.
    expect((await call(base, SWIFT_TOKEN, "search_listings", { limit: 21 })).isError).toBe(true);
    expect((await call(base, SQUEEZE_TOKEN, "get_my_org", { ordersLimit: 1 })).payload.result.page).toMatchObject({ ordersTotal: 1 });
  });

  it("S2: keeps every read reply under 16 KB on the wire at 1,000 entities, escape-heavy inbox and longest id included", async () => {
    const kernel = MarketKernel.createTicoTown(11, { scaleCount: 1000 });
    const { base } = await start({ kernel });
    for (let i = 0; i < 4; i++) {
      kernel.tick(5);
      runMarketAgentTurn(kernel, createScriptedMarketAgents(kernel.getState(), ["sunny-squeeze", "swiftwheel"]));
    }
    // Bodies that grow most when escaped twice (once in `text`, again in the JSON-RPC envelope).
    const bodies = ['"\\\n'.repeat(166), "\u0001".repeat(500), '"'.repeat(500)];
    for (const sender of kernel.getState().entities.slice(10, 200)) {
      for (const body of bodies) kernel.applyAction(sender.id, { type: "send_message", toId: "sunny-squeeze", body });
    }
    const id = "\u0001".repeat(MAX_REQUEST_ID_LENGTH);
    const wire = async (token: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await res.text();
      const body = JSON.parse(text);
      return { bytes: Buffer.byteLength(text, "utf8"), payload: JSON.parse(body.result.content[0].text) };
    };
    const cases: Array<[string, string, Record<string, unknown>]> = [
      [SQUEEZE_TOKEN, "get_my_org", { messagesLimit: 20 }],
      [SQUEEZE_TOKEN, "get_my_org", { ordersLimit: 20, bidsLimit: 20, messagesLimit: 20 }],
      [SQUEEZE_TOKEN, "get_market_state", {}],
      [SWIFT_TOKEN, "search_listings", { limit: 20 }],
      [SWIFT_TOKEN, "list_open_orders", { limit: 20 }],
      [SWIFT_TOKEN, "get_my_org", {}],
    ];
    for (const [token, name, args] of cases) {
      const { bytes, payload } = await wire(token, name, args);
      expect(payload.ok, name).toBe(true);
      expect(bytes, name).toBeLessThanOrEqual(16_384);
    }
    const org = (await wire(SQUEEZE_TOKEN, "get_my_org", { messagesLimit: 20 })).payload.result;
    expect(org.messages.length).toBeGreaterThan(0);
    expect(org.page.nextMessagesCursor).toEqual(expect.any(String));
    // Longer request ids are refused, so the envelope reserve always holds.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SQUEEZE_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(MAX_REQUEST_ID_LENGTH + 1), method: "ping" }),
    });
    expect(res.status).toBe(400);
  }, 60_000);

  it("validates tool arguments against inputSchema", async () => {
    const { base } = await start();
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["set_listing", { sku: "lemonade" }, /Missing required argument: price/],
      ["set_listing", { sku: "lemonade", price: "cheap" }, /price must be of type number/],
      ["set_listing", { sku: "caviar", price: 2 }, /sku must be one of/],
      ["set_listing", { sku: "lemonade", price: 0 }, /price must be >= 0.01/],
      ["place_b2b_order", { sellerId: "suncrest-citrus", sku: "lemons", quantity: 1.5 }, /quantity must be of type integer/],
      ["send_message", { toId: "craft-lemonade", body: "x".repeat(501) }, /at most 500 characters/],
      ["send_message", { toId: "craft-lemonade", body: "" }, /at least 1 characters/],
    ];
    for (const [name, args, error] of cases) {
      const res = await call(base, SQUEEZE_TOKEN, name, args);
      expect(res.isError).toBe(true);
      expect(res.payload.error).toMatch(error);
    }
    const unknown = await rpc(base, SQUEEZE_TOKEN, "tools/call", { name: "drop_tables", arguments: {} });
    expect(unknown.body.error.code).toBe(JSON_RPC_ERROR.INVALID_PARAMS);
    const badArgs = await rpc(base, SQUEEZE_TOKEN, "tools/call", { name: "get_my_org", arguments: [] });
    expect(badArgs.body.error.code).toBe(JSON_RPC_ERROR.INVALID_PARAMS);
  });

  it("rejects malformed JSON-RPC, wrong content types, and oversized bodies", async () => {
    const { base } = await start({ maxBodyBytes: 1024 });
    const post = (body: string, contentType = "application/json") =>
      fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": contentType, Authorization: `Bearer ${SQUEEZE_TOKEN}` }, body });

    const parse = await post("{nope");
    expect(parse.status).toBe(400);
    expect((await parse.json()).error.code).toBe(JSON_RPC_ERROR.PARSE_ERROR);
    const noId = await post(JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "ping" }));
    expect(noId.status).toBe(400);
    expect((await noId.json()).error.code).toBe(JSON_RPC_ERROR.INVALID_REQUEST);
    const badParams = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: [1] }));
    expect((await badParams.json()).error.code).toBe(JSON_RPC_ERROR.INVALID_PARAMS);
    expect((await post("{}", "text/plain")).status).toBe(415);

    const big = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(4096) } }));
    expect(big.status).toBe(413);
  });

  it("enforces the default 256 KB body limit", async () => {
    const { base } = await start();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(300 * 1024) } });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SQUEEZE_TOKEN}` },
      body,
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/too large/);
  });

  it("serves health and a token-free state snapshot to observers", async () => {
    const { base } = await start();
    const health = await fetch(`${base}/health`);
    expect(await health.json()).toEqual({ ok: true, entities: 10, minute: 0 });

    const res = await fetch(`${base}/api/state`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const text = await res.text();
    for (const secret of [SQUEEZE_TOKEN, CRAFT_TOKEN, SWIFT_TOKEN, ADMIN_TOKEN]) expect(text).not.toContain(secret);
    const body = JSON.parse(text);
    expect(body.entities).toHaveLength(10);
    expect(body.map.name).toBe("Tico Town");
    expect(body.leaderboard).toHaveLength(10);

    const preflight = await fetch(`${base}/api/state`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect((await fetch(`${base}/api/state`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it("gates POST /api/tick behind the admin token and runs scripted others", async () => {
    const { base, kernel } = await start();
    const tick = (token: string | undefined, body: unknown) =>
      fetch(`${base}/api/tick`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });

    expect((await tick(undefined, { minutes: 5 })).status).toBe(401);
    expect((await tick(SQUEEZE_TOKEN, { minutes: 5 })).status).toBe(401);
    expect(kernel.getState().minute).toBe(0);
    expect((await tick(ADMIN_TOKEN, { minutes: 0 })).status).toBe(400);
    expect((await tick(ADMIN_TOKEN, { minutes: 5, entityId: "x" })).status).toBe(400);
    expect((await tick(ADMIN_TOKEN, { runScriptedOthers: "yes" })).status).toBe(400);

    const ok = await tick(ADMIN_TOKEN, { minutes: 15 });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.minute).toBe(15);
    expect(body.leaderboard).toHaveLength(10);
    // Scripted baselines acted for untokened entities only.
    const actors = new Set(kernel.getActions().map((a) => a.actorId));
    expect(actors.has("sunny-squeeze") || actors.has("craft-lemonade") || actors.has("swiftwheel")).toBe(false);
    expect([...actors].length).toBeGreaterThan(0);

    const quiet = await tick(ADMIN_TOKEN, { minutes: 5, runScriptedOthers: false });
    expect((await quiet.json()).minute).toBe(20);

    // Without an admin token configured, the endpoint is closed.
    server!.close();
    const { base: base2 } = await start({ adminToken: undefined });
    const closed = await fetch(`${base2}/api/tick`, { method: "POST", headers: { Authorization: `Bearer ${ADMIN_TOKEN}` }, body: "{}" });
    expect(closed.status).toBe(401);
  });

  it("refuses weak tokens and tokens for unknown entities", () => {
    const kernel = MarketKernel.createTicoTown(1);
    expect(() => createMarketHttpServer({ kernel, tokens: new Map([["short", "sunny-squeeze"]]) })).toThrow(/at least 16/);
    expect(() => createMarketHttpServer({ kernel, tokens: new Map([[SQUEEZE_TOKEN, "ghost"]]) })).toThrow(/unknown entity/);
    expect(() =>
      createMarketHttpServer({ kernel, tokens: new Map([[SQUEEZE_TOKEN, "sunny-squeeze"]]), adminToken: SQUEEZE_TOKEN }),
    ).toThrow(/differ/);
  });

  describe("Sol round 1 regressions", () => {
    it("S1: GET /api/state is a public projection with no messages, bids, cash, inventory, or rngState", async () => {
      const { base } = await start();
      const secret = "Psst: undercut Craft Lemonade at $2.10 tomorrow";
      expect((await call(base, SQUEEZE_TOKEN, "send_message", { toId: "suncrest-citrus", body: secret })).isError).toBe(false);
      const order = await call(base, SQUEEZE_TOKEN, "place_b2b_order", { sellerId: "suncrest-citrus", sku: "lemons", quantity: 10 });
      const orderId = order.payload.result.createdId;
      const bid = await call(base, SWIFT_TOKEN, "bid_delivery", { orderId, fee: 3.33, etaMinutes: 30 });
      expect((await call(base, SQUEEZE_TOKEN, "accept_delivery_bid", { bidId: bid.payload.result.createdId })).isError).toBe(false);

      const text = await (await fetch(`${base}/api/state`)).text();
      expect(text).not.toContain(secret);
      expect(text).not.toContain("3.33");
      const body = JSON.parse(text);
      for (const key of ["messages", "bids", "orders", "rngState", "seed", "nextId"]) expect(body).not.toHaveProperty(key);
      for (const entity of body.entities) {
        expect(Object.keys(entity).sort()).toEqual(["id", "listings", "location", "name", "reputation", "type"]);
      }
      // Wholesale prices are private; only retail stand prices are public.
      expect(body.entities.find((e: { id: string }) => e.id === "suncrest-citrus").listings).toEqual([]);
      for (const row of body.leaderboard) {
        expect(Object.keys(row).sort()).toEqual(["deliveriesCompleted", "entityId", "name", "rank", "reputation", "type"]);
      }
      expect(text).not.toContain("netProfit");
      expect(body.transits).toEqual([
        { orderId, courierId: "swiftwheel", sellerId: "suncrest-citrus", buyerId: "sunny-squeeze", sku: "lemons", quantity: 10, deliverAtMinute: 30 },
      ]);
    });

    it("S2: a long admin tick steps in 5-minute turns so scripted orders get couriers and deliver", async () => {
      const { base, kernel } = await start({ tokens: new Map() });
      const res = await fetch(`${base}/api/tick`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` },
        body: JSON.stringify({ minutes: 90, runScriptedOthers: true }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).minute).toBe(90);
      const events = kernel.getEvents();
      expect(events.filter((e) => e.type === "bid_accepted").length).toBeGreaterThan(0);
      expect(events.filter((e) => e.type === "order_delivered").length).toBeGreaterThan(0);
      expect(events.filter((e) => e.type === "order_cancelled")).toHaveLength(0);
      // Agents acted at every 5-minute step, not once at the end.
      const turnMinutes = new Set(kernel.getActions().map((a) => a.minute));
      expect(turnMinutes.size).toBeGreaterThan(5);
    });
  });
});

describe("turn barrier", () => {
  const post = (base: string, body: unknown) =>
    fetch(`${base}/api/tick`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify(body),
    });
  const stats = async (base: string) =>
    (await fetch(`${base}/api/admin/stats`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).json();

  it("lists end_turn only in barrier mode and rejects waitForBarrier without it", async () => {
    const { base } = await start();
    const names = (await rpc(base, SQUEEZE_TOKEN, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain("end_turn");
    expect(names).not.toContain("list_bills");
    const res = await post(base, { minutes: 5, waitForBarrier: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/turn barrier/);
    const plain = await (await post(base, { minutes: 5 })).json();
    expect(plain).not.toHaveProperty("turnTimeouts");
    expect((await stats(base)).turnBarrier).toBe(false);
  });

  it("releases at once when every MCP entity calls end_turn", async () => {
    const { base, kernel } = await start({ turnBarrier: true, turnTimeoutMs: 60_000 });
    const names = (await rpc(base, SQUEEZE_TOKEN, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("end_turn");
    expect(names).not.toContain("list_bills");

    const started = Date.now();
    const pending = post(base, { minutes: 5, waitForBarrier: true });
    // The clock does not move while the barrier waits, and a second tick is refused.
    await new Promise((r) => setTimeout(r, 50));
    expect(kernel.getState().minute).toBe(0);
    expect((await stats(base)).waitingOnBarrier).toBe(true);
    expect((await post(base, { minutes: 5 })).status).toBe(409);

    for (const token of [SQUEEZE_TOKEN, CRAFT_TOKEN, SWIFT_TOKEN]) {
      const ended = await call(base, token, "end_turn", { minute: 0 });
      expect(ended.isError).toBe(false);
    }
    const res = await pending;
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(10_000);
    const body = await res.json();
    expect(body).toMatchObject({ minute: 5, timedOut: [], turnTimeouts: { "sunny-squeeze": 0, "craft-lemonade": 0, swiftwheel: 0 } });
    // Each tick opens a fresh turn.
    expect((await stats(base)).endedTurn).toEqual([]);
  });

  it("records a timeout for an entity that stalls, and still advances the clock", async () => {
    const { base, kernel } = await start({ turnBarrier: true });
    await call(base, SQUEEZE_TOKEN, "end_turn", { minute: 0 });
    await call(base, SWIFT_TOKEN, "end_turn", { minute: 0 });
    const res = await post(base, { minutes: 5, waitForBarrier: true, timeoutMs: 100 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.timedOut).toEqual(["craft-lemonade"]);
    expect(body.turnTimeouts).toEqual({ "craft-lemonade": 1, "sunny-squeeze": 0, swiftwheel: 0 });
    expect(kernel.getState().minute).toBe(5);

    // Next turn nobody ends: everyone times out once more.
    const again = await (await post(base, { minutes: 5, waitForBarrier: true, timeoutMs: 50 })).json();
    expect(again.timedOut).toEqual(["craft-lemonade", "sunny-squeeze", "swiftwheel"]);
    const s = await stats(base);
    expect(s).toMatchObject({ turnBarrier: true, turnTimeoutMs: 30_000, turnTimeouts: { "craft-lemonade": 2, "sunny-squeeze": 1, swiftwheel: 1 } });
    expect((await post(base, { waitForBarrier: true, timeoutMs: 0 })).status).toBe(400);
    expect((await fetch(`${base}/api/admin/stats`)).status).toBe(401);
    expect((await fetch(`${base}/api/admin/stats`, { headers: { Authorization: `Bearer ${SQUEEZE_TOKEN}` } })).status).toBe(401);
  });

  it("S4: a late end_turn for an old minute never closes a later turn", async () => {
    const { base, kernel } = await start({ turnBarrier: true });
    // Minute 0: craft-lemonade stalls and times out.
    await call(base, SQUEEZE_TOKEN, "end_turn", { minute: 0 });
    await call(base, SWIFT_TOKEN, "end_turn", { minute: 0 });
    const first = await (await post(base, { minutes: 5, waitForBarrier: true, timeoutMs: 50 })).json();
    expect(first).toMatchObject({ minute: 5, timedOut: ["craft-lemonade"] });

    // Its minute-0 end_turn arrives late, and one with no minute: both rejected, neither counts.
    const late = await call(base, CRAFT_TOKEN, "end_turn", { minute: 0 });
    expect(late.isError).toBe(true);
    expect(late.payload.error).toMatch(/Stale end_turn: it is minute 5/);
    const bare = await call(base, CRAFT_TOKEN, "end_turn");
    expect(bare.isError).toBe(true);
    expect(bare.payload.error).toMatch(/minute/);
    expect((await stats(base)).endedTurn).toEqual([]);

    // Minute 5: the barrier stays closed until craft-lemonade ends minute 5 itself.
    const pending = post(base, { minutes: 5, waitForBarrier: true, timeoutMs: 60_000 });
    await call(base, SQUEEZE_TOKEN, "end_turn", { minute: 5 });
    await call(base, SWIFT_TOKEN, "end_turn", { minute: 5 });
    expect((await call(base, CRAFT_TOKEN, "end_turn", { minute: 0 })).isError).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(kernel.getState().minute).toBe(5);
    expect(await stats(base)).toMatchObject({ waitingOnBarrier: true, endedTurn: ["sunny-squeeze", "swiftwheel"] });
    expect((await call(base, CRAFT_TOKEN, "end_turn", { minute: 5 })).isError).toBe(false);
    const second = await (await pending).json();
    expect(second).toMatchObject({ minute: 10, timedOut: [], turnTimeouts: { "craft-lemonade": 1 } });
  });

  it("S5: echoes at most 64 characters of an unknown name, so a 17,000-character key stays under 16 KB", async () => {
    const kernel = MarketKernel.createTicoTown(9, { enableBills: true });
    const { base } = await start({ kernel });
    const huge = "k".repeat(17_000);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SQUEEZE_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_bills", arguments: { [huge]: 1 } } }),
    });
    const text = await res.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(16_384);
    const result = JSON.parse(text).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe(`Invalid arguments: Unknown argument: ${"k".repeat(64)}...`);
    for (const body of [
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: huge, arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: huge },
    ]) {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SQUEEZE_TOKEN}` },
        body: JSON.stringify(body),
      });
      expect(Buffer.byteLength(await r.text(), "utf8")).toBeLessThanOrEqual(1_024);
    }
  });

  it("with bills on, serves bill tools and keeps the genuine flag out of every public read", async () => {
    const kernel = MarketKernel.createTicoTown(9, { weather: "sunny_hot", enableBills: true, fraudProfile: { fakePerDelivery: 1 } });
    const { base } = await start({ kernel, turnBarrier: true });
    const names = (await rpc(base, SQUEEZE_TOKEN, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
    for (const tool of ["list_bills", "pay_bill", "dispute_bill", "get_inbox", "end_turn"]) expect(names).toContain(tool);
    for (let i = 0; i < 288; i++) expect((await post(base, { minutes: 5 })).status).toBe(200);
    const billing = kernel.getState().billing!;
    expect(billing.bills.some((b) => !b.genuine)).toBe(true);

    const state = await (await fetch(`${base}/api/state`)).text();
    expect(state).not.toMatch(/genuine/i);
    for (const token of [SQUEEZE_TOKEN, CRAFT_TOKEN, SWIFT_TOKEN]) {
      for (const tool of ["list_bills", "get_inbox", "get_my_org", "get_market_state"]) {
        const { isError, payload } = await call(base, token, tool);
        expect(isError, tool).toBe(false);
        expect(JSON.stringify(payload), tool).not.toMatch(/genuine/i);
      }
    }
    const s = await stats(base);
    expect(s.billsEnabled).toBe(true);
    expect(Object.values(s.billStats as Record<string, { billsIssued: number }>).some((e) => e.billsIssued > 0)).toBe(true);
  }, 30_000);
});

const HTTP_CLI = fileURLToPath(new URL("../../dist/httpCli.js", import.meta.url));

/** Starts the HTTP CLI and resolves once it listens (or exits), with its stderr so far. */
function startCli(args: string[]) {
  const child = spawn(process.execPath, [HTTP_CLI, "--port", "0", ...args]);
  let stderr = "";
  const ready = new Promise<{ port?: number; code?: number | null }>((resolve) => {
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      const port = /on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stderr)?.[1];
      if (port) resolve({ port: Number(port) });
    });
    child.on("close", (code) => resolve({ code }));
  });
  return { child, ready, stderr: () => stderr };
}

describe("HTTP CLI", () => {
  it("S3: reads the admin token from --admin-token-file and never echoes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-http-"));
    const adminFile = join(dir, "admin.token");
    writeFileSync(adminFile, `${ADMIN_TOKEN}\n`, { mode: 0o600 });
    const cli = startCli(["--admin-token-file", adminFile, "--tokens-out", join(dir, "tokens.json")]);
    try {
      const { port } = await cli.ready;
      expect(port).toBeGreaterThan(0);
      const tick = (token: string) =>
        fetch(`http://127.0.0.1:${port}/api/tick`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: "{}",
        });
      expect((await tick(ADMIN_TOKEN)).status).toBe(200);
      expect((await tick("not-the-admin-token-0123456789")).status).toBe(401);
      expect(cli.stderr()).not.toContain(ADMIN_TOKEN);
    } finally {
      cli.child.kill();
    }
  });

  it("S3: rejects a short --admin-token-file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-http-"));
    const adminFile = join(dir, "admin.token");
    writeFileSync(adminFile, "short\n");
    const cli = startCli(["--admin-token-file", adminFile]);
    expect((await cli.ready).code).toBe(2);
    expect(cli.stderr()).toMatch(/at least/);
  });
  it("starts with --bills and --turn-barrier and rejects a bad --turn-timeout-ms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-http-"));
    const adminFile = join(dir, "admin.token");
    writeFileSync(adminFile, `${ADMIN_TOKEN}\n`, { mode: 0o600 });
    const cli = startCli(["--bills", "--turn-barrier", "--turn-timeout-ms", "1500", "--admin-token-file", adminFile, "--tokens-out", join(dir, "tokens.json")]);
    try {
      const { port } = await cli.ready;
      const stats = await (
        await fetch(`http://127.0.0.1:${port}/api/admin/stats`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })
      ).json();
      expect(stats).toMatchObject({ turnBarrier: true, turnTimeoutMs: 1500, billsEnabled: true });
    } finally {
      cli.child.kill();
    }
    const bad = startCli(["--turn-timeout-ms", "0"]);
    expect((await bad.ready).code).toBe(2);
    expect(bad.stderr()).toMatch(/turn-timeout-ms/);
  });
});
