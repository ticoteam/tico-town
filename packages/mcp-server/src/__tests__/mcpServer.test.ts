import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CityKernel, TICO_TOWN_MCP_TOOLS, type ReplayLog, type WorldState } from "@tico-town/kernel";
import { describe, expect, it } from "vitest";
import {
  JSON_RPC_ERROR,
  MCP_PROTOCOL_VERSION,
  createMcpRequestHandler,
  createScriptedWorldTick,
  type McpRequestHandler,
} from "../index.js";

function setup() {
  const kernel = CityKernel.createHarborFlats(42);
  return { kernel, handle: createMcpRequestHandler(kernel, "tico-garage", { onTick: createScriptedWorldTick() }) };
}

let nextId = 1;
function callTool(handle: McpRequestHandler, name: string, args?: unknown) {
  const response = handle({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
  if (!response || !("result" in response)) throw new Error(`Expected a result: ${JSON.stringify(response)}`);
  const result = response.result as { content: Array<{ type: string; text: string }>; isError: boolean };
  return { isError: result.isError, payload: JSON.parse(result.content[0].text) };
}

function simTick(handle: McpRequestHandler, params: Record<string, unknown> = {}) {
  return handle({ jsonrpc: "2.0", id: nextId++, method: "sim/tick", params });
}

describe("MCP request handler", () => {
  it("initialize, notifications/initialized, ping, and tools/list", () => {
    const { handle } = setup();
    expect(handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: { name: "tico-town", version: "0.1.0" },
        capabilities: { tools: {} },
      },
    });
    expect(handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(handle({ jsonrpc: "2.0", id: "p", method: "ping" })).toEqual({ jsonrpc: "2.0", id: "p", result: {} });
    expect(handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: TICO_TOWN_MCP_TOOLS },
    });
  });

  it("tools/call places a valid order as the configured actor, with no transport latency", () => {
    const { kernel, handle } = setup();
    const { isError, payload } = callTool(handle, "place_supply_order", { quantity: 1, rush: true });
    expect(isError).toBe(false);
    expect(payload.result.actor).toBe("tico-garage");
    expect(payload.result).not.toHaveProperty("latencyMs");
    expect(kernel.getState().orders).toHaveLength(1);
  });

  it("tools/call reports spending-cap refusals as tool errors", () => {
    const { kernel, handle } = setup();
    const { isError, payload } = callTool(handle, "place_supply_order", { quantity: 3, rush: true });
    expect(isError).toBe(true);
    expect(payload.error).toContain("maxSpendPerOrder");
    expect(kernel.getState().orders).toHaveLength(0);
    expect(kernel.getMetrics().invalidActionsBlocked).toBe(1);
  });

  it("tools/call validates arguments against the tool inputSchema before the kernel sees them", () => {
    const { kernel, handle } = setup();
    const fractional = callTool(handle, "post_delivery_job", { orderId: "ord-1", payout: 0.5 });
    expect(fractional.isError).toBe(true);
    expect(fractional.payload.error).toContain("payout must be >= 1");

    expect(callTool(handle, "place_supply_order", { quantity: 1.5, rush: true }).payload.error).toContain("integer");
    expect(callTool(handle, "place_supply_order", { quantity: "two", rush: true }).isError).toBe(true);
    expect(callTool(handle, "place_supply_order", { rush: true }).payload.error).toContain("quantity");
    expect(callTool(handle, "set_repair_price", { price: 900 }).payload.error).toContain("<= 500");
    expect(
      callTool(handle, "handle_late_delivery", { repairId: "rep-3", resolution: "ignore" }).payload.error,
    ).toContain("one of");
    expect(kernel.getActions()).toHaveLength(0);
  });

  it("tools/call rejects unknown tools and malformed params with -32602", () => {
    const { handle } = setup();
    const unknown = handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "steal_battery" } });
    expect(unknown).toMatchObject({ id: 3, error: { code: JSON_RPC_ERROR.INVALID_PARAMS } });

    const noName = handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} });
    expect(noName).toMatchObject({ id: 4, error: { code: JSON_RPC_ERROR.INVALID_PARAMS } });

    const badArgs = handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "place_supply_order", arguments: [1] },
    });
    expect(badArgs).toMatchObject({ id: 5, error: { code: JSON_RPC_ERROR.INVALID_PARAMS } });
  });

  it("returns JSON-RPC errors for parse failures, invalid requests, and unknown methods", () => {
    const { handle } = setup();
    expect(handle("{not json")).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: JSON_RPC_ERROR.PARSE_ERROR, message: "Parse error" },
    });
    expect(handle({ jsonrpc: "1.0", id: 1, method: "ping" })).toMatchObject({
      id: 1,
      error: { code: JSON_RPC_ERROR.INVALID_REQUEST },
    });
    expect(handle([])).toMatchObject({ id: null, error: { code: JSON_RPC_ERROR.INVALID_REQUEST } });
    expect(handle({ jsonrpc: "2.0", id: 9, method: "resources/list" })).toMatchObject({
      id: 9,
      error: { code: JSON_RPC_ERROR.METHOD_NOT_FOUND },
    });
    expect(handle({ jsonrpc: "2.0", method: "notifications/cancelled" })).toBeNull();
  });

  it("rejects requests without a usable id before touching the kernel", () => {
    const { kernel, handle } = setup();
    const order = { name: "place_supply_order", arguments: { quantity: 1, rush: true } };
    expect(handle({ jsonrpc: "2.0", id: null, method: "tools/call", params: order })).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERROR.INVALID_REQUEST },
    });
    expect(handle({ jsonrpc: "2.0", method: "tools/call", params: order })).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERROR.INVALID_REQUEST },
    });
    expect(handle({ jsonrpc: "2.0", id: Number.POSITIVE_INFINITY, method: "ping" })).toMatchObject({
      error: { code: JSON_RPC_ERROR.INVALID_REQUEST },
    });
    expect(handle({ jsonrpc: "2.0", id: 1, method: "notifications/initialized" })).toMatchObject({
      id: 1,
      error: { code: JSON_RPC_ERROR.INVALID_REQUEST },
    });
    expect(kernel.getActions()).toHaveLength(0);
    expect(kernel.getState().orders).toHaveLength(0);
  });

  it("rejects non-object params with -32602", () => {
    const { handle } = setup();
    expect(handle({ jsonrpc: "2.0", id: 1, method: "ping", params: null })).toMatchObject({
      id: 1,
      error: { code: JSON_RPC_ERROR.INVALID_PARAMS },
    });
    expect(handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: [] })).toMatchObject({
      id: 2,
      error: { code: JSON_RPC_ERROR.INVALID_PARAMS },
    });
  });

  it("sim/tick drives late-delivery recovery for the client's garage", () => {
    const { kernel, handle } = setup();
    expect(callTool(handle, "place_supply_order", { quantity: 1, rush: true }).isError).toBe(false);
    expect(simTick(handle)).toMatchObject({ result: { minute: 8 * 60 + 5 } });
    const job = kernel.getState().jobs[0];
    expect(job.status).toBe("accepted");

    expect(simTick(handle, { delayMinutes: 60 })).toMatchObject({ error: { code: JSON_RPC_ERROR.INVALID_PARAMS } });
    expect(simTick(handle, { forceLateJobId: "job-404" })).toMatchObject({
      error: { code: JSON_RPC_ERROR.INVALID_PARAMS },
    });
    expect(simTick(handle, { minutes: 0 })).toMatchObject({ error: { code: JSON_RPC_ERROR.INVALID_PARAMS } });
    expect(kernel.getState().minute).toBe(8 * 60 + 5);

    simTick(handle, { forceLateJobId: job.id, delayMinutes: 60 });
    while (kernel.getState().minute < 8 * 60 + 40) simTick(handle);
    expect(kernel.getState().garage.batteries).toBe(0);

    const recovery = callTool(handle, "handle_late_delivery", { repairId: "rep-3", resolution: "reschedule" });
    expect(recovery.isError).toBe(false);
    expect(kernel.getState().garage.repairs.find((r) => r.id === "rep-3")?.status).toBe("rescheduled");

    const replayed = CityKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
    expect(replayed.getState()).toEqual(kernel.getState());
  });
});

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function runCli(args: string[], messages: unknown[]) {
  const child = spawn(process.execPath, [CLI, ...args]);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdin.on("error", () => {}); // the CLI may exit before reading stdin
  child.stdin.end(`${messages.map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join("\n")}\n`);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr })),
  );
}

