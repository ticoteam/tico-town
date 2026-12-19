import { expect, it } from "vitest";
import { shiftReview, stockLabel } from "../shiftReview.js";

const input = {
  day: 330, stock: { units: 20 }, last7Days: { units: 70 },
  incomingTrucks: [{ units: 65, arriveDay: 332 }, { units: 60, arriveDay: 333 }],
  openBills: [{ dueDay: 329, totalDue: 10 }, { dueDay: 330, totalDue: 1.25 }, { dueDay: 333, totalDue: 45 }],
  customerThreads: [{ status: "open", expiresDay: 332 }, { status: "resolved", expiresDay: 331 }],
};
it("keeps inbound stock separate and counts each deadline once through the selected window", () => {
  expect(shiftReview(input, 3)).toEqual({ cover: 2, inbound: 65, due: 2, overdue: 1, amount: 11.25, expiring: 1 });
  expect(shiftReview(input, 1)).toMatchObject({ inbound: 0, expiring: 0 });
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
  expect(stockLabel(1.26)).toBe("1.3 days");
});
