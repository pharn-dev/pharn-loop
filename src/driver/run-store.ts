import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isRunId } from "./run-id.js";
import { isDigest, parseState, type RunState, StateError, type StepRecord } from "./state.js";
import { tailText } from "./tail.js";

// Where a run's state lives: `<git common dir>/pharn-loop/runs/<id>/`, inside the git directory, so no file of the run
// appears in a work tree. The directory is private to the user: it holds the task text, the prompts and the end of what
// red gate commands printed.
//
// The state is sealed (CORE-1367): each write also writes the digest of the state's bytes to `<seal dir>/<id>.json`, a
// directory outside the repository that the caller names (src/run-seal.ts), and a read refuses a state whose bytes no
// digest of its seal matches. A process an agent turn left running can write the git directory, but not the seal.

/** What the driver needs from the run's directory. The driver receives it as a port. */
export interface Store {
  /** Creates the run's directory, which must not exist yet, and writes its first state. */
  create: (state: RunState) => void;
  /**
   * Reads and validates the run's state. Throws when it is missing or invalid, when it is another run's, and when its
   * bytes are not those pharn-loop wrote last, as the run's seal records them, or the seal is missing.
   */
  read: (id: string) => RunState;
  /**
   * Whether anything stands at the run's state path, whether a read would take it or not: a state something else
   * rewrote, or one whose seal cannot be read, is there. A symbolic link at the path is not followed.
   */
  hasState: (id: string) => boolean;
  /**
   * Replaces the run's state in one step: a reader sees the old state or the new one, never a part. The seal first takes
   * the new digest beside the old, then the new one alone, so a write killed between the two leaves a state that reads.
   */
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
  /** Where the report of step `seq`, the swap check, goes. Nothing is written. */
  swapReportPath: (id: string, seq: number) => string;
  /** Where the check at entry keeps the base round's coverage report. Nothing is written. */
  baseCoveragePath: (id: string) => string;
  /** Where the JUnit report `index` of the run's is kept as the test command left it. Nothing is written. */
  junitPath: (id: string, index: number) => string;
  /** The transcript of step `seq` when one was written, or null. */
  writtenTranscript: (id: string, seq: number) => string | null;
  /** The ids of the runs in this repository, oldest first. */
  list: () => string[];
  /**
   * Removes the run's directory, its state, its log, its prompts, its transcripts, its reports and the output it kept,
   * and the run's seal.
   */
  remove: (id: string) => void;
}

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** The directory that holds every run of the repository whose git common directory is `commonDir`. */
export function runsDir(commonDir: string): string {
  return join(commonDir, "pharn-loop", "runs");
}

/** The version of a seal's form. A seal of any other is refused. */
export const SEAL_VERSION = 1;

/** The most digests a seal holds: the one written last, and the one before it while a write is under way. */
const MAX_DIGESTS = 2;

/** How many times a read takes the state and its seal while a driver replaces the state meanwhile. */
const READ_ATTEMPTS = 3;

