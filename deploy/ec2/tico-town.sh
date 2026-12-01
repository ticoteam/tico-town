#!/bin/sh
# Runs inside the tico-town image (mounted by docker-compose.yml).
#   init    (root)  create data dirs: replays and tokens for `node`, each Tico's /data for TICO_UID.
#   server          fresh tokens for this run, one token file per Tico-driven business, then the HTTP server.
#   clock           advance the shared clock with the admin token until TICO_TOWN_MAX_MINUTES.
set -eu

case "${1:-server}" in
init)
  mkdir -p /data/replays /data/tokens
  for id in $(echo "${TICO_TOWN_MCP_ENTITIES:-}" | tr ',' ' '); do
    case "$id" in *[!a-z0-9-]* | -*) echo "invalid entity id: $id" >&2; exit 2 ;; esac
    mkdir -p "/data/tokens/$id" "/data/tico/$id"
    chown "${TICO_UID:-10001}:${TICO_UID:-10001}" "/data/tico/$id"
  done
  chown -R node:node /data/replays /data/tokens
  chmod 700 /data/tokens
  ;;

server)
  umask 077
  node - <<'JS'
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const dir = "/data/tokens";
const ids = (process.env.TICO_TOWN_MCP_ENTITIES || "").split(",").map((s) => s.trim()).filter(Boolean);
for (const id of ids) if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error(`Invalid entity id: ${id}`);
// Drop last run's tokens so a business removed from TICO_TOWN_MCP_ENTITIES can't keep acting.
for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
  if (entry.isDirectory()) fs.rmSync(`${dir}/${entry.name}/token`, { force: true });
}
const tokens = Object.fromEntries(ids.map((id) => [id, randomBytes(24).toString("base64url")]));
fs.writeFileSync(`${dir}/tokens.json`, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
fs.writeFileSync(`${dir}/admin.token`, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
// Each Tico container mounts only its own directory, so it can read its own token and nobody else's.
for (const [id, token] of Object.entries(tokens)) {
  fs.mkdirSync(`${dir}/${id}`, { recursive: true });
  fs.chmodSync(`${dir}/${id}`, 0o755);
  fs.writeFileSync(`${dir}/${id}/token`, `${token}\n`);
  fs.chmodSync(`${dir}/${id}/token`, 0o644);
}
console.error(`Issued tokens for ${ids.length} Tico-driven businesses: ${ids.join(", ") || "(none)"}`);
JS
  seed="${TICO_TOWN_SEED:-1}"
  weather="${TICO_TOWN_WEATHER:-mild}"
  set -- --host 0.0.0.0 --port 8787 --seed "$seed" --weather "$weather" \
    --tokens-file /data/tokens/tokens.json --admin-token-file /data/tokens/admin.token \
    --replay-out "/data/replays/seed-$seed-$weather-$(date -u +%Y%m%dT%H%M%SZ).json"
  if [ -n "${TICO_TOWN_ENTITIES:-}" ]; then set -- "$@" --entities "$TICO_TOWN_ENTITIES"; fi
  if [ -n "${CORS_ORIGIN:-}" ]; then set -- "$@" --cors-origin "$CORS_ORIGIN"; fi
  exec node /app/packages/mcp-server/dist/httpCli.js "$@"
  ;;

clock)
  exec node - <<'JS'
const fs = require("node:fs");
const base = process.env.TICO_TOWN_URL || "http://tico-town:8787";
const minutes = Number(process.env.TICO_TOWN_TICK_MINUTES || 5);
const everyMs = Number(process.env.TICO_TOWN_TICK_SECONDS || 60) * 1000;
const maxMinute = Number(process.env.TICO_TOWN_MAX_MINUTES || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (;;) {
    try {
      const health = await (await fetch(`${base}/health`)).json();
      if (maxMinute > 0 && health.minute >= maxMinute) {
        console.log(`Run finished at minute ${health.minute}.`);
        return;
      }
      // Read each time: a restarted tico-town issues a new admin token.
      const admin = fs.readFileSync("/data/tokens/admin.token", "utf8").trim();
      const res = await fetch(`${base}/api/tick`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" },
        body: JSON.stringify({ minutes }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.error}`);
      const top = body.leaderboard[0];
      console.log(`minute ${body.minute} · leader ${top.name} $${top.netProfit}`);
    } catch (err) {
      console.error(`tick failed: ${err.message}`);
    }
    await sleep(everyMs);
  }
})();
JS
  ;;

*)
  echo "usage: tico-town.sh init|server|clock" >&2
  exit 2
  ;;
esac
