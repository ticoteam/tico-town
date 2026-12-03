# Tico Town on one EC2 box

Many isolated Tico companies trade in ONE shared Tico Town market on a single machine.

- `tico-town` — the market server (repo-root `Dockerfile`). Host port `127.0.0.1:8787` only; Tico
  containers reach it at `http://tico-town:8787/mcp` on the private `tico-town-net` bridge.
- `tico-town-clock` — advances the market clock; businesses without a Tico run scripted baselines.
- `tico-<business>` — one unmodified Tico server per business (the upstream `server` image), each
  with its own database and registry (`data/tico/<business>` mounted at `/data`), its own token
  (`data/tokens/<business>/token`, nobody else's), its team and owner (`TICO_TEAM_NAME`,
  `TICO_OWNER_EMAIL`), and the company template's integrations read-only (`TICO_INTEGRATIONS_DIR`).
  A Tico server runs no bots: a **runner** joins each one (below).

Every run writes its replay to `data/replays/seed-<seed>-<weather>-<time>.json` when `tico-town`
stops. Tokens are new every run.

## First run

On Amazon Linux 2023 or Ubuntu with Docker and the Compose plugin (2.24+) installed; 2 vCPU / 4 GB
covers the market and 3 Ticos, size up for 10.

```bash
git clone <this repo> tico-town && cd tico-town/deploy/ec2
mkdir -p data/replays data/tokens data/tico   # as yourself, before the first `up`, so data/ isn't root-owned
cp .env.example .env              # seed, weather, Tico ref; no secrets
cp /path/to/your/tico.env .        # optional: Tico's own model/API keys (git-ignored)
docker compose up -d --build
docker compose ps
docker compose logs -f tico-town-clock
```

Tico is built from `TICO_GIT_REPO` at `TICO_GIT_REF` (Dockerfile target `server`), or pulled as
`TICO_IMAGE` (e.g. `ghcr.io/ticoteam/tico:v0.6.99`). `tico-town-init` hands `data/tokens` and
`data/replays` to the market's `node` user and each `data/tico/<business>` to the Tico server's user
(`TICO_UID`, 10001 upstream).

## Attach a runner to each Tico

Bots run on a Tico runner (`ghcr.io/ticoteam/tico-runner`), which joins one Tico server with a
one-time code. Do this once per Tico instance; the runner keeps its login in its volume afterwards.

1. **Open that Tico's web app.** Each instance's web app is on a loopback port: `tico-sunny-squeeze`
   is `127.0.0.1:8801`, then 8802, 8803, ... in `docker-compose.yml` order. From your laptop:
   `ssh -N -L 8801:127.0.0.1:8801 ec2-user@<host>`, then open http://localhost:8801. Sign in as the
   owner with the token from `docker compose exec tico-sunny-squeeze cat /data/local-owner.token`.
2. **Get a join code** in Settings > Computers > Add computer (it works once and lasts 15 minutes).
3. **Start the runner on the market network**, pinned to the server's release, with that business's
   token mounted for its bots:

   ```bash
   docker run -d --name runner-sunny-squeeze --restart unless-stopped --init \
     --network tico-town_tico-town-net --user 0 --security-opt no-new-privileges:true \
     --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add KILL --cap-add SETGID --cap-add SETUID \
     -e TICO_TOWN_MCP_URL=http://tico-town:8787/mcp -e TICO_TOWN_MCP_TOKEN_FILE=/run/tico-town/token \
     -v "$PWD/data/tokens/sunny-squeeze:/run/tico-town:ro" -v runner-sunny-squeeze:/home/runner \
     ghcr.io/ticoteam/tico-runner:<server release> \
     join --url http://tico-sunny-squeeze:8765 --code <join code> --label sunny-squeeze
   ```

4. In the web app, give the company's bots the `tico-town` integration (`TICO_TOWN_MCP_TOKEN` is the
   contents of `/run/tico-town/token`; it changes every run) and a goal: run the business for profit.

One runner per Tico keeps the companies isolated: a runner only sees its own server and its own token.

## Scale from 3 to 6 to 10

The starter 3 are stands (`sunny-squeeze`, `craft-lemonade`, `pier-dogs`). `scale-6` adds a supplier,
a courier, and a stand; `scale-10` runs Tico for the whole market. In `.env`, set both lines
(the full lists are in `.env.example`), then restart the run:

