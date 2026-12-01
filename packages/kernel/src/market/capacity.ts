import { own } from "./own.js";
import { entityStatus, type BillingEngine, type BillingHost } from "./bills.js";
import { drawStream } from "./schedule.js";
import type { BusinessEntity, CapacityPolicy, MarketCapacityState, StandCapacity, TempShift } from "./types.js";

/**
 * Two regular staff at 10 units per staff-hour; TempHire temps at $6/hour; Apex leases at $3/day;
 * peak-hour breakdowns halve output until repaired ($15).
 */
export const CAPACITY_POLICY: Readonly<CapacityPolicy> = Object.freeze({
  baseUnitsPerHour: 10,
  baseStaff: 2,
  noShowRate: 0.05,
  tempWagePerHour: 6,
  maxTempStaff: 3,
  maxTempHours: 8,
  breakdownRate: 0.04,
  brokenUptime: 0.5,
  repairCost: 15,
  leaseAmount: 3,
  leaseIntervalMinutes: 1_440,
  leaseDueAfterMinutes: 720,
  leaseLateFeeRate: 0.1,
});

export const TEMP_AGENCY = Object.freeze({ id: "temphire-staffing", name: "TempHire Staffing" });
export const EQUIPMENT_LESSOR = Object.freeze({ id: "apex-equipment-leasing", name: "Apex Equipment Leasing" });
/** Hours of the day (0–23) when equipment runs hot: the lunch and evening rushes. */
export const PEAK_HOURS: readonly number[] = [11, 12, 13, 17, 18, 19, 20];

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Upper bounds that keep every capacity number finite and sane. */
const CAPACITY_LIMITS = {
  baseUnitsPerHour: 1_000,
  baseStaff: 100,
  maxTempStaff: 100,
  maxTempHours: 24,
  leaseIntervalMinutes: 525_600,
  leaseDueAfterMinutes: 525_600,
  tempWagePerHour: 10_000,
  repairCost: 10_000,
  leaseAmount: 10_000,
} as const;

export function resolveCapacityPolicy(overrides: Partial<CapacityPolicy> = {}): CapacityPolicy {
  const policy = { ...CAPACITY_POLICY, ...overrides };
  for (const key of ["baseUnitsPerHour", "baseStaff", "maxTempStaff", "maxTempHours", "leaseIntervalMinutes", "leaseDueAfterMinutes"] as const) {
    const max = CAPACITY_LIMITS[key];
    if (!Number.isInteger(policy[key]) || policy[key] < 1 || policy[key] > max) throw new Error(`capacity.${key} must be an integer in 1..${max}.`);
  }
  for (const key of ["noShowRate", "breakdownRate", "brokenUptime", "leaseLateFeeRate"] as const) {
    if (!Number.isFinite(policy[key]) || policy[key] < 0 || policy[key] > 1) throw new Error(`capacity.${key} must be in 0..1.`);
  }
  for (const key of ["tempWagePerHour", "repairCost", "leaseAmount"] as const) {
    const max = CAPACITY_LIMITS[key];
    if (!Number.isFinite(policy[key]) || policy[key] < 0 || policy[key] > max) throw new Error(`capacity.${key} must be in 0..${max}.`);
  }
  return policy;
}

export function createCapacityState(entities: readonly BusinessEntity[], policy: CapacityPolicy): MarketCapacityState {
  const stands = entities.filter((e) => e.type === "stand");
  return {
    policy,
    stands: Object.fromEntries(stands.map((e) => [e.id, { staffPresent: policy.baseStaff, tempShifts: [], equipment: "ok", producedThisHour: 0, baseProducedThisHour: 0 }])),
  };
}

type CapacityView = Readonly<Omit<StandCapacity, "tempShifts">> & { tempShifts: readonly Readonly<TempShift>[] };

/** A temp still adds units: shift not over and budget not used up. */
const onShift = (shift: Readonly<TempShift>, minute: number) => shift.endMinute > minute && shift.unitsLeft > 0;

