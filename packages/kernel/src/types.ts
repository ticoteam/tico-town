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
    | "action_rejected";
  summary: string;
  data?: Record<string, unknown>;
}

export type ReplayEntry =
  | { type: "tick"; minutes: number }
  | { type: "action"; record: ActionRecord }
  | { type: "force_late_delivery"; jobId: string; extraDelayMinutes: number };

export interface ReplayLog {
  version: 1;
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
  operatingSpend: number;
  avgDecisionLatencyMs: number;
}
