import { CHECK_TIMEOUT_MS, gateTimeoutMs } from "./gate-timeout.js";
import type { PersonFix, RoundEntry, RunState, Step, StepKind, StepRecord } from "./state.js";
import { type Cause, stopReason } from "./stops.js";

// The state machine. `next` is pure: it reads the state and how the step that just finished ended, and returns the
// next state. It never sees a process's output, so no transition can depend on text.
//
//   S1  setup                               0                      entry, command 1
//   S2  setup                               not 0, cannot-start    blocked-at-entry (setup-failed)
//   S3  setup                               0, and the work tree   blocked-at-entry (gate-changed-at-entry)
//                                           changes a watched
//                                           script, key or file
//   E1  entry or gate, more commands left   any but cannot-start   same phase, next command (not after a kill
//                                                                  at entry: that ends the entry round)
//   E2  entry, round done                   all 0                  entry check, gate timeouts measured
//   E3  entry, round done                   any not 0              blocked-at-entry (base-red)
//   E3u entry, round done                   none red, any killed   blocked-at-entry (base-unmeasured)
//   E4  entry or gate                       cannot-start           terminal (gate-error)
//   E15 entry                               any other, and the     blocked-at-entry (gate-changed-at-entry)
//                                           work tree changes a
//                                           watched script, key
//                                           or file
//   E16 gate                                any other, and the     needs-person (gate-command-changed)
//                                           work tree changes a
//                                           watched script, key
//                                           or file
//   E11 build or fix                        killed at time limit,  terminal (agent-timeout)
//                                           the run's second
//   E13 build                               0, asked questions     needs-person (task-unclear)
//                                           and changed no file
//   E14 build or fix                        0, or killed at time   needs-person (gate-command-changed)
//                                           limit the run's first,
//                                           and the run's commits
//                                           change a watched
//                                           script, key or file
//   E12 build or fix                        0, or killed at time   fix, iteration + 1, or cap (iteration-cap) at
//                                           limit the run's first, the cap: the gate does not run
//                                           and the run's commits
//                                           hold the base's tree
//   E11 build or fix                        killed at time limit,  gate, command 1
//                                           the run's first
//   E5  build or fix                        0                      gate, command 1
//   E6  build                               not 0, cannot-start    terminal (agent-failed)
//   E7  fix                                 not 0, cannot-start    terminal (agent-failed)
//   E8  gate, round done                    all 0                  check
//   E9  gate, round done                    red, iteration < cap   fix, iteration + 1
//   E10 gate, round done                    red, iteration = cap   cap (iteration-cap)
//   C0  entry check                         0, or 1 for no change  build, iteration 1
//   C0r entry check                         1, other errors        blocked-at-entry (base-red)
//   C0m entry check                         no coverage report     blocked-at-entry (coverage-missing)
//   C1  check                               0                      green (gate-passed)
//   C2p check                               1, asks for a person   needs-person (review-requested, split-requested)
//   C2  check                               1, iteration < cap     fix, iteration + 1
//   C2  check                               1, iteration = cap     cap (iteration-cap)
//   C2m check                               no coverage report     as C2: red
//   C2s check                               report not for change  as C2: red
//   C3  check, entry check                  any other, killed      terminal (check-error)
//   A1  stopped (task-unclear), no answers  a person's answers     build, same iteration, the answers kept
//
// E11 is checked first, whatever the turn's exit code: the port says it killed the turn. The first turn of a run killed
// at its time limit goes to the gate, which judges what it left as it judges any other turn. The second, in a row or
// not, stops the run. E12 comes before the gate: a turn after which the run's commits hold the base's tree left no
// change, and a run with no change is never green, whatever the gate and the check would say. The driver decides it
// from git, the tree it records once the turn is committed against the one the run started from, never from the check,
// whose tool may only warn about an empty change (CORE-804). E13 comes before E12: a build turn that exited 0 and replied
// with questions instead of a change, and left the work tree as the last step did, asks a person about the task. The
// driver knows it from one validated field of the agent port and from git, never from the message; it does not commit
// that turn. A fix turn's questions are not read, nor those of a turn that changed a file. A1 is `withAnswers`: `answerRun`
// applies it to a run stopped on E13, once, and the build turn runs again with the answers in its prompt.
// E14 comes after E13, since a turn that asked committed nothing, and before E12 and the gate: a turn that changed how
// the gate runs, a package script a gate command calls, a package.json key of the gate's tools or a gate file, is not
// judged by the gate it changed. A person decides. S3, E15 and E16 hold every other step but the check to the same
// rule, after the work tree it leaves, so no later command reads a change: a command that rewrites a gate file in a
// round that would end green stops the run all the same. S3 and E15 run on the base, before any agent turn, so the
// project's own commands changed the gate: the run is blocked at entry. They come after S2 and E4, which say the
// command did not run as it should. The driver decides each from the list the `gateChanges` port returns for the
// work tree, read with git, and never from the entries' text: it only counts them.
// The turn that asked is not an iteration: the next build turn is iteration 1 again. One that asks again after the
// answers stops on E13 too, and the run takes no second round. A gate command killed at its time limit is unmeasured: it
// counts as red in its round, so a run never ends green on it, and on the base it blocks the run. At entry each gate
// command runs under the run's entry limit; E2 sets the limit of each one for the rest of the run from its duration
// there (gate-timeout.ts). The check runs only after a green round: it reads the coverage report the gate commands
// wrote, which a red round may not have written. Its tool answers 0 for pass, 1 for fail and 2 for an error of its own,
// so only 1 sends the run to a fix turn: an error of the check is not a red gate an agent could fix. Nor is a red check
// whose report asks for a review or a split of the change: C2p comes before the cap and before any fix turn, and
// decides from the one field the port sets, never from the report. The check also runs once at entry, on the base, at
// iteration 0: an error of its own that the base already has, or a coverage report the gate commands do not write,
// stops the run before any agent turn. A round that leaves no coverage report is never green: the report is removed
// before each round, the port says so without starting the tool, on the base it blocks the run, later it is red.
//
// Two stops do not come from an exit code. When the driver cannot commit an agent turn, or HEAD or the work tree cannot
// be read after a step, the driver stops the run terminal (git-error), because no later step could be judged against it.
// When the agent port says, before a run's first step, that it does not start the run's agent, `startRun` stops the run
// blocked-at-entry (agent-unsupported), not `next`.

