// What a step leaves running in another process group or session, whoever its parent is by then (CORE-1533): what is shown
// to be the step's is ended and named, what is not told is named and gets no signal, and the step's result then does not
// count. A step here is any program that runStep starts.
import { spawn, spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { lockLimit, lowestValue } from "../../src/left-running.js";
import { type ProcessOutcome, runStep } from "../../src/process.js";
import { holdsControlCharacter } from "../../src/text.js";
import { isolatedGitEnv } from "../support/fixture-repo.js";
import { givesAnothersMark, letEndSoon } from "../support/let-end.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const LINUX = process.platform === "linux";

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-step-left-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The ids in the file `name` of `dir`, one a line: whatever of them still runs is killed once the test ends. */
function idsIn(dir: string, name = "left"): () => number[] {
  const read = (): number[] =>
    existsSync(join(dir, name)) ? (readFileSync(join(dir, name), "utf8").match(/^[1-9]\d*$/gm) ?? []).map(Number) : [];
  onTestFinished(() => {
    for (const pid of read()) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  return read;
}

/** Runs `argv` as a step, in `dir`, and says how it ended, what was said of what it left, and what it printed. */
async function step(dir: string, ...argv: [string, ...string[]]): Promise<{ ended: ProcessOutcome; said: string }> {
  let said = "";
  const ended = await runStep({
    who: "the agent",
    say: (text) => {
      said += text;
    },
    argv,
    cwd: dir,
    env: isolatedGitEnv(),
    stdin: "ignore",
    output: () => {},
    onStart: () => {},
  });
  return { ended, said };
}

/**
 * Runs `first`, then has perl take `how` in the background, write its id to ./left and wait for a minute as `sleep`. Ends
 * once it is that sleep: before its id is there the kill of the step's group would reach it, and then it still is perl.
 */
const leaves = (how: string, first = ":"): [string, ...string[]] => [
  "sh",
  "-c",
  `${first}; perl -e "$1"; until [ -s left ] && ps -o command= -p "$(cat left)" | grep -q ^sleep; do sleep 0.02; done`,
  "sh",
  `use POSIX; my $dir = getcwd; exit if fork; ${how} open my $f, ">>", "$dir/left"; print $f "$$\\n"; close $f; ` +
    'open STDIN, "<", "/dev/null"; open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec "sleep", "60";',
];

const EVADES = 'setsid; exit if fork; %ENV = (); chdir "/"; $ENV{PATH} = "/bin:/usr/bin";';

test.each([
  ["in a process group of its own", "setpgrp(0, 0);"],
  ["in a session of its own", "setsid;"],
  ["forked twice, in a session of its own, with no environment and in /", EVADES],
])("what a step leaves running %s is ended and named, and its result counts", async (_, how) => {
  const dir = scratch();
  const left = idsIn(dir);
  const { ended, said } = await step(dir, ...leaves(how));
  const [pid = 0] = left();
  expect(said).toMatch(
    new RegExp(`^pharn-loop: ended what the agent left running: ${pid} \\(sleep 60, started [^)]+\\)\n$`),
  );
  expect(ended).toEqual({ exitCode: 0, timedOut: false, transcript: null });
  await waitFor(() => !isAlive(pid), `process ${pid} to be gone`);
});

/** Starts `sleep 60` in a session of its own from node, which closes what its children do not ask for. */
const FROM_NODE = `const child = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  require("node:fs").writeFileSync("left", child.pid + "\\n"); child.unref();`;

test("what node starts in a session of its own is ended on Linux, and not told on macOS", async () => {
  if (!LINUX) letEndSoon();
  const dir = scratch();
  const left = idsIn(dir);
  const { ended, said } = await step(dir, process.execPath, "-e", FROM_NODE);
  const [pid = 0] = left();
  if (LINUX) {
    expect(said).toContain(`ended what the agent left running: ${pid} (sleep 60, started `);
    expect(ended).toMatchObject({ exitCode: 0 });
    await waitFor(() => !isAlive(pid), `process ${pid} to be gone`);
    return;
  }
  const why = "it cannot tell whether the agent left these running, which started meanwhile: ";
  expect(said).toContain(why);
  expect(said).toContain(`${pid} (sleep 60, started `);
  // How it ended is kept: the caller says what that is worth.
  expect(ended).toMatchObject({
    ...{ exitCode: 0, timedOut: false },
    left: {
      why: expect.stringContaining(why),
      processes: expect.arrayContaining([{ pid, start: expect.any(String), command: "sleep 60" }]),
    },
  });
  expect(isAlive(pid)).toBe(true);
});

test("what drops what shows it is named and gets no signal, and the step's result does not count", async () => {
  letEndSoon();
  const dir = scratch();
  const left = idsIn(dir);
  const drops = "ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec 3<&-";
  const { ended, said } = await step(dir, ...leaves("setsid;", drops));
  const [pid = 0] = left();
  expect(said).toContain("it cannot tell whether the agent left these running, which started meanwhile: ");
  expect(said).toContain(`${pid} (sleep 60, started `);
  expect(said).toContain("It ended none of them: end each that is not yours\n");
  expect(ended).toMatchObject({
    exitCode: 0,
    left: { processes: expect.arrayContaining([expect.objectContaining({ pid })]) },
  });
  expect(isAlive(pid)).toBe(true);
});

test("a person's job that starts while the step runs, and whose shell ends, is left alone and not named", async () => {
  const dir = scratch();
  const jobs = idsIn(dir, "jobs");
  // One as another terminal starts it, and one 5 nicer, as zsh starts a job in the background.
  const starts = `until [ -e going ]; do sleep 0.02; done; for n in 0 5; do nice -n $n perl -e 'use POSIX; setsid; exec "sleep", "60"' & echo $! >> jobs; done`;
  const shell = spawn("/bin/sh", ["-c", starts], { cwd: dir, detached: true, stdio: "ignore" });
  onTestFinished(() => {
    shell.kill("SIGKILL");
  });
  const waits = 'touch going; until [ "$(grep -c . jobs 2> /dev/null)" = 2 ]; do sleep 0.02; done; sleep 0.1';
  const { ended, said } = await step(dir, "sh", "-c", waits);
  expect({ ended, said }).toEqual({ ended: { exitCode: 0, timedOut: false, transcript: null }, said: "" });
  expect(jobs().map((pid) => isAlive(pid))).toEqual([true, true]);
});

/** The built module `name`, for a driver that is a process of its own. */
const built = (name: string): string => JSON.stringify(new URL(`../../dist/${name}.js`, import.meta.url).href);

/** The start of such a driver: `step` runs a shell script as a step, and `print` prints JSON. */
const DRIVER = `import { execFileSync, spawn } from "node:child_process";
  import { runStep } from ${built("process")};
  import { leftSince, LET_END, LOOKS_AT_OTHERS, markProblem, stepMark } from ${built("left-running")};
  let said = "";
  const step = (script) => runStep({ who: "the agent", say: (text) => { said += text; }, argv: ["sh", "-c", script], cwd: ".",
    env: process.env, stdin: "ignore", output: () => {}, onStart: () => {} });
  const print = (value) => console.log(JSON.stringify(value));
  `;

/** Runs `body` in a driver of its own, started by `under`, and gives the JSON it prints. */
function inADriver(dir: string, body: string, under: readonly string[] = []): unknown {
  const [program = "", ...args] = [...under, process.execPath, "--input-type=module", "-e", `${DRIVER}${body}`];
  const ran = spawnSync(program, args, { cwd: dir, env: isolatedGitEnv(), encoding: "utf8", timeout: 40_000 });
  expect(ran.stderr).toBe("");
  return JSON.parse(ran.stdout);
}

/** How a step ends that exits 0. */
const ENDED = { exitCode: 0, timedOut: false, transcript: null };

test.each<[string, string]>([
  // The step ends once that one is gone: a signal is sent before the process that gets it has ended.
  ["kills", 'kill -9 "$shows"; while kill -0 "$shows" 2> /dev/null; do sleep 0.02; done'],
  ["gives another mark to", givesAnothersMark('"$shows"', '"$another"')],
])("a step that %s the process that shows the driver's mark does not count, and nor does one after it", (_, does) => {
  const unread = expect.stringContaining("the processes that run can no longer be read, or the one that shows");
  const got = inADriver(
    scratch(),
    `const first = await step(":");
    const ps = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).split("\\n");
    const [shows] = ps.map((line) => line.trim().split(/\\s+/))
      .filter((words) => words[1] === String(process.pid) && words.at(-2) === "pharn-loop-mark");
    print([first, await step("shows=" + shows[0] + "; another=" + (await stepMark() + (${LINUX} ? -1 : 1)) + "; " + ${JSON.stringify(does)}), await step(":")]);`,
  );
  expect(got).toEqual([
    ENDED,
    { ...ENDED, left: { why: unread, processes: [] } },
    { spawnError: unread, timedOut: false, transcript: null },
  ]);
});

/** Names that hold what ends a line, what closes a name in /proc, and a control character. */
const NAMES = ["a\rb", "a\nb", "a\u2028b", "a\u2029b", "a\u0001b", "a) S (b"];

/** Has node start the program and arguments it is given in a session of its own, and write the id to ./left. */
const STARTS = `const [program, ...args] = process.argv.slice(1);
  const child = require("node:child_process").spawn(program, args, { detached: true, stdio: "ignore" });
  require("node:fs").writeFileSync("left", child.pid + "\\n"); child.unref();`;

test("a step's leftover is seen whatever its command line holds, and is named in one line", async () => {
  letEndSoon();
  for (const name of [...NAMES, "x".repeat(4_000)]) {
    const [dir, says] = [scratch(), JSON.stringify(name.slice(0, 9))];
    const left = idsIn(dir);
    const waits = ["-e", "setTimeout(() => {}, 60_000)", name];
    const { ended, said } = await step(dir, process.execPath, "-e", STARTS, process.execPath, ...waits);
    const [pid = 0] = left();
    expect(said, says).toContain(`${pid} (`);
    expect(holdsControlCharacter(said.trimEnd()), says).toBe(false);
    expect(said.length, says).toBeLessThan(500);
    // Another test file's can be among them: every look is at the whole machine.
    if (!LINUX)
      expect(
        ended.left?.processes.map((one) => one.pid),
        says,
      ).toContain(pid);
  }
}, 60_000);

test.runIf(!LINUX)(
  "a step's leftover is seen whatever the file its program is in is called",
  async () => {
    letEndSoon();
    for (const name of NAMES) {
      const dir = scratch();
      const left = idsIn(dir);
      // A copy of a program of the system's is not started by macOS; node's own is.
      copyFileSync(process.execPath, join(dir, name), constants.COPYFILE_FICLONE);
      const waits = [`./${name}`, "-e", "setTimeout(() => {}, 60_000)"];
      const { ended } = await step(dir, process.execPath, "-e", STARTS, ...waits);
      expect(
        ended.left?.processes.map(({ pid }) => pid),
        JSON.stringify(name),
      ).toContain(left()[0]);
    }
  },
  60_000,
);

test("drivers that start at one moment give their steps different marks, and none takes what another's step runs for its own", async () => {
  const dir = scratch();
  const jobs = idsIn(dir, "jobs");
  // While each step runs it has a process from node in a session of its own, which it ends: an honest step can.
  const script = `N=$1; "$2" -e 'const c = require("child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref()' > "job$N"
    cat "job$N" >> jobs; sleep $((N % 3)); kill "$(cat "job$N")"; while kill -0 "$(cat "job$N")" 2> /dev/null; do sleep 0.02; done`;
  writeFileSync(join(dir, "job.sh"), script);
  const runs = [1, 2, 3, 4].map(async (n) => {
    const body = `const ended = await step(${JSON.stringify(`sh job.sh ${n} ${shellQuote(process.execPath)}`)});
      print({ ended, said, mark: await stepMark() });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `${DRIVER}${body}`], {
      ...{ cwd: dir, env: isolatedGitEnv(), detached: true },
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(await text(child.stdout)) as { ended: ProcessOutcome; said: string; mark: number };
  });
  const got = await Promise.all(runs);
  expect(jobs()).toHaveLength(got.length);
  expect(got.map(({ ended, said }) => ({ ended, said }))).toEqual(got.map(() => ({ ended: ENDED, said: "" })));
  expect(new Set(got.map(({ mark }) => mark)).size).toBe(got.length);
}, 60_000);

test.runIf(!LINUX)(
  "what another driver's step left, and named, does not stop this one's step that ends once that driver has",
  () => {
    const dir = scratch();
    const left = idsIn(dir);
    const other = `${DRIVER}LET_END.ms = 1500;
      const ended = await step(${JSON.stringify([process.execPath, "-e", FROM_NODE].map(shellQuote).join(" "))});
      print(ended.left === undefined ? "nothing" : "named");`;
    // The step of this one goes on until the other, which it did not start, is gone.
    const got = inADriver(
      dir,
      `LET_END.ms = 500; LOOKS_AT_OTHERS.ms = 200;
      await step(":");
      const stdio = ["ignore", "pipe", "inherit"];
      const other = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(other)}], { detached: true, stdio });
      let printed = "";
      other.stdout.on("data", (chunk) => { printed += chunk; });
      const gone = new Promise((resolve) => other.on("close", resolve));
      const ended = await step("while kill -0 " + other.pid + " 2> /dev/null; do sleep 0.05; done");
      await gone;
      print({ other: JSON.parse(printed), ended });`,
    );
    expect(got).toEqual({ other: "named", ended: ENDED });
    expect(left().map((pid) => isAlive(pid))).toEqual([true]);
  },
  60_000,
);

test.each<[string, readonly string[]]>([
  ["as nice as that one was", []],
  ["nicer, as zsh starts a job in the background", ["/usr/bin/nice", "-n", "5"]],
])(
  "a later driver finds what a step of one that is gone left, by the mark that one gave: a driver that is %s",
  (_, under) => {
    const dir = scratch();
    const left = idsIn(dir);
    const mark = LINUX ? 2 ** 40 + 5 : lowestValue(getPriority());
    const takes = LINUX ? `ulimit -w ${mark} 2> /dev/null || ulimit -x ${mark}` : `renice ${mark} -p $$ > /dev/null`;
    const [program, ...args] = leaves("setsid;", takes);
    const since = new Date();
    spawnSync(program, args, { cwd: dir, env: isolatedGitEnv() });
    const asks = (at: Date): string =>
      `await leftSince({ since: ${JSON.stringify(at.toISOString())}, step: "its step", mark: ${mark} })`;
    const got = inADriver(
      dir,
      `LET_END.ms = 500; print([${asks(since)}, ${asks(new Date(Date.now() + 5_000))}]);`,
      under,
    );
    expect(got).toEqual([
      {
        why: expect.stringContaining("it cannot tell whether its step left these running, which started meanwhile: "),
        processes: expect.arrayContaining([{ pid: left()[0], start: expect.any(String), command: "sleep 60" }]),
      },
      null,
    ]);
  },
);

/** Starts a leftover that has `mark` and does `also` first, and gives a time before that: its id is in ./left. */
function leftBefore(dir: string, mark: number, also = ""): Date {
  const takes = LINUX ? `ulimit -w ${mark} 2> /dev/null || ulimit -x ${mark}` : `renice ${mark} -p $$ > /dev/null`;
  const [program, ...args] = leaves(`setsid; ${also}`, takes);
  const since = new Date();
  spawnSync(program, args, { cwd: dir, env: isolatedGitEnv() });
  return since;
}

/** Starts a driver whose own limit on file locks, or nice value, is `value`. */
const startedAt = (value: number): string[] =>
  LINUX
    ? ["/bin/sh", "-c", `ulimit -w ${value} 2> /dev/null || ulimit -x ${value}; exec "$@"`, "sh"]
    : ["/usr/bin/nice", "-n", String(value - getPriority())];

/** What `leftSince` gives for the process whose id is in ./left. */
const named = (left: () => number[]) => ({
  why: expect.stringContaining("it cannot tell whether its step left these running, which started meanwhile: "),
  processes: expect.arrayContaining([{ pid: left()[0], start: expect.any(String), command: "sleep 60" }]),
});

// Nice values of 17 and more: a driver of another test file, which runs meanwhile, takes one of the lowest it can.
// The mark the driver that is gone gave, the value of what its step left, and that of the driver that looks now.
const AT = lowestValue(getPriority());
test.each<[string, number, number, number]>(
  LINUX
    ? [
        ["below the leftover's", 2 ** 47, 2 ** 47 + 1, 2 ** 41],
        ["the leftover's own", 2 ** 47, 2 ** 41, 2 ** 41],
      ]
    : [
        ["above the leftover's", AT, AT, AT + 2],
        ["the leftover's own", 17, 17, 17],
      ],
)(
  "a later driver finds what a step of one that is gone left, whatever its own limit or nice value is: one that is %s",
  (_, mark, value, own) => {
    const dir = scratch();
    const left = idsIn(dir);
    const since = leftBefore(dir, value).toISOString();
    const body = `LET_END.ms = 500; print(await leftSince({ since: "${since}", step: "its step", mark: ${mark} }));`;
    expect(inADriver(dir, body, startedAt(own))).toEqual(named(left));
  },
);

test("a leftover that starts what reads as another driver's marked process is found by a driver whose own value is the leftover's", () => {
  const dir = scratch();
  const left = idsIn(dir);
  idsIn(dir, "child");
  const [mark, value, lower] = LINUX ? [2 ** 47, 2 ** 42, 2 ** 41] : [17, 18, 20];
  // The child is in the leftover's process group, with a mark below, and says that a driver gives the leftover's.
  const takes = LINUX ? `ulimit -w ${lower} 2> /dev/null || ulimit -x ${lower}` : `renice ${lower} -p $$ > /dev/null`;
  const shows = `exec > /dev/null 2>&1; ${takes}; echo $$ > child; exec /bin/sh -c "while :; do sleep 0.1; done" pharn-loop-mark ${value}`;
  const since = leftBefore(dir, value, `unless (fork) { exec "/bin/sh", "-c", q(${shows}); }`).toISOString();
  const body = `await new Promise((resolve) => setTimeout(resolve, 500));
    LET_END.ms = 500; print(await leftSince({ since: "${since}", step: "its step", mark: ${mark} }));`;
  expect(inADriver(dir, body, startedAt(value))).toEqual(named(left));
});

/** Kills the process that shows the mark of a driver of `inADriver`, and waits until it is gone. */
const KILLS_ITS_MARKER = `const listed = execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).split("\\n");
  const [shows] = listed.map((line) => line.trim().split(/\\s+/))
    .filter((words) => words[1] === String(process.pid) && words.at(-2) === "pharn-loop-mark");
  process.kill(Number(shows[0]), "SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 300));`;

/** Why a look that cannot be read holds a resume. */
const UNREAD = expect.stringMatching(
  /^it cannot tell whether its step left something running: the processes that run can no longer be read, or the one that shows /,
);

test("a later driver that can no longer look, once it saw what a step left, does not take that for gone", () => {
  const dir = scratch();
  const left = idsIn(dir);
  const mark = LINUX ? 2 ** 40 + 5 : AT;
  const since = leftBefore(dir, mark).toISOString();
  const got = inADriver(
    dir,
    `LET_END.ms = 20_000;
    const asked = leftSince({ since: "${since}", step: "its step", mark: ${mark} });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    ${KILLS_ITS_MARKER}
    print(await asked);`,
  );
  expect(got).toEqual({ why: UNREAD, processes: named(left).processes });
}, 60_000);

test("a driver whose marked process is ended before its first look takes nothing for looked at", () => {
  const got = inADriver(
    scratch(),
    `const mark = await stepMark();
    ${KILLS_ITS_MARKER}
    print([await leftSince({ since: new Date().toISOString(), step: "its step", mark }), await step(":")]);`,
  );
  const unread = expect.stringContaining("the processes that run can no longer be read, or the one that shows");
  expect(got).toEqual([
    { why: UNREAD, processes: [] },
    { spawnError: unread, timedOut: false, transcript: null },
  ]);
});

test.runIf(!LINUX)("a driver as nice as a process can be says that nothing would tell its steps' processes", () => {
  const asks = 'print([await markProblem(), await step(":")]);';
  const at = (nice: number) => inADriver(scratch(), asks, ["/usr/bin/nice", "-n", String(nice - getPriority())]);
  expect(at(20)).toEqual(["it runs at nice 20, and no process can be nicer: start it at 19 or lower", ENDED]);
  expect(at(19)).toEqual([null, ENDED]);
});

test("what is killed with the step's group is not named", async () => {
  const dir = scratch();
  const { ended, said } = await step(dir, "sh", "-c", "for n in 1 2 3 4 5 6 7 8; do sleep 60 & done");
  expect({ ended, said }).toEqual({ ended: ENDED, said: "" });
});

test("a signal that stops the driver ends what the step left in a session of its own first", async () => {
  const dir = scratch();
  const left = idsIn(dir);
  const module = new URL("../../dist/process.js", import.meta.url).href;
  const text = `import { runStep } from ${JSON.stringify(module)};
    await runStep({ who: "the agent", say: () => {}, argv: ["sh", "-c", process.argv[1]], cwd: ".", env: process.env,
      stdin: "ignore", output: () => {}, onStart: () => {} });`;
  const quoted = leaves("setsid;").map(shellQuote).join(" ");
  const driver = spawn(process.execPath, ["--input-type=module", "-e", text, `${quoted}; exec sleep 60`], {
    cwd: dir,
    env: isolatedGitEnv(),
    stdio: "ignore",
  });
  const ended = new Promise((resolve) => driver.on("exit", (_, signal) => resolve(signal)));
  await waitFor(() => left().length > 0, "the process to write its id");
  driver.kill("SIGTERM");
  expect(await ended).toBe("SIGTERM");
  await waitFor(() => left().every((pid) => !isAlive(pid)), "what the step left to be gone");
});

/**
 * A chain of processes in a session of its own, each of which ignores SIGTERM, waits `pause` seconds, starts the next and
 * ends. It ends once its directory is gone, or after a minute.
 */
const CHAIN = `use POSIX; setsid; $SIG{TERM} = "IGNORE"; my ($pause, $end) = (shift, time + 60); my $dir = getcwd;
  while (time < $end && -d $dir) { select(undef, undef, undef, $pause) if $pause; my $next = fork; exit if $next || !defined $next }`;

// A look takes the ids of the processes first, and reads each after: of a chain it lists none that still runs. So it reads
// those the kernel gave last too (CORE-1624). This is also the measurement of that: measurements/left-running.md.
test.for([
  ["a millisecond", 0.001],
  ["no time", 0],
] as const)(
  "a chain of processes that each wait %s, start the next and end is found by every look, ten steps out of ten",
  { timeout: 180_000 },
  async ([name, pause], { skip }) => {
    skip(!LINUX, "ps shows macOS's processes at one moment: only Linux's /proc is read one process after another");
    const said: (string | undefined)[] = [];
    for (let steps = 0; steps < 10; steps += 1) {
      const dir = scratch();
      const starts = [process.execPath, "-e", STARTS, "perl", "-e", CHAIN, String(pause)] as const;
      const { ended } = await step(dir, ...starts);
      said.push(ended.left?.why);
      rmSync(dir, { recursive: true, force: true });
    }
    const goOn = "cannot end what the agent left running: processes were left running that do not end, or that go on ";
    const found = said.filter((why) => why?.startsWith(goOn));
    console.log(
      `a chain whose processes each wait ${name}: found by every look in ${found.length} of ${said.length} steps`,
    );
    expect(found, JSON.stringify(said)).toHaveLength(10);
  },
);

describe.runIf(LINUX)("on Linux", () => {
  test("a step has a limit on file locks of its own, and the driver has none", async () => {
    const dir = scratch();
    await step(dir, "sh", "-c", "cat /proc/self/limits > one");
    await step(dir, "sh", "-c", "cat /proc/self/limits > other");
    const [one, other] = ["one", "other"].map((name) => lockLimit(readFileSync(join(dir, name), "utf8")));
    expect(one).toBeGreaterThan(2 ** 40);
    expect(other).toBeGreaterThan(2 ** 40);
    expect(one).not.toBe(other);
    expect(lockLimit(readFileSync("/proc/self/limits", "utf8"))).toBe(Number.POSITIVE_INFINITY);
  });

  test("a process whose first thread has ended while another goes on is ended with the step that left it", async () => {
    const dir = scratch();
    const left = idsIn(dir);
    const python = [
      "import ctypes, platform, threading, time",
      "threading.Thread(target=lambda: time.sleep(60)).start()",
      "ctypes.CDLL(None).syscall(93 if platform.machine() == 'aarch64' else 60, 0)",
    ].join("\n");
    // Its state is that of one that has ended.
    const script = `"$@"; until grep -q "^State:.Z" "/proc/$(cat left)/status"; do sleep 0.02; done`;
    const starts = [process.execPath, "-e", STARTS, "python3", "-c", python];
    const { ended, said } = await step(dir, "sh", "-c", script, "sh", ...starts);
    expect(ended).toEqual(ENDED);
    expect(said).toContain(`ended what the agent left running: ${left()[0]} (`);
    await waitFor(() => !existsSync(`/proc/${left()[0]}`), "it to be gone");
  });

  test("the kernel does not hold a process to the limit: one lock is allowed, and three are taken", () => {
    const dir = scratch();
    const script = "ulimit -w 1 2> /dev/null || ulimit -x 1; flock a flock b flock c grep locks /proc/self/limits";
    const ran = spawnSync("/bin/sh", ["-c", script], { cwd: dir, encoding: "utf8" });
    expect(ran.stderr).toBe("");
    expect(lockLimit(ran.stdout)).toBe(1);
  });
});
