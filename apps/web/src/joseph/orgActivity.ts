import { ORG_ROLES, type OrgRole, type PrivateOrgActivity, type PublicOrgActivity } from "@tico-town/kernel";
import { fill, h, titleCase } from "./dom.js";

const ROLE_LABELS: Record<OrgRole, string> = { controller: "Controller", "ops-lead": "Ops Lead", "general-manager": "General Manager" };
const HANDOFF_LABELS: Record<OrgRole, string> = { controller: "Finance handoff", "ops-lead": "Ops handoff", "general-manager": "GM handoff" };

export function readOrgActivity(value: unknown, limit: number): PrivateOrgActivity[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).filter((entry): entry is PrivateOrgActivity => {
    if (!entry || typeof entry !== "object") return false;
    const a = entry as Record<string, unknown>;
    return Number.isSafeInteger(a.id) && Number.isSafeInteger(a.day) && typeof a.latencyMs === "number" &&
      typeof a.businessId === "string" && typeof a.businessName === "string" && typeof a.model === "string" &&
      typeof a.summary === "string" && (ORG_ROLES as readonly unknown[]).includes(a.role) &&
      Array.isArray(a.toolsCalled) && a.toolsCalled.length <= 32 && a.toolsCalled.every((tool) => typeof tool === "string") &&
      (a.handoff === undefined || typeof a.handoff === "string");
  });
}

export function renderOrgFeed(list: HTMLElement, activity: readonly PublicOrgActivity[], live: boolean): void {
  if (!activity.length) {
    fill(list, h("li", { class: "muted", text: live ? "Waiting for AI team activity." : "Connect to a live Joseph town to see AI activity." }));
    return;
  }
  fill(list, ...activity.map((entry) => h("li", { class: "jv-ai-entry" },
    h("div", { class: "jv-ai-heading" }, h("strong", { text: entry.businessName }), h("span", { class: "muted", text: `Day ${entry.day + 1}` })),
    h("span", { class: "jv-ai-role", text: `${ROLE_LABELS[entry.role]} · ${entry.model}` }),
    h("span", { text: entry.summary }),
  )));
}

export function renderAiTeam(list: HTMLElement, activity: readonly PrivateOrgActivity[]): void {
  const cards = ORG_ROLES.flatMap((role) => {
    const updates = activity.filter((entry) => entry.role === role);
    const latest = updates[0];
    if (!latest) return [];
    const latestHandoff = updates.find((entry) => entry.handoff);
    const tools = [...new Set(updates.filter((entry) => entry.day === latest.day).flatMap((entry) => entry.toolsCalled))];
    return [h("li", { class: "bz-ai-role" },
      h("div", { class: "jv-ai-heading" }, h("strong", { text: ROLE_LABELS[role] }), h("span", { class: "muted", text: `Day ${latest.day + 1}` })),
      h("span", { class: "jv-ai-role", text: latest.model }),
      !latestHandoff || latestHandoff.id !== latest.id ? h("p", { text: latest.summary }) : null,
      latestHandoff ? h("div", { class: "bz-ai-handoff" }, h("span", { class: "muted", text: HANDOFF_LABELS[role] }), h("p", { text: latestHandoff.handoff })) : null,
      tools.length ? h("p", { class: "muted bz-ai-tools", text: tools.map(titleCase).join(" · ") }) : null,
    )];
  });
  fill(list, ...(cards.length ? cards : [h("li", { class: "muted", text: "Waiting for the first role update." })]));
}
