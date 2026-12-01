import type { Point } from "../types.js";
import {
  PRODUCT_SKU_IDS,
  type BusinessEntity,
  type District,
  type DistrictId,
  type MarketCohortState,
  type ProductSkuId,
  type Weather,
} from "./types.js";

export type DemandMode = "citizens" | "cohorts";

/** Cohort mode default: 12,000 simulated citizens across the five districts. */
export const DEFAULT_POPULATION = 12_000;
export const MIN_POPULATION = 100;
export const MAX_POPULATION = 1_000_000;
/** Map citizens in cohort mode are purely cosmetic (own RNG stream, never buy). */
export const MAX_COSMETIC_CITIZENS = 50;

type Period = "night" | "morning" | "day" | "lunch" | "evening";

interface DistrictSpec {
  id: DistrictId;
  name: string;
  center: Point;
  share: number;
  /** Demand multiplier per period of the day (who is around when). */
  profile: Record<Period, number>;
}

/** Five districts on the 14×10 map; a stand belongs to the one with the nearest center. */
export const DISTRICT_SPECS: readonly DistrictSpec[] = [
  { id: "residential", name: "Residential Hills", center: { x: 2, y: 2 }, share: 0.26, profile: { night: 1, morning: 1.3, day: 0.8, lunch: 0.6, evening: 1 } },
  { id: "tech-park", name: "Tech Park", center: { x: 11, y: 2 }, share: 0.2, profile: { night: 0.4, morning: 1, day: 1.1, lunch: 1.5, evening: 0.6 } },
  { id: "town-square", name: "Town Square", center: { x: 7, y: 5 }, share: 0.22, profile: { night: 0.8, morning: 1, day: 1, lunch: 1.2, evening: 1 } },
  { id: "docks", name: "The Docks", center: { x: 2, y: 8 }, share: 0.17, profile: { night: 0.6, morning: 1.2, day: 1, lunch: 1, evening: 0.8 } },
  { id: "night-market", name: "Night Market", center: { x: 11, y: 8 }, share: 0.15, profile: { night: 1.6, morning: 0.4, day: 0.6, lunch: 0.7, evening: 1.6 } },
];

/**
 * Town-wide demand level by minute of the day (minute 0 = midnight): quiet overnight, morning commute,
 * lunch rush 11:30–13:30, afternoon dip, evening / night-market rush 17:30–20:30.
 */
const CURVE: ReadonlyArray<readonly [startMinute: number, level: number, period: Period]> = [
  [0, 0.05, "night"],
  [360, 0.3, "morning"],
  [420, 0.7, "morning"],
  [570, 0.45, "day"],
  [690, 1.6, "lunch"],
  [810, 0.4, "day"],
  [1_050, 1.3, "evening"],
  [1_230, 0.35, "night"],
  [1_380, 0.1, "night"],
];

/** Purchases per citizen per hour at demand level 1, by product and weather. */
export const COHORT_BASE_RATE: Readonly<Record<ProductSkuId, Record<Weather, number>>> = {
  lemonade: { sunny_hot: 0.012, mild: 0.007, rainy: 0.004 },
  hotdog: { sunny_hot: 0.005, mild: 0.006, rainy: 0.007 },
};
/** Logit weights: value for money (willingness − price) and reputation; not buying has utility 0. */
const PRICE_BETA = 1.2;
const REP_BETA = 1.5;

function segment(minuteOfDay: number): readonly [number, number, Period] {
  let current = CURVE[0];
  for (const seg of CURVE) if (seg[0] <= minuteOfDay) current = seg;
  return current;
}

/** Town-wide hour-of-day demand level at `minute`. */
export function demandLevel(minute: number): number {
  return segment(((minute % 1_440) + 1_440) % 1_440)[1];
}

/** Demand level for one district at `minute` (town curve × the district's profile). */
export function districtDemandLevel(districtId: DistrictId, minute: number): number {
  const [, level, period] = segment(((minute % 1_440) + 1_440) % 1_440);
  const spec = DISTRICT_SPECS.find((d) => d.id === districtId);
  return level * (spec?.profile[period] ?? 1);
}

