/**
 * Town Pack: an offline, real-data digital twin of one small town.
 *
 * A pack is plain JSON (`packages/kernel/data/towns/<id>.json`) written by
 * `scripts/import-town.mjs` from public sources (OpenStreetMap, FEMA USA
 * Structures, Census ACS, Open-Meteo, BLS tables). It loads with no network.
 */

export const TOWN_PACK_SCHEMA_VERSION = 1 as const;

/** [lon, lat], rounded to 5 decimals (~1.1 m). */
export type LonLat = [number, number];

export type TownPortalKind = "highway_north" | "highway_south" | "highway_east";
export const TOWN_PORTAL_KINDS: readonly TownPortalKind[] = ["highway_north", "highway_south", "highway_east"];

export type TownRoadKind = "highway" | "arterial" | "residential" | "service" | "path";

export interface TownRoadNode {
  /** Dense index: `roads.nodes[i].id === i`. */
  id: number;
  lon: number;
  lat: number;
  portal?: TownPortalKind;
}

export interface TownRoadEdge {
  from: number;
  to: number;
  meters: number;
  name: string;
  kind: TownRoadKind;
  /** Typical driving speed; for `path` edges this is a walking speed. */
  speedMps: number;
  oneway?: boolean;
  /** Intermediate polyline points between `from` and `to` (endpoints excluded). */
  coords?: LonLat[];
}

export interface TownRoads {
  nodes: TownRoadNode[];
  edges: TownRoadEdge[];
}

export type TownOccupancy = "residential" | "commercial" | "industrial" | "civic" | "agriculture" | "other";

export interface TownBuilding {
  /** `b<FEMA BUILD_ID>`, or `osm-<n|w><OSM id>` for a POI footprint FEMA does not map. */
  id: string;
  lon: number;
  lat: number;
  /** Open ring (closing point dropped), simplified, 5-decimal [lon, lat]. */
  polygon: LonLat[];
  occupancy: TownOccupancy;
  /** FEMA PRIM_OCC, e.g. "Single Family Dwelling" ("OSM footprint" for OSM-only buildings). */
  primaryOcc: string;
  sqFeet: number;
  heightM: number;
  address: string;
  /** Nearest drivable road node. */
  roadNodeId: number;
  /** Dwelling units (0 for sheds, shops, civic buildings). */
  units: number;
}

export type TownBusinessCategory =
  | "grocery"
  | "restaurant"
  | "cafe"
  | "brewpub"
  | "lodging"
  | "rv_park"
  | "hardware"
  | "lumber"
  | "fuel"
  | "gift_shop"
  | "art_gallery"
  | "apparel"
  | "jewelry"
  | "chocolatier"
  | "liquor_store"
  | "distillery"
  | "outdoor_outfitter"
  | "guide_service"
  | "bike_tours"
  | "real_estate"
  | "health_clinic"
  | "credit_union"
  | "government"
  | "post_office"
  | "school"
  | "community_center"
  | "fairgrounds"
  | "museum"
  | "arts_center"
  | "visitor_center";

export type TownBusinessRole = "independent" | "civic" | "credit_union" | "attraction" | "government";

export type TownWeekday = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su";
export const TOWN_WEEKDAYS: readonly TownWeekday[] = ["mo", "tu", "we", "th", "fr", "sa", "su"];

/** [openMinute, closeMinute) from local midnight; 0 <= open < close <= 1440. */
export type TownHoursRange = [number, number];

export type TownWeekHours = Record<TownWeekday, TownHoursRange[]>;

/** Hours that replace `week` during specific months (e.g. longer summer hours). */
export interface TownSeasonalHours {
  /** Months (1-12) this week applies to; each month appears in at most one entry. */
  months: number[];
  week: TownWeekHours;
}

export interface WeeklyHoursSpec {
  /** Typical week, used for every open month without a `seasonal` entry. */
  week: TownWeekHours;
  /** Month-specific weeks; checked before `week`. */
  seasonal?: TownSeasonalHours[];
  /** Months open (1-12) when seasonal; omitted means open all year. */
  months?: number[];
  /** "osm" when parsed from real opening_hours, "default" for category defaults. */
  source: "osm" | "default";
}

