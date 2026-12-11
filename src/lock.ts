import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { DIR_MODE, FILE_MODE } from "./driver/run-store.js";

// One driver at a time in a repository. `run` and `resume` take the lock before they look at the work tree and hold it
// until their driver stops. The lock is a file under the git common directory that names its holder: its process id,
// the start of that process, and the run it drives. A lock whose holder is gone is stale, and the next taker removes it.

export interface Holder {
  pid: number;
  start: string | null;
  run: string;
}

export type LockResult = { kind: "held"; release: () => void } | { kind: "busy"; holder: Holder };

export function lockPath(commonDir: string): string {
  return join(commonDir, "pharn-loop", "lock");
}

/** Takes the repository's lock for `holder`, or says who holds it. `isAlive` tells a live holder from a stale lock. */
export function acquireLock(
  commonDir: string,
  holder: Holder,
  isAlive: (pid: number, start: string | null) => boolean,
): LockResult {
  const path = lockPath(commonDir);
  mkdirSync(join(commonDir, "pharn-loop"), { recursive: true, mode: DIR_MODE });
  const text = JSON.stringify(holder);
  for (let attempt = 0; attempt < 3; attempt++) {
    // Written whole to a file of its own, then linked: the lock appears complete or not at all, and link fails when a
    // lock exists.
    const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temp, text, { mode: FILE_MODE, flag: "wx" });
    try {
      linkSync(temp, path);
      return { kind: "held", release: () => release(path, text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temp, { force: true });
    }

    const seen = readText(path);
    if (seen === null) continue;
    const current = parseHolder(seen);
    if (current !== null && isAlive(current.pid, current.start)) return { kind: "busy", holder: current };
    // Stale. It is moved aside before it is removed, and checked: when two takers find the same stale lock, the second
    // one may move the first one's new lock, and puts it back.
    const aside = `${path}.${randomBytes(4).toString("hex")}.stale`;
    try {
      renameSync(path, aside);
    } catch {
      continue;
    }
    const moved = readText(aside);
    if (moved !== seen) {
      try {
        linkSync(aside, path);
      } catch {
        // Someone else holds the lock now; the next attempt reads it.
      }
    }
    rmSync(aside, { force: true });
  }
  const current = parseHolder(readText(path) ?? "");
  if (current !== null) return { kind: "busy", holder: current };
  throw new Error(`cannot take the lock ${path}`);
}

function release(path: string, text: string): void {
  // Only the holder's own lock is removed.
  if (readText(path) === text) rmSync(path, { force: true });
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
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
