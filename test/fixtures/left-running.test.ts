// The mark of a step on this system, given to the first gits of `run` (CORE-1530) and to every step (CORE-1533): it holds,
// what a git leaves keeps it, and only what holds it is sent a signal.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import {
  closeMark,
  endLeft,
  hidesWhatStarts,
  LET_END,
  type Left,
  lockLimit,
  type Mark,
  type Member,
  newMark,
} from "../../src/left-running.js";
import { processTable } from "../../src/process-table.js";
import { driverRepo, runCli, WRITES_COVERAGE, WRITES_FEATURE } from "../support/driver-harness.js";
import { letEndSoon } from "../support/let-end.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const LINUX = process.platform === "linux";

const limitOf = (pid: number | "self"): number | null => lockLimit(readFileSync(`/proc/${pid}/limits`, "utf8"));

async function marked(): Promise<Mark> {
  const mark = await newMark();
  onTestFinished(() => closeMark(mark));
  return mark;
}

/** What `ps` shows as the command of `pid`, or nothing once it is gone. */
function commandOf(pid: number): string {
  const { stdout } = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  return stdout ?? "";
}

/**
 * Starts `script` in a shell, as a marked git is started when `mark` is given, and waits until it writes a line. When
 * the script ends in an `exec`, it waits for that too: between the line and the `exec`, `ps` still shows the shell
 * and its script as the command, and a test that reads the command then reads the wrong one.
 */
async function starts(script: string, mark?: Mark, detached = false): Promise<ChildProcess & { pid: number }> {
  const [program = "/bin/sh", ...args] = [...(mark?.prefix ?? []), "/bin/sh", "-c", script];
  const child = spawn(program, args, {
    detached,
    stdio: ["ignore", "pipe", "ignore", ...(mark === undefined ? [] : [mark.file])],
  });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await new Promise((resolve) => child.stdout?.once("data", resolve));
  const { pid } = child as ChildProcess & { pid: number };
  if (/(^|; )exec [^;<>]+$/.test(script)) {
    await waitFor(() => !commandOf(pid).includes(script), "the shell to become what its script ends in");
  }
  return child as ChildProcess & { pid: number };
}

const WAITS = "echo; exec sleep 60";

test("the mark holds here: a process that starts with it reads as git's, by what nothing takes off too", async () => {
  const mark = await marked();
  expect(mark.known).not.toBeNull();
  expect(mark.prefix.length).toBeGreaterThan(0);
  const child = await starts(WAITS, mark);
  if (LINUX) {
    expect(limitOf("self")).toBe(Number.POSITIVE_INFINITY);
    expect(mark.prefix).toContain(String(limitOf(child.pid)));
  } else {
    // Six more, or the first value after it that no other driver here gives its steps.
    expect(Number(mark.prefix[2])).toBeGreaterThanOrEqual(6);
    expect(getPriority(child.pid)).toBe(getPriority() + Number(mark.prefix[2]));
  }
  expect(mark.members()?.find(({ pid }) => pid === child.pid)).toMatchObject({
    whose: "the step's",
    parent: process.pid,
  });
  // The driver stays as it was, and does not list itself.
  expect(mark.members()?.map(({ pid }) => pid)).not.toContain(process.pid);
});

test.each<[string, string, boolean, Member["whose"]]>([
  ["a process that git did not start", WAITS, false, "another's"],
  ["one that is 5 nicer, as zsh starts a job in the background", `echo; exec nice -n 5 sleep 60`, false, "another's"],
  ["one of git's in an empty environment", "echo; exec env -i /bin/sleep 60", true, "the step's"],
  [
    "one of git's that asks to be less nice",
    "nice -n -1 true; renice -n 0 -p $$; echo; exec sleep 60",
    true,
    "the step's",
  ],
])("%s", async (_, script, isGits, whose) => {
  const mark = await marked();
  const { pid } = await starts(script, isGits ? mark : undefined);
  const now = (): Member["whose"] | undefined => mark.members()?.find((one) => one.pid === pid)?.whose;
  await waitFor(() => now() === whose, `${whose}, not ${now()}`);
});

