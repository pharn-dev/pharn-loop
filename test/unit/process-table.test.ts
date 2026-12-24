// Which processes a killed turn started outside its group, and which the first gits of `run` left in the driver's, from
// the table the system gives.
import { describe, expect, test } from "vitest";
import { escapedFrom, leftInGroup, type ProcessEntry, parsePs, parseStat } from "../../src/process-table.js";

const entry = (pid: number, parent: number, group: number, start = `at ${pid}`): ProcessEntry => ({
  pid,
  parent,
  group,
  start,
});

describe("escapedFrom", () => {
  // 10 leads the group; 11 is in it; 20 left it and has a child 21; 22 is a child of 11 in a group of its own.
  const table = [
    entry(1, 0, 1),
    entry(21, 20, 20),
    entry(22, 11, 22),
    entry(10, 5, 10),
    entry(11, 10, 10),
    entry(20, 10, 20),
    entry(30, 1, 30),
  ];
  const pids = (entries: readonly ProcessEntry[]) => entries.map(({ pid }) => pid).sort();

  test("finds the descendants outside the group, whatever their order in the table, and no other process", () => {
    expect(pids(escapedFrom(10, table, []))).toEqual([20, 21, 22]);
  });

  test("still finds them, and what they started since, once the leader has ended", () => {
    const later = [entry(1, 0, 1), entry(20, 1, 20), entry(23, 20, 23), entry(30, 1, 30)];
    expect(pids(escapedFrom(10, later, []))).toEqual([]);
    expect(pids(escapedFrom(10, later, escapedFrom(10, table, [])))).toEqual([20, 23]);
  });

  test("does not take a later process with the same id for one it found", () => {
    const reused = [entry(20, 1, 20, "later"), entry(24, 20, 24)];
    expect(escapedFrom(10, reused, [entry(20, 10, 20)])).toEqual([]);
  });
});

describe("leftInGroup", () => {
  // 10 leads the driver's group, a shell; 11 is the driver, 12 another job of the shell.
  const before = [entry(1, 0, 1), entry(5, 1, 5), entry(10, 5, 10), entry(11, 10, 10), entry(12, 10, 10)];
  const left = (now: readonly ProcessEntry[], driver = 11, earlier: readonly ProcessEntry[] = before) =>
    leftInGroup(driver, earlier, now).map(({ pid }) => pid);

  // 20 was left by a program that has ended, and started 21.
  const orphan = [entry(21, 20, 10), entry(20, 1, 10)];

  test("finds a process whose parent ended, and what it started", () => {
    expect(left(before)).toEqual([]);
    expect(left([...before, ...orphan])).toEqual([21, 20]);
  });

  test("finds none in another group, such as one in a session of its own", () => {
    expect(left([...before, ...orphan, entry(33, 1, 33)])).toEqual([21, 20]);
  });

  test("finds none that ran before, also one whose parent had ended", () => {
    const earlier = [...before, entry(13, 1, 10)];
    expect(left([...earlier, ...orphan], 11, earlier)).toEqual([21, 20]);
  });

  test("finds none that descends from one that ran before: a new child of the shell, of its other job, or of the driver", () => {
    const others = [entry(31, 30, 10), entry(30, 12, 10), entry(32, 11, 10), entry(34, 10, 10)];
    expect(left([...before, ...orphan, ...others])).toEqual([21, 20]);
  });

  test("takes an id that was in use before for a new process when its start is another", () => {
    const now = before.map((one) => (one.pid === 12 ? entry(12, 1, 10, "later") : one));
    expect(left(now)).toEqual([12]);
  });

  test("finds it in a container, where process 1 is the driver or in its group", () => {
    const alone = [entry(1, 0, 1)];
    expect(left([...alone, entry(20, 1, 1)], 1, alone)).toEqual([20]);
    const under = [entry(1, 0, 1), entry(7, 1, 1)];
    expect(left([...under, entry(20, 1, 1)], 7, under)).toEqual([20]);
  });

  test("throws when a table cannot be read, or the driver's own start reads otherwise in the two", () => {
    const unread = "the processes that run cannot be read";
    expect(() => left([])).toThrow(unread);
    expect(() => left(before, 11, [])).toThrow(unread);
    expect(() =>
      left(
        before,
        11,
        before.map((one) => ({ ...one, start: "an hour later" })),
      ),
    ).toThrow(unread);
  });
});

describe("the process table", () => {
  test("reads a line of /proc, whatever the command name holds", () => {
    const after = Array.from({ length: 30 }, (_, index) => String(index + 100));
    const stat = (name: string) => `42 (${name}) S 7 9 ${after.join(" ")}\n`;
    // Field 22 is the start: the 17th after the group, which is field 5.
    const read = { pid: 42, parent: 7, group: 9, start: after[16] };
    expect(parseStat(stat("sh"))).toEqual(read);
    expect(parseStat(stat("a) R 1 (b"))).toEqual(read);
    expect(parseStat("")).toBeNull();
  });

  test("reads the lines of ps, and leaves out one that is not a process", () => {
    const text =
      "    1     0     1 Mon Dec  7 09:00:00 2026\n  420     1   420 Sat Dec 12 10:11:12 2026    \nps: x\n\n";
    expect(parsePs(text)).toEqual([
      { pid: 1, parent: 0, group: 1, start: "Mon Dec 7 09:00:00 2026" },
      { pid: 420, parent: 1, group: 420, start: "Sat Dec 12 10:11:12 2026" },
    ]);
  });
});
