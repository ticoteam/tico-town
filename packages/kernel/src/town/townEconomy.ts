import type { TownBusinessCategory, TownCpiQuarter, TownEconomics, TownSpendBucket } from "./types.js";

/**
 * Per-category operating economics for Joseph's independent businesses. Tickets are 2023 dollars
 * (scaled by the pack's BLS CPI quarter), shaped on small-town Eastern Oregon norms.
 */
/** Cash or short-term credit available for nonessential local purchases. */
export const HOUSEHOLD_DISCRETIONARY_FLOOR = -1500;

export type TownTouristKind = "dining" | "shopping" | "outdoor" | "lodging" | "fuel";
export type TownContractKind =
  | "catering"
  | "group_booking"
  | "art_commission"
  | "contractor_account"
  | "closing_commission"
  | "wholesale_account"
  | "group_trip"
  | "insurance_remittance";

export interface TownContractProfile {
  kind: TownContractKind;
  /** Chance per open day of one offer. */
  chancePerDay: number;
  minAmount: number;
  maxAmount: number;
  buyers: readonly string[];
  /** Offers only come in these months (1-12); all year when omitted. */
  months?: readonly number[];
}

export interface TownCategoryEconomics {
  /** Average resident ticket (2023 $). 0 = residents don't buy here. */
  ticket: number;
  /** Average spend per visiting party (2023 $); lodging: per room-night. */
  touristTicket: number;
  /** Wholesale cost as a share of the 2023 ticket. */
  cogsRate: number;
  cpi: "food" | "fuel" | "materials";
  /** Share of stock that spoils each day. */
  perishableDailyRate: number;
  /** Customers one staff member on shift can serve per hour. */
  servePerStaffHour: number;
  bucket: TownSpendBucket | null;
  touristKind: TownTouristKind | null;
  touristWeight: number;
  /** County shoppers (Enterprise, ranches) arriving on the highways per day, before weather. */
  regionalPerDay: number;
  /** Max stock units per regular staff member. */
  storagePerStaff: number;
  /** Who ships its NET-7 wholesale freight up Highway 82. */
  wholesaler: string;
  /** Days from order to truck. */
  leadDays: number;
  equipment: string;
  breakdownPerDay: number;
  repairCost: number;
  /** 0 = steady staffing all year; 1 = staff days follow the tourist season fully. */
  seasonalStaffing: number;
  /** Stocked businesses sell from inventory; a real estate office sells commissions only. */
  stocked: boolean;
  contract?: TownContractProfile;
}

const CATERING_BUYERS = ["Wallowa County Fair Board", "Prairie Creek Ranch Weddings", "Enterprise Rotary Club", "Wallowa Lake Lodge Events", "Eagle Cap Wilderness Pack Station"];
const SUMMER = [5, 6, 7, 8, 9, 10] as const;

const FOOD_WHOLESALER = "Hwy 82 Foodservice (La Grande)";
const RETAIL_WHOLESALER = "Hwy 82 Regional Wholesale";

