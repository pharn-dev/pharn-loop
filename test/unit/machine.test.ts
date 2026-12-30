// Every edge of the state machine as a pure transition. The same edges run against real processes in
// test/driver/transitions.test.ts.
import { describe, expect, test } from "vitest";
import { mayStillJudge } from "../../src/driver/driver.js";
import { CHECK_TIMEOUT_MS } from "../../src/driver/gate-timeout.js";
import {
  cannotStart,
  currentStep,
  duration,
  holdsBaseTree,
  MAX_NAMED_CHANGES,
  newlyUnrecorded,
  next,
  type StepOutcome,
  startsRound,
  stepName,
  submodulesLine,
  treeBeforeTurns,
  unrecordedLine,
  withAnswers,
} from "../../src/driver/machine.js";
import type { RunState, SwapSummary } from "../../src/driver/state.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

/** A step that ended on its own, with `exitCode`, after `durationMs`. */
function ended(exitCode: number | null, durationMs = 1_000): StepOutcome {
  return {
    exitCode,
    timedOut: false,
    durationMs,
    coverageMissing: false,
    coverageStale: false,
    noChange: false,
    needsPerson: null,
    holdsBaseTree: false,
    asked: false,
    tests: null,
    untestable: false,
    nonTests: [],
    gateChanges: [],
    settingChanges: [],
    earlierRefs: [],
    changedFiles: [],
    writtenFiles: [],
    headMoved: null,
    offHistory: null,
    unrecordedSubmodules: [],
    notCheckedOut: [],
    swap: null,
    off: null,
    why: null,
  };
}

/** A step killed at its time limit: a signal's exit code, unless given. */
function killed(exitCode = 143): StepOutcome {
  return {
    exitCode,
    timedOut: true,
    durationMs: 1_800_000,
    coverageMissing: false,
    coverageStale: false,
    noChange: false,
    needsPerson: null,
    holdsBaseTree: false,
    asked: false,
    tests: null,
    untestable: false,
    nonTests: [],
    gateChanges: [],
    settingChanges: [],
    earlierRefs: [],
    changedFiles: [],
    writtenFiles: [],
    headMoved: null,
    offHistory: null,
    unrecordedSubmodules: [],
    notCheckedOut: [],
    swap: null,
    off: null,
    why: null,
  };
}

/** A check that exited 1 only because there was no change to measure. */
const NO_CHANGE: StepOutcome = {
  exitCode: 1,
  timedOut: false,
  durationMs: 1_000,
  coverageMissing: false,
  coverageStale: false,
  noChange: true,
  needsPerson: null,
  holdsBaseTree: false,
  asked: false,
  tests: null,
  untestable: false,
  nonTests: [],
  gateChanges: [],
  settingChanges: [],
  earlierRefs: [],
  changedFiles: [],
  writtenFiles: [],
  headMoved: null,
  offHistory: null,
  unrecordedSubmodules: [],
  notCheckedOut: [],
  swap: null,
  off: null,
  why: null,
};

/** A check that did not start, because the gate commands left no coverage report. */
const NO_REPORT: StepOutcome = {
  exitCode: null,
  timedOut: false,
  durationMs: 0,
  coverageMissing: true,
  coverageStale: false,
  noChange: false,
  needsPerson: null,
  holdsBaseTree: false,
  asked: false,
  tests: null,
  untestable: false,
  nonTests: [],
  gateChanges: [],
  settingChanges: [],
  earlierRefs: [],
  changedFiles: [],
  writtenFiles: [],
  headMoved: null,
  offHistory: null,
  unrecordedSubmodules: [],
  notCheckedOut: [],
  swap: null,
  off: null,
  why: null,
};

/** A check that did not start, because the coverage report holds no record of lines the run added. */
const STALE_REPORT: StepOutcome = { ...NO_REPORT, coverageMissing: false, coverageStale: true };

/** Applies the outcomes in order, from `state`; a number or null is a step that ended with that exit code. */
function play(state: RunState, ...outcomes: (number | null | StepOutcome)[]): RunState {
  return outcomes.reduce<RunState>(
    (current, outcome) => next(current, typeof outcome === "object" && outcome !== null ? outcome : ended(outcome)),
    state,
  );
}

const CHECK = sampleState().checker.command;
/** The limits a green entry round measured for the sample's two gate commands. */
const MEASURED = [120_000, 240_000];

describe("setup", () => {
  const settingUp = sampleState({ phase: "setup", setup: "pnpm install --frozen-lockfile" });

  test("S1: a setup command that exits 0 starts the entry round at its first command, under the entry limit", () => {
    const state = next(settingUp, ended(0));
    expect(state).toMatchObject({ phase: "entry", iteration: 0, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({ kind: "entry", iteration: 0, command: "lint", timeoutMs: 1_800_000 });
  });

  test.each([[1], [126], [127], [null]])(
    "S2: a setup command that ends with %s stops the run blocked at entry",
    (code) => {
      expect(next(settingUp, ended(code)).stop).toEqual({
        stop: "blocked-at-entry",
        cause: "setup-failed",
        step: 'setup "pnpm install --frozen-lockfile"',
      });
    },
  );

  test("the setup step runs the setup command, at iteration 0, with no time limit", () => {
    expect(currentStep(settingUp)).toEqual({
      kind: "setup",
      iteration: 0,
      command: "pnpm install --frozen-lockfile",
      timeoutMs: null,
    });
  });

  test("a state in the setup phase with no setup command is refused", () => {
    expect(() => currentStep(sampleState({ phase: "setup" }))).toThrow("has no setup command");
  });
});

describe("the setup command of a later round (S1, S4 to S7)", () => {
  const entrySetup = (durationMs: number) => sampleStep({ seq: 1, kind: "setup", command: "pnpm install", durationMs });
  const later = sampleState({
    phase: "setup",
    setup: "pnpm install",
    iteration: 2,
    cap: 3,
    gateTimeoutsMs: MEASURED,
    steps: [entrySetup(40_000)],
  });
  const at = 'setup "pnpm install" (iteration 2)';

  test("a build or fix turn goes to the setup command when the run has one, and to the gate when it has none", () => {
    for (const phase of ["build", "fix"] as const) {
      const turn = sampleState({ phase, iteration: 2, gateTimeoutsMs: MEASURED });
      expect(next({ ...turn, setup: "pnpm install" }, ended(0))).toMatchObject({ phase: "setup", iteration: 2 });
      expect(next(turn, ended(0))).toMatchObject({ phase: "gate", iteration: 2, gateIndex: 0 });
    }
  });

  test.each([
    [40_000, 160_000],
    [1_000, 120_000],
  ])("that took %i ms at entry has a limit of %i ms", (took, timeoutMs) => {
    expect(currentStep({ ...later, steps: [entrySetup(took)] })).toEqual({
      kind: "setup",
      iteration: 2,
      command: "pnpm install",
      timeoutMs,
    });
  });

  test("S1: exits 0 and starts the gate at its first command", () => {
    expect(next(later, ended(0))).toMatchObject({ phase: "gate", iteration: 2, gateIndex: 0, round: [], stop: null });
  });

  test("S4: one that cannot be spawned stops the run terminal", () => {
    expect(next(later, ended(null)).stop).toEqual({ stop: "terminal", cause: "gate-error", step: at });
  });

  test("S5 and S6: one that changed the gate's definition, or moved HEAD, stops the run for a person, whatever its exit code", () => {
    for (const code of [0, 1]) {
      expect(next(later, { ...ended(code), gateChanges: ['file "tsconfig.json"'] }).stop).toEqual({
        stop: "needs-person",
        cause: "gate-command-changed",
        step: `${at}: file "tsconfig.json" changed from the base`,
      });
      const headMoved = { from: "1".repeat(40), to: "2".repeat(40) };
      expect(next(later, { ...ended(code), headMoved }).stop).toEqual({
        stop: "needs-person",
        cause: "gate-changed-files",
        step: `${at}: HEAD moved from 1111111 to 2222222`,
      });
    }
  });

  test.each([
    ["exits 1", ended(1), "exited 1"],
    ["is not found", ended(127), "exited 127"],
    ["is killed at its limit", { ...ended(143), timedOut: true }, "killed at its limit of 2m40s"],
    ["changed a file", { ...ended(0), changedFiles: ["deps.lock"] }, '"deps.lock" changed by the command'],
    [
      "no longer checks a submodule out",
      { ...ended(0), notCheckedOut: ["lib"] },
      `the submodule "lib" is not checked out at the commit the run's commits record for it`,
    ],
    [
      "leaves a submodule with other files than its commit's",
      { ...ended(0), unrecordedSubmodules: ["lib"] },
      `the submodule "lib" holds files the run's commits do not record`,
    ],
  ])("S7: one that %s is red: a fix turn below the cap, the cap at it", (_name, outcome, how) => {
    expect(next(later, outcome)).toMatchObject({ phase: "fix", iteration: 3, stop: null });
    const stop = next({ ...later, cap: 2 }, outcome).stop;
    expect(stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
    expect(stop?.step).toBe(/^("|the )/.test(how) ? `${at}: ${how}` : `${at} ${how}`);
  });
});

describe("startsRound", () => {
  const step = (kind: "setup" | "entry" | "gate" | "check" | "fix", iteration: number) =>
    ({ kind, iteration, command: "c", timeoutMs: 1 }) as const;

  test("is true for the setup command after a turn, and for the first gate command of a run with none", () => {
    const run = { setup: "pnpm install", gateIndex: 0 };
    expect(startsRound(run, step("setup", 1))).toBe(true);
    expect(startsRound(run, step("gate", 1))).toBe(false);
    expect(startsRound({ ...run, setup: null }, step("gate", 1))).toBe(true);
    expect(startsRound({ setup: null, gateIndex: 1 }, step("gate", 1))).toBe(false);
  });

  test("is false at entry, and for a turn or the check", () => {
    for (const setup of ["pnpm install", null]) {
      for (const other of [step("setup", 0), step("entry", 0), step("check", 1), step("fix", 2)]) {
        expect(startsRound({ setup, gateIndex: 0 }, other)).toBe(false);
      }
    }
  });
});

describe("entry", () => {
  test("E1: a finished command that is not the last moves to the next command of the round", () => {
    const state = next(sampleState(), ended(1, 5));
    expect(state).toMatchObject({
      phase: "entry",
      gateIndex: 1,
      round: [{ exitCode: 1, timedOut: false, durationMs: 5 }],
      stop: null,
    });
    expect(currentStep(state)).toEqual({ kind: "entry", iteration: 0, command: "test", timeoutMs: 1_800_000 });
  });

  test("E2: a green entry round runs the check on the base, with each command's limit taken from its duration", () => {
    const state = play(sampleState(), ended(0, 20_000), ended(0, 60_000));
    expect(state).toMatchObject({ phase: "check", iteration: 0, gateIndex: 0, round: [], stop: null });
    expect(state.gateTimeoutsMs).toEqual([120_000, 240_000]);
    expect(currentStep(state)).toEqual({ kind: "check", iteration: 0, command: CHECK, timeoutMs: CHECK_TIMEOUT_MS });
  });

  test("E2: the run's floor lengthens each measured limit", () => {
    const state = play(sampleState({ gateFloorMs: 300_000 }), ended(0, 20_000), ended(0, 100_000));
    expect(state.gateTimeoutsMs).toEqual([300_000, 400_000]);
  });

  test("E3: a red command on the base stops the run blocked at entry and names every command that is not green", () => {
    const state = play(sampleState({ gates: ["lint", "test", "types"] }), 1, 2, 0);
    expect(state.phase).toBe("stopped");
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-red",
      step: 'entry gate: "lint" exited 1, "test" exited 2',
    });
    expect(state.gateTimeoutsMs).toBeNull();
  });

  test("E3: a command killed at the entry limit ends the round, and a red command before it still makes it red", () => {
    const state = play(sampleState({ gates: ["lint", "test", "types"] }), 1, killed());
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-red",
      step: 'entry gate: "lint" exited 1, "test" unmeasured: killed at its limit of 30m0s',
    });
  });

  test("E3u: the commands after one killed at the entry limit do not run", () => {
    const state = next(sampleState({ gates: ["lint", "test", "types"] }), killed());
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-unmeasured",
      step: 'entry gate: "lint" unmeasured: killed at its limit of 30m0s',
    });
  });

  test("E3u: a command killed at the entry limit, with none red, stops the run blocked at entry as unmeasured", () => {
    // Its exit code, here 0, does not matter: a killed command never counts as green.
    const state = play(sampleState(), 0, killed(0));
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-unmeasured",
      step: 'entry gate: "test" unmeasured: killed at its limit of 30m0s',
    });
  });

  test.each([[126], [127], [null]])("E4: exit %s at entry is a gate error, the round stops at once", (code) => {
    const state = next(sampleState(), ended(code));
    expect(state.stop).toEqual({ stop: "terminal", cause: "gate-error", step: 'entry gate "lint"' });
  });
});

