// What a step leaves running in another process group or session, whoever its parent is by then (CORE-1533): what is shown
// to be the step's is ended and named, what is not told is named and gets no signal, and the step's result then does not
// count. A step here is any program that runStep starts.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { LET_END, lockLimit } from "../../src/left-running.js";
import { type ProcessOutcome, runStep } from "../../src/process.js";
import { isolatedGitEnv } from "../support/fixture-repo.js";
import { waitFor } from "../support/wait.js";

const LINUX = process.platform === "linux";
/** Long enough for two looks, and short for a run of another test file, which gives what is not told ten times as long. */
LET_END.ms = 500;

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

/** Has perl take `how`, then write its id to ./left and wait for a minute as `sleep`. */
const leaves = (how: string): [string, ...string[]] => [
  "perl",
  "-e",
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
  // The one who asks waits until it has written its id.
  const [program, ...args] = leaves(how);
  const { ended, said } = await step(
    dir,
    "sh",
    "-c",
    '"$@"; until [ -s left ]; do sleep 0.02; done',
    "sh",
    program,
    ...args,
  );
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
  const why = `it cannot tell whether the agent left these running, which started meanwhile: ${pid} (sleep 60, started `;
  expect(said).toContain(why);
  expect(ended).toMatchObject({ spawnError: expect.stringContaining(why), timedOut: false });
  expect(isAlive(pid)).toBe(true);
});

test("what drops what shows it is named and gets no signal, and the step's result does not count", async () => {
  const dir = scratch();
  const left = idsIn(dir);
  const drops = "ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec 3<&-";
  const { ended, said } = await step(dir, "sh", "-c", `${drops}; exec "$@"`, "sh", ...leaves("setsid;"));
  await waitFor(() => left().length > 0, "the process to write its id");
  const [pid = 0] = left();
  expect(said).toContain(
    `it cannot tell whether the agent left these running, which started meanwhile: ${pid} (sleep 60`,
  );
  expect(said).toContain("It ended none of them: end each that is not yours, then start the run again\n");
  expect(ended).toMatchObject({ spawnError: expect.any(String) });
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

  test("the kernel does not hold a process to the limit: one lock is allowed, and three are taken", () => {
    const dir = scratch();
    const script = "ulimit -w 1 2> /dev/null || ulimit -x 1; flock a flock b flock c grep locks /proc/self/limits";
    const ran = spawnSync("/bin/sh", ["-c", script], { cwd: dir, encoding: "utf8" });
    expect(ran.stderr).toBe("");
    expect(lockLimit(ran.stdout)).toBe(1);
  });
});