export const TOWN_CATEGORY_ECONOMICS: Partial<Record<TownBusinessCategory, TownCategoryEconomics>> = {
  grocery: {
    ticket: 42, touristTicket: 38, cogsRate: 0.66, cpi: "food", perishableDailyRate: 0.008, servePerStaffHour: 16, bucket: "grocery",
    touristKind: "shopping", touristWeight: 0.5, regionalPerDay: 50, storagePerStaff: 90, wholesaler: FOOD_WHOLESALER, leadDays: 1,
    equipment: "walk-in cooler", breakdownPerDay: 0.004, repairCost: 2400, seasonalStaffing: 0.2, stocked: true,
  },
  restaurant: {
    ticket: 22, touristTicket: 58, cogsRate: 0.3, cpi: "food", perishableDailyRate: 0.02, servePerStaffHour: 6, bucket: "dining",
    touristKind: "dining", touristWeight: 1, regionalPerDay: 8, storagePerStaff: 60, wholesaler: FOOD_WHOLESALER, leadDays: 1,
    equipment: "commercial range", breakdownPerDay: 0.004, repairCost: 1800, seasonalStaffing: 0.8, stocked: true,
    contract: { kind: "catering", chancePerDay: 0.03, minAmount: 900, maxAmount: 4800, buyers: CATERING_BUYERS },
  },
  cafe: {
    ticket: 12, touristTicket: 30, cogsRate: 0.3, cpi: "food", perishableDailyRate: 0.03, servePerStaffHour: 10, bucket: "dining",
    touristKind: "dining", touristWeight: 0.8, regionalPerDay: 6, storagePerStaff: 155, wholesaler: FOOD_WHOLESALER, leadDays: 1,
    equipment: "espresso machine", breakdownPerDay: 0.005, repairCost: 1100, seasonalStaffing: 0.7, stocked: true,
    contract: { kind: "catering", chancePerDay: 0.015, minAmount: 400, maxAmount: 1800, buyers: CATERING_BUYERS },
  },
  brewpub: {
    ticket: 26, touristTicket: 64, cogsRate: 0.3, cpi: "food", perishableDailyRate: 0.015, servePerStaffHour: 6, bucket: "dining",
    touristKind: "dining", touristWeight: 1.1, regionalPerDay: 8, storagePerStaff: 60, wholesaler: FOOD_WHOLESALER, leadDays: 1,
    equipment: "brewhouse glycol chiller", breakdownPerDay: 0.004, repairCost: 2600, seasonalStaffing: 0.8, stocked: true,
    contract: { kind: "catering", chancePerDay: 0.03, minAmount: 1200, maxAmount: 5200, buyers: CATERING_BUYERS },
  },
  lodging: {
    ticket: 0, touristTicket: 115, cogsRate: 0.1, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 8, bucket: null,
    touristKind: "lodging", touristWeight: 1, regionalPerDay: 0, storagePerStaff: 60, wholesaler: "Blue Mountain Linen & Supply", leadDays: 2,
    equipment: "boiler", breakdownPerDay: 0.003, repairCost: 3200, seasonalStaffing: 0.7, stocked: true,
    contract: {
      kind: "group_booking", chancePerDay: 0.02, minAmount: 1500, maxAmount: 7200,
      buyers: ["Wallowa Mountains Field Institute", "Eagle Cap Hiking Club", "Oregon Trail Car Club", "Chief Joseph Days Stock Contractors"],
    },
  },
  rv_park: {
    ticket: 0, touristTicket: 43, cogsRate: 0.08, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 10, bucket: null,
    touristKind: "lodging", touristWeight: 0.7, regionalPerDay: 0, storagePerStaff: 120, wholesaler: "Blue Mountain Linen & Supply", leadDays: 2,
    equipment: "septic lift pump", breakdownPerDay: 0.004, repairCost: 1500, seasonalStaffing: 1, stocked: true,
  },
  hardware: {
    ticket: 38, touristTicket: 25, cogsRate: 0.52, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 10, bucket: "hardware_home",
    touristKind: "shopping", touristWeight: 0.15, regionalPerDay: 40, storagePerStaff: 160, wholesaler: RETAIL_WHOLESALER, leadDays: 1,
    equipment: "paint mixer and key machine", breakdownPerDay: 0.003, repairCost: 900, seasonalStaffing: 0.1, stocked: true,
    contract: { kind: "contractor_account", chancePerDay: 0.02, minAmount: 900, maxAmount: 4200, buyers: ["Wallowa Valley Builders", "Eagle Cap Construction", "Joseph Charter School Facilities"] },
  },
  lumber: {
    ticket: 150, touristTicket: 0, cogsRate: 0.64, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 3, bucket: "hardware_home",
    touristKind: null, touristWeight: 0, regionalPerDay: 14, storagePerStaff: 45, wholesaler: "Blue Mountain Building Supply", leadDays: 2,
    equipment: "forklift", breakdownPerDay: 0.004, repairCost: 3800, seasonalStaffing: 0.3, stocked: true,
    contract: { kind: "contractor_account", chancePerDay: 0.04, minAmount: 1500, maxAmount: 9000, buyers: ["Wallowa Valley Builders", "Eagle Cap Construction", "Prairie Creek Ranch", "Enterprise School District"] },
  },
  fuel: {
    ticket: 52, touristTicket: 60, cogsRate: 0.90, cpi: "fuel", perishableDailyRate: 0, servePerStaffHour: 18, bucket: "fuel_auto",
    touristKind: "fuel", touristWeight: 1, regionalPerDay: 30, storagePerStaff: 320, wholesaler: "Hwy 82 Fuel Haulers", leadDays: 1,
    equipment: "fuel dispenser", breakdownPerDay: 0.004, repairCost: 2200, seasonalStaffing: 0.2, stocked: true,
  },
  gift_shop: {
    ticket: 30, touristTicket: 55, cogsRate: 0.48, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 8, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 1.3, regionalPerDay: 1, storagePerStaff: 160, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "POS terminal", breakdownPerDay: 0.002, repairCost: 450, seasonalStaffing: 0.9, stocked: true,
  },
  art_gallery: {
    ticket: 80, touristTicket: 130, cogsRate: 0.53, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 6, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 0.6, regionalPerDay: 1, storagePerStaff: 60, wholesaler: "Wallowa Artisan Consignment", leadDays: 2,
    equipment: "gallery lighting and POS", breakdownPerDay: 0.002, repairCost: 600, seasonalStaffing: 0.9, stocked: true,
    contract: { kind: "art_commission", chancePerDay: 0.008, minAmount: 2500, maxAmount: 16_000, buyers: ["City of Boise Public Art", "Ellensburg Arts Commission", "Sun Valley Private Collector", "Wallowa County Courthouse"] },
  },
  apparel: {
    ticket: 42, touristTicket: 67, cogsRate: 0.47, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 8, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 0.8, regionalPerDay: 3, storagePerStaff: 110, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "POS terminal", breakdownPerDay: 0.002, repairCost: 450, seasonalStaffing: 0.9, stocked: true,
  },
  jewelry: {
    ticket: 75, touristTicket: 140, cogsRate: 0.45, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 5, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 0.8, regionalPerDay: 7, storagePerStaff: 120, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "polishing lathe", breakdownPerDay: 0.002, repairCost: 700, seasonalStaffing: 0.9, stocked: true,
  },
  chocolatier: {
    ticket: 19, touristTicket: 42, cogsRate: 0.30, cpi: "food", perishableDailyRate: 0.006, servePerStaffHour: 10, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 1.4, regionalPerDay: 17, storagePerStaff: 90, wholesaler: FOOD_WHOLESALER, leadDays: 1,
    equipment: "tempering machine", breakdownPerDay: 0.004, repairCost: 1400, seasonalStaffing: 0.8, stocked: true,
  },
  liquor_store: {
    ticket: 42, touristTicket: 55, cogsRate: 0.63, cpi: "food", perishableDailyRate: 0, servePerStaffHour: 10, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 0.8, regionalPerDay: 17, storagePerStaff: 160, wholesaler: "Oregon Liquor & Cannabis Commission", leadDays: 2,
    equipment: "walk-in cooler", breakdownPerDay: 0.003, repairCost: 1600, seasonalStaffing: 0.4, stocked: true,
  },
  distillery: {
    ticket: 48, touristTicket: 78, cogsRate: 0.27, cpi: "food", perishableDailyRate: 0, servePerStaffHour: 8, bucket: "retail_gifts",
    touristKind: "shopping", touristWeight: 0.85, regionalPerDay: 9, storagePerStaff: 90, wholesaler: FOOD_WHOLESALER, leadDays: 2,
    equipment: "copper still", breakdownPerDay: 0.003, repairCost: 3400, seasonalStaffing: 0.7, stocked: true,
    contract: { kind: "wholesale_account", chancePerDay: 0.015, minAmount: 800, maxAmount: 3200, buyers: ["Enterprise Liquor Agency", "Wallowa Lake Lodge Bar", "Terminal Gravity Taproom"] },
  },
  outdoor_outfitter: {
    ticket: 58, touristTicket: 100, cogsRate: 0.40, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 7, bucket: "outdoor_rec",
    touristKind: "outdoor", touristWeight: 1.05, regionalPerDay: 9, storagePerStaff: 110, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "rental fleet", breakdownPerDay: 0.003, repairCost: 1200, seasonalStaffing: 0.7, stocked: true,
  },
  guide_service: {
    ticket: 140, touristTicket: 260, cogsRate: 0.14, cpi: "fuel", perishableDailyRate: 0, servePerStaffHour: 1.2, bucket: "outdoor_rec",
    touristKind: "outdoor", touristWeight: 0.35, regionalPerDay: 0, storagePerStaff: 25, wholesaler: "Snake River Outfitters Supply", leadDays: 2,
    equipment: "raft trailer", breakdownPerDay: 0.004, repairCost: 2100, seasonalStaffing: 1, stocked: true,
    contract: { kind: "group_trip", chancePerDay: 0.02, minAmount: 1500, maxAmount: 5200, buyers: ["OSU Outdoor Program", "Walla Walla Corporate Retreats", "Boise State Alumni Travel"], months: SUMMER },
  },
  bike_tours: {
    ticket: 40, touristTicket: 95, cogsRate: 0.1, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 4, bucket: "outdoor_rec",
    touristKind: "outdoor", touristWeight: 0.8, regionalPerDay: 0, storagePerStaff: 40, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "railrider fleet", breakdownPerDay: 0.004, repairCost: 1600, seasonalStaffing: 1, stocked: true,
    contract: { kind: "group_trip", chancePerDay: 0.015, minAmount: 900, maxAmount: 3600, buyers: ["OSU Outdoor Program", "Walla Walla Corporate Retreats", "Wallowa Valley Senior Center"], months: SUMMER },
  },
  real_estate: {
    ticket: 0, touristTicket: 0, cogsRate: 0, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 1, bucket: null,
    touristKind: null, touristWeight: 0, regionalPerDay: 0, storagePerStaff: 0, wholesaler: RETAIL_WHOLESALER, leadDays: 2,
    equipment: "office copier", breakdownPerDay: 0.002, repairCost: 500, seasonalStaffing: 0, stocked: false,
    contract: { kind: "closing_commission", chancePerDay: 0.2, minAmount: 3800, maxAmount: 9500, buyers: ["Wallowa Title & Escrow", "Columbia Title of Enterprise"] },
  },
  health_clinic: {
    ticket: 130, touristTicket: 130, cogsRate: 0.16, cpi: "materials", perishableDailyRate: 0, servePerStaffHour: 1.6, bucket: "services",
    touristKind: null, touristWeight: 0, regionalPerDay: 24, storagePerStaff: 30, wholesaler: "Cascade Medical Supply", leadDays: 2,
    equipment: "X-ray unit", breakdownPerDay: 0.003, repairCost: 4200, seasonalStaffing: 0, stocked: true,
    contract: { kind: "insurance_remittance", chancePerDay: 0.05, minAmount: 1800, maxAmount: 7500, buyers: ["Oregon Health Plan", "Moda Health", "Medicare Part B"] },
  },
};

