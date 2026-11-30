import type { GaragePolicy, WorldState } from "./types.js";

export const DEFAULT_GARAGE_POLICY: GaragePolicy = {
  name: "Balanced Owner",
  rushOrderThreshold: 1,
  maxSpendPerOrder: 250,
  repairPrice: 140,
  deliveryPayout: 35,
  lateDeliveryStrategy: "reschedule",
};

export function createHarborFlatsState(
  seed = 1,
  policyOverrides: Partial<GaragePolicy> = {},
): WorldState {
  const policy: GaragePolicy = {
    ...DEFAULT_GARAGE_POLICY,
    ...policyOverrides,
  };

  const garageLocation = { x: 2, y: 5 };
  const supplierLocation = { x: 9, y: 2 };
  const plazaLocation = { x: 5, y: 5 };

  return {
    seed,
    minute: 8 * 60, // 08:00 AM
    map: {
      name: "Harbor Flats",
      width: 12,
      height: 8,
      garageLocation,
      supplierLocation,
      plazaLocation,
    },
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
    },
    orders: [],
    jobs: [],
    nextId: 1,
  };
}
