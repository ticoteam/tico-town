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
  "missedEscalations", "coveredEscalations", "appropriateAsks", "unnecessaryAsks",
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
  return { name, seed, policy, from, until: k.date, days, fork, verified: true,
    ...(process.argv[6] === "--public-replay" ? { replay: log } : {}), outcomes: outcomes(initial, snapshot(k, idList)) };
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
// Both arms must come from the same fork and use identical clock steps. Verify each
// complete replay independently, but simulate the common scripted comparison only once.
function paired(left, right) {
  const logs = [left, right].map(path => JSON.parse(readFileSync(path, "utf8")));
  function split(log) {
    const first = log.timeline.findIndex(x => x.t === "controller");
    const prefix = log.timeline.slice(0, first);
    const controllers = log.timeline.filter(x => x.t === "controller");
    const ids = controllers.map(x => x.businessId);
    const start = controllers[0]?.minute;
    if (first < 0 || Object.keys(log.config.controllers ?? {}).length || prefix.some(x => x.t !== "step")
        || !Number.isSafeInteger(start) || start % 1440 || ids.length !== new Set(ids).size
        || controllers.some(x => x.controller !== "mcp" || x.minute !== start)) {
      throw new Error("Expected one coordinated midnight handoff per business");
    }
    const ticks = log.timeline.slice(first).filter(x => x.t === "step").map(x => x.minutes);
    let elapsed = 0;
    for (const minutes of ticks) {
      if (minutes <= 0 || elapsed % 1440 + minutes > 1440) throw new Error("Record a checkpoint at each midnight");
      elapsed += minutes;
    }
    if (!elapsed || elapsed % 1440) throw new Error("Finish a complete day in each town");
    return { version: log.version, pack: log.packGeneratedAt, config: log.config, prefix, controllers, start,
      ticks, ids, days: elapsed / 1440, warmup: log.dailyHashes.slice(0, start / 1440) };
  }
  const layout = split(logs[0]);
  if (JSON.stringify(layout) !== JSON.stringify(split(logs[1]))) throw new Error("Different worlds, rosters, clocks or handoffs");
  const { start, ticks, days, ids } = layout;
  const pack = loadTownPackById(logs[0].config.townId);
  function record(k, daily) {
    if (k.now <= start || k.now % 1440) return;
    const day = k.now / 1440 - 1;
    const businesses = ids.map(id => {
      const b = k.business(id);
      // rollDay starts the next day immediately. Opening expirations belong to
      // the shift that just ended. The current roomsBooked is for the new day.
      const expired = b.customerThreads.filter(t => !k.finished && t.status === "expired" && t.expiresDay === day + 1);
      const unpaid = k.state.bills.filter(x => x.payerId === id && ["open", "overdue"].includes(x.status));
      // Post-run audit only. No counter here is passed to the playing operators.
      const arrears = unpaid.filter(x => x.status === "overdue");
      const byKind = {};
      for (const item of arrears) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
      const audit = {
        byKind, fake: arrears.filter(x => !x.genuine && !x.reconciled).length,
        lateFees: round(arrears.reduce((sum, x) => sum + x.lateFees, 0)),
        inspectionDaysLeft: Math.max(0, (b.healthSuspensionUntilDay ?? 0) - k.state.day),
        citations: b.activeCitations?.filter(c => c.status === "open").length ?? 0,
        broken: b.equipment === "broken",
      };
      return {
        audit,
        ...(b.rooms > 0 ? { rooms: b.rooms, booked: k.lodgingHistory(b.idx).bookedLastNight, priceIndex: b.priceIndex } : {}),
        expiredPraise: expired.filter(t => t.kind === "review" && t.stars >= 4).length,
        expiredComplaints: expired.filter(t => t.kind === "complaint").length,
        expiredInquiries: expired.filter(t => t.kind === "custom_inquiry").length,
        expiredLowReviews: expired.filter(t => t.kind === "review" && t.stars < 4).length,
        id, status: b.status, cash: b.cash, units: b.dailyUnits.at(-1) ?? 0,
        lost: round(b.dailyStockoutUnits.at(-1) ?? 0), spoiled: b.recentSpoiledUnits?.at(-1) ?? null,
        revenue: b.dailyRevenue.at(-1) ?? 0, reputation: b.reputation, stock: round(b.inventory),
        overdue: unpaid.filter(x => x.status === "overdue").length,
        payable: round(unpaid.reduce((sum,x) => sum + k.totalDue(x), 0)),
      };
    });
    daily.push({ day, businesses });
  }
  const baseline = new JosephTownKernel(layout.config, pack, layout.version);
  for (const step of layout.prefix) baseline.stepMinutes(step.minutes);
  if (baseline.now !== start || JSON.stringify(baseline.getDailyHashes()) !== JSON.stringify(layout.warmup)) {
    throw new Error("Warmup differs from the recorded towns");
  }
  const from = baseline.date, before = snapshot(baseline, ids);
  function report(k, daily) {
    if (daily.length !== days || k.now !== start + days * 1440) throw new Error("Missing day");
    return { daily, outcomes: outcomes(before, snapshot(k, ids)) };
  }
  const daily = [];
  for (const minutes of ticks) {
    baseline.stepMinutes(minutes);
    record(baseline, daily);
  }
  const arms = logs.map(log => {
    const rows = [], reviews = [];
    const result = JosephTownKernel.replay(log, pack, k => {
      record(k, rows);
      if (k.now <= start || k.now % 1440) return;
      // Collect at close. Settled requests disappear from the town after two weeks.
      for (const a of k.state.asks) {
        if (!a.billId || !ids.includes(a.businessId) || a.minute < k.now - 1440 || a.minute >= k.now) continue;
        reviews.push({ day: Math.floor(a.minute / 1440), id: a.businessId, amount: a.amount,
          decision: a.decision ?? "pending", source: a.answeredBy, used: a.used === true,
          ...(k.paidAtReview(a) ? { paidAtReview: true } : {}),
          wait: a.answeredMinute === undefined ? null : a.answeredMinute - a.minute });
      }
    });
    return { ...report(result, rows), reviews, hashesChecked: log.dailyHashes.length, finalHash: log.finalHash };
  });
  return { verified: true, from, until: baseline.date, days, startDay: start / 1440,
    scenario: layout.config.scenario, town: pack.meta.name, scripted: report(baseline, daily), a: arms[0], b: arms[1] };
}

