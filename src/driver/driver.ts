import { currentStep, next, stepName, stopRun } from "./machine.js";
import type { Ports } from "./ports.js";
import { promptFor } from "./prompt.js";
import { type InFlight, type RunState, STATE_VERSION, type StepRecord } from "./state.js";
import { stopReason } from "./stops.js";

// The driver: it runs the state machine until a stop, one step at a time. Every step goes through the same four
// writes, so a driver killed at any point leaves a state that `resumeRun` can read:
//   1. the state with the step in flight (and again with its process id, once it has started: its command runs only
//      after that write);
//   2. the step runs;
//   3. the state with the step recorded and the transition applied. The state is the source of truth;
//   4. the step appended to the log. A log behind the state is completed from the state on resume.
// After each step the driver records HEAD and the work tree's tree id, so a resume can tell whether the work tree is
// still the one the run left.

export interface RunOptions {
  id: string;
  task: string;
  base: string;
  root: string;
  agent: string;
  gates: string[];
  cap: number;
}

/** Starts a new run and drives it to a stop. */
export async function startRun(options: RunOptions, ports: Ports): Promise<RunState> {
  const state: RunState = {
    version: STATE_VERSION,
    ...options,
    baseTree: ports.tree(options.root),
    gates: [...options.gates],
    phase: "entry",
    iteration: 0,
    gateIndex: 0,
    round: [],
    driverPid: ports.selfPid,
    driverStart: ports.processStart(ports.selfPid),
    inFlight: null,
    steps: [],
    stop: null,
    startedAt: ports.now(),
  };
  ports.store.create(state);
  return drive(state, ports);
}

export type ResumeResult =
  /** The run went on and stopped, or had already stopped: `ran` says which. */
  | { kind: "stopped"; state: RunState; ran: boolean }
  /** The run cannot be resumed now, and `reason` says why. Nothing was changed. */
  | { kind: "refused"; reason: string };

/** Continues a run whose driver is gone, from the last step its state records. */
export async function resumeRun(id: string, ports: Ports): Promise<ResumeResult> {
  let state: RunState;
  try {
    state = ports.store.read(id);
  } catch (error) {
    return { kind: "refused", reason: `cannot read its state: ${error instanceof Error ? error.message : error}` };
  }
  if (state.stop !== null) {
    // A driver killed after recording the stop and before its last log line leaves the log one line short.
    completeLog(state, ports);
    return { kind: "stopped", state, ran: false };
  }
  if (ports.isAlive(state.driverPid, state.driverStart)) {
    return { kind: "refused", reason: `it is still running: its driver is process ${state.driverPid}` };
  }
  const { inFlight } = state;
  if (inFlight !== null && inFlight.pid !== null && ports.isAlive(inFlight.pid, inFlight.pidStart)) {
    return {
      kind: "refused",
      reason: `the process of its step ${stepName(inFlight)} is still running: process ${inFlight.pid}`,
    };
  }
  const self = { driverPid: ports.selfPid, driverStart: ports.processStart(ports.selfPid) };

  // A step in flight with no process id never ran: its command waits until its id is recorded. It is run again.
  if (inFlight !== null && inFlight.pid !== null && (inFlight.kind === "build" || inFlight.kind === "fix")) {
    // A turn that did not finish may have left any change in the work tree, so it cannot be run again or judged. It is
    // recorded as interrupted, so the log shows that it ran.
    completeLog(state, ports);
    const record = interruptedRecord(inFlight, readWorkTree(ports, state.root));
    state = {
      ...state,
      ...self,
      inFlight: null,
      phase: "stopped",
      steps: [...state.steps, record],
      stop: stopReason("interrupted-agent-turn", stepName(inFlight)),
    };
    ports.store.write(state);
    ports.store.appendLog(state.id, record);
    return { kind: "stopped", state, ran: true };
  }

  // The next step, or the gate command that did not finish and is run again, must find the work tree as the last
  // recorded step left it. A work tree changed since, by hand or by another run, is not the one this run built.
  const now = readWorkTree(ports, state.root);
  if (now === null) return { kind: "refused", reason: `its work tree ${state.root} cannot be read` };
  const last = state.steps.at(-1);
  const recorded = last === undefined ? { commit: state.base, tree: state.baseTree } : last;
  if (now.commit !== recorded.commit || now.tree !== recorded.tree) {
    return {
      kind: "refused",
      reason:
        `its work tree ${state.root} changed since the run's last step: HEAD ${now.commit} and tree ${now.tree}, ` +
        `the run recorded HEAD ${recorded.commit} and tree ${recorded.tree}`,
    };
  }
  completeLog(state, ports);
  state = { ...state, ...self, inFlight: null };
  ports.store.write(state);
  return { kind: "stopped", state: await drive(state, ports), ran: true };
}

