import type { Point } from "../types.js";
import { createBillingState, resolveBillPolicies, resolveFraudProfile, type BillPolicyOverrides } from "./bills.js";
import { createCapacityState, resolveCapacityPolicy } from "./capacity.js";
import { DEFAULT_POPULATION, MAX_COSMETIC_CITIZENS, createCohortState, type DemandMode } from "./cohorts.js";
import { createFinanceState, resolveFinancePolicies, type FinancePolicyOverrides } from "./finance.js";
import { createMarketSchedule, drawStream, extendMarketSchedule } from "./schedule.js";
import {
  BUSINESS_TYPE_RULES,
  RAW_SKU_IDS,
  type BusinessEntity,
  type BusinessType,
  type CapacityPolicy,
  type FraudProfile,
  type MarketCitizen,
  type MarketListing,
  type MarketState,
  type RawSkuId,
  type SkuId,
  type Weather,
  WEATHERS,
} from "./types.js";

/** Plain data describing one business; the kernel never special-cases an id. */
export interface MarketEntitySpec {
  id: string;
  name: string;
  type: BusinessType;
  location: Point;
  cash: number;
  reputation: number;
  inventory?: Partial<Record<SkuId, number>>;
  /** SKU → starting price. Suppliers restock every SKU they list. */
  listings?: Partial<Record<SkuId, number>>;
}

/** How suppliers restock each raw SKU every sim hour. */
export interface SupplyProfile {
  perHour: Record<Weather, number>;
  /** Restock stops at this many units on hand. */
  cap: number;
  /** Paid by the supplier for every restocked unit. */
  unitCost: number;
}

export const SUPPLY_PROFILES: Record<RawSkuId, SupplyProfile> = {
  lemons: { perHour: { sunny_hot: 30, mild: 22, rainy: 12 }, cap: 160, unitCost: 0.25 },
  sugar: { perHour: { sunny_hot: 20, mild: 20, rainy: 20 }, cap: 160, unitCost: 0.08 },
  ice: { perHour: { sunny_hot: 40, mild: 30, rainy: 25 }, cap: 200, unitCost: 0.1 },
  cups: { perHour: { sunny_hot: 30, mild: 30, rainy: 30 }, cap: 240, unitCost: 0.04 },
  hotdog_pack: { perHour: { sunny_hot: 15, mild: 18, rainy: 20 }, cap: 120, unitCost: 0.8 },
};

