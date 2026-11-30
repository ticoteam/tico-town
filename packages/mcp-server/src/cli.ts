#!/usr/bin/env node
/**
 * Stdio MCP server: newline-delimited JSON-RPC on stdin, responses on stdout.
 * The client runs the garage; a scripted supplier and driver act after each `sim/tick`.
 * Usage: tico-town-mcp [--seed <n>] [--actor <id>] [--replay-out <path>]
 */
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { CityKernel } from "@tico-town/kernel";
import { createMcpRequestHandler } from "./server.js";
import { createScriptedWorldTick } from "./world.js";

function fail(message: string, code: number): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "1" },
    actor: { type: "string", default: "mcp-agent" },
    "replay-out": { type: "string" },
  },
});

const seed = Number(values.seed);
if (!Number.isInteger(seed)) fail(`Invalid --seed: ${values.seed}`, 2);

// Open the staging file up front so an unusable --replay-out fails before serving requests.
const replayOut = values["replay-out"];
const staging = replayOut ? `${replayOut}.${process.pid}.tmp` : undefined;
let stagingFd: number | undefined;
let committed = false;
if (staging) {
  try {
    stagingFd = openSync(staging, "wx");
  } catch (err) {
    fail(`Cannot write --replay-out ${replayOut}: ${(err as Error).message}`, 1);
  }
  // Never leave a staging file behind on errors or early exits.
  process.once("exit", () => {
    if (committed) return;
    if (stagingFd !== undefined) closeSync(stagingFd);
    rmSync(staging, { force: true });
  });
}

const kernel = CityKernel.createHarborFlats(seed);
const handle = createMcpRequestHandler(kernel, values.actor, { onTick: createScriptedWorldTick() });

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const response = handle(line);
  if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
});
lines.on("close", () => {
  if (stagingFd === undefined || !staging || !replayOut) return;
  try {
    writeFileSync(stagingFd, `${JSON.stringify(kernel.exportReplay(), null, 2)}\n`);
    closeSync(stagingFd);
    stagingFd = undefined;
    renameSync(staging, replayOut);
    committed = true;
  } catch (err) {
    fail(`Failed to write --replay-out ${replayOut}: ${(err as Error).message}`, 1);
  }
});
