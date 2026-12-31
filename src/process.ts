import { spawn } from "node:child_process";
import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import { constants } from "node:os";
import type { Writable } from "node:stream";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";
import type { LeftRunning, ProcessResult } from "./driver/ports.js";
import { besideOthers, closeMark, endLeftOf, killLeft, type Mark, newMark } from "./left-running.js";
import { escapedFrom, type ProcessEntry, processTable } from "./process-table.js";

// Starts the processes of a run: the gate and setup commands, the agent and the gits of a turn's commit. Every process
// is held until the driver has recorded its process id: a shell first waits for "go" on descriptor 3, and exits without
// running anything when the driver closes it instead, or dies. So a step whose process id the state does not hold never
// ran, and a resume can run it. Then the shell replaces itself with the program, given as an argument list: no argument
// is ever joined into a command line.
//
// An agent runs in a process group of its own, so that the whole tree it started can be killed: at its time limit, and
// after it exits, so that nothing it left behind changes the work tree once the turn is committed. At the time limit the
// processes it started outside the group, in a session of their own, are killed with it: the run goes on after such a
// turn, and one of them would change the work tree under the gate. They are found by their parents, so one whose parent
// had already ended by then is not. A signal that would
// stop the driver (SIGINT, SIGTERM, SIGHUP) is passed on to that group first, because a terminal sends it to the
// driver's group only. The driver then waits for the agent to exit, kills the group with SIGKILL if it has not exited
// after the grace, or at once on a second signal, and only then stops as the signal asks: an agent that ignores the
// signal does not outlive its driver. The gits of a turn's commit run one after another under one hold on those signals
// (SignalHold), so that none is lost between two of them. A driver killed with SIGKILL cannot pass anything on: its
// agent runs on, and a resume waits for it. A gate command, the setup command and the check run in a group of their own
// too, killed once the process exits: what one leaves running in the background cannot write after the driver's checks
// of it. So does each git of the driver's commit of a turn that may start a filter, or that reads or moves a ref, but its process id is not recorded:
// a driver killed with SIGKILL leaves it running, and a resume does not wait for it.
const HOLDS = {
  3: 'IFS= read -r go <&3 && [ "$go" = go ] || exit 125; exec 3<&-; exec "$@"',
  4: 'IFS= read -r go <&4 && [ "$go" = go ] || exit 125; exec 4<&-; exec "$@"',
} as const;

/** How long a process group killed at its time limit, or by a signal to the driver, gets before SIGKILL. */
export const KILL_GRACE_MS = 5_000;
/** How long the driver waits for the output streams to close once the process has exited and its group is killed. */
const CLOSE_WAIT_MS = 2_000;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** The longest line of standard output handed on as one line, in characters: 64 MiB. A longer one is dropped. */
export const MAX_LINE_CHARS = 64 * 1024 * 1024;

export interface ProcessSpec {
  /** The program and its arguments. */
  argv: readonly [string, ...string[]];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A descriptor to read standard input from, or "ignore" for none. */
  stdin: number | "ignore";
  /** Receives standard output and standard error as they arrive. */
  output: (chunk: string) => void;
  /** A descriptor standard output goes to, byte for byte, in place of `output`, the transcript and `onStdoutLine`. */
  stdout?: number;
  /** False to keep standard output from `output`: it then goes to the transcript and `onStdoutLine` only. */
  echoStdout?: boolean;
  /** Called with the process id once it has started; the program runs only after it returns. A throw stops it. */
  onStart: (pid: number) => void;
  /** Where standard output is copied, created with mode 0600; null for nowhere. */
  transcript?: string | null;
  /** Copies standard error to the transcript too. */
  transcriptStderr?: boolean;
  /**
   * Receives standard output one line at a time, without its newline; null for no one. Standard output is never kept
   * whole: only the line that has not ended yet is held, and a line past `maxLineChars` is dropped.
   */
  onStdoutLine?: ((line: string) => void) | null;
  /** The longest line `onStdoutLine` receives, in characters. */
  maxLineChars?: number;
  /** Called for each line dropped past `maxLineChars`, where `onStdoutLine` would have received it. */
  onStdoutLineDropped?: (() => void) | null;
  /**
   * Kills the process group past this time, and the processes it started outside the group; null for no limit. Only for a
   * process in its own group.
   */
  timeoutMs?: number | null;
  /**
   * Passes a signal that stops the driver on to what the process started outside its group too, as at the time limit: for a
   * program that starts its own children so, as pharn-guard starts the swap check's base run. Only for a process in its own
   * group.
   */
  signalsAll?: boolean;
  /** Runs the process in a process group of its own, killed after the process exits. */
  ownGroup?: boolean;
  /** The mark the process and all it starts get, by which what it leaves running is told: none by default. */
  mark?: Mark;
  /** The hold on the signals that stop the driver which this process shares with others; one of its own by default. */
  signals?: SignalHold;
  graceMs?: number;
}

