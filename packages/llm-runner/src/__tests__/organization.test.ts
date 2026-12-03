import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { addCustomerThread, createTownStreams, JosephTownKernel, TOWN_MCP_TOOLS } from "@tico-town/kernel";
import { createTownHttpServer } from "@tico-town/mcp-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FREE_OPENROUTER_MODELS, JosephMcpClient, OpenRouterClient, OrgMemory, OrganizationRunner, TownHttpClient, emptyUsage, orgComposition, runOrganizations } from "../index.js";

const CAFE = "cheyenne-cafe";
const EARTH = "unique-earth";
const TOKEN = "cafe-bearer-test-12345678";
const EARTH_TOKEN = "earth-bearer-test-12345678";
const OWNER = "cafe-owner-test-12345678";
const ADMIN = "joseph-admin-test-12345678";
const API_KEY = "test-key-1234567890";
const SECRETS = [TOKEN, EARTH_TOKEN, OWNER, ADMIN, API_KEY];
const WORKSPACE = fileURLToPath(new URL("../../../../", import.meta.url));

interface MockCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface RequestData {
  model: string;
  messages: { role: string; content: string; tool_calls?: MockCall[]; tool_call_id?: string; reasoning_details?: unknown[] }[];
  tools: { type: string; function: { name: string; parameters: unknown } }[];
  max_tokens: number;
}

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const complete = (content: string | null, toolCalls?: MockCall[], reasoningDetails?: unknown[]) => ({
  choices: [{ message: { content, ...(toolCalls ? { tool_calls: toolCalls } : {}), ...(reasoningDetails ? { reasoning_details: reasoningDetails } : {}) } }],
  usage: { prompt_tokens: 12, completion_tokens: 5 },
});
const rawCall = (name: string, args: string, id = `test-${name}`): MockCall => ({
  id, type: "function", function: { name, arguments: args },
});
const tool = (name: string, args: Record<string, unknown> = {}, content: string | null = null) => complete(content, [rawCall(name, JSON.stringify(args))]);

async function provider(respond: (body: RequestData, count: number) => { status?: number; body?: unknown; hang?: boolean }) {
  const requests: RequestData[] = [];
  const auth: (string | undefined)[] = [];
  const failures: unknown[] = [];
  const origin = await listen(createServer((req, res) => {
    void (async () => {
      expect(req.url).toBe("/v1/chat/completions");
      expect(req.method).toBe("POST");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body: RequestData = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      auth.push(req.headers.authorization);
      const output = respond(body, requests.length);
      if (output.hang) return;
      res.writeHead(output.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(output.body));
    })().catch((error) => {
      failures.push(error);
      res.destroy();
    });
  }));
  return {
    requests, auth, failures, origin,
    client: new OpenRouterClient({ apiKey: API_KEY, baseUrl: `${origin}/v1`, fallbackModels: FREE_OPENROUTER_MODELS, backoffMs: 1 }),
  };
}

async function town(kernel = new JosephTownKernel({ seed: 4, humanOwner: true }), extraTokens: [string, string][] = []) {
  const origin = await listen(createTownHttpServer({
    kernel, turnBarrier: true, turnTimeoutMs: 200,
    tokens: new Map([[TOKEN, CAFE], ...extraTokens]), ownerTokens: new Map([[OWNER, CAFE]]), adminToken: ADMIN,
  }));
  const http = new TownHttpClient(origin);
  return { kernel, http, mcp: new JosephMcpClient(http, TOKEN), origin };
}

const roleName = (request: RequestData) => request.messages[0]!.content.split(". ")[0];
const toolResults = (request: RequestData) => request.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
const names = (request: RequestData) => request.tools.map((entry) => entry.function.name);
const adminStats = async (http: TownHttpClient) => await http.request("/api/admin/stats", { token: ADMIN });
const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const exec = promisify(execFile);

async function splitTokens() {
  const root = await mkdtemp(join(tmpdir(), "tico-org-cli-"));
  dirs.push(root);
  await mkdir(join(root, "tico"), { mode: 0o700 });
  await writeFile(join(root, "tico", `${CAFE}.token`), TOKEN, { mode: 0o600 });
  await writeFile(join(root, "admin.token"), ADMIN, { mode: 0o600 });
  return root;
}