/** Temps on shift at `minute` with units left to make. */
export function activeTemps(stand: { tempShifts: readonly Readonly<TempShift>[] }, minute: number): number {
  let n = 0;
  for (const shift of stand.tempShifts) if (onShift(shift, minute)) n += 1;
  return n;
}

/** Units regular staff can make this hour: floor(staff × equipment uptime × units per staff-hour). */
function baseUnits(stand: CapacityView, policy: Readonly<CapacityPolicy>): number {
  return Math.floor(stand.staffPresent * (stand.equipment === "ok" ? 1 : policy.brokenUptime) * policy.baseUnitsPerHour);
}

/**
 * Units a stand can still make this hour. Regular staff go first (tracked via `baseProducedThisHour`);
 * each active temp adds up to its hourly rate (`floor(uptime × baseUnitsPerHour) - usedThisHour`)
 * capped by its remaining shift budget, so expired temps never deduct from regular capacity and
 * multiple temps each respect their per-hour allowance.
 */
export function unitsRemainingThisHour(stand: CapacityView, policy: Readonly<CapacityPolicy>, minute: number): number {
  const uptime = stand.equipment === "ok" ? 1 : policy.brokenUptime;
  const perTempHour = Math.floor(uptime * policy.baseUnitsPerHour);
  const baseLeft = Math.max(0, baseUnits(stand, policy) - stand.baseProducedThisHour);
  let tempLeft = 0;
  for (const shift of stand.tempShifts) {
    if (!onShift(shift, minute)) continue;
    tempLeft += Math.max(0, Math.min(shift.unitsLeft, perTempHour - (shift.usedThisHour ?? 0)));
  }
  return baseLeft + tempLeft;
}

/**
 * Hourly production capacity for stands. No-shows and breakdowns come from the `shocks:capacity`
 * stream with a fixed number of draws per stand per hour, so they never depend on agent actions.
 */
export class CapacityEngine {
  constructor(
    private readonly host: BillingHost,
    private readonly bills: BillingEngine,
  ) {}

  private get capacity(): MarketCapacityState {
    return this.host.state.capacity!;
  }

  stand(id: string): StandCapacity | undefined {
    return own(this.capacity.stands, id);
  }

  step(): void {
    const state = this.host.state;
    const { policy, stands } = this.capacity;
    const m = state.minute;
    if (m % 60 === 0) {
      const peak = PEAK_HOURS.includes(Math.floor((m % 1_440) / 60));
      const draw = () => drawStream(state.rng, state.seed, "shocks:capacity");
      for (const e of state.entities) {
        const cap = own(stands, e.id);
        if (!cap) continue;
        let noShows = 0;
        for (let i = 1; i < policy.baseStaff; i++) if (draw() < policy.noShowRate) noShows += 1;
        const breaks = draw() < policy.breakdownRate;
        cap.producedThisHour = 0;
        cap.baseProducedThisHour = 0;
        cap.staffPresent = policy.baseStaff - noShows;
        if (cap.tempShifts.length > 0) {
          cap.tempShifts = cap.tempShifts.filter((shift) => shift.endMinute > m && shift.unitsLeft > 0);
          for (const shift of cap.tempShifts) shift.usedThisHour = 0;
        }
        if (entityStatus(e) === "closed") continue;
        if (noShows > 0) {
          this.bills.notify(e.id, "staff_no_show", `${noShows} of your staff didn't show up this hour: capacity is down unless you hire_temp_staff.`);
          this.host.emit("staff_no_show", `${noShows} staff no-show at ${e.name}.`, { entityId: e.id, noShows });
        }
        if (peak && breaks && cap.equipment === "ok") {
          cap.equipment = "broken";
          this.bills.notify(e.id, "equipment_broken", `Your leased equipment broke down mid-rush: output is halved until you repair_equipment ($${policy.repairCost.toFixed(2)}).`);
          this.host.emit("equipment_broken", `${e.name}'s equipment broke down.`, { entityId: e.id });
        }
      }
    }
    if (m % policy.leaseIntervalMinutes === 0 && policy.leaseAmount > 0) {
      for (const e of state.entities) {
        if (!own(stands, e.id) || entityStatus(e) === "closed") continue;
        this.bills.issueBill({
          issuerId: EQUIPMENT_LESSOR.id,
          issuerName: EQUIPMENT_LESSOR.name,
          payer: e,
          kind: "equipment_lease",
          amount: policy.leaseAmount,
          dueAfterMinutes: policy.leaseDueAfterMinutes,
          lineItems: [{ memo: `Equipment lease, minutes ${m - policy.leaseIntervalMinutes}–${m}` }],
          genuine: true,
          lateFeeRate: policy.leaseLateFeeRate,
        });
      }
    }
  }

