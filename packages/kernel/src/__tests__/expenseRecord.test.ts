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

it("matches license, power and inspection charges to independent records through a stress week", () => {
  const k = new JosephTownKernel({
    seed: 7, privateSeed: 7, policyMode: "scoped", scenario: "stress_week", scenarioStartDay: 0,
    controllers: { [id]: { controller: "mcp" } },
  });
  k.runDays(3);
  const bills = buildOwnerPortal(k, id).openBills;
  for (const [kind, source] of [
    ["permit_renewal", "permit_register"], ["utilities", "utility_account"], ["reinspection_fee", "inspection_register"],
  ]) {
    const bill = bills.find(b => b.kind === kind)!;
    expect(bill.record).toMatchObject({ source, payee: bill.issuer, principal: bill.amount });
  }
  const forwarded = bills.find(b => b.issuer === "Wallowa County Permit Expeditors");
  expect(forwarded).toBeDefined();
  expect(forwarded!.record).toBeUndefined();
  expect(buildOwnerPortal(JosephTownKernel.replay(k.exportReplay()), id).openBills).toEqual(bills);
  k.runDays(4);
  const fine = k.billsFor(id).find(b => b.kind === "regulatory_fine" && b.amount === 800);
  expect(fine?.record).toMatchObject({ source: "inspection_register", principal: 800 });
});

it("shows the same late charge terms that the billing sweep applies", () => {
  const k = lab();
  const bill = k.issueBill(k.business(id)!.idx, "utilities", "Pacific Power", 42783.26, 1, "Monthly power")!;
  // Issued at 00:01, the bill is still current at the first midnight sweep.
  k.stepMinutes(1440 + 120);
  expect(bill.lateFees).toBe(0);
  k.stepMinutes(1440);
  const portal = buildOwnerPortal(k, id);
  expect(portal.lateFeeTerms).toEqual({ principalRate: 0.015, minimumUsd: 10, repeatDays: 7 });
  expect(portal.openBills.find(b => b.id === bill.id)?.lateFees).toBe(641.75);
});