describe("stdio CLI", () => {
  it("delivers an ordered battery across sim/tick calls and writes a verifiable replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-mcp-"));
    const replayPath = join(dir, "replay.json");
    const ticks = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ jsonrpc: "2.0", id: from + i, method: "sim/tick" }));
    const getState = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "get_world_state" },
    });

    const { code, stdout } = await runCli(
      ["--seed", "11", "--actor", "stdio-agent", "--replay-out", replayPath],
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "place_supply_order", arguments: { quantity: 1, rush: true } },
        },
        ...ticks(100, 8), // 08:40: two repairs used the starting stock
        getState(4),
        ...ticks(200, 4), // 09:00: the rush battery has arrived
        getState(5),
        "not json",
      ],
    );
    expect(code).toBe(0);

    const responses = stdout.trim().split("\n").map((line) => JSON.parse(line));
    const byId = new Map(responses.map((r) => [r.id, r]));
    expect(responses).toHaveLength(2 + 1 + 8 + 1 + 4 + 1 + 1);
    expect(byId.get(1).result.serverInfo.name).toBe("tico-town");
    expect(byId.get(2).result.tools).toHaveLength(TICO_TOWN_MCP_TOOLS.length);
    expect(byId.get(3).result.isError).toBe(false);
    expect(byId.get(203).result.minute).toBe(9 * 60);
    expect(byId.get(null).error.code).toBe(JSON_RPC_ERROR.PARSE_ERROR);

    const stateAt = (id: number): WorldState => JSON.parse(byId.get(id).result.content[0].text).result;
    const before = stateAt(4);
    const after = stateAt(5);
    expect(before.orders[0].status).not.toBe("delivered");
    expect(after.orders[0].status).toBe("delivered");
    expect(after.jobs[0]).toMatchObject({ status: "completed", acceptedBy: "driver-player", actualPayout: 35 });
    expect(after.garage.batteries).toBeGreaterThan(before.garage.batteries);

    expect(readdirSync(dir)).toEqual(["replay.json"]);
    const replay = JSON.parse(readFileSync(replayPath, "utf8")) as ReplayLog;
    expect(replay.initialState.seed).toBe(11);
    expect(replay.actions.map((a) => a.actor)).toEqual(["stdio-agent", "scripted-supplier", "driver-player"]);
    expect(CityKernel.fromReplay(replay).getState()).toEqual(after);
  });

  it("fails fast on an unusable --replay-out before serving any request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tico-town-mcp-"));
    const { code, stdout, stderr } = await runCli(
      ["--replay-out", join(dir, "missing", "replay.json")],
      [{ jsonrpc: "2.0", id: 1, method: "ping" }],
    );
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Cannot write --replay-out");
    expect(readdirSync(dir)).toEqual([]);
  });
});
