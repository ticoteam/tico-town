import { parseOpeningHours } from "./hours.js";
import type { TownBusinessCategory, TownBusinessRole, TownSpendBucket, WeeklyHoursSpec } from "./types.js";

interface CategoryProfile {
  /** Default OSM-style hours when the real tag is missing or unparseable. */
  hours: string;
  /** Months open for seasonal categories (1-12). */
  months?: number[];
  /** Typical headcount for a small-town shop of this kind. */
  staff: number;
  /** Rural Eastern Oregon asking rent, $/sq ft/month (0 for public buildings). */
  rentPerSqFt: number;
  /** Leased floor area cap; FEMA footprints often merge a block of storefronts. Default 3,000. */
  maxRentSqFt?: number;
  /** Resident budget bucket this category sells into; null = visitors/public only. */
  spend: TownSpendBucket | null;
  role: TownBusinessRole;
}

const RETAIL = "Mo-Sa 10:00-17:00; Su 11:00-16:00";
const OFFICE = "Mo-Fr 08:00-17:00";
const SUMMER_SEASON = [5, 6, 7, 8, 9, 10];

/** Category defaults used by the importer and by simulations reading a pack. */
export const TOWN_CATEGORY_PROFILES: Record<TownBusinessCategory, CategoryProfile> = {
  grocery: { hours: "07:00-21:00", staff: 22, rentPerSqFt: 0.75, maxRentSqFt: 12_000, spend: "grocery", role: "independent" },
  restaurant: { hours: "11:00-21:00", staff: 10, rentPerSqFt: 1.05, spend: "dining", role: "independent" },
  cafe: { hours: "07:00-15:00", staff: 6, rentPerSqFt: 1.05, spend: "dining", role: "independent" },
  brewpub: { hours: "11:00-22:00", staff: 12, rentPerSqFt: 1.05, spend: "dining", role: "independent" },
  lodging: { hours: "24/7", staff: 4, rentPerSqFt: 0.6, maxRentSqFt: 8_000, spend: null, role: "independent" },
  rv_park: { hours: "24/7", months: [4, 5, 6, 7, 8, 9, 10], staff: 2, rentPerSqFt: 0.5, spend: null, role: "independent" },
  hardware: { hours: "Mo-Sa 07:00-17:00", staff: 6, rentPerSqFt: 0.7, maxRentSqFt: 8_000, spend: "hardware_home", role: "independent" },
  lumber: { hours: "Mo-Sa 07:00-17:00", staff: 9, rentPerSqFt: 0.45, maxRentSqFt: 15_000, spend: "hardware_home", role: "independent" },
  fuel: { hours: "06:00-21:00", staff: 4, rentPerSqFt: 0.8, spend: "fuel_auto", role: "independent" },
  gift_shop: { hours: RETAIL, staff: 2, rentPerSqFt: 0.85, spend: "retail_gifts", role: "independent" },
  art_gallery: { hours: RETAIL, staff: 2, rentPerSqFt: 0.85, spend: "retail_gifts", role: "independent" },
  apparel: { hours: RETAIL, staff: 2, rentPerSqFt: 0.85, spend: "retail_gifts", role: "independent" },
  jewelry: { hours: "Mo-Sa 10:00-17:00", staff: 1, rentPerSqFt: 0.85, spend: "retail_gifts", role: "independent" },
  chocolatier: { hours: RETAIL, staff: 4, rentPerSqFt: 0.95, spend: "retail_gifts", role: "independent" },
  liquor_store: { hours: "Mo-Sa 10:00-19:00; Su 12:00-17:00", staff: 3, rentPerSqFt: 0.85, spend: "retail_gifts", role: "independent" },
  distillery: { hours: "We-Su 12:00-18:00", staff: 3, rentPerSqFt: 0.55, spend: "retail_gifts", role: "independent" },
  outdoor_outfitter: { hours: "Mo-Sa 08:00-18:00; Su 10:00-16:00", staff: 4, rentPerSqFt: 0.85, spend: "outdoor_rec", role: "independent" },
  guide_service: { hours: "08:00-18:00", months: SUMMER_SEASON, staff: 6, rentPerSqFt: 0.7, spend: "outdoor_rec", role: "independent" },
  bike_tours: { hours: "08:00-18:00", months: SUMMER_SEASON, staff: 8, rentPerSqFt: 0.6, spend: "outdoor_rec", role: "independent" },
  real_estate: { hours: OFFICE, staff: 4, rentPerSqFt: 0.95, spend: "services", role: "independent" },
  health_clinic: { hours: OFFICE, staff: 18, rentPerSqFt: 1.0, spend: "services", role: "independent" },
  credit_union: { hours: "Mo-Fr 09:30-17:30", staff: 6, rentPerSqFt: 1.0, spend: "services", role: "credit_union" },
  government: { hours: OFFICE, staff: 8, rentPerSqFt: 0, spend: null, role: "government" },
  post_office: { hours: "Mo-Fr 08:30-16:30", staff: 4, rentPerSqFt: 0, spend: "services", role: "government" },
  school: { hours: "Mo-Fr 07:30-15:30", staff: 45, rentPerSqFt: 0, spend: null, role: "civic" },
  community_center: { hours: "Mo-Fr 09:00-17:00", staff: 2, rentPerSqFt: 0, spend: null, role: "civic" },
  fairgrounds: { hours: OFFICE, staff: 2, rentPerSqFt: 0, spend: null, role: "civic" },
  museum: { hours: "Tu-Su 10:00-16:00", months: SUMMER_SEASON, staff: 3, rentPerSqFt: 0, spend: "outdoor_rec", role: "attraction" },
  arts_center: { hours: "Tu-Sa 10:00-17:00", staff: 3, rentPerSqFt: 0, spend: "outdoor_rec", role: "attraction" },
  visitor_center: { hours: "09:00-17:00", months: SUMMER_SEASON, staff: 2, rentPerSqFt: 0, spend: null, role: "civic" },
};

/** Monthly base rent for a tenant using `sqFeet` of floor area, rounded to $25 (0 for public buildings). */
export function baseMonthlyRentFor(category: TownBusinessCategory, sqFeet: number): number {
  const profile = TOWN_CATEGORY_PROFILES[category];
  if (profile.rentPerSqFt === 0) return 0;
  const leased = Math.min(sqFeet, profile.maxRentSqFt ?? 3_000);
  return Math.max(300, Math.round((leased * profile.rentPerSqFt) / 25) * 25);
}

export function defaultHoursForCategory(category: TownBusinessCategory): WeeklyHoursSpec {
  const profile = TOWN_CATEGORY_PROFILES[category];
  const parsed = parseOpeningHours(profile.hours);
  if (!parsed) throw new Error(`Bad default hours for ${category}: ${profile.hours}`);
  const spec: WeeklyHoursSpec = { week: parsed.week, source: "default" };
  if (profile.months) spec.months = [...profile.months];
  return spec;
}