/** The hex SHA-256 digest of `bytes`. */
function digestOf(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The run store of the repository whose git common directory is `commonDir`, whose seals are kept in `sealDir`, a
 * directory outside the repository (src/run-seal.ts).
 */
export function createStore(commonDir: string, sealDir: string): Store {
  const runs = runsDir(commonDir);
  const runDir = (id: string): string => {
    if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return join(runs, id);
  };
  /**
   * Throws when a directory on the way to run `id`'s, under the git common directory, is a symbolic link or no directory:
   * a file opened there would be one of the directory the link names, which a process an agent turn left running can
   * choose (CORE-1367). `O_NOFOLLOW` refuses a link only as a path's last part. A directory that is not there is left
   * for the file's own open to say so. Checked before each use, not at the open itself: Node offers no `openat`.
   * With `refuseFile` false, one that is a file is no directory of a run either, and is not refused. Returns true when
   * each directory is there.
   */
  const checkRunDir = (id: string, refuseFile = true): boolean => {
    for (const dir of [dirname(runs), runs, runDir(id)]) {
      let stat: Stats;
      try {
        stat = lstatSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error(`${dir} is a symbolic link, not a directory of the run's`);
      if (!stat.isDirectory()) {
        if (refuseFile) throw new Error(`${dir} is not a directory`);
        return false;
      }
    }
    return true;
  };
  /** `runDir(id)`, once `checkRunDir` found no link on the way to it. */
  const ownRunDir = (id: string): string => {
    checkRunDir(id);
    return runDir(id);
  };
  const statePath = (id: string): string => join(runDir(id), "state.json");
  const logPath = (id: string): string => join(runDir(id), "log.jsonl");

  const outputPath = (id: string, seq: number): string => join(ownRunDir(id), `output-${seq}.txt`);
  const fixesPath = (id: string, seq: number): string => join(ownRunDir(id), `fixes-${seq}.jsonl`);

  const sealPath = (id: string): string => {
    if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return join(sealDir, `${id}.json`);
  };

  /** The digests the run's seal holds, or null when it has none. Throws when the seal is not one this store writes. */
  const sealOf = (id: string): string[] | null => {
    const path = sealPath(id);
    const bytes = readIfThere(path);
    if (bytes === null) return null;
    let seal: unknown;
    try {
      seal = JSON.parse(bytes.toString("utf8"));
    } catch {
      seal = null;
    }
    const record = seal !== null && typeof seal === "object" ? (seal as Record<string, unknown>) : {};
    const { digests } = record;
    if (
      record.version !== SEAL_VERSION ||
      record.run !== id ||
      !Array.isArray(digests) ||
      digests.length === 0 ||
      digests.length > MAX_DIGESTS ||
      !digests.every(isDigest)
    ) {
      throw new StateError(`the run's seal at ${path} is not one pharn-loop writes`);
    }
    return digests as string[];
  };

  const writeSeal = (id: string, digests: readonly string[], syncDir: boolean): void => {
    makeDirDurably(sealDir);
    replaceFile(sealPath(id), `${JSON.stringify({ version: SEAL_VERSION, run: id, digests })}\n`, syncDir);
  };

  /** The digest of the state this store wrote last for each run, in this process. */
  const written = new Map<string, string>();

  /**
   * The digest of the state pharn-loop wrote last for run `id`, as the seal vouches for it, or null when it vouches for
   * none: what this store wrote last, else the seal's one digest, else, after a write killed partway, the one of its two
   * that the state there matches. A seal that cannot be read vouches for nothing.
   */
  const lastWritten = (id: string): string | null => {
    const known = written.get(id);
    if (known !== undefined) return known;
    let held: string[];
    try {
      held = sealOf(id) ?? [];
    } catch {
      held = [];
    }
    if (held.length === 1) return held[0] ?? null;
    if (held.length === 0) return null;
    const there = readIfThere(statePath(id));
    const digest = there === null ? null : digestOf(there);
    return held.some((one) => one === digest) ? digest : null;
  };

  const write = (state: RunState): void => {
    // Before the seal changes: a state that cannot go where it belongs leaves the seal as it was.
    if (!checkRunDir(state.id)) throw new StateError(`the run's directory ${runDir(state.id)} is not there`);
    const text = `${JSON.stringify(state, null, 2)}\n`;
    const digest = digestOf(text);
    // Until the new state is in place, the seal also holds the digest of the state pharn-loop wrote before: a write
    // killed in between leaves a state the seal matches. Once it is, the seal holds the new digest alone. The seal and the
    // state are in two directories, often on two file systems, so each of the first two renames reaches the disk before
    // the next step starts: after a crash the disk never holds the new state beside the old seal, nor the new seal alone
    // beside the old state. A crash that loses the last rename leaves the seal that holds both, which matches either.
    const last = lastWritten(state.id);
    writeSeal(state.id, last !== null && last !== digest ? [last, digest] : [digest], true);
    replaceFile(statePath(state.id), text, true);
    written.set(state.id, digest);
    writeSeal(state.id, [digest], false);
  };

  return {
    create: (state) => {
      makeDirDurably(runs);
      // Before the run's directory is made: one made through a link would be in the directory the link names.
      checkRunDir(state.id);
      // Without `recursive`, mkdir fails when the directory exists: two runs never share one.
      mkdirSync(runDir(state.id), { mode: DIR_MODE });
      syncDirectory(runs);
      write(state);
    },
    read: (id) => {
      checkRunDir(id);
      const path = statePath(id);
      for (let attempt = 1; ; attempt++) {
        // Read once: the bytes that are parsed are the bytes the seal is checked against.
        const bytes = readRegularFile(path);
        const state = parseState(bytes.toString("utf8"));
        if (state.id !== id) throw new StateError(`the state at ${path} is that of run ${state.id}`);
        const digests = sealOf(id);
        if (digests === null) {
          throw new StateError(
            `no seal at ${sealPath(id)}: pharn-loop did not write this state, or its seal was removed`,
          );
        }
        const digest = digestOf(bytes);
        if (digests.some((one) => one === digest)) return state;
        // A reader that holds no lock, such as `status`, can read the state just before a running driver replaces it, and
        // the seal just after, which then holds the new digest alone: the state there has changed since, so it is read
        // again. State bytes that stay as they were, with a seal that does not hold them, were rewritten by something else.
        const now = readIfThere(path);
        if (attempt < READ_ATTEMPTS && (now === null || digestOf(now) !== digest)) continue;
        throw new StateError(`the run's state is not the one pharn-loop last wrote: something else rewrote ${path}`);
      }
    },
    hasState: (id) => {
      try {
        lstatSync(statePath(id));
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Nothing at the path: it is not there, or a directory above it is missing or is a file.
        return code !== "ENOENT" && code !== "ENOTDIR";
      }
    },
    write,
    appendLog: (id, step) => {
      checkRunDir(id);
      const fd = openRegularFile(logPath(id), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
      try {
        writeFileSync(fd, `${JSON.stringify(step)}\n`);
      } finally {
        closeSync(fd);
      }
    },
    repairLog: (id) => {
      checkRunDir(id);
      let fd: number;
      try {
        fd = openRegularFile(logPath(id), constants.O_RDWR);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw error;
      }
      try {
        const bytes = readFileSync(fd);
        // Counted in bytes: a line ends at a newline byte, whatever the text before it.
        const complete = bytes.lastIndexOf(0x0a) + 1;
        if (complete < bytes.length) ftruncateSync(fd, complete);
        let lines = 0;
        for (let index = 0; index < complete; index++) if (bytes[index] === 0x0a) lines++;
        return lines;
      } finally {
        closeSync(fd);
      }
    },
    writePrompt: (id, seq, prompt) => {
      const path = join(ownRunDir(id), `prompt-${seq}.txt`);
      writeNewFile(path, prompt);
      return path;
    },
    writeOutput: (id, seq, text) => {
      const path = outputPath(id, seq);
      writeNewFile(path, text);
      return path;
    },
    outputTail: (id, seq, maxBytes) => {
      const bytes = readIfThere(outputPath(id, seq));
      return bytes === null ? null : tailText(bytes, maxBytes);
    },
    writeFixes: (id, seq, lines) => {
      const path = fixesPath(id, seq);
      writeNewFile(path, lines.map((line) => `${line}\n`).join(""));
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
    transcriptPath: (id, seq) => join(ownRunDir(id), `transcript-${seq}.jsonl`),
    reportPath: (id, seq) => join(ownRunDir(id), `report-${seq}.json`),
    swapReportPath: (id, seq) => join(ownRunDir(id), `swap-${seq}.json`),
    baseCoveragePath: (id) => join(ownRunDir(id), "base-coverage"),
    junitPath: (id, index) => join(ownRunDir(id), `junit-${index}.xml`),
    writtenTranscript: (id, seq) => {
      const path = join(ownRunDir(id), `transcript-${seq}.jsonl`);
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
    remove: (id) => {
      written.delete(id);
      // Nothing is removed through a link; where a directory on the way is missing or a file, no run's is there.
      if (checkRunDir(id, false)) rmSync(runDir(id), { recursive: true, force: true });
      rmSync(sealPath(id), { force: true });
    },
  };
}

/**
 * Replaces the file at `path` with `text` in one step: a reader sees the old file or the new one, never a part. The new
 * bytes reach the disk before the rename, so a crash never leaves the name on a file with no bytes. With `syncDir`, the
 * rename itself reaches the disk before this returns, so no later write, in another directory, can outlast it in a crash.
 */
export function replaceFile(path: string, text: string, syncDir: boolean): void {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, "wx", FILE_MODE);
    try {
      // writeFileSync on a descriptor writes until every byte is written, or throws: a short write never reaches the
      // rename, so the previous file stays.
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  if (syncDir) syncDirectory(dirname(path));
}

/**
 * Makes the directory `dir`, private to the user, with those above it that are missing, and makes each name it made
 * reach the disk, in the directory above too: a file whose rename a later step syncs is never left, after a crash, in a
 * directory the disk does not hold. Nothing is synced when `dir` was there.
 */
export function makeDirDurably(dir: string): void {
  const first = mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (first === undefined) return;
  const top = dirname(resolve(first));
  for (let at = resolve(dir); ; at = dirname(at)) {
    syncDirectory(at);
    if (at === top || dirname(at) === at) break;
  }
}

/** Makes what the directory at `dir` names, a rename in it included, reach the disk. */
function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The bytes of the regular file at `path`, or null when there is none. Any other failure to read it throws. */
function readIfThere(path: string): Buffer | null {
  try {
    return readRegularFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The bytes of the regular file at `path`. The run's directory is under the git directory, which a process an agent turn
 * left running can write (CORE-1367), so a symbolic link at `path` itself is not followed, and the file is opened
 * without blocking: a FIFO, or a device, put in its place throws instead of holding the reader. Throws as `openSync`
 * does when there is nothing at `path`.
 */
export function readRegularFile(path: string): Buffer {
  const fd = openRegularFile(path, constants.O_RDONLY);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * A descriptor of the regular file at `path`, opened with `flags`: a symbolic link at `path` itself is not followed, and
 * the open does not block, so a FIFO, or a device, put in its place throws instead of holding the caller. Throws as
 * `openSync` does when there is nothing at `path` and `flags` does not create it.
 */
export function openRegularFile(path: string, flags: number): number {
  let fd: number;
  try {
    fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, FILE_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new Error(`${path} is a symbolic link, not a file`);
    // A FIFO opened to write with nothing reading it, or a directory opened to write.
    if (code === "ENXIO" || code === "EISDIR") throw new Error(`${path} is not a regular file`);
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

/**
 * Writes `content` to a new file at `path`, readable by the run's user only, in place of whatever is there. What stood at
 * `path`, a symbolic link or a FIFO something else put there included, is removed, never followed or opened, and the
 * file is created only if nothing took the name meanwhile.
 */
export function writeNewFile(path: string, content: string | Uint8Array): void {
  rmSync(path, { force: true });
  writeFileSync(path, content, { mode: FILE_MODE, flag: "wx" });
}
