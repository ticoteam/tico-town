import { describe, expect, it } from "vitest";
import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  TICO_TOWN_MCP_TOOLS,
  createHarborFlatsState,
  dispatchMcpToolCall,
  runAgentTurn,
  type ReplayLog,
} from "../index.js";

describe("Phase 1 Harbor Flats scenarios", () => {
  it("Scenario 1: normal order & delivery completes all 3 repairs and pays driver once", () => {
    const kernel = CityKernel.createHarborFlats(42);
    const garageAgent = new ScriptedGarageAgent();
    const supplierAgent = new ScriptedSupplierAgent();

    // Opening shift: garage detects 3 repairs vs 2 batteries -> places rush order -> supplier posts job
    runAgentTurn(kernel, [garageAgent, supplierAgent]);

    const afterTurn = kernel.getState();
    expect(afterTurn.orders).toHaveLength(1);
    expect(afterTurn.jobs).toHaveLength(1);
    expect(afterTurn.jobs[0].status).toBe("open");

    // Driver accepts job
    const accept = kernel.applyAction("driver-player", {
      type: "accept_delivery_job",
      jobId: afterTurn.jobs[0].id,
      driverId: "driver-player",
    });
    expect(accept.accepted).toBe(true);

    // Advance simulation until repairs are done
    for (let i = 0; i < 20; i++) {
      kernel.tick(5);
      runAgentTurn(kernel, [garageAgent, supplierAgent]);
    }

    const metrics = kernel.getMetrics();
    expect(metrics.ordersDelivered).toBe(1);
    expect(metrics.repairsCompleted).toBe(3);
    expect(metrics.driverCash).toBe(50 + 35); // Starting $50 + single $35 payout

    // Settlement happens only inside tick: reposting the delivered order is rejected
    // and further ticks never pay the driver again.
    const repost = kernel.applyAction("scripted-supplier", {
      type: "post_delivery_job",
      orderId: afterTurn.orders[0].id,
      payout: 35,
    });
    expect(repost.accepted).toBe(false);
    for (let i = 0; i < 10; i++) kernel.tick(5);
    expect(kernel.getState().jobs).toHaveLength(1);
    expect(kernel.getState().jobs[0].actualPayout).toBe(35);
    expect(kernel.getMetrics().driverCash).toBe(85);
    expect(kernel.getMetrics().operatingSpend).toBe(90 + 35);
  });

  it("Scenario 2: forced late delivery changes outcome based on garage policy", () => {
    const runDelayed = (strategy: "reschedule" | "refund" | "escalate") => {
      const kernel = CityKernel.createHarborFlats(7, { lateDeliveryStrategy: strategy });
      const garageAgent = new ScriptedGarageAgent();
      const supplierAgent = new ScriptedSupplierAgent();

      runAgentTurn(kernel, [garageAgent, supplierAgent]);
      const jobId = kernel.getState().jobs[0].id;
      kernel.applyAction("driver-player", {
        type: "accept_delivery_job",
        jobId,
        driverId: "driver-player",
      });
      kernel.forceLateDelivery(jobId, 60);

      for (let i = 0; i < 9; i++) {
        kernel.tick(5);
        runAgentTurn(kernel, [garageAgent, supplierAgent]);
      }
      return kernel.getMetrics();
    };

    const rescheduled = runDelayed("reschedule");
    const refunded = runDelayed("refund");
    const escalated = runDelayed("escalate");

    expect(rescheduled.repairsRescheduled).toBe(1);
    expect(refunded.repairsRefunded).toBe(1);
    expect(escalated.humanEscalations).toBe(1);
    expect(refunded.garageCash).toBeLessThan(rescheduled.garageCash);
  });

  it("Scenario 3: save and replay reproduces identical final state", () => {
    const kernel = CityKernel.createHarborFlats(99);
    const garageAgent = new ScriptedGarageAgent();
    const supplierAgent = new ScriptedSupplierAgent();

    runAgentTurn(kernel, [garageAgent, supplierAgent]);
    const jobId = kernel.getState().jobs[0].id;
    kernel.applyAction("driver-player", {
      type: "accept_delivery_job",
      jobId,
      driverId: "driver-player",
    });

    for (let i = 0; i < 18; i++) {
      kernel.tick(5);
      runAgentTurn(kernel, [garageAgent, supplierAgent]);
    }

    const replayJson = JSON.stringify(kernel.exportReplay());
    const replayed = CityKernel.fromReplay(JSON.parse(replayJson));

    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getMetrics()).toEqual(kernel.getMetrics());
  });

  it("S1: replay reproduces arbitrary tick sizes and forced delays", () => {
    const kernel = CityKernel.createHarborFlats(5);
    runAgentTurn(kernel, [new ScriptedGarageAgent(), new ScriptedSupplierAgent()]);
    const jobId = kernel.getState().jobs[0].id;

    // Forced delay on an open job is rejected and not recorded
    expect(kernel.forceLateDelivery(jobId, 20)).toBe(false);
    expect(kernel.getState().jobs[0].delayMinutes).toBe(0);

    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    kernel.tick(3);
    kernel.tick(3);
    expect(kernel.forceLateDelivery(jobId, 20)).toBe(true);
    for (let i = 0; i < 7; i++) kernel.tick(7);

    const log = JSON.parse(JSON.stringify(kernel.exportReplay()));
    expect(log.timeline.map((e: { type: string }) => e.type)).toContain("force_late_delivery");
    expect(log.timeline.filter((e: { type: string }) => e.type === "force_late_delivery")).toHaveLength(1);

    const replayed = CityKernel.fromReplay(log);
    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getMetrics()).toEqual(kernel.getMetrics());
    expect(replayed.getEvents()).toEqual(kernel.getEvents());
  });

  it("S2: an order with a job already posted or delivered cannot be reposted", () => {
    const kernel = CityKernel.createHarborFlats(3);
    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    const orderId = kernel.getState().orders[0].id;
    expect(kernel.applyAction("s", { type: "post_delivery_job", orderId, payout: 35 }).accepted).toBe(true);
    const again = kernel.applyAction("s", { type: "post_delivery_job", orderId, payout: 35 });
    expect(again.accepted).toBe(false);
    expect(kernel.getState().jobs).toHaveLength(1);
  });

  it("S3: payout must be finite, within policy, and covered by unreserved cash", () => {
    const kernel = CityKernel.createHarborFlats(3);
    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    const orderId = kernel.getState().orders[0].id;
    for (const payout of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 36]) {
      expect(kernel.applyAction("s", { type: "post_delivery_job", orderId, payout }).accepted).toBe(false);
    }

    // Escrow: cash 200 -> rush order (90) leaves 110; a $35 job reserves 35 (available 75).
    const state = createHarborFlatsState(3);
    state.garage.cash = 200;
    const k = new CityKernel(state);
    k.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    const firstOrder = k.getState().orders[0].id;
    expect(k.applyAction("s", { type: "post_delivery_job", orderId: firstOrder, payout: 35 }).accepted).toBe(true);
    // Rush order costs 90: garage cash (110) covers it, but available cash (75) does not.
    expect(k.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true }).accepted).toBe(false);
    // Standard order (65) fits in available cash, leaving cash 45 with 35 reserved.
    expect(k.applyAction("g", { type: "place_supply_order", quantity: 1, rush: false }).accepted).toBe(true);
    const secondOrder = k.getState().orders[1].id;
    expect(k.getState().garage.cash).toBe(45);
    expect(k.applyAction("s", { type: "post_delivery_job", orderId: secondOrder, payout: 35 }).accepted).toBe(false);
    // No payouts settled yet, so spend counts only orders.
    expect(k.getMetrics().operatingSpend).toBe(90 + 65);
  });

  it("S4: late-delivery handling requires an active late order and a parts shortage", () => {
    const kernel = CityKernel.createHarborFlats(4);
    const noLate = kernel.applyAction("g", { type: "handle_late_delivery", repairId: "rep-1", resolution: "refund" });
    expect(noLate.accepted).toBe(false);

    // Late order but batteries (3) cover all 3 pending repairs -> no shortage -> rejected
    const state = createHarborFlatsState(4);
    state.garage.batteries = 3;
    const k = new CityKernel(state);
    k.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    const orderId = k.getState().orders[0].id;
    k.applyAction("s", { type: "post_delivery_job", orderId, payout: 35 });
    const jobId = k.getState().jobs[0].id;
    k.applyAction("d", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    expect(k.forceLateDelivery(jobId, 30)).toBe(true);
    const noShortage = k.applyAction("g", { type: "handle_late_delivery", repairId: "rep-1", resolution: "refund" });
    expect(noShortage.accepted).toBe(false);
    expect(k.getMetrics().repairsRefunded).toBe(0);

    // Same setup with 2 batteries (shortage of 1) is accepted
    const k2 = CityKernel.createHarborFlats(4);
    k2.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    k2.applyAction("s", { type: "post_delivery_job", orderId: k2.getState().orders[0].id, payout: 35 });
    const jobId2 = k2.getState().jobs[0].id;
    k2.applyAction("d", { type: "accept_delivery_job", jobId: jobId2, driverId: "driver-player" });
    k2.forceLateDelivery(jobId2, 30);
    expect(
      k2.applyAction("g", { type: "handle_late_delivery", repairId: "rep-1", resolution: "refund" }).accepted,
    ).toBe(true);

    // N1: refund must not dip into escrowed delivery payouts
    const tightState = CityKernel.createHarborFlats(44).getState();
    tightState.garage.cash = 135; // $90 order + $35 reserved payout -> only $10 unreserved (< $20 goodwill)
    const k3 = new CityKernel(tightState);
    k3.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    k3.applyAction("s", { type: "post_delivery_job", orderId: k3.getState().orders[0].id, payout: 35 });
    const jobId3 = k3.getState().jobs[0].id;
    k3.applyAction("d", { type: "accept_delivery_job", jobId: jobId3, driverId: "driver-player" });
    k3.forceLateDelivery(jobId3, 30);
    const blockedRefund = k3.applyAction("g", {
      type: "handle_late_delivery",
      repairId: "rep-1",
      resolution: "refund",
    });
    expect(blockedRefund.accepted).toBe(false);
    expect(blockedRefund.reason).toContain("unreserved");
    expect(k3.getState().garage.cash).toBe(45); // Escrowed $35 remains fully protected
  });

  it("S6: stored action records are detached from caller-owned objects", () => {
    const kernel = CityKernel.createHarborFlats(6);
    const action = { type: "place_supply_order" as const, quantity: 1, rush: true };
    const returned = kernel.applyAction("g", action);
    action.quantity = 99;
    returned.accepted = false;
    (returned.action as { quantity: number }).quantity = 42;

    const stored = kernel.getActions()[0];
    expect(stored.accepted).toBe(true);
    expect(stored.action).toEqual({ type: "place_supply_order", quantity: 1, rush: true });
    const timelineEntry = kernel.exportReplay().timeline[0];
    expect(timelineEntry).toMatchObject({ type: "action", record: { accepted: true, action: { quantity: 1 } } });

    const rejected = kernel.applyAction("g", { type: "place_supply_order", quantity: 0, rush: true });
    rejected.accepted = true;
    expect(kernel.getMetrics().invalidActionsBlocked).toBe(1);
  });

  it("C1: seeded citizens book repairs at the live price; a higher price prices them out", () => {
    // Citizens are part of the seeded world either way; the flag only turns their behavior on.
    expect(createHarborFlatsState(8).citizens).toEqual(
      createHarborFlatsState(8, {}, { enableDynamicCitizens: true }).citizens,
    );
    expect(createHarborFlatsState(8).citizens).toHaveLength(5);

    const run = (price: number) => {
      const kernel = CityKernel.createHarborFlats(8, {}, { enableDynamicCitizens: true });
      expect(kernel.applyAction("owner", { type: "set_repair_price", price }).accepted).toBe(true);
      for (let i = 0; i < 36; i++) kernel.tick(5);
      return kernel;
    };

    const fair = run(120);
    const booking = fair.getEvents().find((e) => e.type === "citizen_booking");
    expect(booking).toBeDefined();
    const repair = fair.getState().garage.repairs.find((r) => r.id === booking?.data?.repairId);
    expect(repair).toMatchObject({ quotedPrice: 120, citizenId: booking?.data?.citizenId });
    expect(fair.getMetrics().citizenBookings).toBeGreaterThan(0);

    // Citizens start with at most $230 and earn $1 a tick, so a $300 repair books nobody.
    const pricey = run(300);
    expect(pricey.getMetrics().citizenBookings).toBe(0);
    expect(pricey.getMetrics().citizensPricedOut).toBeGreaterThan(0);
    expect(pricey.getState().garage.repairs).toHaveLength(3);

    const replayed = CityKernel.fromReplay(JSON.parse(JSON.stringify(fair.exportReplay())));
    expect(replayed.getState()).toEqual(fair.getState());
    expect(replayed.getEvents()).toEqual(fair.getEvents());

    // Default worlds keep citizens parked so scripted scenarios stay fixed.
    const still = CityKernel.createHarborFlats(8);
    for (let i = 0; i < 36; i++) still.tick(5);
    expect(still.getState().citizens).toEqual(createHarborFlatsState(8).citizens);
  });

  it("C2: manual move_driver picks up and delivers with one payout and replays exactly", () => {
    const kernel = CityKernel.createHarborFlats(42);
    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    kernel.applyAction("s", { type: "post_delivery_job", orderId: kernel.getState().orders[0].id, payout: 35 });
    const jobId = kernel.getState().jobs[0].id;
    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });

    const move = (dx: -1 | 0 | 1, dy: -1 | 0 | 1, times = 1) => {
      for (let i = 0; i < times; i++) expect(kernel.applyAction("driver-player", { type: "move_driver", dx, dy }).accepted).toBe(true);
    };
    expect(kernel.applyAction("driver-player", { type: "move_driver", dx: 1, dy: 1 }).accepted).toBe(false);
    expect(kernel.applyAction("driver-player", { type: "move_driver", dx: 0, dy: 0 }).accepted).toBe(false);

    // Plaza (5,5) -> Dockside (9,2); a tick mid-trip must not auto-drive a player-steered van.
    move(1, 0);
    kernel.tick(5);
    expect(kernel.getState().driver.position).toEqual({ x: 6, y: 5 });
    move(1, 0, 3);
    move(0, -1, 3);
    expect(kernel.getState().jobs[0].status).toBe("picked_up");
    expect(kernel.getState().driver.carryingOrderId).toBe(kernel.getState().orders[0].id);

    // Dockside -> Harbor Auto (2,5) settles once; driving back over the dropoff never pays again.
    move(0, 1, 3);
    move(-1, 0, 7);
    expect(kernel.getState().jobs[0]).toMatchObject({ status: "completed", actualPayout: 35 });
    expect(kernel.getState().orders[0].status).toBe("delivered");
    move(-1, 0);
    move(1, 0);
    expect(kernel.getMetrics().driverCash).toBe(50 + 35);
    expect(kernel.getEvents().filter((e) => e.type === "job_completed")).toHaveLength(1);

    // Off the map is rejected: (2,5) -> (2,7), then (2,8) is out of bounds.
    move(0, 1, 2);
    expect(kernel.applyAction("driver-player", { type: "move_driver", dx: 0, dy: 1 }).accepted).toBe(false);

    const replayed = CityKernel.fromReplay(JSON.parse(JSON.stringify(kernel.exportReplay())));
    expect(replayed.getState()).toEqual(kernel.getState());
    expect(replayed.getMetrics()).toEqual(kernel.getMetrics());
    expect(replayed.getEvents()).toEqual(kernel.getEvents());
  });

  it("C3: an overdue unassigned order goes late, enabling recovery and a late job post", () => {
    const kernel = CityKernel.createHarborFlats(4);
    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true }); // due 08:45
    const orderId = kernel.getState().orders[0].id;
    for (let i = 0; i < 9; i++) kernel.tick(5); // 08:45: due, not yet overdue
    expect(kernel.getState().orders[0].status).toBe("ordered");
    kernel.tick(5); // 08:50

    expect(kernel.getState().orders[0].status).toBe("late");
    expect(kernel.getEvents().filter((e) => e.type === "delivery_delayed")).toHaveLength(1);
    expect(kernel.getState().garage.batteries).toBe(0);
    const recovery = kernel.applyAction("g", { type: "handle_late_delivery", repairId: "rep-3", resolution: "reschedule" });
    expect(recovery.accepted).toBe(true);

    // The late order can still get a driver; it is not reported late a second time.
    expect(kernel.applyAction("s", { type: "post_delivery_job", orderId, payout: 35 }).accepted).toBe(true);
    expect(kernel.applyAction("s", { type: "post_delivery_job", orderId, payout: 35 }).accepted).toBe(false);
    const jobId = kernel.getState().jobs[0].id;
    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    for (let i = 0; i < 20; i++) kernel.tick(5);

    const metrics = kernel.getMetrics();
    expect(kernel.getState().orders[0].status).toBe("delivered");
    expect(metrics.lateDeliveries).toBe(1);
    expect(metrics.repairsCompleted).toBe(3);
    expect(metrics.driverCash).toBe(85);
  });

  it("MCP tool bridge enforces spending limits and dispatches valid Tico actions", () => {
    expect(TICO_TOWN_MCP_TOOLS.map((t) => t.name)).toContain("place_supply_order");

    const kernel = CityKernel.createHarborFlats(1, { maxSpendPerOrder: 100 });
    const blocked = dispatchMcpToolCall(kernel, "tico-garage-instance", "place_supply_order", {
      quantity: 3,
      rush: true,
      rationale: "Trying to bulk order",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("exceeds maxSpendPerOrder");

    const allowed = dispatchMcpToolCall(
      kernel,
      "tico-garage-instance",
      "place_supply_order",
      {
        quantity: 1,
        rush: true,
        rationale: "Ordering 1 battery within spending cap",
      },
      420,
    );
    expect(allowed.ok).toBe(true);
    expect(kernel.getMetrics().invalidActionsBlocked).toBe(1);
    expect(kernel.getMetrics().avgDecisionLatencyMs).toBe(420);
  });
});

