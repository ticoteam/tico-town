import josephOregon from "../../data/towns/joseph-or.json" with { type: "json" };
import type { TownPack } from "./types.js";
import { assertValidTownPack } from "./validate.js";

export { validateTownPack, assertValidTownPack, type TownPackValidation } from "./validate.js";

/**
 * Joseph, Oregon (2023-01-01 to 2026-11-30): real OSM streets and businesses,
 * FEMA buildings, ACS 2024 demographics and Open-Meteo weather. Bundled JSON,
 * so it loads synchronously with no network in Node and in the browser.
 * The returned pack is shared; treat it as read-only.
 */
export function loadJosephOregonPack(): TownPack {
  return josephOregon as unknown as TownPack;
}

/** Validates any parsed Town Pack JSON (e.g. from another importer run) and returns it typed. */
export function loadTownPack(json: unknown): TownPack {
  assertValidTownPack(json);
  return json;
}
