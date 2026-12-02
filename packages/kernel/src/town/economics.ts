import type { TownEconomics } from "./types.js";

/**
 * State minimum wage in effect on `isoDate` (`YYYY-MM-DD`): the latest
 * `minWageSchedule` step that has taken effect, or the earliest step for dates
 * before the schedule starts.
 */
export function minWageOnDate(economics: Pick<TownEconomics, "minWageSchedule">, isoDate: string): number {
  const schedule = economics.minWageSchedule;
  if (schedule.length === 0) throw new Error("minWageSchedule is empty");
  let wage = schedule[0]!.hourlyWage;
  for (const step of schedule) {
    if (step.effectiveDate > isoDate) break;
    wage = step.hourlyWage;
  }
  return wage;
}