describe("the check at entry", () => {
  const atEntry = sampleState({ phase: "check", iteration: 0, gateTimeoutsMs: MEASURED });

  test("C0: a check that exits 0 on the base starts the build turn, iteration 1", () => {
    const state = next(atEntry, ended(0));
    expect(state).toMatchObject({ phase: "build", iteration: 1, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({
      kind: "build",
      iteration: 1,
      command: "agent --headless",
      timeoutMs: 3_600_000,
    });
  });

  test("C0r: a check that exits 1 on the base stops the run blocked at entry: no agent turn can make the base green", () => {
    expect(next(atEntry, ended(1)).stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-red",
      step: `entry check: ${JSON.stringify(CHECK)} exited 1`,
    });
  });

  test("C0: a check that exits 1 on the base only for having no change to measure starts the build turn", () => {
    // A base that sets a coverage threshold: at entry the work tree is the base, so the diff is from the base to itself.
    expect(next(atEntry, NO_CHANGE)).toMatchObject({ phase: "build", iteration: 1, stop: null });
  });

  test("C3: a check killed at its limit on the base stops the run terminal, even with no change to measure", () => {
    expect(next(atEntry, { ...NO_CHANGE, timedOut: true }).stop).toMatchObject({ cause: "check-error" });
  });

  test("C0m: no coverage report on the base stops the run blocked at entry, naming the report", () => {
    expect(next(atEntry, NO_REPORT).stop).toEqual({
      stop: "blocked-at-entry",
      cause: "coverage-missing",
      step: 'entry check: the coverage report "coverage/lcov.info" is missing or empty',
    });
  });

  test.each([
    ["exit 2", ended(2)],
    ["a spawn error", ended(null)],
    ["the time limit", killed(0)],
  ])("C3: a check that ends with %s on the base stops the run terminal", (_name, outcome) => {
    expect(next(atEntry, outcome).stop).toEqual({
      stop: "terminal",
      cause: "check-error",
      step: `entry check ${JSON.stringify(CHECK)}`,
    });
  });
});

describe("agent turns", () => {
  const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const fixing = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: MEASURED });

  test.each([
    ["build", building],
    ["fix", fixing],
  ])(
    "E5: a %s turn that exits 0 starts a gate round at its first command, under its measured limit",
    (_kind, state) => {
      const after = next(state, ended(0));
      expect(after).toMatchObject({ phase: "gate", iteration: state.iteration, gateIndex: 0, round: [], stop: null });
      expect(currentStep(after)).toEqual({
        kind: "gate",
        iteration: state.iteration,
        command: "lint",
        timeoutMs: 120_000,
      });
      expect(currentStep(next(after, ended(0)))).toMatchObject({ command: "test", timeoutMs: 240_000 });
    },
  );

  test.each([[1], [2], [126], [127], [null]])("E6: a build turn that ends with %s stops the run terminal", (code) => {
    expect(next(building, ended(code)).stop).toEqual({
      stop: "terminal",
      cause: "agent-failed",
      step: "build (iteration 1)",
    });
  });

  test.each([[1], [127], [null]])("E7: a fix turn that ends with %s stops the run terminal", (code) => {
    expect(next(fixing, ended(code)).stop).toEqual({
      stop: "terminal",
      cause: "agent-failed",
      step: "fix (iteration 2)",
    });
  });

  /** A turn of an earlier iteration that was killed at its time limit, as the state records it. */
  const timedOutBuild = sampleStep({ seq: 4, kind: "build", iteration: 1, exitCode: 143, timedOut: true });
  // Killed before its process reported an exit code.
  const noCode: StepOutcome = { ...killed(), exitCode: null };

  test.each([
    ["build", building],
    ["fix", fixing],
  ])(
    "E11: the first turn killed at its time limit, a %s turn, goes to the gate, whatever its exit code",
    (_kind, state) => {
      for (const outcome of [killed(0), killed(143), killed(137), noCode]) {
        expect(next(state, outcome)).toMatchObject({
          phase: "gate",
          iteration: state.iteration,
          gateIndex: 0,
          round: [],
          stop: null,
        });
      }
    },
  );

  test.each([
    ["right after the first", { ...fixing, steps: [timedOutBuild] }, "fix (iteration 2)"],
    [
      "with a turn that ended in between",
      { ...fixing, iteration: 3, steps: [timedOutBuild, sampleStep({ seq: 7, kind: "fix", iteration: 2 })] },
      "fix (iteration 3)",
    ],
    [
      "when the first was a fix turn",
      { ...fixing, iteration: 3, steps: [{ ...timedOutBuild, kind: "fix" as const, iteration: 2 }] },
      "fix (iteration 3)",
    ],
  ])("E11: the second turn killed at its time limit stops the run terminal, %s", (_name, state, step) => {
    for (const outcome of [killed(0), killed(143), killed(137), noCode]) {
      expect(next(state, outcome).stop).toEqual({ stop: "terminal", cause: "agent-timeout", step });
    }
  });

  test("E11: a gate command killed at its limit does not count as a timed-out turn", () => {
    const gate = sampleStep({ seq: 5, kind: "gate", iteration: 1, exitCode: 143, timedOut: true });
    expect(next({ ...fixing, steps: [gate] }, killed())).toMatchObject({ phase: "gate", stop: null });
  });

  test("E7: a turn that fails after one that timed out stops the run as failed, not as timed out", () => {
    expect(next({ ...fixing, steps: [timedOutBuild] }, ended(1)).stop?.cause).toBe("agent-failed");
  });

  test("a gate step is never taken for a timed-out turn", () => {
    // A gate command killed at its limit is red (E9), never an agent timeout and never green.
    const gating = sampleState({ phase: "gate", iteration: 1, gates: ["lint"], gateTimeoutsMs: [120_000] });
    expect(next(gating, killed(0))).toMatchObject({ phase: "fix", iteration: 2, stop: null });
  });

  /** `outcome` of a turn after which the run's commits held the base's tree: it left no change. */
  const leftNoChange = (outcome: StepOutcome): StepOutcome => ({ ...outcome, holdsBaseTree: true });

  test.each([
    ["build", building],
    ["fix", fixing],
  ])("E12: a %s turn that left no change is red without the gate: the next fix turn starts", (_kind, state) => {
    for (const outcome of [ended(0), killed(0), killed(143), noCode].map(leftNoChange)) {
      expect(next(state, outcome)).toMatchObject({
        phase: "fix",
        iteration: state.iteration + 1,
        gateIndex: 0,
        round: [],
        stop: null,
      });
    }
  });

  test.each([
    ["build", sampleState({ phase: "build", iteration: 1, cap: 1, gateTimeoutsMs: MEASURED }), "build (iteration 1)"],
    ["fix", { ...fixing, iteration: 3 }, "fix (iteration 3)"],
  ])(
    "E12: a %s turn that left no change at the cap stops the run at the cap, naming the turn",
    (_kind, state, step) => {
      expect(next(state, leftNoChange(ended(0))).stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `${step}: the run's commits hold no change from the base`,
      });
    },
  );

  test("E12 comes after E6, E7 and the second E11: such a turn stops terminal whether it left a change or none", () => {
    expect(next(building, leftNoChange(ended(1))).stop?.cause).toBe("agent-failed");
    expect(next(fixing, leftNoChange(ended(127))).stop?.cause).toBe("agent-failed");
    expect(next({ ...fixing, steps: [timedOutBuild] }, leftNoChange(killed())).stop?.cause).toBe("agent-timeout");
  });
});

