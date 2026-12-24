// The mark of the first gits of `run` on this system (CORE-1530): it holds, what a git leaves keeps it, and only what
// holds it is sent a signal. What would have no parent any more runs in a process group of its own: a `run` of another
// test file, all in one group, would name it and refuse to start.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import { closeMark, endLeft, type GitMark, lockLimit, type Member, newMark } from "../../src/left-running.js";
import { driverRepo, runCli, WRITES_COVERAGE, WRITES_FEATURE } from "../support/driver-harness.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const LINUX = process.platform === "linux";

const limitOf = (pid: number | "self"): number | null => lockLimit(readFileSync(`/proc/${pid}/limits`, "utf8"));

async function marked(): Promise<GitMark> {
  const mark = await newMark();
  onTestFinished(() => closeMark(mark));
  return mark;
}

/** Starts `script` in a shell, as a marked git is started when `mark` is given, and waits until it writes a line. */
async function starts(script: string, mark?: GitMark, detached = false): Promise<ChildProcess & { pid: number }> {
  const [program = "/bin/sh", ...args] = [...(mark?.prefix ?? []), "/bin/sh", "-c", script];
  const child = spawn(program, args, {
    detached,
    stdio: ["ignore", "pipe", "ignore", ...(mark === undefined ? [] : [mark.file])],
  });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await new Promise((resolve) => child.stdout?.once("data", resolve));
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
  } else expect(getPriority(child.pid)).toBe(getPriority() + 6);
  expect(mark.members()?.find(({ pid }) => pid === child.pid)).toMatchObject({ whose: "git's", parent: process.pid });
  // The driver stays as it was, and does not list itself.
  expect(mark.members()?.map(({ pid }) => pid)).not.toContain(process.pid);
});

test.each<[string, string, boolean, Member["whose"]]>([
  ["a process that git did not start", WAITS, false, "another's"],
  ["one that is 5 nicer, as zsh starts a job in the background", `echo; exec nice -n 5 sleep 60`, false, "another's"],
  ["one of git's in an empty environment", "echo; exec env -i /bin/sleep 60", true, "git's"],
  ["one of git's that asks to be less nice", "nice -n -1 true; renice -n 0 -p $$; echo; exec sleep 60", true, "git's"],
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
  const whose = (mark: GitMark) => mark.members()?.find((member) => member.pid === pid)?.whose;
  expect([whose(one), whose(other)]).toEqual(["git's", "not told"]);
});

/** Runs `script` in the module's own process, in a group of its own, and returns the JSON it prints. */
function inItsOwnGroup(script: string): unknown {
  const module = fileURLToPath(new URL("../../dist/left-running.js", import.meta.url));
  const text = `import { spawnSync } from "node:child_process";
    import { newMark, endLeft } from ${JSON.stringify(module)};
    const mark = await newMark();
    const git = (script) => spawnSync(mark.prefix[0], [...mark.prefix.slice(1), "/bin/sh", "-c", script],
      { stdio: ["ignore", "pipe", "ignore", mark.file], encoding: "utf8" }).stdout.trim().split("\\n").map(Number);
    ${script}`;
  const options = { detached: true, encoding: "utf8", timeout: 20_000 } as const;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", text], options);
  expect(ran.stderr).toBe("");
  return JSON.parse(ran.stdout);
}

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
  const { pids, left, alive } = inItsOwnGroup(`
    const pids = git(${JSON.stringify(`${drops}; ${leaves("sleep 60")}`)});
    const left = await endLeft(mark);
    const alive = pids.map((pid) => process.kill(pid, "SIGKILL"));
    console.log(JSON.stringify({ pids, left, alive }));
  `) as { pids: number[]; left: { ended: string[]; notTold: string[] }; alive: boolean[] };
  expect(alive).toEqual([true]);
  expect(left).toEqual({
    ended: [],
    notTold: [expect.stringMatching(new RegExp(`^${pids[0]} \\(sleep 60, started `))],
  });
});

/** A mark whose group is what `members` gives, for processes that are each in a group of their own. */
const groupOf = (members: () => Member[] | null): GitMark => ({ prefix: [], file: -1, members, known: new Set() });

const memberOf = ({ pid }: { pid: number }, whose: Member["whose"]): Member => ({
  ...{ pid, name: String(pid), parent: 1, whose },
  program: "a program",
});

test("endLeft sends a signal to what is git's alone: SIGTERM, then SIGKILL to what goes on", async () => {
  const git = await starts(WAITS, undefined, true);
  const stubborn = await starts('trap "" TERM; echo; while :; do sleep 0.1; done', undefined, true);
  const person = await starts(WAITS, undefined, true);
  const untold = await starts(WAITS, undefined, true);
  const signals = new Map<number, string | null>();
  for (const child of [git, stubborn, person, untold]) {
    child.on("exit", (_, signal) => signals.set(child.pid, signal));
  }
  const all = [
    memberOf(git, "git's"),
    memberOf(stubborn, "git's"),
    memberOf(person, "another's"),
    memberOf(untold, "not told"),
  ];
  const left = await endLeft(groupOf(() => all.filter(({ pid }) => !signals.has(pid))));
  expect(left).toEqual({
    ended: [expect.stringMatching(`^${git.pid} \\(sleep 60, `), expect.stringMatching(`^${stubborn.pid} \\(`)],
    notTold: [expect.stringMatching(`^${untold.pid} \\(sleep 60, `)],
  });
  expect([...signals]).toEqual([
    [git.pid, "SIGTERM"],
    [stubborn.pid, "SIGKILL"],
  ]);
  expect([isAlive(person.pid), isAlive(untold.pid)]).toEqual([true, true]);
});

test("endLeft cuts a long command line, and names a process it cannot read by its program", async () => {
  const long = await starts(`echo; exec sleep 60 ${"0 ".repeat(200)}`, undefined, true);
  const gone = spawnSync("/bin/sh", ["-c", ":"]);
  const left = await endLeft(groupOf(() => [memberOf(long, "not told"), memberOf(gone, "not told")]));
  expect(left?.notTold).toEqual([
    expect.stringMatching(new RegExp(`^${long.pid} \\(sleep 60 [0 ]{111}, started [^)]+\\)$`)),
    `${gone.pid} (a program)`,
  ]);
});

test("endLeft says that nothing can be looked for, and throws when the group cannot be read any more", async () => {
  expect(await endLeft({ ...groupOf(() => []), known: null })).toBeNull();
  await expect(endLeft(groupOf(() => null))).rejects.toThrow("can no longer be read");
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

test("each git of `run` that may fetch starts with the mark, and no other, nor the setup, agent and gate commands", async () => {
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
  // From the entry round on: git runs as `run` itself does.
  const later = calls.slice(calls.findLastIndex(([, file]) => file === "file") + 1);
  expect(later.length).toBeGreaterThan(10);
  expect(later.filter(([stays]) => stays !== own)).toEqual([]);
  const steps = readFileSync(wrote, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  expect(new Set(steps)).toEqual(new Set([`setup ${own} `, `agent ${own} `, `gate ${own} `]));
}, 60_000);
