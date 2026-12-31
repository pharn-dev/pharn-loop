import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { DIR_MODE, FILE_MODE, readRegularFile } from "./driver/run-store.js";
import { writing } from "./refused-write.js";

// One process at a time for a run. Each run has its own lock, so runs in one repository go on side by side, each in its
// own worktree. `run`, `resume`, `answer` and `clean` take the run's lock before they look at the run and hold it until
// they are done; `clean --dry-run` reads the lock and does not take it. The lock is a directory under the git common directory of numbered files, each naming a holder: its process id,
// the start of that process, and the run it acts on. The highest number is the lock. A taker
// that finds its holder gone does not remove it: it creates the next number, and only one taker can create a number. A
// file is removed only by its own holder, so no taker ever removes or replaces a lock that another taker holds.

export interface Holder {
  pid: number;
  start: string | null;
  run: string;
}

export type LockResult = { kind: "held"; release: () => void } | { kind: "busy"; holder: Holder };

/** The directory of the numbered files of run `id`'s lock. */
export function lockPath(commonDir: string, id: string): string {
  if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
  return join(commonDir, "pharn-loop", "locks", id);
}

/** How many times a taker tries before it gives up: each lost try means another taker created a lock meanwhile. */
const ATTEMPTS = 100;

/**
 * Takes the lock whose directory is `dir` (see `lockPath`) for `holder`, or says who holds it. `isAlive` tells a live
 * holder from a stale lock.
 */
export function acquireLock(
  dir: string,
  holder: Holder,
  isAlive: (pid: number, start: string | null) => boolean,
): LockResult {
  writingLock(dir, () => mkdirSync(dir, { recursive: true, mode: DIR_MODE }));
  const text = JSON.stringify(holder);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const top = highest(dir);
    if (top > 0) {
      const seen = readText(join(dir, String(top)));
      // Gone: its holder released it. The next attempt reads the directory again.
      if (seen === null) continue;
      const current = parseHolder(seen);
      if (current !== null && isAlive(current.pid, current.start)) return { kind: "busy", holder: current };
    }
    // No lock, or a stale one: the next number is ours unless another taker created it first.
    const mine = top + 1;
    if (createNew(join(dir, String(mine)), text)) return { kind: "held", release: () => release(dir, mine, text) };
  }
  const top = highest(dir);
  const current = top > 0 ? parseHolder(readText(join(dir, String(top))) ?? "") : null;
  if (current !== null) return { kind: "busy", holder: current };
  throw new Error(`cannot take the lock ${dir}`);
}

/**
 * The live holder of the lock whose directory is `dir` (see `lockPath`), or null when no live process holds it: no
 * directory, no file, or a stale one. Reads only: it creates no directory and no file.
 */
export function lockHolder(dir: string, isAlive: (pid: number, start: string | null) => boolean): Holder | null {
  let top: number;
  try {
    top = highest(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (top === 0) return null;
  const current = parseHolder(readText(join(dir, String(top))) ?? "");
  return current !== null && isAlive(current.pid, current.start) ? current : null;
}

/**
 * Removes the directory `dir` of a lock (see `lockPath`) once its holder released it, for a run that left nothing a later
 * command could act on. Only an empty directory is removed, in one step: a lock another taker created meanwhile is kept,
 * with its directory. A directory that is not removed holds no lock of this process and is left as it is.
 */
export function removeLockDir(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Not empty, or already gone: nothing of this process is left in it.
  }
}

/** The highest number among the lock's files, 0 when there is none. */
function highest(dir: string): number {
  let top = 0;
  for (const name of readdirSync(dir)) {
    const number = Number(name);
    if (Number.isSafeInteger(number) && number > 0 && String(number) === name) top = Math.max(top, number);
  }
  return top;
}

/** Does `write` in the directory `dir` of a lock, or says why it cannot be done there. */
function writingLock<T>(dir: string, write: () => T): T {
  return writing(`the run's lock directory ${dir}`, "run this command outside that one", write);
}

/** Creates `path` holding `text`, unless it exists. Written to a file of its own and linked, it appears whole or not at all. */
function createNew(path: string, text: string): boolean {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writingLock(dirname(path), () => writeFileSync(temp, text, { mode: FILE_MODE, flag: "wx" }));
  try {
    // Not in writingLock: a file system that has no links gives EPERM too, and that is no sandbox.
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

function release(dir: string, number: number, text: string): void {
  // Only the holder's own file is removed, and only while it is the lock: a number below the lock, freed, could be
  // created again by a taker that read the directory before the lock was taken.
  const path = join(dir, String(number));
  if (highest(dir) === number && readText(path) === text) rmSync(path, { force: true });
}

/** The text of the lock file at `path`, or null when it is not a regular file that can be read: a FIFO is not waited on. */
function readText(path: string): string | null {
  try {
    return readRegularFile(path).toString("utf8");
  } catch {
    return null;
  }
}

function parseHolder(text: string): Holder | null {
  try {
    const value = JSON.parse(text) as Partial<Holder>;
    if (!Number.isInteger(value.pid) || !isRunId(value.run)) return null;
    if (value.start !== null && typeof value.start !== "string") return null;
    return { pid: value.pid as number, start: value.start as string | null, run: value.run };
  } catch {
    return null;
  }
}
