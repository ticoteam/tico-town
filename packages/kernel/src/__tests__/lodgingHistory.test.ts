import { expect, it } from "vitest";
import { buildOwnerPortal, JosephTownKernel } from "../index.js";

it("reports the last seven completed nights independent of new arrivals and reconstructs them on replay", () => {
  const k = new JosephTownKernel({ seed: 43, privateSeed: 481 });
  const inn = k.state.businesses.find(b => b.rooms > 0)!;
  const shop = k.state.businesses.find(b => !b.rooms)!;
  expect(k.lodgingHistory(inn.idx)).toBeUndefined();
  expect(buildOwnerPortal(k, shop.id).rooms).toBeUndefined();
  const history: number[] = [];
  for (let n = 0; n < 9; n++) {
    k.stepMinutes(1439);
    history.push(inn.roomsBooked);
    k.stepMinutes(1);
  }
  const expected = history.slice(-7);
  const stats = {
    nights: 7,
    occupiedRoomNights: expected.reduce((a, b) => a + b, 0),
    capacityRoomNights: inn.rooms * 7,
    bookedLastNight: expected[6],
    fullNights: expected.filter(n => n >= inn.rooms).length,
  };
  const replay = JosephTownKernel.replay(k.exportReplay());
  expect(replay.lodgingHistory(inn.idx)).toEqual(stats);
  expect(buildOwnerPortal(k, inn.id).rooms?.recent).toEqual(stats);
  k.stepMinutes(120);
  expect(k.lodgingHistory(inn.idx)).toEqual(stats);
});
