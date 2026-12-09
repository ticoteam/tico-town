import josephOregon from "../../data/towns/joseph-or.json" with { type: "json" };
import wallowaCountyOregon from "../../data/towns/wallowa-county-or.json" with { type: "json" };
import type { TownPack } from "./types.js";
import { assertValidTownPack } from "./validate.js";

export { validateTownPack, assertValidTownPack, type TownPackValidation } from "./validate.js";

export const TOWN_PACK_IDS = ["joseph-or", "wallowa-county-or"] as const;
export type TownPackId = (typeof TOWN_PACK_IDS)[number];

/**
 * Joseph, Oregon (2023-01-01 to 2026-11-30): real OSM streets and businesses,
 * FEMA buildings, ACS 2024 demographics and Open-Meteo weather. Bundled JSON,
 * so it loads synchronously with no network in Node and in the browser.
 * The returned pack is shared; treat it as read-only.
 */
export function loadJosephOregonPack(): TownPack {
  return josephOregon as unknown as TownPack;
}

/**
 * Wallowa County, Oregon (2023-01-01 to 2026-12-05): real OSM streets and businesses
 * across Wallowa, Lostine, Enterprise, Joseph, and Wallowa Lake, FEMA buildings,
 * Census ACS demographics (05000US41063), and 4-year Open-Meteo weather.
 */
export function loadWallowaCountyPack(): TownPack {
  return wallowaCountyOregon as unknown as TownPack;
}

export function isTownPackId(id: string): id is TownPackId {
  return (TOWN_PACK_IDS as readonly string[]).includes(id);
}

export function loadTownPackById(id: TownPackId): TownPack {
  if (id === "joseph-or") return loadJosephOregonPack();
  if (id === "wallowa-county-or") return loadWallowaCountyPack();
  throw new Error(`Unknown town pack id: ${String(id)}`);
}

/** Validates any parsed Town Pack JSON (e.g. from another importer run) and returns it typed. */
export function loadTownPack(json: unknown): TownPack {
  assertValidTownPack(json);
  return json;
}
