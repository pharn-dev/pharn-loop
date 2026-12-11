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
  /**
   * Called with the process id once the process has started, before the command runs: the command runs only after it
   * returns. When it throws, the command never runs, and the run rejects with that error.
   */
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
  /** HEAD of the work tree at `root`. Throws when it cannot be read. */
  head: (root: string) => string;
  /** The id of the tree the work tree at `root` holds, untracked files included. Throws when it cannot be read. */
  tree: (root: string) => string;
  /** The current time as an ISO string. */
  now: () => string;
  /** A monotonic clock in milliseconds, for durations. */
  monotonicMs: () => number;
  /**
   * True when another process with this id, started at `start` when it is not null, is running. Never true for the
   * driver's own process.
   */
  isAlive: (pid: number, start: string | null) => boolean;
  /** When the process with this id started, or null when that cannot be read. Recorded with every process id. */
  processStart: (pid: number) => string | null;
  /** The driver's own process id, recorded so that a resume can tell whether the driver still runs. */
  selfPid: number;
  /** Where the output of agent turns and gate commands goes. */
  output: (chunk: string) => void;
}
