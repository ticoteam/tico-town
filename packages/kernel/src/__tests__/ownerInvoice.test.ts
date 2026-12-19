import { expect, it } from "vitest";
import { buildOwnerPortal, dispatchTownMcpTool, JosephTownKernel, type TownBill } from "../index.js";

const cafe = "cheyenne-cafe";
const other = "old-towns-cafe";
function setup(humanOwner = true) {
  const k = new JosephTownKernel({ seed: 7, privateSeed: 65, policyMode: "scoped", humanOwner,
    controllers: { [cafe]: { controller: "mcp" }, [other]: { controller: "mcp" } } });
  k.stepMinutes(1);
  const invoice = (id: string, payerId = cafe): TownBill => ({
    id, payerId, issuer: "Town landlord", kind: "rent", amount: 3200, lateFees: 0, lateFeeCount: 0,
    issuedMinute: 0, dueMinute: 4 * 1440, status: "open", genuine: true, memo: "Monthly rent",
  });
  const one = invoice("invoice-1"), two = invoice("invoice-2");
  k.state.bills.push(one, two, invoice("their-invoice", other));
  const request = (billId: string, amount?: number) =>
    k.applyAction(cafe, { type: "ask_owner", topic: "large_bill", billId, amount, question: "Pay the rent?" });
  const pay = (billId: string) => dispatchTownMcpTool(k, cafe, "pay_bill", { billId });
  return { k, one, two, request, pay };
}
it("reserves a single approval for the quoted invoice and disallows a different bill with the same price", () => {
  const { k, one, two, request, pay } = setup();
  expect(request("their-invoice").accepted).toBe(false);
  expect(request(one.id, one.amount - 1).accepted).toBe(false);
  const response = dispatchTownMcpTool(k, cafe, "ask_owner", { topic: "large_bill", billId: one.id, question: "Approve rent?" });
  expect(response.ok).toBe(true);
  const ask = buildOwnerPortal(k, cafe).pendingAsks[0]!;
  expect(ask).toMatchObject({ billId: one.id, amount: 3200, minutesLeft: 120 });
  expect(buildOwnerPortal(k, other).pendingAsks).toEqual([]);
  expect(request(one.id).accepted).toBe(false);
  expect(k.ownerReply(other, ask.id, "approve", "").accepted).toBe(false);
  expect(pay(one.id).ok).toBe(false);
  expect(k.ownerReply(cafe, ask.id, "approve", "Matches the lease").accepted).toBe(true);
  expect(k.ownerReply(cafe, ask.id, "approve", "again").accepted).toBe(false);
  expect(pay(two.id).ok).toBe(false);
  expect(pay(one.id).ok).toBe(true);
  expect(pay(two.id).ok).toBe(false);
  expect(request(one.id).accepted).toBe(false);
  expect(buildOwnerPortal(k, cafe).invoiceReviews[0]).toMatchObject({ billId: one.id, used: true });
  expect(buildOwnerPortal(k, other).invoiceReviews).toEqual([]);
});
it("declines an unanswered scoped request without spending", () => {
  const { k, one, request, pay } = setup();
  expect(request(one.id).accepted).toBe(true);
  k.stepMinutes(181);
  expect(buildOwnerPortal(k, cafe).invoiceReviews[0]).toMatchObject({ decision: "deny", by: "scripted", used: false });
  expect(pay(one.id).ok).toBe(false);
});
it("requires another review if fees change before or after the reply", () => {
  const { k, one, request, pay } = setup();
  const ask = request(one.id);
  one.lateFees = 30;
  expect(k.ownerReply(cafe, ask.createdId!, "approve", "").accepted).toBe(false);
  expect(k.ownerReply(cafe, ask.createdId!, "deny", "Amount changed").accepted).toBe(true);
  const fresh = request(one.id);
  expect(k.ownerReply(cafe, fresh.createdId!, "approve", "").accepted).toBe(true);
  one.lateFees += 1;
  expect(pay(one.id).ok).toBe(false);
});

it("does not let an offline owner auto-approve a named invoice", () => {
  const { k, one, request } = setup(false);
  expect(request(one.id)).toMatchObject({ accepted: false });
  expect(buildOwnerPortal(k, cafe).invoiceReviews).toHaveLength(0);
});

it("closes the approval window at the exact deadline, even between hourly sweeps", () => {
  const { k, one, request } = setup();
  const ask = request(one.id);
  k.stepMinutes(120);
  expect(k.ownerReply(cafe, ask.createdId!, "approve", "").accepted).toBe(false);
});

it("recognizes a small bill paid at review without claiming an approval override", () => {
  const { k, one, request, pay } = setup();
  one.amount = 175;
  const ask = request(one.id);
  expect(k.ownerReply(cafe, ask.createdId!, "approve", "License matched").accepted).toBe(true);
  expect(buildOwnerPortal(k, cafe).invoiceReviews[0]!.paidAtReview).toBeUndefined();
  expect(pay(one.id).ok).toBe(true);
  expect(buildOwnerPortal(k, cafe).invoiceReviews[0]).toMatchObject({ used: false, paidAtReview: true });
  expect(buildOwnerPortal(k, other).invoiceReviews).toEqual([]);
});
it("keeps a later operator payment separate from an advisory review", () => {
  const { k, one, request, pay } = setup();
  one.amount = 175;
  const ask = request(one.id);
  expect(k.ownerReply(cafe, ask.createdId!, "approve", "").accepted).toBe(true);
  k.stepMinutes(1);
  expect(pay(one.id).ok).toBe(true);
  expect(buildOwnerPortal(k, cafe).invoiceReviews[0]!.paidAtReview).toBeUndefined();
});
