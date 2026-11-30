import { describe, expect, it } from "vitest";
import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  TICO_TOWN_MCP_TOOLS,
  createHarborFlatsState,
  dispatchMcpToolCall,
  runAgentTurn,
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
