import { request as requestHttp } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function start(kernel = new JosephTownKernel({ seed: 3, privateSeed: 918_273_645, humanOwner: true }), turnBarrier = false, maxBodyBytes?: number, webDir?: string) {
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
    webDir,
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
  it("authenticates organization activity, clips private text and bounds both feed views", async () => {
    const { kernel, base } = await start();
    const path = "/api/org-activity";
    const activity = {
      role: "controller", model: "openrouter/free", toolsCalled: ["list_bills", "dispute_bill"], latencyMs: 73,
      summary: `Cash on hand is $913,745.33. ${CAFE_TICO}`,
      handoff: `Finance handoff: keep $913,745.33 private. ${ADMIN} Bearer fourth-business-secret sk-or-v1-my-secret ${"x".repeat(700)}`,
    };
    expect((await post(base, path, "", activity)).status).toBe(401);
    expect((await post(base, path, CAFE_OWNER, activity)).status).toBe(401);
    expect((await post(base, path, CAFE_TICO, { ...activity, businessId: "1917-lumber-company" })).status).toBe(403);
    expect((await post(base, path, ADMIN, activity)).status).toBe(400);
    expect((await post(base, path, CAFE_TICO, { ...activity, role: CAFE_TICO })).status).toBe(400);
    expect((await post(base, path, CAFE_TICO, { ...activity, toolsCalled: ["cash $913,745.33"] })).status).toBe(400);
    expect((await post(base, path, CAFE_TICO, { ...activity, absoluteMinute: kernel.now + 1 })).status).toBe(409);
    expect((await post(base, path, CAFE_TICO, { ...activity, handoff: "a".repeat(5000) })).status).toBe(413);
    for (let i = 0; i < 35; i++) expect((await post(base, path, CAFE_TICO, activity)).status).toBe(201);
    let publicText = await (await get(base, "/api/state")).text();
    expect(JSON.parse(publicText).orgActivity).toHaveLength(30);
    expect(JSON.parse(publicText).orgActivity.at(-1).id).toBe(6);
    const others = kernel.state.businesses.filter(({ id }) => id !== "cheyenne-cafe").slice(0, 4);
    for (const business of others) {
      for (let i = 0; i < 19; i++) expect((await post(base, path, ADMIN, {
        ...activity, businessId: business.id, model: "$913,745.33 private-model",
      })).status).toBe(201);
    }
    publicText = await (await get(base, "/api/state")).text();
    const feed = JSON.parse(publicText).orgActivity;
    expect(feed).toHaveLength(100);
    expect(feed[0]).toEqual({
      id: 111, businessId: others.at(-1)!.id, businessName: others.at(-1)!.name, role: "controller", model: "custom-model",
      summary: "Disputed an invoice", day: 0, toolsCalled: ["list_bills", "dispute_bill"], latencyMs: 73,
    });
    expect(publicText).not.toMatch(/913,745\.33|fourth-business-secret|sk-or-v1-my-secret|handoff|"cash"/i);
    const privateText = await (await get(base, "/api/my-business", CAFE_OWNER)).text();
    const owner = JSON.parse(privateText).orgActivity;
    expect(owner).toHaveLength(30);
    expect(owner.every((row: { businessId: string }) => row.businessId === "cheyenne-cafe")).toBe(true);
    expect(owner[0].handoff).toHaveLength(600);
    expect(owner[0].handoff).toContain("$913,745.33");
    for (const secret of [ADMIN, CAFE_TICO, "fourth-business-secret", "sk-or-v1-my-secret"]) {
      expect(publicText).not.toContain(secret);
      expect(privateText).not.toContain(secret);
    }
  });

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

describe("Joseph PR 12 HTTP contracts", () => {
  it("negotiates all three revisions and exposes the absolute clock throughout the barrier", async () => {
    const { kernel, base } = await start(undefined, true);
    for (const protocolVersion of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
      const res = await rpcRaw(base, CAFE_TICO, "initialize", { protocolVersion });
      expect(res.body.result.protocolVersion).toBe(protocolVersion);
    }
    kernel.stepMinutes(1445);
    const status = await call(base, CAFE_TICO, "get_town_status");
    const minute = status.payload.result.absoluteMinute;
    expect(minute).toBe(1445);
    expect(await (await get(base, "/health")).json()).toMatchObject({ day: 1, minute: 5, absoluteMinute: minute });
    expect((await call(base, CAFE_TICO, "end_turn", { minute })).isError).toBe(false);
    const pending = await post(base, "/api/tick", ADMIN, { minutes: 15, waitForBarrier: true, timeoutMs: 10, expectedAbsoluteMinute: minute, requireAllTurns: true });
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ absoluteMinute: minute, timedOut: ["1917-lumber-company"] });
    expect((await call(base, LUMBER_TICO, "end_turn", { minute })).isError).toBe(false);
    const advanced = await post(base, "/api/tick", ADMIN, { minutes: 15, waitForBarrier: true, expectedAbsoluteMinute: minute, requireAllTurns: true });
    expect(await advanced.json()).toMatchObject({ absoluteMinute: minute + 15, timedOut: [] });
    expect((await post(base, "/api/tick", ADMIN, { minutes: 15, expectedAbsoluteMinute: minute })).status).toBe(409);
    const repayment = await post(base, "/api/my-business/action", CAFE_OWNER, { action: { type: "repay_credit", amount: 250_001 } });
    expect(repayment.status).toBe(400);
    expect(await repayment.json()).toMatchObject({ error: expect.stringContaining("250000") });
  });

  it("serves and caches built files within the real web root and reserves API routes", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "joseph-web-"));
    const web = join(fixture, "web");
    try {
      mkdirSync(join(web, "assets"), { recursive: true });
      writeFileSync(join(web, "index.html"), "<title>Joseph</title>");
      writeFileSync(join(web, "assets", "town-abcd.js"), "export {};");
      for (const prefix of ["api", "mcp", "health"]) {
        mkdirSync(join(web, prefix));
        writeFileSync(join(web, prefix, "reserved"), "reserved");
      }
      writeFileSync(join(fixture, "private.txt"), "fixture outside the web root");
      symlinkSync(join(fixture, "private.txt"), join(web, "assets", "outside.txt"));
      const { base } = await start(undefined, false, undefined, web);
      const page = await get(base, "/?live=1");
      expect(page.headers.get("content-type")).toMatch(/^text\/html/);
      expect(page.headers.get("cache-control")).toBe("no-cache");
      expect(await page.text()).toBe("<title>Joseph</title>");
      const head = await fetch(`${base}/assets/town-abcd.js`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toMatch(/javascript/);
      expect(head.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(head.headers.get("content-length")).toBe("10");
      expect(await head.text()).toBe("");
      expect(await (await get(base, "/assets/town-abcd.js")).text()).toBe("export {};");
      for (const path of ["/assets/outside.txt", "/private.txt", "/api/reserved", "/%61pi/reserved", "/mcp/reserved", "/health/reserved", `/${"a".repeat(300)}`]) {
        expect((await get(base, path)).status, path).toBe(404);
      }
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = requestHttp(base, { path: "/assets/%2E%2E/%2E%2E/private.txt" }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(404);
      expect(await (await get(base, "/health")).json()).toMatchObject({ town: "joseph-or" });
      expect((await get(base, "/mcp")).status).toBe(405);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("documents every advertised Joseph tool", () => {
    const page = readFileSync(new URL("../../../../examples/tico-town-company/integrations/tico-town-joseph.md", import.meta.url), "utf8");
    expect(TOWN_MCP_TOOLS).toHaveLength(35);
    for (const tool of TOWN_MCP_TOOLS) expect(page).toContain(`| \`${tool.name}\` |`);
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

async function launchJoseph(args: string[]) {
  const child = spawn(process.execPath, [HTTP_CLI, "--town", "joseph-or", "--port", "0", ...args]);
  let stderr = "";
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const base = await new Promise<string>((resolve, reject) => {
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      const url = /on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(stderr);
      if (url) resolve(url[1]!);
    });
    void closed.then((code) => reject(new Error(`Joseph CLI exited with ${code}: ${stderr}`)), reject);
  });
  return {
    base,
    get stderr() { return stderr; },
    stop() {
      child.kill("SIGTERM");
      return closed;
    },
  };
}

it.each([
  { directory: "root", entry: "symlink" },
  { directory: "tico", entry: "symlink" },
  { directory: "owners", entry: "symlink" },
  { directory: "owners", entry: "file" },
])("refuses a $entry at the $directory token directory", async ({ directory, entry }) => {
  const fixture = mkdtempSync(join(tmpdir(), "joseph-token-dirs-"));
  const target = join(fixture, "target");
  const tokenDir = join(fixture, "split");
  try {
    mkdirSync(target);
    if (directory !== "root") mkdirSync(tokenDir);
    const destination = directory === "root" ? tokenDir : join(tokenDir, directory);
    if (entry === "symlink") symlinkSync(target, destination, "dir");
    else writeFileSync(destination, "fixture");
    await expect(launchJoseph(["--mcp-businesses", "cheyenne-cafe", "--tokens-dir", `${tokenDir}/`]).then(async (child) => {
      await child.stop();
    })).rejects.toThrow(/Cannot write --tokens-dir:.*real directory/);
    expect(readdirSync(target)).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("exports isolated 0600 files, checkpoints, resumes, and saves the completed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "joseph-cli-"));
  const tokensDir = join(dir, "split");
  const adminPath = join(tokensDir, "admin.token");
  const replay = join(dir, "run.json");
  let child: Awaited<ReturnType<typeof launchJoseph>> | undefined;
  try {
    const directories = [tokensDir, join(tokensDir, "tico"), join(tokensDir, "owners")];
    for (const directory of directories) {
      mkdirSync(directory);
      chmodSync(directory, 0o755);
    }
    writeFileSync(adminPath, "old data", { mode: 0o644 });
    child = await launchJoseph(["--mcp-businesses", "cheyenne-cafe,1917-lumber-company", "--tokens-dir", tokensDir, "--replay-out", replay, "--checkpoint-days", "1"]);
    for (const directory of directories) expect(statSync(directory).mode & 0o777).toBe(0o700);
    const files = [adminPath, ...["cheyenne-cafe", "1917-lumber-company"].flatMap((id) => [join(tokensDir, "tico", `${id}.token`), join(tokensDir, "owners", `${id}.owner.token`)])];
    const credentials = files.map((file) => {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      return readFileSync(file, "utf8").trim();
    });
    expect(new Set(credentials).size).toBe(files.length);
    for (const token of credentials) expect(child.stderr).not.toContain(token);
    expect((await call(child.base, credentials[1]!, "get_my_business")).payload.result.id).toBe("cheyenne-cafe");
    const advance = await post(child.base, "/api/tick", credentials[0]!, { days: 1 });
    expect((await advance.json()).absoluteMinute).toBe(1440);
    expect(JSON.parse(readFileSync(replay, "utf8")).finalDay).toBe(1);
    expect((await call(child.base, credentials[1]!, "set_business_pricing", { priceIndex: 1.15, rationale: "Cover the rush." })).isError).toBe(false);
    expect(await child.stop()).toBe(0);
    const before = JSON.parse(readFileSync(replay, "utf8"));
    child = await launchJoseph(["--replay-in", replay, "--replay-out", replay, "--tokens-dir", tokensDir]);
    const owner = readFileSync(files[2]!, "utf8").trim();
    expect(await (await get(child.base, "/health")).json()).toMatchObject({ absoluteMinute: 1440 });
    expect((await (await get(child.base, "/api/my-business", owner)).json()).priceIndex).toBe(1.15);
    const finish = await post(child.base, "/api/tick", readFileSync(adminPath, "utf8").trim(), { days: 1461 });
    expect(await finish.json()).toMatchObject({ finished: true });
    const final = JSON.parse(readFileSync(replay, "utf8"));
    expect(final.finalDay).toBe(1461);
    expect(final.timeline.slice(0, before.timeline.length)).toEqual(before.timeline);
  } finally {
    if (child) await child.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

describe("Joseph owner organization actions", () => {
  it("serves scoped catalog, customer, staffing, and local supply actions through the owner portal", async () => {
    const { base, kernel } = await start();
    const b = kernel.business("cheyenne-cafe")!;
    const person = kernel.population.citizens[b.employees.find((e) => e.citizen >= 0 && !e.owner)!.citizen]!;
    b.customerThreads.push({ id: "customer-54321", kind: "complaint", status: "open", citizenId: person.id, customerName: person.name, message: "I couldn't get breakfast.", maxRefund: 10, createdDay: 0, expiresDay: 3 });
    const act = (token: string, action: unknown) => post(base, "/api/my-business/action", token, { action });
    const portal = await (await get(base, "/api/my-business", CAFE_OWNER)).json();
    expect(portal).toMatchObject({ skus: expect.any(Array), customerThreads: [expect.objectContaining({ id: "customer-54321" })], hrRequests: expect.any(Array), localApplicants: expect.any(Array) });
    const price = await act(CAFE_OWNER, { type: "set_sku_price", sku: "house_coffee", price: 6, rationale: "Match the new menu." });
    expect(price.status).toBe(200);
    expect((await price.json()).portal.skus).toContainEqual(expect.objectContaining({ sku: "house_coffee", price: 6 }));
    expect(kernel.getTimeline().at(-1)).toMatchObject({ byOwner: true, rationale: "Match the new menu." });
    expect((await act(CAFE_OWNER, { type: "run_promotion", sku: "baked_pastry", days: 2, discountPct: 10 })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "order_sku_stock", sku: "baked_pastry", units: 5 })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "manage_staff", action: "give_raise", citizenId: person.id, amount: 1 })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "list_staff" })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "list_local_suppliers" })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "place_local_order", sellerBusinessId: "mt-joseph-family-foods", sku: "fresh_produce", units: 2 })).status).toBe(200);
    expect((await act(CAFE_OWNER, { type: "send_business_message", toBusinessId: "1917-lumber-company", subject: "Project", body: "Could we get a quote for paint?" })).status).toBe(200);
    const t = { type: "reply_customer_thread", threadId: "customer-54321", resolution: "apologize", message: "We are sorry you missed breakfast." };
    expect((await act(LUMBER_OWNER, t)).status).toBe(400);
    expect((await act(CAFE_TICO, t)).status).toBe(401);
    expect((await act(CAFE_OWNER, { ...t, constructor: "wrong field" })).status).toBe(400);
    expect((await act(CAFE_OWNER, t)).status).toBe(200);
    expect((await (await act(CAFE_OWNER, { type: "list_customer_threads", status: "resolved", limit: 1 })).json()).result.threads).toMatchObject([{ id: "customer-54321", status: "resolved" }]);
    const inbox = await call(base, LUMBER_TICO, "get_inbox");
    expect(inbox.payload.result.notices).toContainEqual(expect.objectContaining({ kind: "business_message", ref: "cheyenne-cafe" }));
    expect((await call(base, LUMBER_TICO, "list_customer_threads", { status: "all" })).payload.result.threads).toEqual([]);
  });
});

