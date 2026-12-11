import { spawn } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { constants } from "node:os";
import type { Writable } from "node:stream";
import type { ProcessResult } from "./driver/ports.js";

// Starts the processes of a run: the gate and setup commands and the agent. Every process is held until the driver has
// recorded its process id: a shell first waits for "go" on descriptor 3, and exits without running anything when the
// driver closes it instead, or dies. So a step whose process id the state does not hold never ran, and a resume can
// run it. Then the shell replaces itself with the program, given as an argument list: no argument is ever joined into a
// command line.
//
// An agent runs in a process group of its own, so that the whole tree it started can be killed: at its time limit, and
// after it exits, so that nothing it left behind changes the work tree once the turn is committed. A signal that would
// stop the driver (SIGINT, SIGTERM, SIGHUP) is passed on to that group first, because a terminal sends it to the
// driver's group only. A driver killed with SIGKILL cannot pass anything on: its agent runs on, and a resume waits for
// it. The gate and setup commands stay in the driver's group.
const HOLD = 'IFS= read -r go <&3 && [ "$go" = go ] || exit 125; exec 3<&-; exec "$@"';

/** How long a process group killed at its time limit gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5_000;
/** How long the driver waits for the output streams to close once the process has exited and its group is killed. */
const CLOSE_WAIT_MS = 2_000;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface ProcessSpec {
  /** The program and its arguments. */
  argv: readonly [string, ...string[]];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A descriptor to read standard input from, or "ignore" for none. */
  stdin: number | "ignore";
  /** Receives standard output and standard error as they arrive. */
  output: (chunk: string) => void;
  /** Called with the process id once it has started; the program runs only after it returns. A throw stops it. */
  onStart: (pid: number) => void;
  /** Where standard output is copied, created with mode 0600; null for nowhere. */
  transcript?: string | null;
  /** Copies standard error to the transcript too. */
  transcriptStderr?: boolean;
  /** Kills the process group past this time; null for no limit. Only for a process in its own group. */
  timeoutMs?: number | null;
  /** Runs the process in a process group of its own, killed after the process exits. */
  ownGroup?: boolean;
  graceMs?: number;
}

export type ProcessOutcome = ProcessResult & {
  timedOut: boolean;
  /** Standard output, whole. */
  stdout: string;
  /** The transcript, or null when none was written. */
  transcript: string | null;
};

/** Starts the process `spec` describes and resolves when it has ended. */
export function runProcess(spec: ProcessSpec): Promise<ProcessOutcome> {
  const ownGroup = spec.ownGroup === true;
  const graceMs = spec.graceMs ?? KILL_GRACE_MS;
  return new Promise((resolve, reject) => {
    let transcriptFd: number | null = null;
    if (spec.transcript != null) {
      try {
        transcriptFd = openSync(spec.transcript, "w", 0o600);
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
      if (transcriptFd !== null) closeSync(transcriptFd);
    };

    const child = spawn("sh", ["-c", HOLD, "sh", ...spec.argv], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: [spec.stdin, "pipe", "pipe", "pipe"],
      detached: ownGroup,
    });
    const hold = child.stdio[3] as Writable;
    // The shell may be gone before it reads "go": its exit is reported by "exit".
    hold.on("error", () => {});

    let stdout = "";
    let unrecorded: unknown;
    let timedOut = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let closed = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!ownGroup || child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // No process is left in the group.
      }
    };
    const forward = (signal: NodeJS.Signals): void => {
      killGroup(signal);
      removeForwarding();
      // The driver stops as the signal asks, now that its agent has it too.
      process.kill(process.pid, signal);
    };
    const handlers = FORWARDED_SIGNALS.map((signal) => [signal, () => forward(signal)] as const);
    const removeForwarding = (): void => {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      removeForwarding();
      closeTranscript();
      if (unrecorded !== undefined) {
        reject(unrecorded);
        return;
      }
      const code = exit?.code ?? null;
      const signal = exit?.signal ?? null;
      // A process killed by a signal has no exit code. It is reported as a shell would: 128 plus the signal number.
      const exitCode = code ?? 128 + (signal ? constants.signals[signal] : 0);
      resolve({ exitCode, timedOut, stdout, transcript: spec.transcript ?? null });
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      removeForwarding();
      closeTranscript();
      resolve({ spawnError: error.message, ...noOutput() });
    });
    child.once("spawn", () => {
      if (ownGroup) for (const [signal, handler] of handlers) process.on(signal, handler);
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
            killGroup("SIGTERM");
            timers.push(setTimeout(() => killGroup("SIGKILL"), graceMs));
          }, limit),
        );
      }
    });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      writeTranscript(chunk);
      spec.output(chunk);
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
      killGroup("SIGKILL");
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

function noOutput(): { timedOut: false; stdout: string; transcript: null } {
  return { timedOut: false, stdout: "", transcript: null };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
