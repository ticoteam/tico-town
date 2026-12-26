import type { TownBusinessState } from "./townTypes.js";
import type { TownCategoryEconomics } from "./townEconomy.js";
import type { TownBusinessCategory } from "./types.js";
import type { TownWeatherDay } from "./weather.js";

export type TownSkuWeather = "hot" | "freeze" | null;
export type TownSkuSeason = "summer" | "winter" | null;
export type TownSkuKind = "stock" | "room_night" | "appointment";

export interface TownStockLot {
  day: number;
  units: number;
  supplierDelivery?: true;
  recalledDay?: number;
  inspected?: true;
}

export interface TownSkuState {
  sku: string;
  label: string;
  kind: TownSkuKind;
  price: number;
  basePrice: number;
  wholesaleCost: number;
  stock: number;
  maxStock: number;
  spoilageDays: number | null;
  weatherAffinity: TownSkuWeather;
  seasonAffinity: TownSkuSeason;
  soldToday: number;
  stockoutsToday: number;
  promoDiscountPct: number;
  /** Exclusive end day. */
  promoEndsDay: number | null;
  /** Stock received together, oldest first. Only perishable SKUs carry lots. */
  lots: TownStockLot[];
}

type Item = [sku: string, label: string, priceFactor: number, spoilage?: number, weather?: TownSkuWeather, season?: TownSkuSeason, kind?: TownSkuKind];
const dining: Item[] = [
  ["signature_entree", "Signature entrée", 1.2, 4], ["lunch_special", "Lunch special", 0.8],
  ["craft_drink", "Craft drink", 0.65], ["takeout_bundle", "Takeout bundle", 1.35],
];
const yard: Item[] = [
  ["paint_supplies", "Paint and prep supplies", 0.95], ["winter_snow_gear", "Snow and ice kit", 1.05, undefined, "freeze", "winter"],
  ["summer_yard_gear", "Yard and garden kit", 0.95, undefined, null, "summer"],
];
const lodging: Item[] = [
  ["deluxe_cabin_suite", "Deluxe cabin or suite", 1.2, undefined, null, null, "room_night"],
  ["weekend_package", "Weekend lodging package", 1.05, undefined, null, "summer", "room_night"],
  ["housekeeping_supplies", "Housekeeping and linens", 0.1],
];
const outings: Item[] = [
  ["half_day_outing", "Half-day outing", 0.95], ["full_day_expedition", "Full-day expedition", 1.45, undefined, null, "summer"],
  ["gear_rental", "Gear rental", 0.6],
];
const CATALOGS: Partial<Record<TownBusinessCategory, Item[]>> = {
  cafe: [
    ["house_coffee", "House coffee", 0.45], ["breakfast_plate", "Breakfast plate", 1.35, 4],
    ["baked_pastry", "Baked pastry", 0.65, 3], ["cold_brew", "Cold brew", 0.55, undefined, "hot", "summer"],
  ],
  grocery: [
    ["fresh_produce", "Fresh produce basket", 0.85, 4], ["dairy_eggs", "Dairy and eggs basket", 0.95, 5],
    ["pantry_staples", "Pantry staples basket", 1.2], ["ice_beverages", "Ice and beverage pack", 0.9, undefined, "hot", "summer"],
  ],
  restaurant: dining,
  brewpub: dining,
  distillery: [["signature_entree", "Tasting-room small plate", 0.75, 4], ["lunch_special", "Lunch board", 0.8], ["craft_drink", "Craft spirits bottle", 1.05], ["takeout_bundle", "Take-home spirits duo", 1.4]],
  hardware: [["tools_fasteners", "Tools and fasteners", 1.05], ...yard],
  lumber: [["framing_lumber", "Framing lumber bundle", 1.7], ...yard],
  fuel: [["regular_fuel", "Regular fuel fill", 0.95], ["diesel_fuel", "Diesel fuel fill", 1.15], ["auto_service", "Roadside auto service", 1.6], ["road_snacks", "Road snacks and drinks", 0.2]],
  lodging: [["standard_room", "Standard room", 0.8, undefined, null, null, "room_night"], ...lodging],
  rv_park: [["rv_site", "Full-hookup RV site", 0.8, undefined, null, null, "room_night"], ...lodging],
  guide_service: outings,
  bike_tours: outings,
  outdoor_outfitter: outings,
  art_gallery: [["local_print", "Local artist print", 0.55], ["bronze_sculpture", "Small cast bronze", 1.75], ["original_painting", "Original landscape study", 1.35]],
  chocolatier: [["truffle_box", "Handmade truffle box", 1.05, 5], ["chocolate_bar", "Bean-to-bar chocolate", 0.65], ["gift_assortment", "Chocolate gift assortment", 1.3]],
  gift_shop: [["joseph_postcards", "Joseph postcard set", 0.45], ["local_ceramics", "Locally made ceramic", 1.55], ["wallowa_gift_box", "Wallowa gift box", 1.2]],
  apparel: [["graphic_tee", "Joseph graphic tee", 0.65], ["fleece_layer", "Trail fleece", 1.4, undefined, "freeze", "winter"], ["trail_cap", "Trail cap", 0.75, undefined, "hot", "summer"]],
  liquor_store: [["oregon_whiskey", "Oregon whiskey bottle", 1.3], ["local_wine", "Oregon wine bottle", 0.85], ["cocktail_kit", "Cocktail kit", 0.9]],
  jewelry: [["silver_pendant", "Sterling silver pendant", 0.9], ["turquoise_ring", "Turquoise ring", 1.45], ["beaded_earrings", "Hand-beaded earrings", 0.65]],
  health_clinic: [["office_visit", "Office visit", 1], ["basic_lab_panel", "Basic lab panel", 0.75], ["imaging_visit", "Imaging visit", 1.25]],
  real_estate: [["property_consult", "Property consultation", 0.45, undefined, null, null, "appointment"], ["listing_package", "Listing preparation package", 1.75, undefined, null, null, "appointment"], ["market_valuation", "Market valuation", 0.8, undefined, null, null, "appointment"]],
};

