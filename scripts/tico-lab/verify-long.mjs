/**
 * Run functional checks that follow CPU or wall-time assertions in the normal suites.
 * Keep the normal suites as the source of pass/fail for performance.
 * Use a dedicated cloud machine after building the kernel and server.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JosephTownKernel, loadJosephOregonPack, dispatchTownMcpTool, MarketKernel,
  createScriptedMarketAgents, runMarketAgentTurn, marketMcpTools,
  dispatchMarketMcpTool, MCP_MAX_PAYLOAD_BYTES,
} from "../../packages/kernel/dist/index.js";

function fourYears() {
  const pack = loadJosephOregonPack();
  const cfg = { seed: 1, privateSeed: 918_273_645 };
  const k = new JosephTownKernel(cfg, pack);
  let sales = 0;
  const start = process.cpuUsage();
  for (let i = 0; i < k.totalDays; ++i) {
    k.stepMinutes(1439);
    sales += k.business("cheyenne-cafe").today.sales;
    k.stepMinutes(1);
  }
  const cpu = process.cpuUsage(start);
  assert(k.finished);
  assert.equal(k.state.day, 1461);
  assert.equal(k.getDailyHashes().length, 1461);
  const status = dispatchTownMcpTool(k, "cheyenne-cafe", "get_town_status").result;
  assert.equal(status.day, 1461);
  assert.equal(status.time, "00:00");
  assert.equal(status.absoluteMinute, k.now);
  const active = k.kpis().aliveBusinesses;
  assert(active >= 35);
  const naive = new JosephTownKernel({ ...cfg, baseline: "naive" }, pack);
  naive.runDays(1461);
  assert(naive.kpis().aliveBusinesses <= active - 10);
  const replay = JosephTownKernel.replay(JSON.parse(JSON.stringify(k.exportReplay())), pack);
  assert.equal(replay.hashState(true), k.hashState(true));
  const misses = k.business("cheyenne-cafe").stats.stockouts;
  assert(misses / (sales + misses) < 0.05);
  return { active, naive: naive.kpis().aliveBusinesses, sales, misses, hashes: 1461,
    cpuMs: (cpu.user + cpu.system) / 1000, end: k.hashState(true) };
}

function scale() {
  const start = performance.now();
  const k = MarketKernel.createTicoTown(2026, { scaleCount: 1000, enableMacro: true });
  const agents = createScriptedMarketAgents(k.getReadOnlyView());
  for (let i = 0; i < 288; ++i) {
    runMarketAgentTurn(k, agents);
    k.tick(5);
  }
  const elapsedMs = Math.round(performance.now() - start);
  const v = k.getReadOnlyView();
  assert.equal(v.entities.length, 1000);
  assert.equal(v.cohorts.populationSize, 12000);
  assert(v.cohorts.served > 1000);
  assert(v.finance.receivables.length);
  const reads = marketMcpTools({ bills: true, finance: true, capacity: true }).map(t => t.name)
    .filter(n => /^(get|list|search)_/.test(n));
  assert.equal(reads.length, 7);
  let largest = 0;
  for (const type of ["stand", "courier", "supplier"]) {
    const id = v.entities.find(e => e.type === type).id;
    for (const tool of reads) {
      const res = dispatchMarketMcpTool(k, id, tool, {});
      assert(res.ok);
      const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "\u0001".repeat(128),
        result: { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok } }));
      assert(bytes <= MCP_MAX_PAYLOAD_BYTES);
      largest = Math.max(largest, bytes);
    }
  }
  return { served: v.cohorts.served, largest, reads: reads.length * 3, elapsedMs };
}

async function handoff() {
  const dir = mkdtempSync(join(tmpdir(), "verify-town-"));
  const cli = fileURLToPath(new URL("../../packages/mcp-server/dist/httpCli.js", import.meta.url));
  const path = join(dir, "handoff.json"), split = join(dir, "split"), id = "cheyenne-cafe";
  const start = performance.now();
  const child = spawn(process.execPath, [cli, "--town", "joseph-or", "--port", "0",
    "--seed", "7", "--private-seed", "7", "--start-day", "195", "--mcp-businesses", id,
    "--tokens-dir", split, "--replay-out", path]);
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  try {
    const base = await new Promise((resolve, reject) => {
      let log = "";
      child.stderr.setEncoding("utf8").on("data", part => {
        log += part;
        const url = /on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(log);
        if (url) resolve(url[1]);
      });
      closed.then(() => reject(new Error("CLI exited before startup")), reject);
    });
    const readyMs = Math.round(performance.now() - start);
    const h = await (await fetch(base + "/health")).json();
    assert.equal(h.day, 195);
    assert.equal(h.absoluteMinute, 195 * 1440);
    const k = new JosephTownKernel({ seed: 7, privateSeed: 7 });
    k.runDays(195);
    const token = readFileSync(join(split, "admin.token"), "utf8").trim();
    const stats = await (await fetch(base + "/api/admin/stats", {
      headers: { Authorization: "Bearer " + token },
    })).json();
    const row = stats.businesses.find(b => b.id === id);
    assert.equal(row.controller, "mcp");
    assert.equal(row.cash, k.business(id).cash);
    child.kill("SIGTERM");
    assert.equal(await closed, 0);
    const log = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(log.timeline.at(-1), { t: "controller", minute: 195 * 1440, controller: "mcp", businessId: id });
    assert.equal(JosephTownKernel.replay(log).state.day, 195);
    return { day: 195, readyMs, fullCheckMs: Math.round(performance.now() - start) };
  } finally {
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const check of [handoff, scale, fourYears]) {
  const metrics = await check();
  console.log(JSON.stringify({ check: check.name, functional: true, ...metrics }));
}
