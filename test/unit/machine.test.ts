// Every edge of the state machine as a pure transition. The same edges run against real processes in
// test/driver/transitions.test.ts.
import { describe, expect, test } from "vitest";
import { cannotStart, currentStep, next, stepName } from "../../src/driver/machine.js";
import type { RunState } from "../../src/driver/state.js";
import { sampleState } from "../support/sample-state.js";

/** Applies the exit codes in order, from `state`. */
function play(state: RunState, ...exitCodes: (number | null)[]): RunState {
  return exitCodes.reduce<RunState>((current, code) => next(current, code), state);
}

describe("setup", () => {
  const settingUp = sampleState({ phase: "setup", setup: "pnpm install --frozen-lockfile" });

  test("S1: a setup command that exits 0 starts the entry round at its first command", () => {
    const state = next(settingUp, 0);
    expect(state).toMatchObject({ phase: "entry", iteration: 0, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({ kind: "entry", iteration: 0, command: "lint" });
  });

  test.each([[1], [126], [127], [null]])(
    "S2: a setup command that ends with %s stops the run blocked at entry",
    (code) => {
      expect(next(settingUp, code).stop).toEqual({
        stop: "blocked-at-entry",
        cause: "setup-failed",
        step: 'setup "pnpm install --frozen-lockfile"',
      });
    },
  );

  test("the setup step runs the setup command, at iteration 0", () => {
    expect(currentStep(settingUp)).toEqual({ kind: "setup", iteration: 0, command: "pnpm install --frozen-lockfile" });
  });

  test("a state in the setup phase with no setup command is refused", () => {
    expect(() => currentStep(sampleState({ phase: "setup" }))).toThrow("has no setup command");
  });
});

describe("entry", () => {
  test("E1: a finished command that is not the last moves to the next command of the round", () => {
    const state = next(sampleState(), 1);
    expect(state).toMatchObject({ phase: "entry", gateIndex: 1, round: [1], stop: null });
    expect(currentStep(state)).toEqual({ kind: "entry", iteration: 0, command: "test" });
  });

  test("E2: a green entry round starts the build turn, iteration 1", () => {
    const state = play(sampleState(), 0, 0);
    expect(state).toMatchObject({ phase: "build", iteration: 1, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({ kind: "build", iteration: 1, command: "agent --headless" });
  });

  test("E3: a red command on the base stops the run blocked at entry and names every red command", () => {
    const state = play(sampleState({ gates: ["lint", "test", "types"] }), 1, 0, 2);
    expect(state.phase).toBe("stopped");
    expect(state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "base-red",
      step: 'entry gate: "lint" exited 1, "types" exited 2',
    });
  });

  test.each([[126], [127], [null]])("E4: exit %s at entry is a gate error, the round stops at once", (code) => {
    const state = next(sampleState(), code);
    expect(state.stop).toEqual({ stop: "terminal", cause: "gate-error", step: 'entry gate "lint"' });
  });
});

describe("agent turns", () => {
  const building = sampleState({ phase: "build", iteration: 1 });
  const fixing = sampleState({ phase: "fix", iteration: 2 });

  test.each([
    ["build", building],
    ["fix", fixing],
  ])("E5: a %s turn that exits 0 starts a gate round at its first command", (_kind, state) => {
    const after = next(state, 0);
    expect(after).toMatchObject({ phase: "gate", iteration: state.iteration, gateIndex: 0, round: [], stop: null });
    expect(currentStep(after)).toEqual({ kind: "gate", iteration: state.iteration, command: "lint" });
  });

  test.each([[1], [2], [126], [127], [null]])("E6: a build turn that ends with %s stops the run terminal", (code) => {
    expect(next(building, code).stop).toEqual({ stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
  });

  test.each([[1], [127], [null]])("E7: a fix turn that ends with %s stops the run terminal", (code) => {
    expect(next(fixing, code).stop).toEqual({ stop: "terminal", cause: "agent-failed", step: "fix (iteration 2)" });
  });

  test.each([
    ["build", building, "build (iteration 1)"],
    ["fix", fixing, "fix (iteration 2)"],
  ])("E11: a %s turn killed at its time limit stops the run terminal, whatever its exit code", (_kind, state, step) => {
    for (const code of [0, 143, 137, null]) {
      expect(next(state, code, true).stop).toEqual({ stop: "terminal", cause: "agent-timeout", step });
    }
  });

  test("a gate step is never taken for a timed-out turn", () => {
    expect(next(sampleState({ phase: "gate", iteration: 1, gates: ["lint"] }), 0, true).stop?.cause).toBe(
      "gate-passed",
    );
  });
});

describe("gate rounds", () => {
  const gating = (iteration: number) => sampleState({ phase: "gate", iteration });

  test("E1: a gate round runs every command, a red one included", () => {
    expect(next(gating(1), 1)).toMatchObject({ phase: "gate", gateIndex: 1, round: [1], stop: null });
  });

  test("E4: a gate command that cannot start stops the run terminal, even after a red command", () => {
    expect(play(gating(1), 1, 127).stop).toEqual({
      stop: "terminal",
      cause: "gate-error",
      step: 'gate "test" (iteration 1)',
    });
  });

  test("E8: a green gate round ends the run green", () => {
    const state = play(gating(2), 0, 0);
    expect(state.phase).toBe("stopped");
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
  });

  test.each([[1], [2]])("E9: a red round after iteration %s, under the cap of 3, starts a fix turn", (iteration) => {
    const state = play(gating(iteration), 0, 1);
    expect(state).toMatchObject({ phase: "fix", iteration: iteration + 1, gateIndex: 0, round: [], stop: null });
    expect(currentStep(state)).toEqual({ kind: "fix", iteration: iteration + 1, command: "agent --headless" });
  });

  test("E10: a red round at the cap stops the run: no fourth agent turn", () => {
    const state = play(gating(3), 2, 0);
    expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: 'gate (iteration 3): "lint" exited 2' });
  });

  test("a whole run: red after the build, green after the fix", () => {
    const state = play(sampleState(), 0, 0, 0, 0, 1, 0, 0, 0);
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
  });

  test("a whole run that never gets green stops at the cap after three agent turns", () => {
    // entry, then three times: agent turn, red gate round.
    const state = play(sampleState(), 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    expect(state.stop?.cause).toBe("iteration-cap");
    expect(state.iteration).toBe(3);
  });
});

describe("stopped runs", () => {
  test("a stopped run has no next step", () => {
    const state = next(sampleState(), 127);
    expect(() => currentStep(state)).toThrow("has stopped");
    expect(() => next(state, 0)).toThrow("has stopped");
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
    expect(stepName({ kind: "setup", iteration: 0, command: "pnpm i" })).toBe('setup "pnpm i"');
    expect(stepName({ kind: "setup", iteration: 0, command: "pnpm i" })).toBe('setup "pnpm i"');
    expect(stepName({ kind: "entry", iteration: 0, command: 'say "hi"' })).toBe('entry gate "say \\"hi\\""');
    expect(stepName({ kind: "gate", iteration: 2, command: "test" })).toBe('gate "test" (iteration 2)');
    expect(stepName({ kind: "build", iteration: 1, command: "agent" })).toBe("build (iteration 1)");
    expect(stepName({ kind: "fix", iteration: 3, command: "agent" })).toBe("fix (iteration 3)");
  });
});