/** The Tico Town lineup: 3 suppliers, 5 street stands, 2 couriers. */
export const TICO_TOWN_ROSTER: readonly MarketEntitySpec[] = [
  {
    id: "suncrest-citrus",
    name: "Suncrest Citrus Farm",
    type: "supplier",
    location: { x: 1, y: 1 },
    cash: 200,
    reputation: 70,
    inventory: { lemons: 80 },
    listings: { lemons: 0.5 },
  },
  {
    id: "town-bulk-wholesale",
    name: "Town Bulk Wholesale",
    type: "supplier",
    location: { x: 12, y: 1 },
    cash: 200,
    reputation: 70,
    inventory: { sugar: 100, cups: 150, hotdog_pack: 60 },
    listings: { sugar: 0.2, cups: 0.1, hotdog_pack: 1.5 },
  },
  {
    id: "frostline-ice",
    name: "Frostline Ice Co.",
    type: "supplier",
    location: { x: 1, y: 8 },
    cash: 200,
    reputation: 70,
    inventory: { ice: 120 },
    listings: { ice: 0.25 },
  },
  {
    id: "sunny-squeeze",
    name: "Sunny Squeeze",
    type: "stand",
    location: { x: 5, y: 3 },
    cash: 150,
    reputation: 60,
    inventory: { lemons: 8, sugar: 8, ice: 8, cups: 8, lemonade: 6 },
    listings: { lemonade: 3 },
  },
  {
    id: "craft-lemonade",
    name: "Tico Craft Lemonade",
    type: "stand",
    location: { x: 9, y: 3 },
    cash: 150,
    reputation: 75,
    inventory: { lemons: 8, sugar: 8, ice: 8, cups: 8, lemonade: 6 },
    listings: { lemonade: 4.5 },
  },
  {
    id: "pier-dogs",
    name: "Square Dogs",
    type: "stand",
    location: { x: 7, y: 5 },
    cash: 150,
    reputation: 60,
    inventory: { hotdog_pack: 8, hotdog: 6 },
    listings: { hotdog: 4.5 },
  },
  {
    id: "sizzle-mustard",
    name: "Sizzle & Mustard",
    type: "stand",
    location: { x: 10, y: 7 },
    cash: 150,
    reputation: 72,
    inventory: { hotdog_pack: 8, hotdog: 6 },
    listings: { hotdog: 5.5 },
  },
  {
    id: "corner-cooler",
    name: "Corner Cooler",
    type: "stand",
    location: { x: 4, y: 7 },
    cash: 150,
    reputation: 65,
    inventory: { lemons: 6, sugar: 6, ice: 6, cups: 6, lemonade: 4, hotdog_pack: 4, hotdog: 3 },
    listings: { lemonade: 3.5, hotdog: 5 },
  },
  {
    id: "swiftwheel",
    name: "SwiftWheel Couriers",
    type: "courier",
    location: { x: 7, y: 1 },
    cash: 100,
    reputation: 70,
  },
  {
    id: "budget-vans",
    name: "Budget Cargo Vans",
    type: "courier",
    location: { x: 12, y: 8 },
    cash: 100,
    reputation: 60,
  },
];

export const TICO_TOWN_ENTITY_IDS: readonly string[] = TICO_TOWN_ROSTER.map((spec) => spec.id);

export const MARKET_MAP = { name: "Tico Town", width: 14, height: 10 } as const;

export interface TicoTownMarketOptions {
  /** Subset of the roster to run (2+ ids). Defaults to all 10. */
  entityIds?: string[];
  /** Starting weather (default `mild`). Setting it pins the weather for the whole run unless `dynamicWeather` is true. */
  weather?: Weather;
  /** Weather changes every 240–360 sim minutes on a seed-fixed schedule. Default: on unless `weather` is set. */
  dynamicWeather?: boolean;
  /** Seed-fixed supply and demand shocks. Default: same as `dynamicWeather`. */
  shocks?: boolean;
  /** Extra businesses beyond the preset roster (for 10+ entity runs). */
  extraEntities?: MarketEntitySpec[];
  /**
   * Total businesses: the 10 named ones plus generated suppliers, stands, and couriers (3:5:2)
   * spread over the town grid. 10..5000; can't be combined with `entityIds`.
   */
  scaleCount?: number;
  /** Number of citizens walking Tico Town. Default 24, or 2 per business (max 500) with `scaleCount`. */
  citizenCount?: number;
  /**
   * Rent, sales tax, NET-terms supplier invoices with short shipments, ShadowInvoice fakes, inboxes,
   * and insolvency. Off by default so earlier runs replay unchanged.
   */
  enableBills?: boolean;
  /** Overrides on `BILL_POLICIES` (needs `enableBills`). */
  billPolicies?: BillPolicyOverrides;
  /** Overrides on `FRAUD_PROFILE` (needs `enableBills`). */
  fraudProfile?: Partial<FraudProfile>;
  /**
   * Wave 2C: First Town Credit Union (`loan_payment` bills), late-paying catering buyers (receivables),
   * and the simulated owner for `ask_owner`. Turns bills on.
   */
  enableFinance?: boolean;
  /** Overrides on the credit, catering, and owner policies (needs finance). */
  financePolicies?: FinancePolicyOverrides;
  /** Wave 3: staff and equipment cap hourly production (TempHire temps, Apex leases and breakdowns). Turns bills on. */
  enableCapacity?: boolean;
  /** Overrides on `CAPACITY_POLICY` (needs capacity). */
  capacityPolicy?: Partial<CapacityPolicy>;
  /**
   * `citizens` (default): every map citizen walks and buys. `cohorts`: vectorized demand from
   * `populationSize` citizens over five districts with an hour-of-day curve; map citizens are cosmetic.
   */
  demandMode?: DemandMode;
  /** Cohort population (default 12,000; cohort mode only). */
  populationSize?: number;
  /** Everything at once: bills, finance, capacity, and cohort demand (unless `demandMode` says otherwise). */
  enableMacro?: boolean;
  /** Seed for hidden outcomes (fakes, short shipments, catering defaults). Default: `seed`. Needs bills. */
  privateSeed?: number;
}

