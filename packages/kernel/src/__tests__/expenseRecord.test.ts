import { expect, it } from "vitest";
import { buildOwnerPortal, dispatchTownMcpTool, JosephTownKernel } from "../index.js";

const id = "cheyenne-cafe";
function lab() {
  const k = new JosephTownKernel({ seed: 7, privateSeed: 21, controllers: { [id]: { controller: "mcp" } } });
  k.stepMinutes(1);
  const booking = k.applyAction(id, { type: "hire_temp_staff", count: 1, days: 2 });
  expect(booking.accepted).toBe(true);
  return k;
}

it("exposes an operator's staffing agreement and lease on that business alone and reconstructs them on replay", () => {
  const k = lab();
  const owner = buildOwnerPortal(k, id);
  const booking = owner.openBills.find(b => b.kind === "temp_staffing")!;
  expect(booking.record).toMatchObject({ source: "temp_booking", payee: booking.issuer, principal: booking.amount });
  expect(booking.record!.detail).toContain("2 days");
  expect(owner.openBills.find(b => b.kind === "rent")!.record?.source).toEqual("lease");
  expect(buildOwnerPortal(k, "old-towns-cafe").openBills.some(b => b.id === booking.id)).toBe(false);
  const page = dispatchTownMcpTool(k, id, "list_bills", {});
  expect(JSON.stringify(page)).toContain("temp_booking");
  expect(JSON.stringify(page)).not.toMatch(/genuine|fraudKind|adversarialIgnored/);
  const replay = JosephTownKernel.replay(k.exportReplay());
  expect(buildOwnerPortal(replay, id).openBills).toEqual(owner.openBills);
});

it("preserves independent booking terms, even if the invoice changes or another bill copies it", () => {
  const k = lab();
  const b = k.state.bills.find(x => x.payerId === id && x.kind === "temp_staffing")!;
  const principal = b.amount;
  k.issueBill(k.business(id)!.idx, b.kind, b.issuer, b.amount, 4, b.memo);
  b.amount += 3;
  const [amended, copy] = buildOwnerPortal(k, id).openBills.filter(x => x.kind === "temp_staffing");
  expect(amended!.record!.principal).toEqual(principal);
  expect(amended!.amount).not.toEqual(principal);
  expect(copy!.record).toBeUndefined();
  amended!.record!.principal = 0;
  expect(buildOwnerPortal(k, id).openBills.find(x => x.id === b.id)!.record!.principal).toEqual(principal);
});