test("one of git's that closes the file and takes another limit is not told, and never another's", async () => {
  const mark = await marked();
  const drops = "ulimit -w 5 2> /dev/null || ulimit -x 5 2> /dev/null; ulimit -w unlimited 2> /dev/null; exec 3<&-";
  const { pid } = await starts(`${drops}; ${WAITS}`, mark);
  expect(mark.members()?.find((one) => one.pid === pid)?.whose).toBe("not told");
});

test("two marks tell their gits apart", async () => {
  const [one, other] = [await marked(), await marked()];
  const { pid } = await starts(WAITS, one);
  const whose = (mark: Mark) => mark.members()?.find((member) => member.pid === pid)?.whose;
  expect([whose(one), whose(other)]).toEqual(["the step's", "not told"]);
});

/**
 * Runs `script` in the module's own process, in a group of its own, started by `under` when that is given, and returns
 * the JSON it prints. There `git` runs a script as a marked git does, `job` as a shell of a person's does, and each
 * returns the process ids it wrote; `ran` says which of them still run, and ends those.
 */
function inItsOwnGroup(script: string, under: readonly string[] = [], timeout = 20_000): unknown {
  const module = fileURLToPath(new URL("../../dist/left-running.js", import.meta.url));
  const text = `import { spawnSync } from "node:child_process";
    import { newMark, endLeft, LET_END } from ${JSON.stringify(module)};
    const mark = await newMark();
    const shell = (prefix, script, ...files) => {
      const [program, ...args] = [...prefix, "/bin/sh", "-c", script];
      const { stdout } = spawnSync(program, args, { stdio: ["ignore", "pipe", "ignore", ...files], encoding: "utf8" });
      return stdout.trim().split("\\n").map(Number);
    };
    const git = (script) => shell(mark.prefix, script, mark.file);
    const job = (script) => shell([], script);
    const ran = (pids) => pids.map((pid) => { try { return process.kill(pid, "SIGKILL"); } catch { return false; } });
    ${script}`;
  const [program = "", ...args] = [...under, process.execPath, "--input-type=module", "-e", text];
  const options = { detached: true, encoding: "utf8", timeout } as const;
  const ran = spawnSync(program, args, options);
  expect(ran.stderr).toBe("");
  return JSON.parse(ran.stdout);
}

/** For a script of inItsOwnGroup that leaves what is not told: it gets half a second to end by itself. */
const SOON = "LET_END.ms = 500;";

/** Leaves `command` running and writes its process id. */
const leaves = (command: string): string => `${command} > /dev/null 2>&1 & echo $!`;