describe("a build turn that asked questions (E13)", () => {
  const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const fixing = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: MEASURED });
  const asked = (outcome: StepOutcome): StepOutcome => ({ ...outcome, asked: true });

  test("stops the run needs-person (task-unclear), naming the turn", () => {
    expect(next(building, asked(ended(0)))).toMatchObject({
      phase: "stopped",
      iteration: 1,
      stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
    });
  });

  test("comes before E12: a turn that asked left no change, and is not red for it", () => {
    expect(next(building, { ...asked(ended(0)), holdsBaseTree: true }).stop?.cause).toBe("task-unclear");
  });

  test("a fix turn's questions are not read: it goes to the gate, or is red without it", () => {
    expect(next(fixing, asked(ended(0)))).toMatchObject({ phase: "gate", iteration: 2, stop: null });
    expect(next(fixing, { ...asked(ended(0)), holdsBaseTree: true })).toMatchObject({ phase: "fix", iteration: 3 });
  });

  test("E6 and E11 come first: a turn that failed or was killed is judged as such", () => {
    expect(next(building, asked(ended(1))).stop?.cause).toBe("agent-failed");
    const timedOut = sampleStep({ seq: 4, kind: "build", iteration: 1, exitCode: 143, timedOut: true });
    expect(next({ ...building, steps: [timedOut] }, asked(killed())).stop?.cause).toBe("agent-timeout");
  });
});

describe("a turn that changed the gate's definition (E14)", () => {
  const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const fixing = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: MEASURED });
  const changed = (outcome: StepOutcome, ...changes: string[]): StepOutcome => ({
    ...outcome,
    gateChanges: changes.length > 0 ? changes : ['package.json script "test"'],
  });

  test.each([
    ["build", building, "build (iteration 1)"],
    ["fix", fixing, "fix (iteration 2)"],
  ] as const)("stops a %s turn needs-person (gate-command-changed), naming what changed", (_kind, state, name) => {
    expect(next(state, changed(ended(0), 'package.json script "test"', 'file "vitest.config.ts"'))).toMatchObject({
      phase: "stopped",
      iteration: state.iteration,
      stop: {
        stop: "needs-person",
        cause: "gate-command-changed",
        step: `${name}: package.json script "test", file "vitest.config.ts" changed from the base`,
      },
    });
  });

  test(`names the first ${MAX_NAMED_CHANGES} changes and counts the rest`, () => {
    const changes = Array.from({ length: 8 }, (_, index) => `file "f${index}"`);
    expect(next(building, changed(ended(0), ...changes)).stop?.step).toBe(
      'build (iteration 1): file "f0", file "f1", file "f2", file "f3", file "f4", and 3 more changed from the base',
    );
    expect(next(building, changed(ended(0), ...changes.slice(0, 5))).stop?.step).toBe(
      'build (iteration 1): file "f0", file "f1", file "f2", file "f3", file "f4" changed from the base',
    );
  });

  test("applies to the run's first turn killed at its time limit, which would go to the gate", () => {
    expect(next(building, changed(killed())).stop?.cause).toBe("gate-command-changed");
  });

  test("comes before E12 and the gate: a turn with a change is not an empty change", () => {
    expect(next(building, { ...changed(ended(0)), holdsBaseTree: true }).stop?.cause).toBe("gate-command-changed");
    expect(next(fixing, { ...changed(ended(0)), holdsBaseTree: true }).stop?.cause).toBe("gate-command-changed");
  });

  test("comes after E11, E6, E7 and E13", () => {
    const timedOut = sampleStep({ seq: 4, kind: "build", iteration: 1, exitCode: 143, timedOut: true });
    expect(next({ ...building, steps: [timedOut] }, changed(killed())).stop?.cause).toBe("agent-timeout");
    expect(next(building, changed(ended(1))).stop?.cause).toBe("agent-failed");
    expect(next(fixing, changed(ended(127))).stop?.cause).toBe("agent-failed");
    expect(next(building, { ...changed(ended(0)), asked: true }).stop?.cause).toBe("task-unclear");
  });

  test("an empty list changes nothing: the turn goes to the gate", () => {
    expect(next(building, ended(0))).toMatchObject({ phase: "gate", iteration: 1, stop: null });
  });
});

describe("a turn whose commit does not descend from the commit the step before it left (E19)", () => {
  const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const fixing = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: MEASURED });
  const testing = sampleState({
    phase: "test",
    iteration: 0,
    gateTimeoutsMs: MEASURED,
    testFirst: { mode: "auto", command: 1, entryTests: 3, result: null },
  });
  const FROM = "0123456789abcdef0123456789abcdef01234567";
  const off = (outcome: StepOutcome): StepOutcome => ({ ...outcome, offHistory: FROM });

  test.each([
    ["build", building, "build (iteration 1)"],
    ["fix", fixing, "fix (iteration 2)"],
    ["test", testing, "test turn"],
  ] as const)("stops a %s turn terminal (git-error), naming that commit", (_kind, state, name) => {
    expect(next(state, off(ended(0)))).toMatchObject({
      phase: "stopped",
      iteration: state.iteration,
      stop: {
        stop: "terminal",
        cause: "git-error",
        step: `${name}: moved HEAD off the run's history: its commit does not descend from 0123456, the commit the step before it left`,
      },
    });
  });

  test("applies to the run's first turn killed at its time limit, which would go to the gate", () => {
    expect(next(building, off(killed())).stop?.cause).toBe("git-error");
    expect(next(testing, off(killed())).stop?.cause).toBe("git-error");
  });

  test("comes after E11, E6, E7 and E13", () => {
    const timedOut = sampleStep({ seq: 4, kind: "build", iteration: 1, exitCode: 143, timedOut: true });
    expect(next({ ...building, steps: [timedOut] }, off(killed())).stop?.cause).toBe("agent-timeout");
    expect(next(building, off(ended(1))).stop?.cause).toBe("agent-failed");
    expect(next(fixing, off(ended(127))).stop?.cause).toBe("agent-failed");
    expect(next(testing, off(ended(1))).stop?.cause).toBe("agent-failed");
    expect(next(building, { ...off(ended(0)), asked: true }).stop?.cause).toBe("task-unclear");
  });

  test("comes before E14, E18, E12 and T2", () => {
    const capped = sampleState({ phase: "build", iteration: 1, cap: 1, gateTimeoutsMs: MEASURED });
    for (const outcome of [
      { ...off(ended(0)), gateChanges: ['package.json script "test"'] },
      { ...off(ended(0)), unrecordedSubmodules: ["lib"] },
      { ...off(ended(0)), notCheckedOut: ["lib"] },
      { ...off(ended(0)), holdsBaseTree: true },
    ]) {
      expect(next(building, outcome).stop?.cause).toBe("git-error");
      expect(next(capped, outcome).stop?.cause).toBe("git-error");
    }
    expect(next(testing, { ...off(ended(0)), nonTests: ["src/slug.mjs"] }).stop?.cause).toBe("git-error");
    expect(next(testing, { ...off(ended(0)), gateChanges: ['file "vitest.config.ts"'] }).stop?.cause).toBe("git-error");
  });

  test("null changes nothing: the turn goes to the gate", () => {
    expect(next(building, { ...ended(0), offHistory: null })).toMatchObject({ phase: "gate", stop: null });
    expect(next(testing, { ...ended(0), offHistory: null })).toMatchObject({ phase: "test-run", stop: null });
  });
});

describe("a turn that left files in a submodule the run's commits do not record (E18)", () => {
  const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const fixing = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: MEASURED });
  const left = (outcome: StepOutcome, ...paths: string[]): StepOutcome => ({
    ...outcome,
    unrecordedSubmodules: paths.length > 0 ? paths : ["lib"],
  });

  test.each([
    ["build", building],
    ["fix", fixing],
  ])("is red without the gate: after a %s turn the next fix turn starts", (_kind, state) => {
    for (const outcome of [ended(0), killed(0), killed(143)].map((turn) => left(turn))) {
      expect(next(state, outcome)).toMatchObject({
        phase: "fix",
        iteration: state.iteration + 1,
        gateIndex: 0,
        round: [],
        stop: null,
      });
    }
  });

  test.each([
    ["build", sampleState({ phase: "build", iteration: 1, cap: 1, gateTimeoutsMs: MEASURED }), "build (iteration 1)"],
    ["fix", { ...fixing, iteration: 3 }, "fix (iteration 3)"],
  ])("at the cap a %s turn stops the run at the cap, naming the submodule", (_kind, state, step) => {
    expect(next(state, left(ended(0))).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: `${step}: the submodule "lib" holds files the run's commits do not record`,
    });
  });

  test(`names two submodules, and the first ${MAX_NAMED_CHANGES} of more, with the rest counted`, () => {
    const capped = sampleState({ phase: "build", iteration: 1, cap: 1, gateTimeoutsMs: MEASURED });
    expect(next(capped, left(ended(0), "lib", "lib/vendor")).stop?.step).toBe(
      'build (iteration 1): the submodules "lib", "lib/vendor" hold files the run\'s commits do not record',
    );
    const seven = Array.from({ length: 7 }, (_, index) => `m${index}`);
    expect(next(capped, left(ended(0), ...seven)).stop?.step).toBe(
      'build (iteration 1): the submodules "m0", "m1", "m2", "m3", "m4", and 2 more hold files the run\'s commits do not record',
    );
  });

  test("comes after E14: a turn that changed the gate stops for a person", () => {
    const both = { ...left(ended(0)), gateChanges: ['package.json script "test"'] };
    expect(next(building, both).stop?.cause).toBe("gate-command-changed");
  });

  test("comes before E12: a turn whose only work is in a submodule is told so, not that it changed nothing", () => {
    const capped = sampleState({ phase: "build", iteration: 1, cap: 1, gateTimeoutsMs: MEASURED });
    expect(next(capped, { ...left(ended(0)), holdsBaseTree: true }).stop?.step).toBe(
      'build (iteration 1): the submodule "lib" holds files the run\'s commits do not record',
    );
  });

  test("comes after E6, E7, the second E11 and E13", () => {
    expect(next(building, left(ended(1))).stop?.cause).toBe("agent-failed");
    expect(next(fixing, left(ended(127))).stop?.cause).toBe("agent-failed");
    const timedOut = sampleStep({ seq: 4, kind: "build", iteration: 1, exitCode: 143, timedOut: true });
    expect(next({ ...building, steps: [timedOut] }, left(killed())).stop?.cause).toBe("agent-timeout");
    expect(next(building, { ...left(ended(0)), asked: true }).stop?.cause).toBe("task-unclear");
  });

  test("is not read after the test turn, which T2 judges", () => {
    const testing = sampleState({
      phase: "test",
      iteration: 0,
      gateTimeoutsMs: MEASURED,
      testFirst: { mode: "auto", command: 1, entryTests: 3, result: null },
    });
    expect(next(testing, left(ended(0)))).toMatchObject({ phase: "test-run", stop: null });
  });

  test("an empty list changes nothing: the turn goes to the gate", () => {
    expect(next(building, { ...ended(0), unrecordedSubmodules: [] })).toMatchObject({ phase: "gate", stop: null });
  });
});

