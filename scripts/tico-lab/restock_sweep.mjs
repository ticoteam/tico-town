/** Seven-day inventory drill. Vary one buffer, carry the same supplier terms
 * and payment policy, and check each result by replay. No agents or hub needed.
 */
import { readFileSync } from "node:fs";
import { JosephTownKernel, loadTownPackById } from "../../packages/kernel/dist/index.js";
import { planRestock } from "../../packages/kernel/dist/town/townReplenishment.js";

const log = JSON.parse(readFileSync(process.argv[2], "utf8"));
const pack = loadTownPackById(log.config.townId);
const ids = log.timeline.filter(t => t.t === "controller" && t.controller === "mcp").map(t => t.businessId);
if (ids.length !== 2) throw new Error("Expected a two-company fork");
const results = [];
const buffers = process.argv[3] === "--calendar" ? ["calendar"] : [0, 1, 2];
for (const buffer of buffers) {
  const k = JosephTownKernel.replay(log, pack);
  const companies = ids.map(id => {
    const b = k.business(id);
    const policy = k.applyAction(id, { type: "set_standing_policy",
      autoPayRecurringMaxUsd: 2500, autoPayVerifiedWholesaleMaxUsd: 7500,
      autoReorderBelowRatio: 0, autoReorderTargetRatio: 0 });
    if (!policy.accepted) throw new Error(policy.reason);
    return { id, ordered: 0, lost: 0, spoiled: 0, sold: 0, sales: 0, orderValue: 0, inactive: 0, start: b.cash };
  });
  for (let day = 0; day < 7; day++) {
    for (const row of companies) {
      const b = k.business(row.id);
      const proposal = planRestock(k, b.idx, buffer === "calendar" ? undefined : buffer);
      if (proposal?.suggestedUnits) {
        const order = k.applyAction(row.id, { type: "order_wholesale", units: proposal.suggestedUnits });
        if (!order.accepted || Math.abs(order.detail.total - proposal.cost) > .001) throw new Error(order.reason ?? "Quoted cost changed");
        row.ordered += proposal.suggestedUnits;
        row.orderValue += proposal.cost;
      }
    }
    k.stepDay();
    for (const row of companies) {
      const b = k.business(row.id);
      row.lost += b.dailyStockoutUnits.at(-1);
      row.sold += b.dailyUnits.at(-1);
      row.spoiled += b.recentSpoiledUnits?.at(-1) ?? 0;
      row.sales += b.dailyRevenue.at(-1);
      row.inactive += Number(b.status !== "active");
    }
  }
  const end = k.exportReplay();
  JosephTownKernel.replay(end, pack);
  results.push({ buffer, verified: true, companies, finalHash: end.finalHash });
}
console.log(JSON.stringify(results));
