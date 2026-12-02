/**
 * Joseph, Oregon living town over HTTP (`tico-town-market-http --town joseph-or`).
 * Usage: --town joseph-or [--port 8787] [--host 127.0.0.1] [--seed 1] [--private-seed <n>]
 *          [--baseline diligent|naive] [--mcp-businesses a,b,...] [--tokens-file tokens.json] [--tokens-out tokens.json]
 *          [--owner-tokens-file owners.json] [--admin-token-file <path> | --admin-token <t>] [--human-owner]
 *          [--turn-barrier] [--turn-timeout-ms 30000] [--auto-tick-ms <ms>] [--cors-origin <origin>] [--replay-out replay.json]
 * Token files map business id → token. Without --tokens-file, Tico and owner tokens are generated for
 * --mcp-businesses (default: none, so every business runs its scripted baseline) and written to
 * --tokens-out / --tokens-out.owners / --tokens-out.admin (mode 0600), or printed to stderr.
 * Fakes, short shipments, and buyer defaults come from --private-seed (random unless pinned; kept in --replay-out).
 * --human-owner makes owner asks wait for POST /api/owner-reply (standing policy answers after 120 sim minutes).
 * --auto-tick-ms advances the clock 5 sim minutes every <ms> of wall time (a live map without an admin driver).
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { parseArgs } from "node:util";
import { JosephTownKernel, independentBusinesses, loadJosephOregonPack, type TownBaselinePolicy } from "@tico-town/kernel";
import { MIN_TOKEN_LENGTH } from "./httpServer.js";
import { writePrivateFileAtomic } from "./privateFile.js";
import { createTownHttpServer } from "./townHttpServer.js";

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    town: { type: "string" },
    port: { type: "string", default: "8787" },
    host: { type: "string", default: "127.0.0.1" },
    seed: { type: "string", default: "1" },
    "private-seed": { type: "string" },
    baseline: { type: "string", default: "diligent" },
    "mcp-businesses": { type: "string" },
    "tokens-file": { type: "string" },
    "owner-tokens-file": { type: "string" },
    "tokens-out": { type: "string" },
    "admin-token": { type: "string" },
    "admin-token-file": { type: "string" },
    "human-owner": { type: "boolean", default: false },
    "turn-barrier": { type: "boolean", default: false },
    "turn-timeout-ms": { type: "string", default: "30000" },
    "auto-tick-ms": { type: "string" },
    "cors-origin": { type: "string" },
    "replay-out": { type: "string" },
    "allow-insecure-bind": { type: "boolean", default: false },
  },
});

if (values.town !== "joseph-or") fail(`Unknown --town: ${values.town ?? ""} (expected joseph-or)`);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
if (!LOOPBACK_HOSTS.has(values.host) && !values["allow-insecure-bind"] && process.env.TICO_TOWN_ALLOW_INSECURE_BIND !== "1") {
  fail(`Refusing plaintext HTTP bind on non-loopback host "${values.host}". Use TLS termination and pass --allow-insecure-bind on trusted private networks.`);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Invalid --port: ${values.port}`);
const seed = Number(values.seed);
if (!Number.isInteger(seed)) fail(`Invalid --seed: ${values.seed}`);
const privateSeed = values["private-seed"] !== undefined ? Number(values["private-seed"]) : randomBytes(4).readUInt32BE(0);
if (!Number.isInteger(privateSeed)) fail(`Invalid --private-seed: ${values["private-seed"]}`);
if (values.baseline !== "diligent" && values.baseline !== "naive") fail(`Invalid --baseline: ${values.baseline} (expected diligent|naive)`);
const turnTimeoutMs = Number(values["turn-timeout-ms"]);
if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > 600_000) fail(`Invalid --turn-timeout-ms: ${values["turn-timeout-ms"]}`);
const autoTickMs = values["auto-tick-ms"] !== undefined ? Number(values["auto-tick-ms"]) : undefined;
if (autoTickMs !== undefined && (!Number.isInteger(autoTickMs) || autoTickMs < 10)) fail(`Invalid --auto-tick-ms: ${values["auto-tick-ms"]} (min 10)`);
// The wall-clock auto-tick would move time without waiting for anyone's end_turn.
if (autoTickMs !== undefined && values["turn-barrier"]) fail("--auto-tick-ms cannot be combined with --turn-barrier (drive the clock with POST /api/tick instead).");

const pack = loadJosephOregonPack();
const businessIds = independentBusinesses(pack).map((b) => b.id);

function readTokenFile(path: string, flag: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("expected a JSON object");
    return parsed as Record<string, string>;
  } catch (err) {
    fail(`Cannot read ${flag}: ${(err as Error).message}`);
  }
}
const list = (raw: string | undefined) => raw?.split(",").map((s) => s.trim()).filter(Boolean);
const newToken = () => randomBytes(24).toString("base64url");

const ticoById = values["tokens-file"] ? readTokenFile(values["tokens-file"], "--tokens-file") : Object.fromEntries((list(values["mcp-businesses"]) ?? []).map((id) => [id, newToken()]));
const ownerById = values["owner-tokens-file"] ? readTokenFile(values["owner-tokens-file"], "--owner-tokens-file") : Object.fromEntries(Object.keys(ticoById).map((id) => [id, newToken()]));

function toMap(byId: Record<string, string>, label: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const [id, token] of Object.entries(byId)) {
    if (!businessIds.includes(id)) fail(`${label} token for unknown business: ${id}`);
    if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) fail(`${label} token for ${id} must be at least ${MIN_TOKEN_LENGTH} characters.`);
    if (map.has(token)) fail(`Every business needs its own ${label} token.`);
    map.set(token, id);
  }
  return map;
}
const tokens = toMap(ticoById, "Tico");
const ownerTokens = toMap(ownerById, "Owner");

if (values["admin-token"] !== undefined && values["admin-token-file"] !== undefined) fail("Use --admin-token or --admin-token-file, not both.");
let givenAdminToken = values["admin-token"];
if (values["admin-token-file"] !== undefined) {
  try {
    givenAdminToken = readFileSync(values["admin-token-file"], "utf8").trim();
  } catch (err) {
    fail(`Cannot read --admin-token-file: ${(err as Error).message}`);
  }
}
if (givenAdminToken !== undefined && givenAdminToken.length < MIN_TOKEN_LENGTH) fail(`Admin token must be at least ${MIN_TOKEN_LENGTH} characters.`);
const adminToken = givenAdminToken ?? newToken();

function emit(path: string | undefined, label: string, content: unknown): void {
  const text = typeof content === "string" ? `${content}\n` : `${JSON.stringify(content, null, 2)}\n`;
  if (!path) return void process.stderr.write(`${label}:\n${text}`);
  try {
    writePrivateFileAtomic(path, text);
  } catch (err) {
    fail(`Cannot write ${path}: ${(err as Error).message}`, 1);
  }
  process.stderr.write(`Wrote ${label} to ${path} (mode 0600)\n`);
}
const out = values["tokens-out"];
if (!values["tokens-file"] && tokens.size > 0) emit(out, "Tico tokens (Authorization: Bearer <token> on /mcp)", ticoById);
if (!values["owner-tokens-file"] && ownerTokens.size > 0) emit(out && `${out}.owners`, "Owner tokens (/api/my-business, /api/my-business/action, /api/owner-reply)", ownerById);
if (givenAdminToken === undefined) emit(out && `${out}.admin`, "Admin token (/api/tick, /api/admin/stats)", adminToken);

const kernel = new JosephTownKernel(
  {
    seed,
    privateSeed,
    baseline: values.baseline as TownBaselinePolicy,
    humanOwner: values["human-owner"],
    controllers: Object.fromEntries([...new Set(tokens.values())].map((id) => [id, { controller: "mcp" as const }])),
  },
  pack,
);

let server: Server;
try {
  server = createTownHttpServer({ kernel, tokens, ownerTokens, adminToken, corsOrigin: values["cors-origin"], turnBarrier: values["turn-barrier"], turnTimeoutMs });
} catch (err) {
  fail((err as Error).message);
}
server.listen(port, values.host, () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  process.stderr.write(`Joseph, OR (${businessIds.length} businesses, ${kernel.population.citizens.length} residents, seed ${seed}, ${tokens.size} on MCP) on http://${values.host}:${actual}/mcp\n`);
});
const autoTick = autoTickMs !== undefined ? setInterval(() => (kernel.finished ? clearInterval(autoTick) : kernel.stepMinutes(5)), autoTickMs) : undefined;

function writeReplay(): void {
  const path = values["replay-out"];
  if (!path) return;
  try {
    writePrivateFileAtomic(path, `${JSON.stringify(kernel.exportReplay())}\n`);
    process.stderr.write(`Replay written to ${path}\n`);
  } catch (err) {
    process.stderr.write(`Failed to write --replay-out ${path}: ${(err as Error).message}\n`);
    process.exitCode = 1;
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (autoTick) clearInterval(autoTick);
    server.close();
    writeReplay();
    process.exit();
  });
}