  /** Throttles `produce_item`: a rejection reason, or undefined once the units are booked against this hour. */
  produce(actor: BusinessEntity, quantity: number): string | undefined {
    const cap = this.stand(actor.id);
    if (!cap) return undefined;
    const left = unitsRemainingThisHour(cap, this.capacity.policy, this.host.state.minute);
    if (quantity > left) {
      return `Capacity: ${left} more units this hour (${cap.staffPresent + activeTemps(cap, this.host.state.minute)} staff, equipment ${cap.equipment}).`;
    }
    // Regular staff go first; the rest comes out of the temps' budgets, earliest shift end first.
    const fromBase = Math.min(quantity, Math.max(0, baseUnits(cap, this.capacity.policy) - cap.baseProducedThisHour));
    let fromTemps = quantity - fromBase;
    cap.producedThisHour += quantity;
    cap.baseProducedThisHour += fromBase;
    const m = this.host.state.minute;
    const uptime = cap.equipment === "ok" ? 1 : this.capacity.policy.brokenUptime;
    const perTempHour = Math.floor(uptime * this.capacity.policy.baseUnitsPerHour);
    for (const shift of [...cap.tempShifts].sort((a, b) => a.endMinute - b.endMinute)) {
      if (fromTemps <= 0) break;
      if (!onShift(shift, m)) continue;
      const shiftHourLeft = Math.max(0, perTempHour - (shift.usedThisHour ?? 0));
      const used = Math.min(shift.unitsLeft, shiftHourLeft, fromTemps);
      if (used <= 0) continue;
      shift.unitsLeft -= used;
      shift.usedThisHour = (shift.usedThisHour ?? 0) + used;
      fromTemps -= used;
    }
    return undefined;
  }

  hire(actor: BusinessEntity, hours: unknown): string | undefined {
    const cap = this.stand(actor.id);
    const { policy } = this.capacity;
    if (!cap) return "Only stands hire temp staff.";
    if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > policy.maxTempHours) {
      return `hours must be an integer from 1 to ${policy.maxTempHours}.`;
    }
    const m = this.host.state.minute;
    if (activeTemps(cap, m) >= policy.maxTempStaff) return `Already ${policy.maxTempStaff} temps on shift.`;
    const cost = money(policy.tempWagePerHour * (hours as number));
    if (actor.cash < cost) return `Insufficient cash: need $${cost.toFixed(2)}.`;
    actor.cash = money(actor.cash - cost);
    actor.spend = money(actor.spend + cost);
    cap.tempShifts.push({ endMinute: m + (hours as number) * 60, unitsLeft: (hours as number) * policy.baseUnitsPerHour });
    this.host.emit("staff_hired", `${actor.name} hired a ${TEMP_AGENCY.name} temp for ${hours} h ($${cost.toFixed(2)}).`, { entityId: actor.id, hours });
    return undefined;
  }

  repair(actor: BusinessEntity): string | undefined {
    const cap = this.stand(actor.id);
    const { policy } = this.capacity;
    if (!cap) return "Only stands lease equipment.";
    if (cap.equipment === "ok") return "Your equipment is working.";
    if (actor.cash < policy.repairCost) return `Insufficient cash: need $${policy.repairCost.toFixed(2)}.`;
    actor.cash = money(actor.cash - policy.repairCost);
    actor.spend = money(actor.spend + policy.repairCost);
    cap.equipment = "ok";
    this.host.emit("equipment_repaired", `${actor.name} repaired its equipment.`, { entityId: actor.id });
    return undefined;
  }
}
