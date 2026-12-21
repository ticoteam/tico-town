import { RETENTION_BONUS_MINIMUM, type TownAction, type TownCustomerResolution } from "@tico-town/kernel";
import { clock12, count, h, money, titleCase } from "./dom.js";
import type { OwnerPortal } from "./townSource.js";

type Act = (action: TownAction, feedback: string) => void;

function actionForm(label: string, controls: HTMLInputElement[], disabled: boolean, submit: () => void): HTMLElement {
  return h("form", { class: "bz-row bz-org-action", onsubmit: (e) => { e.preventDefault(); submit(); } },
    ...controls, h("button", { type: "submit", disabled, text: label }));
}

function numberInput(label: string, min: number, max: number | null, step: number, value: number, disabled: boolean): HTMLInputElement {
  return h("input", { type: "number", min, max, step, value, disabled, required: true, "aria-label": label, title: label });
}

export function catalogCards(p: OwnerPortal, canAct: boolean, active: boolean, act: Act): HTMLElement[] {
  return (p.skus ?? []).map((sku) => {
    const price = numberInput(`Price for ${sku.label}`, Math.round(sku.basePrice * 50) / 100, Math.round(sku.basePrice * 300) / 100, 0.01, sku.price, !canAct);
    const units = numberInput(`Restock quantity for ${sku.label}`, 1, 5000, 1, Math.max(1, Math.round(sku.maxStock * 0.15)), !active);
    const discount = numberInput(`Discount percent for ${sku.label}`, 5, 50, 1, 10, !canAct);
    const days = numberInput(`Promotion days for ${sku.label}`, 1, 14, 1, 2, !canAct);
    const perishable = sku.spoilageDays === null ? null : sku.oldestStockDays === null ? `Keeps ${sku.spoilageDays} days` : `Oldest stock ${sku.oldestStockDays}d · spoilage after ${sku.spoilageDays}d`;
    const capacity = sku.kind === "room_night" ? "room nights available" : sku.kind === "appointment" ? "appointments available" : "in stock";
    return h("li", { class: "bz-org-item", "data-sku": sku.sku },
      h("div", { class: "bz-org-title" }, h("strong", { text: sku.label }), h("strong", { class: "mono", text: money(sku.effectivePrice, true) })),
      h("small", { class: "muted", text: `${count(sku.stock)} / ${count(sku.maxStock)} ${capacity}${perishable ? ` · ${perishable}` : ""}` }),
      sku.promoEndsDay !== null ? h("small", { class: "bz-org-accent", text: `${sku.promoDiscountPct}% off · ${Math.max(0, sku.promoEndsDay - p.day)}d left` }) : null,
      h("details", { class: "bz-org-details" }, h("summary", { text: "Price, promotions & stock" }),
        actionForm("Set Price", [price], !canAct, () => act({ type: "set_sku_price", sku: sku.sku, price: price.valueAsNumber }, `Price updated for ${sku.label}.`)),
        sku.kind === "stock" ? actionForm("Restock", [units], !active, () => act({ type: "order_sku_stock", sku: sku.sku, units: units.valueAsNumber }, `Ordered ${sku.label} via OR-82.`)) : null,
        actionForm("Run Promotion", [discount, days], !canAct, () => act({ type: "run_promotion", sku: sku.sku, discountPct: discount.valueAsNumber, days: days.valueAsNumber }, `Promotion started for ${sku.label}.`)),
      ),
    );
  });
}

const THREAD_REPLIES: Record<TownCustomerResolution, [label: string, defaultMessage: string]> = {
  apologize: ["Apologize", "Thank you for letting us know. We're sorry your visit fell short."],
  refund: ["Refund", "We're sorry about your experience. We've issued a refund."],
  voucher: ["Voucher", "We're sorry about your experience. Please use this voucher on your next visit."],
  accept_inquiry: ["Accept", "Thanks for thinking of us. We can take your request at the quoted rate."],
  decline: ["Decline", "Thanks for asking. We can't accommodate your request on that date."],
};

export function customerCards(p: OwnerPortal, canAct: boolean, active: boolean, act: Act): HTMLElement[] {
  const threads = (p.customerThreads ?? []).filter(t => t.status === "open");
  const praise = (t: typeof threads[number]) => Number(t.kind === "review" && (t.stars ?? 0) >= 4);
  threads.sort((a, b) => praise(a) - praise(b) || a.expiresDay - b.expiresDay);
  return threads.map((t) => {
    const inquiry = t.kind === "custom_inquiry";
    const positiveReview = t.kind === "review" && (t.stars ?? 0) >= 4;
    const refundMax = positiveReview ? 0 : Math.max(0, Math.min(t.maxRefund, p.cash));
    const reply = h("textarea", { rows: 2, maxlength: 500, "aria-label": `Reply to ${t.customerName}`, placeholder: "Write your reply", disabled: !canAct });
    const refund = numberInput(`Refund amount for ${t.customerName}`, 0.01, refundMax, 0.01, refundMax, !canAct);
    const resolutions: TownCustomerResolution[] = inquiry ? ["accept_inquiry", "decline"] : ["apologize", ...(refundMax >= 0.01 ? ["refund" as const] : []), "voucher"];
    return h("li", { class: "bz-org-item", "data-thread": t.id },
      h("div", { class: "bz-org-title" }, h("strong", { text: t.customerName }), h("small", { class: "muted", text: t.stars ? `${t.stars}★ review` : inquiry ? "Group inquiry" : "Complaint" })),
      h("p", { text: t.message }),
      h("small", { class: "muted", text: `${t.expiresDay <= p.day + 1 ? "Last day to reply" : "Reply within " + (t.expiresDay - p.day) + "d"}${t.inquiry ? ` · ${money(t.inquiry.amount, true)} quote` : ""}` }),
      reply,
      h("div", { class: "bz-row" }, ...resolutions.map((resolution) => {
        const [label, fallback] = THREAD_REPLIES[resolution];
        return h("button", { type: "button", disabled: resolution === "accept_inquiry" ? !active : !canAct, text: resolution === "apologize" && positiveReview ? "Reply" : label, onclick: () => {
          if (resolution === "refund" && !refund.reportValidity()) return;
          const message = reply.value.trim() || (resolution === "apologize" && positiveReview ? "Thanks for sharing your experience. We'll see you next time!" : fallback);
          act({ type: "reply_customer_thread", threadId: t.id, resolution, message, ...(resolution === "refund" ? { refundAmount: refund.valueAsNumber } : {}) }, `Replied to ${t.customerName}.`);
        } });
      }), refundMax >= 0.01 ? refund : null),
    );
  });
}

