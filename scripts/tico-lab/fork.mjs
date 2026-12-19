/** Produce a private, replay-verified checkpoint shared by both arms of a trial. */
import { readFileSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { JosephTownKernel, loadTownPackById } from "../../packages/kernel/dist/index.js";
const [, , output, start, seedText, source, scenario = "stress_week", stressText] = process.argv;
const day = Number(start), seed = Number(seedText), scenarioStartDay = Number(stressText ?? day + 3);
if (!output || !Number.isSafeInteger(day) || day < 0 || day >= 1460 || !Number.isSafeInteger(seed) ||
    !Number.isSafeInteger(scenarioStartDay) || scenarioStartDay < 0 || !["stress_week", "normal"].includes(scenario)) {
  throw new Error("fork.mjs OUTPUT DAY SEED [PRIOR_REPLAY|-] [normal|stress_week] [STRESS_DAY]");
}
const prior = source && source !== "-" ? JSON.parse(readFileSync(source, "utf8")) : null;
const townId = "wallowa-county-or", pack = loadTownPackById(townId);
if (prior && (prior.config.townId !== townId || prior.config.seed !== seed)) throw new Error("Seed or town mismatch");
const privateSeed = prior?.config.privateSeed ?? randomInt(1, 2 ** 31);
const kernel = new JosephTownKernel({ townId, seed, privateSeed, baseline: "diligent", policyMode: "scoped",
  scenario, scenarioStartDay, humanOwner: true, ownerReplyTimeoutMinutes: 120 }, pack);
kernel.runDays(day);
const businesses = ["cheyenne-cafe", "old-towns-cafe"];
for (const id of businesses) kernel.setController(id, "mcp");
const log = kernel.exportReplay();
JosephTownKernel.replay(log, pack);
writeFileSync(output, JSON.stringify(log), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ seed, day, scenario, scenarioStartDay, date:kernel.date, fork:log.finalHash,
  matchesPriorWarmup:prior ? log.dailyHashes.every((h,i)=>prior.dailyHashes[i]?.hash === h.hash) : null,
  businesses:businesses.map(id=>({id,cash:kernel.business(id).cash,status:kernel.business(id).status})), verified:true }));