/**
 * The signals that stop the driver (FORWARDED_SIGNALS), taken from the system from `holdSignals` to `release`, for
 * processes that run one after another. Node hands a signal to its listeners on a later turn of the event loop, and one
 * whose last listener is removed before that turn is lost: the driver goes on as if none had come. So the listeners
 * stay between two processes of one step (CORE-1546).
 */
export interface SignalHold {
  /** What gets a signal while a process runs. Null when none does: the driver then stops at once. */
  forward: ((signal: NodeJS.Signals) => void) | null;
  /** What goes before the driver stops: the signal ends its process with no `finally` run. */
  cleanups: Set<() => void>;
  /** Stops the driver as `signal` asks, once each of `cleanups` has run. */
  stop: (signal: NodeJS.Signals) => void;
  /** Gives the signals back to the system, once those that have arrived are handed on. */
  release: () => Promise<void>;
}

/** Takes the signals that stop the driver: see SignalHold. */
export function holdSignals(): SignalHold {
  const hold: SignalHold = {
    forward: null,
    cleanups: new Set(),
    stop: (signal) => {
      remove();
      for (const clean of hold.cleanups) {
        try {
          clean();
        } catch {
          // The driver stops all the same.
        }
      }
      process.kill(process.pid, signal);
    },
    release: async () => {
      // This turn of the event loop may have read its signals already, the next one reads what has come since. One that
      // arrives between that read and the removal is lost all the same: tens of microseconds, down from about 200.
      await nextTurn();
      await nextTurn();
      remove();
    },
  };
  const handlers = FORWARDED_SIGNALS.map((signal) => [signal, () => (hold.forward ?? hold.stop)(signal)] as const);
  const remove = (): void => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  for (const [signal, handler] of handlers) process.on(signal, handler);
  return hold;
}

export type ProcessOutcome = ProcessResult & {
  timedOut: boolean;
  /** The transcript, or null when none was written. */
  transcript: string | null;
  /** What a step may have left running, beside which nothing may go on: left out for none. */
  left?: LeftRunning;
};

