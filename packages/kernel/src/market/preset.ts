import { nextRandom, seedToRngState } from "../random.js";
import type { Point } from "../types.js";
import {
  BUSINESS_TYPE_RULES,
  type BusinessEntity,
  type BusinessType,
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
  /** Fixed for the whole run. Defaults to `mild`. */
  weather?: Weather;
  /** Extra businesses beyond the preset roster (for 10+ entity runs). */
  extraEntities?: MarketEntitySpec[];
  /** Number of citizens walking Tico Town. Default 24. */
  citizenCount?: number;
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
  const extras = options.extraEntities ?? [];
  const catalog = [...TICO_TOWN_ROSTER, ...extras];
  const ids = options.entityIds ? [...options.entityIds, ...extras.map((e) => e.id)] : catalog.map((e) => e.id);
  if (new Set(ids).size !== ids.length) throw new Error("Entity ids must be unique.");
  if (ids.length < 2) throw new Error("A Tico Town market needs at least 2 entities.");
  const specs = ids.map((id) => {
    const spec = catalog.find((s) => s.id === id);
    if (!spec) throw new Error(`Unknown Tico Town entity: ${id}`);
    return spec;
  });

  if (!Number.isInteger(seed)) throw new Error("seed must be an integer.");
  const weather = options.weather ?? "mild";
  if (!WEATHERS.includes(weather)) throw new Error(`Unknown weather: ${String(weather)}`);
  let rngState = seedToRngState(seed);
  const rand = () => {
    const r = nextRandom(rngState);
    rngState = r.state;
    return r.value;
  };
  const citizenCount = options.citizenCount ?? 24;
  if (!Number.isInteger(citizenCount) || citizenCount < 0 || citizenCount > 500) {
    throw new Error("citizenCount must be an integer in 0..500.");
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

  return {
    seed,
    rngState,
    minute: 0,
    weather,
    map: { ...MARKET_MAP },
    entities: specs.map(entityFromSpec),
    orders: [],
    bids: [],
    citizens,
    messages: [],
    nextId: 1,
  };
}