test("what a git leaves running is ended and named: in the background, started twice over, with no environment, and one that ignores SIGTERM", () => {
  const scripts = [
    leaves("sleep 60"),
    `( ( ${leaves("sleep 61")} ) & )`,
    leaves("env -i /bin/sleep 62"),
    leaves("nohup sleep 63"),
    leaves(`sh -c 'trap "" TERM; while :; do sleep 1; done'`),
  ];
  const { pids, left, alive } = inItsOwnGroup(`
    const pids = ${JSON.stringify(scripts)}.map(git).flat();
    const left = await endLeft(mark);
    const alive = pids.filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
    console.log(JSON.stringify({ pids, left, alive }));
  `) as { pids: number[]; left: { ended: string[]; notTold: string[] }; alive: number[] };
  expect(pids).toHaveLength(scripts.length);
  expect(alive).toEqual([]);
  expect(left.notTold).toEqual([]);
  // The one that ignores SIGTERM can have started another `sleep 1` meanwhile.
  const named = left.ended.filter((text) => pids.includes(Number.parseInt(text, 10)));
  expect(named.map((text) => Number.parseInt(text, 10)).sort()).toEqual([...pids].sort());
  expect(left.ended.find((text) => text.startsWith(`${pids[0]} `))).toMatch(/^\d+ \(sleep 60, started \w{3} \w{3} /);
});

test("what a git leaves without the proof is named, and gets no signal", () => {
  const drops = "exec 3<&-; ulimit -w 5 2> /dev/null || ulimit -x 5 2> /dev/null";
  const { pids, left, alive } = inItsOwnGroup(`${SOON}
    const pids = git(${JSON.stringify(`${drops}; ${leaves("sleep 60")}`)});
    const left = await endLeft(mark);
    const alive = pids.map((pid) => process.kill(pid, "SIGKILL"));
    console.log(JSON.stringify({ pids, left, alive }));
  `) as { pids: number[]; left: { ended: string[]; notTold: string[] }; alive: boolean[] };
  expect(alive).toEqual([true]);
  expect(left).toEqual({
    ended: [],
    notTold: [expect.stringMatching(new RegExp(`^${pids[0]} \\(sleep 60, started `))],
    still: [{ pid: pids[0], start: expect.any(String), command: "sleep 60" }],
  });
});

interface Looked {
  pids: number[];
  left: Left;
  alive: boolean[];
}

test("a server that a target of make -j starts meanwhile, and leaves, stays, and what git left is ended", () => {
  // An old make ends only once nothing holds the pipe it counts its jobs with, descriptors 3 and 4.
  const makefile = `all: one other\none:\n\t@${leaves("sleep 62 3>&- 4>&-").replaceAll("$", "$$$$")}\nother:\n\t@true\n`;
  const { servers, left, alive } = inItsOwnGroup(`
    const pids = git(${JSON.stringify(leaves("sleep 60"))});
    const servers = job(${JSON.stringify(`printf %s ${shellQuote(makefile)} | make -s -j2 -f -`)});
    const left = await endLeft(mark);
    console.log(JSON.stringify({ servers, left, alive: [ran(pids), ran(servers)] }));
  `) as { servers: number[]; left: Left; alive: boolean[][] };
  expect(servers).toEqual([expect.any(Number)]);
  expect(left).toEqual({ ended: [expect.stringContaining("(sleep 60, ")], notTold: [] });
  expect(alive).toEqual([[false], [true]]);
});

test.each<[string, string, number]>([
  ["whose git still runs, is left alone with it", "spawn", 0],
  ["whose git left a process, is left alone with that one too: the mark of its own shows whose it is", "spawnSync", 1],
])("a second run that a script starts meanwhile, and then ends, %s", (_, runs, leftByIt) => {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-two-runs-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const wait = `const wait = async (file) => {
      for (let n = 0; n < 500 && !existsSync(file); n += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    };`;
  // It looks once the first has.
  const second = `
    import { spawn, spawnSync } from "node:child_process"; import { existsSync, renameSync, writeFileSync } from "node:fs";
    import { newMark, endLeft } from ${JSON.stringify(fileURLToPath(new URL("../../dist/left-running.js", import.meta.url)))};
    ${wait}
    const mark = await newMark();
    const script = ${JSON.stringify(runs === "spawn" ? "echo $$; exec sleep 61" : leaves("sleep 61"))};
    const [program, ...args] = [...mark.prefix, "/bin/sh", "-c", script];
    const git = ${runs}(program, args, { stdio: ["ignore", "pipe", "ignore", mark.file], encoding: "utf8" });
    const said = git.pid !== undefined && git.kill ? await new Promise((done) => git.stdout.once("data", done)) : git.stdout;
    writeFileSync("new", String(Number(said))); renameSync("new", "git");
    await wait("go");
    git.kill?.();
    writeFileSync("new", JSON.stringify(await endLeft(mark))); renameSync("new", "second");`;
  writeFileSync(join(dir, "second.mjs"), second);
  const starts = `cd ${shellQuote(dir)}; ${shellQuote(process.execPath)} second.mjs > /dev/null 2>&1 & echo $!`;
  const { first, ends, git, still, after } = inItsOwnGroup(`
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    ${wait}
    process.chdir(${JSON.stringify(dir)});
    const [run] = job(${JSON.stringify(starts)});
    const pids = git(${JSON.stringify(leaves("sleep 60"))});
    await wait("git");
    const theirs = Number(readFileSync("git", "utf8"));
    const first = await endLeft(mark);
    const still = [run, theirs].map((pid) => process.kill(pid, 0));
    writeFileSync("go", "");
    await wait("second");
    const ends = JSON.parse(readFileSync("second", "utf8"));
    console.log(JSON.stringify({ first, ends, git: theirs, still, after: ran([...pids, theirs]) }));
  `) as { first: Left; ends: Left; git: number; still: boolean[]; after: boolean[] };
  const theirs = expect.stringMatching(new RegExp(`^${git} \\(sleep 61, `));
  expect(first).toEqual({ ended: [expect.stringContaining("(sleep 60, ")], notTold: [] });
  expect(still).toEqual([true, true]);
  // Each ends what its own gits left.
  expect(ends).toEqual({ ended: Array(leftByIt).fill(theirs), notTold: [] });
  expect(after).toEqual([false, false]);
});

describe.runIf(process.platform === "darwin")("on macOS", () => {
  /** A chain of processes that ignore SIGTERM, each of which starts the next and ends, until `stop` is there or for 20 s. */
  const chain = (stop: string, first: string): string =>
    `${first}perl -e ${shellQuote(
      `$SIG{TERM} = "IGNORE"; my $end = time + 20; while (time < $end && !-e "${stop}") ` +
        "{ select(undef, undef, undef, 0.001); my $next = fork; exit if $next or !defined $next }",
    )} > /dev/null 2>&1`;

  test.each([
    ["that keeps the file and that lsof does not show", ""],
    ["that closes the file", "exec 3<&-; "],
  ])("a chain of short processes %s is named, and never passed over in silence", (_, first) => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-chain-"));
    const stop = join(dir, "stop");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const left = inItsOwnGroup(`${SOON}
      import { writeFileSync } from "node:fs";
      git(${JSON.stringify(chain(stop, first))});
      let left;
      try { left = await endLeft(mark); } finally { writeFileSync(${JSON.stringify(stop)}, ""); }
      console.log(JSON.stringify(left));
    `) as Left;
    expect(left).toEqual({ ended: expect.any(Array), notTold: expect.any(Array), still: expect.any(Array) });
    // One at a time, or two where the look falls between the start of the next and the end.
    expect(left.notTold.length).toBeGreaterThan(0);
    // Each is gone when ps is asked for its command line, but where the look falls right.
    expect(left.notTold.every((text) => /^\d+ \((perl|it cannot be read\))/.test(text))).toBe(true);
  });

  const under = (profile: string): string[] => ["/usr/bin/sandbox-exec", "-p", `(version 1)${profile}`];
  const both = `const pids = [...git(${JSON.stringify(leaves("sleep 60"))}), ...job(${JSON.stringify(leaves("sleep 61"))})];
    const left = await endLeft(mark);
    console.log(JSON.stringify({ pids, left, alive: ran(pids) }));`;

  // It reads no command line there, so what a test of another file leaves just then is not told: that gets its minute.
  test("in another sandbox that starts no ps, what git left is ended, and a job started meanwhile stays", () => {
    const { pids, left, alive } = inItsOwnGroup(both, under("(allow default)"), 80_000) as Looked;
    expect(left).toEqual({ ended: [expect.stringMatching(new RegExp(`^${pids[0]} \\(sleep`))], notTold: [] });
    expect(alive).toEqual([false, true]);
  }, 90_000);

  test("in one that refuses to make a process nicer, what holds the file is ended, and such a job is not taken for another's: it is not told, and gets no signal", () => {
    const { pids, left, alive } = inItsOwnGroup(
      `${SOON}${both}`,
      under("(allow default)(deny system-sched)"),
    ) as Looked;
    expect(left).toEqual({
      ended: [expect.stringMatching(new RegExp(`^${pids[0]} \\(sleep`))],
      notTold: [expect.stringMatching(new RegExp(`^${pids[1]} \\(sleep`))],
      still: [expect.objectContaining({ pid: pids[1] })],
    });
    expect(alive).toEqual([false, true]);
  });
});

