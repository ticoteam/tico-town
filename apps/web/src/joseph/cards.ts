/** Citizen profile and business inspector cards, shared by the God View and My Business tabs. */
import type { TownBusiness } from "@tico-town/kernel";
import { clock12, count, h, money, pct, titleCase } from "./dom.js";
import { ACTIVITY_COLORS, LIGHT_COLORS, LIGHT_LABELS, hoursOn, type BizLight } from "./townGeo.js";
import type { CitizenProfile, FrameBusiness, OwnerPortal } from "./townSource.js";

export interface CardHandlers {
  onBusiness?: (id: string) => void;
  onCitizen?: (id: string) => void;
  onOpenMyBusiness?: (id: string) => void;
  /** Building id → human place name ("Cheyenne Cafe", "home", "412 East 3rd Street"). */
  placeName?: (buildingId: string | null) => string;
}

function stat(label: string, value: string, tone?: "good" | "bad" | "warn"): HTMLElement {
  return h("div", { class: "jv-stat" }, h("small", { text: label }), h("strong", { class: tone ?? "", title: value, text: value }));
}

export function lightBadge(light: BizLight): HTMLElement {
  const el = h("span", { class: `jv-light jv-light-${light}`, text: LIGHT_LABELS[light] });
  el.style.setProperty("--c", LIGHT_COLORS[light]);
  return el;
}

function activityChip(activity: string): HTMLElement {
  const el = h("span", { class: "jv-chip", text: titleCase(activity) });
  el.style.setProperty("--c", ACTIVITY_COLORS[activity] ?? "#94a3b8");
  return el;
}

function linkButton(text: string, onClick?: () => void): HTMLElement {
  return onClick ? h("button", { class: "jv-link", type: "button", onclick: onClick, text }) : h("span", { text });
}

export function citizenCard(
  p: CitizenProfile,
  extras: { householdCash: number; avoided: Array<{ businessId: string; name: string; affinity: number }> } | null,
  handlers: CardHandlers,
  onClose?: () => void,
): HTMLElement {
  const emp = p.employment as Record<string, unknown> | null;
  const place = handlers.placeName ?? ((id: string | null) => id ?? "—");
  const employer =
    !emp ? (p.role === "retiree" ? "Retired" : p.role === "student" ? "Student" : p.role === "child" ? "Child" : "Not working")
    : emp.status === "laid_off" ? `Laid off from ${String(emp.formerEmployer ?? "")}`
    : `${String(emp.profession ?? "Staff")} · ${String(emp.employer ?? "")}`;
  const heading = p.now.heading ? place(p.now.heading) : null;
  const at = p.now.buildingId ? place(p.now.buildingId) : null;
  const where = p.now.offMap ? "Out of town on OR-82" : heading ? `→ ${heading}` : at ? `at ${at}` : "";
  const loves = p.favorites.filter((f) => f.affinity > 0).slice(0, 3);
  const avoids = extras ? extras.avoided : p.favorites.filter((f) => f.affinity < 0).slice(0, 3);
  const empId = emp && typeof emp.employerId === "string" ? emp.employerId : null;

  return h(
    "article",
    { class: "jv-card jv-citizen" },
    h(
      "header",
      { class: "jv-card-head" },
      h("div", { class: "jv-avatar", text: p.name.split(/\s+/).map((s) => s[0]).join("").slice(0, 2) }),
      h("div", { class: "jv-card-title" }, h("h3", { text: p.name }), h("p", { class: "muted", text: `${p.age} · ${titleCase(p.ageGroup)} · ${p.id}` })),
      onClose ? h("button", { class: "jv-x", type: "button", "aria-label": "Close", onclick: onClose, text: "×" }) : null,
    ),
    h("div", { class: "jv-now" }, activityChip(p.now.activity), h("span", { class: "muted", text: where })),
    h(
      "dl",
      { class: "jv-dl" },
      h("dt", { text: "Home" }),
      h("dd", { text: `${p.household.address} · ${p.household.size}-person ${p.household.tenure === "own" ? "owner" : "renter"} household` }),
      h("dt", { text: "Work" }),
      h("dd", null, empId && handlers.onBusiness ? linkButton(employer, () => handlers.onBusiness!(empId)) : employer),
      h("dt", { text: extras ? "Household cash" : "Income" }),
      h("dd", { text: extras ? money(extras.householdCash) : p.household.incomeBand }),
    ),
    loves.length + avoids.length > 0
      ? h(
          "div",
          { class: "jv-affinity" },
          loves.length ? h("div", null, h("small", { text: "Remembers fondly" }), ...loves.map((f) => h("div", { class: "jv-aff good" }, linkButton(f.name, handlers.onBusiness ? () => handlers.onBusiness!(f.businessId) : undefined), h("span", { text: `+${f.affinity}` })))) : null,
          avoids.length ? h("div", null, h("small", { text: "Avoids" }), ...avoids.map((f) => h("div", { class: "jv-aff bad" }, linkButton(f.name, handlers.onBusiness ? () => handlers.onBusiness!(f.businessId) : undefined), h("span", { text: String(f.affinity) })))) : null,
        )
      : null,
    p.today.length
      ? h(
          "details",
          { class: "jv-plan" },
          h("summary", { text: `Today's plan · ${p.today.length} stops` }),
          h("ol", null, ...p.today.map((s) => h("li", null, h("span", { class: "mono", text: `${s.from}–${s.to}` }), activityChip(s.activity), h("span", { class: "muted", text: place(s.place === "home" ? null : s.place) || s.place })))),
        )
      : null,
  );
}