describe("a turn after which a submodule its commit records is not checked out (E18)", () => {
  const MISSING = `the submodule "lib" is not checked out at the commit the run's commits record for it`;
  const capped = (phase: "build" | "fix"): RunState =>
    sampleState({
      phase,
      iteration: phase === "build" ? 1 : 3,
      cap: phase === "build" ? 1 : 3,
      gateTimeoutsMs: MEASURED,
    });

  test.each(["build", "fix"] as const)("after a %s turn is red before the gate, at the cap naming it", (phase) => {
    const outcome = { ...ended(0), notCheckedOut: ["lib"] };
    const under = sampleState({ phase, iteration: phase === "build" ? 1 : 2, cap: 3, gateTimeoutsMs: MEASURED });
    expect(next(under, outcome)).toMatchObject({ phase: "fix", iteration: under.iteration + 1, stop: null });
    const state = capped(phase);
    expect(next(state, outcome).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: `${phase} (iteration ${state.iteration}): ${MISSING}`,
    });
  });

  test("is named after the submodules that hold files, each line with its own", () => {
    const outcome = { ...ended(0), unrecordedSubmodules: ["a", "b"], notCheckedOut: ["lib"] };
    expect(next(capped("build"), outcome).stop?.step).toBe(
      `build (iteration 1): the submodules "a", "b" hold files the run's commits do not record, and ${MISSING}`,
    );
  });

  test("comes before E12: emptying a submodule, which moves no commit, is named, not an empty change", () => {
    const outcome = { ...ended(0), notCheckedOut: ["lib"], holdsBaseTree: true };
    expect(next(capped("build"), outcome).stop?.step).toBe(`build (iteration 1): ${MISSING}`);
  });

  test("gives way to a change of the gate's definition (E14) and to a failed turn (E6)", () => {
    const outcome = { ...ended(0), notCheckedOut: ["lib"], gateChanges: ['file "vitest.config.ts"'] };
    expect(next(capped("build"), outcome).stop?.cause).toBe("gate-command-changed");
    expect(next(capped("build"), { ...ended(1), notCheckedOut: ["lib"] }).stop?.cause).toBe("agent-failed");
  });
});

describe("submodulesLine", () => {
  test("is null when no submodule is named", () => {
    expect(submodulesLine([], [])).toBeNull();
  });

  test("names several submodules that are not checked out, and counts those past the first five", () => {
    expect(submodulesLine([], ["a", "b"])).toBe(
      `the submodules "a", "b" are not checked out at the commits the run's commits record for them`,
    );
    expect(submodulesLine([], ["a", "b", "c", "d", "e", "f", "g"])).toBe(
      `the submodules "a", "b", "c", "d", "e", and 2 more are not checked out at the commits the run's commits record for them`,
    );
  });

  test("shows each path as a JSON string", () => {
    expect(submodulesLine([], ['a "quoted"\npath'])).toBe(
      `the submodule "a \\"quoted\\"\\npath" is not checked out at the commit the run's commits record for it`,
    );
  });
});

describe("unrecordedLine", () => {
  test("names one submodule, several, and counts those past the first five", () => {
    expect(unrecordedLine(["lib"])).toBe(`the submodule "lib" holds files the run's commits do not record`);
    expect(unrecordedLine(["a", "b"])).toBe(`the submodules "a", "b" hold files the run's commits do not record`);
    expect(unrecordedLine(["a", "b", "c", "d", "e", "f"])).toBe(
      `the submodules "a", "b", "c", "d", "e", and 1 more hold files the run's commits do not record`,
    );
  });

  test("shows each path as a JSON string", () => {
    expect(unrecordedLine(['a "quoted"\npath'])).toBe(
      `the submodule "a \\"quoted\\"\\npath" holds files the run's commits do not record`,
    );
  });
});

describe("newlyUnrecorded", () => {
  test("lists, sorted, each submodule that holds other files now than before the first turn", () => {
    const before = { lib: "files:1", "lib/vendor": "tree:1" };
    const now = { zeta: "files:9", lib: "files:1", "lib/vendor": "tree:2", alpha: "tree:3" };
    expect(newlyUnrecorded(before, now)).toEqual(["alpha", "lib/vendor", "zeta"]);
  });

  test("lists none when every submodule holds what it held before the first turn, or none holds other files", () => {
    expect(newlyUnrecorded({ lib: "files:1" }, { lib: "files:1" })).toEqual([]);
    expect(newlyUnrecorded({ lib: "files:1" }, {})).toEqual([]);
  });

  test("of commits: counts one that is not checked out when its commit moved, or when it was checked out or not there", () => {
    expect(newlyUnrecorded({ lib: "1" }, { lib: "1" })).toEqual([]);
    expect(newlyUnrecorded({ lib: "1" }, { lib: "2" })).toEqual(["lib"]);
    expect(newlyUnrecorded({ lib: "1" }, { lib: "1", added: "1" })).toEqual(["added"]);
  });

  test("counts every submodule when nothing was recorded before the first turn", () => {
    expect(newlyUnrecorded(null, { lib: "files:1" })).toEqual(["lib"]);
  });

  test("takes a path named __proto__ or toString as a path, never as a property of every object", () => {
    const now = JSON.parse('{"__proto__":"files:1","toString":"files:2"}') as Record<string, string>;
    expect(newlyUnrecorded({}, now)).toEqual(["__proto__", "toString"]);
    expect(newlyUnrecorded(now, now)).toEqual([]);
  });
});

describe("a setup, entry or gate command that changed the gate's definition (S3, E15, E16)", () => {
  const changed = (outcome: StepOutcome): StepOutcome => ({ ...outcome, gateChanges: ['file "tsconfig.json"'] });
  const settingUp = sampleState({ phase: "setup", setup: "pnpm install" });
  const entering = sampleState({ phase: "entry", iteration: 0, gateIndex: 0, round: [] });
  const gating = sampleState({
    phase: "gate",
    iteration: 1,
    gateIndex: 1,
    round: [{ exitCode: 0, timedOut: false, durationMs: 5 }],
    gateTimeoutsMs: MEASURED,
  });

  test("S3: a setup command that exits 0 and changed the gate stops the run blocked at entry", () => {
    expect(next(settingUp, changed(ended(0))).stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-at-entry",
      step: 'setup "pnpm install": file "tsconfig.json" changed from the base',
    });
  });

  test("S3 comes after S2: a setup command that failed is setup-failed", () => {
    expect(next(settingUp, changed(ended(1))).stop?.cause).toBe("setup-failed");
  });

  test.each([[0], [1], [143]])(
    "E15: an entry command that ends with %s and changed the gate stops the run blocked at entry",
    (code) => {
      expect(next(entering, changed(ended(code))).stop).toEqual({
        stop: "blocked-at-entry",
        cause: "gate-changed-at-entry",
        step: 'entry gate "lint": file "tsconfig.json" changed from the base',
      });
    },
  );

  test("E16: a gate command in a round that would end green, which changed the gate, stops the run needs-person", () => {
    expect(next(gating, ended(0))).toMatchObject({ phase: "check", stop: null });
    expect(next(gating, changed(ended(0))).stop).toEqual({
      stop: "needs-person",
      cause: "gate-command-changed",
      step: 'gate "test" (iteration 1): file "tsconfig.json" changed from the base',
    });
    expect(next(gating, changed(killed())).stop?.cause).toBe("gate-command-changed");
  });

  test("E15 and E16 come after E4: a command that cannot start is a gate error", () => {
    expect(next(entering, changed(ended(127))).stop?.cause).toBe("gate-error");
    expect(next(gating, changed(ended(null))).stop?.cause).toBe("gate-error");
  });
});