async function drive(initial: RunState, ports: Ports): Promise<RunState> {
  let state = initial;
  while (state.stop === null) {
    const step = currentStep(state);
    const seq = state.steps.length + 1;
    const startedAt = ports.now();
    // The prompt is written before the turn is recorded in flight: a prompt that cannot be written stops the driver
    // with no turn in flight, and a resume runs the turn, which never started.
    const promptPath =
      step.kind === "build" || step.kind === "fix" ? ports.store.writePrompt(state.id, seq, promptFor(state)) : null;
    let inFlightState: RunState = { ...state, inFlight: { ...step, seq, pid: null, pidStart: null, startedAt } };
    ports.store.write(inFlightState);

    const onStart = (pid: number): void => {
      inFlightState = {
        ...inFlightState,
        inFlight: { ...step, seq, pid, pidStart: ports.processStart(pid), startedAt },
      };
      // The command runs only once this returns. A process id that cannot be recorded stops the driver before the
      // command runs, so a step in flight with no process id never ran.
      ports.store.write(inFlightState);
    };
    const request = { command: step.command, cwd: state.root, output: ports.output, onStart };
    const started = ports.monotonicMs();
    const result =
      promptPath !== null ? await ports.agent.run({ ...request, promptPath }) : await ports.gate.run(request);

    const exitCode = "exitCode" in result ? result.exitCode : null;
    const durationMs = Math.max(0, Math.round(ports.monotonicMs() - started));
    const workTree = readWorkTree(ports, state.root);
    const record: StepRecord = {
      ...step,
      seq,
      exitCode,
      spawnError: "spawnError" in result ? result.spawnError : null,
      interrupted: false,
      durationMs,
      commit: workTree?.commit ?? null,
      tree: workTree?.tree ?? null,
      startedAt,
    };
    // A work tree that cannot be read cannot be judged by any later step.
    const after = workTree === null ? stopRun(state, "git-error", stepName(step)) : next(state, exitCode);
    state = { ...after, inFlight: null, steps: [...state.steps, record] };
    ports.store.write(state);
    ports.store.appendLog(state.id, record);
  }
  return state;
}

/** HEAD and the tree id of the work tree at `root`, or null when git cannot read them. */
function readWorkTree(ports: Ports, root: string): { commit: string; tree: string } | null {
  try {
    return { commit: ports.head(root), tree: ports.tree(root) };
  } catch {
    return null;
  }
}

/** The record of a step whose driver was killed during it: no exit code and no duration are known. */
function interruptedRecord(step: InFlight, workTree: { commit: string; tree: string } | null): StepRecord {
  return {
    kind: step.kind,
    iteration: step.iteration,
    command: step.command,
    seq: step.seq,
    exitCode: null,
    spawnError: null,
    interrupted: true,
    durationMs: null,
    commit: workTree?.commit ?? null,
    tree: workTree?.tree ?? null,
    startedAt: step.startedAt,
  };
}

/**
 * Appends the steps the state records and the log does not: a driver killed between its last two writes. An incomplete
 * last line, from a write that failed partway, is dropped first, so every line stays one record.
 */
function completeLog(state: RunState, ports: Ports): void {
  for (const step of state.steps.slice(ports.store.repairLog(state.id))) ports.store.appendLog(state.id, step);
}
