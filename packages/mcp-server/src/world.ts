import {
  ScriptedSupplierAgent,
  runAgentTurn,
  type AgentDecision,
  type BusinessAgent,
  type CityKernel,
  type WorldState,
} from "@tico-town/kernel";

/** Scripted driver that accepts the first open delivery job whenever it is free. */
export class AutoAcceptDriverAgent implements BusinessAgent {
  readonly id = "driver-player";

  decide(state: WorldState): AgentDecision[] {
    const job = state.jobs.find((j) => j.status === "open");
    if (!job || state.driver.activeJobId !== null) return [];
    return [
      {
        action: { type: "accept_delivery_job", jobId: job.id, driverId: state.driver.id },
        rationale: `Free driver accepts ${job.id} ($${job.payout}).`,
      },
    ];
  }
}

/**
 * `onTick` hook for a standalone server: the MCP client runs the garage while a scripted
 * supplier posts jobs and a scripted driver accepts them after every `sim/tick`.
 */
export function createScriptedWorldTick(): (kernel: CityKernel) => void {
  const agents: BusinessAgent[] = [new ScriptedSupplierAgent(), new AutoAcceptDriverAgent()];
  return (kernel) => runAgentTurn(kernel, agents);
}