describe("an entry or gate command that changed a file of the work tree (E17)", () => {
  const changed = (outcome: StepOutcome, ...files: string[]): StepOutcome => ({
    ...outcome,
    changedFiles: files.length > 0 ? files : ["a.js"],
  });
  const entering = sampleState({ phase: "entry", iteration: 0, gateIndex: 0, round: [] });
  const gate = (gateIndex: number) =>
    sampleState({
      phase: "gate",
      iteration: 1,
      gateIndex,
      round: gateIndex === 0 ? [] : [{ exitCode: 0, timedOut: false, durationMs: 5 }],
      gateTimeoutsMs: MEASURED,
    });

  test.each([[0], [1], [143]])("at entry, a command that ends with %s stops the run blocked at entry", (code) => {
    expect(next(entering, changed(ended(code)))).toMatchObject({
      phase: "stopped",
      stop: {
        stop: "blocked-at-entry",
        cause: "gate-changed-files-at-entry",
        step: 'entry gate "lint": "a.js" changed by the command',
      },
    });
  });

  test("a command killed at its limit at entry is stopped for the file all the same", () => {
    expect(next(entering, changed(killed())).stop?.cause).toBe("gate-changed-files-at-entry");
  });

  test("a gate command mid-round stops the run needs-person before the next command runs", () => {
    expect(next(gate(0), ended(0))).toMatchObject({ phase: "gate", gateIndex: 1, stop: null });
    expect(next(gate(0), changed(ended(0))).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'gate "lint" (iteration 1): "a.js" changed by the command',
    });
  });

  test("the last command of a round that would end green stops the run before the check", () => {
    expect(next(gate(1), ended(0))).toMatchObject({ phase: "check", stop: null });
    expect(next(gate(1), changed(ended(0)))).toMatchObject({
      phase: "stopped",
      stop: { cause: "gate-changed-files", step: 'gate "test" (iteration 1): "a.js" changed by the command' },
    });
  });

  test("a red or killed command stops the run, not a fix turn that would commit the change", () => {
    expect(next(gate(1), ended(1))).toMatchObject({ phase: "fix", iteration: 2 });
    expect(next(gate(1), changed(ended(1))).stop?.cause).toBe("gate-changed-files");
    expect(next(gate(1), changed(killed())).stop?.cause).toBe("gate-changed-files");
  });

  test(`names the first ${MAX_NAMED_CHANGES} files and counts the rest`, () => {
    const files = Array.from({ length: 7 }, (_, index) => `f${index}`);
    expect(next(gate(0), changed(ended(0), ...files)).stop?.step).toBe(
      'gate "lint" (iteration 1): "f0", "f1", "f2", "f3", "f4", and 2 more changed by the command',
    );
  });

  test("comes after E4, and after E15 and E16, which name the gate's definition", () => {
    expect(next(entering, changed(ended(127))).stop?.cause).toBe("gate-error");
    expect(next(gate(0), changed(ended(null))).stop?.cause).toBe("gate-error");
    const both = (outcome: StepOutcome) => ({ ...changed(outcome), gateChanges: ['file "tsconfig.json"'] });
    expect(next(entering, both(ended(0))).stop?.cause).toBe("gate-changed-at-entry");
    expect(next(gate(0), both(ended(0))).stop?.cause).toBe("gate-command-changed");
  });

  const MOVED = { from: "a".repeat(40), to: "b".repeat(40) };
  const moved = (outcome: StepOutcome): StepOutcome => ({ ...outcome, headMoved: MOVED });

  test("at entry, a command that moved HEAD and changed no file stops the run blocked at entry", () => {
    expect(next(entering, moved(ended(0))).stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: 'entry gate "lint": HEAD moved from aaaaaaa to bbbbbbb',
    });
  });

  test("a gate command that moved HEAD stops the run needs-person, red, green or killed", () => {
    expect(next(gate(0), moved(ended(0))).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'gate "lint" (iteration 1): HEAD moved from aaaaaaa to bbbbbbb',
    });
    expect(next(gate(1), moved(ended(1))).stop?.cause).toBe("gate-changed-files");
    expect(next(gate(1), moved(killed())).stop?.cause).toBe("gate-changed-files");
  });

  test("names the files and that HEAD moved when the command did both", () => {
    expect(next(gate(0), moved(changed(ended(0)))).stop?.step).toBe(
      'gate "lint" (iteration 1): "a.js" changed by the command, and HEAD moved from aaaaaaa to bbbbbbb',
    );
  });

  test("a moved HEAD comes after E4, E15 and E16 too", () => {
    expect(next(entering, moved(ended(127))).stop?.cause).toBe("gate-error");
    expect(next(gate(0), moved(ended(null))).stop?.cause).toBe("gate-error");
    const both = (outcome: StepOutcome) => ({ ...moved(outcome), gateChanges: ['file "tsconfig.json"'] });
    expect(next(entering, both(ended(0))).stop?.cause).toBe("gate-changed-at-entry");
    expect(next(gate(0), both(ended(0))).stop?.cause).toBe("gate-command-changed");
  });

  const wrote = (outcome: StepOutcome, ...files: string[]): StepOutcome => ({
    ...outcome,
    writtenFiles: files.length > 0 ? files : ["b.js"],
  });

  test("a command that wrote a file and put its bytes back stops the run as one that changed it", () => {
    expect(next(entering, wrote(ended(0))).stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: 'entry gate "lint": "b.js" written by the command',
    });
    expect(next(gate(1), wrote(ended(0))).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'gate "test" (iteration 1): "b.js" written by the command',
    });
    expect(next(gate(1), wrote(ended(1))).stop?.cause).toBe("gate-changed-files");
    expect(next(gate(1), wrote(killed())).stop?.cause).toBe("gate-changed-files");
    expect(next(entering, wrote(killed())).stop?.cause).toBe("gate-changed-files-at-entry");
  });

  test("names the files changed, then those written, then that HEAD moved", () => {
    expect(next(gate(0), wrote(changed(ended(0)))).stop?.step).toBe(
      'gate "lint" (iteration 1): "a.js" changed by the command, and "b.js" written by the command',
    );
    expect(next(gate(0), moved(wrote(ended(0)))).stop?.step).toBe(
      'gate "lint" (iteration 1): "b.js" written by the command, and HEAD moved from aaaaaaa to bbbbbbb',
    );
    expect(next(gate(0), moved(wrote(changed(ended(0))))).stop?.step).toBe(
      'gate "lint" (iteration 1): "a.js" changed by the command, "b.js" written by the command, and HEAD moved from aaaaaaa to bbbbbbb',
    );
  });

  test(`names the first ${MAX_NAMED_CHANGES} files written and counts the rest`, () => {
    const files = Array.from({ length: 6 }, (_, index) => `w${index}`);
    expect(next(gate(0), wrote(ended(0), ...files)).stop?.step).toBe(
      'gate "lint" (iteration 1): "w0", "w1", "w2", "w3", "w4", and 1 more written by the command',
    );
  });

  test("a written file comes after E4, E15 and E16 too, and no file written goes on", () => {
    expect(next(entering, wrote(ended(127))).stop?.cause).toBe("gate-error");
    expect(next(gate(0), wrote(ended(null))).stop?.cause).toBe("gate-error");
    const both = (outcome: StepOutcome) => ({ ...wrote(outcome), gateChanges: ['file "tsconfig.json"'] });
    expect(next(entering, both(ended(0))).stop?.cause).toBe("gate-changed-at-entry");
    expect(next(gate(0), both(ended(0))).stop?.cause).toBe("gate-command-changed");
    expect(next(gate(0), { ...ended(0), writtenFiles: [] })).toMatchObject({ phase: "gate", gateIndex: 1, stop: null });
  });

  test("is not read for a setup command, an agent turn or the check", () => {
    const settingUp = sampleState({ phase: "setup", setup: "pnpm install" });
    expect(next(settingUp, changed(ended(0)))).toMatchObject({ phase: "entry", stop: null });
    expect(next(settingUp, moved(ended(0)))).toMatchObject({ phase: "entry", stop: null });
    expect(next(settingUp, wrote(ended(0)))).toMatchObject({ phase: "entry", stop: null });
    const building = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
    expect(next(building, changed(ended(0)))).toMatchObject({ phase: "gate", stop: null });
    const checking = sampleState({ phase: "check", iteration: 1, gateTimeoutsMs: MEASURED });
    expect(next(checking, changed(ended(0))).stop?.cause).toBe("gate-passed");
  });
});

test("a stop for a ref names whose record it is held against: the run's, or an earlier run's (CORE-1661)", () => {
  const state = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED });
  const stepOf = (settingChanges: string[], earlierRefs: string[]) =>
    next(state, { ...ended(0), settingChanges, earlierRefs }).stop;
  const [one, two] = ['git ref "a"', 'git ref "b"'];
  const stop = { stop: "needs-person", cause: "gate-command-changed" };
  expect(stepOf([], [one])).toEqual({
    ...stop,
    step: `build (iteration 1): ${one} changed since an earlier run recorded it`,
  });
  expect(stepOf([one], [one, two])).toEqual({
    ...stop,
    step: `build (iteration 1): ${one} changed since the run recorded it, and ${one}, ${two} changed since an earlier run recorded them`,
  });
});

