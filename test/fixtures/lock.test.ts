// One process at a time for a run: the run's lock under the git common directory.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { acquireLock, type Holder, lockHolder, lockPath, removeLockDir } from "../../src/lock.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

const RUN_A = "20261211T103500123Z-aaaaaa";
const RUN_B = "20261211T103500999Z-bbbbbb";
const RUN_C = "20261211T103501000Z-cccccc";

/** The lock directory of run A in a new fixture repository. */
function commonDir(): string {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return lockPath(join(repo.dir, ".git"), RUN_A);
}

const holder = (run: string, pid = 1000): Holder => ({ pid, start: "then", run });
const alive = () => true;
const dead = () => false;

/** The lock's files, by number, and the holder each names. */
function files(dir: string): Record<string, unknown> {
  const lock = dir;
  return Object.fromEntries(
    readdirSync(lock)
      .sort()
      .map((name) => [name, JSON.parse(readFileSync(join(lock, name), "utf8"))]),
  );
}

describe("a FIFO put among a lock's files", () => {
  // Under the git directory, a process an agent turn left running can put one there (CORE-1367).
  test("is not waited on: it names no holder, and the lock is refused rather than taken past it", () => {
    const dir = commonDir();
    mkdirSync(dir, { recursive: true });
    execFileSync("mkfifo", [join(dir, "1")]);
    expect(lockHolder(dir, alive)).toBeNull();
    expect(() => acquireLock(dir, holder(RUN_A), alive)).toThrow(`cannot take the lock ${dir}`);
  });
});

// Root writes in any directory; CI runners are not root.
describe.skipIf(process.getuid?.() === 0)("a lock whose directory cannot be written (CORE-1641)", () => {
  test.each([
    ["the lock's directory", (dir: string) => dir],
    ["the directory it would be made in", (dir: string) => dirname(dir)],
  ])("is refused with the reason and what to do, and leaves no file: %s", (_, closed) => {
    const dir = commonDir();
    const at = closed(dir);
    mkdirSync(at, { recursive: true });
    chmodSync(at, 0o555);
    onTestFinished(() => chmodSync(at, 0o755));
    expect(() => acquireLock(dir, holder(RUN_A), alive)).toThrow(
      `the system refuses to write in the run's lock directory ${dir} (EACCES), because of the owner and mode of that directory or of one above it, or as a sandbox can: run this command outside that one. With no sandbox here, the owner and mode are for a person to change`,
    );
    expect(readdirSync(at)).toEqual([]);
  });
});

describe("the locks of two runs", () => {
  test("are apart: each run's lock is taken while the other's is held", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const common = join(repo.dir, ".git");
    expect(lockPath(common, RUN_A)).toBe(join(common, "pharn-loop", "locks", RUN_A));
    expect(acquireLock(lockPath(common, RUN_A), holder(RUN_A), alive).kind).toBe("held");
    expect(acquireLock(lockPath(common, RUN_B), holder(RUN_B, 2000), alive).kind).toBe("held");
  });

  test("are named by a run id only", () => {
    expect(() => lockPath("/repo/.git", "../../x")).toThrow("not a run id");
  });
});