/** Market creation options (alias of `TicoTownMarketOptions`). */
export type MarketOptions = TicoTownMarketOptions;

const SCALE_PATTERN: readonly BusinessType[] = ["supplier", "stand", "stand", "courier", "stand", "supplier", "stand", "stand", "courier", "supplier"];
const SUPPLIER_KITS: ReadonlyArray<Partial<Record<RawSkuId, number>>> = [
  { lemons: 0.5 },
  { sugar: 0.2, cups: 0.1, hotdog_pack: 1.5 },
  { ice: 0.25 },
];
const STAND_KITS: ReadonlyArray<Pick<MarketEntitySpec, "inventory" | "listings">> = [
  { inventory: { lemons: 8, sugar: 8, ice: 8, cups: 8, lemonade: 6 }, listings: { lemonade: 3.5 } },
  { inventory: { hotdog_pack: 8, hotdog: 6 }, listings: { hotdog: 5 } },
  { inventory: { lemons: 6, sugar: 6, ice: 6, cups: 6, lemonade: 4, hotdog_pack: 4, hotdog: 3 }, listings: { lemonade: 3.5, hotdog: 5 } },
];
const SCALE_NAMES = ["Maple", "Harbor", "Cedar", "Sunset", "River", "Golden", "Willow", "Summit", "Bayview", "Orchard", "Pine", "Lantern"];

/** Deterministic extra businesses `#11..#scaleCount`, drawn from the seed's `scale` stream. */
function scaledSpecs(seed: number, rng: Record<string, number>, scaleCount: number): MarketEntitySpec[] {
  const draw = () => drawStream(rng, seed, "scale");
  const specs: MarketEntitySpec[] = [];
  for (let n = TICO_TOWN_ROSTER.length + 1; n <= scaleCount; n++) {
    const type = SCALE_PATTERN[n % SCALE_PATTERN.length];
    const location = { x: Math.floor(draw() * MARKET_MAP.width), y: Math.floor(draw() * MARKET_MAP.height) };
    const reputation = 55 + Math.floor(draw() * 21);
    const kit = Math.floor(draw() * 3);
    const priceFactor = 0.9 + Math.floor(draw() * 31) / 100;
    const name = `${SCALE_NAMES[n % SCALE_NAMES.length]} ${n}`;
    if (type === "supplier") {
      const listings = Object.fromEntries(
        Object.entries(SUPPLIER_KITS[kit]).map(([sku, price]) => [sku, Math.round(price * priceFactor * 100) / 100]),
      );
      const inventory = Object.fromEntries(Object.keys(listings).map((sku) => [sku, SUPPLY_PROFILES[sku as RawSkuId].cap / 2]));
      specs.push({ id: `supplier-${n}`, name: `${name} Supply`, type, location, cash: 200, reputation, inventory, listings });
    } else if (type === "stand") {
      const { inventory, listings } = STAND_KITS[kit];
      const priced = Object.fromEntries(Object.entries(listings ?? {}).map(([sku, price]) => [sku, Math.round(price * priceFactor * 100) / 100]));
      specs.push({ id: `stand-${n}`, name: `${name} Stand`, type, location, cash: 150, reputation, inventory: { ...inventory }, listings: priced });
    } else {
      specs.push({ id: `courier-${n}`, name: `${name} Couriers`, type, location, cash: 100, reputation });
    }
  }
  return specs;
}

