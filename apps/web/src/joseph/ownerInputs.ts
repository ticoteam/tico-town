/**
 * Strict parsing for the My Business controls. Values that the kernel would reject (or that a
 * browser would quietly round) are refused here with a message, before anything is sent.
 */
import { TOWN_RULES, type TownActionResult } from "@tico-town/kernel";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** A plain decimal number as typed: no exponents, hex, blanks or trailing junk. */
function strictNumber(raw: string): number | null {
  const t = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function wholeNumber(raw: string, label: string, min: number, max: number): Parsed<number> {
  const n = strictNumber(raw);
  if (n === null) return fail(`${label} must be a whole number.`);
  if (!Number.isInteger(n)) return fail(`${label} must be a whole number (no fractions).`);
  if (n < min || n > max) return fail(`${label} must be ${min.toLocaleString("en-US")}–${max.toLocaleString("en-US")}.`);
  return { ok: true, value: n };
}

/** STCU draw or repayment, in whole dollars. */
export function parseCreditAmount(raw: string): Parsed<number> {
  return wholeNumber(raw, "Credit amount", 1, TOWN_RULES.maxCreditAmount);
}

/** Wholesale order size in whole units. */
export function parseOrderUnits(raw: string): Parsed<number> {
  return wholeNumber(raw, "Units", 1, TOWN_RULES.maxOrderUnits);
}

/** Price index from the slider (0.5×–3×, two decimals at most). */
export function parsePriceIndex(raw: string): Parsed<number> {
  const n = strictNumber(raw);
  if (n === null) return fail("Price must be a number like 1.10.");
  if (n < TOWN_RULES.minPriceIndex || n > TOWN_RULES.maxPriceIndex) return fail(`Price must be ${TOWN_RULES.minPriceIndex}×–${TOWN_RULES.maxPriceIndex}×.`);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-9) return fail("Price takes at most two decimals.");
  return { ok: true, value: n };
}

/** Temp staff booking. */
export function parseTempHire(countRaw: string, daysRaw: string): Parsed<{ count: number; days: number }> {
  const count = wholeNumber(countRaw, "Temp count", 1, TOWN_RULES.maxTempStaff);
  if (!count.ok) return count;
  const days = wholeNumber(daysRaw, "Temp days", 1, TOWN_RULES.maxTempDays);
  if (!days.ok) return days;
  return { ok: true, value: { count: count.value, days: days.value } };
}

const usd = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * The confirmation line for an accepted owner action, from what the kernel actually applied
 * (a repayment is capped at the unbilled balance, so it can be less than what was typed).
 */
export function appliedText(type: string, res: TownActionResult, requested?: number): string | null {
  const d = (res.detail ?? {}) as Record<string, unknown>;
  switch (type) {
    case "draw_credit": {
      const v = num(d.drawn);
      return v === null ? null : `Drew ${usd(v)} from STCU.`;
    }
    case "repay_credit": {
      const v = num(d.repaid);
      if (v === null) return null;
      const capped = requested !== undefined && v < requested - 0.005;
      return `Repaid ${usd(v)} to STCU.${capped ? ` (Only ${usd(v)} was outside billed loan payments.)` : ""}`;
    }
    case "set_business_pricing": {
      const v = num(d.priceIndex);
      return v === null ? null : `Prices set to ${v.toFixed(2)}×.`;
    }
    case "order_wholesale": {
      const total = num(d.total);
      const arrive = num(d.arriveDay);
      return total === null ? null : `Ordered for ${usd(total)}${arrive !== null ? `; the truck comes up OR-82 on day ${arrive + 1}` : ""}.`;
    }
    case "hire_temp_staff": {
      const cost = num(d.cost);
      const until = num(d.untilDay);
      return cost === null ? null : `Booked temps for ${usd(cost)}${until !== null ? ` through day ${until + 1}` : ""}.`;
    }
    case "repair_equipment": {
      const cost = num(d.cost);
      return cost === null ? null : `Repaired for ${usd(cost)}.`;
    }
    default:
      return typeof d.note === "string" ? d.note : null;
  }
}