/** A mark whose group is what `members` gives, for processes that are each in a group of their own. */
const groupOf = (members: () => Member[] | null): Mark => ({ prefix: [], file: -1, members, known: new Set() });

const memberOf = ({ pid }: { pid: number }, whose: Member["whose"]): Member => ({
  ...{ pid, name: String(pid), parent: 1, whose, adopted: true },
});

test("endLeft sends a signal to what is git's alone: SIGTERM, then SIGKILL to what goes on", async () => {
  letEndSoon();
  const git = await starts(WAITS, undefined, true);
  const stubborn = await starts('trap "" TERM; echo; while :; do sleep 0.1; done', undefined, true);
  const person = await starts(WAITS, undefined, true);
  const untold = await starts(WAITS, undefined, true);
  const signals = new Map<number, string | null>();
  for (const child of [git, stubborn, person, untold]) {
    child.on("exit", (_, signal) => signals.set(child.pid, signal));
  }
  const all = [
    memberOf(git, "the step's"),
    memberOf(stubborn, "the step's"),
    memberOf(person, "another's"),
    memberOf(untold, "not told"),
  ];
  const left = await endLeft(groupOf(() => all.filter(({ pid }) => !signals.has(pid))));
  expect(left).toEqual({
    ended: [expect.stringMatching(`^${git.pid} \\(sleep 60, `), expect.stringMatching(`^${stubborn.pid} \\(`)],
    notTold: [expect.stringMatching(`^${untold.pid} \\(sleep 60, `)],
    still: [expect.objectContaining({ pid: untold.pid })],
  });
  expect([...signals]).toEqual([
    [git.pid, "SIGTERM"],
    [stubborn.pid, "SIGKILL"],
  ]);
  expect([isAlive(person.pid), isAlive(untold.pid)]).toEqual([true, true]);
});

