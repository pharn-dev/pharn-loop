import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { DIR_MODE, FILE_MODE } from "./driver/run-store.js";

// One driver at a time in a repository. `run` and `resume` take the lock before they look at the work tree and hold it
// until their driver stops. The lock is a file under the git common directory that names its holder: its process id,
// the start of that process, and the run it drives. A lock whose holder is gone is stale, and the next taker removes it,
// one taker at a time.

export interface Holder {
  pid: number;
  start: string | null;
  run: string;
}

export type LockResult = { kind: "held"; release: () => void } | { kind: "busy"; holder: Holder };

export function lockPath(commonDir: string): string {
  return join(commonDir, "pharn-loop", "lock");
}

/** How many times a taker tries before it gives up, and how long it waits between tries while another takes over. */
const ATTEMPTS = 100;
const PAUSE_MS = 10;

/** Takes the repository's lock for `holder`, or says who holds it. `isAlive` tells a live holder from a stale lock. */
export function acquireLock(
  commonDir: string,
  holder: Holder,
  isAlive: (pid: number, start: string | null) => boolean,
): LockResult {
  const path = lockPath(commonDir);
  mkdirSync(join(commonDir, "pharn-loop"), { recursive: true, mode: DIR_MODE });
  const text = JSON.stringify(holder);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (createNew(path, text)) return { kind: "held", release: () => release(path, text) };
    const seen = readText(path);
    if (seen === null) continue;
    const current = parseHolder(seen);
    if (current !== null && isAlive(current.pid, current.start)) return { kind: "busy", holder: current };
    if (removeStale(path, seen, text, isAlive) === "wait") pause(PAUSE_MS);
  }
  const current = parseHolder(readText(path) ?? "");
  if (current !== null) return { kind: "busy", holder: current };
  throw new Error(`cannot take the lock ${path}`);
}

/**
 * Removes the stale lock whose text is `seen`, under a second lock that one taker at a time holds. Only a taker holding
 * it removes a lock, and a new lock is only ever created where there is none, so the lock is still the stale one exactly
 * when its text is still `seen`: a lock another taker has created meanwhile is never removed.
 */
function removeStale(
  path: string,
  seen: string,
  me: string,
  isAlive: (pid: number, start: string | null) => boolean,
): "removed" | "wait" | "retry" {
  const reclaim = `${path}.reclaim`;
  if (!createNew(reclaim, me)) {
    const other = readText(reclaim);
    const taker = parseHolder(other ?? "");
    if (taker !== null && isAlive(taker.pid, taker.start)) return "wait";
    // A taker died within these few lines and left its reclaim lock behind; it is removed unless it changed.
    if (other !== null && readText(reclaim) === other) rmSync(reclaim, { force: true });
    return "retry";
  }
  try {
    if (readText(path) !== seen) return "retry";
    rmSync(path, { force: true });
    return "removed";
  } finally {
    release(reclaim, me);
  }
}

/** Creates `path` holding `text`, unless it exists. Written to a file of its own and linked, it appears whole or not at all. */
function createNew(path: string, text: string): boolean {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, text, { mode: FILE_MODE, flag: "wx" });
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
