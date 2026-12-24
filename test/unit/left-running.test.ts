// Which processes of the driver's group the first gits of `run` left there, by the mark each has, and how the system's
// text about them is read (CORE-1530).
import { describe, expect, test } from "vitest";
import { fewOf, leftOf, lockLimit, type Member, parseLsof } from "../../src/left-running.js";

const one = (pid: number, parent: number, whose: Member["whose"], name = String(pid), leads = true): Member => ({
  pid,
  name,
  parent,
  whose,
  leads,
  program: "sh",
});

describe("leftOf", () => {
  // 11 is the driver, 10 the shell that started it, and 12 another job of that shell.
  const DRIVER = 11;
  const shell = [one(10, 5, "another's"), one(12, 10, "another's")];
  const left = (more: readonly Member[], known: readonly string[] = ["10", "12"], driver = DRIVER) =>
    leftOf([...shell, ...more], new Set(known), driver).map(({ pid }) => pid);

  test("finds what is the step's by the mark, whatever its parent is", () => {
    expect(left([])).toEqual([]);
    expect(left([one(20, 1, "the step's"), one(21, 20, "the step's"), one(22, 10, "the step's")])).toEqual([
      20, 21, 22,
    ]);
  });

  test("finds what is not told and whose parent has ended, and what that one started", () => {
    expect(left([one(20, 1, "not told"), one(21, 20, "not told")])).toEqual([20, 21]);
  });

  test("finds nothing that is another's, also when its parent has ended", () => {
    expect(left([one(20, 1, "another's"), one(21, 20, "another's")])).toEqual([]);
  });

  test("finds no git of a second run that started meanwhile, though it is not told: it descends from another's", () => {
    expect(left([one(30, 1, "another's"), one(32, 31, "not told"), one(31, 30, "not told")])).toEqual([]);
  });

  test("finds none that is not told and ran before, nor what it starts, also when it has another parent now", () => {
    expect(left([one(20, 1, "not told"), one(21, 20, "not told")], ["10", "12", "20"])).toEqual([]);
  });

  test("takes an id that was in use before for a new process when it goes by another name now", () => {
    expect(left([one(20, 1, "not told", "20 later")], ["10", "12", "20 before"])).toEqual([20]);
  });

  test("finds none that the driver itself started and that is not told", () => {
    expect(left([one(20, DRIVER, "not told")])).toEqual([]);
  });

  test("tells a new process of process 1 by its mark alone, where process 1 is in the group or the driver", () => {
    const orphans = [one(20, 1, "the step's"), one(21, 1, "not told"), one(22, 1, "another's")];
    expect(left([one(1, 0, "another's"), ...orphans], ["1", "10", "12"])).toEqual([20, 21]);
    expect(left(orphans, ["10", "12"], 1)).toEqual([20, 21]);
  });

  test("finds what is the step's below a process of the group that takes in orphans", () => {
    expect(left([one(20, 12, "the step's")])).toEqual([20]);
  });
});

describe("parseLsof", () => {
  test("reads each process with its fields, and each of its files with that file's", () => {
    const text = "p10\ng10\nR5\ncsh\nfcwd\nD0x1000011\ni23\np11\nR10\ncnode x\nfcwd\ni2\nf3\nD0x1000012\ni99\n";
    expect(parseLsof(text)).toEqual([
      { p: "10", g: "10", R: "5", c: "sh", files: [{ f: "cwd", D: "0x1000011", i: "23" }] },
      {
        p: "11",
        R: "10",
        c: "node x",
        files: [
          { f: "cwd", i: "2" },
          { f: "3", D: "0x1000012", i: "99" },
        ],
      },
    ]);
    expect(parseLsof("")).toEqual([]);
  });
});

describe("lockLimit", () => {
  const line = (soft: string, hard: string): string =>
    "Limit                     Soft Limit           Hard Limit           Units     \n" +
    "Max address space         unlimited            unlimited            bytes     \n" +
    `Max file locks            ${soft.padEnd(20)} ${hard.padEnd(20)} locks     \n` +
    "Max pending signals       63411                63411                signals   \n";

  test("reads the hard limit, which nothing raises again without root", () => {
    expect(lockLimit(line("unlimited", "unlimited"))).toBe(Number.POSITIVE_INFINITY);
    expect(lockLimit(line("7", "123456789012345"))).toBe(123456789012345);
    expect(lockLimit("Max file size  unlimited  unlimited  bytes\n")).toBeNull();
  });
});

test("fewOf names five processes, and how many more there are", () => {
  expect(fewOf(["1 (a)", "2 (b)"])).toBe("1 (a), 2 (b)");
  expect(fewOf(["1", "2", "3", "4", "5", "6", "7"])).toBe("1, 2, 3, 4, 5 and 2 more");
});
