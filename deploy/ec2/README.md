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
