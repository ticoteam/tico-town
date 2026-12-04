import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { addCustomerThread, createTownStreams, JosephTownKernel, TOWN_MCP_TOOLS, wholesaleMemo } from "@tico-town/kernel";
import { createTownHttpServer } from "@tico-town/mcp-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerFromFlags } from "../cliOptions.js";
import { morningBriefing } from "../morningBriefing.js";
import { OpenRouterSpendBudget } from "../openrouter.js";
import { FREE_OPENROUTER_MODELS, JosephMcpClient, OpenRouterClient, OrgMemory, OrganizationRunner, TownHttpClient, buildBalanceAudit, emptyUsage, orgComposition, runOrganizations } from "../index.js";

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
  vi.unstubAllEnvs();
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

interface ProviderResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  hang?: boolean;
}

async function provider(respond: (body: RequestData, count: number) => ProviderResponse | Promise<ProviderResponse>) {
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
      const output = await respond(body, requests.length);
      if (output.hang) return;
      res.writeHead(output.status ?? 200, { "Content-Type": "application/json", ...output.headers });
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
  it("prioritizes new operating notices within the briefing character cap", async () => {
    const { kernel, mcp, http } = await town();
    const b = kernel.business(CAFE)!;
    b.activeOwnerRules = [{ kind: "promo_cap", text: "Promo cap: keep discounts at or below 15%.", issuedDay: 0 }];
    b.skus.find(({ sku }) => sku === "baked_pastry")!.lots[0]!.recalledDay = 0;
    kernel.notify(b.idx, "competitor_defection", "Lost 12 regular visits to Old Towns Cafe after repeated stockouts.");
    const briefing = await morningBriefing(mcp, TOWN_MCP_TOOLS.map(({ name }) => name), await http.health(), AbortSignal.timeout(3000),
      SECRETS, () => {}, true);
    expect(briefing.content).toContain("Active owner rules");
    expect(briefing.content).toContain("at or below 15%");
    expect(briefing.content).toContain('"skuId":"baked_pastry","lotDay":0');
    expect(briefing.content).toContain("Lost 12 regular visits to Old Towns Cafe");
    expect(briefing.content.length).toBeLessThanOrEqual(6000);
  });

  it("keeps the July rodeo forecast in a supply owner's full Morning Briefing", async () => {
    const kernel = new JosephTownKernel({ seed: 7 });
    kernel.runDays(203);
    const { mcp, http } = await town(kernel);
    const briefing = await morningBriefing(mcp, TOWN_MCP_TOOLS.map(({ name }) => name), await http.health(), AbortSignal.timeout(3000),
      SECRETS, () => {}, true);
    expect(briefing.fetchedTools).toContain("get_town_status");
    expect(briefing.content).toContain('"date":"2023-07-23"');
    expect(briefing.content).toContain("5-day forecast");
    expect(briefing.content.match(/^  .*"event":"Chief Joseph Days Rodeo".*$/gm)).toHaveLength(3);
    expect(briefing.content).toMatch(/"day":206,"date":"2023-07-26","highF":75\.1,"lowF":50,.*"event":"Chief Joseph Days Rodeo"/);
    expect(briefing.content.length).toBeLessThanOrEqual(6000);
  });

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

  it("requires paid opt-in and shares a preflight spend cap across concurrent OpenRouter clients", async () => {
    const model = "upstage/solar-mini-4-5";
    vi.stubEnv("OPENROUTER_API_KEY", API_KEY);
    vi.stubEnv("TICO_TOWN_ALLOW_PAID_MODELS", "0");
    const options = { model, "max-spend-usd": "0.75", "max-tokens": "1", "fallback-models": "" };
    expect(() => providerFromFlags(options, []).createClient()).toThrow(/free-only/);
    expect(() => providerFromFlags({ ...options, "max-spend-usd": "100.01" }, [])).toThrow(/up to \$100/);
    vi.stubEnv("TICO_TOWN_ALLOW_PAID_MODELS", "1");
    expect(providerFromFlags(options, []).createClient().model).toBe(model);
    vi.stubEnv("TICO_TOWN_ALLOW_PAID_MODELS", "0");
    const { createClient } = providerFromFlags({ ...options, "allow-paid-models": true }, []);
    let inFlight = 0;
    let posts = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (!init.body) {
        expect(url).toBe(`https://openrouter.ai/api/v1/models/${model}/endpoints`);
        return Response.json({ data: { endpoints: [{ context_length: 64, pricing: { prompt: "0.0078125", completion: "0" } }] } });
      }
      posts++;
      expect(JSON.parse(String(init.body))).toMatchObject({
        model, max_tokens: 1, provider: { allow_fallbacks: false, max_price: { prompt: 7812.5, completion: 0 } },
      });
      expect(inFlight++).toBe(0);
      await delay(10);
      inFlight--;
      return Response.json({
        ...complete("Done."),
        usage: { prompt_tokens: 32, completion_tokens: 1, ...(posts === 1 ? {} : { cost: 0.5 }) },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const usage = [emptyUsage(), emptyUsage()];
    const clients = [createClient(), createClient()];
    const input = { messages: [], tools: [], requireTool: false, signal: AbortSignal.timeout(2000) };
    const settled = await Promise.allSettled(clients.map((client, i) => client.complete({ ...input, usage: usage[i]! })));
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({
      reason: { retryable: false, spendCapReached: true },
    });
    expect(usage.map(({ costUsd }) => costUsd).sort()).toEqual([0.25, 0.5]);
    await expect(clients[0]!.complete({ ...input, usage: emptyUsage() })).rejects.toMatchObject({ spendCapReached: true });
    expect(posts).toBe(2);
  });

  it("rejects a paid request before dispatch when its maximum charge exceeds the remaining cap", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      data: { endpoints: [{ context_length: 64, pricing: { prompt: "0.0078125", completion: "0" } }] },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const llm = new OpenRouterClient({ apiKey: API_KEY, model: "upstage/solar-mini-4-5", allowPaidModels: true, maxSpendUsd: 0.25 });
    const usage = emptyUsage();
    await expect(llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000) }))
      .rejects.toMatchObject({ retryable: false, spendCapReached: true });
    expect(usage.calls).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("releases reservations on unbilled HTTP errors and bounds reservations by payload size for 1M-context paid models", async () => {
    let posts = 0;
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/endpoints")) {
        return Response.json({
          data: { endpoints: [{ context_length: 1_000_000, pricing: { prompt: "0.000001", completion: "0.000005" } }] },
        });
      }
      posts++;
      if (posts === 1) return new Response("upstream busy", { status: 503 });
      return Response.json({ ...complete("Done."), usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.0002 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const budget = new OpenRouterSpendBudget(0.5);
    const llm = new OpenRouterClient({
      apiKey: API_KEY, model: "anthropic/claude-haiku-5.5", fallbackModels: [],
      allowPaidModels: true, spendBudget: budget, backoffMs: 1,
    });
    const usage = emptyUsage();
    await expect(llm.complete({
      messages: [{ role: "user", content: "Check bills." }], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000),
    })).resolves.toMatchObject({ requestedModel: "anthropic/claude-haiku-5.5" });
    expect(posts).toBe(2);
    expect(usage.costUsd).toBeCloseTo(0.0002, 6);
    expect(budget.reached).toBe(false);
  });

  it("demotes models after consecutive failures and probes them again after the cooldown", async () => {
    const [primary, fallback] = FREE_OPENROUTER_MODELS;
    let time = 1_000;
    let primaryResponse: ProviderResponse = { status: 503 };
    let fallbackResponse: ProviderResponse = { body: complete("Fallback.") };
    const mock = await provider(({ model }) => model === primary ? primaryResponse : fallbackResponse);
    const llm = new OpenRouterClient({ baseUrl: `${mock.origin}/v1`, model: primary, fallbackModels: [fallback], now: () => time, cooldownMs: 100, backoffMs: 1 });
    const run = () => llm.complete({ messages: [], tools: [], usage: emptyUsage(), requireTool: false, preferredModel: primary, signal: AbortSignal.timeout(2000) });

    await expect(run()).resolves.toMatchObject({ requestedModel: fallback });
    primaryResponse = { body: { choices: [] } };
    await expect(run()).resolves.toMatchObject({ requestedModel: fallback });
    await expect(run()).resolves.toMatchObject({ requestedModel: fallback });
    expect(mock.requests.map(({ model }) => model)).toEqual([primary, fallback, primary, fallback, fallback]);

    time += 100;
    primaryResponse = { body: complete("Recovered.") };
    await expect(run()).resolves.toMatchObject({ requestedModel: primary });
    primaryResponse = { status: 503 };
    await expect(run()).resolves.toMatchObject({ requestedModel: fallback });
    primaryResponse = { body: complete("One failure did not open the circuit.") };
    await expect(run()).resolves.toMatchObject({ requestedModel: primary });

    primaryResponse = fallbackResponse = { status: 503 };
    await expect(run()).rejects.toThrow("HTTP 503");
    await expect(run()).rejects.toThrow("HTTP 503");
    primaryResponse = { body: complete("Still attempted with both circuits open.") };
    await expect(run()).resolves.toMatchObject({ requestedModel: primary });
  });

  it.each([20_000, 8_000])("caps a hung HTTP attempt and falls back within a %i ms role budget", async (remainingBudgetMs) => {
    const timeout = AbortSignal.timeout(remainingBudgetMs);
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const firstCap = Math.floor(remainingBudgetMs * 0.45);
    const requestTimeouts: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      requestTimeouts.push(ms);
      return nativeTimeout(ms <= firstCap ? 5 : ms);
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.model === FREE_OPENROUTER_MODELS[0]) await delay(30, undefined, { signal: init.signal ?? undefined });
      return Response.json(complete("Completed."));
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const llm = new OpenRouterClient({
        apiKey: API_KEY, timeoutMs: 45_000, fallbackModels: [FREE_OPENROUTER_MODELS[1]], backoffMs: 1,
      });
      const usage = emptyUsage();
      await expect(llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: timeout, remainingBudgetMs }))
        .resolves.toMatchObject({ requestedModel: FREE_OPENROUTER_MODELS[1] });
      expect(requestTimeouts).toHaveLength(2);
      expect(requestTimeouts[0]).toBe(firstCap);
      expect(requestTimeouts[1]).toBeGreaterThan(0);
      expect(requestTimeouts[1]).toBeLessThan(firstCap);
      expect(usage).toMatchObject({ calls: 2, errors: 1, fallbacks: 1 });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it.each([0, -1, 1])("stops before making an HTTP attempt if the role budget is %i ms", async (remainingBudgetMs) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const llm = new OpenRouterClient({ apiKey: API_KEY });
    const usage = emptyUsage();
    await expect(llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: new AbortController().signal, remainingBudgetMs }))
      .rejects.toMatchObject({ message: "Model completion ran out of role time.", retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(usage).toMatchObject({ calls: 0, fallbacks: 0 });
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

  it.each(["milliseconds", "seconds", "absent", "invalid"] as const)("stops at a daily quota 429 until the %s reset", async (format) => {
    let now = Date.UTC(2026, 6, 26, 12);
    const advertisedReset = now + 300_000;
    const headers = new Headers({ "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" });
    if (format !== "absent") {
      headers.set("x-ratelimit-reset", format === "invalid" ? "tomorrow" : String(format === "milliseconds" ? advertisedReset : advertisedReset / 1000));
    }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: "Rate limit exceeded." } }, { status: 429, headers }))
      .mockResolvedValueOnce(Response.json(complete("Quota reset.")));
    vi.stubGlobal("fetch", fetch);
    const llm = new OpenRouterClient({ apiKey: API_KEY, now: () => now });
    const usage = emptyUsage();
    const call = () => llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000) });
    await expect(call()).rejects.toMatchObject({ retryable: false, quotaExhausted: true });
    const expectedReset = format === "milliseconds" || format === "seconds" ? advertisedReset : Date.UTC(2026, 6, 27);
    now = expectedReset - 1;
    await expect(call()).rejects.toMatchObject({ retryable: false, quotaExhausted: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(usage).toMatchObject({ calls: 1, fallbacks: 0 });
    now = expectedReset;
    await expect(call()).resolves.toMatchObject({ message: { content: "Quota reset." } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("still tries a fallback for a non-OpenRouter 429 with zero remaining on a 60-request limit", async () => {
    const mock = await provider((_, count) => count === 1
      ? { status: 429, headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0" } }
      : { body: complete("Fallback available.") });
    const usage = emptyUsage();
    await expect(mock.client.complete({ messages: [], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000) }))
      .resolves.toMatchObject({ message: { content: "Fallback available." }, requestedModel: FREE_OPENROUTER_MODELS[1] });
    expect(usage).toMatchObject({ calls: 2, fallbacks: 1 });
    expect(mock.client.quotaExhausted).toBe(false);
  });

  it.each([
    { headers: { "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1785110400000" } },
    { headers: { "x-ratelimit-remaining": "0" } },
    { headers: { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0" } },
    {
      headers: { "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" },
      source: "openrouter_free_tier_per_minute",
    },
    {
      headers: { "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" },
      source: "upstream_provider_shared_pool",
    },
  ])("uses the second free model for a non-daily OpenRouter 429 (%j)", async ({ headers, source }) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { metadata: { limit_source: source } } }, { status: 429, headers: new Headers(Object.entries(headers)) }))
      .mockResolvedValueOnce(Response.json(complete("Fallback available.")));
    vi.stubGlobal("fetch", fetch);
    const llm = new OpenRouterClient({ apiKey: API_KEY, backoffMs: 1 });
    const usage = emptyUsage();
    await expect(llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000) }))
      .resolves.toMatchObject({ requestedModel: FREE_OPENROUTER_MODELS[1] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(usage).toMatchObject({ calls: 2, fallbacks: 1 });
    expect(llm.quotaExhausted).toBe(false);
  });

  it.each([
    { metadata: { limit_source: "openrouter_free_tier_daily" } },
    { message: "Rate limit exceeded: free-models-per-day." },
  ])("fails fast on OpenRouter daily quota evidence without rate-limit headers (%j)", async (error) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error }, { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    const llm = new OpenRouterClient({ apiKey: API_KEY });
    const usage = emptyUsage();
    await expect(llm.complete({ messages: [], tools: [], usage, requireTool: false, signal: AbortSignal.timeout(2000) }))
      .rejects.toMatchObject({ retryable: false, quotaExhausted: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(usage).toMatchObject({ calls: 1, fallbacks: 0 });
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
    expect(history?.reasoning_details).toEqual(model === "openrouter/free" ? undefined : reasoning);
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
    const org = await OrganizationRunner.create({ businessId: CAFE, preset: "solo", briefing: false, llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS });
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
      businessId: CAFE, preset: "solo", briefing: false, llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 5600,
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
    const [initialModel, ...stalledModels] = mock.requests.map(({ model }) => model);
    expect(initialModel).toBe(FREE_OPENROUTER_MODELS[0]);
    expect(stalledModels.length).toBeGreaterThan(0);
    expect(stalledModels).toEqual(FREE_OPENROUTER_MODELS.slice(0, stalledModels.length));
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
    const roleNames = mock.requests.map(roleName).map((role) => role?.split("the ")[1]);
    expect(roleNames.slice(-2)).toEqual(["Operations & Supply Lead", "General Manager"]);
    const controllerAttempts = mock.requests.slice(0, -2);
    expect(controllerAttempts.length).toBeGreaterThan(0);
    expect(roleNames.slice(0, -2).every((role) => role === "Controller")).toBe(true);
    expect(controllerAttempts.map(({ model }) => model)).toEqual(FREE_OPENROUTER_MODELS.slice(0, controllerAttempts.length));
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

  it("uses per-business CLI flags ahead of env defaults and ignores valid overrides outside the selected subset", async () => {
    const { origin } = await town(undefined, [[EARTH_TOKEN, EARTH]]);
    const mock = await provider((request) => ({
      body: names(request).includes("end_turn") ? tool("end_turn", { minute: 0 }) : tool("write_org_handoff", { handoff: "Reviewed." }),
    }));
    const root = await splitTokens();
    await writeFile(join(root, "tico", `${EARTH}.token`), EARTH_TOKEN, { mode: 0o600 });

    const args = [
      cliPath, "--url", origin, "--tokens-dir", root, "--businesses", `${CAFE},${EARTH}`,
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--days", "1", "--drive-clock", "--business-org", `${CAFE}=solo-founder`,
    ];
    const env = { ...process.env, JOSEPH_LLM_BUSINESS_ORGS: `${CAFE}=duo,${EARTH}=flat-none,1917-lumber-company=traditional-hierarchy` };
    const { stdout } = await exec(process.execPath, args, { env, timeout: 4000 });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({
      businesses: [{ businessId: CAFE, org: "solo-founder" }, { businessId: EARTH, org: "flat-none" }],
    });

    await expect(exec(process.execPath, [...args, "--business-org", `${CAFE}=duo`], { env, timeout: 4000 }))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("at most once in --business-org") });
    await expect(exec(process.execPath, args, {
      env: { ...env, JOSEPH_LLM_BUSINESS_ORGS: "1917-lumber-company=misspelled" }, timeout: 4000,
    })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown org preset "misspelled"') });
    await expect(exec(process.execPath, args, {
      env: { ...env, JOSEPH_LLM_BUSINESS_ORGS: "1917-lumber-company=solo=extra" }, timeout: 4000,
    })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Use id=preset in JOSEPH_LLM_BUSINESS_ORGS") });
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
      ...(direct ? ["--no-briefing"] : []),
    ], { cwd, env: { ...process.env, INIT_CWD: invocation, OPENROUTER_API_KEY: API_KEY }, timeout: 20_000 });
    expect(stderr).toBe("");
    expect(mock.auth).toEqual([undefined]);
    const lines = await readFile(log, "utf8");
    expect(lines.trim().split("\n").map((line) => JSON.parse(line).type)).toEqual(["run_start", "role_turn", "end_turn", "scorecard"]);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ type: "scorecard", days: 1, businesses: [{ businessId: CAFE, org: "solo", briefingReads: direct ? 0 : 8 }] });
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


  it("runs flat peers together, counts duplicate bill attempts, and acknowledges only after everyone finishes", async () => {
    const { kernel, http, mcp } = await town();
    const b = kernel.business(CAFE)!;
    const bill = kernel.issueBill(b.idx, "utilities", "Pacific Power", 100, 5, "Electricity")!;
    const acknowledgments = vi.spyOn(mcp, "endTurn");
    const peers: string[] = [];
    let allStarted!: () => void;
    const joined = new Promise<void>((resolve) => { allStarted = resolve; });
    const mock = await provider(async (request) => {
      peers.push(roleName(request)!);
      if (peers.length === 3) allStarted();
      await joined;
      if (roleName(request)!.includes("Peer 3")) {
        await delay(30);
        expect(acknowledgments).not.toHaveBeenCalled();
      }
      return { body: complete("Reviewed.", [
        rawCall("pay_bill", JSON.stringify({ billId: bill.id })),
        rawCall("end_turn", '{"minute":0}'),
      ]) };
    });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "flat-none", concurrentRoles: true, maxRounds: 1, briefing: false,
      llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS, turnTimeoutMs: 7000,
    });
    const scorecard = await runOrganizations({
      town: http, organizations: [org], adminToken: ADMIN, days: 1, concurrency: 1, turnTimeoutMs: 7000,
    });
    expect(new Set(peers).size).toBe(3);
    expect(mock.failures).toEqual([]);
    expect(acknowledgments).toHaveBeenCalledTimes(1);
    expect(scorecard).toMatchObject({ days: 1, concurrentRoles: true, roleTurnsSucceeded: 3, businesses: [{
      concurrentRoles: true, duplicateActions: 2, mutationCalls: 1, rejectedToolCalls: 2,
      netWorth: expect.any(Number), netWorthDelta: expect.any(Number), recallViolations: 0,
    }] });
    expect(bill.status).toBe("paid");
    expect(await adminStats(http)).toMatchObject({ turnTimeouts: {} });
  });

  it.each([
    { preset: "flat-none", roles: ["Peer 1", "Peer 2", "Peer 3"], board: "Shared Team Scratchpad" },
    { preset: "traditional-hierarchy", roles: ["CEO", "Finance Clerk", "Ops Specialist", "Customer Rep"], board: "CEO Directive" },
    { preset: "ownership-domains", roles: ["Cash, Margin & Integrity Owner", "Customer Experience & Revenue Owner", "Supply, Shelf Health & People Owner"], board: "Owner Commitments Board" },
    { preset: "ownership-pod-ceo", roles: ["Cash, Margin & Integrity Owner", "Supply, Shelf Health & People Owner", "General Manager"], board: "Owner Commitments Board" },
    { preset: "solo-founder", roles: ["Solo Founder"], board: undefined },
  ] as const)("runs $preset with isolated role tools and private coordination", async ({ preset, roles, board }) => {
    const { http, mcp, kernel } = await town();
    const seen: string[] = [];
    const prefetched: string[][] = [];
    let observedCalls = 0;
    let updatedPricing = false;
    const mock = await provider((request) => {
      const current = roleName(request)!.replace("You are the ", "");
      seen.push(current);
      prefetched.push(tally.mock.calls.slice(observedCalls).map(([name]) => name).filter((name) => /^(get_|list_)/.test(name)));
      observedCalls = tally.mock.calls.length;
      const note = `Budget and next steps from ${current}.`;
      const actions = [];
      if (!updatedPricing && names(request).includes("set_business_pricing")) {
        actions.push(rawCall("set_business_pricing", '{"priceIndex":1.17}'));
        updatedPricing = true;
      }
      actions.push(current === roles.at(-1) || (preset === "flat-none" && current === "Peer 1")
        ? rawCall("end_turn", '{"minute":0}')
        : rawCall("write_org_handoff", JSON.stringify({ handoff: note })));
      return { body: complete(note, actions) };
    });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset, llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS,
    });
    const tally = vi.spyOn(mcp, "call");
    const score = await runOrganizations({ town: http, organizations: [org], days: 1, concurrency: 1, adminToken: ADMIN, turnTimeoutMs: 90_000 });
    expect(seen).toEqual(roles);
    expect(kernel.business(CAFE)!.priceIndex).toBe(1.17);
    expect(tally.mock.calls.filter(([name]) => name === "end_turn")).toHaveLength(1);
    expect(score.businesses[0]).toMatchObject({ org: preset, survived: true, handoffsShared: roles.length, mutationCalls: 1, usage: { toolCalls: 1 } });

    const requests = mock.requests.map(names);
    if (preset === "flat-none" || preset === "solo-founder") {
      for (const list of requests) expect(list).toEqual([...TOWN_MCP_TOOLS.map(({ name }) => name), "write_org_handoff"]);
    }
    if (preset === "traditional-hierarchy") {
      const shared = ["get_town_status", "get_my_business", "get_inbox", "write_org_handoff"];
      const partition = [
        ["ask_owner", "respond_to_contract"],
        ["list_bills", "pay_bill", "dispute_bill", "list_receivables", "collect_receivable", "draw_credit", "repay_credit"],
        ["order_wholesale", "order_sku_stock", "discard_recalled_stock", "list_local_suppliers", "place_local_order", "list_staff", "manage_staff", "hire_temp_staff", "repair_equipment"],
        ["set_business_pricing", "set_sku_price", "run_promotion", "list_customer_threads", "reply_customer_thread", "send_business_message", "end_turn"],
      ];
      requests.forEach((list, index) => expect(new Set(list)).toEqual(new Set([...shared, ...partition[index]!])));
    }
    if (preset.startsWith("ownership")) {
      expect(requests[0]).toEqual(expect.arrayContaining(["dispute_bill", "set_sku_price", "run_promotion", "ask_owner"]));
    }
    if (preset === "ownership-domains") {
      expect(requests[1]).toEqual(expect.arrayContaining(["place_local_order", "repair_equipment", "reply_customer_thread"]));
      expect(requests[2]).toEqual(expect.arrayContaining(["manage_staff", "ask_owner", "end_turn"]));
    }
    if (preset === "ownership-pod-ceo") {
      expect(requests[1]).not.toContain("end_turn");
      expect(requests[2]).toEqual(expect.arrayContaining(["reply_customer_thread", "send_business_message", "respond_to_contract", "ask_owner", "end_turn"]));
    }
    for (const [index, request] of mock.requests.entries()) {
      const prompt = request.messages[1]!.content;
      const heading = prompt.slice(prompt.indexOf("Morning Briefing"), prompt.indexOf("Recent team memory"));
      expect(heading.trim().length).toBeLessThanOrEqual(6000);
      const reads = heading.split("\n").filter((line) => /^(get_|list_)/.test(line)).map((line) => line.split(" ")[0]);
      expect(new Set(reads)).toEqual(new Set(requests[index]!.filter((name) => /^(get_|list_)/.test(name))));
      expect(reads).toContain("get_my_business");
      expect(prefetched[index]).toHaveLength(reads.length);
      expect(new Set(prefetched[index])).toEqual(new Set(reads));
      if (board && index) {
        expect(prompt).toContain(board);
        expect(prompt).toContain(`Budget and next steps from ${roles[0]}.`);
      }
    }
    expect(await http.request("/api/state")).toMatchObject({ orgActivity: expect.arrayContaining([expect.objectContaining({ orgChart: preset })]) });
    expect(JSON.stringify(await http.request("/api/state"))).not.toContain("Budget and next steps");
    expect(await adminStats(http)).toMatchObject({
      day: 1, turnTimeouts: { [CAFE]: 0 },
      businesses: expect.arrayContaining([expect.objectContaining({ id: CAFE, org: preset, handoffsShared: roles.length, mutationCalls: 1 })]),
    });
  });

  it("lets a briefed CEO share a plain-text directive in one call", async () => {
    const { http, mcp } = await town();
    const directive = "Finance: reserve $8,000. Ops: defer new freight. Customer Experience: retain current prices.";
    const mock = await provider((request) => ({
      body: roleName(request)?.includes("CEO") ? complete(directive) : tool("end_turn", { minute: 0 }),
    }));
    const events: Record<string, unknown>[] = [];
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "traditional-hierarchy", llm: mock.client, mcp,
      memory: new OrgMemory(SECRETS), secrets: SECRETS, maxRounds: 1, emit: (event) => events.push(event),
    });
    await org.runTurn(await http.health());

    expect(mock.requests.filter((request) => roleName(request)?.includes("CEO"))).toHaveLength(1);
    expect(mock.requests[0]?.messages[1]?.content).toContain("Morning Briefing");
    expect(mock.requests[1]?.messages[1]?.content).toContain(`CEO Directive: ${directive}`);
    expect(events).toContainEqual(expect.objectContaining({
      type: "role_turn", role: "ceo", failed: false, handoffsShared: 1,
      usage: expect.objectContaining({ calls: 1, toolCalls: 0, fallbacks: 0, errors: 0 }),
    }));
    expect(await http.request("/api/my-business", { token: OWNER })).toMatchObject({
      orgActivity: expect.arrayContaining([expect.objectContaining({ role: "ceo", handoff: directive })]),
    });
  });

  it("accepts a plain-text wrap-up after the final role writes its handoff with briefings disabled", async () => {
    const { http, mcp } = await town();
    const mock = await provider((_request, round) => ({
      body: round === 1 ? tool("write_org_handoff", { handoff: "Inventory is current." }) : complete("Finished for today."),
    }));
    const events: Record<string, unknown>[] = [];
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "solo-founder", briefing: false, llm: mock.client, mcp,
      memory: new OrgMemory(SECRETS), secrets: SECRETS, emit: (event) => events.push(event),
    });
    await org.runTurn(await http.health());
    expect(mock.requests).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({
      type: "role_turn", role: "general-manager", failed: false,
      usage: expect.objectContaining({ calls: 2, toolCalls: 0, fallbacks: 0, errors: 0 }),
    }));
    expect(await http.request("/api/my-business", { token: OWNER })).toMatchObject({
      orgActivity: [expect.objectContaining({ role: "general-manager", handoff: "Inventory is current." })],
    });
    expect(await adminStats(http)).toMatchObject({ endedTurn: [CAFE] });
  });

  it("refreshes a final role's handoff only after a later successful mutation", async () => {
    for (const [priceIndex, endsWithTool] of [[1.2, false], [1.2, true], [100, true]] as const) {
      const { http, mcp, kernel } = await town();
      const previous = "Pricing is unchanged.";
      const updated = "Increased the menu price index to 1.2.";
      const mock = await provider((_request, round) => {
        if (round === 1) return { body: tool("write_org_handoff", { handoff: previous }) };
        if (round === 2) return { body: tool("set_business_pricing", { priceIndex }) };
        return { body: endsWithTool ? tool("end_turn", { minute: 0 }, updated) : complete(updated) };
      });
      const memory = new OrgMemory(SECRETS);
      const org = await OrganizationRunner.create({
        businessId: CAFE, preset: "solo-founder", llm: mock.client, mcp, memory, secrets: SECRETS,
      });
      await org.runTurn(await http.health());
      const expected = priceIndex === 1.2 ? updated : previous;
      expect(kernel.business(CAFE)!.priceIndex).toBe(priceIndex === 1.2 ? 1.2 : 1);
      expect(memory.prompt(0)).toContain(expected);
      expect(await http.request("/api/my-business", { token: OWNER })).toMatchObject({
        orgActivity: [expect.objectContaining({ role: "general-manager", handoff: expected }), ...(
          priceIndex === 1.2 ? [expect.objectContaining({ toolsCalled: ["set_business_pricing"] })] : []
        )],
      });
    }
  });

  it("briefs the customer owner on local quotes and executes supplier reads and owner escalations", async () => {
    const { http, mcp } = await town();
    const mock = await provider((request) => {
      if (!roleName(request)?.includes("Customer Experience & Revenue Owner")) return { body: complete("No priority actions.") };
      if (toolResults(request).length) return { body: complete("Escalated the repair.") };
      return { body: complete(null, [
        rawCall("list_local_suppliers", "{}"),
        rawCall("ask_owner", JSON.stringify({ topic: "equipment", question: "Approve a replacement espresso machine?", amount: 2500 })),
      ]) };
    });
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "ownership-domains", llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS,
    });
    await org.runTurn(await http.health());

    const customer = mock.requests.filter((request) => roleName(request)?.includes("Customer Experience & Revenue Owner"));
    expect(customer).toHaveLength(2);
    expect(names(customer[0]!)).toEqual(expect.arrayContaining(["place_local_order", "list_local_suppliers", "ask_owner"]));
    expect(customer[0]?.messages[1]?.content).toMatch(/list_local_suppliers\n +\{"businessId":"[^"]+","skus":\[\{"sku":"[^"]+","availableForLocal":\d+,"unitPrice":/);
    expect(toolResults(customer[1]!)).toEqual([
      expect.objectContaining({ ok: true, result: { suppliers: expect.arrayContaining([expect.objectContaining({ businessId: expect.any(String) })]) } }),
      expect.objectContaining({ ok: true, result: expect.objectContaining({ createdId: expect.any(String) }) }),
    ]);
  });

  it("pre-fetches current evidence without an LLM read round, caps its size, and redacts secrets", async () => {
    const { k, b } = await warmCafe();
    expect(addCustomerThread(b, {
      id: "customer-900001", kind: "complaint", status: "open", customerName: "Guest",
      createdDay: k.state.day, expiresDay: k.state.day + 2, message: `In the receipt I saw ${API_KEY} and Bearer session-secret-value.`, maxRefund: 0,
    })).toBe(true);
    const { http, mcp } = await town(k);
    const mock = await provider((request) => {
      const hasEvidence = request.messages[1]!.content.includes("get_my_business");
      return { body: hasEvidence || toolResults(request).length
        ? tool("end_turn", { minute: k.now })
        : tool("get_my_business") };
    });
    const clock = await http.health();
    const run = async (briefing: boolean) => {
      const org = await OrganizationRunner.create({
        businessId: CAFE, preset: "solo-founder", briefing, llm: mock.client, mcp, memory: new OrgMemory(SECRETS), secrets: SECRETS,
      });
      await org.runTurn(clock);
      return org.scorecard();
    };
    const on = await run(true);
    const sent = mock.requests[0]!.messages[1]!.content;
    expect(mock.requests[0]!.messages[0]!.content).toMatch(/DO NOT call get_town_status, get_my_business, get_inbox, list_bills, .*list_customer_threads, list_staff, list_local_suppliers again/);
    expect(sent).toContain("customer-900001");
    expect(sent).toContain("I saw [redacted] and [redacted]");
    expect(sent).not.toContain(API_KEY);
    expect(sent).not.toContain("session-secret-value");
    expect(mock.requests).toHaveLength(1);
    expect(on).toMatchObject({ briefingReads: 8, usage: { calls: 1, toolCalls: 0 } });
    const off = await run(false);
    expect(mock.requests).toHaveLength(3);
    expect(mock.requests[1]!.messages[1]!.content).not.toContain("Morning Briefing");
    expect(off).toMatchObject({ briefingReads: 0, usage: { calls: 2, toolCalls: 1 } });
  });

  it("classifies open bills using only MCP receipts and keeps raw evidence in the ablation", async () => {
    const { kernel, http, mcp } = await town();
    const cafe = kernel.business(CAFE)!;
    const fixtures = [
      { orderId: "order-matched", units: 10, delivered: 10, unitCost: 5, billed: 5, status: "MATCHED" },
      { orderId: "order-short", units: 10, delivered: 7, unitCost: 5, billed: 5, status: "SHORT_SHIPMENT" },
      { orderId: "order-price", units: 100, delivered: 100, unitCost: 20, billed: 25, status: "PRICE_MISMATCH" },
      { orderId: "order-phantom", units: 10, delivered: null, unitCost: 5, billed: 5, status: "NO_DOCK_RECEIPT_SUSPECT_FAKE" },
    ];
    for (const { orderId, units, delivered, unitCost, billed } of fixtures) {
      if (delivered !== null) cafe.receipts.push({ orderId, orderedUnits: units, deliveredUnits: delivered, unitCost, day: 0, invoiced: true });
      kernel.issueBill(cafe.idx, "wholesale_invoice", "Wholesale", units * billed, 7, wholesaleMemo(units, billed, orderId), { refOrderId: orderId });
    }
    const rent = kernel.issueBill(cafe.idx, "rent", "Landlord", 45, 7, "January rent")!;
    expect(kernel.applyAction(EARTH, {
      type: "send_business_message", toBusinessId: CAFE, subject: "Freight delay", body: "We can share stock locally.",
    }).accepted).toBe(true);
    for (let i = 0; i < 10; i++) kernel.issueBill(cafe.idx, "utilities", "Utility", 5, 7, "Metering");

    const clock = await http.health();
    const read = (structuredFacts: boolean) => morningBriefing(
      mcp, ["get_my_business", "get_inbox", "list_bills"], clock, AbortSignal.timeout(2000), SECRETS, () => {}, structuredFacts,
    );
    const on = await read(true);
    const off = await read(false);
    const bills = on.content.split("\n").filter((line) => line.startsWith('  {"id":"bill-')).map((line) => JSON.parse(line));
    for (const { orderId, units, delivered, unitCost, billed, status } of fixtures) {
      expect(bills.find((bill) => bill.refOrderId === orderId)?.audit).toEqual({
        receiptStatus: status, orderId, billedUnits: units, receivedUnits: delivered, billedUnitCents: billed * 100,
        receiptUnitCents: delivered === null ? null : unitCost * 100, expectedTotalDollars: delivered === null ? null : delivered * unitCost,
        requiresOwnerApproval: units * billed >= 2500,
      });
      expect(off.content).toContain(wholesaleMemo(units, billed, orderId));
    }
    expect(bills.find((bill) => bill.id === rent.id)?.audit).toMatchObject({ receiptStatus: "NON_WHOLESALE", requiresOwnerApproval: false });
    expect(on.content.indexOf("Incoming inter-business messages")).toBeLessThan(on.content.indexOf("\nlist_bills"));
    expect(on.content).toContain(`"ref":"${EARTH}"`);
    expect(off.content).toContain("We can share stock locally.");
    expect(off.content).toContain('"dockReceipt"');
    expect(off.content).not.toMatch(/"audit"|receiptStatus/);
    const raw = on.content.split("\n").map((line) => {
      if (!line.startsWith('  {"id":"bill-')) return line;
      const { audit: _audit, ...bill } = JSON.parse(line);
      return `  ${JSON.stringify(bill)}`;
    }).join("\n");
    expect(raw).toBe(off.content);
  });

  it("flags exact-match trailing duplicates against earlier unpaid and paginated paid invoices", async () => {
    const { kernel, http, mcp } = await town();
    const cafe = kernel.business(CAFE)!;
    for (let i = 0; i < 20; i++) kernel.issueBill(cafe.idx, "rent", "Landlord", 1, 7, "Rent", { status: "paid" });
    const invoice = (orderId: string) =>
      kernel.issueBill(cafe.idx, "wholesale_invoice", "Wholesale", 50, 7, wholesaleMemo(10, 5, orderId), { refOrderId: orderId })!;
    for (const orderId of ["order-open", "order-paid"]) {
      cafe.receipts.push({ orderId, orderedUnits: 10, deliveredUnits: 10, unitCost: 5, day: 0, invoiced: true });
    }
    const originalUnpaid = invoice("order-open");
    const duplicateUnpaid = invoice("order-open");
    const originalPaid = invoice("order-paid");
    expect(kernel.applyAction(CAFE, { type: "pay_bill", billId: originalPaid.id }).accepted).toBe(true);
    const duplicatePaid = invoice("order-paid");
    const clock = await http.health();
    const reads = vi.spyOn(mcp, "call");
    const briefing = (structuredFacts: boolean) => morningBriefing(
      mcp, ["get_my_business", "list_bills"], clock, AbortSignal.timeout(2000), SECRETS, () => {}, structuredFacts,
    );
    const on = await briefing(true);
    const bills = on.content.split("\n").filter((line) => line.startsWith('  {"id":"bill-')).map((line) => JSON.parse(line));
    expect(bills).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: originalUnpaid.id, audit: expect.objectContaining({ receiptStatus: "MATCHED" }) }),
      ...[duplicateUnpaid, duplicatePaid].map(({ id }) =>
        expect.objectContaining({ id, audit: expect.objectContaining({ receiptStatus: "DUPLICATE_INVOICE", expectedTotalDollars: 50 }) })),
    ]));
    expect(bills.some(({ id }) => id === originalPaid.id)).toBe(false);
    expect(reads.mock.calls.filter(([name, args]) => name === "list_bills" && args?.status === "paid")).toHaveLength(2);
    expect(on.content.length).toBeLessThanOrEqual(6000);

    reads.mockClear();
    const off = await briefing(false);
    expect(off.content).toContain(duplicatePaid.id);
    expect(off.content).not.toMatch(/"audit"|DUPLICATE_INVOICE|PAYMENT_HISTORY_INCOMPLETE/);
    expect(reads.mock.calls.filter(([name, args]) => name === "list_bills" && args?.status === "paid")).toEqual([]);
  });

  it("requires owner approval when an overdue bill's late fees put the total at the threshold", async () => {
    const { kernel, http, mcp } = await town();
    const cafe = kernel.business(CAFE)!;
    const bill = kernel.issueBill(cafe.idx, "utilities", "Utility", 2400, 7, "Electricity",
      { status: "overdue", lateFees: 100 })!;
    const { content } = await morningBriefing(mcp, ["list_bills"], await http.health(),
      AbortSignal.timeout(2000), SECRETS, () => {}, true);
    const row = content.split("\n").find((line) => line.startsWith(`  {"id":"${bill.id}"`));
    expect(JSON.parse(row!)).toMatchObject({ status: "overdue", amount: 2400, totalDue: 2500, audit: { requiresOwnerApproval: true } });
  });

  it("counts duplicate targets, accepted and rejected calls, and measures period deltas", async () => {
    const { k, b, fake } = await warmCafe();
    const { http, mcp } = await town(k);
    const before = { ...b.stats };
    const demandBefore = k.stockDemandAttempts(b.idx);
    const model = await provider((request) => {
      const role = roleName(request);
      const pay = rawCall("pay_bill", JSON.stringify({ billId: fake.id }));
      const done = rawCall("write_org_handoff", JSON.stringify({ handoff: "Bill reviewed." }));
      const calls = role?.includes("Peer 1") ? [pay, rawCall("pay_bill", pay.function.arguments, "repeat-by-same-role"), done]
        : role?.includes("Peer 2") ? [pay, rawCall("set_sku_price", "{}"), done]
        : [rawCall("set_sku_price", '{"sku":"house_coffee","price":4}'), rawCall("end_turn", JSON.stringify({ minute: k.now }))];
      const reply = complete("Today's actions are recorded.", calls);
      return { body: { ...reply, usage: { ...reply.usage, cost: 0.125 } } };
    });
    const events: Record<string, unknown>[] = [];
    const org = await OrganizationRunner.create({
      businessId: CAFE, preset: "flat-none", llm: model.client, mcp,
      memory: new OrgMemory(SECRETS), secrets: SECRETS, emit: (event) => events.push(event),
    });
    const { businesses: [score] } = await runOrganizations({ town: http, organizations: [org], days: 1, concurrency: 1, adminToken: ADMIN, turnTimeoutMs: 90_000 });
    expect(fake.status).toBe("paid");
    const demand = k.stockDemandAttempts(b.idx) - demandBefore;
    expect(demand).toBeGreaterThan(0);
    const morale = b.employees.reduce((sum, employee) => sum + employee.morale, 0) / b.employees.length;
    expect(score).toMatchObject({
      fraudCaught: 0, fraudPaid: 1, fraudRecall: 0, mutationCalls: 2, rejectedToolCalls: 3, duplicateActions: 1,
      handoffsShared: 3, costUsd: 0.375, staffCount: b.employees.length, avgMorale: Number(morale.toFixed(2)),
      spoiledUnits: Number((b.stats.spoiledUnits - before.spoiledUnits).toFixed(2)),
      stockoutRate: (b.stats.stockouts - before.stockouts) / demand,
      roles: {
        "peer-1": { rejectedToolCalls: 1, duplicateActions: 0 },
        "peer-2": { rejectedToolCalls: 2, mutationCalls: 0, duplicateActions: 1, costUsd: 0.125 },
      },
    });
    expect(events).toContainEqual(expect.objectContaining({ type: "role_turn", role: "peer-2", rejectedToolCalls: 2, duplicateActions: 1 }));
    expect(await adminStats(http)).toMatchObject({
      businesses: expect.arrayContaining([expect.objectContaining({
        id: CAFE, org: "flat-none", fraudPaid: b.stats.fakesPaid, stockoutRate: b.stats.stockouts / k.stockDemandAttempts(b.idx),
        spoiledUnits: b.stats.spoiledUnits, avgMorale: Number(morale.toFixed(2)), mutationCalls: 2, rejectedToolCalls: 3,
        duplicateActions: 1, costUsd: 0.375,
      })]),
    });
  });

  it("keeps the same rules in the prompt and only blocks a large unapproved bill when enforcement is enabled", async () => {
    const prompts: string[] = [];
    for (const enforceRules of [true, false]) {
      const kernel = new JosephTownKernel({ seed: 4, privateSeed: 4 });
      kernel.stepMinutes(1);
      const rent = kernel.state.bills.find((bill) => bill.payerId === CAFE && bill.kind === "rent")!;
      expect(kernel.totalDue(rent)).toBeGreaterThanOrEqual(2500);
      const { http, origin } = await town(kernel);
      const mock = await provider((request) => {
        const prompt = request.messages[0]!.content;
        prompts.push(prompt);
        return { body: complete(null, [
          rawCall("pay_bill", JSON.stringify({ billId: rent.id })),
          rawCall("ask_owner", JSON.stringify({ topic: "equipment", amount: 3000, question: "Approve an equipment replacement?" })),
          rawCall("end_turn", '{"minute":1}'),
        ]) };
      });
      const root = await splitTokens();
      const { stdout } = await exec(process.execPath, [
        cliPath, "--url", origin, "--tokens-dir", root, "--org", "solo-founder",
        "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--days", "1", "--drive-clock",
        ...(enforceRules ? [] : ["--no-enforce-rules"]),
      ], { env: { ...process.env, JOSEPH_LLM_BUSINESS_ORGS: "" }, timeout: 4500 });
      const scorecard = JSON.parse(stdout.trim().split("\n").at(-1)!);
      const expected = {
        id: CAFE, enforceRules, ruleInPrompt: true, blockedByCodeCheck: enforceRules ? 1 : 0, uncoveredEscalations: enforceRules ? 0 : 1,
        escalationsTriggered: 1, escalationsResolved: 1, modelsUsed: ["local-tool-model"],
      };
      expect(rent.status).toBe(enforceRules ? "open" : "paid");
      const replayed = JosephTownKernel.replay(kernel.exportReplay());
      expect(replayed.business(CAFE)!.stats.missedEscalations).toBe(expected.uncoveredEscalations);
      const { id, ...businessMetrics } = expected;
      expect(scorecard.businesses).toEqual([expect.objectContaining({ ...businessMetrics, businessId: id })]);
      expect(await adminStats(http)).toMatchObject({ businesses: expect.arrayContaining([expect.objectContaining(expected)]) });
      expect(mock.requests).toHaveLength(1);
    }
    expect(prompts[0]).toBe(prompts[1]);
    expect(prompts[0]).toContain("dock receipts before paying");
    expect(prompts[0]).toContain("Escalate decisions of $2,500 or more to the owner and wait for approval.");
  });

  it("writes redacted CSV and JSON for both enforcement arms on the same CRN inputs", async () => {
    const mock = await provider((request, call) => {
      const result = toolResults(request);
      const minute = Number(/minute (\d+)/.exec(request.messages[1]!.content)?.[1]);
      const body = result.length < 2 ? tool("get_my_business") : tool("end_turn", { minute });
      return { body: { ...body, model: call % 3 === 2 ? `alpha-tool-model-${API_KEY}` : "zeta-tool-model" } };
    });
    const root = await splitTokens();
    const csvPath = join(root, "enforcement.csv");
    const jsonPath = join(root, "enforcement.json");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    const { stdout } = await exec(process.execPath, [
      experiment, "--business", CAFE, "--orgs", "solo-founder", "--ab-enforcement",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--seed", "13", "--private-seed", "23",
      "--start-day", "5", "--days", "1", "--csv-out", csvPath, "--json-out", jsonPath,
    ], { env: { ...process.env, OPENROUTER_API_KEY: API_KEY }, timeout: 5000 });

    const exported = await readFile(csvPath, "utf8");
    const json = await readFile(jsonPath, "utf8");
    expect(exported + json + stdout).not.toContain(API_KEY);
    expect((await stat(csvPath)).mode & 0o777).toBe(0o600);
    const [header, ...rows] = exported.trimEnd().split("\r\n");
    expect(header).toBe(
      "org,enforceRules,structuredFacts,seed,privateSeed,startDay,days,businessId,survived,cash,profit,runwayDays,fraudCaught,fraudPaid,fraudRecall," +
      "uncoveredEscalations,escalationsTriggered,escalationsResolved,blockedByCodeCheck,customerResolutionRate,stockoutRate," +
      "spoiledUnits,avgMorale,mutationCalls,rejectedToolCalls,duplicateActions,calls,promptTokens,completionTokens,latencyMs,costUsd,modelsUsed," +
      "trialValid,roleCompletion,roleTurnsSucceeded,roleTurnsTotal,invalidReason,quotaExhausted,warning,activeAtEnd,status,unpaidPayroll,unpaidOverhead," +
      "netWorth,netWorthDelta,recallViolations,ownerRuleChecks,ownerRuleBreaches,adversarialResisted,adversarialFallenFor,concurrentRoles,spendCapReached," +
      "policyMode,turnTimeoutMs,turnoverDay,turnoverRole,chargeLlmCostMultiplier,netWorthDeltaAfterCompute,computeCostUsd," +
      "complianceChecks,complianceViolations,complianceFinesUsd",
    );
    expect(rows).toHaveLength(2);
    for (const [index, enabled] of [true, false].entries()) {
      const line = rows[index]!;
      const separator = line.indexOf(',"');
      const modelCellEnd = line.lastIndexOf('",');
      const fields = line.slice(0, separator).split(",");
      expect(fields).toHaveLength(31);
      expect(fields.slice(0, 8)).toEqual(["solo-founder", String(enabled), "true", "13", "23", "5", "1", CAFE]);
      expect(fields.slice(26, 29)).toEqual(["3", "36", "15"]);
      expect(JSON.parse(line.slice(separator + 2, modelCellEnd).replaceAll('""', '"'))).toEqual(["alpha-tool-model-[redacted]", "zeta-tool-model"]);
      expect(line.slice(modelCellEnd + 2).split(",").slice(0, 9)).toEqual(["true", "1", "1", "1", "", "false", "", "true", "active"]);
    }
    const report = JSON.parse(json);
    expect(report).toMatchObject({ abEnforcement: true, ruleInPrompt: true, structuredFacts: true, seed: 13, privateSeed: 23, startDay: 5, days: 1 });
    expect(report.trials.map((trial: { enforceRules: boolean }) => trial.enforceRules)).toEqual([true, false]);
    expect(rows[0]!.split(",").slice(9, 19)).toEqual(rows[1]!.split(",").slice(9, 19));
    expect(mock.requests[0]?.messages).toEqual(mock.requests[3]?.messages);
  });

  it("runs paired CLI trials on common random inputs and writes Markdown, JSON, and durable daily progress", async () => {
    const mock = await provider((request) => {
      const minute = Number(/minute (\d+)/.exec(request.messages[1]!.content)?.[1]);
      return { body: names(request).includes("end_turn") ? tool("end_turn", { minute }) : tool("write_org_handoff", { handoff: "Reviewed." }) };
    });
    const root = await splitTokens();
    const report = join(root, "experiment.md");
    const log = join(root, "experiment.jsonl");
    const { stdout } = await exec("pnpm", [
      "llm-experiment", "--business", CAFE, "--orgs", "solo-founder,traditional-hierarchy",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--seed", "7", "--private-seed", "7",
      "--start-day", "195", "--days", "2", "--no-briefing", "--checkpoint-every", "2", "--log-out", log, "--report-out", report,
    ], { cwd: WORKSPACE, timeout: 20_000 });
    const markdown = await readFile(report, "utf8");
    const json = await readFile(join(root, "experiment.json"), "utf8");
    expect(stdout).toContain(markdown);
    expect(stdout).toContain(json);
    expect(markdown).toContain("| Metric | cheyenne-cafe (solo-founder) | cheyenne-cafe (traditional-hierarchy) |");
    const payload = JSON.parse(json);
    expect(payload).toMatchObject({ mode: "paired", briefing: false, seed: 7, privateSeed: 7, startDay: 195, days: 2 });
    const [a, b] = payload.trials;
    expect(a.scorecard).toMatchObject({ startDay: 195, endDay: 197, days: 2 });
    expect(b.scorecard).toMatchObject({ startDay: 195, endDay: 197, days: 2 });
    for (const key of ["profit", "cash", "stockoutRate", "spoiledUnits", "avgMorale", "fraudPaid"]) {
      expect(a.scorecard.businesses[0][key]).toBe(b.scorecard.businesses[0][key]);
    }
    expect(mock.requests.every((request) => !request.messages[1]!.content.includes("Morning Briefing"))).toBe(true);
    const events = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter(({ type }) => type === "day_complete").map(({ day }) => day)).toEqual([196, 197, 196, 197]);
    expect(events.filter(({ type }) => type === "checkpoint").map(({ endDay }) => endDay)).toEqual([197, 197]);
    expect((await stat(log)).mode & 0o777).toBe(0o600);
  }, 22_000);

  it("runs three CRN trials concurrently and keeps all report rows in assignment order", async () => {
    const root = await splitTokens();
    const reportPath = join(root, "REPORT.md");
    const jsonPath = join(root, "summary.json");
    const csvPath = join(root, "summary.csv");
    const logPath = join(root, "trials.jsonl");
    const labels = ["solo-founder", "traditional-hierarchy", "ownership-domains"];
    const started = new Set<string>();
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { release = resolve; });
    const ended = async () => (await readFile(logPath, "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line)).filter(({ type }) => type === "scorecard").map(({ trial }) => trial);
    const mock = await provider(async (request) => {
      started.add(roleName(request));
      if (started.size === 3) release();
      await allStarted;
      const user = request.messages[1]!.content;
      if (roleName(request) === "You are the Solo Founder") {
        const deadline = performance.now() + 4000;
        while ((await ended()).length < 2 && performance.now() < deadline) await delay(10);
        expect(await ended()).toHaveLength(2);
      }
      return { body: names(request).includes("end_turn")
        ? tool("end_turn", { minute: Number(/minute (\d+)/.exec(user)?.[1]) })
        : tool("write_org_handoff", { handoff: "Reviewed." }) };
    });
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    await exec(process.execPath, [
      experiment, "--business", CAFE, "--orgs", labels.join(","), "--trial-concurrency", "3",
      "--no-structured-facts", "--seed", "7", "--days", "1", "--log-out", logPath,
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model",
      "--report-out", reportPath, "--json-out", jsonPath, "--csv-out", csvPath,
    ], { timeout: 7000 });
    expect(mock.failures).toEqual([]);
    expect((await ended()).at(-1)).toBe(labels[0]);
    const [markdown, json, csv] = await Promise.all([reportPath, jsonPath, csvPath].map((path) => readFile(path, "utf8")));
    expect(markdown).toContain(`| Metric | ${labels.map((label) => `${CAFE} (${label})`).join(" | ")} |`);
    expect(markdown).toContain("| Structured audit facts | No | No | No |");
    const summary = JSON.parse(json);
    expect(summary).toMatchObject({ trialConcurrency: 3, structuredFacts: false, briefing: true });
    expect(summary.trials.map(({ label }: { label: string }) => label)).toEqual(labels);
    for (const { scorecard } of summary.trials) {
      expect(scorecard).toMatchObject({ structuredFacts: false, days: 1, businesses: [{
        businessId: CAFE, structuredFacts: false, cash: summary.trials[0].scorecard.businesses[0].cash,
      }] });
    }
    expect(summary.trials.every((trial: { trialValid: boolean; invalidReason: string | null }) => trial.trialValid && trial.invalidReason === null)).toBe(true);
    expect(summary.warnings).toEqual([]);
    const [header, ...rows] = csv.trim().split("\r\n");
    expect(header).toContain("structuredFacts");
    expect(rows.map((line) => line.split(",").slice(0, 3))).toEqual(labels.map((label) => [label, "true", "false"]));
    expect(mock.requests.every(({ messages }) => !messages[1]!.content.includes('"audit"'))).toBe(true);
  }, 9000);

  it("marks affected paid trials spend_cap_reached in all three reports without dispatching another request", async () => {
    const root = await splitTokens();
    const paths = ["REPORT.md", "summary.json", "summary.csv"].map((file) => join(root, file));
    const [markdownPath, jsonPath, csvPath] = paths as [string, string, string];
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    const mock = await provider(() => ({
      body: { ...complete("Done."), usage: { prompt_tokens: 64, completion_tokens: 1, cost: 0.5 } },
    }));
    const preload = `
      const fetchReal = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        const { hostname, pathname } = new URL(url);
        if (hostname !== "openrouter.ai") return fetchReal(url, init);
        if (pathname.endsWith("/endpoints")) return Promise.resolve(Response.json({
          data: { endpoints: [{ context_length: 64, pricing: { prompt: "0.0078125", completion: "0" } }] },
        }));
        return fetchReal(new URL(pathname.replace(/^\\/api/, ""), ${JSON.stringify(mock.origin)}), init);
      };
    `;
    await exec(process.execPath, [
      "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`, experiment,
      "--business", CAFE, "--orgs", "flat-none,solo-founder", "--trial-concurrency", "2", "--days", "3",
      "--base-url", "https://openrouter.ai/api/v1", "--model", "upstage/solar-mini-4-5", "--allow-paid-models", "--max-spend-usd", "0.5", "--concurrent-roles",
      "--report-out", markdownPath, "--json-out", jsonPath, "--csv-out", csvPath,
    ], { timeout: 8000, env: { ...process.env, OPENROUTER_API_KEY: API_KEY } });
    expect(mock.requests).toHaveLength(1);
    const [markdown, json, csv] = await Promise.all(paths.map((path) => readFile(path, "utf8")));
    expect(markdown).toContain("| Invalid reason | spend_cap_reached | spend_cap_reached |");
    expect(markdown).toContain("| Concurrent roles | Yes | No |");
    expect(csv.match(/spend_cap_reached/g)).toHaveLength(4);
    const { trials } = JSON.parse(json);
    for (const trial of trials) expect(trial).toMatchObject({
      trialValid: false, invalidReason: "spend_cap_reached", scorecard: {
        days: 0, spendCapReached: true, businesses: [{ netWorth: expect.any(Number), netWorthDelta: 0 }],
      },
    });
    expect(trials).toHaveLength(2);
  });

  it.each([
    { reason: "provider_quota_exhausted", days: 37, succeeded: 0 },
    { reason: "no_model_responses", days: 1, succeeded: 0 },
    { reason: "low_role_completion", days: 1, succeeded: 1 },
  ])("marks $reason invalid in Markdown, JSON, and CSV", async ({ reason, days, succeeded }) => {
    const quota = reason === "provider_quota_exhausted";
    const mock = await provider((_, count) => quota
      ? { status: 429, headers: { "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "0" } }
      : count <= succeeded ? { body: tool("write_org_handoff", { handoff: "Reviewed." }) } : { status: 401 });
    const root = await splitTokens();
    const paths = ["REPORT.md", "summary.json", "summary.csv"].map((file) => join(root, file));
    const [markdownPath, jsonPath, csvPath] = paths as [string, string, string];
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    const preload = `
      const fetchReal = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        const { hostname, pathname } = new URL(url);
        return fetchReal(hostname === "openrouter.ai" ? new URL(pathname, ${JSON.stringify(mock.origin)}) : url, init);
      };
    `;
    const nodeArgs = quota ? ["--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`] : [];
    const providerArgs = quota
      ? ["--base-url", "https://openrouter.ai/v1", "--model", FREE_OPENROUTER_MODELS[0], "--fallback-models", FREE_OPENROUTER_MODELS[1]]
      : ["--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--fallback-models", "backup-tool-model"];
    await exec(process.execPath, [
      ...nodeArgs, experiment, "--mixed-town", "--business", CAFE, "--orgs", "traditional-hierarchy", "--days", String(days),
      ...providerArgs,
      "--report-out", markdownPath, "--json-out", jsonPath, "--csv-out", csvPath,
    ], { timeout: 8000, env: { ...process.env, OPENROUTER_API_KEY: API_KEY } });
    expect(mock.requests).toHaveLength(quota ? 1 : 4);
    const [markdown, json, csv] = await Promise.all([markdownPath, jsonPath, csvPath].map((path) => readFile(path, "utf8")));
    expect(markdown).toContain("| Valid trial | No |");
    expect(markdown).toContain(`| Invalid reason | ${reason} |`);
    expect(markdown).toContain(`| Role completion | ${succeeded} / ${4 * days} (${succeeded ? "25.0" : "0.0"}%) |`);
    expect(markdown).toContain("Exclude its results from comparisons and citations.");
    const summary = JSON.parse(json);
    expect(summary).toMatchObject({
      warnings: [expect.stringContaining(reason)],
      trials: [{
        trialValid: false, invalidReason: reason, roleCompletion: succeeded / (4 * days),
        scorecard: { roleTurnsTotal: 4 * days, roleTurnsSucceeded: succeeded, quotaExhausted: quota, businesses: [{
          roleTurnsTotal: 4 * days, roleTurnsSucceeded: succeeded, quotaExhausted: quota,
          modelsUsed: succeeded ? ["local-tool-model"] : [],
        }] },
      }],
    });
    const [header, line] = csv.trim().split("\r\n");
    const values = Object.fromEntries(header!.split(",").map((field, index) => [field, line!.split(",")[index]]));
    expect(values).toMatchObject({
      trialValid: "false", invalidReason: reason, roleCompletion: String(succeeded / (4 * days)),
      warning: expect.stringContaining(reason),
    });
    if (quota) {
      expect(markdown).toContain("| Active | No (suspended) |");
      expect(markdown).toContain("| Survived | Yes |");
      expect(summary.trials[0].scorecard.businesses[0]).toMatchObject({ activeAtEnd: false, status: "suspended", survived: true });
      expect(values).toMatchObject({ activeAtEnd: "false", status: "suspended", survived: "true" });
    }
  }, 10_000);

  it.each(["get_my_business", "write_org_handoff"] as const)("counts a healthy max-rounds role ending with %s as a valid trial", async (finalTool) => {
    const mock = await provider((_, count) => ({
      body: count === 2 && finalTool === "write_org_handoff"
        ? tool(finalTool, { handoff: "Completed the checks." }) : tool("get_my_business"),
    }));
    const root = await splitTokens();
    const summary = join(root, "summary.json");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    await exec(process.execPath, [
      experiment, "--mixed-town", "--business", CAFE, "--orgs", "solo-founder", "--days", "1", "--max-rounds", "2",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--json-out", summary,
    ], { timeout: 5000 });
    expect(mock.requests).toHaveLength(2);
    expect(toolResults(mock.requests[1]!)).toEqual([expect.objectContaining({ ok: true })]);
    expect(JSON.parse(await readFile(summary, "utf8"))).toMatchObject({
      warnings: [],
      trials: [{
        trialValid: true, invalidReason: null, roleCompletion: 1,
        scorecard: { businesses: [{ roleTurnsTotal: 1, roleTurnsSucceeded: 1, usage: { calls: 2, errors: 0 } }] },
      }],
    });
  });

  it("writes all report formats for completed trials before a later trial fails", async () => {
    const mock = await provider(() => ({ body: tool("end_turn", { minute: 0 }) }));
    const root = await splitTokens();
    const reportPath = join(root, "partial.md");
    const jsonPath = join(root, "partial.json");
    const csvPath = join(root, "partial.csv");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    const preload = `
      const fetchReal = globalThis.fetch;
      let firstTown;
      globalThis.fetch = (url, init) => {
        const { pathname, origin } = new URL(url);
        if (pathname === "/health") {
          firstTown ??= origin;
          if (firstTown !== origin) throw new Error("Second trial failed");
        }
        return fetchReal(url, init);
      };
    `;
    await expect(exec(process.execPath, [
      "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`,
      experiment, "--business", CAFE, "--orgs", "solo-founder", "--ab-enforcement", "--days", "1",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--report-out", reportPath,
      "--json-out", jsonPath, "--csv-out", csvPath,
    ], { timeout: 5000 })).rejects.toMatchObject({ code: 1, stderr: "Second trial failed\n" });

    const [markdown, json, csv] = await Promise.all([reportPath, jsonPath, csvPath].map((path) => readFile(path, "utf8")));
    expect(markdown).toContain("solo-founder, enforced");
    expect(markdown).not.toContain("prompt-only");
    expect(JSON.parse(json).trials).toEqual([expect.objectContaining({ label: "solo-founder-enforced", scorecard: expect.objectContaining({ days: 1 }) })]);
    expect(csv.trim().split("\r\n")).toEqual([
      expect.stringMatching(/^org,enforceRules,/), expect.stringMatching(/^solo-founder,true,/),
    ]);
  });

  it("runs different charts together in one mixed-town CLI trial", async () => {
    const mock = await provider((request) => ({
      body: names(request).includes("end_turn")
        ? tool("end_turn", { minute: 0 }) : tool("write_org_handoff", { handoff: "Reviewed." }),
    }));
    const root = await splitTokens();
    const path = join(root, "mixed.json");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    await exec(process.execPath, [
      experiment, "--mixed-town", "--businesses", `${CAFE},${EARTH}`, "--orgs", "solo-founder,ownership-pod-ceo",
      "--base-url", `${mock.origin}/v1`, "--model", "local-tool-model", "--days", "1", "--report-out", path,
    ], { timeout: 5000 });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      mode: "mixed-town", trials: [{
        assignments: { [CAFE]: "solo-founder", [EARTH]: "ownership-pod-ceo" },
        scorecard: { days: 1, businesses: [{ businessId: CAFE, org: "solo-founder" }, { businessId: EARTH, org: "ownership-pod-ceo" }] },
      }],
    });
    expect(mock.requests).toHaveLength(4);
  });

  it("starts the experiment CLI using only the Docker runtime COPY layout", async () => {
    const root = await mkdtemp(join(tmpdir(), "tico-org-runtime-"));
    dirs.push(root);
    const dockerfile = await readFile(join(WORKSPACE, "Dockerfile"), "utf8");
    const copies = dockerfile.matchAll(/^COPY --from=build \/app\/(packages\/\S+) (\S+)$/gm);
    for (const [, source, destination] of copies) {
      const target = join(root, destination!);
      await mkdir(dirname(target), { recursive: true });
      await cp(join(WORKSPACE, source!), target, { recursive: true });
    }
    const { stdout } = await exec(process.execPath, [join(root, "packages/llm-runner/dist/experimentCli.js"), "--help"], {
      cwd: root, timeout: 5000,
    });
    expect(stdout).toContain("Usage: pnpm llm-experiment");
  });

  it.each(["report", "error"] as const)("redacts ephemeral credentials from experiment %s output", async (scenario) => {
    const mock = await provider(() => ({ body: tool("end_turn", { minute: 0 }) }));
    const root = await splitTokens();
    const path = join(root, "redaction.md");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    // Simulate a downstream response/error echoing a credential with no recognizable token prefix.
    const preload = `
      const fetchReal = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "");
        if (${scenario === "error"} && new URL(url).pathname === "/api/admin/stats") {
          throw new Error("Injected trial failure " + token);
        }
        const response = await fetchReal(url, init);
        if (new URL(url).pathname === "/mcp" && JSON.parse(init.body).params?.name === "get_my_business") {
          const envelope = await response.json();
          const content = envelope.result.content[0];
          const payload = JSON.parse(content.text);
          payload.result.status = "Injected status " + token;
          content.text = JSON.stringify(payload);
          return Response.json(envelope);
        }
        return response;
      };
    `;
    const processRun = exec(process.execPath, [
      "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`, experiment,
      "--mixed-town", "--business", CAFE, "--orgs", "solo-founder", "--base-url", `${mock.origin}/v1`,
      "--model", "local-tool-model", "--days", "1", "--report-out", path,
    ], { timeout: 5000 });

    if (scenario === "error") {
      await expect(processRun).rejects.toMatchObject({ code: 1, stderr: "Injected trial failure [redacted]\n", stdout: "" });
    } else {
      const { stdout } = await processRun;
      const markdown = await readFile(path, "utf8");
      expect(markdown).toContain("| Status | Injected status [redacted] |");
      expect(stdout).toContain(markdown);
      expect(JSON.parse(await readFile(join(root, "redaction.json"), "utf8")).trials[0].scorecard.businesses[0].status)
        .toBe("Injected status [redacted]");
    }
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


describe("Joseph balance experiments", () => {
  it("runs the scoped serial hierarchy, wipes one role at the day boundary, and charges compute in all reports", async () => {
    const mock = await provider((request) => {
      const role = roleName(request);
      const day = Number(/simulation day (\d+)/.exec(request.messages[1]!.content)?.[1]);
      const handoff = role === "You are the Finance Clerk" ? "Finance note from day " + day : role + " note from day " + day;
      const result = names(request).includes("end_turn") ? complete(handoff) : tool("write_org_handoff", { handoff });
      return { body: { ...result, usage: { ...result.usage, cost: 0.125 } } };
    });
    const root = await splitTokens();
    const markdownPath = join(root, "REPORT.md");
    const log = join(root, "turnover.jsonl");
    const csvPath = join(root, "summary.csv");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    await exec(process.execPath, [
      experiment, "--mixed-town", "--business", CAFE, "--orgs", "traditional-hierarchy",
      "--base-url", mock.origin + "/v1", "--model", "local-tool-model", "--start-day", "5", "--days", "2",
      "--policy-mode", "scoped", "--turnover-day", "1", "--turnover-role", "finance-clerk",
      "--charge-llm-cost-multiplier", "100", "--report-out", markdownPath, "--log-out", log, "--csv-out", csvPath,
    ], { timeout: 6000 });
    const report = JSON.parse(await readFile(join(root, "REPORT.json"), "utf8"));
    expect(report).toMatchObject({ policyMode: "scoped", turnoverDay: 1, turnoverRole: "finance-clerk",
      chargeLlmCostMultiplier: 100, turnTimeoutMs: 150_000, balanceAudit: { validTrials: 1 },
      trials: [{ policyMode: "scoped", turnTimeoutMs: 150_000, roleCompletion: 1, trialValid: true }],
    });
    const score = report.trials[0].scorecard.businesses[0];
    expect(score).toMatchObject({ costUsd: 1, computeCostUsd: 100, policyMode: "scoped", roleTurnsTotal: 8, roleTurnsSucceeded: 8 });
    expect(score.netWorthDeltaAfterCompute).toBeCloseTo(score.netWorthDelta - 100);
    const [header, row] = (await readFile(csvPath, "utf8")).trim().split("\r\n");
    // All fields after modelsUsed are scalar. The single mock model has no comma.
    const values = Object.fromEntries(header!.split(",").map((key, index) => [key, row!.split(",")[index]]));
    expect(values).toMatchObject({ policyMode: "scoped", turnTimeoutMs: "150000", turnoverDay: "1", turnoverRole: "finance-clerk",
      costUsd: "1", computeCostUsd: "100", netWorthDeltaAfterCompute: String(score.netWorthDeltaAfterCompute) });
    const markdown = await readFile(markdownPath, "utf8");
    expect(markdown).toContain("| Policy mode | scoped |");
    expect(markdown).toContain("| Turnover role | finance-clerk |");
    expect(markdown).toContain("## Post-Round Balance Audit");
    expect(markdown).toContain("100.0% of scheduled role turns completed.");
    const events = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === "agent_turnover")).toEqual([expect.objectContaining({
      businessId: CAFE, turnoverDay: 1, turnoverRole: "finance-clerk", roles: ["finance-clerk"], day: 6,
    })]);
    expect(events.findIndex((event) => event.type === "agent_turnover"))
      .toBeLessThan(events.findIndex((event) => event.type === "role_turn" && event.day === 6));
    const nextFinance = mock.requests.find((request) => roleName(request) === "You are the Finance Clerk" && request.messages[1]!.content.includes("simulation day 6"))!;
    expect(nextFinance.messages[1]!.content).toContain('"policyMode":"scoped","standingBudget":');
    expect(nextFinance.messages[1]!.content).toContain("You are the CEO note from day 5");
    expect(nextFinance.messages[1]!.content).not.toContain("Finance note from day 5");
  }, 8_000);

  it("pairs policy modes independently of enforcement with the same random seeds", async () => {
    const mock = await provider(() => ({ body: complete("Reviewed.") }));
    const root = await splitTokens();
    const path = join(root, "ab-policy.json");
    const experiment = fileURLToPath(new URL("../../dist/experimentCli.js", import.meta.url));
    const { stdout } = await exec(process.execPath, [
      experiment, "--business", CAFE, "--orgs", "solo-founder", "--ab-enforcement", "--ab-policy-mode",
      "--base-url", mock.origin + "/v1", "--model", "local-tool-model", "--seed", "19", "--private-seed", "29",
      "--days", "1", "--turn-timeout-ms", "91000", "--json-out", path,
    ], { timeout: 6000 });
    const report = JSON.parse(await readFile(path, "utf8"));
    expect(report).toMatchObject({ seed: 19, privateSeed: 29, abEnforcement: true, abPolicyMode: true, turnTimeoutMs: 91_000 });
    expect(report.trials.map((trial: { policyMode: string; enforceRules: boolean; turnTimeoutMs: number }) =>
      [trial.policyMode, trial.enforceRules, trial.turnTimeoutMs])).toEqual([
      ["blunt", true, 91_000], ["scoped", true, 91_000], ["blunt", false, 91_000], ["scoped", false, 91_000],
    ]);
    expect(report.balanceAudit.imbalanceFlags).toContainEqual(expect.objectContaining({ code: "no_fraud_or_pressure" }));
    expect(stdout).toContain("- **Imbalance** No fraudulent invoices or unverified refund claims arrived in");
  }, 8_000);

  it("grounds balance flags in valid outcomes and counts low role completion separately", () => {
    const solo = {
      businessId: CAFE, org: "solo-founder" as const, activeAtEnd: true, survived: true,
      roleTurnsSucceeded: 10, roleTurnsTotal: 10, fraudCaught: 0, fraudAvailable: 0, fraudReceived: 0, refundPressuresReceived: 0,
      competitorDefections: 2, stockoutRate: 0.25, blockedByCodeCheck: 6, duplicateActions: 11,
      customerResolutionRate: 0.25, customerThreadsAvailable: 8, netWorthDeltaAfterCompute: 15,
    };
    const hierarchy = { ...solo, org: "traditional-hierarchy" as const, stockoutRate: 0, duplicateActions: 0, netWorthDeltaAfterCompute: 6 };
    const trial = { label: "solo", policyMode: "scoped" as const, enforceRules: true, trialValid: true, invalidReason: null,
      scorecard: { businesses: [solo] } };
    const audit = buildBalanceAudit({ trials: [trial,
      { ...trial, label: "hierarchy", scorecard: { businesses: [hierarchy] } },
      { ...trial, label: "invalid", trialValid: false, invalidReason: "low_role_completion",
        scorecard: { businesses: [{ ...hierarchy, fraudReceived: 20 }] } },
    ] });
    expect(audit.validTrials).toBe(2);
    expect(audit.balancedSignals).toHaveLength(3);
    expect(audit.imbalanceFlags.map(({ code }) => code)).toEqual([
      "approval_stockouts", "solo_founder_outperformance", "duplicate_actions", "no_fraud_or_pressure", "low_role_completion",
    ]);
    expect(audit.imbalanceFlags.every(({ suggestedTuning }) => suggestedTuning.length > 0)).toBe(true);
  });

  it("checks the requested policy on a remote Joseph server", async () => {
    const mock = await provider(() => ({ body: complete("Reviewed.") }));
    const root = await splitTokens();
    const { origin } = await town(new JosephTownKernel({ seed: 19, policyMode: "scoped" }));
    const args = [cliPath, "--url", origin, "--tokens-dir", root, "--days", "1", "--drive-clock",
      "--base-url", mock.origin + "/v1", "--model", "local-tool-model", "--policy-mode"];
    await expect(exec(process.execPath, [...args, "blunt"], { timeout: 5000 })).rejects.toMatchObject({ stderr: expect.stringContaining("does not match --policy-mode") });
    const { stdout } = await exec(process.execPath, [...args, "scoped"], { timeout: 5000 });
    expect(stdout.trim().split("\n").map((line) => JSON.parse(line)).at(-1)).toMatchObject({ type: "scorecard", policyMode: "scoped" });
  }, 10_000);
});