export function staffCards(p: OwnerPortal, canAct: boolean, act: Act, onShift: (i: number) => boolean): HTMLElement[] {
  const open = (p.hrRequests ?? []).filter((r) => r.status === "open");
  return p.staff.roster.map((e, i) => {
    const canManage = canAct && !!e.citizenId && !e.owner;
    const id = e.citizenId;
    const requests = open.filter((r) => r.citizenId === id);
    const request = requests.find((r) => r.kind === "raise_request" || r.kind === "poaching_offer");
    const retention = requests.find((r) => r.kind === "resignation_risk" || r.kind === "poaching_offer");
    const raise = numberInput(`Raise per hour for ${e.name}`, 0.5, 10, 0.01, 0.5, !canManage);
    const canBonus = canManage && p.cash >= 1;
    const bonus = numberInput(`Cash bonus for ${e.name}`, 0.01, Math.max(0, p.cash), 0.01, Math.min(RETENTION_BONUS_MINIMUM, Math.max(0, Math.floor(p.cash))), !canBonus);
    bonus.dataset.staffBonus = "";
    const overtime = numberInput(`Overtime days for ${e.name}`, 1, 7, 1, 1, !canManage);
    return h("li", { class: "bz-org-item", "data-staff": id },
      h("div", { class: "bz-org-title" },
        h("strong", null, h("i", { class: `bz-shift ${onShift(i) ? "on" : ""}`, title: onShift(i) ? "On shift now" : "Off shift" }), ` ${e.name}`),
        h("small", { class: "mono", text: `${money(e.hourlyWage ?? e.wage, true)}/hr` }),
      ),
      h("small", { class: "muted", text: `${e.profession}${e.owner ? " · owner" : e.resident ? "" : " · commutes in"}${e.morale !== undefined ? ` · Morale ${e.morale}/100 · Skill ${e.skill.toFixed(2)}×` : ""} · ${e.hoursThisWeek.toFixed(0)}h this week` }),
      e.shift ? h("small", { class: "muted", text: `${clock12(e.shift.startMinute)}–${clock12(e.shift.endMinute)}${e.shift.overtime ? " · overtime" : ""}` }) : null,
      e.overtimeDaysLeft > 0 ? h("small", { class: "bz-org-accent", text: `${e.overtimeDaysLeft} overtime shift(s) queued` }) : null,
      ...requests.map((r) => h("small", { class: "bz-org-accent", text: r.message })),
      id && !e.owner ? h("details", { class: "bz-org-details", open: !!(request || retention) }, h("summary", { text: "Pay & shifts" }),
        actionForm("Raise", [raise], !canManage, () => act({ type: "manage_staff", action: "give_raise", citizenId: id, amount: raise.valueAsNumber, ...(request ? { requestId: request.id } : {}) }, `Raised pay for ${e.name}.`)),
        actionForm("Bonus", [bonus], !canBonus, () => {
          const amount = bonus.valueAsNumber;
          const requestId = amount >= RETENTION_BONUS_MINIMUM ? retention?.id : undefined;
          act({ type: "manage_staff", action: "give_bonus", citizenId: id, amount, ...(requestId === undefined ? {} : { requestId }) }, `Paid ${e.name} a bonus.`);
        }),
        actionForm("Overtime", [overtime], !canManage, () => act({ type: "manage_staff", action: "schedule_overtime", citizenId: id, days: overtime.valueAsNumber }, `Scheduled overtime for ${e.name}.`)),
        h("details", { class: "bz-org-details bz-org-layoff" }, h("summary", { text: "Layoff" }),
          h("button", { type: "button", class: "deny", disabled: !canManage, text: "Confirm Layoff", onclick: () => act({ type: "manage_staff", action: "layoff", citizenId: id }, `${e.name} left the team.`) })),
      ) : null,
    );
  });
}

export function applicantCards(p: OwnerPortal, canAct: boolean, act: Act): HTMLElement[] {
  return (p.localApplicants ?? []).map((a) => h("li", { class: "bz-org-item" },
    h("div", { class: "bz-org-title" }, h("strong", { text: a.name }), h("small", { class: "muted", text: titleCase(a.availability) })),
    h("small", { class: "muted", text: a.role }),
    h("button", { type: "button", disabled: !canAct, text: "Hire Local Resident", onclick: () => act({ type: "manage_staff", action: "hire_resident", citizenId: a.citizenId }, `Hired ${a.name}.`) }),
  ));
}
