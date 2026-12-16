import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRunId } from "./run-id.js";
import { parseState, type RunState, type StepRecord } from "./state.js";
import { tailText } from "./tail.js";

// Where a run's state lives: `<git common dir>/pharn-loop/runs/<id>/`, inside the git directory, so no file of the run
// appears in a work tree. The directory is private to the user: it holds the task text, the prompts and the end of what
// red gate commands printed.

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
  /**
   * Drops an incomplete last line of the run's log, left by a write that failed partway, and returns how many steps the
   * log holds. A log that does not exist holds none; a log that cannot be read throws.
   */
  repairLog: (id: string) => number;
  /** Writes the prompt of step `seq` and returns its path. */
  writePrompt: (id: string, seq: number, prompt: string) => string;
  /** Writes the end of the output of step `seq`, a red gate command, and returns its path. */
  writeOutput: (id: string, seq: number, text: string) => string;
  /** The last `maxBytes` bytes of what `writeOutput` wrote for step `seq`, as `tailText` cuts them, or null for none. */
  outputTail: (id: string, seq: number, maxBytes: number) => string | null;
  /** Writes the fix objects of step `seq`, a red check, one JSON object per line, and returns the path. */
  writeFixes: (id: string, seq: number, lines: readonly string[]) => string;
  /**
   * The first lines of what `writeFixes` wrote for step `seq`, as many whole ones as fit in `maxBytes` bytes, and whether
   * some were left out; null when nothing was written.
   */
  fixes: (id: string, seq: number, maxBytes: number) => { text: string; cut: boolean } | null;
  /** Where the transcript of step `seq`, an agent turn, goes. Nothing is written. */
  transcriptPath: (id: string, seq: number) => string;
  /** Where the report of step `seq`, the check, goes. Nothing is written. */
  reportPath: (id: string, seq: number) => string;
  /** Where the check at entry keeps the base round's coverage report. Nothing is written. */
  baseCoveragePath: (id: string) => string;
  /** The transcript of step `seq` when one was written, or null. */
  writtenTranscript: (id: string, seq: number) => string | null;
  /** The ids of the runs in this repository, oldest first. */
  list: () => string[];
  /** Removes the run's directory: its state, its log, its prompts, its transcripts, its reports and the output it kept. */
  remove: (id: string) => void;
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

  const outputPath = (id: string, seq: number): string => join(runDir(id), `output-${seq}.txt`);
  const fixesPath = (id: string, seq: number): string => join(runDir(id), `fixes-${seq}.jsonl`);

  const write = (state: RunState): void => {
    const target = statePath(state.id);
    const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const fd = openSync(temp, "wx", FILE_MODE);
      try {
        // writeFileSync on a descriptor writes until every byte is written, or throws: a short write never reaches the
        // rename, so the previous state stays.
        writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, target);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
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
    repairLog: (id) => {
      const path = logPath(id);
      const bytes = readIfThere(path);
      if (bytes === null) return 0;
      // Counted in bytes: a line ends at a newline byte, whatever the text before it.
      const complete = bytes.lastIndexOf(0x0a) + 1;
      if (complete < bytes.length) truncateSync(path, complete);
      let lines = 0;
      for (let index = 0; index < complete; index++) if (bytes[index] === 0x0a) lines++;
      return lines;
    },
    writePrompt: (id, seq, prompt) => {
      const path = join(runDir(id), `prompt-${seq}.txt`);
      writeFileSync(path, prompt, { mode: FILE_MODE });
      return path;
    },
    writeOutput: (id, seq, text) => {
      const path = outputPath(id, seq);
      writeFileSync(path, text, { mode: FILE_MODE });
      return path;
    },
    outputTail: (id, seq, maxBytes) => {
      const bytes = readIfThere(outputPath(id, seq));
      return bytes === null ? null : tailText(bytes, maxBytes);
    },
    writeFixes: (id, seq, lines) => {
      const path = fixesPath(id, seq);
      writeFileSync(path, lines.map((line) => `${line}\n`).join(""), { mode: FILE_MODE });
      return path;
    },
    fixes: (id, seq, maxBytes) => {
      const bytes = readIfThere(fixesPath(id, seq));
      if (bytes === null) return null;
      if (bytes.length <= maxBytes) return { text: bytes.toString("utf8"), cut: false };
      // Every line ends at a newline byte, so the last one within the limit ends the last whole line that fits.
      const end = bytes.subarray(0, maxBytes).lastIndexOf(0x0a) + 1;
      return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
    },
    transcriptPath: (id, seq) => join(runDir(id), `transcript-${seq}.jsonl`),
    reportPath: (id, seq) => join(runDir(id), `report-${seq}.json`),
    baseCoveragePath: (id) => join(runDir(id), "base-coverage"),
    writtenTranscript: (id, seq) => {
      const path = join(runDir(id), `transcript-${seq}.jsonl`);
      return existsSync(path) ? path : null;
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
    remove: (id) => rmSync(runDir(id), { recursive: true, force: true }),
  };
}

/** The bytes of the file at `path`, or null when there is none. Any other failure to read it throws. */
function readIfThere(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
