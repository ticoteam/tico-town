/**
 * Joseph, Oregon living town over HTTP (`tico-town-market-http --town joseph-or`).
 * Usage: --town joseph-or [--port 8787] [--host 127.0.0.1] [--seed 1] [--private-seed <n>]
 *          [--start-day <0..1460>] [--baseline diligent|naive] [--policy-mode blunt|scoped] [--mcp-businesses a,b,...] [--tokens-file tokens.json] [--tokens-out tokens.json]
 *          [--owner-tokens-file owners.json] [--admin-token-file <path> | --admin-token <t>] [--human-owner]
 *          [--turn-barrier] [--turn-timeout-ms 30000] [--auto-tick-ms <ms>] [--cors-origin <origin>] [--web-dir <dir>] [--tokens-dir <dir>]
 *          [--replay-in replay.json] [--replay-out replay.json] [--checkpoint-days <n>]
 * Token files map business id → token. Without --tokens-file, Tico and owner tokens are generated for
 * --mcp-businesses (default: none, so every business runs its scripted baseline) and written to
 * --tokens-out / --tokens-out.owners / --tokens-out.admin (mode 0600), or printed to stderr.
 * Fakes, short shipments, and buyer defaults come from --private-seed (random unless pinned; kept in --replay-out).
 * --human-owner makes owner asks wait for POST /api/owner-reply (standing policy answers after 120 sim minutes).
 * --auto-tick-ms advances the clock 5 sim minutes every <ms> of wall time (a live map without an admin driver).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { JosephTownKernel, TOWN_PACK_IDS, independentBusinesses, isTownPackId, josephTownDays, loadTownPackById, type TownBaselinePolicy, type TownReplayLog, type TownScenario } from "@tico-town/kernel";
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
    "policy-mode": { type: "string" },
    scenario: { type: "string" },
    "scenario-start-day": { type: "string" },
    "mcp-businesses": { type: "string" },
    "tokens-file": { type: "string" },
    "owner-tokens-file": { type: "string" },
    "tokens-out": { type: "string" },
    "tokens-dir": { type: "string" },
    "admin-token": { type: "string" },
    "admin-token-file": { type: "string" },
    "human-owner": { type: "boolean", default: false },
    "turn-barrier": { type: "boolean", default: false },
    "turn-timeout-ms": { type: "string", default: "30000" },
    "auto-tick-ms": { type: "string" },
    "cors-origin": { type: "string" },
    "web-dir": { type: "string" },
    "start-day": { type: "string" },
    "replay-in": { type: "string" },
    "replay-out": { type: "string" },
    "checkpoint-days": { type: "string" },
    "allow-insecure-bind": { type: "boolean", default: false },
  },
});

if (!values.town || !isTownPackId(values.town)) fail(`Unknown --town: ${values.town ?? ""} (expected ${TOWN_PACK_IDS.join("|")})`);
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
const policyMode = values["policy-mode"];
if (policyMode !== undefined && policyMode !== "blunt" && policyMode !== "scoped") fail("--policy-mode must be blunt or scoped.");
const scenario = values.scenario as TownScenario | undefined;
if (scenario !== undefined && scenario !== "normal" && scenario !== "stress_week") fail("--scenario must be normal or stress_week.");
const scenarioStartDay = values["scenario-start-day"] === undefined ? undefined : Number(values["scenario-start-day"]);
if (scenarioStartDay !== undefined && (!Number.isInteger(scenarioStartDay) || scenarioStartDay < 0)) fail("--scenario-start-day must be a non-negative integer.");
const turnTimeoutMs = Number(values["turn-timeout-ms"]);
if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > 600_000) fail(`Invalid --turn-timeout-ms: ${values["turn-timeout-ms"]}`);
const autoTickMs = values["auto-tick-ms"] !== undefined ? Number(values["auto-tick-ms"]) : undefined;
if (autoTickMs !== undefined && (!Number.isInteger(autoTickMs) || autoTickMs < 10)) fail(`Invalid --auto-tick-ms: ${values["auto-tick-ms"]} (min 10)`);
// The wall-clock auto-tick would move time without waiting for anyone's end_turn.
if (autoTickMs !== undefined && values["turn-barrier"]) fail("--auto-tick-ms cannot be combined with --turn-barrier (drive the clock with POST /api/tick instead).");

const pack = loadTownPackById(values.town);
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

const lastDay = josephTownDays(pack) - 1;
const startDay = values["start-day"] === undefined ? 0 : Number(values["start-day"]);
if (values["start-day"] !== undefined && (!/^\d+$/.test(values["start-day"]) || !Number.isInteger(startDay) || startDay < 0 || startDay > lastDay)) {
  fail(`--start-day must be an integer from 0 to ${lastDay}.`);
}
if (values["start-day"] !== undefined && values["replay-in"] !== undefined) fail("--start-day cannot be combined with --replay-in.");

const checkpointDays = values["checkpoint-days"] === undefined ? undefined : Number(values["checkpoint-days"]);
if (checkpointDays !== undefined && (!Number.isSafeInteger(checkpointDays) || checkpointDays < 1 || !values["replay-out"])) {
  fail("--checkpoint-days requires a positive integer and --replay-out.");
}
let restored: JosephTownKernel | undefined;
if (values["replay-in"] !== undefined) {
  try {
    const replay = JSON.parse(readFileSync(values["replay-in"], "utf8")) as TownReplayLog;
    restored = JosephTownKernel.replay(replay, pack);
  } catch (error) {
    fail(`Cannot resume --replay-in: ${(error as Error).message}`);
  }
}
if (restored && policyMode !== undefined && restored.policyMode !== policyMode) fail("--policy-mode must match the replay.");
const restoredIds = restored?.state.businesses.filter((b) => b.controller === "mcp").map((b) => b.id);

const ticoById = values["tokens-file"] ? readTokenFile(values["tokens-file"], "--tokens-file") : Object.fromEntries((list(values["mcp-businesses"]) ?? restoredIds ?? []).map((id) => [id, newToken()]));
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
if (restoredIds && (tokens.size !== restoredIds.length || restoredIds.some((id) => !Object.hasOwn(ticoById, id)))) {
  fail("The Tico token business IDs must match the MCP-controlled businesses in --replay-in.");
}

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
const kernel = restored ?? new JosephTownKernel(
  {
    seed,
    privateSeed,
    baseline: values.baseline as TownBaselinePolicy,
    policyMode,
    ...(scenario ? { scenario } : {}),
    ...(scenarioStartDay !== undefined ? { scenarioStartDay } : {}),
    humanOwner: values["human-owner"],
    ...(startDay === 0 ? { controllers: Object.fromEntries([...tokens.values()].map((id) => [id, { controller: "mcp" as const }])) } : {}),
  },
  pack,
);

if (startDay > 0) kernel.runDays(startDay);

let server: Server;
try {
  server = createTownHttpServer({ kernel, tokens, ownerTokens, adminToken, corsOrigin: values["cors-origin"], turnBarrier: values["turn-barrier"], turnTimeoutMs, webDir: values["web-dir"], onAdvance: saveIfDue });
} catch (err) {
  fail((err as Error).message);
}
const tokenDirArg = values["tokens-dir"];
if (tokenDirArg === "") fail("--tokens-dir requires a directory.");
const tokenDir = tokenDirArg === undefined ? undefined : resolve(tokenDirArg);
if (tokenDir !== undefined) {
  const ticoDir = join(tokenDir, "tico");
  const ownerDir = join(tokenDir, "owners");
  try {
    const tokenDirs = [tokenDir, ticoDir, ownerDir];
    for (const directory of tokenDirs) {
      if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(directory).isDirectory()) throw new Error(`Token directory must be a real directory: ${directory}`);
    }
    for (const directory of tokenDirs) chmodSync(directory, 0o700);
    for (const [id, token] of Object.entries(ticoById)) writePrivateFileAtomic(join(ticoDir, `${id}.token`), `${token}\n`);
    for (const [id, token] of Object.entries(ownerById)) writePrivateFileAtomic(join(ownerDir, `${id}.owner.token`), `${token}\n`);
    writePrivateFileAtomic(join(tokenDir, "admin.token"), `${adminToken}\n`);
  } catch (err) {
    fail(`Cannot write --tokens-dir: ${(err as Error).message}`, 1);
  }
  process.stderr.write(`Wrote isolated tokens to ${tokenDir} (mode 0600)\n`);
}
if (!tokenDir || values["tokens-out"]) {
  const out = values["tokens-out"];
  if (!values["tokens-file"] && tokens.size > 0) emit(out, "Tico tokens (Authorization: Bearer <token> on /mcp)", ticoById);
  if (!values["owner-tokens-file"] && ownerTokens.size > 0) emit(out && `${out}.owners`, "Owner tokens (/api/my-business, /api/my-business/action, /api/owner-reply)", ownerById);
  if (givenAdminToken === undefined) emit(out && `${out}.admin`, "Admin token (/api/tick, /api/admin/stats)", adminToken);
}

server.listen(port, values.host, () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  process.stderr.write(`Joseph, OR (${businessIds.length} businesses, ${kernel.population.citizens.length} residents, seed ${kernel.config.seed}, ${tokens.size} on MCP) on http://${values.host}:${actual}/mcp\n`);
});
const autoTick = autoTickMs === undefined || kernel.finished ? undefined : setInterval(() => {
  kernel.stepMinutes(5);
  saveIfDue();
  if (kernel.finished) clearInterval(autoTick);
}, autoTickMs);

let checkpointDay = kernel.state.day;
let savedCompletion = false;

function writeReplay(): boolean {
  const path = values["replay-out"];
  if (!path) return true;
  try {
    writePrivateFileAtomic(path, `${JSON.stringify(kernel.exportReplay())}\n`);
    process.stderr.write(`Replay written to ${path}\n`);
    return true;
  } catch (err) {
    process.stderr.write(`Failed to write --replay-out ${path}: ${(err as Error).message}\n`);
    process.exitCode = 1;
    return false;
  }
}

function saveIfDue(): void {
  if (savedCompletion) return;
  const due = checkpointDays !== undefined && kernel.state.day - checkpointDay >= checkpointDays;
  if ((kernel.finished || due) && writeReplay()) {
    checkpointDay = kernel.state.day;
    savedCompletion = kernel.finished;
  }
}

saveIfDue();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (autoTick) clearInterval(autoTick);
    server.close();
    if (!savedCompletion) writeReplay();
    process.exit();
  });
}