test("a run may still judge a change while a resume or an answer goes on with it (CORE-1661)", () => {
  const inFlight = (kind: "build" | "gate"): RunState["inFlight"] => ({
    ...{ seq: 3, kind, iteration: 1, command: "x", timeoutMs: 60_000, startedAt: "t", workTree: null },
    ...{ pid: 99, pidStart: null },
  });
  const step = "build (iteration 1)";
  const asks = sampleStep({ kind: "build", iteration: 1, questions: ["Which route?"] });
  const asked = sampleState({ stop: { stop: "needs-person", cause: "task-unclear", step }, steps: [asks] });
  const goesOn = sampleState({ stop: { stop: "terminal", cause: "agent-failed", step, goesOn: "gate" } });
  for (const state of [sampleState(), sampleState({ inFlight: inFlight("gate") }), asked, goesOn])
    expect(mayStillJudge(state)).toBe(true);
  // An agent turn that was cut off is not run again, and a run answers one round of questions.
  const answered = { ...asked, answers: { questions: ["Which route?"], text: "a" } };
  const green = sampleState({ stop: { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" } });
  for (const state of [sampleState({ inFlight: inFlight("build") }), answered, green])
    expect(mayStillJudge(state)).toBe(false);
});

describe("withAnswers (A1)", () => {
  const askingStep = sampleStep({ seq: 4, kind: "build", iteration: 1, questions: ["Which route?", "Per IP?"] });
  const stopped = next(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: MEASURED, steps: [askingStep] }), {
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    coverageMissing: false,
    coverageStale: false,
    noChange: false,
    needsPerson: null,
    holdsBaseTree: true,
    asked: true,
    tests: null,
    untestable: false,
    nonTests: [],
    gateChanges: [],
    settingChanges: [],
    earlierRefs: [],
    changedFiles: [],
    writtenFiles: [],
    headMoved: null,
    offHistory: null,
    unrecordedSubmodules: [],
    notCheckedOut: [],
    swap: null,
    off: null,
    why: null,
  });

  test("sends the run back to its build turn, at the same iteration, with the questions and the answers", () => {
    expect(withAnswers(stopped, "Only /login, per IP")).toMatchObject({
      phase: "build",
      iteration: 1,
      stop: null,
      gateIndex: 0,
      round: [],
      answers: { questions: ["Which route?", "Per IP?"], text: "Only /login, per IP" },
    });
    expect(currentStep(withAnswers(stopped, "a"))).toMatchObject({ kind: "build", iteration: 1 });
  });

  test("takes only a run stopped on questions, once", () => {
    const green = { ...stopped, stop: { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" } } as const;
    expect(() => withAnswers(green, "a")).toThrow(/did not stop on questions/);
    const answered = { ...stopped, answers: { questions: ["Which route?"], text: "a" } };
    expect(() => withAnswers(answered, "b")).toThrow(/has its answers already/);
  });
});

describe("holdsBaseTree", () => {
  const state = sampleState();

  test("is true for an agent turn whose recorded tree is the base's", () => {
    expect(holdsBaseTree(state, sampleStep({ kind: "build", iteration: 1, tree: state.baseTree }))).toBe(true);
    expect(holdsBaseTree(state, sampleStep({ kind: "fix", iteration: 2, tree: state.baseTree }))).toBe(true);
  });

  test("is false for an agent turn whose tree is another, or could not be read", () => {
    expect(holdsBaseTree(state, sampleStep({ kind: "build", iteration: 1, tree: "f".repeat(40) }))).toBe(false);
    expect(holdsBaseTree(state, sampleStep({ kind: "fix", iteration: 2, tree: null }))).toBe(false);
  });

  test.each([["setup"], ["entry"], ["gate"], ["check"]] as const)(
    "is false for a %s step, even on the base's tree",
    (kind) => {
      expect(holdsBaseTree(state, sampleStep({ kind, tree: state.baseTree }))).toBe(false);
      expect(holdsBaseTree(state, sampleStep({ kind, tree: `${state.baseTree}+${"a".repeat(40)}` }))).toBe(false);
    },
  );

  // CORE-1233: a commit holds a submodule as the commit it records, never its files. The hash of checked-out
  // submodules' work trees after a "+" is not part of the run's commits, so a setup command that checks one out
  // changes nothing there.
  test.each([["test"], ["build"], ["fix"]] as const)(
    "is true for a %s turn whose tree differs from the base's only in the checked-out submodules' work trees",
    (kind) => {
      const submodules = `${state.baseTree}+${"a".repeat(40)}`;
      expect(holdsBaseTree(state, sampleStep({ kind, tree: submodules }))).toBe(true);
      const checkedOut = { ...state, baseTree: `${state.baseTree}+${"b".repeat(40)}` };
      expect(holdsBaseTree(checkedOut, sampleStep({ kind, tree: submodules }))).toBe(true);
      expect(holdsBaseTree(checkedOut, sampleStep({ kind, tree: state.baseTree }))).toBe(true);
    },
  );

  test("is false for an agent turn whose committed tree is another, whatever the submodules' work trees hold", () => {
    const other = "f".repeat(40);
    const hash = "a".repeat(40);
    expect(holdsBaseTree(state, sampleStep({ kind: "build", iteration: 1, tree: `${other}+${hash}` }))).toBe(false);
    const checkedOut = { ...state, baseTree: `${state.baseTree}+${hash}` };
    expect(holdsBaseTree(checkedOut, sampleStep({ kind: "fix", iteration: 2, tree: other }))).toBe(false);
  });

  // A turn is compared with what the run held just before its first agent turn, not with the base: what the setup
  // command and the entry round wrote or checked out, which the first turn's commit holds too, is not the agent's change.
  const setupTree = "5".repeat(40);
  const checkTree = "c".repeat(40);
  const entered = sampleState({
    steps: [
      sampleStep({ seq: 1, kind: "setup", command: "setup", tree: setupTree }),
      sampleStep({ seq: 2, kind: "entry", command: "lint", tree: checkTree }),
      sampleStep({ seq: 3, kind: "check", command: "check", tree: checkTree }),
    ],
  });

  test("is true for an agent turn whose committed tree is the one the last step before the first turn recorded", () => {
    expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind: "build", iteration: 1, tree: checkTree }))).toBe(true);
    expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind: "test", tree: `${checkTree}+${"a".repeat(40)}` }))).toBe(
      true,
    );
  });

  // A turn that undoes what a step before the first turn wrote, setup's file deleted, leaves the run's commits holding
  // the base's tree: the squash would hold no change from the base, so that turn is an empty change too.
  test.each([["test"], ["build"], ["fix"]] as const)(
    "is true for a %s turn whose committed tree is the base's, though a step before the first turn changed it",
    (kind) => {
      expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind, tree: state.baseTree }))).toBe(true);
      expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind, tree: `${state.baseTree}+${"a".repeat(40)}` }))).toBe(
        true,
      );
      const checkedOut = { ...entered, baseTree: `${state.baseTree}+${"b".repeat(40)}` };
      expect(holdsBaseTree(checkedOut, sampleStep({ seq: 4, kind, tree: state.baseTree }))).toBe(true);
    },
  );

  test("is false for an agent turn whose committed tree is neither the base's nor the one from before the first turn", () => {
    expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind: "test", tree: setupTree }))).toBe(false);
    expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind: "build", iteration: 1, tree: "f".repeat(40) }))).toBe(
      false,
    );
  });

  test.each([["setup"], ["entry"], ["gate"], ["check"]] as const)(
    "is false for a %s step on the base's tree, though a step before the first turn changed it",
    (kind) => {
      expect(holdsBaseTree(entered, sampleStep({ seq: 4, kind, tree: state.baseTree }))).toBe(false);
    },
  );

  test("judges a later turn, and a turn already recorded, against the tree from before the first turn", () => {
    const built = sampleStep({ seq: 4, kind: "build", iteration: 1, tree: "b".repeat(40) });
    const gated = sampleStep({ seq: 5, kind: "gate", iteration: 1, command: "lint", tree: "b".repeat(40) });
    const fixed = sampleStep({ seq: 6, kind: "fix", iteration: 2, tree: checkTree });
    const later = { ...entered, steps: [...entered.steps, built, gated] };
    expect(holdsBaseTree(later, fixed)).toBe(true);
    expect(holdsBaseTree(later, sampleStep({ seq: 6, kind: "fix", iteration: 2, tree: "b".repeat(40) }))).toBe(false);
    const recorded = { ...later, steps: [...later.steps, fixed] };
    expect(holdsBaseTree(recorded, built)).toBe(false);
    expect(holdsBaseTree(recorded, fixed)).toBe(true);
  });
});

describe("treeBeforeTurns", () => {
  const base = sampleState();

  test("is the run's baseTree before any step", () => {
    expect(treeBeforeTurns(base)).toBe(base.baseTree);
  });

  test("is the tree the last step recorded while no agent turn ran", () => {
    const setup = sampleStep({ seq: 1, kind: "setup", command: "setup", tree: "5".repeat(40) });
    expect(treeBeforeTurns({ ...base, steps: [setup] })).toBe("5".repeat(40));
    const entry = sampleStep({ seq: 2, kind: "entry", command: "lint", tree: "e".repeat(40) });
    expect(treeBeforeTurns({ ...base, steps: [setup, entry] })).toBe("e".repeat(40));
  });

  test("is the tree the last step before the first agent turn recorded, whatever ran after it", () => {
    const check = sampleStep({ seq: 1, kind: "check", command: "check", tree: "c".repeat(40) });
    const turn = sampleStep({ seq: 2, kind: "test", tree: "1".repeat(40) });
    const run = sampleStep({ seq: 3, kind: "test-run", command: "test", tree: "2".repeat(40) });
    const build = sampleStep({ seq: 4, kind: "build", iteration: 1, tree: "3".repeat(40) });
    expect(treeBeforeTurns({ ...base, steps: [check, turn, run, build] })).toBe("c".repeat(40));
  });

  test("skips a step whose tree could not be read, and falls back to the baseTree", () => {
    const setup = sampleStep({ seq: 1, kind: "setup", command: "setup", tree: "5".repeat(40) });
    const unread = sampleStep({ seq: 2, kind: "entry", command: "lint", tree: null });
    expect(treeBeforeTurns({ ...base, steps: [setup, unread] })).toBe("5".repeat(40));
    expect(treeBeforeTurns({ ...base, steps: [unread] })).toBe(base.baseTree);
    expect(
      treeBeforeTurns({ ...base, steps: [sampleStep({ kind: "build", iteration: 1, tree: "3".repeat(40) })] }),
    ).toBe(base.baseTree);
  });
});

describe("gate rounds", () => {
  const gating = (iteration: number) => sampleState({ phase: "gate", iteration, gateTimeoutsMs: MEASURED });

  test("E1: a gate round runs every command, a red one included", () => {
    expect(next(gating(1), ended(1, 7))).toMatchObject({
      phase: "gate",
      gateIndex: 1,
      round: [{ exitCode: 1, timedOut: false, durationMs: 7 }],
      stop: null,
    });
  });

  test("E4: a gate command that cannot start stops the run terminal, even after a red command", () => {
    expect(play(gating(1), 1, 127).stop).toEqual({
      stop: "terminal",
      cause: "gate-error",
      step: 'gate "test" (iteration 1)',
    });
  });

  test("E8: a green gate round runs the check next, under its fixed limit", () => {
    const state = play(gating(2), 0, 0);
    expect(state).toMatchObject({ phase: "check", iteration: 2, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({ kind: "check", iteration: 2, command: CHECK, timeoutMs: CHECK_TIMEOUT_MS });
  });

  test.each([[1], [2]])("E9: a red round after iteration %s, under the cap of 3, starts a fix turn", (iteration) => {
    const state = play(gating(iteration), 0, 1);
    expect(state).toMatchObject({ phase: "fix", iteration: iteration + 1, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({
      kind: "fix",
      iteration: iteration + 1,
      command: "agent --headless",
      timeoutMs: 3_600_000,
    });
  });

  test("E9: a gate command killed at its limit is red, whatever its exit code: the run is never green on it", () => {
    expect(play(gating(1), killed(0), 0)).toMatchObject({ phase: "fix", iteration: 2, stop: null });
  });

  test("E10: a red round at the cap stops the run: no fourth agent turn", () => {
    const state = play(gating(3), 2, 0);
    expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: 'gate (iteration 3): "lint" exited 2' });
  });

  test("E10: an unmeasured command at the cap is named with its measured limit", () => {
    const state = play(gating(3), 0, killed());
    expect(state.stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: 'gate (iteration 3): "test" unmeasured: killed at its limit of 4m0s',
    });
  });

  test("a gate round in a state with no measured limits is refused", () => {
    expect(() => currentStep(sampleState({ phase: "gate", iteration: 1 }))).toThrow(
      "has no measured time limit for gate command 1",
    );
  });

  test("a whole run: red after the build, green after the fix", () => {
    // entry (2), entry check, build, gate (2) red, fix, gate (2) green, check green.
    const state = play(sampleState(), 0, 0, 0, 0, 0, 1, 0, 0, 0, 0);
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
  });

  test("a whole run that never gets green stops at the cap after three agent turns", () => {
    // entry and its check, then three times: agent turn, red gate round.
    const state = play(sampleState(), 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    expect(state.stop?.cause).toBe("iteration-cap");
    expect(state.iteration).toBe(3);
  });
});

describe("the check", () => {
  const checking = (iteration: number) => sampleState({ phase: "check", iteration, gateTimeoutsMs: MEASURED });

  test("C1: a check that exits 0 ends the run green", () => {
    expect(next(checking(2), ended(0)).stop).toEqual({
      stop: "green",
      cause: "gate-passed",
      step: "gate (iteration 2)",
    });
  });

  test.each([[1], [2]])(
    "C2: a check that exits 1 after iteration %s, under the cap, starts a fix turn",
    (iteration) => {
      expect(next(checking(iteration), ended(1))).toMatchObject({
        phase: "fix",
        iteration: iteration + 1,
        gateIndex: 0,
        round: [],
        stop: null,
      });
    },
  );

  test("C2: a check that exits 1 at the cap stops the run at the cap", () => {
    expect(next(checking(3), ended(1)).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: `check (iteration 3): ${JSON.stringify(CHECK)} exited 1`,
    });
  });

  test.each([[2], [3], [126], [127], [137], [null]])(
    "C3: a check that ends with %s stops the run terminal: it is no red gate for a fix turn",
    (code) => {
      expect(next(checking(1), ended(code)).stop).toEqual({
        stop: "terminal",
        cause: "check-error",
        step: `check ${JSON.stringify(CHECK)} (iteration 1)`,
      });
    },
  );

  test.each([[0], [1], [143]])(
    "C3: a check killed at its limit stops the run terminal, whatever its code %s",
    (code) => {
      expect(next(checking(1), killed(code)).stop?.cause).toBe("check-error");
    },
  );

  test("C2: after a round, a check red for no change to measure is red: an empty change is never green", () => {
    expect(next(checking(1), NO_CHANGE)).toMatchObject({ phase: "fix", iteration: 2, stop: null });
    expect(next(checking(3), NO_CHANGE).stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
  });

  test.each([
    ["review", "review-requested"],
    ["split", "split-requested"],
  ] as const)(
    "C2p: a red check that asks for a %s stops the run needs-person, under the cap and at it",
    (ask, cause) => {
      for (const iteration of [1, 3]) {
        expect(next(checking(iteration), { ...ended(1), needsPerson: ask }).stop).toEqual({
          stop: "needs-person",
          cause,
          step: `check (iteration ${iteration}): ${JSON.stringify(CHECK)} exited 1`,
        });
      }
    },
  );

  test("C2p: what a check asks of a person changes nothing when it is green, in error, killed or run on the base", () => {
    const asks = { needsPerson: "review" } as const;
    expect(next(checking(1), { ...ended(0), ...asks }).stop?.cause).toBe("gate-passed");
    expect(next(checking(1), { ...ended(2), ...asks }).stop?.cause).toBe("check-error");
    expect(next(checking(1), { ...killed(1), ...asks }).stop?.cause).toBe("check-error");
    expect(next(checking(0), { ...ended(1), ...asks }).stop?.cause).toBe("base-red");
  });

  test("C2m: a round that left no coverage report is red: a fix turn, never green", () => {
    expect(next(checking(1), NO_REPORT)).toMatchObject({ phase: "fix", iteration: 2, stop: null });
    expect(next(checking(3), NO_REPORT).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: 'check (iteration 3): the coverage report "coverage/lcov.info" is missing or empty',
    });
  });

  test("C2s: a round whose coverage report was not written for the change is red: a fix turn, never green", () => {
    expect(next(checking(1), STALE_REPORT)).toMatchObject({ phase: "fix", iteration: 2, stop: null });
    expect(next(checking(3), STALE_REPORT).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: 'check (iteration 3): the coverage report "coverage/lcov.info" has no record of lines the run added, or names a file otherwise than the commit does',
    });
  });
});