describe("a run's lock", () => {
  test("is taken, names its holder, is refused to a second taker while its holder lives, and is released", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    expect(first.kind).toBe("held");
    expect(files(dir)).toEqual({ 1: holder(RUN_A) });

    expect(acquireLock(dir, holder(RUN_B, 2000), alive)).toEqual({ kind: "busy", holder: holder(RUN_A) });

    if (first.kind === "held") first.release();
    expect(files(dir)).toEqual({});
    expect(acquireLock(dir, holder(RUN_B, 2000), alive).kind).toBe("held");
  });

  test("whose holder is gone is stale: the next taker takes the next number, and the stale file stays", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const second = acquireLock(dir, holder(RUN_B, 2000), dead);
    expect(second.kind).toBe("held");
    expect(files(dir)).toEqual({ 1: holder(RUN_A), 2: holder(RUN_B, 2000) });
    if (second.kind === "held") second.release();
    expect(files(dir)).toEqual({ 1: holder(RUN_A) });
  });

  test("whose directory is removed once its holder released it, and kept while a lock is in it", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    // Another taker's lock, or a stale one, is in the directory: it is kept, with the directory.
    removeLockDir(dir);
    expect(files(dir)).toEqual({ 1: holder(RUN_A) });
    if (first.kind === "held") first.release();
    removeLockDir(dir);
    expect(existsSync(dir)).toBe(false);
    // A directory that is gone is not an error.
    removeLockDir(dir);
    expect(existsSync(dirname(dir))).toBe(true);
  });

  test("that cannot be read is stale", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    writeFileSync(join(dir, "1"), "{");
    expect(acquireLock(dir, holder(RUN_B), alive).kind).toBe("held");
  });

  test("is checked with the holder's process id and start", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const seen: [number, string | null][] = [];
    acquireLock(dir, holder(RUN_B), (pid, start) => {
      seen.push([pid, start]);
      return true;
    });
    expect(seen).toEqual([[1000, "then"]]);
  });

  test("released by its holder while another taker looks is read again", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    let looks = 0;
    const result = acquireLock(dir, holder(RUN_B, 2000), () => {
      looks++;
      // The holder releases the lock after the taker listed it and before it read it again.
      if (looks === 1 && first.kind === "held") first.release();
      return true;
    });
    expect(result).toEqual({ kind: "busy", holder: holder(RUN_A) });
  });

  test("two takers that find the same stale lock: one takes it, the other finds the winner and is busy", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    let winner: ReturnType<typeof acquireLock> | undefined;
    // B finds RUN_A gone. Before B creates the next number, C finds it gone too and takes it.
    const result = acquireLock(dir, holder(RUN_B, 2000), (pid) => {
      if (pid === 1000 && winner === undefined) winner = acquireLock(dir, holder(RUN_C, 3000), (p) => p !== 1000);
      return pid !== 1000;
    });
    expect(winner?.kind).toBe("held");
    expect(result).toEqual({ kind: "busy", holder: holder(RUN_C, 3000) });
    expect(files(dir)).toEqual({ 1: holder(RUN_A), 2: holder(RUN_C, 3000) });
  });

  test("a taker that judged an old lock never removes or passes a lock taken after it", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    // B finds RUN_A gone. Meanwhile C takes over RUN_A, and a third driver takes over C after C died.
    const result = acquireLock(dir, holder(RUN_B, 2000), (pid) => {
      if (pid === 1000 && Object.keys(files(dir)).length === 1) {
        acquireLock(dir, holder(RUN_C, 3000), dead);
        acquireLock(dir, holder(RUN_A, 4000), (p) => p !== 3000);
      }
      return pid === 4000;
    });
    expect(result).toEqual({ kind: "busy", holder: holder(RUN_A, 4000) });
    expect(files(dir)).toEqual({ 1: holder(RUN_A), 2: holder(RUN_C, 3000), 3: holder(RUN_A, 4000) });
  });

  test("released by a holder whose lock was taken over leaves the new holder's lock and its own file", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    acquireLock(dir, holder(RUN_B, 2000), dead);
    if (first.kind === "held") first.release();
    expect(files(dir)).toEqual({ 1: holder(RUN_A), 2: holder(RUN_B, 2000) });
  });

  test("ignores files that are not numbers, such as an unfinished temporary file", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    writeFileSync(join(dir, "7.abcd1234.tmp"), "x");
    writeFileSync(join(dir, "07"), "x");
    expect(acquireLock(dir, holder(RUN_B), alive)).toEqual({ kind: "busy", holder: holder(RUN_A) });
  });
});

describe("lockHolder", () => {
  test("names the live holder, and reads only: it creates no directory and no file", () => {
    const dir = commonDir();
    expect(lockHolder(dir, alive)).toBeNull();
    expect(existsSync(dir)).toBe(false);

    mkdirSync(dir, { recursive: true });
    expect(lockHolder(dir, alive)).toBeNull();
    expect(files(dir)).toEqual({});

    const taken = acquireLock(dir, holder(RUN_A), alive);
    expect(taken.kind).toBe("held");
    expect(lockHolder(dir, alive)).toEqual(holder(RUN_A));
    expect(lockHolder(dir, dead)).toBeNull();
    expect(files(dir)).toEqual({ 1: holder(RUN_A) });
  });

  test("a lock file that cannot be read has no holder", () => {
    const dir = commonDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "1"), "{");
    expect(lockHolder(dir, alive)).toBeNull();
  });

  test("a lock path that is not a directory is an error", () => {
    const dir = commonDir();
    mkdirSync(join(dir, ".."), { recursive: true });
    writeFileSync(dir, "");
    expect(() => lockHolder(dir, alive)).toThrow("ENOTDIR");
  });
});