export const townMoney = (v: number) => Math.round(v * 100) / 100;

export function createCatalog(category: TownBusinessCategory, econ: TownCategoryEconomics, inventoryMax: number, rooms: number, typicalStaff: number): TownSkuState[] {
  const definition = CATALOGS[category];
  if (!definition) throw new Error(`Missing catalog for independent category ${category}.`);
  const stocked = definition.filter((item) => (item[6] ?? "stock") === "stock").length;
  const total = econ.ticket || econ.touristTicket || 400;
  let stockRemaining = Math.round(inventoryMax * 0.5);
  let storageRemaining = inventoryMax;
  let slots = stocked;
  return definition.map(([sku, label, factor, spoilageDays = null, weatherAffinity = null, seasonAffinity = null, kind = "stock"]) => {
    const basePrice = townMoney(total * factor);
    const maxStock = kind === "stock" ? Math.round(storageRemaining / slots) : kind === "room_night" ? rooms : Math.max(1, typicalStaff * 2);
    const stock = kind === "stock" ? Math.round(stockRemaining / slots) : maxStock;
    if (kind === "stock") {
      storageRemaining -= maxStock;
      stockRemaining -= stock;
      slots--;
    }
    const wholesaleCost = kind === "stock" ? townMoney((rooms ? total : basePrice) * econ.cogsRate) : 0;
    return { sku, label, kind, price: basePrice, basePrice, wholesaleCost, stock, maxStock, spoilageDays, weatherAffinity, seasonAffinity, soldToday: 0, stockoutsToday: 0, promoDiscountPct: 0, promoEndsDay: null, lots: spoilageDays === null ? [] : [{ day: 0, units: stock }] };
  });
}

