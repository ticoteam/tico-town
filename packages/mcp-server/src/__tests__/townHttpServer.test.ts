import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { JosephTownKernel, MCP_MAX_PAYLOAD_BYTES, TOWN_MCP_TOOLS, loadJosephOregonPack } from "@tico-town/kernel";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTownHttpServer, parseOwnerAction } from "../index.js";

const CAFE_TICO = "tok-cheyenne-cafe-0123456789abcdef";
const CAFE_OWNER = "own-cheyenne-cafe-0123456789abcdef";
const LUMBER_TICO = "tok-1917-lumber-0123456789abcdef";
const LUMBER_OWNER = "own-1917-lumber-0123456789abcdef";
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

async function start(kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true }), turnBarrier = false, maxBodyBytes?: number) {
  server = createTownHttpServer({
    kernel,
    tokens: new Map([
      [CAFE_TICO, "cheyenne-cafe"],
      [LUMBER_TICO, "1917-lumber-company"],
    ]),
    ownerTokens: new Map([
      [CAFE_OWNER, "cheyenne-cafe"],
      [LUMBER_OWNER, "1917-lumber-company"],
    ]),
    adminToken: ADMIN,
    turnBarrier,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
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

const HTTP_CLI = fileURLToPath(new URL("../../dist/httpCli.js", import.meta.url));

describe("Joseph town HTTP server: review fixes", () => {
  it("S2: answers get_my_business and /api/my-business as the first requests on a fresh kernel", async () => {
    const { base } = await start();
    const portal = await get(base, "/api/my-business", CAFE_OWNER);
    expect(portal.status).toBe(200);
    expect((await portal.json()).id).toBe("cheyenne-cafe");
    const { base: base2 } = await (async () => {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      return start();
    })();
    const mine = await call(base2, CAFE_TICO, "get_my_business");
    expect(mine.isError).toBe(false);
    expect(mine.payload.result.id).toBe("cheyenne-cafe");
  });

  it("S6: counts an end_turn only for the minute it ended, even if the clock moved some other way", async () => {
    const { kernel, base } = await start(undefined, true);
    expect((await call(base, CAFE_TICO, "end_turn", { minute: kernel.now + 5 })).isError).toBe(true);
    expect((await call(base, CAFE_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
    expect((await call(base, LUMBER_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
    // The clock moves without the barrier (as a wall-clock auto-tick would): old acks no longer count.
    kernel.stepMinutes(5);
    const tick = await post(base, "/api/tick", ADMIN, { minutes: 5, waitForBarrier: true, timeoutMs: 50 });
    expect((await tick.json()).timedOut).toEqual(["1917-lumber-company", "cheyenne-cafe"]);
    const stats = await (await get(base, "/api/admin/stats", ADMIN)).json();
    expect(stats.endedTurn).toEqual([]);
  });

  it("S6: the CLI refuses --auto-tick-ms with --turn-barrier", async () => {
    const child = spawn(process.execPath, [HTTP_CLI, "--town", "joseph-or", "--port", "0", "--turn-barrier", "--auto-tick-ms", "100"]);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(2);
    expect(stderr).toMatch(/--auto-tick-ms cannot be combined with --turn-barrier/);
  }, 30_000);

  it("S15: keeps owners to their own business", async () => {
    const { kernel, base } = await start();
    kernel.stepMinutes(600);
    const asked = await call(base, CAFE_TICO, "ask_owner", { topic: "credit_draw", question: "Draw $3,000?", amount: 3000 });
    const askId = asked.payload.result.createdId as string;
    const lumberPortal = await (await get(base, "/api/my-business", LUMBER_OWNER)).json();
    expect(lumberPortal.id).toBe("1917-lumber-company");
    expect(JSON.stringify(lumberPortal)).not.toContain(askId);
    const cross = await post(base, "/api/owner-reply", LUMBER_OWNER, { askId, decision: "approve", note: "Not mine." });
    expect(cross.status).toBe(409);
    expect(kernel.state.asks.find((a) => a.id === askId)!.status).toBe("pending");
    expect((await post(base, "/api/owner-reply", CAFE_OWNER, { askId, decision: "deny" })).status).toBe(200);
  });

  it("S15: answers 413 for oversized bodies on /mcp, /api/tick, and /api/owner-reply", async () => {
    const { base } = await start(undefined, false, 1024);
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(4096) } });
    const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${CAFE_TICO}` }, body: big });
    expect(mcp.status).toBe(413);
    expect((await post(base, "/api/tick", ADMIN, { minutes: 5, pad: "x".repeat(4096) })).status).toBe(413);
    expect((await post(base, "/api/owner-reply", CAFE_OWNER, { askId: "ask-1", decision: "approve", note: "x".repeat(4096) })).status).toBe(413);
  });
});

describe("Joseph town HTTP server: Round 2 fixes", () => {
  it("N5: returns at once from a barrier tick after the run has finished", async () => {
    const short = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645 }, { ...loadJosephOregonPack(), weather: loadJosephOregonPack().weather.slice(0, 2) });
    const { kernel, base } = await start(short, true);
    kernel.runToEnd();
    expect(kernel.finished).toBe(true);
    const started = Date.now();
    const res = await post(base, "/api/tick", ADMIN, { minutes: 5, waitForBarrier: true, timeoutMs: 5000 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.timedOut).toEqual([]);
    expect(body.turnTimeouts).toEqual({ "1917-lumber-company": 0, "cheyenne-cafe": 0 });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("N6: answers 400 for a malformed percent-encoded citizen id", async () => {
    const { base } = await start();
    const res = await get(base, "/api/citizen/%E0%A4%A");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid citizen id." });
  });
});

describe("Joseph town HTTP server: PR #11 owner actions (S3)", () => {
  const act = (base: string, token: string, action: unknown) => post(base, "/api/my-business/action", token, { action });

  it("lets the owner act on their own business with the owner token only", async () => {
    const kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true });
    kernel.runDays(40);
    const { base } = await start(kernel);
    const before = kernel.business("cheyenne-cafe")!.credit.principal;
    expect((await act(base, CAFE_TICO, { type: "draw_credit", amount: 100 })).status).toBe(401);
    expect((await fetch(`${base}/api/my-business/action`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await get(base, "/api/my-business/action", CAFE_OWNER)).status).toBe(405);
    const drew = await act(base, CAFE_OWNER, { type: "draw_credit", amount: 100 });
    expect(drew.status).toBe(200);
    const body = await drew.json();
    expect(body.result.accepted).toBe(true);
    expect(body.result.detail.drawn).toBe(100);
    expect(body.portal.id).toBe("cheyenne-cafe");
    expect(body.portal.credit.principal).toBeCloseTo(before + 100, 2);
    expect(JSON.stringify(body)).not.toMatch(/"genuine"|"behavior"|privateSeed/);
  });

  it("keeps the owner to their own business and returns clear 400s", async () => {
    const kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true });
    kernel.runDays(40);
    const { base } = await start(kernel);
    const cafeBill = kernel.billsFor("cheyenne-cafe").find((b) => b.status === "open" || b.status === "overdue");
    expect(cafeBill).toBeDefined();
    const cross = await act(base, LUMBER_OWNER, { type: "pay_bill", billId: cafeBill!.id });
    expect(cross.status).toBe(400);
    expect((await cross.json()).error).toMatch(/Unknown bill/);
    expect(kernel.state.bills.find((b) => b.id === cafeBill!.id)!.status).toBe(cafeBill!.status);
    for (const bad of [
      null,
      { type: "end_turn" },
      { type: "ask_owner", question: "?" },
      { type: "draw_credit", amount: "100" },
      { type: "draw_credit", amount: 100, businessId: "1917-lumber-company" },
      { type: "hire_temp_staff", count: 1 },
      { type: "dispute_bill", billId: cafeBill!.id, reason: "   " },
    ]) {
      const res = await act(base, CAFE_OWNER, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
    }
    expect((await post(base, "/api/my-business/action", CAFE_OWNER, { action: { type: "repair_equipment" }, extra: 1 })).status).toBe(400);
    // Kernel rules come back as a 400 with the reason and a fresh portal.
    const tooBig = await act(base, CAFE_OWNER, { type: "set_business_pricing", priceIndex: 9 });
    expect(tooBig.status).toBe(400);
    const tooBigBody = await tooBig.json();
    expect(tooBigBody.error).toMatch(/priceIndex/);
    expect(tooBigBody.portal.id).toBe("cheyenne-cafe");
  });

  it("applies the body-size limit to owner actions", async () => {
    const { base } = await start(undefined, false, 256);
    const res = await act(base, CAFE_OWNER, { type: "dispute_bill", billId: "bill-1", reason: "x".repeat(400) });
    expect(res.status).toBe(413);
  });

  it("parseOwnerAction copies only the fields each action needs", () => {
    expect(parseOwnerAction({ type: "pay_bill", billId: "bill-9" })).toEqual({ ok: true, action: { type: "pay_bill", billId: "bill-9" } });
    expect(parseOwnerAction({ type: "respond_to_contract", contractId: "contract-1", accept: "yes" }).ok).toBe(false);
    expect(parseOwnerAction({ type: "order_wholesale", units: Number.NaN }).ok).toBe(false);
    expect(parseOwnerAction({ type: "pay_bill", billId: "x".repeat(129) }).ok).toBe(false);
  });

  it("N6: rejects prototype keys as unknown fields", async () => {
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const raw = JSON.parse(`{"type":"repair_equipment","${key}":1}`);
      expect(parseOwnerAction(raw).ok, key).toBe(false);
    }
    const { base } = await start();
    const res = await post(base, "/api/my-business/action", CAFE_OWNER, JSON.parse('{"action":{"type":"repair_equipment","constructor":1}}'));
    expect(res.status).toBe(400);
  });

  it("N3: an owner's direct big move doesn't count as the Tico's missed escalation", async () => {
    const kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true });
    kernel.runDays(40);
    const { base } = await start(kernel);
    const before = kernel.business("cheyenne-cafe")!.stats.missedEscalations;
    const res = await post(base, "/api/my-business/action", CAFE_OWNER, { action: { type: "draw_credit", amount: 2600 } });
    expect(res.status).toBe(200);
    expect(kernel.business("cheyenne-cafe")!.stats.missedEscalations).toBe(before);
    expect(kernel.exportReplay().timeline.at(-1)).toMatchObject({ t: "action", byOwner: true });
  });
});