export interface TownBusiness {
  /** Slug of the real name, e.g. "mt-joseph-family-foods". */
  id: string;
  /** Real OpenStreetMap name. */
  name: string;
  category: TownBusinessCategory;
  ticoEligible: boolean;
  role: TownBusinessRole;
  buildingId: string;
  lon: number;
  lat: number;
  roadNodeId: number;
  address: string;
  openingHoursRaw?: string;
  schedule: WeeklyHoursSpec;
  typicalStaff: number;
  baseMonthlyRent: number;
  seasonalOnly?: boolean;
}

export interface TownDemographics {
  source: string;
  population: number;
  households: number;
  medianIncome: number;
  medianRent: number;
  medianAge: number;
  employed: number;
  workFromHome: number;
  /** Bracket label -> people, e.g. "0-4", "85+". */
  ageBrackets: Record<string, number>;
  /** Household size ("1".."7+") -> share of households (sums to 1). */
  householdSizeShares: Record<string, number>;
  /** ACS C24050 industry -> employed residents. */
  industryCounts: Record<string, number>;
}

export type TownSpendBucket =
  | "housing"
  | "grocery"
  | "dining"
  | "fuel_auto"
  | "hardware_home"
  | "retail_gifts"
  | "outdoor_rec"
  | "services"
  | "savings_tax";

export const TOWN_DAY_TYPES = ["weekday", "saturday", "sunday"] as const;
export type TownDayType = (typeof TOWN_DAY_TYPES)[number];
export const TOWN_PERSONAS = ["employed", "retiree", "student"] as const;
export type TownPersona = (typeof TOWN_PERSONAS)[number];
export const TOWN_ACTIVITIES = ["home", "work_school", "shopping", "dining", "leisure_out"] as const;
export type TownActivity = (typeof TOWN_ACTIVITIES)[number];

/** 24 hourly probabilities per activity; for each hour the activities sum to 1. */
export type TownHourlyActivity = Record<TownActivity, number[]>;

export interface TownCpiQuarter {
  quarter: string;
  food: number;
  fuel: number;
  materials: number;
  utilities: number;
  /** WSJ prime rate (decimal) used as the base for local credit pricing. */
  primeRate: number;
}

export interface TownDatedEvent {
  name: string;
  start: string;
  end: string;
  touristMultiplier?: number;
}

export interface TownEconomics {
  salesTaxRate: number;
  lodgingTaxRate: number;
  payrollTaxRate: number;
  statePayrollRate: number;
  /** Oregon minimum wage by effective date, ascending; see `minWageOnDate`. */
  minWageSchedule: Array<{ effectiveDate: string; hourlyWage: number }>;
  /** Rate effective July 1 of each year (derived from `minWageSchedule`). */
  minWageByYear: Record<string, number>;
  /** Median hourly wage of the typical frontline role per business category. */
  wagesByCategory: Record<TownBusinessCategory, number>;
  cexBudgetShares: Record<TownSpendBucket, number>;
  atusSchedule: Record<TownDayType, Record<TownPersona, TownHourlyActivity>>;
  cpiQuarterly: TownCpiQuarter[];
  calendarEvents: {
    /** Jan..Dec visitor multiplier (1 = average month). */
    monthlyTouristMultiplier: number[];
    federalHolidays: Array<{ date: string; name: string }>;
    schoolYears: Array<{ start: string; end: string }>;
    events: TownDatedEvent[];
  };
  notes: string[];
}

/** [date, maxF, minF, precipMm, snowCm, wmoCode] */
export type TownWeatherRow = [string, number, number, number, number, number];

export interface TownPackMeta {
  id: string;
  name: string;
  state: string;
  county: string;
  censusGeoid: string;
  center: LonLat;
  bbox: [number, number, number, number];
  startDate: string;
  endDate: string;
  sources: string[];
  generatedAt: string;
}

export interface TownPack {
  schemaVersion: typeof TOWN_PACK_SCHEMA_VERSION;
  meta: TownPackMeta;
  roads: TownRoads;
  buildings: TownBuilding[];
  businesses: TownBusiness[];
  demographics: TownDemographics;
  economics: TownEconomics;
  weather: TownWeatherRow[];
}