export function categoryEconomics(category: TownBusinessCategory): TownCategoryEconomics {
  const econ = TOWN_CATEGORY_ECONOMICS[category];
  if (!econ) throw new Error(`No operating economics for category ${category}`);
  return econ;
}

/** Average ticket a resident expects per trip in each budget bucket (2023 $), for trip frequency. */
export const RESIDENT_BUCKET_TICKET: Record<Exclude<TownSpendBucket, "housing" | "savings_tax">, number> = {
  grocery: 42,
  dining: 20,
  fuel_auto: 50,
  hardware_home: 52,
  retail_gifts: 34,
  outdoor_rec: 55,
  services: 105,
};

/** Share of each bucket residents spend inside Joseph (the rest leaks to Enterprise, La Grande, online). */
export const RESIDENT_LOCAL_SHARE: Record<Exclude<TownSpendBucket, "housing" | "savings_tax">, number> = {
  grocery: 0.7,
  dining: 0.75,
  fuel_auto: 0.55,
  hardware_home: 0.5,
  retail_gifts: 0.3,
  outdoor_rec: 0.35,
  services: 0.22,
};

export const RESIDENT_SPEND_BUCKETS = Object.keys(RESIDENT_BUCKET_TICKET) as Array<keyof typeof RESIDENT_BUCKET_TICKET>;
export type ResidentSpendBucket = (typeof RESIDENT_SPEND_BUCKETS)[number];
export const DISCRETIONARY_RESIDENT_BUCKETS: ReadonlySet<ResidentSpendBucket> = new Set(["dining", "retail_gifts", "outdoor_rec", "hardware_home"]);