/** Nearest district center (ties go to the earlier district). */
export function districtOf(location: Point): DistrictId {
  let best = DISTRICT_SPECS[0];
  let bestDist = Infinity;
  for (const d of DISTRICT_SPECS) {
    const dist = Math.abs(d.center.x - location.x) + Math.abs(d.center.y - location.y);
    if (dist < bestDist) {
      best = d;
      bestDist = dist;
    }
  }
  return best.id;
}

/** Splits `populationSize` over the districts by share; the rounding remainder goes to the first. */
export function createCohortState(populationSize: number): MarketCohortState {
  if (!Number.isInteger(populationSize) || populationSize < MIN_POPULATION || populationSize > MAX_POPULATION) {
    throw new Error(`populationSize must be an integer in ${MIN_POPULATION}..${MAX_POPULATION}.`);
  }
  const districts: District[] = DISTRICT_SPECS.map((d) => ({ id: d.id, name: d.name, center: { ...d.center }, population: Math.floor(populationSize * d.share) }));
  districts[0].population += populationSize - districts.reduce((s, d) => s + d.population, 0);
  return { populationSize, districts, hourSales: {}, served: 0, unserved: 0 };
}

export interface CohortHost {
  readonly cohorts: MarketCohortState;
  readonly minute: number;
  readonly weather: Weather;
  /** One draw from the `demand` stream. */
  random(): number;
  /** Active demand-surge multiplier on a product. */
  surge(product: ProductSkuId): number;
  /** Highest price a citizen pays for `product` in this weather. */
  willingness(product: ProductSkuId): number;
  /** Books `units` sold at `stand` at its listed price. */
  sell(stand: BusinessEntity, product: ProductSkuId, units: number, unitPrice: number): void;
  /** `missed` buyers found `stand` sold out this step. */
  stockout(stand: BusinessEntity, product: ProductSkuId, missed: number): void;
}

/**
 * Vectorized demand: per step, each (district, product) draws a buyer count from its cohort and
 * splits it over the district's stands and "no purchase" by logit share with systematic sampling.
 * Exactly two `demand` draws per (district, product) per step, whatever the market looks like, so
 * the stream never shifts between paired runs. O(districts × stands per district).
 */
export class CohortDemand {
  /** Stands per district, in entity order (stand locations never change). */
  private readonly standsByDistrict: Map<DistrictId, BusinessEntity[]>;
  private readonly weights: number[] = [];

  constructor(entities: readonly BusinessEntity[]) {
    this.standsByDistrict = new Map(DISTRICT_SPECS.map((d) => [d.id, [] as BusinessEntity[]]));
    for (const e of entities) if (e.type === "stand") this.standsByDistrict.get(districtOf(e.location))!.push(e);
  }

  step(host: CohortHost, stepMinutes: number): void {
    const cohorts = host.cohorts;
    for (const district of cohorts.districts) {
      const stands = this.standsByDistrict.get(district.id) ?? [];
      const level = districtDemandLevel(district.id, host.minute);
      for (const product of PRODUCT_SKU_IDS) {
        const expected = district.population * COHORT_BASE_RATE[product][host.weather] * level * (stepMinutes / 60) * host.surge(product);
        const buyers = Math.floor(expected + host.random());
        const u = host.random();
        if (buyers <= 0) continue;
        const willing = host.willingness(product);
        const weights = this.weights;
        weights.length = 0;
        let total = 1; // "no purchase"
        for (const s of stands) {
          const listing = s.listings[product];
          const w = listing?.active && listing.price <= willing ? Math.exp(PRICE_BETA * (willing - listing.price) + (REP_BETA * s.reputation) / 100) : 0;
          weights.push(w);
          total += w;
        }
        // Systematic sampling: one draw splits exactly `buyers` over the stands by share.
        let cum = 0;
        let prev = Math.floor(u);
        let served = 0;
        for (let i = 0; i < stands.length; i++) {
          if (weights[i] === 0) continue;
          cum += weights[i] / total;
          const next = Math.floor(buyers * cum + u);
          const want = next - prev;
          prev = next;
          if (want <= 0) continue;
          const stand = stands[i];
          const stock = stand.inventory[product] ?? 0;
          const sold = Math.min(want, stock);
          if (sold > 0) host.sell(stand, product, sold, stand.listings[product].price);
          if (sold < want) host.stockout(stand, product, want - sold);
          served += sold;
        }
        cohorts.served += served;
        cohorts.unserved += buyers - served;
      }
    }
  }
}