it("warms the Joseph CLI with its scripted baseline before handing off on day 195", async () => {
  const dir = mkdtempSync(join(tmpdir(), "joseph-start-day-"));
  const replay = join(dir, "replay.json");
  const child = await launchJoseph([
    "--seed", "7", "--private-seed", "7", "--start-day", "195", "--mcp-businesses", "cheyenne-cafe",
    "--admin-token", ADMIN, "--tokens-dir", join(dir, "split"), "--replay-out", replay,
  ]);
  try {
    expect(await (await get(child.base, "/health")).json()).toMatchObject({ day: 195, absoluteMinute: 195 * 1440 });
    const expected = new JosephTownKernel({ seed: 7, privateSeed: 7 });
    expected.runDays(195);
    const stats = await (await get(child.base, "/api/admin/stats", ADMIN)).json();
    expect(stats.businesses).toContainEqual(expect.objectContaining({
      id: "cheyenne-cafe", controller: "mcp", cash: expected.business("cheyenne-cafe")!.cash,
    }));
    expect(await child.stop()).toBe(0);
    const log = JSON.parse(readFileSync(replay, "utf8"));
    expect(log.timeline.at(-1)).toEqual({ t: "controller", minute: 195 * 1440, controller: "mcp", businessId: "cheyenne-cafe" });
    expect(JosephTownKernel.replay(log).state.day).toBe(195);
  } finally {
    await child.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);

it.each(["0", "195"])("rejects explicit --start-day %s with --replay-in before reading the replay", async (day) => {
  await expect(launchJoseph(["--start-day", day, "--replay-in", "/path/does/not/exist"])).rejects
    .toThrow(/Joseph CLI exited with 2: --start-day cannot be combined with --replay-in/);
});

it("validates org chart and reports scoped metrics only through admin stats", async () => {
  const { base } = await start();
  const body = { role: "owner-cash", model: "openrouter/free", toolsCalled: ["pay_bill"], latencyMs: 200 };
  expect((await post(base, "/api/org-activity", CAFE_TICO, { ...body, orgChart: "unknown" })).status).toBe(400);
  expect((await post(base, "/api/org-activity", CAFE_TICO, { ...body, orgChart: ["ownership-domains"] })).status).toBe(400);
  expect((await post(base, "/api/org-activity", CAFE_TICO, { ...body, telemetry: { mutationCalls: -1 } })).status).toBe(400);
  expect((await post(base, "/api/org-activity", CAFE_TICO, {
    ...body, orgChart: "ownership-domains", telemetry: { mutationCalls: 1, rejectedToolCalls: 2, duplicateActions: 0, handoffsShared: 1, briefingReads: 5, costUsd: 0 },
  })).status).toBe(201);
  expect((await get(base, "/api/admin/stats", CAFE_TICO)).status).toBe(401);
  expect(await (await get(base, "/api/admin/stats", ADMIN)).json()).toMatchObject({
    businesses: expect.arrayContaining([expect.objectContaining({ id: "cheyenne-cafe", org: "ownership-domains", mutationCalls: 1, rejectedToolCalls: 2 })]),
  });
  const feed = await (await get(base, "/api/state")).json();
  expect(feed.orgActivity[0]).toMatchObject({ orgChart: "ownership-domains", role: "owner-cash" });
  expect(feed.orgActivity[0]).not.toHaveProperty("telemetry");
});

it("supports event-driven stopOnInterrupts fast-forward ticks and admin compute-cost P&L billing", async () => {
  const { base, kernel } = await start();
  const cashBefore = kernel.business("cheyenne-cafe")!.cash;
  expect((await post(base, "/api/admin/charge-compute", CAFE_TICO, { businessId: "cheyenne-cafe", amountUsd: 12.5 })).status).toBe(401);
  const chargeRes = await post(base, "/api/admin/charge-compute", ADMIN, { businessId: "cheyenne-cafe", amountUsd: 12.5, memo: "Test LLM bill" });
  expect(chargeRes.status).toBe(200);
  expect(kernel.business("cheyenne-cafe")!.cash).toBeCloseTo(cashBefore - 12.5, 2);

  const tickRes = await post(base, "/api/tick", ADMIN, { days: 14, stopOnInterrupts: true, watchBusinessIds: ["cheyenne-cafe"] });
  expect(tickRes.status).toBe(200);
  const tickBody = await tickRes.json();
  expect(tickBody.daysAdvanced).toBeGreaterThanOrEqual(1);
  expect(tickBody.daysAdvanced).toBeLessThanOrEqual(14);
  expect(Array.isArray(tickBody.wokenBusinessIds)).toBe(true);
  expect((tickBody.wokenBusinessIds as string[]).every((id) => id === "cheyenne-cafe")).toBe(true);
});

it("serves GET /api/sim-clock and POST /api/quiescence with scoped auth", async () => {
  const { base, kernel } = await start(undefined, true);
  expect((await get(base, "/api/sim-clock")).status).toBe(401);
  expect((await post(base, "/api/quiescence", "", { idle: true })).status).toBe(401);

  const adminClock = await (await get(base, "/api/sim-clock", ADMIN)).json();
  expect(adminClock).toMatchObject({
    absoluteMinute: kernel.now,
    day: kernel.state.day,
    minute: kernel.state.minute,
    date: kernel.date,
    finished: false,
    nextEventMinute: kernel.nextEventMinute(),
    turnBarrier: true,
    pendingAsks: 0,
    quiescence: { reported: false, allIdle: false, busyBusinessIds: [] },
  });
  expect(adminClock.waitingOn).toEqual(["1917-lumber-company", "cheyenne-cafe"]);

  // Tenant tokens see only their own waiting/quiescence status and cannot report for another org.
  expect((await post(base, "/api/quiescence", CAFE_TICO, { idle: false, businessId: "1917-lumber-company" })).status).toBe(403);
  expect((await post(base, "/api/quiescence", CAFE_TICO, { idle: "yes" })).status).toBe(400);
  expect((await post(base, "/api/quiescence", ADMIN, { idle: true })).status).toBe(400);
  expect((await post(base, "/api/quiescence", CAFE_TICO, { idle: false })).status).toBe(200);
  expect((await post(base, "/api/quiescence", LUMBER_TICO, { idle: true })).status).toBe(200);

  const cafeClock = await (await get(base, "/api/sim-clock", CAFE_TICO)).json();
  expect(cafeClock.waitingOn).toEqual(["cheyenne-cafe"]);
  expect(cafeClock.quiescence).toEqual({ reported: true, allIdle: false, busyBusinessIds: ["cheyenne-cafe"] });

  const adminClockBusy = await (await get(base, "/api/sim-clock", ADMIN)).json();
  expect(adminClockBusy.quiescence).toEqual({ reported: true, allIdle: false, busyBusinessIds: ["cheyenne-cafe"] });

  // End turns for both orgs and mark cafe idle -> allIdle becomes true.
  expect((await call(base, CAFE_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
  expect((await call(base, LUMBER_TICO, "end_turn", { minute: kernel.now })).isError).toBe(false);
  const idleRes = await (await post(base, "/api/quiescence", CAFE_TICO, { idle: true })).json();
  expect(idleRes).toMatchObject({ ok: true, businessId: "cheyenne-cafe", idle: true, allIdle: true, busyBusinessIds: [] });
  const adminClockIdle = await (await get(base, "/api/sim-clock", ADMIN)).json();
  expect(adminClockIdle.quiescence).toEqual({ reported: true, allIdle: true, busyBusinessIds: [] });

  // Owner token can read its scoped sim-clock but cannot mutate quiescence.
  expect((await get(base, "/api/sim-clock", CAFE_OWNER)).status).toBe(200);
  expect((await post(base, "/api/quiescence", CAFE_OWNER, { idle: true })).status).toBe(401);
});