/** Minutes a resident trip of each bucket takes. */
export const BUCKET_TRIP_MINUTES: Record<ResidentSpendBucket, number> = {
  grocery: 30,
  dining: 60,
  fuel_auto: 10,
  hardware_home: 25,
  retail_gifts: 30,
  outdoor_rec: 75,
  services: 50,
};

/** The pack's BLS CPI quarter for an ISO date (clamped to the table). */
export function cpiQuarterOn(economics: TownEconomics, isoDate: string): TownCpiQuarter {
  const year = Number(isoDate.slice(0, 4));
  const q = Math.floor((Number(isoDate.slice(5, 7)) - 1) / 3) + 1;
  const key = `${year}Q${q}`;
  const table = economics.cpiQuarterly;
  const found = table.find((row) => row.quarter === key);
  if (found) return found;
  return key < table[0]!.quarter ? table[0]! : table.at(-1)!;
}

export function cpiFactor(quarter: TownCpiQuarter, key: TownCategoryEconomics["cpi"]): number {
  return quarter[key];
}

/** Heating degrees below 25°F for one day (drives winter utility surges). */
export function heatingDegrees(minF: number): number {
  return Math.max(0, 25 - minF);
}

/** Cooling degrees above 80°F for one day (drives summer A/C and refrigeration loads). */
export function coolingDegrees(maxF: number): number {
  return Math.max(0, maxF - 80);
}

/** Pacific Power monthly bill for a business building: base load plus heating and optional cooling degree-days. */
export function businessUtilityBill(sqFeet: number, heatingDegreeDays: number, utilitiesCpi: number, coolingDegreeDays = 0): number {
  const sq = Math.min(Math.max(sqFeet, 600), 15_000);
  return (140 + 0.07 * sq + heatingDegreeDays * sq * 0.00045 + coolingDegreeDays * sq * 0.00035) * utilitiesCpi;
}

/** Pacific Power monthly bill for a household. */
export function householdUtilityBill(heatingDegreeDays: number, utilitiesCpi: number, coolingDegreeDays = 0): number {
  return (115 + heatingDegreeDays * 0.42 + coolingDegreeDays * 0.30) * utilitiesCpi;
}
