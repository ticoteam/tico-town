/** Produce a private, replay-verified checkpoint shared by both arms of a trial. */
import { readFileSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { JosephTownKernel, loadTownPackById } from "../../packages/kernel/dist/index.js";
const [, , output, start, seedText, source, scenario = "stress_week", stressText, ...selected] = process.argv;
const day = Number(start), seed = Number(seedText), scenarioStartDay = Number(stressText ?? day + 3);
if (!output || !Number.isSafeInteger(day) || day < 0 || day >= 1460 || !Number.isSafeInteger(seed) ||
    !Number.isSafeInteger(scenarioStartDay) || scenarioStartDay < 0 || !["stress_week", "normal"].includes(scenario)) {
  throw new Error("fork.mjs OUTPUT DAY SEED [PRIOR_REPLAY|-] [normal|stress_week] [STRESS_DAY] [BUSINESS_A BUSINESS_B]");
}
const prior = source && source !== "-" ? JSON.parse(readFileSync(source, "utf8")) : null;
const townId = "wallowa-county-or", pack = loadTownPackById(townId);
if (prior && (prior.config.townId !== townId || prior.config.seed !== seed)) throw new Error("Seed or town mismatch");
const privateSeed = prior?.config.privateSeed ?? randomInt(1, 2 ** 31);
const kernel = new JosephTownKernel({ townId, seed, privateSeed, baseline: "diligent", policyMode: "scoped",
  scenario, scenarioStartDay, humanOwner: true, ownerReplyTimeoutMinutes: 120 }, pack);
const businesses = selected.length ? selected : ["cheyenne-cafe", "old-towns-cafe"];
if (businesses.length !== 2 || new Set(businesses).size !== 2 || businesses.some(id => !kernel.business(id))) {
  throw new Error("Select two distinct business IDs from the county");
}
kernel.runDays(day);
for (const id of businesses) {
  if (kernel.business(id).status === "closed") throw new Error("One of the selected businesses is already closed");
  kernel.setController(id, "mcp");
}
const log = kernel.exportReplay();
JosephTownKernel.replay(log, pack);
writeFileSync(output, JSON.stringify(log), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ seed, day, scenario, scenarioStartDay, date:kernel.date, fork:log.finalHash,
  matchesPriorWarmup:prior ? log.dailyHashes.every((h,i)=>prior.dailyHashes[i]?.hash === h.hash) : null,
  businesses: businesses.map(id => {
    const b = kernel.business(id);
    return { id, cash: b.cash, status: b.status, stock: b.inventory, capacity: b.inventoryMax, rooms: b.rooms,
      demand7: Math.round(b.dailyUnits.slice(-7).reduce((s,x) => s+x,0) + b.dailyStockoutUnits.slice(-7).reduce((s,x) => s+x,0)),
      openBills: kernel.state.bills.filter(x => x.payerId === id && ["open","overdue"].includes(x.status)).length };
  }), verified: true }));
