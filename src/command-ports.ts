import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";
import type { AgentPort, GatePort, ProcessRequest, ProcessResult } from "./driver/ports.js";

// The interim agent and gate: a command line from `--agent` or `--gate`, run with `sh -c`. The agent adapters of
// PL1.4 replace the agent, and the gate of PL1.5 the gate. The prompt reaches the agent as its standard input, opened
// from the prompt file, so it is never part of a command line. Children stay in the driver's process group: killing
// the group stops them too.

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
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", request.command], { cwd: request.cwd, env, stdio: [stdin, "pipe", "pipe"] });
    child.once("error", (error) => resolve({ spawnError: error.message }));
    child.once("spawn", () => {
      if (child.pid !== undefined) request.onStart(child.pid);
    });
    child.stdout?.setEncoding("utf8").on("data", request.output);
    child.stderr?.setEncoding("utf8").on("data", request.output);
    // A process killed by a signal has no exit code. It is reported as a shell would: 128 plus the signal number.
    child.once("close", (code, signal) =>
      resolve({ exitCode: code ?? 128 + (signal ? constants.signals[signal] : 0) }),
    );
  });
}

/** True when another process with this id is running. The current process is never "another". */
export function isAlive(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