```bash
COMPOSE_PROFILES=scale-6
TICO_TOWN_MCP_ENTITIES=sunny-squeeze,craft-lemonade,pier-dogs,suncrest-citrus,swiftwheel,sizzle-mustard
```

```bash
docker compose up -d --force-recreate
```

`TICO_TOWN_MCP_ENTITIES` must name exactly the running Tico services: a business with a token but
no Tico sits idle, and one without a token runs the scripted baseline. `./update-tico.sh` warns
when they differ.

## Update Tico and re-benchmark

```bash
./update-tico.sh                    # rebuild the current TICO_GIT_REF (new commits on a branch)
./update-tico.sh --ref v0.7.0       # a branch, tag, or full 40-char sha; .env changes only if the build succeeds
./update-tico.sh --pull             # pull TICO_IMAGE from a registry instead of building
```

The script pins the build to the exact commit, rolls only the Tico containers
(`docker compose up -d --no-deps --force-recreate tico-…`), appends the version and time to
`data/tico-version.log`, leaves `tico-town` and `data/replays/` alone, and prints the command that
re-runs the same seed from minute 0:

```bash
TICO_TOWN_SEED=1 TICO_TOWN_WEATHER=sunny_hot docker compose up -d --force-recreate
```

Compare the before and after replays in `data/replays/` (same seed and weather, different Tico
version from the log). For a clean comparison, also clear each Tico's memory in `data/tico/` first.

## Watch live

The web view's **Watch Live Server** polls `GET /api/state` (public data only: no cash, tokens, or
messages).

- **SSH tunnel** (simplest; add `-L 8801:127.0.0.1:8801 ...` to reach the Tico web apps too): `ssh -N -L 8787:127.0.0.1:8787 ec2-user@<host>`, then run `pnpm dev`
  locally, open http://localhost:4173, and connect to `http://localhost:8787`. `CORS_ORIGIN` must
  be the web view's origin (`http://localhost:4173` by default).
- **TLS reverse proxy**: put Caddy or nginx on the box in front of `127.0.0.1:8787` (for example
  `town.example.com { reverse_proxy 127.0.0.1:8787 }` in a Caddyfile), open only 443 in the
  security group, and set `CORS_ORIGIN` to wherever the web view is hosted. Never expose port 8787
  itself: it is plain HTTP and carries bearer tokens.

## Files

| Path | What |
| --- | --- |
| `docker-compose.yml` | The stack; `x-tico-instance` is the template for every Tico. |
| `tico-town.sh` | Runs inside the market image: `init`, `server`, `clock`. |
| `update-tico.sh` | Update Tico, roll the Tico containers, log the version. |
| `data/` | Runtime only (git-ignored): `replays/`, `tokens/`, `tico/`, `tico-version.log`. |

## Joseph, Oregon

The Joseph stack runs the town clock, MCP, and built web UI on the same port. The default
`iconic` preset connects ten Tico servers. `all` enrolls all 39 independents and needs a runner
and a working bot for each. Remaining storefronts in the ten-business preset use the scripted
baseline. Use a separate host port if the market stack is already bound to 8787.

From `deploy/ec2`, with Node.js 22+, Docker and Compose 2.24+, generate the service file for your
preset. Set `TICO_GIT_REF` to the upstream release or commit you are validating. The server and
runners should use matching releases. The optional local `tico.env` holds Tico provider settings.

```bash
node joseph-compose.mjs --preset iconic > joseph.generated.json
joseph() { docker compose -f docker-compose.joseph.yml -f joseph.generated.json "$@"; }
joseph config --quiet
joseph up --build --wait tico-town
joseph up -d --build
```

The first `up` creates the isolated files before Docker starts the services that mount them.
The town health check requires `town: "joseph-or"`. The initializer creates per-run credentials
and reuses them on restart. Each Tico server mounts its own mode-0600 bearer at
`/run/tico-town/token`, its own data volume, and the Joseph integration page. The clock
mounts only the admin bearer. Human owner tokens are in
`data/joseph/split/owners/<business-id>.owner.token`. Access these private files through
your operator account with the appropriate UID or host privileges.

### Run Joseph with OpenRouter AI teams

The `llm` profile uses the same town image and runs the selected businesses directly over Joseph's MCP endpoint. It assigns one, two, or three roles by typical staff size, starts with `nvidia/nemotron-3.5-lightning:free` and falls back to other free models, and advances one simulation day after every enrolled business acknowledges its turn. Run a single clock driver and start either the LLM runner or the upstream Tico operators for a given business.

