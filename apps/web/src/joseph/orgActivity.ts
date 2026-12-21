import { ORG_CHARTS, ORG_ROLES, type OrgRole, type PrivateOrgActivity, type PublicOrgActivity } from "@tico-town/kernel";
import { fill, h, titleCase } from "./dom.js";

const ROLE_LABELS: Record<OrgRole, string> = {
  controller: "Controller", "ops-lead": "Ops Lead", "general-manager": "General Manager",
  "peer-1": "Peer 1", "peer-2": "Peer 2", "peer-3": "Peer 3",
  ceo: "CEO", "finance-clerk": "Finance Clerk", "ops-specialist": "Ops Specialist", "customer-rep": "Customer Rep",
  "owner-cash": "Cash Owner", "owner-customers": "Customer Owner", "owner-operations": "Ops Owner",
};
const HANDOFF_LABELS: Partial<Record<OrgRole, string>> = {
  controller: "Finance handoff", "ops-lead": "Ops handoff", "general-manager": "GM handoff", ceo: "CEO directive",
};
const CHART_LABELS: Record<(typeof ORG_CHARTS)[number], string> = {
  solo: "Solo", duo: "Duo", trio: "Trio", "flat-none": "No Org Chart", "traditional-hierarchy": "Traditional · Hierarchy",
  "ownership-domains": "Ownership · Domains", "ownership-pod-ceo": "Ownership · Pod+GM", "solo-founder": "Solo Founder",
};

function chartBadge(chart: string | undefined): HTMLElement | null {
  const label = ORG_CHARTS.find((known) => known === chart);
  return label ? h("span", { class: "jv-ai-chart", text: CHART_LABELS[label] }) : null;
}

export function readOrgActivity(value: unknown, limit: number): PrivateOrgActivity[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).filter((entry): entry is PrivateOrgActivity => {
    if (!entry || typeof entry !== "object") return false;
    const a = entry as Record<string, unknown>;
    return Number.isSafeInteger(a.id) && Number.isSafeInteger(a.day) && typeof a.latencyMs === "number" && Number.isFinite(a.latencyMs) && a.latencyMs >= 0 &&
      typeof a.businessId === "string" && typeof a.businessName === "string" && typeof a.model === "string" &&
      typeof a.summary === "string" && (ORG_ROLES as readonly unknown[]).includes(a.role) &&
      Array.isArray(a.toolsCalled) && a.toolsCalled.length <= 32 && a.toolsCalled.every((tool) => typeof tool === "string") &&
      (a.orgChart === undefined || (ORG_CHARTS as readonly unknown[]).includes(a.orgChart)) &&
      (a.handoff === undefined || typeof a.handoff === "string");
  });
}

function duration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function renderOrgFeed(list: HTMLElement, activity: readonly PublicOrgActivity[], live: boolean, inspect?: (id: string) => void): void {
  if (!activity.length) {
    fill(list, h("li", { class: "muted", text: live ? "Waiting for AI team activity." : "Connect to a live town to see agent activity." }));
    return;
  }
  fill(list, ...activity.map((entry) => h("li", { class: "jv-ai-entry" },
    h("div", { class: "jv-ai-heading" }, inspect
      ? h("button", { type: "button", class: "jv-inspect-agent", text: entry.businessName, onclick: () => inspect(entry.businessId) })
      : h("strong", { text: entry.businessName }), h("span", { class: "muted", text: `Day ${entry.day + 1}` })),
    h("div", { class: "jv-ai-meta" }, h("span", { class: "jv-ai-role", text: `${ROLE_LABELS[entry.role]} · ${entry.model}` }), chartBadge(entry.orgChart), h("span", { class: "muted", text: duration(entry.latencyMs) })),
    h("span", { text: entry.summary }),
  )));
}

export function renderAiTeam(list: HTMLElement, activity: readonly PrivateOrgActivity[]): void {
  const chart = activity[0]?.orgChart;
  const cards = ORG_ROLES.flatMap((role) => {
    const updates = activity.filter((entry) => entry.role === role && entry.orgChart === chart);
    const latest = updates[0];
    if (!latest) return [];
    const latestHandoff = updates.find((entry) => entry.handoff);
    const tools = [...new Set(updates.filter((entry) => entry.day === latest.day).flatMap((entry) => entry.toolsCalled))];
    return [h("li", { class: "bz-ai-role" },
      h("div", { class: "jv-ai-heading" }, h("strong", { text: ROLE_LABELS[role] }), h("span", { class: "muted", text: `Day ${latest.day + 1}` })),
      h("div", { class: "jv-ai-meta" }, h("span", { class: "jv-ai-role", text: latest.model }), chartBadge(latest.orgChart), h("span", { class: "muted", text: duration(latest.latencyMs) })),
      !latestHandoff || latestHandoff.id !== latest.id ? h("p", { text: latest.summary }) : null,
      latestHandoff ? h("div", { class: "bz-ai-handoff" }, h("span", { class: "muted", text: `${HANDOFF_LABELS[role] ?? "Team handoff"} · Day ${latestHandoff.day + 1}` }), h("p", { text: latestHandoff.handoff })) : null,
      tools.length ? h("p", { class: "muted bz-ai-tools", text: tools.map(titleCase).join(" · ") }) : null,
    )];
  });
  fill(list, ...(cards.length ? cards : [h("li", { class: "muted", text: "Waiting for the first role update." })]));
}
