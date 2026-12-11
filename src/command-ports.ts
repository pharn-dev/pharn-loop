import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import type { Writable } from "node:stream";
import type { AgentPort, GatePort, ProcessRequest, ProcessResult } from "./driver/ports.js";

// The interim agent and gate: a command line from `--agent` or `--gate`, run with `sh -c`. The agent adapters of
// PL1.4 replace the agent, and the gate of PL1.5 the gate. The prompt reaches the agent as its standard input, opened
// from the prompt file, so it is never part of a command line. Children stay in the driver's process group: killing
// the group stops them too.
//
// A command is held until the driver has recorded its process id: the shell first waits for "go" on descriptor 3, and
// exits without running the command when the driver closes it instead, or dies. So a step whose process id the state
// does not hold never ran, and a resume can run it.
const HOLD = 'IFS= read -r go <&3 && [ "$go" = go ] || exit 125; exec 3<&-; exec sh -c "$1"';

export function createCommandPorts(env: NodeJS.ProcessEnv): { agent: AgentPort; gate: GatePort } {
  return {
    agent: {
      run: (request) => {
        const fd = openSync(request.promptPath, "r");
        try {
          return runShell(request, fd, env);
        } finally {
          // The child has its own copy of the descriptor once spawn returns.
          closeSync(fd);
        }
      },
    },
    gate: { run: (request) => runShell(request, "ignore", env) },
  };
}

function runShell(request: ProcessRequest, stdin: number | "ignore", env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", HOLD, "sh", request.command], {
      cwd: request.cwd,
      env,
      stdio: [stdin, "pipe", "pipe", "pipe"],
    });
    const hold = child.stdio[3] as Writable;
    // The shell may be gone before it reads "go": its exit is reported by "close".
    hold.on("error", () => {});
    let unrecorded: unknown;
    child.once("error", (error) => resolve({ spawnError: error.message }));
    child.once("spawn", () => {
      try {
        if (child.pid !== undefined) request.onStart(child.pid);
      } catch (error) {
        // Closed without "go": the shell exits, and the command never runs.
        unrecorded = error;
        hold.end();
        return;
      }
      hold.end("go\n");
    });
    child.stdout?.setEncoding("utf8").on("data", request.output);
    child.stderr?.setEncoding("utf8").on("data", request.output);
    child.once("close", (code, signal) => {
      if (unrecorded !== undefined) return reject(unrecorded);
      // A process killed by a signal has no exit code. It is reported as a shell would: 128 plus the signal number.
      resolve({ exitCode: code ?? 128 + (signal ? constants.signals[signal] : 0) });
    });
  });
}

/** When a process started, as the system reports it, and whether it has ended and waits to be reaped (a zombie). */
interface ProcessInfo {
  start: string;
  ended: boolean;
}

function processInfo(pid: number): ProcessInfo | null {
  try {
    // Linux: /proc/<pid>/stat. Field 3 is the state, field 22 the start in clock ticks after boot. The fields are
    // counted after the command name, which is in parentheses and may hold spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = fields[19];
    if (ticks !== undefined && ticks !== "")
      return { start: `ticks ${ticks}`, ended: fields[0] === "Z" || fields[0] === "X" };
  } catch {
    // No /proc: macOS, or the process is gone.
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const text = ps.status === 0 ? ps.stdout.trim() : "";
  const space = text.indexOf(" ");
  if (space === -1) return null;
  const start = text.slice(space).trim();
  return start === "" ? null : { start, ended: text[0] === "Z" };
}

/**
 * When the process with this id started, as the system reports it, or null when that cannot be read. With the id it
 * names one process: an id the system has given to a later process comes with another start.
 */
export function processStart(pid: number): string | null {
  return processInfo(pid)?.start ?? null;
}

/**
 * True when another process with this id is running and, when `start` is given, started then. The current process is
 * never "another", and a process that has ended and waits to be reaped (a zombie) runs no more. A process whose start
 * cannot be read now is taken to be the recorded one.
 */
export function isAlive(pid: number, start: string | null = null): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const info = processInfo(pid);
  if (info?.ended) return false;
  return start === null || info === null || info.start === start;
}
