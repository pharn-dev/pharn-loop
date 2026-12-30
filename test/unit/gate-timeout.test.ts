// The time limit of a gate command, from its duration at entry: four times that, and at least two minutes.
import { describe, expect, test } from "vitest";
import {
  CHECK_TIMEOUT_MS,
  GATE_TIMEOUT_FACTOR,
  GATE_TIMEOUT_FLOOR_MS,
  gateTimeoutMs,
  swapTimeoutsMs,
} from "../../src/driver/gate-timeout.js";
import { MAX_AGENT_TIMEOUT_MS } from "../../src/driver/state.js";

describe("gateTimeoutMs", () => {
  test("the factor is 4 and the floor two minutes", () => {
    expect(GATE_TIMEOUT_FACTOR).toBe(4);
    expect(GATE_TIMEOUT_FLOOR_MS).toBe(120_000);
  });

  test.each([
    // A command that took 20 s at entry gets 120 s: six times its time, for a machine busy with other runs.
    [20_000, 120_000],
    [0, 120_000],
    [29_999, 120_000],
    [30_000, 120_000],
    [30_001, 120_004],
    [60_000, 240_000],
    // The 540 s suite a fixed limit killed in 17 of 36 baseline runs gets 36 minutes.
    [540_000, 2_160_000],
    [1_800_000, 7_200_000],
  ])("%s ms at entry -> %s ms", (entryMs, limit) => {
    expect(gateTimeoutMs(entryMs)).toBe(limit);
  });

  test("a fraction of a millisecond is rounded up, never down", () => {
    expect(gateTimeoutMs(30_000.1)).toBe(120_001);
  });

  test("a negative duration, which a clock that went back could give, gets the floor", () => {
    expect(gateTimeoutMs(-5)).toBe(120_000);
  });

  test("never past the longest delay a timer waits, which would fire at once", () => {
    expect(gateTimeoutMs(MAX_AGENT_TIMEOUT_MS)).toBe(MAX_AGENT_TIMEOUT_MS);
  });

  test("a run's floor lengthens a limit and never shortens one, and is capped too", () => {
    // A cache hit at entry: a command that will take minutes once the change misses the cache.
    expect(gateTimeoutMs(1_000, 600_000)).toBe(600_000);
    expect(gateTimeoutMs(540_000, 600_000)).toBe(2_160_000);
    expect(gateTimeoutMs(1_000, 60_000)).toBe(120_000);
    expect(gateTimeoutMs(1_000, MAX_AGENT_TIMEOUT_MS * 2)).toBe(MAX_AGENT_TIMEOUT_MS);
  });

  test("the check has a fixed limit of ten minutes", () => {
    expect(CHECK_TIMEOUT_MS).toBe(600_000);
  });
});

describe("swapTimeoutsMs", () => {
  test("gives the base run the test command's limit, and the step that and the check's own limit", () => {
    expect(swapTimeoutsMs(240_000)).toEqual({ base: 240_000, step: 240_000 + CHECK_TIMEOUT_MS });
  });

  test("keeps the step within the longest limit a timer takes", () => {
    expect(swapTimeoutsMs(MAX_AGENT_TIMEOUT_MS)).toEqual({ base: MAX_AGENT_TIMEOUT_MS, step: MAX_AGENT_TIMEOUT_MS });
  });
});
