import { nextRandom, seedToRngState } from "./random.js";
import type { Citizen, DistrictMap, GaragePolicy, Point, WorldState } from "./types.js";

export const DEFAULT_GARAGE_POLICY: GaragePolicy = {
  name: "Balanced Owner",
  rushOrderThreshold: 1,
  maxSpendPerOrder: 250,
  repairPrice: 140,
  deliveryPayout: 35,
  lateDeliveryStrategy: "reschedule",
};

export interface HarborFlatsOptions {
  /** Citizens cruise, wear out their cars, and book repairs at the live price. Default false. */
  enableDynamicCitizens?: boolean;
}

const CITIZEN_NAMES = ["Rosa Vega", "Theo Park", "Nia Okafor", "Luis Romero", "Ada Kim"];

export function isRoad(map: DistrictMap, p: Point): boolean {
  if (p.x < 0 || p.y < 1 || p.x >= map.width || p.y >= map.height) return false;
  return p.y === map.avenueY || p.x === map.crossStreetX;
}

/** One tile toward `to`, leaving the cross street via the avenue so on-road trips stay on roads. */
export function stepAlongRoads(map: DistrictMap, from: Point, to: Point): Point {
  if (from.x === map.crossStreetX && from.y !== map.avenueY && to.x !== from.x) {
    return { x: from.x, y: from.y + Math.sign(map.avenueY - from.y) };
  }
  if (from.x !== to.x) return { x: from.x + Math.sign(to.x - from.x), y: from.y };
  if (from.y !== to.y) return { x: from.x, y: from.y + Math.sign(to.y - from.y) };
  return { ...from };
}

function createCitizens(map: DistrictMap, rngState: number): { citizens: Citizen[]; rngState: number } {
  let rng = rngState;
  const draw = (n: number): number => {
    const r = nextRandom(rng);
    rng = r.state;
    return Math.floor(r.value * n);
  };
  const roads: Point[] = [];
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) if (isRoad(map, { x, y })) roads.push({ x, y });
  }
  const citizens = CITIZEN_NAMES.map((name, i): Citizen => {
    const position = roads[draw(roads.length)];
    const dir = draw(2) === 0 ? 1 : -1;
    return {
      id: `cit-${i + 1}`,
      name,
      money: 110 + draw(25) * 5, // $110-$230
      carHealth: 45 + draw(46), // 45-90
      patience: 30 + draw(7) * 5, // 30-60 min
      position: { ...position },
      heading: position.y === map.avenueY ? { x: dir, y: 0 } : { x: 0, y: dir },
      status: "commuting",
      bookingId: null,
      pricedOut: false,
    };
  });
  return { citizens, rngState: rng };
}

export function createHarborFlatsState(
  seed = 1,
  policyOverrides: Partial<GaragePolicy> = {},
  options: HarborFlatsOptions = {},
): WorldState {
  const policy: GaragePolicy = {
    ...DEFAULT_GARAGE_POLICY,
    ...policyOverrides,
  };

  const garageLocation = { x: 2, y: 5 };
  const supplierLocation = { x: 9, y: 2 };
  const plazaLocation = { x: 5, y: 5 };

  const map: DistrictMap = {
    name: "Harbor Flats",
    width: 12,
    height: 8,
    garageLocation,
    supplierLocation,
    plazaLocation,
    avenueY: 5,
    crossStreetX: 9,
  };
  const { citizens, rngState } = createCitizens(map, seedToRngState(seed));

  return {
    seed,
    minute: 8 * 60, // 08:00 AM
    map,
    garage: {
      id: "garage-harbor-auto",
      name: "Harbor Auto",
      location: { ...garageLocation },
      cash: 600,
      batteries: 2, // 3 booked repairs, only 2 batteries -> triggers rush order
      policy,
      repairs: [
        {
          id: "rep-1",
          customerName: "Maya Lin",
          partNeeded: "battery",
          quotedPrice: policy.repairPrice,
          dueAtMinute: 8 * 60 + 20,
          status: "booked",
        },
        {
          id: "rep-2",
          customerName: "Devon Brooks",
          partNeeded: "battery",
          quotedPrice: policy.repairPrice,
          dueAtMinute: 8 * 60 + 40,
          status: "booked",
        },
        {
          id: "rep-3",
          customerName: "Samira Patel",
          partNeeded: "battery",
          quotedPrice: policy.repairPrice,
          dueAtMinute: 9 * 60 + 15,
          status: "booked",
        },
      ],
    },
    supplier: {
      id: "supplier-dockside",
      name: "Dockside Parts",
      location: { ...supplierLocation },
      cash: 1200,
      batteries: 12,
      standardUnitCost: 65,
      rushUnitCost: 90,
    },
    driver: {
      id: "driver-player",
      name: "Free-Roam Driver",
      position: { ...plazaLocation },
      cash: 50,
      activeJobId: null,
      carryingOrderId: null,
      manualControl: false,
    },
    orders: [],
    jobs: [],
    citizens,
    enableDynamicCitizens: options.enableDynamicCitizens ?? false,
    rngState,
    nextId: 1,
  };
}