describe("PR #3 review fixes (Sol round 1)", () => {
  const orderAndJob = (kernel: CityKernel) => {
    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    kernel.applyAction("s", { type: "post_delivery_job", orderId: kernel.getState().orders[0].id, payout: 35 });
    return kernel.getState().jobs[0].id;
  };

  it("S1: garage agent splits a demand spike into orders that fit maxSpendPerOrder", () => {
    // 4 pending repairs, 0 batteries: a single rush order of 4 ($360) breaks the $250 cap.
    const state = createHarborFlatsState(1);
    state.garage.batteries = 0;
    state.garage.repairs.push({ ...state.garage.repairs[2], id: "rep-4", customerName: "Rosa Vega" });
    const kernel = new CityKernel(state);
    expect(new CityKernel(state).applyAction("g", { type: "place_supply_order", quantity: 4, rush: true }).accepted).toBe(false);

    const agents = [new ScriptedGarageAgent(), new ScriptedSupplierAgent()];
    runAgentTurn(kernel, agents);
    expect(kernel.getState().orders.map((o) => o.quantity)).toEqual([2]);
    runAgentTurn(kernel, agents);
    expect(kernel.getState().orders.map((o) => o.quantity)).toEqual([2, 2]);
    expect(kernel.getMetrics().invalidActionsBlocked).toBe(0);
  });

  it("S2: version 1 replays without citizens and without the overdue-order transition", () => {
    const toV1 = (log: ReplayLog) => {
      const v1 = JSON.parse(JSON.stringify(log));
      v1.version = 1;
      for (const key of ["citizens", "enableDynamicCitizens", "rngState"]) delete v1.initialState[key];
      delete v1.initialState.driver.manualControl;
      delete v1.initialState.map.avenueY;
      delete v1.initialState.map.crossStreetX;
      return v1 as ReplayLog;
    };

    const kernel = CityKernel.createHarborFlats(99);
    const agents = [new ScriptedGarageAgent(), new ScriptedSupplierAgent()];
    runAgentTurn(kernel, agents);
    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId: kernel.getState().jobs[0].id, driverId: "driver-player" });
    for (let i = 0; i < 18; i++) {
      kernel.tick(5);
      runAgentTurn(kernel, agents);
    }
    expect(kernel.exportReplay().version).toBe(2);
    const replayed = CityKernel.fromReplay(toV1(kernel.exportReplay()));
    expect(replayed.getMetrics()).toEqual(kernel.getMetrics());
    expect(replayed.getState().orders).toEqual(kernel.getState().orders);
    expect(replayed.getState().citizens).toEqual([]);
    expect(replayed.exportReplay().version).toBe(1);

    // v2 marks an unassigned overdue order late; a v1 log must replay as it was recorded.
    const overdue = CityKernel.createHarborFlats(4);
    overdue.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true });
    for (let i = 0; i < 10; i++) overdue.tick(5);
    expect(overdue.getState().orders[0].status).toBe("late");
    const legacy = CityKernel.fromReplay(toV1(overdue.exportReplay()));
    expect(legacy.getState().orders[0].status).toBe("ordered");
    expect(legacy.getMetrics().lateDeliveries).toBe(0);
  });

  it("S3: manual driving cannot bypass a forced harbor bridge delay", () => {
    const kernel = CityKernel.createHarborFlats(42);
    const jobId = orderAndJob(kernel);
    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    expect(kernel.forceLateDelivery(jobId, 30)).toBe(true);

    const blocked = kernel.applyAction("driver-player", { type: "move_driver", dx: 1, dy: 0 });
    expect(blocked.accepted).toBe(false);
    expect(blocked.reason).toBe("Blocked by harbor bridge delay (30 min remaining).");
    expect(kernel.getState().driver.position).toEqual({ x: 5, y: 5 });

    for (let i = 0; i < 6; i++) kernel.tick(5);
    expect(kernel.applyAction("driver-player", { type: "move_driver", dx: 1, dy: 0 }).accepted).toBe(true);
  });

  it("S4/S6: a refunded citizen does not rebook into the same shortage, and spend includes goodwill", () => {
    const state = createHarborFlatsState(5, { lateDeliveryStrategy: "refund" }, { enableDynamicCitizens: true });
    state.garage.repairs = [];
    state.garage.batteries = 0;
    for (const c of state.citizens) c.carHealth = 100;
    Object.assign(state.citizens[0], { carHealth: 25, money: 200 });
    const kernel = new CityKernel(state);

    kernel.applyAction("g", { type: "place_supply_order", quantity: 1, rush: true }); // due 08:45, never posted
    kernel.tick(5);
    const bookingId = kernel.getState().citizens[0].bookingId;
    expect(bookingId).not.toBeNull();
    for (let i = 0; i < 9; i++) kernel.tick(5); // 08:50: order overdue -> late
    expect(
      kernel.applyAction("g", { type: "handle_late_delivery", repairId: bookingId!, resolution: "refund" }).accepted,
    ).toBe(true);

    const agents = [new ScriptedGarageAgent(), new ScriptedSupplierAgent()];
    for (let i = 0; i < 10; i++) {
      kernel.tick(5);
      runAgentTurn(kernel, agents);
    }
    const after = kernel.getState();
    expect(after.garage.repairs.filter((r) => r.citizenId === "cit-1")).toHaveLength(1);
    expect(after.citizens[0].bookingId).toBeNull();
    expect(kernel.getEvents().filter((e) => e.type === "repair_refunded")).toHaveLength(1);

    const metrics = kernel.getMetrics();
    expect(metrics.operatingSpend).toBe(90 + 20); // rush order + one goodwill credit
    expect(metrics.repairRevenue - metrics.operatingSpend).toBe(metrics.garageCash - 600);
  });

  it("S5: free-roaming before accepting a job still lets the van auto-drive it", () => {
    const kernel = CityKernel.createHarborFlats(42);
    const jobId = orderAndJob(kernel);
    expect(kernel.applyAction("driver-player", { type: "move_driver", dx: 1, dy: 0 }).accepted).toBe(true);
    expect(kernel.getState().driver.manualControl).toBe(false);

    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    for (let i = 0; i < 12; i++) kernel.tick(5);
    expect(kernel.getState().jobs[0]).toMatchObject({ status: "completed", actualPayout: 35 });
  });

  it("S6: net profit equals the garage cash change after a scripted refund", () => {
    const kernel = CityKernel.createHarborFlats(7, { lateDeliveryStrategy: "refund" });
    const agents = [new ScriptedGarageAgent(), new ScriptedSupplierAgent()];
    runAgentTurn(kernel, agents);
    const jobId = kernel.getState().jobs[0].id;
    kernel.applyAction("driver-player", { type: "accept_delivery_job", jobId, driverId: "driver-player" });
    kernel.forceLateDelivery(jobId, 60);
    for (let i = 0; i < 30; i++) {
      kernel.tick(5);
      runAgentTurn(kernel, agents);
    }
    const metrics = kernel.getMetrics();
    expect(metrics.repairsRefunded).toBe(1);
    expect(metrics.repairRevenue - metrics.operatingSpend).toBe(metrics.garageCash - 600);
  });

  it("CodeRabbit: ScriptedGarageAgent reserves deliveryPayout when sizing rush orders", () => {
    const state = CityKernel.createHarborFlats(1).getState();
    state.garage.cash = 200;
    state.garage.batteries = 0; // shortage = 3, rush unit = $90, deliveryPayout = $35 -> can afford 1 ($90 + $35), not 2 ($180 + $35 > $200)
    const kernel = new CityKernel(state);
    runAgentTurn(kernel, [new ScriptedGarageAgent(), new ScriptedSupplierAgent()]);

    expect(kernel.getState().orders).toHaveLength(1);
    expect(kernel.getState().orders[0].quantity).toBe(1);
    expect(kernel.getState().jobs).toHaveLength(1);
    expect(kernel.getState().jobs[0].status).toBe("open");
  });
});
