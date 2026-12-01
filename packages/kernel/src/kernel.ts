import { createHarborFlatsState, isRoad, stepAlongRoads, type HarborFlatsOptions } from "./harborFlats.js";
import { nextRandom } from "./random.js";
import type {
  ActionRecord,
  BenchmarkMetrics,
  Citizen,
  CityAction,
  DeliveryJob,
  GaragePolicy,
  Point,
  ReplayEntry,
  ReplayLog,
  WorldEvent,
  WorldState,
} from "./types.js";

function cloneState<T>(value: T): T {
  return structuredClone(value);
}

const DIRECTIONS: Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

function samePoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y;
}

export interface ApplyActionOptions {
  rationale?: string;
  latencyMs?: number;
}

export class CityKernel {
  private readonly initialState: WorldState;
  private state: WorldState;
  private actions: ActionRecord[] = [];
  private events: WorldEvent[] = [];
  private timeline: ReplayEntry[] = [];
  private actionSeq = 1;
  private eventSeq = 1;
  /** Replaying a version 1 log: no citizens and no overdue-unassigned-order transition. */
  private v1Rules = false;

  constructor(initialState?: WorldState) {
    const start = initialState ? cloneState(initialState) : createHarborFlatsState();
    this.initialState = cloneState(start);
    this.state = cloneState(start);
  }

  static createHarborFlats(
    seed = 1,
    policy?: Partial<GaragePolicy>,
    options?: HarborFlatsOptions,
  ): CityKernel {
    return new CityKernel(createHarborFlatsState(seed, policy, options));
  }

  static fromReplay(log: ReplayLog): CityKernel {
    const v1 = log.version === 1;
    const initial: WorldState = v1
      ? {
          ...log.initialState,
          citizens: log.initialState.citizens ?? [],
          enableDynamicCitizens: log.initialState.enableDynamicCitizens ?? false,
          rngState: log.initialState.rngState ?? 0,
        }
      : log.initialState;
    const kernel = new CityKernel(initial);
    kernel.v1Rules = v1;
    // Replay every tick, action, and forced delay in the exact recorded order.
    for (const entry of log.timeline) {
      if (entry.type === "tick") {
        kernel.tick(entry.minutes);
      } else if (entry.type === "action") {
        kernel.applyAction(entry.record.actor, entry.record.action, {
          rationale: entry.record.rationale,
          latencyMs: entry.record.latencyMs,
        });
      } else {
        kernel.forceLateDelivery(entry.jobId, entry.extraDelayMinutes);
      }
    }
    return kernel;
  }

  getState(): WorldState {
    return cloneState(this.state);
  }

  getActions(): ActionRecord[] {
    return cloneState(this.actions);
  }

  getEvents(): WorldEvent[] {
    return cloneState(this.events);
  }

  exportReplay(): ReplayLog {
    return {
      version: this.v1Rules ? 1 : 2,
      initialState: cloneState(this.initialState),
      finalMinute: this.state.minute,
      actions: cloneState(this.actions),
      events: cloneState(this.events),
      timeline: cloneState(this.timeline),
    };
  }

  private allocId(prefix: string): string {
    const id = `${prefix}-${this.state.nextId}`;
    this.state.nextId += 1;
    return id;
  }

  private emit(type: WorldEvent["type"], summary: string, data?: Record<string, unknown>): void {
    this.events.push({
      seq: this.eventSeq++,
      minute: this.state.minute,
      type,
      summary,
      data,
    });
  }

  private reject(
    actor: string,
    action: CityAction,
    reason: string,
    opts?: ApplyActionOptions,
  ): ActionRecord {
    const record: ActionRecord = {
      seq: this.actionSeq++,
      minute: this.state.minute,
      actor,
      action: cloneState(action),
      accepted: false,
      reason,
      rationale: opts?.rationale,
      latencyMs: opts?.latencyMs,
    };
    this.record(record);
    this.emit("action_rejected", `${actor} blocked on ${action.type}: ${reason}`, {
      actor,
      actionType: action.type,
      reason,
    });
    return cloneState(record);
  }

