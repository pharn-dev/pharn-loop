import { type RunState, STATE_VERSION, type StepRecord } from "../../src/driver/state.js";

/** A valid run state at the start of the entry round, with two gate commands. Fields can be replaced. */
export function sampleState(overrides: Partial<RunState> = {}): RunState {
  return {
    version: STATE_VERSION,
    id: "20261211T103500123Z-a1b2c3",
    task: "Add a rate limit to the login route",
    criteria: [],
    base: "0123456789abcdef0123456789abcdef01234567",
    baseTree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    root: "/tmp/worktrees/repo-0123abcd/20261211T103500123Z-a1b2c3",
    branch: "pharn-loop/add-a-rate-limit-to-the-login-a1b2c3",
    setup: null,
    adapter: "command",
    agent: "agent --headless",
    model: null,
    replies: true,
    agentTimeoutMs: 3_600_000,
    gates: ["lint", "test"],
    gatePath: [],
    coverage: "coverage/lcov.info",
    watch: { scripts: [], files: [] },
    junit: [],
    checker: {
      version: "0.14.0",
      command:
        "pharn-gate@0.14.0 check --base 0123456789abcdef0123456789abcdef01234567 --format json --coverage coverage/lcov.info",
    },
    entryTimeoutMs: 1_800_000,
    gateFloorMs: 120_000,
    gateTimeoutsMs: null,
    cap: 3,
    phase: "entry",
    iteration: 0,
    gateIndex: 0,
    round: [],
    driverPid: 4242,
    driverStart: null,
    inFlight: null,
    steps: [],
    stop: null,
    squash: null,
    answers: null,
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
    timeoutMs: 1_800_000,
    exitCode: 0,
    spawnError: null,
    interrupted: false,
    durationMs: 12,
    commit: "0123456789abcdef0123456789abcdef01234567",
    tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    startedAt: "2026-12-11T10:35:00.200Z",
    timedOut: false,
    usage: null,
    finalMessage: null,
    transcript: null,
    report: null,
    coverageMissing: false,
    noChange: false,
    output: null,
    fixes: null,
    needsPerson: null,
    questions: null,
    gateChanges: null,
    ...overrides,
  };
}
