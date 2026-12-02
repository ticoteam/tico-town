import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: process.env.JOSEPH_URL ?? "http://127.0.0.1:8787" },
    "view-url": { type: "string", default: process.env.JOSEPH_VIEW_URL },
    "admin-token-file": { type: "string", default: "/run/tico-town/admin.token" },
    minutes: { type: "string", default: process.env.JOSEPH_TICK_MINUTES ?? "60" },
    "timeout-ms": { type: "string", default: process.env.JOSEPH_TICK_TIMEOUT_MS ?? "120000" },
    "interval-ms": { type: "string", default: process.env.JOSEPH_TICK_INTERVAL_MS ?? "0" },
    days: { type: "string", default: process.env.JOSEPH_RUN_DAYS ?? "3" },
    jsonl: { type: "string" },
  },
});

function integer(name, min, max) {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer in ${min}..${max}.`);
  return value;
}

function origin(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Joseph URLs must be HTTP(S) origins.");
  }
  return url.origin;
}

async function run() {
  const base = origin(values.url);
  const view = origin(values["view-url"] ?? base);
  const minutes = integer("minutes", 1, 1440);
  const timeoutMs = integer("timeout-ms", 1, 600000);
  const intervalMs = integer("interval-ms", 0, 600000);
  const days = integer("days", 1, 1430);
  const token = readFileSync(values["admin-token-file"], "utf8").trim();
  if (token.length < 16) throw new Error("A Joseph admin token file is required.");

  async function health() {
    const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Health returned HTTP ${response.status}.`);
    const info = await response.json();
    if (info.town !== "joseph-or" || !Number.isSafeInteger(info.absoluteMinute)) throw new Error("Expected a Joseph server exposing absoluteMinute.");
    return info;
  }

  let state = await health();
  const endDay = state.day + days;
  process.stderr.write(`God View ${view}/?live=1\nMy Business ${view}/?live=1#business\n`);

  while (!state.finished && state.day < endDay) {
    const started = Date.now();
    const step = Math.min(minutes, 1440 - state.minute);
    let response;
    let result;
    try {
      response = await fetch(`${base}/api/tick`, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ minutes: step, waitForBarrier: true, requireAllTurns: true, timeoutMs, expectedAbsoluteMinute: state.absoluteMinute }),
        signal: AbortSignal.timeout(timeoutMs + 10000),
      });
      result = await response.json();
    } catch {
      const current = await health().catch(() => null);
      const observed = current ? `current minute ${current.absoluteMinute}` : "clock unavailable";
      throw new Error(`Tick response unavailable at minute ${state.absoluteMinute} (${observed}). Driver stopped.`);
    }
    if (!response.ok) {
      const waiting = result.timedOut?.length ? ` Waiting for ${result.timedOut.join(", ")}.` : "";
      throw new Error(`Tick returned HTTP ${response.status} at minute ${state.absoluteMinute}.${waiting}`);
    }
    if (result.day > state.day || result.finished) {
      const { kpis, finished, absoluteMinute, turnTimeouts } = result;
      const total = kpis.aliveBusinesses + kpis.closedBusinesses;
      const line = `${JSON.stringify({ ...kpis, absoluteMinute, finished, survivalRate: kpis.aliveBusinesses / total, turnTimeouts })}\n`;
      process.stdout.write(line);
      if (values.jsonl) appendFileSync(values.jsonl, line, { mode: 0o600 });
    }
    state = result;
    if (!state.finished && state.day < endDay) await delay(Math.max(0, intervalMs - (Date.now() - started)));
  }
}

run().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