test.each([1_100, 5_100])(
  "endLeft gives a process its second from SIGTERM on, and ends what goes on, when a look at the group takes %i ms",
  async (takes) => {
    // The clock alone goes on by that much in each look.
    let later = 0;
    const real = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => real() + later);
    onTestFinished(() => clock.mockRestore());
    const polite = await starts(WAITS, undefined, true);
    const stubborn = await starts('trap "" TERM; echo; while :; do sleep 0.1; done', undefined, true);
    const got: string[] = [];
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      got.push(`${pid === polite.pid ? "polite" : "stubborn"} ${signal}`);
      (pid === polite.pid ? polite : stubborn).kill(signal as NodeJS.Signals);
      return true;
    });
    onTestFinished(() => kill.mockRestore());
    const has = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
    let looks = 0;
    const left = await endLeft({
      ...groupOf(() => {
        later += takes;
        looks += 1;
        // The first look and the second show both: the polite one ends in between, which is no error.
        if (looks <= 2) return [memberOf(polite, "the step's"), memberOf(stubborn, "the step's")].slice(looks - 1);
        return has(stubborn) ? [] : [memberOf(stubborn, "the step's")];
      }),
    });
    expect(got).toEqual(["polite SIGTERM", "stubborn SIGTERM", "stubborn SIGKILL"]);
    expect(left).toEqual({ ended: [expect.any(String), expect.any(String)], notTold: [] });
  },
);

