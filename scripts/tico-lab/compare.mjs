/**
 * Compare a recorded Tico round with the same town under scripted management.
 * Output is safe to share without exposing private seeds, prompts or customer messages.
 * pnpm build && node scripts/tico-lab/compare.mjs <replay.json> > report.json
 * node scripts/tico-lab/compare.mjs --scenario winter 7 diligent
 */
import { readFileSync } from "node:fs";
import { JosephTownKernel, loadTownPackById } from "../../packages/kernel/dist/index.js";

const idList = [
  "cheyenne-cafe", "old-towns-cafe", "stubborn-mule-saloon-and-steakhouse", "outlaw-restaurant-and-saloon",
  "la-laguna-family-mexican-restaurant", "embers-brewhouse", "indian-lodge-motel", "bronze-antler-bed-and-breakfast",
  "mt-joseph-family-foods", "joseph-hardware-inc", "1917-lumber-company", "pauls-service-station",
];
const presets = {
  winter: [330, 38, "stress_week", 333],
  summer: [195, 30, "normal", 195],
  disruption: [195, 30, "stress_week", 195],
  startup: [0, 31, "normal", 0],
};
const counters = [
  "billsPaid", "lateBills", "fakesReceived", "fakesPaid", "fakesCaught", "falsePositiveDisputes",
  "penaltiesPaid", "shortShipmentsReconciled", "customerThreadsOpened", "customerThreadsResolved",
  "customerThreadsExpired", "leasesNegotiated", "leaseAnnualSavingsUsd", "stockouts", "spoiledUnits",
  "missedPayrolls", "resignations", "ownerRuleBreaches", "ownerRuleChecks", "chargebacksWon", "chargebacksLost",
  "standingAutoOrders", "standingAutoPays", "insuranceRecoveredUsd", "complianceFinesUsd", "recallViolations",
];
const round = v => Math.round(v * 100) / 100;
function snapshot(k, ids) {
  return ids.map(id => {
    const b = k.business(id);
    if (!b) throw new Error("No such business in this town");
    return {
      id, name: b.name, status: b.status, cash: b.cash, revenue: b.revenue, spend: b.spend,
      reputation: b.reputation, confidence: b.customerConfidence,
      ...Object.fromEntries(counters.map(key => [key, b.stats[key] ?? 0])),
    };
  });
}
function outcomes(before, after) {
  return after.map((row, i) => {
    const start = before[i];
    const delta = key => round(row[key] - start[key]);
    return { id: row.id, name: row.name, status: row.status, initialCash: start.cash, finalCash: row.cash,
      ...Object.fromEntries(["cash", "revenue", "spend", "reputation", "confidence", ...counters].map(key => [key, delta(key)])) };
  });
}
function runPreset(name, seed, policy) {
  if (!Object.hasOwn(presets, name) || !Number.isSafeInteger(seed) || !["diligent", "naive", "unattended"].includes(policy)) {
    throw new Error("Expected --scenario winter|summer|disruption|startup INTEGER diligent|naive|unattended");
  }
  const [start, days, scenario, scenarioStartDay] = presets[name];
  const townId = "wallowa-county-or";
  const pack = loadTownPackById(townId);
  const k = new JosephTownKernel({ townId, seed, privateSeed: seed ^ 0x573a8d, baseline: "diligent",
    policyMode: "scoped", scenario, scenarioStartDay }, pack);
  k.runDays(start);
  const from = k.date, initial = snapshot(k, idList), fork = k.exportReplay().finalHash;
  for (const id of idList) {
    if (policy === "unattended") k.setController(id, "mcp");
    else k.setController(id, "scripted", policy);
  }
  k.runDays(days);
  const log = k.exportReplay();
  JosephTownKernel.replay(log, pack);
  return { name, seed, policy, from, until: k.date, days, fork, verified: true, outcomes: outcomes(initial, snapshot(k, idList)) };
}
function compare(file) {
  const log = JSON.parse(readFileSync(file, "utf8"));
  const pack = loadTownPackById(log.config.townId);
  const actual = JosephTownKernel.replay(log, pack);
  const ids = [...new Set(log.timeline.filter(x => x.t === "controller" && x.controller === "mcp").map(x => x.businessId))];
  const first = log.timeline.findIndex(x => x.t === "controller");
  if (!ids.length || Object.keys(log.config.controllers ?? {}).length || log.timeline.slice(0,first).some(e => e.t !== "step") ||
      log.timeline.some(e => e.t === "controller" && (e.controller !== "mcp" || e.minute !== log.timeline[first].minute))) {
    throw new Error("Use a replay with a single coordinated handoff to MCP after a scripted warmup.");
  }
  const k = new JosephTownKernel(log.config, pack, log.version);
  for (const e of log.timeline.slice(0,first)) k.stepMinutes(e.minutes);
  const from = k.date, before = snapshot(k, ids);
  const prior = k.getDailyHashes();
  if (prior.some((entry,i) => entry.hash !== log.dailyHashes[i]?.hash)) throw new Error("Warmup differs");
  for (const e of log.timeline.slice(first)) if (e.t === "step") k.stepMinutes(e.minutes);
  if (k.now !== actual.now) throw new Error("End times differ");
  return { from, until: actual.date, startMinute: log.timeline[first].minute, finalMinute: actual.now, verified: true,
    policy: log.config.baseline, town: pack.meta.name, scenario:log.config.scenario,
    actual: outcomes(before, snapshot(actual,ids)), scripted: outcomes(before, snapshot(k,ids)),
    recordedActions: log.timeline.filter(e => e.t === "action").map(e => ({minute:e.minute, id:e.actorId, type:e.action.type, owner:!!e.byOwner})) };
}
const [, , arg, scenario, seed, policy] = process.argv;
console.log(JSON.stringify(arg === "--scenario" ? runPreset(scenario, Number(seed), policy) : compare(arg)));
