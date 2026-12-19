import { fill, h, money } from "./dom.js";
import type { OwnerPortal } from "./townSource.js";

type Input = {
  day: number;
  stock: { units: number } | null;
  last7Days: { units: number };
  incomingTrucks: readonly { units: number; arriveDay: number }[];
  openBills: readonly { totalDue: number; dueDay: number }[];
  customerThreads: readonly { status: string; expiresDay: number }[];
};

/** Includes today, excludes the next check-in. Inbound stock is never counted as on hand. */
export function shiftReview(p: Input, days: number) {
  const cutoff = p.day + days;
  const history = Math.min(7, p.day);
  const volume = p.last7Days.units;
  const use = history > 0 && volume > 0 ? volume / history : null;
  const due = p.openBills.filter(b => b.dueDay < cutoff);
  const inbound = p.incomingTrucks.filter(t => t.arriveDay < cutoff);
  return {
    cover: !p.stock || use === null ? null : p.stock.units / use,
    inbound: inbound.reduce((sum, t) => sum + t.units, 0),
    due: due.length,
    overdue: due.filter(b => b.dueDay < p.day).length,
    amount: due.reduce((sum, b) => sum + b.totalDue, 0),
    expiring: p.customerThreads.filter(t => t.status === "open" && t.expiresDay < cutoff).length,
  };
}

export function stockLabel(cover: number | null) {
  if (cover === null) return "No sales history";
  if (cover === 0) return "Out of stock";
  if (cover < 0.1) return "<0.1 day";
  return `${cover.toFixed(1)} days`;
}

function reorder(p: OwnerPortal): string {
  const policy = p.standingPolicy;
  if (policy === undefined) return "";
  if (!policy?.autoReorderBelowRatio || policy.autoReorderTargetRatio <= policy.autoReorderBelowRatio) return "Auto-reorder off";
  return `Reorder below ${Math.round(100 * policy.autoReorderBelowRatio)}% to ${Math.round(100 * policy.autoReorderTargetRatio)}%`;
}

export function renderReview(el: HTMLElement, p: OwnerPortal, days: number) {
  const r = shiftReview(p, days);
  const item = (title: string, value: string, detail: string, target: string, warn: boolean, note = "") =>
    h("button", {
      type: "button", class: "bz-brief-item",
      onclick: () => {
        const section = document.getElementById(target)?.closest<HTMLElement>("section");
        if (!section) return;
        section.tabIndex = -1;
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: "center" });
      },
    }, h("small", { text: title }), h("strong", { class: warn ? "warn" : "", text: value }), h("span", { text: detail }),
      note && h("small", { text: note }));
  fill(el,
    p.stock && item("Stock on hand", stockLabel(r.cover),
      `${Math.round(p.stock.units)} units now · ${Math.round(r.inbound)} due in`, "bz-ops-info", r.cover !== null && r.cover < days, reorder(p)),
    item("Bills to check", money(r.amount, true), `${r.due} due · ${r.overdue} past due`, "bz-bills", r.overdue > 0),
    item("Customer replies", String(r.expiring), "Open threads expiring", "bz-customers", r.expiring > 0),
    item("Owner decisions", String(p.pendingAsks.length), "Waiting for your reply", "bz-asks", p.pendingAsks.length > 0),
  );
}
