import type { TownWeatherRow } from "./types.js";

export type TownWeatherCondition = "clear" | "cloudy" | "fog" | "drizzle" | "rain" | "snow" | "storm";

export interface TownWeatherDay {
  date: string;
  maxF: number;
  minF: number;
  precipMm: number;
  snowCm: number;
  wmoCode: number;
  condition: TownWeatherCondition;
}

/** Maps a WMO weather interpretation code (as used by Open-Meteo) to a coarse condition. */
export function weatherConditionFromWmo(code: number): TownWeatherCondition {
  if (code <= 1) return "clear";
  if (code <= 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code >= 95) return "storm";
  return "cloudy";
}

export function decodeWeatherDay(row: TownWeatherRow): TownWeatherDay {
  const [date, maxF, minF, precipMm, snowCm, wmoCode] = row;
  return { date, maxF, minF, precipMm, snowCm, wmoCode, condition: weatherConditionFromWmo(wmoCode) };
}

/** Whole days from `from` to `to` (ISO dates, UTC calendar). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