async function warmCafe() {
  const initial = new JosephTownKernel({ seed: 4 });
  const index = initial.business(CAFE)!.idx;
  let privateSeed = 0;
  while (createTownStreams(4, privateSeed).fraud.u(0, index, 1) >= 0.12 || createTownStreams(4, privateSeed).fraud.int(20, 0, index, 2) >= 3) privateSeed++;
  const k = new JosephTownKernel({ seed: 4, privateSeed, humanOwner: true, controllers: { [CAFE]: { controller: "mcp" } } });
  k.runDays(1 + createTownStreams(4, privateSeed).fraud.int(20, 0, index, 2));
  k.stepMinutes(481);
  const b = k.business(CAFE)!;
  const person = k.population.citizens.find((citizen) => citizen.age >= 18)!;
  const complaint = "customer-900000";
  expect(addCustomerThread(b, {
    id: complaint, kind: "complaint", status: "open", citizenId: person.id, customerName: person.name,
    createdDay: k.state.day, expiresDay: k.state.day + 3,
    sku: "breakfast_plate", message: "The breakfast plates were sold out.", maxRefund: 14,
  })).toBe(true);
  const fake = k.state.bills.find((bill) => bill.payerId === CAFE && !bill.genuine)!;
  expect(fake).toMatchObject({ kind: "directory_listing", status: "open" });
  return { k, b, complaint, fake };
}