const CITIZEN_NAMES = [
  "Ava", "Ben", "Cleo", "Dev", "Esme", "Finn", "Gia", "Hugo", "Iris", "Jon", "Kai", "Lena",
  "Milo", "Nora", "Omar", "Pia", "Quinn", "Rosa", "Sam", "Tara", "Uma", "Vic", "Wes", "Yara",
];

function isFinitePoint(p: Point): boolean {
  return (
    Number.isInteger(p.x) && Number.isInteger(p.y) && p.x >= 0 && p.y >= 0 && p.x < MARKET_MAP.width && p.y < MARKET_MAP.height
  );
}

function entityFromSpec(spec: MarketEntitySpec): BusinessEntity {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(spec.id)) throw new Error(`Invalid entity id: ${spec.id}`);
  // Names appear in bounded MCP views, so they stay short.
  if (typeof spec.name !== "string" || spec.name.length < 1 || spec.name.length > 64) throw new Error(`Entity ${spec.id} needs a 1–64 character name.`);
  if (!isFinitePoint(spec.location)) throw new Error(`Entity ${spec.id} is off the Tico Town map.`);
  if (!Number.isFinite(spec.cash) || spec.cash < 0) throw new Error(`Entity ${spec.id} needs non-negative cash.`);
  const listings: Record<string, MarketListing> = {};
  for (const [sku, price] of Object.entries(spec.listings ?? {}) as Array<[SkuId, number]>) {
    if (!BUSINESS_TYPE_RULES[spec.type].canList.includes(sku)) {
      throw new Error(`A ${spec.type} cannot list ${sku} (${spec.id}).`);
    }
    if (!Number.isFinite(price) || price <= 0) throw new Error(`Listing ${spec.id}/${sku} needs a positive price.`);
    listings[sku] = { sku, price, active: true };
  }
  return {
    id: spec.id,
    name: spec.name,
    type: spec.type,
    location: { ...spec.location },
    cash: spec.cash,
    startingCash: spec.cash,
    inventory: { ...(spec.inventory ?? {}) },
    listings,
    reputation: spec.reputation,
    revenue: 0,
    spend: 0,
    spoilageCount: 0,
    stockoutCount: 0,
    deliveriesCompleted: 0,
  };
}

