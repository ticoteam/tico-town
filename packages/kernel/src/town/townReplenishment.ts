import { TOWN_RULES, type JosephTownKernel } from "./townKernel.js";

const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * Daily review of mixed wholesale stock using completed demand, dock times and
 * outstanding orders. A shortfall before delivery is a lost sale, never a backlog.
 * The suggestion reserves payroll and does not assume credit or owner approval.
 */
export function planRestock(k: JosephTownKernel, bi: number, bufferDays?: number) {
  if (bufferDays !== undefined && (!Number.isFinite(bufferDays) || bufferDays < 0 || bufferDays > 4)) throw new RangeError("Buffer must be 0–4 days");
  const b = k.state.businesses[bi]!;
  const econ = k.economics(bi);
  if (!econ.stocked || !b.inventoryMax || k.finished) return null;
  const days = Math.min(7, b.dailyUnits.length);
  if (!days) return null;
  const recent = (values: number[]) => values.slice(-days).reduce((sum, x) => sum + x, 0);
  const demand = (recent(b.dailyUnits) + recent(b.dailyStockoutUnits)) / days;
  if (demand <= 0) return null;
  const early = Math.max(0, Math.min(demand, k.averageBeforeDelivery(bi)));
  const arrival = k.state.day + econ.leadDays;
  const codHold = k.hasOverdueWholesalerCreditHold(b);
  const equipmentBroken = b.equipment === "broken";
  const supplyLockActive = k.replayVersion >= 12
    && Boolean(b.activeSupplyContract && k.state.day <= b.activeSupplyContract.expiresDay);
  const shock = k.activeSupplyShock(k.state.day);
  const shockActive = Boolean(shock && !supplyLockActive && shock.categories.includes(b.category));
  const todayIdx = k.forecastVisitorIndex(0);
  const arrivalIdx = k.forecastVisitorIndex(econ.leadDays);
  const forecastRatio = todayIdx > 0 ? Math.max(0.7, Math.min(2, arrivalIdx / todayIdx)) : 1;
  const demandScale = k.replayVersion >= 15 && bufferDays === undefined
    ? (equipmentBroken ? 0.5 : forecastRatio)
    : 1;
  const effectiveDemand = demand * demandScale;
  const effectiveEarly = Math.max(0, Math.min(effectiveDemand, early * demandScale));
  const inbound = b.orders.filter(o => o.status === "in_transit");
  const scheduled = inbound.reduce((n, o) => n + o.units, 0);
  const due = (day: number) => inbound.reduce((n, o) => n + (o.arriveDay === day ? o.units : 0), 0);
  let available = b.inventory, missed = 0;
  function sell(units: number) {
    missed += Math.max(0, units - available);
    available = Math.max(0, available - units);
  }
  for (let day = k.state.day; day <= arrival; day++) {
    const elapsed = day === k.state.day ? b.today.units + b.today.stockoutUnits : 0;
    const before = day === k.state.day && k.state.minute > 600 ? 0 : Math.max(0, effectiveEarly - elapsed);
    sell(before);
    available += due(day);
    if (day < arrival) sell(Math.max(0, effectiveDemand - elapsed - before));
  }
  const waste = recent(b.recentSpoiledUnits ?? []) / days;
  const calendar = k.nextEvent();
  const event = calendar && calendar.inDays <= econ.leadDays + 2 ? calendar.name : null;
  const requested = bufferDays ?? (shockActive && k.replayVersion >= 15 ? 0 : event ? 2 : 0);
  const safety = waste > 0.12 * demand ? Math.min(0.5, requested) : requested;
  const needed = Math.max(0, Math.ceil(effectiveDemand * (1 + safety) - available));
  const unitCost = k.unitCost(bi);
  const space = Math.floor(b.inventoryMax * 1.5 - b.inventory - scheduled);
  const perish = econ.perishableDailyRate > 0 && k.policyMode === "scoped" && k.replayVersion >= 6
    ? Math.floor(k.aggregatePerishableCoverCap(b) - b.inventory - scheduled) : Infinity;
  const reserve = k.upcomingPayrollReserve(bi);
  const cash = Math.max(0, b.cash - reserve);
  const cap = k.approvalThresholdFor(b, "wholesale_order");
  const allowed = Math.min(cash, k.policyMode === "scoped" ? cap : cap - 0.01);
  const budget = unitCost > 0 ? Math.floor((allowed * 100 + 1e-6) / Math.round(unitCost * 100)) : 0;
  const limits = [
    [needed, "demand"], [TOWN_RULES.maxOrderUnits, "order size"], [space, "storage"],
    [perish, "shelf life"], [budget, cash < cap ? (codHold ? "COD hold / payroll reserve" : "payroll reserve") : "operator limit"],
    [b.status === "active" ? Infinity : 0, "service suspended"],
  ] as const;
  const [minimum, constraint] = limits.reduce((a, v) => v[0] < a[0] ? v : a);
  const units = Math.max(0, minimum);
  return {
    event, sampleDays: days, dailyUnits: cents(demand), beforeTen: cents(early), wastePerDay: cents(waste),
    scheduledUnits: scheduled, arrivalDay: arrival, deliveryHour: 10,
    atRiskBeforeArrival: cents(missed), projectedAtArrival: cents(available), bufferDays: safety,
    suggestedUnits: units, cost: cents(unitCost * units), constraint,
    forecastRatio: cents(forecastRatio),
    codHold,
    equipmentBroken,
    shockActive,
    supplyLockActive,
  };
}
