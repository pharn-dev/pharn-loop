import type { Store } from "./run-store.js";

// What the driver calls to act on the world. The driver core starts no process, names no agent and reads no
// environment: the command line builds these ports and hands them in, and tests can wrap them.

/** How a process ended: its exit code, or why it could not be spawned. */
export type ProcessResult = { exitCode: number } | { spawnError: string };

export interface ProcessRequest {
  command: string;
  cwd: string;
  /** Receives the process's standard output and standard error. */
  output: (chunk: string) => void;
  /** Called with the process id once the process has started. */
  onStart: (pid: number) => void;
}

/** Starts one agent turn. The prompt is in the file at `promptPath`. */
export interface AgentPort {
  run: (request: ProcessRequest & { promptPath: string }) => Promise<ProcessResult>;
}

/** Runs one gate command. */
export interface GatePort {
  run: (request: ProcessRequest) => Promise<ProcessResult>;
}

export interface Ports {
  agent: AgentPort;
  gate: GatePort;
  store: Store;
  /** HEAD of the work tree at `root`. */
  head: (root: string) => string;
  /** The current time as an ISO string. */
  now: () => string;
  /** A monotonic clock in milliseconds, for durations. */
  monotonicMs: () => number;
  /** True when another process with this id is running. Never true for the driver's own process. */
  isAlive: (pid: number) => boolean;
  /** The driver's own process id, recorded so that a resume can tell whether the driver still runs. */
  selfPid: number;
  /** Where the output of agent turns and gate commands goes. */
  output: (chunk: string) => void;
}
