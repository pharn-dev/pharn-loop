import { isRunId } from "./run-id.js";
import { CAUSES, isCause, isStop, type StopReason } from "./stops.js";

// The state of one run: one JSON file under the git directory, the only record the driver keeps besides its log. The
// driver resumes from it, so it is validated field by field before anything is read from it.

export const STATE_VERSION = 2;

export const PHASES = ["setup", "entry", "build", "gate", "fix", "stopped"] as const;
export type Phase = (typeof PHASES)[number];

export const STEP_KINDS = ["setup", "entry", "build", "gate", "fix"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** A step: one process the driver starts, the setup command, an agent turn or one gate command. */
export interface Step {
  kind: StepKind;
  /**
   * The agent turn the step belongs to: 0 for the setup command and the entry gate, then 1 for the build turn and its
   * gate, and so on.
   */
  iteration: number;
  command: string;
}

/**
 * A step that has started and not finished. `pid` is set once its process has started, with its start time. Its command
 * runs only after that, so a step whose `pid` is null never ran.
 */
export interface InFlight extends Step {
  seq: number;
  pid: number | null;
  /** When the process `pid` started, so that a later process with the same id is not taken for it. */
  pidStart: string | null;
  startedAt: string;
}

/**
 * A finished step, as the log records it. `exitCode` is null when the process could not be spawned, or when the step was
 * interrupted: its driver was killed during it, so its end and its duration are not known.
 */
export interface StepRecord extends Step {
  seq: number;
  exitCode: number | null;
  spawnError: string | null;
  interrupted: boolean;
  durationMs: number | null;
  /** HEAD of the work tree after the step, null when it could not be read. */
  commit: string | null;
  /** The tree the work tree held after the step (see `Git.tree`), null when it could not be read. */
  tree: string | null;
  startedAt: string;
}

export interface RunState {
  version: typeof STATE_VERSION;
  id: string;
  task: string;
  /** The commit the run started from. */
  base: string;
  /** The tree the work tree held when the run started. */
  baseTree: string;
  /** The run's own worktree, where the setup command, the agent and the gate run. */
  root: string;
  /** The run's branch, checked out in `root`, as a short name: `pharn-loop/<slug>-<suffix>`. */
  branch: string;
  /** The command run once in the worktree before the entry gate, or null when there is none. */
  setup: string | null;
  agent: string;
  gates: string[];
  cap: number;
  phase: Phase;
  iteration: number;
  /** The gate command the current entry or gate round runs next. */
  gateIndex: number;
  /** The exit codes of the current round's finished gate commands. */
  round: number[];
  driverPid: number;
  /** When the driver's process started, null when that could not be read. */
  driverStart: string | null;
  inFlight: InFlight | null;
  steps: StepRecord[];
  stop: StopReason | null;
  /** The commit that squashes the run's iterations, once a green run has made it; null until then. */
  squash: string | null;
  startedAt: string;
}

/** Thrown when a state file cannot be used. The message says which field is wrong. */
export class StateError extends Error {}

/** Parses and validates a state file's text. */
export function parseState(text: string): RunState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new StateError(`not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateState(value);
}

/** Returns `value` as a run state, or throws a StateError naming the first field that is wrong. */
export function validateState(value: unknown): RunState {
  const state = record(value, "the state");
  if (state.version !== STATE_VERSION) {
    throw new StateError(`version is ${JSON.stringify(state.version)}, not ${STATE_VERSION}`);
  }
  if (!isRunId(state.id)) throw new StateError("id is not a run id");
  for (const field of ["task", "base", "baseTree", "root", "branch", "agent", "startedAt"] as const) {
    text(state[field], field);
  }
  textOrNull(state.setup, "setup");
  if (!Array.isArray(state.gates) || state.gates.length === 0) throw new StateError("gates is not a non-empty list");
  for (const [index, gate] of state.gates.entries()) text(gate, `gates[${index}]`);
  count(state.cap, "cap", 1);
  if (!oneOf(PHASES, state.phase)) throw new StateError("phase is not a known phase");
  count(state.iteration, "iteration", 0);
  count(state.gateIndex, "gateIndex", 0);
  if (!Array.isArray(state.round)) throw new StateError("round is not a list");
  for (const [index, code] of state.round.entries()) count(code, `round[${index}]`, 0);
  count(state.driverPid, "driverPid", 1);
  textOrNull(state.driverStart, "driverStart");
  if (state.inFlight !== null) inFlight(state.inFlight);
  if (!Array.isArray(state.steps)) throw new StateError("steps is not a list");
  for (const [index, step] of state.steps.entries()) stepRecord(step, `steps[${index}]`);
  if (state.stop !== null) stop(state.stop);
  if ((state.phase === "stopped") !== (state.stop !== null)) {
    throw new StateError("phase and stop disagree: a run is stopped exactly when it has a stop");
  }
  if (state.phase === "setup" && state.setup === null) throw new StateError("phase is setup, and the run has no setup");
  textOrNull(state.squash, "squash");
  if (state.squash !== null && (state.stop as StopReason | null)?.stop !== "green") {
    throw new StateError("squash is set, and the run did not stop green");
  }
  return state as unknown as RunState;
}

function inFlight(value: unknown): void {
  const step = record(value, "inFlight");
  stepFields(step, "inFlight");
  if (step.pid !== null) count(step.pid, "inFlight.pid", 1);
  textOrNull(step.pidStart, "inFlight.pidStart");
}

function stepRecord(value: unknown, name: string): void {
  const step = record(value, name);
  stepFields(step, name);
  if (step.exitCode !== null) count(step.exitCode, `${name}.exitCode`, 0);
  textOrNull(step.spawnError, `${name}.spawnError`);
  if (typeof step.interrupted !== "boolean") throw new StateError(`${name}.interrupted is not a boolean`);
  if (step.durationMs !== null && (typeof step.durationMs !== "number" || !(step.durationMs >= 0))) {
    throw new StateError(`${name}.durationMs is not a duration`);
  }
  textOrNull(step.commit, `${name}.commit`);
  textOrNull(step.tree, `${name}.tree`);
}

function stepFields(step: Record<string, unknown>, name: string): void {
  count(step.seq, `${name}.seq`, 1);
  if (!oneOf(STEP_KINDS, step.kind)) throw new StateError(`${name}.kind is not a known step kind`);
  count(step.iteration, `${name}.iteration`, 0);
  text(step.command, `${name}.command`);
  text(step.startedAt, `${name}.startedAt`);
}

function stop(value: unknown): void {
  const reason = record(value, "stop");
  if (!isStop(reason.stop)) throw new StateError(`stop.stop ${JSON.stringify(reason.stop)} is not in the stop list`);
  if (!isCause(reason.cause)) {
    throw new StateError(`stop.cause ${JSON.stringify(reason.cause)} is not in the cause list`);
  }
  if (CAUSES[reason.cause] !== reason.stop) {
    throw new StateError(`stop.cause ${reason.cause} belongs to the stop ${CAUSES[reason.cause]}, not ${reason.stop}`);
  }
  text(reason.step, "stop.step");
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StateError(`${name} is not an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): void {
  if (typeof value !== "string") throw new StateError(`${name} is not a string`);
}

function textOrNull(value: unknown, name: string): void {
  if (value !== null) text(value, name);
}

function count(value: unknown, name: string, min: number): void {
  if (!Number.isInteger(value) || (value as number) < min) throw new StateError(`${name} is not an integer >= ${min}`);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && new Set<string>(list).has(value);
}
