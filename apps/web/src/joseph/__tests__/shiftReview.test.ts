import { expect, it } from "vitest";
import { billWarning, shiftReview, stockLabel } from "../shiftReview.js";

const input = {
  day: 330, stock: { units: 20 }, last7Days: { units: 70 },
  incomingTrucks: [{ units: 65, arriveDay: 332 }, { units: 60, arriveDay: 333 }],
  openBills: [{ dueDay: 329, totalDue: 10 }, { dueDay: 330, totalDue: 1.25 }, { dueDay: 333, totalDue: 45 }],
  customerThreads: [{ status: "open", expiresDay: 332 }, { status: "resolved", expiresDay: 331 }],
};
it("keeps inbound stock separate and counts each deadline once through the selected window", () => {
  expect(shiftReview(input, 3)).toEqual({ cover: 2, inbound: 65, due: 2, overdue: 1, approvals: 0, amount: 11.25, expiring: 1 });
  expect(shiftReview(input, 1)).toMatchObject({ inbound: 0, expiring: 0 });
  expect(shiftReview(input, 2)).toMatchObject({ inbound: 0, expiring: 1 });
  expect(shiftReview(input, 7)).toMatchObject({ inbound: 125, amount: 56.25 });
});
it("uses completed days during startup and leaves unknown coverage blank", () => {
  expect(shiftReview({ ...input, stock: null }, 7).cover).toBeNull();
  expect(shiftReview({ ...input, day: 0 }, 7).cover).toBeNull();
  expect(shiftReview({ ...input, day: 2, last7Days: { units: 20 } }, 3).cover).toBe(2);
  expect(shiftReview({ ...input, last7Days: { units: 0 } }, 3).cover).toBeNull();
});

it("distinguishes depleted stock from part of a day", () => {
  expect(stockLabel(null)).toBe("No sales history");
  expect(stockLabel(0)).toBe("Out of stock");
  expect(stockLabel(0.02)).toBe("<0.1 day");
  expect(stockLabel(1)).toBe("1.0 day");
  expect(stockLabel(1.26)).toBe("1.3 days");
});

it("warns before a scheduled review crosses the suspension threshold", () => {
  const bills = [
    { dueDay: 330, totalDue: 100, status: "overdue", requiresOwnerApproval: true },
    { dueDay: 329, totalDue: 80 },
    { dueDay: 332, totalDue: 15 },
  ];
  const review = shiftReview({ ...input, openBills: bills }, 3);
  expect(review).toMatchObject({ due: 3, overdue: 2, approvals: 1 });
  expect(billWarning(review)).toContain("One more late bill");
  expect(billWarning(review)).toContain("owner approval");
  expect(billWarning({ ...review, overdue: 3 })).toBe("Suspension threshold reached · 1 needs owner approval");
  expect(billWarning(shiftReview(input, 1))).toBe("");
});

it("estimates demand even after a week with no sales and keeps waste separate", () => {
  const last7Days = { units: 0, stockoutUnits: 140, spoiledUnits: 40 };
  expect(shiftReview({ ...input, last7Days }, 7).cover).toEqual(1);
  expect(shiftReview({ ...input, last7Days, stock: { units: 0 } }, 7).cover).toEqual(0);
  expect(shiftReview({ ...input, last7Days: { units: 35, stockoutUnits: 35 } }, 7).cover).toEqual(2);
});
