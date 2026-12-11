import type { RunState, Step, StepKind } from "./state.js";
import { type Cause, stopReason } from "./stops.js";

// The state machine. `next` is pure: it reads the state and the exit code of the step that just finished, and returns
// the next state. It never sees a process's output, so no transition can depend on text.
//
//   S1  setup                               0                      entry, command 1
//   S2  setup                               not 0, cannot-start    blocked-at-entry (setup-failed)
//   E1  entry or gate, more commands left   any but cannot-start   same phase, next command
//   E2  entry, round done                   all 0                  build, iteration 1
//   E3  entry, round done                   any not 0              blocked-at-entry (base-red)
//   E4  entry or gate                       cannot-start           terminal (gate-error)
//   E11 build or fix                        killed at time limit   terminal (agent-timeout)
//   E5  build or fix                        0                      gate, command 1
//   E6  build                               not 0, cannot-start    terminal (agent-failed)
//   E7  fix                                 not 0, cannot-start    terminal (agent-failed)
//   E8  gate, round done                    all 0                  green (gate-passed)
//   E9  gate, round done                    red, iteration < cap   fix, iteration + 1
//   E10 gate, round done                    red, iteration = cap   cap (iteration-cap)
//
// E11 is checked first: a turn killed at its time limit stops the run whatever its exit code, because the port says
// it killed the turn, not because of what the turn printed.
//
// One stop does not come from an exit code: when the driver cannot commit an agent turn, or HEAD or the work tree cannot
// be read after a step, the driver stops the run terminal (git-error), because no later step could be judged against it.

/**
 * Exit codes that mean a command could not start. Every command runs through `sh -c`, and sh reports a command that is
 * not executable as 126 and one that is not found as 127. A spawn failure has no exit code at all (null).
 */
const CANNOT_START: ReadonlySet<number> = new Set([126, 127]);

export function cannotStart(exitCode: number | null): boolean {
  return exitCode === null || CANNOT_START.has(exitCode);
}

/** The step the driver runs next in `state`. A stopped run has none. */
export function currentStep(state: RunState): Step {
  switch (state.phase) {
    case "setup":
      if (state.setup === null) throw new Error(`run ${state.id} has no setup command`);
      return { kind: "setup", iteration: 0, command: state.setup };
    case "entry":
    case "gate":
      return { kind: state.phase, iteration: state.iteration, command: gateAt(state, state.gateIndex) };
    case "build":
    case "fix":
      return { kind: state.phase, iteration: state.iteration, command: state.agent };
    case "stopped":
      throw new Error(`run ${state.id} has stopped: it has no next step`);
  }
}

/**
 * The state after the current step finished with `exitCode` (null: the process could not be spawned). `timedOut` is
 * true when the step was an agent turn killed at its time limit.
 */
export function next(state: RunState, exitCode: number | null, timedOut = false): RunState {
  const step = currentStep(state);
  if (step.kind === "setup") {
    if (exitCode !== 0) return stopRun(state, "setup-failed", stepName(step)); // S2
    return { ...state, phase: "entry", gateIndex: 0, round: [] }; // S1
  }
  if (step.kind === "build" || step.kind === "fix") {
    if (timedOut) return stopRun(state, "agent-timeout", stepName(step)); // E11
    if (exitCode !== 0) return stopRun(state, "agent-failed", stepName(step)); // E6, E7
    return { ...state, phase: "gate", gateIndex: 0, round: [] }; // E5
  }
  if (exitCode === null || cannotStart(exitCode)) return stopRun(state, "gate-error", stepName(step)); // E4
  const round = [...state.round, exitCode];
  if (round.length < state.gates.length) return { ...state, gateIndex: state.gateIndex + 1, round }; // E1
  const red = redCommands(state, round);
  if (step.kind === "entry") {
    if (red.length === 0) return { ...state, phase: "build", iteration: 1, gateIndex: 0, round: [] }; // E2
    return stopRun(state, "base-red", `entry gate: ${red.join(", ")}`); // E3
  }
  if (red.length === 0) return stopRun(state, "gate-passed", `gate (iteration ${state.iteration})`); // E8
  if (state.iteration < state.cap) {
    return { ...state, phase: "fix", iteration: state.iteration + 1, gateIndex: 0, round: [] }; // E9
  }
  return stopRun(state, "iteration-cap", `gate (iteration ${state.iteration}): ${red.join(", ")}`); // E10
}

/** How a step is named in a stop reason: `build (iteration 1)`, `gate "pnpm test" (iteration 2)`. */
export function stepName(step: Step): string {
  const kinds: Record<StepKind, string> = {
    setup: `setup ${JSON.stringify(step.command)}`,
    entry: `entry gate ${JSON.stringify(step.command)}`,
    gate: `gate ${JSON.stringify(step.command)} (iteration ${step.iteration})`,
    build: `build (iteration ${step.iteration})`,
    fix: `fix (iteration ${step.iteration})`,
  };
  return kinds[step.kind];
}

/** The state stopped with `cause` at the step named `step`. */
export function stopRun(state: RunState, cause: Cause, step: string): RunState {
  return { ...state, phase: "stopped", gateIndex: 0, round: [], stop: stopReason(cause, step) };
}

/** The red commands of a finished round, each as `"<command>" exited <code>`. */
function redCommands(state: RunState, round: readonly number[]): string[] {
  const red: string[] = [];
  for (const [index, code] of round.entries()) {
    if (code !== 0) red.push(`${JSON.stringify(gateAt(state, index))} exited ${code}`);
  }
  return red;
}

function gateAt(state: RunState, index: number): string {
  const command = state.gates[index];
  if (command === undefined) throw new Error(`run ${state.id} has no gate command ${index + 1}`);
  return command;
}
