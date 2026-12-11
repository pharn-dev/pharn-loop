// One driver at a time in a repository: the lock under the git common directory.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { acquireLock, type Holder, lockPath } from "../../src/lock.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

const RUN_A = "20261211T103500123Z-aaaaaa";
const RUN_B = "20261211T103500999Z-bbbbbb";

function commonDir(): string {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  return join(repo.dir, ".git");
}

const holder = (run: string, pid = 1000): Holder => ({ pid, start: "then", run });
const alive = () => true;
const dead = () => false;

describe("the repository lock", () => {
  test("is taken, names its holder, is refused to a second taker while its holder lives, and is released", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    expect(first.kind).toBe("held");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual(holder(RUN_A));

    expect(acquireLock(dir, holder(RUN_B, 2000), alive)).toEqual({ kind: "busy", holder: holder(RUN_A) });

    if (first.kind === "held") first.release();
    expect(existsSync(lockPath(dir))).toBe(false);
    expect(acquireLock(dir, holder(RUN_B, 2000), alive).kind).toBe("held");
  });

  test("whose holder is gone is stale: the next taker takes it, and leaves no other file", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const second = acquireLock(dir, holder(RUN_B, 2000), dead);
    expect(second.kind).toBe("held");
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual(holder(RUN_B, 2000));
    expect(readdirSync(join(dir, "pharn-loop"))).toEqual(["lock"]);
  });

  test("that cannot be read is stale", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    writeFileSync(lockPath(dir), "{");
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

  test("a stale lock that another taker removes first is taken on the next attempt", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const result = acquireLock(dir, holder(RUN_B), () => {
      rmSync(lockPath(dir));
      return false;
    });
    expect(result.kind).toBe("held");
  });

  test("a lock that another taker put in place of the stale one is left in place, and is busy", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const fresh = holder(RUN_B, 3000);
    let calls = 0;
    // The first look finds RUN_A gone; before it is moved aside, another taker has replaced it with its own lock.
    const result = acquireLock(dir, holder(RUN_B, 2000), () => {
      calls++;
      if (calls === 1) writeFileSync(lockPath(dir), JSON.stringify(fresh));
      return calls > 1;
    });
    expect(result).toEqual({ kind: "busy", holder: fresh });
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual(fresh);
    expect(readdirSync(join(dir, "pharn-loop"))).toEqual(["lock"]);
  });

  test("waits for another taker that is removing the stale lock, and never removes the lock that taker created", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    const taker = holder(RUN_B, 3000);
    // Another taker holds the reclaim lock: it has found RUN_A gone and is replacing it.
    writeFileSync(`${lockPath(dir)}.reclaim`, JSON.stringify(taker));
    let looks = 0;
    const result = acquireLock(dir, holder(RUN_B, 2000), (pid) => {
      if (pid === 1000) return false;
      looks++;
      if (looks === 2) {
        // The other taker finishes: it removed RUN_A and created its own lock.
        rmSync(lockPath(dir));
        writeFileSync(lockPath(dir), JSON.stringify(taker));
        rmSync(`${lockPath(dir)}.reclaim`);
      }
      return true;
    });
    expect(result).toEqual({ kind: "busy", holder: taker });
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual(taker);
  });

  test("removes a reclaim lock whose taker died, and takes the stale lock", () => {
    const dir = commonDir();
    acquireLock(dir, holder(RUN_A), alive);
    writeFileSync(`${lockPath(dir)}.reclaim`, JSON.stringify(holder(RUN_B, 3000)));
    expect(acquireLock(dir, holder(RUN_B, 2000), dead).kind).toBe("held");
    expect(readdirSync(join(dir, "pharn-loop"))).toEqual(["lock"]);
  });

  test("released by a holder whose lock was taken over leaves the new holder's lock", () => {
    const dir = commonDir();
    const first = acquireLock(dir, holder(RUN_A), alive);
    acquireLock(dir, holder(RUN_B, 2000), dead);
    if (first.kind === "held") first.release();
    expect(JSON.parse(readFileSync(lockPath(dir), "utf8"))).toEqual(holder(RUN_B, 2000));
  });
});