/** How the step that just finished ended. */
export interface StepOutcome {
  /** The exit code, or null when the process could not be spawned. */
  exitCode: number | null;
  /** True when the step was killed at its time limit. */
  timedOut: boolean;
  durationMs: number;
  /** True when the step was the check and the gate commands left no coverage report for it: it did not start. */
  coverageMissing: boolean;
  /**
   * True when the step was the check and the coverage report holds no record of the lines the run added to a source file
   * it changed: it did not start.
   */
  coverageStale: boolean;
  /** True when the step was the check and it exited 1 only because there was no change to measure. */
  noChange: boolean;
  /** What the step asked of a person, when it was the check and exited 1; else null. */
  needsPerson: PersonFix | null;
  /** True when the step was an agent turn and, once it was committed, the run's commits held the base's tree. */
  holdsBaseTree: boolean;
  /**
   * True when the step was an agent turn that exited 0, was not killed, replied with questions the agent port validated,
   * and left HEAD and the work tree as the last step did. It was not committed.
   */
  asked: boolean;
  /**
   * For any step but the check, and an agent turn only once it is committed, what the work tree then changed of the
   * gate's definition from the base, as the `gateChanges` port named it; empty for the check and when nothing changed.
   * Only counted, never read.
   */
  gateChanges: readonly string[];
}

/** The most entries of a turn's gate changes a stop names; the rest are counted. */
export const MAX_NAMED_CHANGES = 5;

/** The exit code of a check that ran and found the change red. */
const CHECK_RED = 1;

/** Why a run stops when its check asks for a person. */
const PERSON_CAUSES = {
  review: "review-requested",
  split: "split-requested",
} as const satisfies Record<PersonFix, Cause>;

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
      return { kind: "setup", iteration: 0, command: state.setup, timeoutMs: null };
    case "entry":
    case "gate":
      return {
        kind: state.phase,
        iteration: state.iteration,
        command: gateAt(state, state.gateIndex),
        timeoutMs: limitAt(state, state.phase, state.gateIndex),
      };
    case "check":
      return { kind: "check", iteration: state.iteration, command: state.checker.command, timeoutMs: CHECK_TIMEOUT_MS };
    case "build":
    case "fix":
      return { kind: state.phase, iteration: state.iteration, command: state.agent, timeoutMs: state.agentTimeoutMs };
    case "stopped":
      throw new Error(`run ${state.id} has stopped: it has no next step`);
  }
}