export function businessInspector(
  fb: FrameBusiness,
  st: TownBusiness | undefined,
  date: string,
  portal: OwnerPortal | null,
  handlers: CardHandlers,
  onClose?: () => void,
  /** Set while scrubbing: everything shown comes from that frame, and nothing from now. */
  replay?: { label: string },
): HTMLElement {
  if (replay) portal = null;
  const net = fb.netThisMonth;
  const unpaid = portal?.openBills ?? [];
  const overdue = unpaid.filter((b) => b.status === "overdue").length;
  const ar = (portal?.receivablesList ?? []).filter((r) => r.status !== "paid" && r.status !== "written_off");
  return h(
    "article",
    { class: "jv-card jv-biz" },
    h(
      "header",
      { class: "jv-card-head" },
      h("div", { class: "jv-biz-swatch" }),
      h("div", { class: "jv-card-title" }, h("h3", { text: fb.name }), h("p", { class: "muted", text: `${titleCase(fb.category)} · ${fb.address}` })),
      onClose ? h("button", { class: "jv-x", type: "button", "aria-label": "Close", onclick: onClose, text: "×" }) : null,
    ),
    h(
      "div",
      { class: "jv-badges" },
      lightBadge(fb.light),
      fb.status !== "active" ? h("span", { class: `jv-pill ${fb.status}`, text: fb.status.toUpperCase() }) : null,
      h("span", { class: "jv-pill", text: st ? hoursOn(st.schedule, date) : fb.openNow ? "Open now" : "Closed now" }),
      fb.equipment === "broken" ? h("span", { class: "jv-pill bad", text: "Equipment down" }) : null,
      replay ? h("span", { class: "jv-pill accent", text: `Replay · ${replay.label}` }) : null,
    ),
    h(
      "div",
      { class: "jv-stats" },
      ...(fb.cash !== undefined
        ? [
            stat("Cash", money(fb.cash), fb.cash < 2000 ? "bad" : undefined),
            stat("Net · month", net !== undefined ? money(net) : "—", net === undefined ? undefined : net >= 0 ? "good" : "bad"),
            stat("Sales · 30d", fb.revenue30 !== undefined ? money(fb.revenue30) : "—"),
            stat("Runway", fb.runwayDays !== undefined ? `${Math.round(fb.runwayDays)}d` : "—", fb.runwayDays !== undefined && fb.runwayDays < 10 ? "bad" : undefined),
          ]
        : []),
      stat("Customers", `${count(fb.customersToday)} today`),
      stat("On shift", fb.onShift !== undefined ? `${fb.onShift} of ${fb.staff}${portal?.staff.temps ? ` +${portal.staff.temps}` : ""}` : `${count(fb.staff)} staff`),
      stat("Reputation", fb.reputation.toFixed(1)),
      stat("Prices", `${fb.priceIndex.toFixed(2)}×`),
    ),
    portal
      ? h(
          "div",
          { class: "jv-lines" },
          h("div", null, h("span", { text: "Unpaid bills" }), h("strong", { class: overdue ? "bad" : "", text: `${unpaid.length} · ${money(unpaid.reduce((s, b) => s + b.totalDue, 0))}${overdue ? ` · ${overdue} overdue` : ""}` })),
          h("div", null, h("span", { text: "Receivables (AR)" }), h("strong", { text: `${ar.length} · ${money(ar.reduce((s, r) => s + r.amount, 0))}` })),
          h("div", null, h("span", { text: "STCU credit" }), h("strong", { text: `${money(portal.credit.principal)} of ${money(portal.credit.limit)}${portal.credit.frozen ? " · frozen" : ""}` })),
          portal.regularCustomers.length
            ? h(
                "div",
                { class: "jv-regulars" },
                h("span", { text: "Regulars" }),
                h("div", null, ...portal.regularCustomers.slice(0, 4).map((r) => linkButton(r.name, handlers.onCitizen ? () => handlers.onCitizen!(r.citizenId) : undefined))),
              )
            : null,
        )
      : h("p", {
          class: "muted small",
          text: replay
            ? `Figures as of ${replay.label}. Bills, receivables, credit and regulars show only at Live.`
            : "Live server view: money and bills are private to the owner portal.",
        }),
    handlers.onOpenMyBusiness ? h("button", { class: "primary jv-wide", type: "button", onclick: () => handlers.onOpenMyBusiness!(fb.id), text: "Open My Business View →" }) : null,
  );
}