/** Starts the process `spec` describes and resolves when it has ended. */
export function runProcess(spec: ProcessSpec): Promise<ProcessOutcome> {
  const ownGroup = spec.ownGroup === true;
  const signalsAll = spec.signalsAll === true;
  const graceMs = spec.graceMs ?? KILL_GRACE_MS;
  return new Promise((resolve, reject) => {
    let transcriptFd: number | null = null;
    if (spec.transcript != null) {
      try {
        // Created afresh, never through what stands at its path: a symbolic link or a FIFO put there, as under the git
        // directory a process an agent turn left running can, is removed, not followed or opened (CORE-1367).
        rmSync(spec.transcript, { force: true });
        transcriptFd = openSync(spec.transcript, "wx", 0o600);
      } catch (error) {
        resolve({ spawnError: `cannot write the transcript: ${messageOf(error)}`, ...noOutput() });
        return;
      }
    }
    const writeTranscript = (chunk: string): void => {
      if (transcriptFd === null) return;
      try {
        writeSync(transcriptFd, chunk);
      } catch {
        // A transcript that cannot be written loses its end; the turn goes on.
      }
    };
    const closeTranscript = (): void => {
      if (transcriptFd === null) return;
      closeSync(transcriptFd);
      transcriptFd = null;
    };

    // By its path: an `sh` that an agent turn puts in a directory of the PATH would otherwise play the check (CORE-1282).
    // The mark's file goes to the program as descriptor 3, so the shell waits on the next one then.
    const { mark } = spec;
    const holdAt = mark === undefined ? 3 : 4;
    const child = spawn("/bin/sh", ["-c", HOLDS[holdAt], "sh", ...(mark?.prefix ?? []), ...spec.argv], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: [spec.stdin, spec.stdout ?? "pipe", "pipe", ...(mark === undefined ? [] : [mark.file]), "pipe"],
      detached: ownGroup,
    });
    const hold = child.stdio[holdAt] as Writable;
    // The shell may be gone before it reads "go": its exit is reported by "exit".
    hold.on("error", () => {});

    const lines =
      spec.onStdoutLine == null
        ? null
        : lineSplitter(spec.onStdoutLine, spec.maxLineChars ?? MAX_LINE_CHARS, spec.onStdoutLineDropped ?? (() => {}));
    let unrecorded: unknown;
    let timedOut = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let closed = false;
    let settled = false;
    /** The signal the driver received during the turn: the driver stops with it once the agent has exited. */
    let stopping: NodeJS.Signals | null = null;
    /** Null until the process has started, and for one in the driver's group, which gets the signals itself. */
    let signals: SignalHold | null = null;
    const timers: NodeJS.Timeout[] = [];

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!ownGroup || child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // No process is left in the group.
      }
    };
    /** What the process started outside its group, as last seen past the time limit or, with `signalsAll`, after a signal. */
    let escaped: ProcessEntry[] = [];
    const killAll = (signal: NodeJS.Signals): void => {
      // Read before anything is killed: a process whose parent has ended can no longer be told from any other.
      if (child.pid !== undefined) escaped = escapedFrom(child.pid, processTable(), escaped);
      killGroup(signal);
      for (const { pid } of escaped) {
        try {
          process.kill(pid, signal);
        } catch {
          // It has ended.
        }
      }
    };
    const passOn = signalsAll ? killAll : killGroup;
    const forward = (signal: NodeJS.Signals): void => {
      if (exit !== null) {
        // The agent has exited and its group is killed: only the streams are still open.
        signals?.stop(signal);
        return;
      }
      if (stopping !== null) {
        // A second signal does not wait for the grace.
        passOn("SIGKILL");
        return;
      }
      stopping = signal;
      passOn(signal);
      timers.push(setTimeout(() => passOn("SIGKILL"), graceMs));
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      closeTranscript();
      if (unrecorded !== undefined) {
        letGo(() => reject(unrecorded));
        return;
      }
      const code = exit?.code ?? null;
      const signal = exit?.signal ?? null;
      // A process killed by a signal has no exit code. It is reported as a shell would: 128 plus the signal number.
      const exitCode = code ?? 128 + (signal ? constants.signals[signal] : 0);
      lines?.end();
      const settle = (): void => letGo(() => resolve({ exitCode, timedOut, transcript: spec.transcript ?? null }));
      // What was killed with the group is not what a look by the mark is for.
      if (mark === undefined || child.pid === undefined) settle();
      else void groupGone(child.pid).then(settle);
    };
    /** Settles once the signals are given back, or at once under a hold that goes on after this process. */
    const letGo = (settle: () => void): void => {
      if (signals !== null) signals.forward = null;
      if (signals === null || spec.signals !== undefined) settle();
      else void signals.release().then(settle);
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      closeTranscript();
      if (spec.transcript != null) {
        try {
          rmSync(spec.transcript, { force: true });
        } catch {
          // Best-effort cleanup of the empty file; the spawn error is still reported.
        }
      }
      letGo(() => resolve({ spawnError: error.message, ...noOutput() }));
    });
    child.once("spawn", () => {
      if (ownGroup) {
        signals = spec.signals ?? holdSignals();
        signals.forward = forward;
      }
      try {
        if (child.pid !== undefined) spec.onStart(child.pid);
      } catch (error) {
        // Closed without "go": the shell exits, and the program never runs.
        unrecorded = error;
        hold.end();
        return;
      }
      hold.end("go\n");
      const limit = spec.timeoutMs ?? null;
      if (ownGroup && limit !== null) {
        timers.push(
          setTimeout(() => {
            timedOut = true;
            killAll("SIGTERM");
            timers.push(setTimeout(() => killAll("SIGKILL"), graceMs));
          }, limit),
        );
      }
    });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      lines?.push(chunk);
      writeTranscript(chunk);
      if (spec.echoStdout !== false) spec.output(chunk);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (spec.transcriptStderr === true) writeTranscript(chunk);
      spec.output(chunk);
    });
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      // The turn has ended: its time limit and the kill after the grace no longer apply. Kept, the limit could pass
      // while the streams are given their while to close, and report a turn that ended in time as timed out.
      for (const timer of timers) clearTimeout(timer);
      timers.length = 0;
      // Whatever the process left running in its group is killed, so it cannot change the work tree after the turn. A
      // process that left the group keeps the output open: the streams are given a while to close, then let go.
      if (timedOut || (signalsAll && stopping !== null)) killAll("SIGKILL");
      else killGroup("SIGKILL");
      if (stopping !== null) {
        // The driver stops as the signal asks, now that its agent and the group are gone.
        signals?.stop(stopping);
        return;
      }
      if (closed) {
        finish();
        return;
      }
      timers.push(
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish();
        }, CLOSE_WAIT_MS),
      );
    });
    child.once("close", () => {
      closed = true;
      if (exit !== null) finish();
    });
  });
}