describe("whole runs", () => {
  test("red check after the build, green after the fix", () => {
    // entry (2), entry check, build, gate (2), check red, fix, gate (2), check green.
    const state = play(sampleState(), 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0);
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
  });

  test("a run whose turns leave no change runs no gate command after entry and stops at the cap", () => {
    // entry (2), entry check, then three agent turns that each leave the base's tree.
    const none = { ...ended(0), holdsBaseTree: true };
    const state = play(sampleState(), 0, 0, 0, none, none, none);
    expect(state.stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: "fix (iteration 3): the run's commits hold no change from the base",
    });
  });

  test("a run whose check stays red stops at the cap after three agent turns", () => {
    // entry and its check, then: agent turn and a red round, twice; then an agent turn, a green round, a red check.
    const state = play(sampleState(), 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1);
    expect(state.stop?.cause).toBe("iteration-cap");
    expect(state.iteration).toBe(3);
  });
});

describe("stopped runs", () => {
  test("a stopped run has no next step", () => {
    const state = next(sampleState(), ended(127));
    expect(() => currentStep(state)).toThrow("has stopped");
    expect(() => next(state, ended(0))).toThrow("has stopped");
  });

  test("a state that points past its gate commands is refused", () => {
    expect(() => currentStep(sampleState({ gateIndex: 2 }))).toThrow("has no gate command 3");
  });
});

describe("cannotStart", () => {
  test.each([
    [null, true],
    [126, true],
    [127, true],
    [0, false],
    [1, false],
    [128, false],
  ])("%s -> %s", (code, expected) => {
    expect(cannotStart(code)).toBe(expected);
  });
});

describe("stepName", () => {
  test("names each kind of step, with the command as a JSON string", () => {
    const step = (kind: "setup" | "entry" | "gate" | "check" | "build" | "fix", iteration: number, command: string) =>
      stepName({ kind, iteration, command, timeoutMs: null });
    expect(step("setup", 0, "pnpm i")).toBe('setup "pnpm i"');
    expect(step("setup", 2, "pnpm i")).toBe('setup "pnpm i" (iteration 2)');
    expect(step("entry", 0, 'say "hi"')).toBe('entry gate "say \\"hi\\""');
    expect(step("gate", 2, "test")).toBe('gate "test" (iteration 2)');
    expect(step("check", 2, "pharn-guard check")).toBe('check "pharn-guard check" (iteration 2)');
    expect(step("check", 0, "pharn-guard check")).toBe('entry check "pharn-guard check"');
    expect(step("build", 1, "agent")).toBe("build (iteration 1)");
    expect(step("fix", 3, "agent")).toBe("fix (iteration 3)");
  });
});

describe("duration", () => {
  test.each([
    [0, "0ms"],
    [300, "300ms"],
    [45_000, "45s"],
    [120_000, "2m0s"],
    [3_605_000, "1h0m5s"],
  ])("%s ms -> %s", (ms, text) => {
    expect(duration(ms)).toBe(text);
  });
});

describe("test-first (T, R, C1t)", () => {
  const counts = (tests: number, failed: number, assertion: number, missing: number) => ({
    tests,
    failed,
    assertion,
    missing,
  });
  /** The run at its entry check, with `testFirst` as given. */
  const atEntry = (testFirst: Partial<RunState["testFirst"]>) =>
    sampleState({
      phase: "check",
      iteration: 0,
      gateTimeoutsMs: MEASURED,
      testFirst: { mode: "auto", command: null, entryTests: null, result: null, ...testFirst },
    });
  const testTurn = { seq: 7, kind: "test" as const, iteration: 0, commit: "c0ffee" };
  const testing = sampleState({
    phase: "test",
    iteration: 0,
    gateTimeoutsMs: MEASURED,
    testFirst: { mode: "auto", command: 1, entryTests: 4, result: null },
  });
  const running = { ...testing, phase: "test-run" as const, steps: [sampleStep(testTurn)] };

  test("the entry round takes the first command after which a JUnit report is there as the test command", () => {
    const entry = sampleState();
    const afterLint = next(entry, ended(0));
    expect(afterLint.testFirst.command).toBeNull();
    const afterTest = next(afterLint, { ...ended(0), tests: counts(4, 0, 0, 0) });
    expect(afterTest.testFirst).toMatchObject({ command: 1, entryTests: 4 });
    // A later report does not move it.
    const found = sampleState({ testFirst: { mode: "auto", command: 0, entryTests: 2, result: null } });
    expect(next(found, { ...ended(0), tests: counts(9, 0, 0, 0) }).testFirst).toMatchObject({
      command: 0,
      entryTests: 2,
    });
  });

  test.each([
    ["never", { mode: "never" as const, command: 1, entryTests: 4 }, "never"],
    ["auto, no test command", { mode: "auto" as const }, "no-test-command"],
    ["auto, a test command that ran no test", { mode: "auto" as const, command: 1, entryTests: 0 }, "no-test-ran"],
  ])("C0: %s starts the build turn with test-first off", (_name, testFirst, why) => {
    const state = next(atEntry(testFirst), ended(0));
    expect(state).toMatchObject({ phase: "build", iteration: 1, stop: null });
    expect(state.testFirst.result).toEqual({ kind: "off", why });
  });

  test.each([
    ["auto, a test command that ran tests", { mode: "auto" as const, command: 1, entryTests: 4 }],
    ["always, a test command that ran no test", { mode: "always" as const, command: 1, entryTests: 0 }],
  ])("T0: %s starts the test turn at iteration 0, with the test command after it", (_name, testFirst) => {
    const state = next(atEntry(testFirst), ended(0));
    expect(state).toMatchObject({ phase: "test", iteration: 0, stop: null });
    expect(currentStep(state)).toEqual({
      kind: "test",
      iteration: 0,
      command: "agent --headless",
      timeoutMs: 3_600_000,
    });
  });

  test("T0n: always with no test command blocks the run at entry", () => {
    expect(next(atEntry({ mode: "always" }), ended(0)).stop).toMatchObject({
      stop: "blocked-at-entry",
      cause: "no-test-command",
    });
  });

  test("T1: a test turn that answered untestable starts the build turn with test-first off", () => {
    const state = next(testing, { ...ended(0), untestable: true, holdsBaseTree: true });
    expect(state).toMatchObject({
      phase: "build",
      iteration: 1,
      testFirst: { result: { kind: "off", why: "no-behaviour" } },
    });
  });

  test("E14 comes before T1: a test turn that answered untestable and changed an ignored gate file stops", () => {
    const state = next(testing, {
      ...ended(0),
      untestable: true,
      holdsBaseTree: true,
      gateChanges: ['ignored file "vitest.config.mjs"'],
    });
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    expect(state.phase).toBe("stopped");
  });

  test("T2: a test turn that changed a file that is not a test stops for a person, naming it", () => {
    const state = next(testing, { ...ended(0), nonTests: ["src/slug.mjs"] });
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "non-test-change",
      step: 'test turn: "src/slug.mjs" changed and not tests',
    });
  });

  test("E14 holds for a test turn, before T2", () => {
    const state = next(testing, {
      ...ended(0),
      nonTests: ["vitest.config.ts"],
      gateChanges: ['file "vitest.config.ts"'],
    });
    expect(state.stop?.cause).toBe("gate-command-changed");
  });

  test("T3: a test turn that changed nothing stops: no test was written", () => {
    expect(next(testing, { ...ended(0), holdsBaseTree: true }).stop).toEqual({
      stop: "needs-person",
      cause: "tests-do-not-detect-change",
      step: "test turn: no test written",
    });
  });

  test("T4: a test turn that wrote tests only goes to the test command, under its measured limit", () => {
    const state = next(testing, ended(0));
    expect(state.phase).toBe("test-run");
    expect(currentStep(state)).toEqual({ kind: "test-run", iteration: 0, command: "test", timeoutMs: 240_000 });
  });

  test("E6 and E11 hold for a test turn: one that fails stops terminal; the first killed one is judged", () => {
    expect(next(testing, ended(1)).stop?.cause).toBe("agent-failed");
    expect(next(testing, killed()).phase).toBe("test-run");
  });

  test.each([
    ["by an assertion", counts(5, 1, 1, 0)],
    ["because the code does not exist yet", counts(5, 2, 0, 2)],
  ])(
    "R1: a test red %s starts the build turn, iteration 1, with test-first red and the test turn's commit",
    (_n, tests) => {
      const state = next(running, { ...ended(1), tests });
      expect(state).toMatchObject({ phase: "build", iteration: 1, stop: null });
      expect(state.testFirst.result).toEqual({
        kind: "red",
        assertion: tests.assertion,
        missing: tests.missing,
        commit: "c0ffee",
      });
    },
  );

  test("R2: every test green stops the run: the tests do not detect the change", () => {
    expect(next(running, { ...ended(0), tests: counts(5, 0, 0, 0) }).stop).toEqual({
      stop: "needs-person",
      cause: "tests-do-not-detect-change",
      step: 'tests "test" after the test turn: 5 tests, 0 failed',
    });
  });

  test.each([
    ["a failure that is neither, such as a test file that does not parse", ended(1), counts(5, 1, 0, 0)],
    ["no report", ended(1), null],
    ["a time-out with no report", killed(), null],
    ["a time-out whose report holds a red test", killed(), counts(5, 1, 1, 0)],
  ])("R3: %s is not red", (_name, outcome, tests) => {
    expect(next(running, { ...outcome, tests }).stop?.cause).toBe("tests-not-red");
  });

  test("E4 and E16 hold for the test command", () => {
    expect(next(running, ended(127)).stop?.cause).toBe("gate-error");
    expect(next(running, { ...ended(1), gateChanges: ['script "test"'] }).stop?.cause).toBe("gate-command-changed");
  });

  test("E17 holds for the test command: one that changed a file stops the run, even with a test red", () => {
    const red = { ...ended(1), tests: counts(5, 1, 1, 0), changedFiles: ["src/slug.mjs"] };
    expect(next(running, red).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'tests "test" after the test turn: "src/slug.mjs" changed by the command',
    });
    expect(next(running, { ...red, gateChanges: ['script "test"'] }).stop?.cause).toBe("gate-command-changed");
  });

  test("E17 holds for the test command that wrote a file and put its bytes back", () => {
    const red = { ...ended(1), tests: counts(5, 1, 1, 0), writtenFiles: ["src/slug.mjs"] };
    expect(next(running, red).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'tests "test" after the test turn: "src/slug.mjs" written by the command',
    });
  });

  test("E17 holds for the test command that moved HEAD, after E4 and E16", () => {
    const headMoved = { from: "c0ffee0000", to: "decade0000" };
    const red = { ...ended(1), tests: counts(5, 1, 1, 0), headMoved };
    expect(next(running, red).stop).toEqual({
      stop: "needs-person",
      cause: "gate-changed-files",
      step: 'tests "test" after the test turn: HEAD moved from c0ffee0 to decade0',
    });
    expect(next(running, { ...red, exitCode: null }).stop?.cause).toBe("gate-error");
    expect(next(running, { ...red, gateChanges: ['script "test"'] }).stop?.cause).toBe("gate-command-changed");
  });

  test("C1t: after a red test turn a green check runs the check again against its commit; that one decides", () => {
    const red = { kind: "red" as const, assertion: 1, missing: 0, commit: "c0ffee" };
    const checking = sampleState({
      phase: "check",
      iteration: 1,
      gateTimeoutsMs: MEASURED,
      testFirst: { mode: "auto", command: 1, entryTests: 4, result: red },
    });
    const again = next(checking, ended(0));
    expect(again.phase).toBe("check-tests");
    expect(currentStep(again)).toEqual({
      kind: "check-tests",
      iteration: 1,
      command: CHECK,
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    // Green against the test turn's commit too: the swap check comes next (SW1).
    expect(next(again, ended(0))).toMatchObject({ phase: "swap", stop: null });
    expect(next(again, ended(1))).toMatchObject({ phase: "fix", iteration: 2 });
    expect(next({ ...again, cap: 1 }, ended(1)).stop).toMatchObject({
      cause: "iteration-cap",
      step: `check against the test turn (iteration 1): ${JSON.stringify(CHECK)} exited 1`,
    });
    expect(next(again, ended(2)).stop?.cause).toBe("check-error");
  });

  test("stepName names the test turn, the test command after it and the check against it", () => {
    expect(stepName({ kind: "test", iteration: 0, command: "a", timeoutMs: 1 })).toBe("test turn");
    expect(stepName({ kind: "test-run", iteration: 0, command: "t", timeoutMs: 1 })).toBe(
      'tests "t" after the test turn',
    );
    expect(stepName({ kind: "check-tests", iteration: 2, command: "c", timeoutMs: 1 })).toBe(
      'check "c" against the test turn (iteration 2)',
    );
  });
});