/** The state after the current step finished as `outcome` says. */
export function next(state: RunState, outcome: StepOutcome): RunState {
  const step = currentStep(state);
  const { exitCode, timedOut } = outcome;
  if (step.kind === "setup") {
    if (exitCode !== 0) return stopRun(state, "setup-failed", stepName(step)); // S2
    if (outcome.gateChanges.length > 0) {
      return stopRun(state, "gate-changed-at-entry", gateChangesStep(step, outcome.gateChanges)); // S3
    }
    return { ...state, phase: "entry", gateIndex: 0, round: [] }; // S1
  }
  if (step.kind === "build" || step.kind === "fix") {
    if (timedOut && hasTimedOutTurn(state)) return stopRun(state, "agent-timeout", stepName(step)); // E11
    if (!timedOut && exitCode !== 0) return stopRun(state, "agent-failed", stepName(step)); // E6, E7
    if (step.kind === "build" && outcome.asked) return stopRun(state, "task-unclear", stepName(step)); // E13
    if (outcome.gateChanges.length > 0) {
      return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome.gateChanges)); // E14
    }
    if (outcome.holdsBaseTree) return redGate(state, `${stepName(step)}: ${EMPTY_CHANGE}`); // E12
    return { ...state, phase: "gate", gateIndex: 0, round: [] }; // E5, E11
  }
  if (step.kind === "check") {
    const entry = state.iteration === 0;
    const where = entry ? "entry check" : `check (iteration ${state.iteration})`;
    if (outcome.coverageMissing) {
      const missing = `${where}: the coverage report ${JSON.stringify(state.coverage)} is missing or empty`;
      return entry ? stopRun(state, "coverage-missing", missing) : redGate(state, missing); // C0m, C2m
    }
    // Never at entry: there the work tree is the base, so the run changed no file yet.
    if (outcome.coverageStale) {
      return redGate(
        state,
        `${where}: the coverage report ${JSON.stringify(state.coverage)} has no record of lines the run added`,
      ); // C2s
    }
    // At entry the work tree is the base, so there is no change to measure: a check red for that alone passes there,
    // as a base with a coverage threshold makes it. After a round the run's commits hold a change, since a turn that
    // left none never reaches the gate (E12): a check red for no change to measure there stays red.
    const passedEntry = entry && !timedOut && exitCode === CHECK_RED && outcome.noChange;
    if ((!timedOut && exitCode === 0) || passedEntry) {
      if (entry) return { ...state, phase: "build", iteration: 1, gateIndex: 0, round: [] }; // C0
      return stopRun(state, "gate-passed", `gate (iteration ${state.iteration})`); // C1
    }
    if (!timedOut && exitCode === CHECK_RED) {
      const red = `${where}: ${JSON.stringify(step.command)} exited ${exitCode}`;
      if (entry) return stopRun(state, "base-red", red); // C0r
      if (outcome.needsPerson !== null) return stopRun(state, PERSON_CAUSES[outcome.needsPerson], red); // C2p
      return redGate(state, red); // C2
    }
    return stopRun(state, "check-error", stepName(step)); // C3
  }
  if (exitCode === null || (!timedOut && cannotStart(exitCode))) return stopRun(state, "gate-error", stepName(step)); // E4
  if (outcome.gateChanges.length > 0) {
    const cause = step.kind === "entry" ? "gate-changed-at-entry" : "gate-command-changed";
    return stopRun(state, cause, gateChangesStep(step, outcome.gateChanges)); // E15, E16
  }
  const round = [...state.round, { exitCode, timedOut, durationMs: outcome.durationMs }];
  // At entry a command killed at its limit ends the round: the run is blocked whatever the others do, and each of them
  // could take the whole entry limit too.
  const roundDone = round.length === state.gates.length || (step.kind === "entry" && timedOut);
  if (!roundDone) return { ...state, gateIndex: state.gateIndex + 1, round }; // E1
  const failed = failedCommands(state, step.kind, round);
  if (step.kind === "entry") {
    if (failed.length === 0) {
      const gateTimeoutsMs = round.map((entry) => gateTimeoutMs(entry.durationMs, state.gateFloorMs));
      return { ...state, phase: "check", gateIndex: 0, round: [], gateTimeoutsMs }; // E2
    }
    const red = round.some((entry) => !entry.timedOut && entry.exitCode !== 0);
    return stopRun(state, red ? "base-red" : "base-unmeasured", `entry gate: ${failed.join(", ")}`); // E3, E3u
  }
  if (failed.length === 0) return { ...state, phase: "check", gateIndex: 0, round: [] }; // E8
  return redGate(state, `gate (iteration ${state.iteration}): ${failed.join(", ")}`); // E9, E10
}

/**
 * The state after a person answered the questions of a run stopped on them (A1): the build turn again, at the same
 * iteration, with `text` and the questions of the turn that asked kept for every later prompt. It takes only a run
 * stopped needs-person (task-unclear) that has no answers yet.
 */
