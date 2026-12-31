// Which processes a step left running, by the mark each has, and how the system's text about them is read (CORE-1530,
// CORE-1533).
import { describe, expect, test } from "vitest";
import {
  fewOf,
  firstNumber,
  leftOf,
  lockLimit,
  lowestValue,
  type Marking,
  type Member,
  parseJobs,
  parseList,
  parseLsof,
  procProblem,
  type Seen,
  sameStart,
  shownByOthers,
  showsStill,
  told,
  unmarkedAt,
  unseen,
} from "../../src/left-running.js";
import { hasEnded } from "../../src/process-table.js";

const one = (
  pid: number,
  parent: number,
  whose: Member["whose"],
  name = String(pid),
  adopted = parent === 1,
): Member => ({
  pid,
  name,
  parent,
  whose,
  adopted,
});

describe("procProblem", () => {
  test("says nothing where /proc shows the driver by its own id, as in a namespace of process ids with its own /proc", () => {
    expect(procProblem(7, 7)).toBeNull();
    expect(procProblem(process.pid)).toBeNull();
  });

  test.each([
    ["by another id, as the /proc of the system around its namespace does", 48213],
    ["not at all", undefined],
  ])("names /proc and what to mount where it shows the driver %s", (_, self) => {
    expect(procProblem(self, 7)).toBe(
      "/proc does not show it by its own process id, 7, as in a sandbox or a container that has a namespace of process " +
        "ids of its own and the /proc of the system around it: start it outside that one, or in one that mounts a /proc " +
        "of its own (bwrap: --proc /proc)",
    );
  });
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

describe("leftOf, where another process than process 1 can take one in", () => {
  // 10 is another's, as the systemd of a desktop session is.
  const left = (adopted: boolean) =>
    leftOf([one(10, 1, "another's"), one(20, 10, "not told", "20", adopted)], new Set(["10"]), 11);

  test("finds one that is not told and that such a process took in", () => {
    expect(left(true).map(({ pid }) => pid)).toEqual([20]);
  });

  test("finds none that it started itself", () => {
    expect(left(false)).toEqual([]);
  });
});

describe("parseList", () => {
  const LINE = "  865     1   865   501 17 SN   Sat Dec  5 08:11:42 2026";

  test("reads each process that runs, by its id and its start", () => {
    const text = [
      "    1     0     1     0  0 Ss   Sat Dec 12 08:11:12 2026    ",
      LINE,
      "  866   865   865   501 -5 Z    Sat Dec 12 08:11:43 2026",
      "",
    ];
    expect(parseList(text.join("\n"))).toEqual([
      { pid: 1, name: "1 Sat Dec 12 08:11:12 2026", parent: 0, group: 1, uid: 0, value: 0 },
      { pid: 865, name: "865 Sat Dec  5 08:11:42 2026", parent: 1, group: 865, uid: 501, value: 17 },
    ]);
  });

  test("reads a process of the user nobody, whose id macOS writes as -2, and the others with it", () => {
    const text = `${LINE}\n  866     1   866    -2  0 Ss   Sat Dec 12 08:11:43 2026\n`;
    expect(parseList(text)?.map(({ pid, uid }) => [pid, uid])).toEqual([
      [865, 501],
      [866, -2],
    ]);
  });

  test.each([
    ["one that lacks a field", "  866   865   501 17 SN   Sat Dec 12 08:11:43 2026"],
    ["one with more after the start, as the name of a program", `${LINE} a\rb`],
    ["one that U+2028 cuts in two", "  866   865   865   501 17 \u2028SN x Sat Dec 12 08:11:43 2026"],
    ["what ps says when it is refused", "ps: operation not permitted"],
  ])("gives nothing at all, and not the others alone, for a line that is not as it should be: %s", (_, line) => {
    expect(parseList(`${LINE}\n${line}\n${LINE}\n`)).toBeNull();
  });
});

/** A process as a driver sees it. 11 is the driver of the test, this process, 12 the one that shows its mark, 6. */
const seen = (pid: number, value: number, more: Partial<Seen> = {}): Seen => ({
  ...{ pid, name: `${pid} then`, parent: 1, group: pid, value, lasting: value >= 6, owned: true },
  ...more,
});
const DRIVER = process.pid;
const markingWith = (commands: Record<number, string>, jobs: number[] = []): Marking => ({
  step: () => ({ prefix: [], proven: () => new Set() }),
  list: () => [],
  alike: (value, other) => value === other,
  mayHave: (value, mark) => value >= mark,
  ...{ value: 6, unmarked: null, shows: 2 },
  commands: (pids) => new Map(pids.map((pid) => [pid, { command: commands[pid] ?? "sleep 60", start: "then" }])),
  jobs: () => new Set(jobs),
});
const DRIVERS = [seen(DRIVER, 0, { group: DRIVER }), seen(2, 6, { parent: DRIVER, group: DRIVER })];
const SHOWS = "/bin/sh -c read pharn-loop-mark";

describe("shownByOthers", () => {
  // 50 is another driver, and 51 the process it keeps.
  const other = seen(50, 0);
  const shown = (kept: Partial<Seen>, command = `${SHOWS} 9`, parent = other) =>
    shownByOthers(markingWith({ 51: command }), [...DRIVERS, parent, seen(51, 9, { parent: 50, group: 50, ...kept })]);

  test("reads the value of another driver's steps from the command line of the process it keeps", () => {
    expect(shown({})).toEqual([9]);
    // Whatever nice value a step gave that one since: it is not what the driver gives its steps.
    expect(shown({ value: 15 })).toEqual([9]);
  });

  test.each<[string, Partial<Seen>, (string | undefined)?, Seen?]>([
    ["is in another process group than its parent, as what a step starts and another process takes in", { group: 51 }],
    [
      "has process 1 for its parent, in whose group it is",
      { parent: 1, group: 1 },
      undefined,
      seen(1, 0, { group: 1 }),
    ],
    ["has a parent with a mark, as what a step starts", {}, undefined, seen(50, 6)],
    ["has a parent that is not there", { parent: 99, group: 99 }],
    ["says no value", {}, SHOWS],
    ["says more after it", {}, `${SHOWS} 9 x`],
    ["says the value of this driver's own steps", {}, `${SHOWS} 6`],
  ])("takes nothing from a process that %s", (_, kept, command, parent) => {
    expect(shown(kept, command, parent)).toEqual([]);
  });

  test("takes nothing from the driver's own", () => {
    const own = markingWith({ 2: `${SHOWS} 15` });
    expect(shownByOthers(own, [DRIVERS[0] as Seen, seen(2, 15, { parent: DRIVER, group: DRIVER })])).toEqual([]);
  });
});

describe("showsStill", () => {
  const own = seen(2, 6, { parent: DRIVER, group: DRIVER });
  const still = (one: Partial<Seen>, command = `${SHOWS} 6`, start = "then") =>
    showsStill(
      {
        ...markingWith({}),
        showsAs: own.name,
        commands: (pids) => new Map(pids.map((pid) => [pid, { command, start }])),
      },
      [DRIVERS[0] as Seen, { ...own, ...one }],
    );

  test("takes the process that shows the driver's mark for itself while nothing of it changed", () => {
    expect(still({})).toBe(true);
    // Where ps does not start there is no command line to read.
    expect(still({}, "sh", "")).toBe(true);
  });

  test.each<[string, Partial<Seen>, string?]>([
    // Each is enough alone. One that takes the id cannot have the first three as they were.
    ["started later", { name: "2 later" }],
    ["is no child of the driver", { parent: 1 }],
    ["is in another process group", { group: 2 }],
    ["says another command line", {}, "perl -e x"],
    ["says another value", {}, `${SHOWS} 7`],
    ["has another value", { value: 7 }],
  ])("does not take one with its id for it that %s", (_, one, command) => {
    expect(still(one, command)).toBe(false);
  });

  test("says no when it is gone, or the driver is not in the list", () => {
    const marking = { ...markingWith({ 2: `${SHOWS} 6` }), showsAs: own.name };
    expect(showsStill(marking, DRIVERS)).toBe(true);
    expect(showsStill(marking, [DRIVERS[0] as Seen])).toBe(false);
    expect(showsStill(marking, [own])).toBe(false);
  });
});

describe("told", () => {
  const whose = (marking: Marking, one: Seen, ...more: Seen[]) =>
    told(marking, [...DRIVERS, ...more, one], new Set(), new Set()).find(({ pid }) => pid === one.pid)?.whose;

  test("does not tell one as nice as a step whose parent has ended, and takes one that is less nice for another's", () => {
    expect(whose(markingWith({}), seen(60, 6))).toBe("not told");
    expect(whose(markingWith({}), seen(61, 5))).toBe("another's");
  });

  test("takes a job of the system's service for another's", () => {
    expect(whose(markingWith({}, [62]), seen(62, 17))).toBe("another's");
    expect(whose(markingWith({}, [1]), seen(63, 17))).toBe("not told");
  });

  test("takes one with the value of another driver's steps for another's, also once that driver has ended", () => {
    const marking = markingWith({ 51: `${SHOWS} 9` });
    const others = [seen(50, 0), seen(51, 9, { parent: 50, group: 50 })];
    expect(whose(marking, seen(64, 9), ...others)).toBe("another's");
    expect(whose(marking, seen(64, 9))).toBe("another's");
    // Another process that takes that value later is not told.
    expect(whose(marking, seen(65, 9))).toBe("not told");
  });
});

test.each([
  ["a job of a CI system that starts them below 0, as GitHub's on macOS", -20, 6],
  ["just below 0", -1, 6],
  ["a person's shell", 0, 6],
  ["a job zsh starts in the background", 5, 11],
  ["one with less room than that", 15, 20],
  ["the last with any", 19, 20],
])("the lowest value of a driver's steps is above that of ordinary processes: %s", (_, own, lowest) => {
  expect(lowestValue(own)).toBe(lowest);
});

describe("firstNumber", () => {
  const STEPS = 2 ** 20;
  /** The lowest and the highest it can give for a driver whose own limit is `own`. */
  const range = (own: number) => [firstNumber(own, (from) => from), firstNumber(own, (_, to) => to - 1)];

  test.each([0, 1, 2, 2 ** 40, 2 ** 41 - 1, Number.NaN])("has no room below a limit of %d", (own) => {
    expect(firstNumber(own)).toBeNull();
  });

  test.each([
    ["none", Number.POSITIVE_INFINITY],
    ["the highest a shell sets", 2 ** 63],
    ["the lowest with room", 2 ** 41],
    ["that of a step of another driver, no multiple of the number of steps", 2 ** 47 + 12_345],
    ["one more than such a multiple", STEPS * 2 ** 22 + 1],
  ])("gives whole numbers with room for each step below the driver's own limit: %s", (_, own) => {
    for (const first of [...range(own), firstNumber(own)]) {
      expect(Number.isSafeInteger(first)).toBe(true);
      expect(first).toBeGreaterThanOrEqual(2 ** 40);
      expect((first ?? 0) + STEPS).toBeLessThanOrEqual(own);
      expect((first ?? 0) % STEPS).toBe(0);
    }
  });

  test("finds room for five drivers, each inside a step of the one before", () => {
    let own = Number.POSITIVE_INFINITY;
    for (let depth = 0; depth < 5; depth += 1) own = (firstNumber(own, (from) => from) ?? 0) + 1;
    expect(own).toBeGreaterThan(2 ** 40);
  });
});

describe("hasEnded", () => {
  const stat = (state: string, threads: number): string =>
    `7 (a) b) ${state} 1 7 7 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 ${threads} 0 123 0 0`;

  test.each<[string, number, boolean]>([
    ["S", 1, false],
    ["Z", 0, true],
    ["Z", 1, true],
    ["X", 3, true],
    // Its first thread has ended, and others go on.
    ["Z", 2, false],
  ])("state %s with %d threads: %s", (state, threads, ended) => {
    expect(hasEnded(stat(state, threads))).toBe(ended);
  });
});

test("parseJobs reads the ids of the jobs of launchd that run", () => {
  const text = "PID\tStatus\tLabel\n-\t0\tcom.apple.x\n865\t0\tcom.apple.metadata.mdbulkimport\n34\t-9\t12 34\n";
  expect([...parseJobs(text)]).toEqual([865, 34]);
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

// What a stop records of a process, as macOS and as Linux write it, and what a later look reads.
test.each<[string, string, string, boolean]>([
  ["macOS, a day of one digit", "Mon Dec 7 13:27:36 2026", "Mon Dec  7 13:27:36 2026", true],
  ["macOS, a day of two", "Sun Dec 27 13:27:36 2026", "Sun Dec 27 13:27:36 2026", true],
  ["macOS, the id in use again", "Mon Dec 7 13:27:36 2026", "Mon Dec 7 13:29:36 2026", false],
  ["Linux, counted back twice", "Mon Dec 07 2026 13:27:36", "Mon Dec 07 2026 13:27:37", true],
  ["Linux, the id in use again", "Mon Dec 07 2026 13:27:36", "Mon Dec 07 2026 13:29:36", false],
  ["a start that nothing could read", "", "Mon Dec 07 2026 13:27:36", true],
  ["one that nothing can read now", "Mon Dec 7 13:27:36 2026", "", true],
])("sameStart: %s", (_, recorded, now, same) => {
  expect(sameStart(recorded, now)).toBe(same);
});

test("fewOf names five processes, and how many more there are", () => {
  expect(fewOf(["1 (a)", "2 (b)"])).toBe("1 (a), 2 (b)");
  expect(fewOf(["1", "2", "3", "4", "5", "6", "7"])).toBe("1, 2, 3, 4, 5 and 2 more");
});

test("unmarkedAt says why no run starts where the processes are hidden, or at the highest nice value", () => {
  expect(unmarkedAt(0, false)).toBeNull();
  expect(unmarkedAt(19, false)).toBeNull();
  expect(unmarkedAt(20, false)).toContain("it runs at nice 20, and no process can be nicer");
  const rules = "(allow process-info* (target same-sandbox)) (allow process-info-listpids)";
  for (const own of [0, 20]) expect(unmarkedAt(own, true)).toContain(rules);
});

test("unseen names the step, and says to go on outside the sandbox", () => {
  const { why, processes } = unseen("its step build (iteration 1)");
  expect(why).toContain("it cannot tell whether its step build (iteration 1) left something running: ");
  expect(why).toContain("Go on outside it: ");
  expect(processes).toEqual([]);
});

test("unseen says to start a new run outside the sandbox when the run is over", () => {
  const { why, processes } = unseen("its step build (iteration 1)", true);
  expect(why).toContain("it cannot tell whether its step build (iteration 1) left something running: ");
  expect(why).toContain("This run does not go on: outside that sandbox, end what is not yours, then start a new run");
  expect(why).not.toContain("Go on outside it");
  expect(processes).toEqual([]);
});