  private accept(
    actor: string,
    action: CityAction,
    opts?: ApplyActionOptions,
  ): ActionRecord {
    const record: ActionRecord = {
      seq: this.actionSeq++,
      minute: this.state.minute,
      actor,
      action: cloneState(action),
      accepted: true,
      rationale: opts?.rationale,
      latencyMs: opts?.latencyMs,
    };
    this.record(record);
    return cloneState(record);
  }

  private record(record: ActionRecord): void {
    this.actions.push(record);
    this.timeline.push({ type: "action", record });
  }

  /** Advances the seeded PRNG stored in world state. */
  private random(): number {
    const r = nextRandom(this.state.rngState);
    this.state.rngState = r.state;
    return r.value;
  }

  private activeJob(): DeliveryJob | undefined {
    const { activeJobId } = this.state.driver;
    return this.state.jobs.find((j) => j.id === activeJobId && j.status !== "completed");
  }

  /** Cash already promised to unpaid delivery jobs. */
  private reservedCash(): number {
    return this.state.jobs.filter((j) => !j.paidOut).reduce((sum, j) => sum + j.payout, 0);
  }

  applyAction(actor: string, action: CityAction, opts?: ApplyActionOptions): ActionRecord {
    switch (action.type) {
      case "place_supply_order": {
        if (!Number.isInteger(action.quantity) || action.quantity <= 0) {
          return this.reject(actor, action, "Order quantity must be a positive integer.", opts);
        }
        if (this.state.supplier.batteries < action.quantity) {
          return this.reject(actor, action, "Supplier does not have enough batteries in stock.", opts);
        }
        const unitCost = action.rush
          ? this.state.supplier.rushUnitCost
          : this.state.supplier.standardUnitCost;
        const totalCost = unitCost * action.quantity;
        if (totalCost > this.state.garage.policy.maxSpendPerOrder) {
          return this.reject(
            actor,
            action,
            `Order total $${totalCost} exceeds maxSpendPerOrder ($${this.state.garage.policy.maxSpendPerOrder}).`,
            opts,
          );
        }
        const availableCash = this.state.garage.cash - this.reservedCash();
        if (availableCash < totalCost) {
          return this.reject(
            actor,
            action,
            `Insufficient available garage cash ($${availableCash} after reserved payouts).`,
            opts,
          );
        }

        const orderId = this.allocId("ord");
        const dueAtMinute = this.state.minute + (action.rush ? 45 : 90);
        this.state.garage.cash -= totalCost;
        this.state.supplier.cash += totalCost;
        this.state.supplier.batteries -= action.quantity;
        this.state.orders.push({
          id: orderId,
          part: "battery",
          quantity: action.quantity,
          rush: action.rush,
          unitCost,
          totalCost,
          placedAtMinute: this.state.minute,
          dueAtMinute,
          status: "ordered",
        });

        this.emit(
          "order_placed",
          `${this.state.garage.name} placed ${action.rush ? "rush " : ""}order ${orderId} for ${action.quantity} battery ($${totalCost}).`,
          { orderId, quantity: action.quantity, rush: action.rush, totalCost },
        );
        return this.accept(actor, action, opts);
      }

      case "post_delivery_job": {
        const order = this.state.orders.find((o) => o.id === action.orderId);
        if (!order) {
          return this.reject(actor, action, `Order ${action.orderId} not found.`, opts);
        }
        // An overdue order that never got a job can still be posted, so it can recover.
        const hasJob = this.state.jobs.some((j) => j.orderId === order.id);
        if (hasJob || (order.status !== "ordered" && order.status !== "late")) {
          return this.reject(
            actor,
            action,
            `Order ${order.id} cannot get a delivery job (status: ${order.status}).`,
            opts,
          );
        }
        if (!Number.isFinite(action.payout) || action.payout <= 0) {
          return this.reject(actor, action, `Invalid payout ($${action.payout}).`, opts);
        }
        if (action.payout > this.state.garage.policy.deliveryPayout) {
          return this.reject(
            actor,
            action,
            `Payout $${action.payout} exceeds policy deliveryPayout ($${this.state.garage.policy.deliveryPayout}).`,
            opts,
          );
        }
        const availableCash = this.state.garage.cash - this.reservedCash();
        if (availableCash < action.payout) {
          return this.reject(
            actor,
            action,
            `Unaffordable payout ($${action.payout}); available garage cash is $${availableCash}.`,
            opts,
          );
        }

        const jobId = this.allocId("job");
        if (order.status === "ordered") order.status = "job_posted";
        this.state.jobs.push({
          id: jobId,
          orderId: order.id,
          pickup: { ...this.state.supplier.location },
          dropoff: { ...this.state.garage.location },
          payout: action.payout,
          postedAtMinute: this.state.minute,
          dueAtMinute: order.dueAtMinute,
          status: "open",
          paidOut: false,
          delayMinutes: 0,
        });

        this.emit(
          "job_posted",
          `Pickup job ${jobId} posted for ${order.id} (payout $${action.payout}).`,
          { jobId, orderId: order.id, payout: action.payout },
        );
        return this.accept(actor, action, opts);
      }

      case "set_repair_price": {
        if (!Number.isFinite(action.price) || action.price < 50 || action.price > 500) {
          return this.reject(actor, action, "Repair price must be between $50 and $500.", opts);
        }
        this.state.garage.policy.repairPrice = Math.round(action.price);
        this.emit(
          "price_updated",
          `${this.state.garage.name} updated battery repair price to $${this.state.garage.policy.repairPrice}.`,
          { price: this.state.garage.policy.repairPrice },
        );
        return this.accept(actor, action, opts);
      }

      case "handle_late_delivery": {
        const repair = this.state.garage.repairs.find((r) => r.id === action.repairId);
        if (!repair) {
          return this.reject(actor, action, `Repair ${action.repairId} not found.`, opts);
        }
        if (repair.status === "completed" || repair.status === "refunded") {
          return this.reject(actor, action, `Repair ${repair.id} is already ${repair.status}.`, opts);
        }
        if (!this.state.orders.some((o) => o.status === "late")) {
          return this.reject(actor, action, "No late delivery is active.", opts);
        }
        const pendingRepairs = this.state.garage.repairs.filter(
          (r) => r.status === "booked" || r.status === "rescheduled",
        );
        if (pendingRepairs.length <= this.state.garage.batteries) {
          return this.reject(actor, action, "No parts shortage: batteries cover pending repairs.", opts);
        }

        if (action.resolution === "reschedule") {
          repair.status = "rescheduled";
          repair.rescheduledToMinute = this.state.minute + 60;
          repair.dueAtMinute = repair.rescheduledToMinute;
          this.emit(
            "repair_rescheduled",
            `Rescheduled ${repair.customerName}'s repair (${repair.id}) by +60 min.`,
            { repairId: repair.id, rescheduledToMinute: repair.rescheduledToMinute },
          );
        } else if (action.resolution === "refund") {
          const goodwillCredit = 20;
          const availableCash = Math.max(0, this.state.garage.cash - this.reservedCash());
          if (availableCash < goodwillCredit) {
            return this.reject(
              actor,
              action,
              `Insufficient unreserved garage cash ($${availableCash}) for $${goodwillCredit} goodwill refund.`,
              opts,
            );
          }
          repair.status = "refunded";
          this.state.garage.cash -= goodwillCredit;
          this.releaseCitizen(repair.citizenId, "refunded", -goodwillCredit);
          this.emit(
            "repair_refunded",
            `Refunded ${repair.customerName}'s repair (${repair.id}) with $${goodwillCredit} goodwill credit.`,
            { repairId: repair.id, goodwillCredit },
          );
        } else {
          repair.status = "needs_owner";
          this.emit(
            "owner_escalated",
            `Escalated late delivery for ${repair.customerName} (${repair.id}) to human owner.`,
            { repairId: repair.id },
          );
        }

        return this.accept(actor, action, opts);
      }

      case "accept_delivery_job": {
        const job = this.state.jobs.find((j) => j.id === action.jobId);
        if (!job) {
          return this.reject(actor, action, `Job ${action.jobId} not found.`, opts);
        }
        if (job.status !== "open") {
          return this.reject(actor, action, `Job ${job.id} is not open (status: ${job.status}).`, opts);
        }
        if (this.state.driver.activeJobId !== null) {
          return this.reject(actor, action, "Driver already has an active job.", opts);
        }

        job.status = "accepted";
        job.acceptedBy = action.driverId;
        this.state.driver.activeJobId = job.id;
        this.state.driver.manualControl = false;
        this.emit("job_accepted", `${this.state.driver.name} accepted delivery job ${job.id}.`, {
          jobId: job.id,
          driverId: action.driverId,
        });
        return this.accept(actor, action, opts);
      }

      case "move_driver": {
        const { dx, dy } = action;
        const unit = (d: number) => d === -1 || d === 0 || d === 1;
        if (!unit(dx) || !unit(dy) || Math.abs(dx) + Math.abs(dy) !== 1) {
          return this.reject(actor, action, "move_driver needs exactly one of dx/dy set to ±1 (no diagonals).", opts);
        }
        const { driver, map } = this.state;
        const next = { x: driver.position.x + dx, y: driver.position.y + dy };
        if (next.x < 0 || next.y < 0 || next.x >= map.width || next.y >= map.height) {
          return this.reject(actor, action, `Move to (${next.x}, ${next.y}) leaves ${map.name}.`, opts);
        }
        const job = this.activeJob();
        if (job && job.delayMinutes > 0) {
          return this.reject(actor, action, `Blocked by harbor bridge delay (${job.delayMinutes} min remaining).`, opts);
        }
        driver.position = next;
        if (job) {
          // Steering only takes over the active trip; free-roaming leaves the next job to auto-drive.
          driver.manualControl = true;
          this.arriveAt(job);
        }
        return this.accept(actor, action, opts);
      }
    }
  }