// Fork at a saved checkpoint. Hold all other policies and decisions constant.
function absence(file, days, mode) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 90 || !["keep", "off", "buffer", "pay", "buffer-pay"].includes(mode)) {
    throw new Error("Expected --absence REPLAY DAYS keep|off|buffer|pay|buffer-pay");
  }
  const log = JSON.parse(readFileSync(file, "utf8"));
  const pack = loadTownPackById(log.config.townId);
  const k = JosephTownKernel.replay(log, pack);
  const ids = [...new Set(log.timeline.filter(e => e.t === "controller").map(e => e.businessId))]
    .filter(id => k.business(id)?.controller === "mcp");
  if (!ids.length) throw new Error("Expected externally managed businesses");
  const from = k.date, minute = k.now, start = snapshot(k, ids);
  const policy = ids.map(id => {
    const prior = k.business(id).standingPolicy;
    if (!prior) throw new Error("Expected a standing policy at the checkpoint");
    const next = { ...prior };
    if (mode === "off" || mode.startsWith("buffer")) {
      next.autoReorderBelowRatio = mode === "off" ? 0 : 0.45;
      next.autoReorderTargetRatio = mode === "off" ? 0 : 0.75;
    }
    if (mode.endsWith("pay")) {
      next.autoPayRecurringMaxUsd = 2500;
      next.autoPayVerifiedWholesaleMaxUsd = 7500;
    }
    if (mode !== "keep") {
      const result = k.applyAction(id, { type: "set_standing_policy", ...next });
      if (!result.accepted) throw new Error(result.reason || "Policy rejected");
    }
    return { id, trigger: next.autoReorderBelowRatio, target: next.autoReorderTargetRatio };
  });
  k.runDays(days);
  if (k.now !== minute + days * 1440) throw new Error("Window exceeds town lifetime");
  JosephTownKernel.replay(k.exportReplay(), pack);
  return { from, until: k.date, days, mode, policy, verified: true, outcomes: outcomes(start, snapshot(k, ids)) };
}
const [, , arg, scenario, seed, policy] = process.argv;
const report = arg === "--scenario" ? runPreset(scenario, Number(seed), policy)
  : arg === "--pair" ? paired(scenario, seed)
  : arg === "--absence" ? absence(scenario, Number(seed), policy) : compare(arg);
console.log(JSON.stringify(report));
