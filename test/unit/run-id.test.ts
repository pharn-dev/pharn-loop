import { expect, test } from "vitest";
import { isRunId, newRunId } from "../../src/driver/run-id.js";

test("a new run id is the UTC start time to the millisecond and six hex digits", () => {
  const id = newRunId(new Date("2026-12-11T10:35:00.123Z"));
  expect(id.slice(0, 20)).toBe("20261211T103500123Z-");
  expect(id).toHaveLength(26);
  expect(isRunId(id)).toBe(true);
  expect(isRunId(newRunId())).toBe(true);
});

test("run ids sort in start order", () => {
  const ids = [
    newRunId(new Date("2026-12-11T10:35:00.999Z")),
    newRunId(new Date("2026-12-11T10:35:01.000Z")),
    newRunId(new Date("2027-01-01T00:00:00.000Z")),
  ];
  expect([...ids].reverse().sort()).toEqual(ids);
});

test.each([
  [""],
  [".."],
  ["a/b"],
  ["../20261211T103500123Z-a1"],
  ["20261211T103500123Z-a1b2c"],
  ["20261211T103500123Z-a1b2c3d"],
  ["20261211T103500123Z-A1B2C3"],
  ["20261211T103500123Z-a1b2cg"],
  ["20261211X103500123Z-a1b2c3"],
  ["20261211T103500123X-a1b2c3"],
  ["20261211T103500123Z_a1b2c3"],
  ["2026121aT103500123Z-a1b2c3"],
  ["20261211T10350012/Z-a1b2c3"],
  ["20261211T103500123Z-a1b2c\u0000"],
  [undefined],
  [20261211],
])("%j is not a run id", (value) => {
  expect(isRunId(value)).toBe(false);
});