  /** Picks up at `pickup` or settles at `dropoff` when the driver stands there. True once settled. */
  private arriveAt(job: DeliveryJob): boolean {
    const driver = this.state.driver;
    if (!driver.carryingOrderId) {
      if (samePoint(driver.position, job.pickup)) {
        driver.carryingOrderId = job.orderId;
        if (job.status === "accepted") job.status = "picked_up";
        const order = this.state.orders.find((o) => o.id === job.orderId);
        if (order && order.status !== "late") order.status = "in_transit";
        this.emit("job_picked_up", `${driver.name} picked up ${job.orderId} at ${this.state.supplier.name}.`, {
          jobId: job.id,
          orderId: job.orderId,
        });
      }
      return false;
    }
    if (!samePoint(driver.position, job.dropoff)) return false;
    this.completeJobInternal(job);
    return true;
  }

  private completeJobInternal(job: DeliveryJob): void {
    if (job.paidOut) return;
    const order = this.state.orders.find((o) => o.id === job.orderId);
    job.status = "completed";
    job.paidOut = true;
    this.state.driver.activeJobId = null;
    this.state.driver.carryingOrderId = null;
    this.state.driver.manualControl = false;
    this.state.driver.position = { ...job.dropoff };

    // Payout driver exactly once and restock garage
    const payout = Math.min(job.payout, this.state.garage.cash);
    job.actualPayout = payout;
    this.state.garage.cash -= payout;
    this.state.driver.cash += payout;
    if (order) {
      order.status = "delivered";
      this.state.garage.batteries += order.quantity;
    }

    this.emit(
      "job_completed",
      `${this.state.driver.name} delivered ${order?.quantity ?? 1} battery to ${this.state.garage.name} (+$${payout}).`,
      { jobId: job.id, orderId: job.orderId, payout },
    );
  }

