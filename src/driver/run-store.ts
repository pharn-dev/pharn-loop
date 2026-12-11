import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { isRunId } from "./run-id.js";
import { parseState, type RunState, type StepRecord } from "./state.js";

// Where a run's state lives: `<git common dir>/pharn-loop/runs/<id>/`, inside the git directory, so no file of the run
// appears in a work tree. The directory is private to the user: it holds the task text and the prompts.

/** What the driver needs from the run's directory. The driver receives it as a port. */
export interface Store {
  /** Creates the run's directory, which must not exist yet, and writes its first state. */
  create: (state: RunState) => void;
  /** Reads and validates the run's state. Throws when it is missing or invalid. */
  read: (id: string) => RunState;
  /** Replaces the run's state in one step: a reader sees the old state or the new one, never a part. */
  write: (state: RunState) => void;
  /** Appends one finished step to the run's log. */
  appendLog: (id: string, step: StepRecord) => void;
  /** How many steps the run's log holds. */
  logLength: (id: string) => number;
  /** Writes the prompt of step `seq` and returns its path. */
  writePrompt: (id: string, seq: number, prompt: string) => string;
  /** The ids of the runs in this repository, oldest first. */
  list: () => string[];
}

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** The directory that holds every run of the repository whose git common directory is `commonDir`. */
export function runsDir(commonDir: string): string {
  return join(commonDir, "pharn-loop", "runs");
}

export function createStore(commonDir: string): Store {
  const runs = runsDir(commonDir);
  const runDir = (id: string): string => {
    if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return join(runs, id);
  };
  const statePath = (id: string): string => join(runDir(id), "state.json");
  const logPath = (id: string): string => join(runDir(id), "log.jsonl");

  const write = (state: RunState): void => {
    const target = statePath(state.id);
    const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(temp, "wx", FILE_MODE);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  };

  return {
    create: (state) => {
      mkdirSync(runs, { recursive: true, mode: DIR_MODE });
      // Without `recursive`, mkdir fails when the directory exists: two runs never share one.
      mkdirSync(runDir(state.id), { mode: DIR_MODE });
      write(state);
    },
    read: (id) => parseState(readFileSync(statePath(id), "utf8")),
    write,
    appendLog: (id, step) => appendFileSync(logPath(id), `${JSON.stringify(step)}\n`, { mode: FILE_MODE }),
    logLength: (id) => {
      let text: string;
      try {
        text = readFileSync(logPath(id), "utf8");
      } catch {
        return 0;
      }
      return text.split("\n").length - 1;
    },
    writePrompt: (id, seq, prompt) => {
      const path = join(runDir(id), `prompt-${seq}.txt`);
      writeFileSync(path, prompt, { mode: FILE_MODE });
      return path;
    },
    list: () => {
      let names: string[];
      try {
        names = readdirSync(runs);
      } catch {
        return [];
      }
      return names.filter((name) => isRunId(name)).sort();
    },
  };
}
