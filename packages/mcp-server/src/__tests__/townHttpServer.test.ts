import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { JosephTownKernel, MCP_MAX_PAYLOAD_BYTES, TOWN_MCP_TOOLS } from "@tico-town/kernel";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTownHttpServer } from "../index.js";

const CAFE_TICO = "tok-cheyenne-cafe-0123456789abcdef";
const CAFE_OWNER = "own-cheyenne-cafe-0123456789abcdef";
const LUMBER_TICO = "tok-1917-lumber-0123456789abcdef";
const ADMIN = "admin-0123456789abcdef-secret";

let server: Server | undefined;
let warm: JosephTownKernel;

beforeAll(() => {
  // Two months in: bills, receivables, and reviews exist.
  warm = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true });
  warm.runDays(60);
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function start(kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true }), turnBarrier = false) {
  server = createTownHttpServer({
    kernel,
    tokens: new Map([
      [CAFE_TICO, "cheyenne-cafe"],
      [LUMBER_TICO, "1917-lumber-company"],
    ]),
    ownerTokens: new Map([[CAFE_OWNER, "cheyenne-cafe"]]),
    adminToken: ADMIN,
    turnBarrier,
    turnTimeoutMs: 200,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { kernel, base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` };
}

let rpcId = 1;
async function rpcRaw(base: string, token: string, method: string, params?: unknown) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, ...(params === undefined ? {} : { params }) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}
async function call(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const { status, text, body } = await rpcRaw(base, token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MCP_MAX_PAYLOAD_BYTES);
  const result = body.result as { content: Array<{ text: string }>; isError: boolean };
  return { isError: result.isError, payload: JSON.parse(result.content[0]!.text), text };
}
const get = (base: string, path: string, token?: string) => fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const post = (base: string, path: string, token: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

describe("Joseph town HTTP server", () => {
  it("binds tokens to MCP control and lists the town tools", async () => {
    const { kernel, base } = await start();
    expect(kernel.business("cheyenne-cafe")!.controller).toBe("mcp");
    expect(kernel.business("arrowhead-chocolates")!.controller).toBe("scripted");
    const init = await rpcRaw(base, CAFE_TICO, "initialize", { protocolVersion: "2024-11-05" });
    expect(init.body.result.instructions).toContain("Cheyenne Cafe");
    const list = await rpcRaw(base, CAFE_TICO, "tools/list");
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(TOWN_MCP_TOOLS.map((t) => t.name));
    for (const name of ["get_town_status", "get_my_business", "set_business_pricing", "order_wholesale", "list_bills", "pay_bill", "dispute_bill", "get_inbox", "draw_credit", "repay_credit", "list_receivables", "collect_receivable", "hire_temp_staff", "repair_equipment", "ask_owner", "end_turn"]) {
      expect(TOWN_MCP_TOOLS.some((t) => t.name === name)).toBe(true);
    }
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${CAFE_OWNER}` }, body: "{}" })).status).toBe(401);
  });

  it("acts only as the token's business and keeps every reply under 16 KiB", async () => {
    const { kernel, base } = await start(warm);
    const status = await call(base, CAFE_TICO, "get_town_status");
    expect(status.payload.result.you.id).toBe("cheyenne-cafe");
    const mine = await call(base, LUMBER_TICO, "get_my_business");
    expect(mine.payload.result.id).toBe("1917-lumber-company");
    const bills = await call(base, CAFE_TICO, "list_bills", { status: "paid", limit: 20 });
    expect(bills.isError).toBe(false);
    for (const b of bills.payload.result.bills) expect(kernel.state.bills.find((x) => x.id === b.id)!.payerId).toBe("cheyenne-cafe");
    // Another business's bill is not payable from this token.
    const other = kernel.state.bills.find((x) => x.payerId === "1917-lumber-company");
    if (other) expect((await call(base, CAFE_TICO, "pay_bill", { billId: other.id })).isError).toBe(true);
    const inbox = await call(base, CAFE_TICO, "get_inbox", { sinceSeq: 0, limit: 50 });
    expect(inbox.isError).toBe(false);
    const priced = await call(base, CAFE_TICO, "set_business_pricing", { priceIndex: 1.05, rationale: "test" });
    expect(priced.isError).toBe(false);
    expect(kernel.business("cheyenne-cafe")!.priceIndex).toBe(1.05);
    for (const text of [status.text, mine.text, bills.text, inbox.text]) {
      expect(text).not.toMatch(/"genuine"|"behavior"|privateSeed/);
    }
    expect((await call(base, CAFE_TICO, "set_business_pricing", { priceIndex: 99 })).isError).toBe(true);
  });

  it("serves a public god view and citizen profiles without oracle fields", async () => {
    const { kernel, base } = await start(warm);
    const res = await get(base, "/api/state");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"genuine"|"behavior"|privateSeed|"cash"/);
    expect(text).not.toContain(String(kernel.config.privateSeed));
    const state = JSON.parse(text);
    expect(state.businesses).toHaveLength(39);
    expect(state.citizens).toHaveLength(1054);
    expect(state.weather.maxF).toBeTypeOf("number");
    const citizen = await get(base, "/api/citizen/c-0001");
    expect(citizen.status).toBe(200);
    expect((await citizen.json()).id).toBe("c-0001");
    expect((await get(base, "/api/citizen/nobody")).status).toBe(404);
  });

  it("lets the owner see the portal and answer asks; Tico tokens cannot", async () => {
    const { kernel, base } = await start();
    kernel.stepMinutes(600);
    const asked = await call(base, CAFE_TICO, "ask_owner", { topic: "credit_draw", question: "Draw $3,000 for a new espresso machine?", amount: 3000 });
    expect(asked.isError).toBe(false);
    const askId = asked.payload.result.createdId as string;
    expect(kernel.state.asks.find((a) => a.id === askId)!.status).toBe("pending");
    expect((await get(base, "/api/my-business", CAFE_TICO)).status).toBe(401);
    const portal = await get(base, "/api/my-business", CAFE_OWNER);
    expect(portal.status).toBe(200);
    const portalText = await portal.text();
    expect(portalText).not.toMatch(/"genuine"|"behavior"|privateSeed/);
    expect(JSON.parse(portalText).pendingAsks.map((a: { id: string }) => a.id)).toContain(askId);
    expect((await post(base, "/api/owner-reply", CAFE_OWNER, { askId, decision: "maybe" })).status).toBe(400);
    const reply = await post(base, "/api/owner-reply", CAFE_OWNER, { askId, decision: "caution", note: "Half now." });
    expect(reply.status).toBe(200);
    expect(kernel.state.asks.find((a) => a.id === askId)!.decision).toBe("caution");
    expect((await post(base, "/api/owner-reply", CAFE_OWNER, { askId, decision: "approve" })).status).toBe(409);
  });

  it("advances the clock only with the admin token and waits on the turn barrier", async () => {
    const { kernel, base } = await start(undefined, true);
    expect((await post(base, "/api/tick", CAFE_TICO, { minutes: 5 })).status).toBe(401);
    const first = await post(base, "/api/tick", ADMIN, { minutes: 30, waitForBarrier: true, timeoutMs: 50 });
    expect(first.status).toBe(200);
    expect((await first.json()).timedOut).toEqual(["1917-lumber-company", "cheyenne-cafe"]);
    expect(kernel.state.minute).toBe(30);
    expect((await call(base, CAFE_TICO, "end_turn", {})).isError).toBe(true);
    expect((await call(base, CAFE_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
    expect((await call(base, LUMBER_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
    const second = await post(base, "/api/tick", ADMIN, { days: 1, waitForBarrier: true });
    expect((await second.json()).timedOut).toEqual([]);
    expect(kernel.state.day).toBe(1);
    const stats = await get(base, "/api/admin/stats", ADMIN);
    expect((await stats.json()).mcpBusinesses).toEqual(["1917-lumber-company", "cheyenne-cafe"]);
  });

  it("rejects short or shared tokens and unknown businesses", () => {
    const kernel = new JosephTownKernel({ seed: 1 });
    expect(() => createTownHttpServer({ kernel, tokens: new Map([["short", "cheyenne-cafe"]]) })).toThrow(/at least/);
    expect(() => createTownHttpServer({ kernel, tokens: new Map([[CAFE_TICO, "nope"]]) })).toThrow(/unknown business/);
    expect(() => createTownHttpServer({ kernel, tokens: new Map([[CAFE_TICO, "cheyenne-cafe"]]), ownerTokens: new Map([[CAFE_TICO, "cheyenne-cafe"]]) })).toThrow(/differ/);
  });
});
