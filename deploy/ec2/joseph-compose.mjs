import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    preset: { type: "string", default: "iconic" },
    "first-port": { type: "string", default: "8801" },
  },
});
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const pack = read("../../packages/kernel/data/towns/joseph-or.json");
const { presets } = read("./joseph-businesses.json");
const independents = pack.businesses.filter((business) => business.role === "independent" && business.ticoEligible);
const byId = new Map(independents.map((business) => [business.id, business]));
const ids = values.preset === "all" ? [...byId.keys()] : Object.hasOwn(presets, values.preset) ? presets[values.preset] : null;
if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) {
  throw new Error("Choose --preset iconic (10), --preset half (20), or --preset all (39) with unique Joseph business IDs.");
}
const firstPort = Number(values["first-port"]);
if (!Number.isInteger(firstPort) || firstPort < 1024 || firstPort + ids.length - 1 > 65535) {
  throw new Error("--first-port must leave a valid loopback port for every selected business.");
}
const services = {
  "joseph-init": { environment: { JOSEPH_BUSINESSES: ids.join(",") } },
};
for (const [index, id] of ids.entries()) {
  services[`tico-${id}`] = {
    image: "${TICO_IMAGE:-tico:local}",
    build: { context: "${TICO_GIT_REPO:-https://github.com/ticoteam/tico.git}#${TICO_GIT_REF:-main}", target: "server" },
    init: true,
    restart: "unless-stopped",
    env_file: [{ path: "./tico.env", required: false }],
    environment: {
      TICO_TEAM_NAME: byId.get(id).name,
      TICO_OWNER_EMAIL: `owner@${id}.joseph.local`,
      TICO_PUBLIC_URL: "http://127.0.0.1:8765",
      TICO_RUNNER_URL: `http://tico-${id}:8765`,
      TICO_INTEGRATIONS_DIR: "/tico/integrations",
      TICO_BACKUP: "off",
      TICO_TELEMETRY: "off",
      TICO_UPDATE_CHECK: "off",
      TICO_SUPPORT: "off",
    },
    ports: [`127.0.0.1:${firstPort + index}:8765`],
    networks: ["joseph"],
    depends_on: { "tico-town": { condition: "service_healthy" } },
    volumes: [
      `./data/joseph/tico-data/${id}:/data`,
      "../../examples/tico-town-company/integrations/tico-town-joseph.md:/tico/integrations/tico-town-joseph.md:ro",
      {
        type: "bind",
        source: `./data/joseph/split/tico/${id}.token`,
        target: "/run/tico-town/token",
        read_only: true,
        bind: { create_host_path: false },
      },
    ],
  };
}

process.stdout.write(`${JSON.stringify({ services }, null, 2)}\n`);
