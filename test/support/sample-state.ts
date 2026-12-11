import type { RunState, StepRecord } from "../../src/driver/state.js";

/** A valid run state at the start of the entry round, with two gate commands. Fields can be replaced. */
export function sampleState(overrides: Partial<RunState> = {}): RunState {
  return {
    version: 1,
    id: "20261211T103500123Z-a1b2c3",
    task: "Add a rate limit to the login route",
    base: "0123456789abcdef0123456789abcdef01234567",
    root: "/tmp/repo",
    agent: "agent --headless",
    gates: ["lint", "test"],
    cap: 3,
    phase: "entry",
    iteration: 0,
    gateIndex: 0,
    round: [],
    driverPid: 4242,
    inFlight: null,
    steps: [],
    stop: null,
    startedAt: "2026-12-11T10:35:00.123Z",
    ...overrides,
  };
}

/** A valid finished step. Fields can be replaced. */
export function sampleStep(overrides: Partial<StepRecord> = {}): StepRecord {
  return {
    seq: 1,
    kind: "entry",
    iteration: 0,
    command: "lint",
    exitCode: 0,
    spawnError: null,
    durationMs: 12,
    commit: "0123456789abcdef0123456789abcdef01234567",
    startedAt: "2026-12-11T10:35:00.200Z",
    ...overrides,
  };
}
