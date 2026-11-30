import { describe, expect, it } from "vitest";
import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  TICO_TOWN_MCP_TOOLS,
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

    // Attempting to complete/pay the same job again is rejected
    const doublePay = kernel.applyAction("driver-player", {
      type: "complete_delivery_job",
      jobId: afterTurn.jobs[0].id,
      driverId: "driver-player",
    });
    expect(doublePay.accepted).toBe(false);
    expect(kernel.getMetrics().driverCash).toBe(85);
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
