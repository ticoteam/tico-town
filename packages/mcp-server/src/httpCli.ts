#!/usr/bin/env node
/**
 * Tico Town market over HTTP: one `POST /mcp` endpoint, scoped by bearer token.
 * Usage: tico-town-market-http [--port 8787] [--host 127.0.0.1] [--seed 1] [--weather mild|sunny_hot|rainy|dynamic]
 *          [--entities a,b,...] [--mcp-entities a,b,...] [--tokens-file tokens.json]
 *          [--tokens-out tokens.json] [--admin-token-file <path> | --admin-token <t>]
 *          [--cors-origin http://localhost:5173]
 *          [--replay-out replay.json] [--bills] [--macro] [--private-seed <n>] [--turn-barrier] [--turn-timeout-ms 30000]
 * --macro adds credit, catering receivables, owner asks, capacity, and 12,000 cohort citizens (implies --bills).
 * With --bills or --macro, hidden outcomes use a random private seed unless --private-seed pins one (it is kept in --replay-out).
 * Token files map entity id → token: { "sunny-squeeze": "<token>", ... }.
 * Without --tokens-file, tokens are generated for --mcp-entities (default: all) and printed to stderr
 * (or written to --tokens-out with mode 0600). Entities without a token run scripted baselines on /api/tick.
 * Prefer --admin-token-file over --admin-token: a value on the command line is visible in the process list.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { parseArgs } from "node:util";
import { MarketKernel, WEATHERS, type Weather } from "@tico-town/kernel";
import { MIN_TOKEN_LENGTH, createMarketHttpServer } from "./httpServer.js";
import { writePrivateFileAtomic } from "./privateFile.js";

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    port: { type: "string", default: "8787" },
    host: { type: "string", default: "127.0.0.1" },
    seed: { type: "string", default: "1" },
    weather: { type: "string", default: "mild" },
    entities: { type: "string" },
    "mcp-entities": { type: "string" },
    "tokens-file": { type: "string" },
    "tokens-out": { type: "string" },
    "admin-token": { type: "string" },
    "admin-token-file": { type: "string" },
    "cors-origin": { type: "string" },
    "replay-out": { type: "string" },
    "allow-insecure-bind": { type: "boolean", default: false },
    bills: { type: "boolean", default: false },
    macro: { type: "boolean", default: false },
    "private-seed": { type: "string" },
    "turn-barrier": { type: "boolean", default: false },
    "turn-timeout-ms": { type: "string", default: "30000" },
  },
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
if (!LOOPBACK_HOSTS.has(values.host) && !values["allow-insecure-bind"] && process.env.TICO_TOWN_ALLOW_INSECURE_BIND !== "1") {
  fail(
    `Refusing plaintext HTTP bind on non-loopback host "${values.host}". Use TLS termination and pass --allow-insecure-bind (or TICO_TOWN_ALLOW_INSECURE_BIND=1) on trusted private networks.`,
  );
}

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Invalid --port: ${values.port}`);
const seed = Number(values.seed);
if (!Number.isInteger(seed)) fail(`Invalid --seed: ${values.seed}`);
const hiddenOutcomes = values.bills || values.macro;
if (values["private-seed"] !== undefined && !hiddenOutcomes) fail("--private-seed needs --bills or --macro.");
// Fakes, short shipments, and catering defaults come from a private seed, random unless pinned, so
// knowing the public --seed never tells an agent which bills are fake.
const privateSeed = values["private-seed"] !== undefined ? Number(values["private-seed"]) : randomBytes(4).readUInt32BE(0);
if (!Number.isInteger(privateSeed)) fail(`Invalid --private-seed: ${values["private-seed"]}`);
const dynamicWeather = values.weather === "dynamic";
if (!dynamicWeather && !(WEATHERS as readonly string[]).includes(values.weather)) {
  fail(`Invalid --weather: ${values.weather} (expected ${WEATHERS.join("|")}|dynamic)`);
}
const turnTimeoutMs = Number(values["turn-timeout-ms"]);
if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > 600_000) {
  fail(`Invalid --turn-timeout-ms: ${values["turn-timeout-ms"]} (expected 1..600000)`);
}
const list = (raw: string | undefined) => raw?.split(",").map((s) => s.trim()).filter(Boolean);

let kernel: MarketKernel;
try {
  kernel = MarketKernel.createTicoTown(seed, {
    ...(dynamicWeather ? {} : { weather: values.weather as Weather }),
    entityIds: list(values.entities),
    ...(values.bills ? { enableBills: true } : {}),
    ...(values.macro ? { enableMacro: true } : {}),
    ...(hiddenOutcomes ? { privateSeed } : {}),
  });
} catch (err) {
  fail((err as Error).message);
}
const entityIds = kernel.getState().entities.map((e) => e.id);

// entity id → token
let byEntity: Record<string, string>;
if (values["tokens-file"]) {
  try {
    const parsed: unknown = JSON.parse(readFileSync(values["tokens-file"], "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("expected a JSON object");
    byEntity = parsed as Record<string, string>;
  } catch (err) {
    fail(`Cannot read --tokens-file: ${(err as Error).message}`);
  }
} else {
  const mcpEntities = list(values["mcp-entities"]) ?? entityIds;
  byEntity = Object.fromEntries(mcpEntities.map((id) => [id, randomBytes(24).toString("base64url")]));
}

const tokens = new Map<string, string>();
for (const [entityId, token] of Object.entries(byEntity)) {
  if (!entityIds.includes(entityId)) fail(`Token for unknown entity: ${entityId}`);
  if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) {
    fail(`Token for ${entityId} must be a string of at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  if (tokens.has(token)) fail("Every entity needs its own token.");
  tokens.set(token, entityId);
}

if (values["admin-token"] !== undefined && values["admin-token-file"] !== undefined) {
  fail("Use --admin-token or --admin-token-file, not both.");
}
let givenAdminToken = values["admin-token"];
if (values["admin-token-file"] !== undefined) {
  try {
    givenAdminToken = readFileSync(values["admin-token-file"], "utf8").trim();
  } catch (err) {
    fail(`Cannot read --admin-token-file: ${(err as Error).message}`);
  }
  if (givenAdminToken.length < MIN_TOKEN_LENGTH) {
    fail(`--admin-token-file must hold a token of at least ${MIN_TOKEN_LENGTH} characters.`);
  }
}
const adminToken = givenAdminToken ?? randomBytes(24).toString("base64url");

if (!values["tokens-file"]) {
  if (values["tokens-out"]) {
    try {
      writePrivateFileAtomic(values["tokens-out"], `${JSON.stringify(byEntity, null, 2)}\n`);
    } catch (err) {
      fail(`Cannot write --tokens-out: ${(err as Error).message}`, 1);
    }
    process.stderr.write(`Wrote ${tokens.size} entity tokens to ${values["tokens-out"]}\n`);
  } else {
    process.stderr.write(`Entity tokens (Authorization: Bearer <token>):\n${JSON.stringify(byEntity, null, 2)}\n`);
  }
}
if (givenAdminToken === undefined) {
  if (values["tokens-out"]) {
    const adminOut = `${values["tokens-out"]}.admin`;
    try {
      writePrivateFileAtomic(adminOut, `${adminToken}\n`);
    } catch (err) {
      fail(`Cannot write ${adminOut}: ${(err as Error).message}`, 1);
    }
    process.stderr.write(`Wrote admin token to ${adminOut} (mode 0600)\n`);
  } else {
    process.stderr.write(`Admin token for POST /api/tick: ${adminToken}\n`);
  }
}

let server: Server;
try {
  server = createMarketHttpServer({
    kernel,
    tokens,
    adminToken,
    corsOrigin: values["cors-origin"],
    turnBarrier: values["turn-barrier"],
    turnTimeoutMs,
  });
} catch (err) {
  fail((err as Error).message);
}
server.listen(port, values.host, () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  process.stderr.write(`Tico Town market (${entityIds.length} entities, seed ${seed}) on http://${values.host}:${actual}/mcp\n`);
});

function writeReplay(): void {
  const out = values["replay-out"];
  if (!out) return;
  try {
    writePrivateFileAtomic(out, `${JSON.stringify(kernel.exportReplay(), null, 2)}\n`);
    process.stderr.write(`Replay written to ${out}\n`);
  } catch (err) {
    process.stderr.write(`Failed to write --replay-out ${out}: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    writeReplay();
    process.exit();
  });
}
