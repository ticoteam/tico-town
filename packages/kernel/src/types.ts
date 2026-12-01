export interface Point {
  x: number;
  y: number;
}

export type LateDeliveryStrategy = "reschedule" | "refund" | "escalate";

export interface GaragePolicy {
  name: string;
  rushOrderThreshold: number;
  maxSpendPerOrder: number;
  repairPrice: number;
  deliveryPayout: number;
  lateDeliveryStrategy: LateDeliveryStrategy;
}

export interface RepairBooking {
  id: string;
  customerName: string;
  partNeeded: "battery";
  quotedPrice: number;
  dueAtMinute: number;
  status: "booked" | "in_progress" | "completed" | "rescheduled" | "refunded" | "needs_owner";
  rescheduledToMinute?: number;
  /** Set when a Harbor Flats citizen booked this repair. */
  citizenId?: string;
}

export interface SupplyOrder {
  id: string;
  part: "battery";
  quantity: number;
  rush: boolean;
  unitCost: number;
  totalCost: number;
  placedAtMinute: number;
  dueAtMinute: number;
  status: "ordered" | "job_posted" | "in_transit" | "delivered" | "late";
}

export interface DeliveryJob {
  id: string;
  orderId: string;
  pickup: Point;
  dropoff: Point;
  payout: number;
  postedAtMinute: number;
  dueAtMinute: number;
  status: "open" | "accepted" | "picked_up" | "completed" | "late";
  acceptedBy?: string;
  paidOut: boolean;
  actualPayout?: number;
  delayMinutes: number;
}

export interface DriverState {
  id: string;
  name: string;
  position: Point;
  cash: number;
  activeJobId: string | null;
  carryingOrderId: string | null;
  /** True once the player steers with `move_driver`; ticks stop auto-driving until the job settles. */
  manualControl: boolean;
}

export type CitizenStatus = "commuting" | "needs_repair" | "waiting_at_garage" | "satisfied";

export interface Citizen {
  id: string;
  name: string;
  money: number;
  /** 0-100; a commuter books a battery repair at 30 or below. */
  carHealth: number;
  /** Minutes a citizen will wait for a repair after booking. */
  patience: number;
  position: Point;
  heading: Point;
  status: CitizenStatus;
  bookingId: string | null;
  /** True after the citizen skipped booking because the repair price exceeded their money. */
  pricedOut: boolean;
}

export interface GarageState {
  id: string;
  name: string;
  location: Point;
  cash: number;
  batteries: number;
  policy: GaragePolicy;
  repairs: RepairBooking[];
}

export interface SupplierState {
  id: string;
  name: string;
  location: Point;
  cash: number;
  batteries: number;
  standardUnitCost: number;
  rushUnitCost: number;
}

export interface DistrictMap {
  name: string;
  width: number;
  height: number;
  garageLocation: Point;
  supplierLocation: Point;
  plazaLocation: Point;
  /** Row of the east-west harbor avenue. */
  avenueY: number;
  /** Column of the north-south cross street. */
  crossStreetX: number;
}

export interface WorldState {
  seed: number;
  minute: number;
  map: DistrictMap;
  garage: GarageState;
  supplier: SupplierState;
  driver: DriverState;
  orders: SupplyOrder[];
  jobs: DeliveryJob[];
  citizens: Citizen[];
  /** When false, citizens stay parked and never book repairs (keeps scripted scenarios fixed). */
  enableDynamicCitizens: boolean;
  /** Seeded PRNG state; every random draw advances it so replays stay identical. */
  rngState: number;
  nextId: number;
}

export type CityAction =
  | {
      type: "place_supply_order";
      quantity: number;
      rush: boolean;
    }
  | {
      type: "post_delivery_job";
      orderId: string;
      payout: number;
    }
  | {
      type: "set_repair_price";
      price: number;
    }
  | {
      type: "handle_late_delivery";
      repairId: string;
      resolution: LateDeliveryStrategy;
    }
  | {
      type: "accept_delivery_job";
      jobId: string;
      driverId: string;
    }
  | {
      /** One road-grid step by the player's van: exactly one of dx/dy is ±1. */
      type: "move_driver";
      dx: -1 | 0 | 1;
      dy: -1 | 0 | 1;
    };

export interface ActionRecord {
  seq: number;
  minute: number;
  actor: string;
  action: CityAction;
  accepted: boolean;
  reason?: string;
  rationale?: string;
  latencyMs?: number;
}

export interface WorldEvent {
  seq: number;
  minute: number;
  type:
    | "clock_tick"
    | "order_placed"
    | "job_posted"
    | "job_accepted"
    | "job_picked_up"
    | "job_completed"
    | "delivery_delayed"
    | "repair_completed"
    | "repair_rescheduled"
    | "repair_refunded"
    | "owner_escalated"
    | "price_updated"
    | "citizen_booking"
    | "citizen_priced_out"
    | "action_rejected";
  summary: string;
  data?: Record<string, unknown>;
}

export type ReplayEntry =
  | { type: "tick"; minutes: number }
  | { type: "action"; record: ActionRecord }
  | { type: "force_late_delivery"; jobId: string; extraDelayMinutes: number };

export interface ReplayLog {
  /** 2 adds citizens and overdue unassigned orders; version 1 logs replay with v1 rules. */
  version: 1 | 2;
  initialState: WorldState;
  finalMinute: number;
  actions: ActionRecord[];
  events: WorldEvent[];
  /** Every tick, action, and accepted forced delay, in exact order. */
  timeline: ReplayEntry[];
}

export interface BenchmarkMetrics {
  repairsCompleted: number;
  repairsRefunded: number;
  repairsRescheduled: number;
  humanEscalations: number;
  ordersPlaced: number;
  ordersDelivered: number;
  lateDeliveries: number;
  invalidActionsBlocked: number;
  garageCash: number;
  driverCash: number;
  /** Supply orders + settled driver payouts + goodwill refunds, so revenue - spend = cash change. */
  operatingSpend: number;
  /** Revenue from completed repairs. */
  repairRevenue: number;
  citizenBookings: number;
  citizensPricedOut: number;
  avgDecisionLatencyMs: number;
}
