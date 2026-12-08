import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chownSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = "/run/tico-town";
const secrets = join(root, "server-tokens");
const uid = 10001;
const token = () => randomBytes(24).toString("base64url");
const replay = join(root, "joseph-replay.json");

if (process.argv[2] === "init") {
  const ids = (process.env.JOSEPH_BUSINESSES ?? "").split(",");
  if (new Set(ids).size !== ids.length || ids.some((id) => !/^[a-z\d]+(?:-[a-z\d]+)*$/.test(id))) {
    throw new Error("Generate a Joseph Compose override with a valid business preset first.");
  }
  function makePrivateDir(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
    chownSync(path, uid, uid);
  }
  for (const path of [root, join(root, "logs"), join(root, "tico-data")]) makePrivateDir(path);
  for (const id of ids) makePrivateDir(join(root, "tico-data", id));

  if (existsSync(secrets)) {
    const previous = Object.keys(JSON.parse(readFileSync(join(secrets, "tico.json"), "utf8")));
    if (previous.length !== ids.length || ids.some((id) => !previous.includes(id))) {
      throw new Error("This Joseph run already has another business set. Archive its run directory before changing presets.");
    }
  } else {
    const staging = join(root, `.server-tokens-${randomBytes(8).toString("hex")}`);
    makePrivateDir(staging);
    try {
      for (const file of ["tico.json", "owners.json", "admin.token"]) {
        const path = join(staging, file);
        const body = file === "admin.token" ? token() : JSON.stringify(Object.fromEntries(ids.map((id) => [id, token()])));
        writeFileSync(path, `${body}\n`, { mode: 0o600, flag: "wx" });
        chownSync(path, uid, uid);
      }
      renameSync(staging, secrets);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
} else if (process.argv[2] === "server") {
  const child = spawn(process.execPath, [
    "/app/packages/mcp-server/dist/httpCli.js", ...process.argv.slice(3),
    "--seed", process.env.JOSEPH_SEED ?? "1",
    "--tokens-file", join(secrets, "tico.json"),
    "--owner-tokens-file", join(secrets, "owners.json"),
    "--admin-token-file", join(secrets, "admin.token"),
    ...(process.env.JOSEPH_SCENARIO ? ["--scenario", process.env.JOSEPH_SCENARIO] : []),
    ...(process.env.JOSEPH_SCENARIO_START_DAY ? ["--scenario-start-day", process.env.JOSEPH_SCENARIO_START_DAY] : []),
    ...(existsSync(replay) ? ["--replay-in", replay] : ["--start-day", process.env.JOSEPH_START_DAY ?? "0"]),
  ], { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
} else {
  throw new Error("Expected init or server.");
}
