import type { TownCitizen } from "./citizens.js";
import type { TownBusinessState, TownEmployee } from "./townTypes.js";

export const HR_REQUEST_LIMIT = 15;
export const RETENTION_BONUS_MINIMUM = 25;
export const POACHING_BONUS_MINIMUM = 75;
export const POACHING_RAISE_MINIMUM = 1.0;
export const STAFF_ACTIONS = ["give_raise", "give_bonus", "schedule_overtime", "hire_resident", "layoff"] as const;
export type TownStaffAction = (typeof STAFF_ACTIONS)[number];

export interface TownHrRequest {
  id: string;
  citizenId: string;
  kind: "raise_request" | "sick_callout" | "resignation_risk" | "poaching_offer";
  status: "open" | "resolved" | "expired";
  day: number;
  expiresDay: number;
  message: string;
}

export function initialHr(u: number): Pick<TownEmployee, "morale" | "skill" | "overtimeDaysLeft" | "overtimeHoursThisWeek" | "sickUntilDay" | "lastRaiseRequestDay"> {
  return { morale: Math.round(70 + u * 10), skill: Math.round((0.85 + u * 0.4) * 100) / 100, overtimeDaysLeft: 0, overtimeHoursThisWeek: 0, sickUntilDay: -1, lastRaiseRequestDay: -90 };
}

export const changeMorale = (e: TownEmployee, delta: number) => {
  e.morale = Math.min(100, Math.max(0, e.morale + delta));
};

export function eligibleApplicant(c: TownCitizen, employer: string | null | undefined): boolean {
  return !c.owner && c.age >= 18 && c.age < 65 && (!employer || employer.startsWith("laid_off:"));
}

export function addHrRequest(b: TownBusinessState, request: TownHrRequest): boolean {
  if (b.hrRequests.length >= HR_REQUEST_LIMIT) {
    const old = b.hrRequests.findIndex((r) => r.status !== "open");
    if (old < 0) return false;
    b.hrRequests.splice(old, 1);
  }
  b.hrRequests.push(request);
  return true;
}