/** A process of a step: one in a process group of its own, whose every descendant is looked for once it has ended. */
export interface StepSpec extends Omit<ProcessSpec, "ownGroup" | "mark" | "signals"> {
  /** What the process is, for a message: "the agent", "the setup command". */
  who: string;
  /** Receives what is said of the processes it left running. */
  say: (text: string) => void;
  /** Removes what the caller made for the step, when a signal stops the driver: its process then ends with no `finally` run. */
  onStop?: () => void;
}

/**
 * Runs the process of a step as runProcess does, with a mark that all it starts gets, and once it has ended ends what it
 * left running in another process group or session, whoever its parent is by then (left-running.ts). What still runs then,
 * and may be the step's, is in `left`: the caller decides what the step's result is worth.
 */
export async function runStep({ who, say, onStop, ...spec }: StepSpec): Promise<ProcessOutcome> {
  let mark: Mark;
  try {
    mark = await newMark();
  } catch (error) {
    return { spawnError: `cannot mark the processes of ${who}: ${messageOf(error)}`, ...noOutput() };
  }
  const signals = holdSignals();
  signals.cleanups.add(() => killLeft(mark));
  if (onStop !== undefined) signals.cleanups.add(onStop);
  try {
    const outcome = await besideOthers(runProcess({ ...spec, ownGroup: true, mark, signals }));
    if ("spawnError" in outcome) return outcome;
    const left = await endLeftOf(mark, who, say);
    return left === null ? outcome : { ...outcome, left };
  } finally {
    await signals.release();
    closeMark(mark);
  }
}

/** How long a killed process group gets to be gone: one whose processes nobody reaps never is. */
const GONE_MS = 500;

/** Waits until no process is left in the group that `leader` led, each of which got SIGKILL. */
async function groupGone(leader: number): Promise<void> {
  for (const until = performance.now() + GONE_MS; performance.now() < until; await wait(5)) {
    try {
      process.kill(-leader, 0);
    } catch {
      return;
    }
  }
}

function noOutput(): { timedOut: false; transcript: null } {
  return { timedOut: false, transcript: null };
}

/**
 * Splits text that arrives in chunks into lines and hands each to `onLine`. Only the line that has not ended yet is
 * held. A line longer than `max` characters is dropped whole, up to its newline, so no output can grow without limit:
 * `onDrop` is called in its place.
 */
function lineSplitter(
  onLine: (line: string) => void,
  max: number,
  onDrop: () => void,
): { push: (chunk: string) => void; end: () => void } {
  let pending = "";
  let dropping = false;
  return {
    push: (chunk) => {
      let from = 0;
      for (let at = chunk.indexOf("\n"); at !== -1; at = chunk.indexOf("\n", from)) {
        if (!dropping && pending.length + at - from <= max) onLine(pending + chunk.slice(from, at));
        else onDrop();
        pending = "";
        dropping = false;
        from = at + 1;
      }
      if (dropping) return;
      if (pending.length + chunk.length - from > max) {
        pending = "";
        dropping = true;
      } else {
        pending += chunk.slice(from);
      }
    },
    end: () => {
      // A last line with no newline is a line too.
      if (dropping) onDrop();
      else if (pending !== "") onLine(pending);
      pending = "";
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
