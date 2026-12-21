import { TOWN_SUSPEND_AT_OVERDUE } from "@tico-town/kernel";
import { fill, h, money } from "./dom.js";
import type { OwnerPortal } from "./townSource.js";

type Input = {
  day: number;
  stock: { units: number } | null;
  last7Days: { units: number; stockoutUnits?: number; spoiledUnits?: number };
  incomingTrucks: readonly { units: number; arriveDay: number }[];
  openBills: readonly { totalDue: number; dueDay: number; status?: string; requiresOwnerApproval?: boolean }[];
  customerThreads: readonly { status: string; expiresDay: number }[];
};

/** Includes today, excludes the next check-in. Inbound stock is never counted as on hand. */
export function shiftReview(p: Input, days: number) {
  const cutoff = p.day + days;
  const history = Math.min(7, p.day);
  const volume = p.last7Days.units + (p.last7Days.stockoutUnits ?? 0);
  const use = history > 0 && volume > 0 ? volume / history : null;
  const due = p.openBills.filter(b => b.status === "overdue" || b.dueDay < cutoff);
  const inbound = p.incomingTrucks.filter(t => t.arriveDay < cutoff);
  return {
    cover: !p.stock || use === null ? null : p.stock.units / use,
    inbound: inbound.reduce((sum, t) => sum + t.units, 0),
    due: due.length,
    overdue: due.filter(b => b.status === "overdue" || b.dueDay < p.day).length,
    approvals: due.filter(b => b.requiresOwnerApproval).length,
    amount: due.reduce((sum, b) => sum + b.totalDue, 0),
    // The kernel expires messages at opening time, before the next shift can reply.
    expiring: p.customerThreads.filter(t => t.status === "open" && t.expiresDay <= cutoff).length,
  };
}

export function billWarning(r: ReturnType<typeof shiftReview>) {
  const limit = TOWN_SUSPEND_AT_OVERDUE;
  const risk = r.overdue >= limit ? "Suspension threshold reached"
    : r.overdue === limit - 1 ? "One more late bill risks suspension"
    : r.due >= limit ? `Suspension risk at ${limit} overdue bills` : "";
  return [risk, r.approvals ? `${r.approvals} ${r.approvals === 1 ? "needs" : "need"} owner approval` : ""].filter(Boolean).join(" · ");
}

export function stockLabel(cover: number | null) {
  if (cover === null) return "No sales history";
  if (cover === 0) return "Out of stock";
  if (cover < 0.1) return "<0.1 day";
  const label = cover.toFixed(1);
  return `${label} ${label === "1.0" ? "day" : "days"}`;
}

function demandSummary(p: OwnerPortal): string {
  const { stockoutUnits, spoiledUnits } = p.last7Days;
  if (stockoutUnits === undefined) return "";
  const days = Math.min(p.day, 7);
  if (!days) return "";
  const missed = Math.ceil(stockoutUnits);
  const spoiled = spoiledUnits === undefined ? "" : ` · ${Math.round(spoiledUnits)} spoiled`;
  return `${days}d · ${missed} units unfilled${spoiled}`;
}

function reorder(p: OwnerPortal): string {
  const policy = p.standingPolicy;
  if (policy === undefined) return "";
  if (!policy?.autoReorderBelowRatio || policy.autoReorderTargetRatio <= policy.autoReorderBelowRatio) return "Auto-reorder off";
  return `Reorder below ${Math.round(100 * policy.autoReorderBelowRatio)}% to ${Math.round(100 * policy.autoReorderTargetRatio)}%`;
}

export function renderReview(el: HTMLElement, p: OwnerPortal, days: number) {
  const r = shiftReview(p, days);
  const units = Math.round(p.stock?.units ?? 0);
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
  const deadlines = p.pendingAsks.flatMap(a => a.minutesLeft === undefined ? [] : [a.minutesLeft]);
  const replyHint = deadlines.length ? `Next deadline in ${Math.min(...deadlines)} sim min` : "Awaiting your reply";
  fill(el,
    p.stock && item("Stock on hand", stockLabel(r.cover),
      `${units} ${units === 1 ? "unit" : "units"} now · ${Math.round(r.inbound)} due in`, "bz-ops-info", r.cover !== null && r.cover < days, [demandSummary(p), reorder(p)].filter(Boolean).join(" · ")),
    item("Bills to check", money(r.amount, true), `${r.due} due · ${r.overdue} past due`, "bz-bills", r.overdue > 0 || r.due >= TOWN_SUSPEND_AT_OVERDUE, billWarning(r)),
    item("Customer replies", String(r.expiring), "Reply before next check-in", "bz-customers", r.expiring > 0),
    item("Agent questions", String(p.pendingAsks.length), replyHint, "bz-asks", p.pendingAsks.length > 0),
  );
}