  /** Fault-injection hook for testing late-delivery recovery. */
  forceLateDelivery(jobId: string, extraDelayMinutes = 35): boolean {
    const job = this.state.jobs.find((j) => j.id === jobId);
    if (!job || !(job.status === "accepted" || job.status === "picked_up" || job.status === "late")) {
      return false;
    }
    this.timeline.push({ type: "force_late_delivery", jobId, extraDelayMinutes });
    job.delayMinutes += extraDelayMinutes;
    job.status = "late";
    const order = this.state.orders.find((o) => o.id === job.orderId);
    if (order) order.status = "late";
    this.emit(
      "delivery_delayed",
      `Delivery ${job.id} hit harbor bridge traffic (+${extraDelayMinutes} min delay).`,
      { jobId: job.id, delayMinutes: job.delayMinutes },
    );
    return true;
  }

  tick(minutes = 5): void {
    this.timeline.push({ type: "tick", minutes });
    this.state.minute += minutes;

    // 1. Advance the active delivery driver (unless the player is steering)
    const job = this.activeJob();
    if (job) {
      if (job.delayMinutes > 0) {
        job.delayMinutes = Math.max(0, job.delayMinutes - minutes);
      } else if (!this.state.driver.manualControl) {
        // Move 2 tiles per 5-minute tick
        const steps = Math.max(1, Math.floor((minutes / 5) * 2));
        for (let i = 0; i < steps; i++) {
          const target = this.state.driver.carryingOrderId ? job.dropoff : job.pickup;
          this.state.driver.position = stepAlongRoads(this.state.map, this.state.driver.position, target);
          if (this.arriveAt(job)) break;
        }
      }

      // Flag late if past due and still active (not completed)
      if (this.state.driver.activeJobId === job.id && job.status !== "late" && this.state.minute > job.dueAtMinute) {
        job.status = "late";
        const order = this.state.orders.find((o) => o.id === job.orderId);
        const alreadyLate = order?.status === "late";
        if (order) order.status = "late";
        if (!alreadyLate) this.emit("delivery_delayed", `Delivery ${job.id} missed its deadline.`, { jobId: job.id });
      }
    }

    // 2. Orders past due with no driver on them go late, so the garage can recover
    for (const order of this.v1Rules ? [] : this.state.orders) {
      if ((order.status === "ordered" || order.status === "job_posted") && order.dueAtMinute < this.state.minute) {
        order.status = "late";
        this.emit("delivery_delayed", `Order ${order.id} is overdue and no driver has picked it up.`, {
          orderId: order.id,
        });
      }
    }

    // 3. Citizens cruise, wear out their cars, and book repairs they can afford
    if (this.state.enableDynamicCitizens) {
      for (const citizen of this.state.citizens) this.stepCitizen(citizen);
    }

    // 4. Complete any due repairs when batteries are available
    for (const repair of this.state.garage.repairs) {
      if (
        (repair.status === "booked" || repair.status === "rescheduled") &&
        this.state.minute >= repair.dueAtMinute &&
        this.state.garage.batteries > 0
      ) {
        this.state.garage.batteries -= 1;
        repair.status = "completed";
        this.state.garage.cash += repair.quotedPrice;
        this.releaseCitizen(repair.citizenId, "repaired", repair.quotedPrice);
        this.emit(
          "repair_completed",
          `Completed battery repair for ${repair.customerName} (+$${repair.quotedPrice}).`,
          { repairId: repair.id, revenue: repair.quotedPrice },
        );
      }
    }
  }

