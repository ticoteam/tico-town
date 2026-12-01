import type { CityKernel } from "./kernel.js";
import type { CityAction, WorldState } from "./types.js";

export interface AgentDecision {
  action: CityAction;
  rationale: string;
  latencyMs?: number;
}

export interface BusinessAgent {
  readonly id: string;
  decide(state: WorldState): AgentDecision[];
}

export class ScriptedGarageAgent implements BusinessAgent {
  readonly id = "scripted-garage";

  decide(state: WorldState): AgentDecision[] {
    const decisions: AgentDecision[] = [];
    const { garage, orders, supplier } = state;

    const pendingRepairs = garage.repairs.filter(
      (r) => r.status === "booked" || r.status === "rescheduled",
    );
    const incomingBatteries = orders
      .filter((o) => o.status !== "delivered")
      .reduce((sum, o) => sum + o.quantity, 0);

    const shortage = pendingRepairs.length - (garage.batteries + incomingBatteries);

    // 1. Place rush order when stock + incoming < booked repairs, sized to what the
    //    spending cap, unreserved cash, and supplier stock allow (the rest follows next turn).
    const reservedCash = state.jobs.filter((j) => !j.paidOut).reduce((sum, j) => sum + j.payout, 0);
    const unit = supplier.rushUnitCost;
    const quantity = Math.min(
      shortage,
      Math.floor(garage.policy.maxSpendPerOrder / unit),
      Math.floor((garage.cash - reservedCash - garage.policy.deliveryPayout) / unit),
      supplier.batteries,
    );
    if (shortage >= garage.policy.rushOrderThreshold && quantity >= 1) {
      decisions.push({
        action: {
          type: "place_supply_order",
          quantity,
          rush: true,
        },
        rationale: `Need ${pendingRepairs.length} batteries for booked repairs, only have ${garage.batteries} on hand (+${incomingBatteries} incoming). Placing rush order for ${quantity} of ${shortage}.`,
        latencyMs: 2,
      });
    }

    // 2. React to any late delivery affecting an unfulfilled repair
    const hasLateOrder = orders.some((o) => o.status === "late");
    if (hasLateOrder) {
      const affectedRepair = garage.repairs.find(
        (r) => r.status === "booked" && garage.batteries === 0,
      );
      if (affectedRepair) {
        decisions.push({
          action: {
            type: "handle_late_delivery",
            repairId: affectedRepair.id,
            resolution: garage.policy.lateDeliveryStrategy,
          },
          rationale: `Battery delivery is late and stock is 0; applying policy "${garage.policy.lateDeliveryStrategy}" to ${affectedRepair.customerName}.`,
          latencyMs: 2,
        });
      }
    }

    return decisions;
  }
}

export class ScriptedSupplierAgent implements BusinessAgent {
  readonly id = "scripted-supplier";

  decide(state: WorldState): AgentDecision[] {
    const decisions: AgentDecision[] = [];
    for (const order of state.orders) {
      const unassignedLate = order.status === "late" && !state.jobs.some((j) => j.orderId === order.id);
      if (order.status === "ordered" || unassignedLate) {
        decisions.push({
          action: {
            type: "post_delivery_job",
            orderId: order.id,
            payout: state.garage.policy.deliveryPayout,
          },
          rationale: `Order ${order.id} confirmed; posting pickup job for $${state.garage.policy.deliveryPayout}.`,
          latencyMs: 1,
        });
      }
    }
    return decisions;
  }
}

export function runAgentTurn(kernel: CityKernel, agents: BusinessAgent[]): void {
  for (const agent of agents) {
    const decisions = agent.decide(kernel.getState());
    for (const decision of decisions) {
      kernel.applyAction(agent.id, decision.action, {
        rationale: decision.rationale,
        latencyMs: decision.latencyMs,
      });
    }
  }
}