describe("the swap check (SW)", () => {
  /** A summary of a swap report pharn-guard wrote, with `result`. */
  function summary(result: SwapSummary["result"], reason: SwapSummary["reason"] = null): SwapSummary {
    return {
      result,
      reason,
      runner: "vitest",
      lockfileChanged: false,
      outcomes: { "assertion-failed": 1, "exception-failed": 0, passed: 1, "cannot-run": 0, indeterminate: 0 },
      truncated: false,
    };
  }
  /** The swap check ended with exit 0 and the report `swap`. */
  function reported(swap: SwapSummary): StepOutcome {
    return { ...ended(0), swap };
  }
  /** A run at its check after a green round, whose entry round found the test command `command`. */
  function checking(command: number | null): RunState {
    return sampleState({
      phase: "check",
      iteration: 1,
      gateTimeoutsMs: MEASURED,
      testFirst: { mode: "never", command, entryTests: command === null ? null : 3, result: null },
    });
  }
  const swapping = next(checking(1), ended(0));

  test("SW1: a green check with a test command goes to the swap check of that command, under its measured limit", () => {
    expect(swapping).toMatchObject({ phase: "swap", stop: null, swap: null, iteration: 1 });
    expect(currentStep(swapping)).toEqual({
      kind: "swap",
      iteration: 1,
      command: "test",
      timeoutMs: 240_000 + CHECK_TIMEOUT_MS,
    });
  });

  test("SW0: with no test command the run is green, with the swap check off", () => {
    const state = next(checking(null), ended(0));
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(state.swap).toEqual({ kind: "off", why: "no-test-command" });
  });

  test.each([
    ["a test command that is not one command", "not-one-command"],
    ["a run that changed a file in a filter", "filtered-file"],
  ] as const)("SW2: %s leaves the swap check off, and the run green", (_name, off) => {
    const state = next(swapping, { ...ended(null), off });
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(state.swap).toEqual({ kind: "off", why: off });
  });

  test.each([
    ["proof", null],
    ["no-proof", "cannot-run"],
    ["not-applicable", "no-changed-test"],
  ] as const)("SW3: %s ends the run green, with pharn-guard's result recorded", (result, reason) => {
    const state = next(swapping, reported(summary(result, reason)));
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(state.swap).toEqual({ kind: "checked", ...summary(result, reason) });
  });

  test("SW4: tests-do-not-detect-change stops the run for a person, at the swap check", () => {
    const state = next(swapping, reported(summary("tests-do-not-detect-change")));
    expect(state.stop).toEqual({
      stop: "needs-person",
      cause: "tests-do-not-detect-change",
      step: 'swap check of "test" on the base (iteration 1): tests-do-not-detect-change',
    });
    expect(state.swap).toEqual({ kind: "checked", ...summary("tests-do-not-detect-change") });
  });

  test.each<[string, StepOutcome, string | undefined]>([
    ["exited 2", { ...ended(2), swap: summary("proof") }, "it exited 2"],
    ["exited 0 with no report that validates", ended(0), "it wrote no report that can be read"],
    ["could not start", ended(null), undefined],
    ["could not be set up", { ...ended(null), why: "it cannot be set up: EACCES" }, "it cannot be set up: EACCES"],
    ["was killed at its limit", { ...killed(), swap: summary("proof") }, "it was killed at its limit of 14m0s"],
  ])(
    "SW5: a swap check that %s is an error of the check, never green, and the stop says why",
    (_name, outcome, why) => {
      const state = next(swapping, outcome);
      expect(state.stop).toEqual({
        stop: "terminal",
        cause: "check-error",
        step: 'swap check of "test" on the base (iteration 1)',
        ...(why !== undefined && { why }),
      });
      expect(state.swap).toBeNull();
    },
  );

  test.each([
    [
      "the gate's definition",
      { gateChanges: ['file "vitest.config.ts"'] },
      'file "vitest.config.ts" changed from the base',
    ],
    [
      "a git setting",
      { settingChanges: ['git setting "core.fsmonitor"'] },
      'git setting "core.fsmonitor" changed since the run recorded it',
    ],
  ])("SW6: a swap check that changed %s stops the run for a person, whatever its result", (_name, changed, says) => {
    for (const outcome of [reported(summary("proof")), ended(2), killed()]) {
      const state = next(swapping, { ...outcome, ...changed, changedFiles: ["src/a.js"] });
      expect(state.stop).toEqual({
        stop: "needs-person",
        cause: "gate-command-changed",
        step: `swap check of "test" on the base (iteration 1): ${says}`,
      });
      expect(state.swap).toBeNull();
    }
  });

  test.each([
    ["changed a file", { changedFiles: ["src/a.js"] }, '"src/a.js" changed by the command'],
    ["wrote a file", { writtenFiles: ["src/a.js"] }, '"src/a.js" written by the command'],
    [
      "moved HEAD",
      { headMoved: { from: "0123456789abcdef", to: "fedcba9876543210" } },
      "HEAD moved from 0123456 to fedcba9",
    ],
  ])("SW7: a swap check that %s in the run's work tree stops the run for a person", (_name, changed, says) => {
    for (const outcome of [reported(summary("proof")), reported(summary("tests-do-not-detect-change")), ended(2)]) {
      const state = next(swapping, { ...outcome, ...changed });
      expect(state.stop).toEqual({
        stop: "needs-person",
        cause: "gate-changed-files",
        step: `swap check of "test" on the base (iteration 1): ${says}`,
      });
      expect(state.swap).toBeNull();
    }
  });

  test("the swap check needs the test command", () => {
    expect(() => currentStep({ ...swapping, testFirst: { ...swapping.testFirst, command: null } })).toThrow(
      /has no test command/,
    );
  });
});