test("endLeft throws when what git left goes on after SIGKILL, or is another process at each look", async () => {
  let later = 0;
  const real = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => real() + later);
  const signals: string[] = [];
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    signals.push(`${pid} ${signal}`);
    return true;
  });
  onTestFinished(() => {
    clock.mockRestore();
    kill.mockRestore();
  });
  const goesOn = /processes were left running that do not end, or that go on starting others: /;
  const after = (more: (look: number) => number) => {
    let look = 0;
    return endLeft(
      groupOf(() => {
        later += 900;
        look += 1;
        return [memberOf({ pid: more(look) }, "the step's")];
      }),
    );
  };
  // No process has such ids, and no signal is sent: each is recorded alone.
  await expect(after(() => 2 ** 30)).rejects.toThrow(goesOn);
  expect(signals).toEqual([`${2 ** 30} SIGTERM`, `${2 ** 30} SIGKILL`]);
  signals.length = 0;
  await expect(after((look) => 2 ** 30 + look)).rejects.toThrow(goesOn);
  expect(signals.every((sent) => sent.endsWith(" SIGTERM"))).toBe(true);
});

test("endLeft ends the others when the system refuses a signal to one, and names that one", async () => {
  const [refused, other] = [await starts(WAITS, undefined, true), await starts(WAITS, undefined, true)];
  const kill = process.kill.bind(process);
  // As the system answers for a process of root's.
  const stand = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === refused.pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });
  onTestFinished(() => stand.mockRestore());
  const all = [memberOf(refused, "the step's"), memberOf(other, "the step's")];
  const left = await endLeft(groupOf(() => all.filter((one) => one.pid === refused.pid || other.signalCode === null)));
  expect(left).toEqual({
    ended: [expect.stringMatching(`^${other.pid} \\(sleep 60, `)],
    notTold: [],
    denied: [expect.stringMatching(`^${refused.pid} \\(sleep 60, `)],
    still: [{ pid: refused.pid, start: expect.any(String), command: "sleep 60" }],
  });
  await waitFor(() => other.signalCode === "SIGTERM", "the other to be ended");
});

test("one that is not told at one look alone does not count", async () => {
  const { ms } = LET_END;
  LET_END.ms = -1;
  onTestFinished(() => {
    LET_END.ms = ms;
  });
  const one = await starts(WAITS, undefined, true);
  let looks = 0;
  const left = await endLeft(groupOf(() => (looks++ === 0 ? [memberOf(one, "not told")] : [])));
  expect(left).toEqual({ ended: [], notTold: [] });
});

test("endLeft cuts a long command line, and names a process it cannot read by its id", async () => {
  letEndSoon();
  const long = await starts(`echo; exec sleep 60 ${"0 ".repeat(200)}`, undefined, true);
  const gone = spawnSync("/bin/sh", ["-c", ":"]);
  const left = await endLeft(groupOf(() => [memberOf(long, "not told"), memberOf(gone, "not told")]));
  expect(left?.notTold).toEqual([
    expect.stringMatching(new RegExp(`^${long.pid} \\(sleep 60 [0 ]{111}, started [^)]+\\)$`)),
    `${gone.pid} (it cannot be read)`,
  ]);
});

test("endLeft throws when the processes cannot be read any more", async () => {
  await expect(endLeft(groupOf(() => null))).rejects.toThrow("can no longer be read");
});

test("hidesWhatStarts is true where a list lacks the driver, or what it starts in a session of its own", async () => {
  expect(await hidesWhatStarts(processTable)).toBe(false);
  const own = processTable().find(({ pid }) => pid === process.pid)?.group;
  expect(own).toBeGreaterThan(0);
  expect(await hidesWhatStarts(() => processTable().filter(({ group }) => group === own))).toBe(true);
  expect(await hidesWhatStarts(() => processTable().filter(({ pid }) => pid !== process.pid))).toBe(true);
  expect(await hidesWhatStarts(() => null)).toBe(true);
});