  private stepCitizen(citizen: Citizen): void {
    const { map, garage } = this.state;
    if (citizen.status === "waiting_at_garage") return;
    if (citizen.status === "needs_repair") {
      for (let i = 0; i < 2 && !samePoint(citizen.position, garage.location); i++) {
        citizen.position = stepAlongRoads(map, citizen.position, garage.location);
      }
      if (samePoint(citizen.position, garage.location)) citizen.status = "waiting_at_garage";
      return;
    }

    // Cruise: usually keep heading, otherwise turn onto any road except straight back.
    const ahead = { x: citizen.position.x + citizen.heading.x, y: citizen.position.y + citizen.heading.y };
    if (isRoad(map, ahead) && this.random() < 0.75) {
      citizen.position = ahead;
    } else {
      const turns = DIRECTIONS.filter(
        (d) =>
          !(d.x === -citizen.heading.x && d.y === -citizen.heading.y) &&
          isRoad(map, { x: citizen.position.x + d.x, y: citizen.position.y + d.y }),
      );
      const choices = turns.length > 0 ? turns : [{ x: -citizen.heading.x, y: -citizen.heading.y }];
      const dir = choices[Math.floor(this.random() * choices.length)];
      citizen.heading = { ...dir };
      citizen.position = { x: citizen.position.x + dir.x, y: citizen.position.y + dir.y };
    }
    citizen.money += 1; // commuting to work pays a little each tick
    citizen.carHealth = Math.max(0, citizen.carHealth - (1 + Math.floor(this.random() * 3)));
    if (citizen.status === "satisfied" && citizen.carHealth < 80) citizen.status = "commuting";
    if (citizen.status !== "commuting" || citizen.carHealth > 30 || citizen.bookingId !== null) return;

    const price = garage.policy.repairPrice;
    if (price > citizen.money) {
      if (!citizen.pricedOut) {
        citizen.pricedOut = true;
        this.emit(
          "citizen_priced_out",
          `${citizen.name} skipped ${garage.name}: $${price} repair is over their $${citizen.money} budget.`,
          { citizenId: citizen.id, price, money: citizen.money },
        );
      }
      return;
    }
    const bookingId = this.allocId("booking");
    garage.repairs.push({
      id: bookingId,
      customerName: citizen.name,
      partNeeded: "battery",
      quotedPrice: price,
      dueAtMinute: this.state.minute + citizen.patience,
      status: "booked",
      citizenId: citizen.id,
    });
    citizen.status = "needs_repair";
    citizen.bookingId = bookingId;
    citizen.pricedOut = false;
    this.emit("citizen_booking", `${citizen.name} booked a battery repair at ${garage.name} ($${price}).`, {
      citizenId: citizen.id,
      repairId: bookingId,
      price,
    });
  }