export function withAnswers(state: RunState, text: string): RunState {
  const asked = state.steps.at(-1)?.questions ?? null;
  if (state.stop?.cause !== "task-unclear" || asked === null) {
    throw new Error(`run ${state.id} did not stop on questions: it takes no answers`);
  }
  if (state.answers !== null) throw new Error(`run ${state.id} has its answers already`);
  return {
    ...state,
    phase: "build",
    stop: null,
    gateIndex: 0,
    round: [],
    answers: { questions: [...asked], text },
  };
}

/**
 * How a stop on S3, E14, E15 or E16 names its step: `build (iteration 1): package.json script "test", file
 * "vitest.config.ts" changed from the base`, with at most MAX_NAMED_CHANGES entries named and the rest counted.
 */
function gateChangesStep(step: Step, changes: readonly string[]): string {
  const more = changes.length - MAX_NAMED_CHANGES;
  const named = changes.slice(0, MAX_NAMED_CHANGES).join(", ");
  return `${stepName(step)}: ${named}${more > 0 ? `, and ${more} more` : ""} changed from the base`;
}

/** True when an agent turn of the run was already killed at its time limit. */
function hasTimedOutTurn(state: RunState): boolean {
  return state.steps.some((step) => step.timedOut && (step.kind === "build" || step.kind === "fix"));
}

/** Why a turn after which the run's commits hold the base's tree is red (E12). */
export const EMPTY_CHANGE = "the run's commits hold no change from the base";

/**
 * True when `step` is an agent turn after which the run's commits held the base's tree: it left no change (E12). The
 * driver commits a turn's whole work tree before it reads the tree it records, so that tree is the turn's commit's, and
 * the run's `baseTree` is the base's: the run's worktree was new when it was read.
 */
export function holdsBaseTree(state: Pick<RunState, "baseTree">, step: StepRecord): boolean {
  return (step.kind === "build" || step.kind === "fix") && step.tree !== null && step.tree === state.baseTree;
}

/** The state after a red gate: a fix turn while the cap allows one, else the cap. `step` names what was red. */
function redGate(state: RunState, step: string): RunState {
  if (state.iteration < state.cap) {
    return { ...state, phase: "fix", iteration: state.iteration + 1, gateIndex: 0, round: [] }; // E9, C2
  }
  return stopRun(state, "iteration-cap", step); // E10, C2
}

/**
 * How a step is named in a stop reason: `build (iteration 1)`, `gate "pnpm test" (iteration 2)`. The check at
 * iteration 0 is the one at entry.
 */
export function stepName(step: Step): string {
  const kinds: Record<StepKind, string> = {
    setup: `setup ${JSON.stringify(step.command)}`,
    entry: `entry gate ${JSON.stringify(step.command)}`,
    gate: `gate ${JSON.stringify(step.command)} (iteration ${step.iteration})`,
    check:
      step.iteration === 0
        ? `entry check ${JSON.stringify(step.command)}`
        : `check ${JSON.stringify(step.command)} (iteration ${step.iteration})`,
    build: `build (iteration ${step.iteration})`,
    fix: `fix (iteration ${step.iteration})`,
  };
  return kinds[step.kind];
}

/** The state stopped with `cause` at the step named `step`. */
export function stopRun(state: RunState, cause: Cause, step: string): RunState {
  return { ...state, phase: "stopped", gateIndex: 0, round: [], stop: stopReason(cause, step) };
}

/**
 * The commands of a finished round that are not green, each as `"<command>" exited <code>` or, when it was killed at
 * its time limit, `"<command>" unmeasured: killed at its limit of <limit>`.
 */
function failedCommands(state: RunState, kind: "entry" | "gate", round: readonly RoundEntry[]): string[] {
  const failed: string[] = [];
  for (const [index, entry] of round.entries()) {
    const command = JSON.stringify(gateAt(state, index));
    if (entry.timedOut)
      failed.push(`${command} unmeasured: killed at its limit of ${duration(limitAt(state, kind, index))}`);
    else if (entry.exitCode !== 0) failed.push(`${command} exited ${entry.exitCode}`);
  }
  return failed;
}

function gateAt(state: RunState, index: number): string {
  const command = state.gates[index];
  if (command === undefined) throw new Error(`run ${state.id} has no gate command ${index + 1}`);
  return command;
}

/** The time limit of gate command `index`: the entry limit at entry, then the one measured there. */
function limitAt(state: RunState, kind: "entry" | "gate", index: number): number {
  if (kind === "entry") return state.entryTimeoutMs;
  const limit = state.gateTimeoutsMs?.[index];
  if (limit === undefined) throw new Error(`run ${state.id} has no measured time limit for gate command ${index + 1}`);
  return limit;
}

/** A duration as `300ms`, `45s`, `2m0s` or `1h0m5s`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}