/** A `git` first on the PATH of `repo.env` that writes down, for each call, the mark it has and whether it may fetch. */
function watchedGit(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; calls: () => string[][] } {
  const real = execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-watched-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  writeFileSync(log, "");
  const script = `#!/bin/sh
if [ -e /dev/fd/3 ] && [ ! -p /dev/fd/3 ]; then file=file; else file=none; fi
printf '%s\\t%s\\t%s\\t%s\\n' "$(${lasting("$$")})" "$file" "\${GIT_NO_LAZY_FETCH:-0}" "$(printf '%s ' "$@" | tr '\\n\\t' '  ')" >> ${shellQuote(log)}
exec ${shellQuote(real)} "$@"
`;
  writeFileSync(join(dir, "git"), script);
  chmodSync(join(dir, "git"), 0o755);
  const calls = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split("\t"));
  return { env: { ...env, PATH: `${dir}:${env.PATH ?? ""}` }, calls };
}

/** A command that prints the part of the mark that stays, of the process `pid`. */
function lasting(pid: string): string {
  return LINUX ? `awk '/^Max file locks/ { print $5 }' /proc/${pid}/limits` : `/bin/ps -o nice= -p ${pid} | tr -d ' '`;
}

test("each git of `run` that may fetch starts with the mark, and so do the setup, agent and gate commands and the gits of a turn's commit, and no other git", async () => {
  // A gate command in the sandbox of macOS cannot start ps.
  const repo = driverRepo({ [CONFIG_PATH]: '{ "gateSandbox": false }\n' });
  onTestFinished(repo.cleanup);
  const watched = watchedGit(repo.env);
  const own = LINUX ? "unlimited" : String(getPriority());
  const wrote = join(repo.home, "steps");
  const writes = (step: string): string =>
    `echo "${step} $(${lasting("$$")}) $([ ! -e /dev/fd/3 ] || echo open)" >> ${shellQuote(wrote)}`;
  const ran = await runCli(
    [
      "run",
      "Make the feature",
      "--setup",
      writes("setup"),
      "--agent-command",
      `${writes("agent")}; ${WRITES_FEATURE}`,
    ].concat("--gate", `${writes("gate")}; ${WRITES_COVERAGE}`),
    repo,
    watched.env,
  );
  expect(ran.code, ran.stderr).toBe(0);
  const calls = watched.calls().filter(([, , , args = ""]) => !args.includes("--version"));
  const fetches = calls.filter(([, , noFetch]) => noFetch === "0");
  expect(fetches.length).toBeGreaterThan(10);
  expect(fetches.filter(([stays, file]) => stays === own || file !== "file")).toEqual([]);
  expect(new Set(fetches.map(([stays]) => stays)).size).toBe(1);
  // From the entry round on: git runs as `run` itself does, but for the gits of the turn's commit.
  const later = calls.slice(calls.findLastIndex(([, , noFetch]) => noFetch === "0") + 1);
  const [marked, plain] = [true, false].map((has) => later.filter(([, file]) => (file === "file") === has));
  expect(plain?.length).toBeGreaterThan(10);
  expect(plain?.filter(([stays]) => stays !== own)).toEqual([]);
  expect(marked?.filter(([, , , args = ""]) => / add --all/.test(args))).toHaveLength(1);
  // The last gits of that commit start no program, so nothing of theirs is to be found (CORE-1643).
  expect(plain?.filter(([, , , args = ""]) => /the commit of a turn/.test(args))).toHaveLength(1);
  expect(marked?.filter(([stays]) => stays === own)).toEqual([]);
  const steps = readFileSync(wrote, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  expect(new Set(steps.map((line) => line.split(" ")[0]))).toEqual(new Set(["setup", "agent", "gate"]));
  const values = steps.map((line) => line.match(/^\w+ (\S+) open$/)?.[1]);
  expect(values.filter((value) => value === undefined || value === own)).toEqual([]);
  // A number of its own for each step on Linux: the setup command and the gate command ran twice.
  if (LINUX) expect(new Set(values).size).toBe(steps.length);
}, 60_000);