export function syncPrices(b: TownBusinessState): void {
  b.priceIndex = townMoney(b.skus.reduce((sum, sku) => sum + sku.price / sku.basePrice, 0) / b.skus.length);
}

export function addStock(b: TownBusinessState, sku: TownSkuState, units: number, day: number, supplierDelivery = false): void {
  if (units <= 0) return;
  b.inventory = townMoney(b.inventory + units);
  sku.stock = townMoney(sku.stock + units);
  if (sku.spoilageDays === null) return;
  const last = sku.lots.at(-1);
  const idx = !last || last.day < day ? sku.lots.length : sku.lots.findIndex((lot) => lot.day >= day);
  let target: TownStockLot | undefined;
  let insertAt = idx;
  for (let i = idx; i < sku.lots.length && sku.lots[i]!.day === day; i++) {
    if (sku.lots[i]!.recalledDay === undefined) {
      target = sku.lots[i];
      break;
    }
    insertAt = i + 1;
  }
  if (target) {
    target.units = townMoney(target.units + units);
    if (supplierDelivery) target.supplierDelivery = true;
  } else sku.lots.splice(insertAt, 0, { day, units, ...(supplierDelivery ? { supplierDelivery: true } : {}) });
}

/** Consume oldest stock first, including fractions from shared tourist baskets. */
export function takeStock(b: TownBusinessState, sku: TownSkuState, units: number, onRecall?: (lot: TownStockLot) => void): void {
  b.inventory = townMoney(b.inventory - units);
  sku.stock = townMoney(sku.stock - units);
  while (units > 0 && sku.lots.length > 0) {
    const lot = sku.lots[0]!;
    if (lot.recalledDay !== undefined && !lot.inspected) onRecall?.(lot);
    const take = Math.min(units, lot.units);
    lot.units = townMoney(lot.units - take);
    units = townMoney(units - take);
    if (lot.units === 0) sku.lots.shift();
  }
}

/** Mixed truckloads fill the lowest-stock shelf before increasing surplus elsewhere. */
export function addMixedStock(b: TownBusinessState, units: number, day: number, supplierDelivery = false): void {
  const items = b.skus.filter((sku) => sku.kind === "stock").sort((a, z) => a.stock / a.maxStock - z.stock / z.maxStock);
  const target = (b.inventory + units) / b.inventoryMax;
  for (let i = 0; i < items.length && units > 0; i++) {
    const sku = items[i]!;
    const share = i === items.length - 1 ? units : Math.min(units, Math.max(0, Math.round(target * sku.maxStock - sku.stock)));
    addStock(b, sku, share, day, supplierDelivery);
    units -= share;
  }
}

export function takeMixedStock(b: TownBusinessState, units: number, sell = takeStock): void {
  for (const sku of b.skus.filter((s) => s.kind === "stock").sort((a, z) => z.stock - a.stock)) {
    const take = Math.min(sku.stock, units);
    sell(b, sku, take);
    units = townMoney(units - take);
    if (units === 0) break;
  }
}

export function spoilStock(b: TownBusinessState, sku: TownSkuState, day: number, accelerated = false): number {
  if (sku.spoilageDays === null || sku.stock === 0) return 0;
  const oldest = sku.lots[0];
  const threshold = accelerated ? Math.max(1, Math.floor(sku.spoilageDays / 2)) : sku.spoilageDays;
  if (!oldest || day - oldest.day < threshold) return 0;
  const baseFraction = sku.stock > sku.maxStock * 0.55 ? 0.18 : 0.06;
  const fraction = accelerated ? Math.min(0.6, baseFraction * 2) : baseFraction;
  const loss = Math.min(oldest.units, Math.max(0.01, townMoney(sku.stock * fraction)));
  takeStock(b, sku, loss);
  // Stale lots stay bounded even when only a little inventory sells each day.
  const next = sku.lots[1];
  if (sku.lots[0] === oldest && next && oldest.recalledDay === undefined && next.recalledDay === undefined && day - next.day >= threshold) {
    next.units = townMoney(next.units + oldest.units);
    sku.lots.shift();
  }
  return loss;
}