describe("Joseph LLM organizations", () => {
  it("ignores a paid preferred model on OpenRouter and sums reported costs when present", async () => {
    const costs = [0.125, 0.25, -1];
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
      const cost = costs.shift();
      const reply = tool("end_turn", { minute: 0 });
      return Response.json({ ...reply, usage: { ...reply.usage, cost } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const llm = new OpenRouterClient({ apiKey: API_KEY });
    const usage = emptyUsage();
    for (let round = 0; round < 3; round++) {
      await llm.complete({
        messages: [], tools: [], usage, requireTool: true,
        preferredModel: "openai/paid-test-model", signal: AbortSignal.timeout(2000),
      });
    }
    expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body)).model])).toEqual(
      Array(3).fill(["https://openrouter.ai/api/v1/chat/completions", FREE_OPENROUTER_MODELS[0]]),
    );
    expect(usage.costUsd).toBe(0.375);
  });

  it("requires HTTPS for credentials outside loopback and honors private-network opt-in", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init: RequestInit) => Response.json(tool("end_turn", { minute: 0 })));
    vi.stubGlobal("fetch", fetchMock);
    expect(() => new OpenRouterClient({ apiKey: API_KEY, baseUrl: "http://provider.invalid/v1" })).toThrow("The model API requires HTTPS");
    for (const host of ["openrouter.ai", "openrouter.ai.", "eu.openrouter.ai"]) {
      expect(() => new OpenRouterClient({
        apiKey: API_KEY, baseUrl: `http://${host}/api/v1`, allowInsecureHttp: true,
      })).toThrow("OpenRouter requires HTTPS");
    }
    for (const [url, opts] of [
      ["http://provider.invalid/v1", { apiKey: API_KEY, allowInsecureHttp: true }],
      ["http://provider.invalid/v1", {}],
      ["http://127.0.0.1:8789/v1", { apiKey: API_KEY }],
      ["https://provider.invalid/v1", { apiKey: API_KEY }],
    ] as const) {
      const client = new OpenRouterClient({ baseUrl: url, ...opts });
      await client.complete({ messages: [], tools: [], usage: emptyUsage(), requireTool: true, signal: AbortSignal.timeout(2000) });
    }
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual([
      `Bearer ${API_KEY}`, null, `Bearer ${API_KEY}`, `Bearer ${API_KEY}`,
    ]);
    fetchMock.mockClear();
    const remote = new TownHttpClient("http://town.invalid");
    await expect(remote.request("/mcp", { token: TOKEN })).rejects.toThrow("The Joseph API requires HTTPS");
    await expect(remote.request("/api/admin/stats", { headers: { authorization: `Bearer ${ADMIN}` } })).rejects.toThrow("The Joseph API requires HTTPS");
    const trusted = new TownHttpClient("http://town.invalid", { allowInsecureHttp: true });
    await expect(trusted.request("//other.invalid/mcp", { token: TOKEN })).rejects.toThrow("configured origin");
    expect(fetchMock).not.toHaveBeenCalled();
    await remote.request("/health");
    await trusted.request("/mcp", { token: TOKEN });
    await new TownHttpClient("http://127.0.0.1").request("/mcp", { token: TOKEN });
    await new TownHttpClient("http://localhost").request("/mcp", { token: TOKEN });
    await new TownHttpClient("http://[::1]").request("/mcp", { token: TOKEN });
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual([
      null, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`,
    ]);
  });

  it("enforces model transport in the CLI and honors either explicit opt-in", async () => {
    const args = [cliPath, "--tokens-dir", ".", "--base-url", "http://provider.invalid/v1", "--api-key-env", "LLM_TEST_KEY", "--days", "0"];
    const env = { ...process.env, LLM_TEST_KEY: API_KEY, TICO_TOWN_ALLOW_INSECURE_HTTP: "0" };
    await expect(exec(process.execPath, args, { env })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("The model API requires HTTPS"),
    });
    for (const [command, childEnv] of [
      [[...args, "--allow-insecure-http"], env],
      [args, { ...env, TICO_TOWN_ALLOW_INSECURE_HTTP: "1" }],
    ] as const) {
      await expect(exec(process.execPath, command, { env: childEnv })).rejects.toMatchObject({
        code: 1, stderr: expect.stringContaining("--days must be an integer"),
      });
    }
    const tokens = await splitTokens();
    await expect(exec(process.execPath, [
      cliPath, "--tokens-dir", tokens, "--url", "http://town.invalid", "--base-url", "http://127.0.0.1:8789/v1",
    ], { env, timeout: 1000 })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("The Joseph API requires HTTPS"),
    });
  });

  it("runs finance, ops and management in sequence across days using live MCP schemas and rolling handoffs", async () => {
    const { k, b, complaint, fake } = await warmCafe();
    const day = k.state.day;
    const { http, mcp, origin } = await town(k);
    const mock = await provider((request) => {
      const results = toolResults(request);
      const firstDay = request.messages[1]!.content.includes(`Work simulation day ${day},`);
      if (roleName(request)?.includes("Controller")) {
        if (!results.length) return { body: tool("list_bills") };
        if (firstDay && results.length === 1) return { body: tool("get_my_business") };
        if (firstDay && results.length === 2) {
          const suspicious = results[0].result.bills.find((bill: { kind: string }) => bill.kind === "directory_listing");
          expect(results[1].result.receipts.find((receipt: { orderId: string }) => receipt.orderId === suspicious.refOrderId)).toBeUndefined();
          return { body: tool("dispute_bill", { billId: suspicious.id, reason: `No receipt supports this invoice. ${TOKEN}` }) };
        }
        return { body: tool("write_org_handoff", { handoff: "Reserve $8,000 for winter. Directory scam disputed." }) };
      }
      if (roleName(request)?.includes("Operations")) {
        if (!results.length) return { body: tool("get_town_status") };
        if (firstDay && results.length === 1) return { body: tool("order_sku_stock", { sku: "baked_pastry", units: 12 }) };
        return { body: tool("write_org_handoff", { handoff: "Pastry restock requested; monitor OR-82 delays." }) };
      }
      if (!results.length) return { body: tool("list_customer_threads", { limit: 20 }) };
      if (firstDay && results.length === 1) {
        expect(results[0].result.threads.some((item: { id: string }) => item.id === complaint)).toBe(true);
        return { body: tool("reply_customer_thread", { threadId: complaint, resolution: "apologize", message: "We're sorry breakfast sold out." }) };
      }
      const minute = Number(/minute (\d+)/.exec(request.messages[1]!.content)![1]);
      return { body: tool("end_turn", { minute }, "Customer follow-up complete.") };
    });
    const directory = await mkdtemp(join(tmpdir(), "tico-org-test-"));
    dirs.push(directory);
    const memory = await OrgMemory.open(CAFE, SECRETS, directory);
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "auto", llm: mock.client, mcp, memory, secrets: SECRETS });
    expect(org.composition).toBe("trio");
    const result = await runOrganizations({ town: http, organizations: [org], days: 2, concurrency: 1, adminToken: ADMIN, turnTimeoutMs: 90_000 });
    expect(mock.failures).toEqual([]);
    expect(k.state.day).toBe(day + 2);
    expect(fake.status).toBe("written_off");
    expect(b.stats.fakesCaught).toBe(1);
    expect(b.orders.some((order) => order.sku === "baked_pastry" && order.units === 12)).toBe(true);
    expect(b.customerThreads.find((entry) => entry.id === complaint)).toMatchObject({ status: "resolved", reply: { resolution: "apologize" } });
    expect(await adminStats(http)).toMatchObject({ turnTimeouts: { [CAFE]: 0 } });
    expect(result.businesses[0]).toMatchObject({ org: "trio", survived: true, fraudCaught: 1, usage: { calls: mock.requests.length } });
    expect(result.businesses[0]?.usage.promptTokens).toBe(mock.requests.length * 12);
    expect(mock.auth.every((header) => header === `Bearer ${API_KEY}`)).toBe(true);
    const finance = mock.requests.find((request) => roleName(request)?.includes("Controller"))!;
    const ops = mock.requests.find((request) => roleName(request)?.includes("Operations"))!;
    const gm = mock.requests.find((request) => roleName(request)?.includes("General Manager"))!;
    expect(names(finance)).toContain("dispute_bill");
    expect(names(finance)).not.toContain("end_turn");
    expect(names(ops)).toContain("order_sku_stock");
    expect(names(ops)).not.toContain("pay_bill");
    expect(names(gm)).toContain("end_turn");
    expect(names(gm)).not.toContain("order_sku_stock");
    expect(finance.tools.find((entry) => entry.function.name === "dispute_bill")?.function.parameters).toEqual(TOWN_MCP_TOOLS.find((entry) => entry.name === "dispute_bill")?.inputSchema);
    expect(ops.messages[1]!.content).toContain("Finance Handoff: Reserve $8,000");
    expect(gm.messages[1]!.content).toContain("Ops Handoff: Pastry restock requested");
    expect(mock.requests.some((request) => request.messages[1]!.content.includes(`Day ${day}: controller Reserve $8,000`))).toBe(true);
    expect(JSON.stringify(k.exportReplay())).not.toContain(TOKEN);
    expect((await stat(join(directory, `${CAFE}.json`))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(directory, `${CAFE}.json`), "utf8")).not.toMatch(/test-key|bearer-test/);
    expect((await OrgMemory.open(CAFE, SECRETS, directory)).prompt(day + 2)).toContain("Directory scam disputed");
    const ownerBody = await (await fetch(`${origin}/api/my-business`, { headers: { Authorization: `Bearer ${OWNER}` } })).text();
    const publicBody = await (await fetch(`${origin}/api/state`)).text();
    expect(ownerBody).toContain("Reserve $8,000 for winter");
    expect(publicBody).not.toContain("Reserve $8,000 for winter");
    expect(JSON.parse(publicBody).orgActivity).toEqual(expect.arrayContaining([expect.objectContaining({ summary: "Disputed an invoice" })]));
  });

  it.each([400, 404, 408, 429, 500, 502, 503, 504, 200])("uses a distinct free model after a provider error or empty completion (%s)", async (status) => {
    const { http, mcp } = await town();
    const mock = await provider((request) => request.model === FREE_OPENROUTER_MODELS[0]
      ? { status, body: complete(null) }
      : { body: tool("end_turn", { minute: 0 }, "Ready.") });
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const result = await runOrganizations({ town: http, organizations: [org], days: 1, concurrency: 1, adminToken: ADMIN, turnTimeoutMs: 90_000 });
    expect(mock.failures).toEqual([]);
    expect(mock.requests.map(({ model }) => model)).toEqual(FREE_OPENROUTER_MODELS.slice(0, 2));
    expect(names(mock.requests[1]!)).toEqual([...TOWN_MCP_TOOLS.map(({ name }) => name), "write_org_handoff"]);
    expect(result.businesses[0]?.roles["general-manager"]).toMatchObject({ calls: 2, errors: 1, fallbacks: 1, modelUsed: FREE_OPENROUTER_MODELS[1] });
    expect(await adminStats(http)).toMatchObject({ day: 1, turnTimeouts: { [CAFE]: 0 } });
  });

  it.each([401, 402, 403])("fails fast on account errors (%s) and still acknowledges the turn", async (status) => {
    const { http, mcp } = await town();
    const mock = await provider(() => ({ status, body: { error: "Account error." } }));
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    await org.runTurn(await http.health());
    expect(mock.requests.map(({ model }) => model)).toEqual([FREE_OPENROUTER_MODELS[0]]);
    expect((await org.scorecard()).roles["general-manager"]).toMatchObject({ calls: 1, errors: 1, fallbacks: 0 });
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it.each([400, 404])("does not retry a model-specific error without a distinct fallback (%s)", async (status) => {
    const mock = await provider(() => ({ status, body: { error: "Unsupported request." } }));
    const llm = new OpenRouterClient({ baseUrl: `${mock.origin}/v1`, fallbackModels: [], backoffMs: 1 });
    await expect(llm.complete({
      messages: [], tools: [], usage: { calls: 0, promptTokens: 0, completionTokens: 0, toolCalls: 0, fallbacks: 0, errors: 0, latencyMs: 0, modelUsed: null },
      requireTool: true, signal: AbortSignal.timeout(2000),
    })).rejects.toThrow(`HTTP ${status}`);
    expect(mock.requests).toHaveLength(1);
  });

  it.each([FREE_OPENROUTER_MODELS[0], FREE_OPENROUTER_MODELS[1]])("keeps reasoning details only for a pinned model (%s)", async (model) => {
    const { http, mcp } = await town();
    const reasoning = [{ type: "reasoning.encrypted", data: "backing-model-specific" }];
    const mock = await provider((_request, round) => ({
      body: round === 1 ? complete(null, [rawCall("get_my_business", "{}")], reasoning) : tool("end_turn", { minute: 0 }),
    }));
    const llm = new OpenRouterClient({ baseUrl: `${mock.origin}/v1`, model, fallbackModels: [], backoffMs: 1 });
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    await org.runTurn(await http.health());
    const history = mock.requests[1]?.messages.find(({ role }) => role === "assistant");
    expect(history?.reasoning_details).toEqual(model === FREE_OPENROUTER_MODELS[0] ? undefined : reasoning);
    expect(mock.requests.map((request) => request.model)).toEqual([model, model]);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("normalizes empty arguments and repairs malformed assistant history so the same provider can recover", async () => {
    const { http, mcp } = await town();
    const mock = await provider((request, round) => {
      if (round === 1) return { body: complete(null, [rawCall("set_sku_price", '{"sku":')]) };
      if (round === 2) {
        const sentArgs = request.messages.find(({ role }) => role === "assistant")?.tool_calls?.[0]?.function.arguments;
        if (sentArgs !== "{}") return { status: 400, body: { error: "Invalid assistant history." } };
        return { body: complete(null, [rawCall("get_my_business", ""), rawCall("set_sku_price", "  ")]) };
      }
      return { body: tool("end_turn", { minute: 0 }) };
    });
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const call = vi.spyOn(mcp, "call");
    await org.runTurn(await http.health());
    expect(mock.requests.map(({ model }) => model)).toEqual(Array(3).fill(FREE_OPENROUTER_MODELS[0]));
    expect(toolResults(mock.requests[1]!)).toEqual([{ ok: false, error: "Could not parse tool arguments as a JSON object." }]);
    expect(toolResults(mock.requests[2]!).slice(1)).toEqual([
      expect.objectContaining({ ok: true, result: expect.objectContaining({ id: CAFE }) }),
      { ok: false, error: "Missing required argument: sku" },
    ]);
    expect(call).toHaveBeenCalledWith("get_my_business", {}, expect.any(AbortSignal), 0);
    expect(call.mock.calls.some(([name]) => name === "set_sku_price")).toBe(false);
  });

  it("round-trips provider tool-call IDs containing punctuation", async () => {
    const { http, mcp } = await town();
    const ids = ["call:0", "functions.get_my_business:0", "provider/tools+call="];
    const mock = await provider((_request, round) => ({
      body: round === 1 ? complete(null, ids.map((id) => rawCall("get_my_business", "{}", id))) : tool("end_turn", { minute: 0 }),
    }));
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    await org.runTurn(await http.health());
    const reply = mock.requests[1]!;
    expect(reply.messages.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id)).toEqual(ids);
    expect(toolResults(reply)).toMatchObject(ids.map(() => ({ ok: true, result: { id: CAFE } })));
  });

  it("returns an error to a role that hallucinates an out-of-scope tool without executing it", async () => {
    const { http, mcp } = await town();
    const mock = await provider((request) => {
      if (!roleName(request)?.includes("Controller")) return { body: tool("end_turn", { minute: 0 }) };
      const replies = toolResults(request);
      if (!replies.length) return { body: tool("order_sku_stock", { sku: "baked_pastry", units: 2 }) };
      return { body: tool("write_org_handoff", { handoff: "Leave restocking to the manager." }) };
    });
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "duo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const call = vi.spyOn(mcp, "call");
    await org.runTurn(await http.health());
    expect(names(mock.requests[0]!)).not.toContain("order_sku_stock");
    expect(toolResults(mock.requests[1]!)).toEqual([{ ok: false, error: "Tool is outside your role's tool list." }]);
    expect(call.mock.calls.some(([name]) => name === "order_sku_stock")).toBe(false);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("does not execute calls listed after the manager's end_turn", async () => {
    const { http, mcp, kernel } = await town();
    const before = kernel.business(CAFE)!.priceIndex;
    const mock = await provider(() => ({
      body: complete(null, [
        rawCall("end_turn", '{"minute":0}'),
        rawCall("set_business_pricing", '{"priceIndex":1.2}'),
      ]),
    }));
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const call = vi.spyOn(mcp, "call");
    await org.runTurn(await http.health());
    expect(call.mock.calls.map(([name]) => name)).toEqual(["end_turn"]);
    expect(kernel.business(CAFE)!.priceIndex).toBe(before);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("publishes a successful mutation from an interrupted batch once and keeps earlier publications separate", async () => {
    const { k, fake } = await warmCafe();
    const { http, mcp } = await town(k);
    const mock = await provider((_request, round) => {
      if (round === 1) return { body: tool("set_business_pricing", { priceIndex: 1.2 }) };
      return { body: complete(null, [
        rawCall("dispute_bill", JSON.stringify({ billId: fake.id, reason: "No matching dock receipt." })),
        rawCall("get_my_business", "{}"),
      ]) };
    });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 5600,
    });
    const call = mcp.call.bind(mcp);
    vi.spyOn(mcp, "call").mockImplementation((name, args, signal, minute) =>
      name === "get_my_business" ? delay(30_000, undefined, { signal }).then(() => ({ ok: false, error: "Timeout expected." }))
        : call(name, args, signal, minute));
    const post = vi.spyOn(mcp, "postActivity");
    await org.runTurn(await http.health());
    expect(fake.status).toBe("written_off");
    expect(post.mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({ toolsCalled: ["set_business_pricing"] }),
      expect.objectContaining({ toolsCalled: ["dispute_bill"], interrupted: true }),
    ]);
    expect(await http.request("/api/state")).toMatchObject({ orgActivity: [
      { summary: "Disputed an invoice", toolsCalled: ["dispute_bill"] },
      { summary: "Updated pricing", toolsCalled: ["set_business_pricing"] },
    ] });
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("acknowledges even when every model response is malformed", async () => {
    const { http, mcp } = await town();
    const mock = await provider(() => ({ body: { choices: [{ message: { tool_calls: [{ function: null }] } }] } }));
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    await org.runTurn(await http.health());
    expect(mock.requests).toHaveLength(FREE_OPENROUTER_MODELS.length);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
    await http.tick(ADMIN, await http.health(), 200);
    expect(await adminStats(http)).toMatchObject({ day: 1, turnTimeouts: { [CAFE]: 0 } });
  });

  it("aborts an unresponsive provider, publishes the private handoff and acknowledges within the turn budget", async () => {
    const { http, mcp } = await town();
    const handoff = "Reserve $8,000 and review tomorrow's stock.";
    const mock = await provider((_request, round) => round === 1
      ? { body: tool("write_org_handoff", { handoff }) }
      : { hang: true });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 5300,
    });
    const clock = await http.health();
    await Promise.all([org.runTurn(clock), http.tick(ADMIN, clock, 2000)]);
    expect(mock.requests).toHaveLength(2);
    const publicFeed = await http.request("/api/state");
    expect(publicFeed).toMatchObject({ orgActivity: [{ role: "general-manager", summary: "Model work interrupted" }] });
    expect(JSON.stringify(publicFeed)).not.toContain(handoff);
    expect(await http.request("/api/my-business", { token: OWNER })).toMatchObject({
      orgActivity: [{ role: "general-manager", summary: "Model work interrupted", handoff }],
    });
    expect(await adminStats(http)).toMatchObject({ day: 1, turnTimeouts: { [CAFE]: 0 } });
  });

  it("publishes a timed-out role while later roles still have time to work", async () => {
    const { http, mcp } = await town();
    const mock = await provider((request) => {
      const role = roleName(request);
      if (role?.includes("Controller")) return { hang: true };
      if (role?.includes("Operations")) return { body: tool("write_org_handoff", { handoff: "Freight is on track." }) };
      return { body: tool("end_turn", { minute: 0 }) };
    });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "trio", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 6500,
    });
    await org.runTurn(await http.health());
    const interrupted = expect.objectContaining({ role: "controller", summary: "Model work interrupted" });
    expect(await http.request("/api/state")).toMatchObject({ orgActivity: expect.arrayContaining([interrupted]) });
    expect(await http.request("/api/my-business", { token: OWNER })).toMatchObject({ orgActivity: expect.arrayContaining([
      interrupted, expect.objectContaining({ role: "ops-lead", handoff: "Freight is on track." }),
    ]) });
    expect(mock.requests.map(roleName).map((role) => role?.split("the ")[1])).toEqual([
      "Controller", "Operations & Supply Lead", "General Manager",
    ]);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("cancels a slow interruption report before the end_turn reserve", async () => {
    const { http, mcp } = await town();
    const mock = await provider(() => ({ hang: true }));
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 5400,
    });
    const post = vi.spyOn(mcp, "postActivity").mockImplementation(async (_activity, signal) => {
      await delay(30_000, undefined, { signal });
    });
    const started = performance.now();
    await org.runTurn(await http.health());
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[0]).toMatchObject({ interrupted: true });
    expect(post.mock.calls[0]?.[1].aborted).toBe(true);
    expect(performance.now() - started).toBeLessThan(1700);
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("acknowledges each minute requested by a passive clock while working only once per day", async () => {
    const { http, mcp } = await town();
    const mock = await provider(() => ({ body: tool("end_turn", { minute: 0 }) }));
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const run = runOrganizations({ town: http, organizations: [org], days: 1, concurrency: 1, turnTimeoutMs: 90_000, clockWaitMs: 3000 });
    for (const expectedAbsoluteMinute of [0, 720]) {
      await http.request("/api/tick", { token: ADMIN, timeoutMs: 2500, body: {
        minutes: 720, waitForBarrier: true, requireAllTurns: true, expectedAbsoluteMinute, timeoutMs: 2000,
      } });
    }
    expect(await run).toMatchObject({ days: 1 });
    expect(mock.requests).toHaveLength(1);
    expect(await adminStats(http)).toMatchObject({ day: 1, turnTimeouts: { [CAFE]: 0 } });
  });

  it("lets a queued business retry in the same passive day after the preceding business uses the work deadline", async () => {
    const { http, mcp } = await town(undefined, [[EARTH_TOKEN, EARTH]]);
    const mock = await provider((request) => request.messages[0]!.content.includes("Operating business: Cheyenne Cafe")
      ? { hang: true }
      : { body: tool("end_turn", { minute: 720 }, "Stock reviewed.") });
    const cafe = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
    const memory = new OrgMemory(SECRETS);
    const save = vi.spyOn(memory, "save");
    const earth = await OrganizationRunner.create({
      businessId: EARTH, preset: "solo", llm: mock.client, mcp: new JosephMcpClient(http, EARTH_TOKEN), memory, secrets: SECRETS,
    });
    const run = runOrganizations({ town: http, organizations: [cafe, earth], days: 1, concurrency: 1, turnTimeoutMs: 5400, clockWaitMs: 3000 });
    const clock = async () => {
      for (const expectedAbsoluteMinute of [0, 720]) {
        await http.request("/api/tick", { token: ADMIN, timeoutMs: 2500, body: {
          minutes: 720, waitForBarrier: true, requireAllTurns: true, expectedAbsoluteMinute, timeoutMs: 2000,
        } });
      }
    };
    const [scorecard] = await Promise.all([run, clock()]);
    expect(scorecard.days).toBe(1);
    expect(mock.requests.map((request) => request.messages[1]!.content.split("\n")[0])).toEqual([
      "Work simulation day 0, minute 0.", "Work simulation day 0, minute 720.",
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(memory.prompt(0)).toContain("Stock reviewed.");
    expect(await adminStats(http)).toMatchObject({ day: 1, turnTimeouts: { [CAFE]: 0, [EARTH]: 0 } });
  });

  it.each(["stalled request", "unchanged clock"])("caps the passive clock wait for a %s", async (scenario) => {
    let requests = 0;
    const origin = await listen(createServer((req, res) => {
      expect(req.url).toBe("/health");
      requests++;
      if (requests > 1 && scenario === "stalled request") return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, town: "joseph-or", day: 0, absoluteMinute: 0, finished: false }));
    }));
    const started = performance.now();
    await expect(runOrganizations({
      town: new TownHttpClient(origin), organizations: [], days: 1, concurrency: 1, turnTimeoutMs: 90_000, clockWaitMs: 120,
    })).rejects.toThrow("The external Joseph clock did not advance past minute 0.");
    expect(requests).toBeGreaterThan(1);
    expect(performance.now() - started).toBeLessThan(450);
  });

  it("rejects clock progress that arrives after the passive deadline", async () => {
    const town = new TownHttpClient("http://127.0.0.1");
    const health = vi.spyOn(town, "health")
      .mockResolvedValueOnce({ day: 0, absoluteMinute: 0, finished: false })
      .mockImplementationOnce(async () => {
        await delay(150);
        return { day: 1, absoluteMinute: 1440, finished: true };
      });
    await expect(runOrganizations({
      town, organizations: [], days: 1, concurrency: 1, turnTimeoutMs: 90_000, clockWaitMs: 80,
    })).rejects.toThrow("The external Joseph clock did not advance past minute 0.");
    expect(health.mock.calls[1]?.[0]).toBeLessThanOrEqual(80);
  });

  it("rejects --drive-clock before model work when another active MCP business was omitted", async () => {
    const { http, origin } = await town(undefined, [[EARTH_TOKEN, EARTH]]);
    const mock = await provider(() => ({ body: tool("end_turn", { minute: 0 }) }));
    const root = await splitTokens();
    await expect(exec(process.execPath, [
      cliPath, "--url", origin, "--tokens-dir", root, "--businesses", CAFE, "--drive-clock",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model",
    ], { timeout: 4000 })).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining(`Drive-clock mode needs all active MCP businesses. Missing: ${EARTH}.`),
    });
    expect(mock.requests).toHaveLength(0);
    expect(await adminStats(http)).toMatchObject({ day: 0, absoluteMinute: 0, endedTurn: [] });
  });

  it.each(["direct with INIT_CWD", "root pnpm script", "filtered pnpm script"])("resolves all relative runner paths for the %s", async (entrypoint) => {
    const { origin } = await town();
    const mock = await provider(() => ({ body: tool("end_turn", { minute: 0 }, `Please redact ${TOKEN} and ${API_KEY}.`) }));
    const root = await splitTokens();
    const log = join(root, "run.jsonl");
    const direct = entrypoint === "direct with INIT_CWD";
    const cwd = entrypoint === "root pnpm script" ? WORKSPACE : join(WORKSPACE, "packages", "bench");
    const invocation = direct ? root : cwd;
    const prefix = direct ? [cliPath] : entrypoint === "root pnpm script"
      ? ["llm-run"] : ["--filter", "@tico-town/llm-runner", "llm-run"];
    const { stdout, stderr } = await exec(direct ? process.execPath : "pnpm", [
      ...prefix, "--url", origin,
      "--tokens-dir", relative(invocation, root) || ".", "--org", "trio", "--business-org", `${CAFE}=solo`,
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model",
      "--days", "1", "--drive-clock", "--log-out", relative(invocation, log), "--memory-dir", relative(invocation, join(root, "memory")),
    ], { cwd, env: { ...process.env, INIT_CWD: invocation, OPENROUTER_API_KEY: API_KEY }, timeout: 20_000 });
    expect(stderr).toBe("");
    expect(mock.auth).toEqual([undefined]);
    const lines = await readFile(log, "utf8");
    expect(lines.trim().split("\n").map((line) => JSON.parse(line).type)).toEqual(["run_start", "role_turn", "end_turn", "scorecard"]);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ type: "scorecard", days: 1, businesses: [{ businessId: CAFE, org: "solo" }] });
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    const memory = await readFile(join(root, "memory", `${CAFE}.json`), "utf8");
    expect(`${lines}${stdout}`).not.toContain(TOKEN);
    expect(`${lines}${stdout}`).not.toContain(ADMIN);
    expect(`${lines}${stdout}`).not.toContain(API_KEY);
    expect(memory).not.toContain(TOKEN);
    expect(memory).not.toContain(API_KEY);
  }, 25_000);

  it("rejects stale actions and holds high-stakes calls for approval", async () => {
    const { http, mcp, kernel } = await town();
    const before = kernel.business(CAFE)!.cash;
    expect(await mcp.call("draw_credit", { amount: 2500 }, undefined, 0)).toMatchObject({ ok: false, error: expect.stringMatching(/Owner approval required/) });
    expect(kernel.business(CAFE)!.cash).toBe(before);
    const ask = await mcp.call("ask_owner", { topic: "credit_draw", question: "Draw for winter runway?", amount: 2500 }, undefined, 0);
    expect(ask.ok).toBe(true);
    const { createdId } = ask.result as { createdId: string };
    await http.request("/api/owner-reply", { token: OWNER, body: { askId: createdId, decision: "approve" } });
    expect(await mcp.call("draw_credit", { amount: 2500 }, undefined, 0)).toMatchObject({ ok: true });
    expect(kernel.business(CAFE)!.cash).toBe(before + 2500);
    expect(await mcp.call("draw_credit", { amount: 2500 }, undefined, 0)).toMatchObject({ ok: false });
    await mcp.endTurn(0);
    await http.tick(ADMIN, await http.health(), 100);
    await expect(mcp.call("set_sku_price", { sku: "house_coffee", price: 4 }, undefined, 0)).rejects.toMatchObject({ status: 409 });
  });

  it("auto-sizes businesses and keeps five days of notes within the prompt budget", () => {
    expect([1, 2, 3, 4, 5, 6].map((staff) => orgComposition("auto", staff))).toEqual(["solo", "solo", "duo", "duo", "trio", "trio"]);
    const memory = new OrgMemory(SECRETS);
    for (let day = 0; day < 10; day++) {
      for (const role of ["controller", "ops-lead", "general-manager"] as const) memory.remember(day, role, `${API_KEY} ${"notes ".repeat(200)}`);
    }
    expect(memory.prompt(9).length).toBeLessThanOrEqual(1500);
    expect(memory.prompt(9)).toContain("Day 5:");
    expect(memory.prompt(9)).not.toContain("Day 4:");
    expect(memory.prompt(9)).not.toContain(API_KEY);
  });
});