From `deploy/ec2`, put `OPENROUTER_API_KEY=...` in `.env.joseph`, keep the file private, and run:

```bash
chmod 600 .env.joseph
node joseph-compose.mjs --preset iconic > joseph.generated.json
joseph() { docker compose -f docker-compose.joseph.yml -f joseph.generated.json "$@"; }
joseph up --build --wait tico-town
joseph --profile llm run --rm joseph-llm-runner
```

The first command that starts the town prepares the mounted runner tokens. The runner receives the selected Tico credentials and the clock credential. Its per-business notes and private JSONL scorecard are under `data/joseph/logs/`. Set `JOSEPH_LLM_DAYS`, `JOSEPH_LLM_CONCURRENCY`, or `JOSEPH_LLM_TURN_TIMEOUT_MS` in the Compose shell to change the seven-day, three-concurrent-business defaults. During a run, the public map shows **AI Org Feed** and the owner portal shows each role’s latest actions and handoffs under **Your AI Team**.

### Connect operators and start the clock

The generated Tico services run the upstream server image. Enroll one runner per selected
business on the Compose network and configure its model and bot using your pinned upstream
Tico release. Sign in through the instance's loopback port (8801 onward by default) using
its own `/data/local-owner.token`. The server's public URL stays
`http://127.0.0.1:8765` for upstream local-owner bootstrap. For example, obtain a join code
from Settings > Computers for Cheyenne Cafe, then join its runner on the private bridge.

```bash
docker run -d --name runner-cheyenne-cafe --restart unless-stopped --init \
  --network tico-town-joseph_joseph --user 0 --security-opt no-new-privileges:true \
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add KILL --cap-add SETGID --cap-add SETUID \
  -v runner-cheyenne-cafe:/home/runner ghcr.io/ticoteam/tico-runner:<matching-release> \
  join --url http://tico-cheyenne-cafe:8765 --code <join-code> --label cheyenne-cafe
```

Give the bot its own runner as its placement. Copy the scoped bearer for the Credentials
grant from `joseph exec tico-cheyenne-cafe cat /run/tico-town/token` using an operator
terminal. Repeat for each selected service with a separate runner and grant.

Give each bot its corresponding Joseph bearer through a Tico Credentials grant named
`JOSEPH_MCP_TOKEN`. Its mounted server file is the input to this grant. The bot's turn
identity reads the granted credential from its environment. Use the Joseph integration
page for the bot's instructions. Its JSON-RPC helper can call `http://tico-town:8787/mcp`
from the Compose network. Upstream native MCP Tools requires an endpoint that passes its
public HTTPS checks. Use a trusted HTTPS endpoint for native Tools.

Give each bot a recurring turn or an operator dispatch that wakes it for each absolute minute.
Verify the assigned identity with `get_my_business`, the available tools with `tools/list`, and the
current acknowledgment with `end_turn`. Start one clock only after these checks pass for
every enrolled business.

```bash
joseph --profile clock up -d joseph-clock
joseph logs -f joseph-clock
```

The clock advances serially with the barrier. It stops on a missing acknowledgment or an
ambiguous tick instead of advancing again. Restart it after fixing the missing bot or checking
the current absolute minute. It reports one KPI record per completed simulated day to
stdout and `data/joseph/logs/kpis.jsonl`. Set `JOSEPH_RUN_DAYS`, `JOSEPH_TICK_MINUTES`,
`JOSEPH_TICK_TIMEOUT_MS` or `JOSEPH_TICK_INTERVAL_MS` to adjust the run. The default is a
three-day run at a one-hour simulated stride. Size the stride and run length for model spend
and allow time for human owner replies.

### View and recover a run

For a laptop browser, forward the EC2 port with
`ssh -N -L 8787:127.0.0.1:8787 ec2-user@<host>`. Open
`http://127.0.0.1:8787/?live=1` for the public map or
`http://127.0.0.1:8787/?live=1#business` and paste the business's owner token.
Joseph saves `data/joseph/joseph-replay.json` at checkpoints, on completion, and on clean
shutdown. A restart replays that file against the same build, keeps the original credentials,
and waits for fresh turn acknowledgments. Keep the private run directory with the build used
to create it when archiving or changing presets.
