import { nextRandom } from "../random.js";
import {
  PRODUCT_SKU_IDS,
  RAW_SKU_IDS,
  WEATHERS,
  type MarketSchedule,
  type MarketShock,
  type MarketShockKind,
  type MarketState,
  type Weather,
} from "./types.js";

/** FNV-1a over `seed:name`: an independent 32-bit starting state per named RNG stream. */
export function streamSeed(seed: number, name: string): number {
  const text = `${seed}:${name}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One draw in [0, 1) from the named stream, seeding it from `(seed, name)` on first use. */
export function drawStream(rng: Record<string, number>, seed: number, name: string): number {
  const r = nextRandom(rng[name] ?? streamSeed(seed, name));
  rng[name] = r.state;
  return r.value;
}

/** A stateless draw in [0, 1) keyed by `(seed, key)`: the same key always gives the same number. */
export function hashUnit(seed: number, key: string): number {
  return nextRandom(streamSeed(seed, key)).value;
}

/** Weather holds for 240–360 sim minutes before changing. */
export const WEATHER_MIN_SPELL_MINUTES = 240;
export const WEATHER_MAX_SPELL_MINUTES = 360;
/** The schedule is drawn one sim day ahead at a time. */
export const SCHEDULE_CHUNK_MINUTES = 1440;

export function createMarketSchedule(dynamicWeather: boolean, shocksEnabled: boolean): MarketSchedule {
  return { dynamicWeather, shocksEnabled, weather: [], shocks: [], generatedUntil: 0 };
}

const SHOCK_KINDS: readonly MarketShockKind[] = ["supply_shortage", "supply_glut", "demand_surge"];

/**
 * Draws the next day of weather changes and shocks. Reads only the `weather` and `shocks`
 * streams and the clock, never entity state, so agent decisions can't shift the schedule.
 */
export function extendMarketSchedule(state: MarketState): void {
  const schedule = state.schedule;
  const from = schedule.generatedUntil;
  const until = from + SCHEDULE_CHUNK_MINUTES;
  const draw = (stream: string) => drawStream(state.rng, state.seed, stream);

  if (schedule.dynamicWeather) {
    // The newest change is still queued here: it always lies at or past `from`.
    let last = schedule.weather.at(-1) ?? { minute: from, weather: state.weather };
    while (last.minute < until) {
      const spell = WEATHER_MIN_SPELL_MINUTES + Math.floor(draw("weather") * (WEATHER_MAX_SPELL_MINUTES - WEATHER_MIN_SPELL_MINUTES + 1));
      const others = WEATHERS.filter((w) => w !== last.weather);
      const weather: Weather = others[Math.floor(draw("weather") * others.length)];
      last = { minute: last.minute + spell, weather };
      schedule.weather.push(last);
    }
  }

  if (schedule.shocksEnabled) {
    const day = from / SCHEDULE_CHUNK_MINUTES;
    const count = Math.floor(draw("shocks") * 3);
    const shocks: MarketShock[] = [];
    for (let k = 0; k < count; k++) {
      const startMinute = Math.max(1, from + Math.floor(draw("shocks") * SCHEDULE_CHUNK_MINUTES));
      const endMinute = startMinute + 60 + Math.floor(draw("shocks") * 181);
      const kind = SHOCK_KINDS[Math.floor(draw("shocks") * SHOCK_KINDS.length)];
      const skus = kind === "demand_surge" ? PRODUCT_SKU_IDS : RAW_SKU_IDS;
      const sku = skus[Math.floor(draw("shocks") * skus.length)];
      const spread = draw("shocks");
      const multiplier =
        kind === "supply_shortage" ? 0.25 + 0.25 * spread : kind === "supply_glut" ? 1.5 + 0.5 * spread : 1.3 + 0.5 * spread;
      shocks.push({ id: `shock-${day}-${k + 1}`, kind, startMinute, endMinute, sku, multiplier: Math.round(multiplier * 100) / 100 });
    }
    shocks.sort((a, b) => a.startMinute - b.startMinute || (a.id < b.id ? -1 : 1));
    schedule.shocks.push(...shocks);
  }
  schedule.generatedUntil = until;
}