  /**
   * Ends a citizen's booking. A paid repair restores the car; a refund gets a temporary patch-up
   * (health 70) so the citizen does not rebook straight into the same shortage.
   */
  private releaseCitizen(citizenId: string | undefined, outcome: "repaired" | "refunded", paid = 0): void {
    const citizen = this.state.citizens?.find((c) => c.id === citizenId);
    if (!citizen) return;
    citizen.status = "satisfied";
    citizen.bookingId = null;
    citizen.money -= paid;
    citizen.carHealth = outcome === "repaired" ? 100 : 70;
  }

  getMetrics(): BenchmarkMetrics {
    const repairs = this.state.garage.repairs;
    const latencies = this.actions
      .map((a) => a.latencyMs)
      .filter((v): v is number => typeof v === "number");
    const avgDecisionLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
        : 0;

    // Every cash outflow: supply orders, settled driver payouts, and goodwill refunds.
    const goodwillSpend = this.events
      .filter((e) => e.type === "repair_refunded")
      .reduce((sum, e) => sum + Number(e.data?.goodwillCredit ?? 0), 0);
    const operatingSpend =
      this.state.orders.reduce((sum, o) => sum + o.totalCost, 0) +
      this.state.jobs.reduce((sum, j) => sum + (j.actualPayout ?? 0), 0) +
      goodwillSpend;

    return {
      repairsCompleted: repairs.filter((r) => r.status === "completed").length,
      repairsRefunded: repairs.filter((r) => r.status === "refunded").length,
      repairsRescheduled: repairs.filter((r) => r.status === "rescheduled").length,
      humanEscalations: repairs.filter((r) => r.status === "needs_owner").length,
      ordersPlaced: this.state.orders.length,
      ordersDelivered: this.state.orders.filter((o) => o.status === "delivered").length,
      lateDeliveries: this.events.filter((e) => e.type === "delivery_delayed").length,
      invalidActionsBlocked: this.actions.filter((a) => !a.accepted).length,
      garageCash: this.state.garage.cash,
      driverCash: this.state.driver.cash,
      operatingSpend,
      repairRevenue: repairs.filter((r) => r.status === "completed").reduce((sum, r) => sum + r.quotedPrice, 0),
      citizenBookings: this.events.filter((e) => e.type === "citizen_booking").length,
      citizensPricedOut: this.events.filter((e) => e.type === "citizen_priced_out").length,
      avgDecisionLatencyMs,
    };
  }
}