/** Builds the Tico Town market: any 2+ entities from the roster plus optional extras. */
export function createTicoTownMarket(seed = 1, options: TicoTownMarketOptions = {}): MarketState {
  if (!Number.isInteger(seed)) throw new Error("seed must be an integer.");
  const rng: Record<string, number> = {};
  const { scaleCount } = options;
  if (scaleCount !== undefined) {
    if (!Number.isInteger(scaleCount) || scaleCount < TICO_TOWN_ROSTER.length || scaleCount > 5000) {
      throw new Error(`scaleCount must be an integer in ${TICO_TOWN_ROSTER.length}..5000.`);
    }
    if (options.entityIds) throw new Error("scaleCount can't be combined with entityIds.");
  }
  const extras = [...(scaleCount ? scaledSpecs(seed, rng, scaleCount) : []), ...(options.extraEntities ?? [])];
  const catalog = [...TICO_TOWN_ROSTER, ...extras];
  const byId = new Map(catalog.map((spec) => [spec.id, spec]));
  const ids = options.entityIds ? [...options.entityIds, ...extras.map((e) => e.id)] : catalog.map((e) => e.id);
  if (new Set(ids).size !== ids.length) throw new Error("Entity ids must be unique.");
  if (ids.length < 2) throw new Error("A Tico Town market needs at least 2 entities.");
  const specs = ids.map((id) => {
    const spec = byId.get(id);
    if (!spec) throw new Error(`Unknown Tico Town entity: ${id}`);
    return spec;
  });

  const weather = options.weather ?? "mild";
  if (!WEATHERS.includes(weather)) throw new Error(`Unknown weather: ${String(weather)}`);
  const dynamicWeather = options.dynamicWeather ?? options.weather === undefined;
  const macro = options.enableMacro === true;
  const finance = macro || options.enableFinance === true;
  const capacity = macro || options.enableCapacity === true;
  const bills = finance || capacity || options.enableBills === true;
  const demandMode = options.demandMode ?? (macro ? "cohorts" : "citizens");
  if (demandMode !== "citizens" && demandMode !== "cohorts") throw new Error(`Unknown demandMode: ${String(demandMode)}`);
  const cohorts = demandMode === "cohorts";
  if (options.populationSize !== undefined && !cohorts) throw new Error('populationSize needs demandMode: "cohorts".');
  if (options.financePolicies && !finance) throw new Error("financePolicies need enableFinance or enableMacro.");
  if (options.capacityPolicy && !capacity) throw new Error("capacityPolicy needs enableCapacity or enableMacro.");
  if (options.privateSeed !== undefined && (!bills || !Number.isInteger(options.privateSeed))) {
    throw new Error("privateSeed must be an integer and needs bills.");
  }
  // Cohort-mode map citizens are cosmetic: their own stream, so they never touch economic draws.
  const rand = () => drawStream(rng, seed, cohorts ? "cosmetic" : "citizens");
  const maxCitizens = cohorts ? MAX_COSMETIC_CITIZENS : 500;
  const citizenCount = options.citizenCount ?? (cohorts ? MAX_COSMETIC_CITIZENS : scaleCount ? Math.min(500, scaleCount * 2) : 24);
  if (!Number.isInteger(citizenCount) || citizenCount < 0 || citizenCount > maxCitizens) {
    throw new Error(`citizenCount must be an integer in 0..${maxCitizens}.`);
  }
  const citizens: MarketCitizen[] = Array.from({ length: citizenCount }, (_, i) => ({
    id: `citizen-${i + 1}`,
    name: `${CITIZEN_NAMES[i % CITIZEN_NAMES.length]}${i >= CITIZEN_NAMES.length ? ` ${Math.floor(i / CITIZEN_NAMES.length) + 1}` : ""}`,
    position: { x: Math.floor(rand() * MARKET_MAP.width), y: Math.floor(rand() * MARKET_MAP.height) },
    money: 30 + Math.floor(rand() * 31),
    thirst: Math.floor(rand() * 60),
    hunger: Math.floor(rand() * 60),
    patience: 100,
  }));

  const state: MarketState = {
    seed,
    rng,
    minute: 0,
    weather,
    schedule: createMarketSchedule(dynamicWeather, options.shocks ?? dynamicWeather),
    map: { ...MARKET_MAP },
    entities: specs.map(entityFromSpec),
    orders: [],
    bids: [],
    citizens,
    messages: [],
    nextId: 1,
  };
  if (bills) {
    for (const entity of state.entities) Object.assign(entity, { status: "active", taxableSales: 0, overdueCount: 0 });
    state.privateSeed = options.privateSeed ?? seed;
    state.billing = createBillingState(state.entities, resolveBillPolicies(options.billPolicies), resolveFraudProfile(options.fraudProfile));
  } else if (options.billPolicies || options.fraudProfile) {
    throw new Error("billPolicies and fraudProfile need enableBills: true.");
  }
  if (finance) state.finance = createFinanceState(state.entities, resolveFinancePolicies(options.financePolicies));
  if (capacity) state.capacity = createCapacityState(state.entities, resolveCapacityPolicy(options.capacityPolicy));
  if (cohorts) state.cohorts = createCohortState(options.populationSize ?? DEFAULT_POPULATION);
  extendMarketSchedule(state);
  return state;
}