/**
 * A resident while scrubbing the replay: only what that frame recorded (where they were and what
 * they were doing). Home, work, plans and money are today's, so they wait for Live.
 */
export function replayCitizenCard(c: { id: string; name: string }, activity: string, label: string, onClose?: () => void): HTMLElement {
  return h(
    "article",
    { class: "jv-card jv-citizen" },
    h(
      "header",
      { class: "jv-card-head" },
      h("div", { class: "jv-avatar", text: c.name.split(/\s+/).map((s) => s[0]).join("").slice(0, 2) }),
      h("div", { class: "jv-card-title" }, h("h3", { text: c.name }), h("p", { class: "muted", text: c.id })),
      onClose ? h("button", { class: "jv-x", type: "button", "aria-label": "Close", onclick: onClose, text: "×" }) : null,
    ),
    h("div", { class: "jv-now" }, activityChip(activity), h("span", { class: "jv-pill accent", text: `Replay · ${label}` })),
    h("p", { class: "muted small", text: "The full profile (home, work, plans, money) shows at Live." }),
  );
}

export function civicCard(c: { id: string; name: string; category: string }, st: TownBusiness | undefined, date: string, onClose?: () => void): HTMLElement {
  return h(
    "article",
    { class: "jv-card jv-civic" },
    h(
      "header",
      { class: "jv-card-head" },
      h("div", { class: "jv-biz-swatch civic" }),
      h("div", { class: "jv-card-title" }, h("h3", { text: c.name }), h("p", { class: "muted", text: `${titleCase(c.category)}${st ? ` · ${st.address}` : ""}` })),
      onClose ? h("button", { class: "jv-x", type: "button", "aria-label": "Close", onclick: onClose, text: "×" }) : null,
    ),
    h("div", { class: "jv-badges" }, h("span", { class: "jv-pill civic", text: "Civic anchor" }), st ? h("span", { class: "jv-pill", text: hoursOn(st.schedule, date) }) : null),
    h("p", { class: "muted small", text: "Civic and external anchors employ residents and draw foot traffic; they aren't run by a Tico." }),
  );
}

export function moverCard(kind: string, id: string, onClose?: () => void): HTMLElement {
  const truck = kind === "truck";
  return h(
    "article",
    { class: "jv-card" },
    h(
      "header",
      { class: "jv-card-head" },
      h("div", { class: `jv-biz-swatch ${truck ? "truck" : "tourist"}` }),
      h("div", { class: "jv-card-title" }, h("h3", { text: truck ? "Highway 82 freight truck" : "Visiting party" }), h("p", { class: "muted", text: id })),
      onClose ? h("button", { class: "jv-x", type: "button", "aria-label": "Close", onclick: onClose, text: "×" }) : null,
    ),
    h("p", { class: "muted small", text: truck ? "Wholesale deliveries roll in from La Grande on OR-82 for the 10:00 drop; snow or deep cold holds them at the county line." : "Tourists arrive on OR-82, OR-351 (Wallowa Lake) and OR-350 (Imnaha), staying in Joseph's lodging or day-tripping." }),
  );
}

export { clock12, pct };