export function discardRecalledStock(b: TownBusinessState, sku: TownSkuState): number {
  let discarded = 0;
  sku.lots = sku.lots.filter((lot) => {
    if (lot.recalledDay === undefined) return true;
    discarded += lot.units;
    return false;
  });
  b.inventory = townMoney(b.inventory - discarded);
  sku.stock = townMoney(sku.stock - discarded);
  return townMoney(discarded);
}

export function skuDiscount(sku: Pick<TownSkuState, "promoEndsDay" | "promoDiscountPct">, day: number): number {
  return sku.promoEndsDay !== null && day < sku.promoEndsDay ? sku.promoDiscountPct : 0;
}

export function skuDemandWeight(sku: TownSkuState, day: number, month: number, weather: Pick<TownWeatherDay, "maxF" | "minF">): number {
  const weatherMatch = (sku.weatherAffinity === "hot" && weather.maxF >= 80) || (sku.weatherAffinity === "freeze" && weather.minF <= 25);
  const seasonMatch = (sku.seasonAffinity === "summer" && month >= 6 && month <= 8) || (sku.seasonAffinity === "winter" && (month <= 2 || month === 12));
  return (weatherMatch ? 1.8 : 1) * (seasonMatch ? 1.35 : 1) * (1 + skuDiscount(sku, day) / 35);
}

export function availableForLocal(sku: TownSkuState): number {
  const reserve = Math.max(8, Math.ceil(sku.maxStock * 0.4));
  return Math.max(0, Math.floor(sku.stock - reserve));
}

export function localUnitQuote(sellerSku: TownSkuState, cpi: number, buyerSku?: TownSkuState) {
  const indexedCost = Math.max(sellerSku.wholesaleCost, buyerSku?.wholesaleCost ?? 0) * cpi;
  const unitPrice = townMoney(indexedCost * 1.15);
  return { unitPrice, deliveryFeePerUnit: townMoney(unitPrice - townMoney(indexedCost)) };
}

const LOCAL_INPUTS: Partial<Record<TownBusinessCategory, Record<string, string>>> = {
  cafe: { fresh_produce: "breakfast_plate", dairy_eggs: "breakfast_plate", pantry_staples: "baked_pastry", ice_beverages: "cold_brew" },
  restaurant: { fresh_produce: "signature_entree", dairy_eggs: "lunch_special", pantry_staples: "takeout_bundle", ice_beverages: "craft_drink", craft_drink: "craft_drink" },
  brewpub: { fresh_produce: "signature_entree", dairy_eggs: "lunch_special", pantry_staples: "takeout_bundle", ice_beverages: "craft_drink" },
  lodging: { paint_supplies: "housekeeping_supplies", tools_fasteners: "housekeeping_supplies", gift_assortment: "housekeeping_supplies", craft_drink: "housekeeping_supplies" },
  rv_park: { framing_lumber: "housekeeping_supplies", paint_supplies: "housekeeping_supplies", tools_fasteners: "housekeeping_supplies", winter_snow_gear: "housekeeping_supplies" },
  gift_shop: { gift_assortment: "wallowa_gift_box", truffle_box: "wallowa_gift_box", craft_drink: "wallowa_gift_box" },
  grocery: { baked_pastry: "pantry_staples", chocolate_bar: "pantry_staples", road_snacks: "pantry_staples" },
  hardware: { framing_lumber: "tools_fasteners" },
  lumber: { tools_fasteners: "framing_lumber" },
  fuel: { pantry_staples: "road_snacks", ice_beverages: "road_snacks" },
};

export function localReceivingSku(b: TownBusinessState, sku: string): TownSkuState | undefined {
  const input = LOCAL_INPUTS[b.category]?.[sku] ?? sku;
  return b.skus.find((s) => s.sku === input && s.kind === "stock");
}
