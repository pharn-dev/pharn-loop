// `run` starts from the base alone (CORE-1530): what a program that git's configuration names wrote into the new
// worktree, left running or moved there, before the first step.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import type { RunState } from "../../src/driver/state.js";
import { lockPath } from "../../src/lock.js";
import {
  BIN,
  driverRepo,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { endsSoon } from "../support/let-end.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

/** A test here drives whole runs, a few seconds each where the machine is busy. */
vi.setConfig({ testTimeout: 60_000 });

const ARGV = ["run", "Make the feature", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];

/** A repository whose configuration names a smudge filter of README.md that also runs `starts`. */
function smudging(starts: string, config: Record<string, unknown> = {}): FixtureRepo {
  const repo = driverRepo({
    "README.md": "# fixture\n",
    ".gitignore": `${TEST_COVERAGE}\n.npmrc\n`,
    [CONFIG_PATH]: `${JSON.stringify({ testFirst: "never", ...config })}\n`,
  });
  onTestFinished(repo.cleanup);
  repo.git("config", "filter.x.smudge", `cat; ${starts}`);
  mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
  writeFileSync(join(repo.dir, ".git/info/attributes"), "README.md filter=x\n");
  return repo;
}

/** What every message about such a program ends with. */
const readConfig = (repo: FixtureRepo): string =>
  `git starts programs that its configuration names: read ${join(repo.dir, ".git/config")}\n`;

test("a file such a program writes beside the base, which git ignores, is moved beside the worktree and named, and clean names it too", async () => {
  const repo = smudging("echo script-shell=x > .npmrc");
  // A GIT_DIR relative to the checkout names nothing from the worktree, where the driver's git runs.
  const ran = await runCli(ARGV, repo, { ...repo.env, GIT_DIR: ".git" });
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const id = printedRunId(ran.stdout);
  const { root, ignoredGateFiles } = readRunState(repo, id);
  expect(ran.stderr).toContain(
    `pharn-loop: the new worktree held files beside the base, now in ${root}.left-1; ${readConfig(repo)}`,
  );
  expect(ignoredGateFiles).toEqual({});
  expect(existsSync(join(root, ".npmrc"))).toBe(false);
  expect((await runCli(["clean", id], repo)).stdout).toContain(`kept ${root}.left-1, what run ${id} set aside: `);
  expect(readFileSync(`${root}.left-1/.npmrc`, "utf8")).toBe("script-shell=x\n");
});

test("a submodule checked out while run waits for its task is no change of the base, and what the setup command runs in it is watched", async () => {
  const repo = smudging(":");
  const lib = createFixtureRepo({ "setup.sh": "sh lib/other.sh\n", "other.sh": ":\n" });
  onTestFinished(lib.cleanup);
  const allow = ["-c", "protocol.file.allow=always"];
  repo.git(...allow, "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "lib");
  repo.git("submodule", "deinit", "--quiet", "--force", "lib");
  async function* task() {
    repo.git(...allow, "submodule", "update", "--init", "--quiet");
    yield Buffer.from("Make the feature");
  }
  const setup = `git ${allow.join(" ")} submodule update --init --quiet && sh lib/setup.sh`;
  const ran = await runCli(["run", "-", "--setup", setup, ...ARGV.slice(2)], repo, repo.env, undefined, task());
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stdout).toContain("gate files the setup command names: lib/other.sh, lib/setup.sh\n");
});

/** Has a transport of `repo`'s configuration run `does`: git starts it for a tree it lacks, which it reads attributes of. */
function transporting(repo: FixtureRepo, does: string): void {
  const transport = join(repo.dir, ".git/transport");
  writeFileSync(transport, `#!/bin/sh\n${does}\nexit 1\n`, { mode: 0o755 });
  repo.git("config", "remote.x.promisor", "true");
  repo.git("config", "remote.x.url", ".");
  repo.git("config", "remote.x.uploadpack", transport);
  repo.git("config", "attr.tree", "d".repeat(40));
}

/** Runs `command` in the background of the shell that reads it and adds its process id to the file at `pids`. */
const startsJob = (pids: string, command = "sleep 60"): string =>
  `${command} < /dev/null > /dev/null 2>&1 & echo $! >> ${shellQuote(pids)}`;

/** Waits until `condition` holds, for 30 s at the most. */
const until = (condition: string): string =>
  `n=0; until ${condition} || [ $n -ge 1500 ]; do sleep 0.02; n=$((n + 1)); done`;

/**
 * What is not told from git's: on macOS a job that is as nice, at the last value a driver takes for its steps, since what
 * another driver's have is told. On Linux one with a limit on file locks of its own.
 */
const LIKE_GITS =
  "sh -c 'ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; [ -e /proc ] || renice 20 -p $$ > /dev/null; exec sleep 60'";

/** Closes what `run` tells git's processes by, and takes the limit down on Linux: the rest stays. */
const DROPS_THE_PROOF = "exec 3<&-; ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null";

/** The files in the directory beside `repo`: `left` holds the ids of what git started, `theirs` of the person's jobs. */
function jobsBeside(repo: FixtureRepo) {
  const [left, theirs, going] = ["left", "theirs", "going"].map((name) => join(dirname(repo.dir), name)) as [
    string,
    string,
    string,
  ];
  // Never 0, which an empty line would give: a signal to it goes to every process of the test's own group.
  const pids = (file: string): number[] =>
    existsSync(file) ? (readFileSync(file, "utf8").match(/^[1-9][0-9]*$/gm) ?? []).map(Number) : [];
  onTestFinished(() => {
    for (const pid of [...pids(left), ...pids(theirs)]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  const alive = () => ({
    left: pids(left).map((pid) => isAlive(pid)),
    theirs: pids(theirs).map((pid) => isAlive(pid)),
  });
  /** Has the filter run `starts`, and then wait until a job of the person's that started meanwhile is in `theirs`. */
  const meanwhile = (starts: string): void => {
    repo.git("config", "filter.x.smudge", `cat; ${starts}; touch ${going}; ${until(`[ -s ${theirs} ]`)}`);
  };
  /** Has a shell start `job` once the filter goes, and end. */
  const once = (job: string): string => `( ${until(`[ -e ${going} ]`)}; ${job} ) &`;
  return { left, theirs, going, pids, alive, meanwhile, once };
}

/** What `run` says of a process it cannot tell from git's, up to the first one's id. */
const NOT_TOLD = "it cannot tell whether git left these running, which started meanwhile: ";

test("a process such a program leaves running is ended and named, also one that ignores SIGTERM, and a job the person's script starts meanwhile stays", async () => {
  const repo = smudging(":");
  const jobs = jobsBeside(repo);
  jobs.meanwhile(startsJob(jobs.left, `sh -c 'trap "" TERM; while :; do sleep 1; done'`));
  const ran = await runBinary(ARGV, repo, repo.env, jobs.once(startsJob(jobs.theirs)));
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stderr).toContain(
    `pharn-loop: ended what git left running: ${jobs.pids(jobs.left)[0]} (sh -c trap "" TERM; `,
  );
  expect(ran.stderr).toContain(readConfig(repo));
  expect(jobs.alive()).toEqual({ left: [false], theirs: [true] });
});

test("a job that is not told from git's is named and stays, and run refuses and leaves nothing", async () => {
  const repo = smudging(":");
  const jobs = jobsBeside(repo);
  jobs.meanwhile(startsJob(jobs.left));
  const ran = await runBinary(ARGV, repo, endsSoon(repo.env), jobs.once(startsJob(jobs.theirs, LIKE_GITS)));
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(ran.stderr).toContain(`${NOT_TOLD}${jobs.pids(jobs.theirs)[0]} (`);
  expect(ran.stderr).toContain(`ended what git left running: ${jobs.pids(jobs.left)[0]} (sleep 60, started `);
  expect(jobs.alive()).toEqual({ left: [false], theirs: [true] });
  expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
  expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
});

test("a program that closes what run tells it by is named and gets no signal, and run refuses, at each start that starts one", async () => {
  const repo = smudging(":");
  const jobs = jobsBeside(repo);
  repo.git("config", "filter.x.smudge", `cat; (${DROPS_THE_PROOF}; ${startsJob(jobs.left)})`);
  for (const at of [0, 1]) {
    const ran = await runBinary(ARGV, repo, endsSoon(repo.env));
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`${NOT_TOLD}${jobs.pids(jobs.left)[at]} (`);
    expect(ran.stderr).toContain(readConfig(repo));
  }
  expect(jobs.alive().left).toEqual([true, true]);
});

test("run - leaves alone what the program that writes its task leaves running, also a job that is not told from git's, and ends what git left before it waits", async () => {
  const repo = smudging(":");
  const jobs = jobsBeside(repo);
  // git asks the transport for the base's configuration, which `run` reads before it waits.
  const id = repo.git("rev-parse", `HEAD:${CONFIG_PATH}`).trim();
  const [object, aside] = [join(repo.dir, ".git/objects", id.slice(0, 2), id.slice(2)), join(repo.dir, ".git/aside")];
  renameSync(object, aside);
  transporting(repo, `[ -e ${aside} ] || exit 1; mv ${aside} ${object}; ${startsJob(jobs.left)}`);
  // It starts its jobs once what the transport left is gone, and lives until `run` has looked again.
  const gone = `[ -s ${jobs.left} ] && ! kill -0 $(cat ${jobs.left}) 2> /dev/null`;
  const writes = `{ ${until(`{ ${gone}; }`)}; ${startsJob(jobs.theirs)}; ${startsJob(jobs.theirs, LIKE_GITS)}; sleep 1; echo "Make the feature"; }`;
  const ran = await runBinary(["run", "-", ...ARGV.slice(2)], repo, repo.env, ":", [
    ...["/bin/sh", "-c", `${writes} | "$@"`, "sh"],
  ]);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stderr.match(/running/g)).toHaveLength(1);
  expect(jobs.alive()).toEqual({ left: [false], theirs: [true, true] });
});

test.runIf(existsSync("/bin/zsh"))(
  "the tee of a block at the end of a pipe in zsh, whose parent is in another group, stays and gets all that run prints",
  async () => {
    const repo = smudging(":");
    const jobs = jobsBeside(repo);
    jobs.meanwhile(startsJob(jobs.left));
    const log = join(dirname(repo.dir), "log");
    // zsh gives a pipe a group of its own here, as on a terminal, and runs the block itself.
    const block = `{ ${until(`[ -e ${jobs.going} ]`)}; echo it tees > ${jobs.theirs}; tee ${log} }`;
    const ran = await runBinary(ARGV, repo, repo.env, ":", [
      ...["/bin/zsh", "-f", "-c", `setopt monitor; "$@" | ${block}; exit $pipestatus[1]`, "zsh"],
    ]);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(ran.stderr).toContain("ended what git left running: ");
    expect(ran.stdout).toContain("\nstop: green");
    expect(readFileSync(log, "utf8")).toBe(ran.stdout);
  },
);

test("a program that asks on the terminal while git fetches gets an answer there", async () => {
  const repo = smudging(":");
  const [asks, got] = ["asks", "got"].map((name) => join(dirname(repo.dir), name)) as [string, string];
  // The shell makes a file before it writes there: `got` is there only once it holds the answer.
  transporting(
    repo,
    `[ -e ${got} ] || { echo > ${asks}; read -r answer < /dev/tty; echo "$answer" > ${got}.new; mv ${got}.new ${got}; }`,
  );
  const argv = [process.execPath, BIN, ...ARGV, "--coverage", TEST_COVERAGE];
  const under =
    process.platform === "darwin"
      ? ["-q", "/dev/null", ...argv]
      : ["-qec", argv.map(shellQuote).join(" "), "/dev/null"];
  // cat makes what node writes to, a socket, a pipe: script of macOS takes no socket.
  const child = spawn("/bin/sh", ["-c", 'cat | script "$@"', "sh", ...under], {
    cwd: repo.dir,
    env: repo.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  // All of it ends with its input.
  onTestFinished(() => {
    child.stdin.destroy();
  });
  const said = text(child.stdout);
  await waitFor(() => existsSync(asks), "the question", 30_000);
  child.stdin.write("a passphrase\n");
  await waitFor(() => existsSync(got), "the answer", 10_000);
  expect(readFileSync(got, "utf8")).toBe("a passphrase\n");
  child.stdin.end();
  expect(await said).toContain("stop: green");
});

/** Another sandbox on macOS that hides the processes of the machine from `ps` and `lsof`. */
const HIDES = "(version 1)(allow default)(deny process-info*)(allow process-info* (target same-sandbox))";

/** What the refusal says to end such a profile with. */
const LETS_IT = "(allow process-info* (target same-sandbox)) (allow process-info-listpids)";

test.runIf(process.platform === "darwin")(
  "run does not start inside a sandbox that hides the processes, with gateSandbox off, says what lets it, makes nothing, and sends no signal",
  async () => {
    const repo = smudging(":", { gateSandbox: false });
    const jobs = jobsBeside(repo);
    repo.git("config", "filter.x.smudge", `cat; ${startsJob(jobs.left)}`);
    const theirs = startsJob(jobs.theirs);
    const ran = await runBinary(ARGV, repo, repo.env, theirs, ["/usr/bin/sandbox-exec", "-p", HIDES]);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`in one whose profile ends with ${LETS_IT}`);
    // No git ran, so none left a process.
    expect(jobs.alive()).toEqual({ left: [], theirs: [true] });
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  },
);

test.runIf(process.platform === "darwin").each([
  [
    "hides each process from every other",
    "(version 1)(allow default)(deny process-info*)(allow process-info* (target self))",
    LETS_IT,
  ],
  [
    "hides all but those of the driver's process group",
    "(version 1)(allow default)(deny process-info* (target others))",
    LETS_IT,
  ],
  ["makes no process nicer", "(version 1)(allow default)(deny system-sched)", "(allow system-sched)"],
])(
  "run does not start inside a sandbox that %s, and starts once its profile ends as it says",
  async (_, profile, ends) => {
    const repo = smudging(":", { gateSandbox: false });
    const ran = await runBinary(ARGV, repo, repo.env, ":", ["/usr/bin/sandbox-exec", "-p", profile]);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`in one whose profile ends with ${ends}`);
    const again = await runBinary(ARGV, repo, repo.env, ":", ["/usr/bin/sandbox-exec", "-p", `${profile}${ends}`]);
    expect(again.code, again.stderr).toBe(EXIT_OK);
  },
);

test.runIf(process.platform === "darwin")(
  "resume of a run whose driver was killed is refused inside a sandbox that hides the processes, and changes nothing",
  async () => {
    const repo = smudging(":", { gateSandbox: false });
    // By the binary, whose process has ended: with no ps, resume cannot tell another process with the driver's id from it.
    const ran = await runBinary(ARGV, repo);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    writeRunState(repo, {
      ...readRunState(repo, id),
      ...{ phase: "build", iteration: 1, stop: null, squash: null, swap: null, inFlight: null },
    } as RunState);
    const before = readRunState(repo, id);
    const refused = await runBinary(["resume", id], repo, repo.env, ":", ["/usr/bin/sandbox-exec", "-p", HIDES]);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(
      `cannot resume run ${id}: what a step leaves running could not be told from your own processes here: neither ps nor lsof `,
    );
    expect(readRunState(repo, id)).toEqual(before);
  },
);

test.runIf(process.platform === "darwin")(
  "run starts inside a sandbox that hides the processes but those in it, with gateSandbox off, and ends what git left there",
  async () => {
    const repo = smudging(":", { gateSandbox: false });
    const jobs = jobsBeside(repo);
    repo.git("config", "filter.x.smudge", `cat; ${startsJob(jobs.left)}`);
    const profile = `${HIDES}${LETS_IT}`;
    const ran = await runBinary(ARGV, repo, repo.env, ":", ["/usr/bin/sandbox-exec", "-p", profile]);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(ran.stderr).toContain("ended what git left running: ");
    expect(jobs.alive().left).toEqual([false]);
  },
);

/** Another sandbox, in which nothing can be written in `dir`, and the error the system gives there. */
function readOnly(dir: string): { under: string[]; code: string } {
  const real = realpathSync(dir);
  if (process.platform === "linux") {
    return { under: ["bwrap", "--dev-bind", "/", "/", "--ro-bind", real, real, "--"], code: "EROFS" };
  }
  const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(real)}))`;
  return { under: ["/usr/bin/sandbox-exec", "-p", profile], code: "EPERM" };
}

/** Holds that a refused `run` made nothing in `repo`. */
function madeNothing(repo: FixtureRepo): void {
  expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
  expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
  expect(existsSync(fixtureRunsDir(repo))).toBe(false);
}

test("run does not start inside a sandbox where the temporary directory cannot be written, says so and makes nothing (CORE-1641)", async () => {
  const repo = smudging(":", { gateSandbox: false });
  const temporary = join(dirname(repo.dir), "temporary");
  mkdirSync(temporary);
  const { under, code } = readOnly(temporary);
  const ran = await runBinary(ARGV, repo, { ...repo.env, TMPDIR: temporary }, ":", under);
  expect(ran).toEqual({
    code: EXIT_STOPPED,
    stdout: "",
    stderr: `pharn-loop: the system refuses to write in the temporary directory ${temporary} (${code}), as a sandbox can: start it outside that one, or with TMPDIR set to a directory it can write in\n`,
  });
  madeNothing(repo);
});

test("resume and clean inside a sandbox where the git directory cannot be written say to run them outside it, and change nothing (CORE-1641)", async () => {
  const repo = smudging(":", { gateSandbox: false });
  const ran = await runBinary(ARGV, repo);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const id = printedRunId(ran.stdout);
  const before = readRunState(repo, id);
  const { under, code } = readOnly(join(repo.dir, ".git"));
  for (const command of ["resume", "clean"]) {
    expect(await runBinary([command, id], repo, repo.env, ":", under)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: the system refuses to write in the run's lock directory ${lockPath(join(repo.dir, ".git"), id)} (${code}), as a sandbox can: run this command outside that one\n`,
    });
  }
  expect(readRunState(repo, id)).toEqual(before);
});

// Root writes in any directory; CI runners are not root.
test.skipIf(process.getuid?.() === 0)(
  "run refuses where its lock cannot be written, says why and makes nothing (CORE-1641)",
  async () => {
    const repo = smudging(":");
    const locks = join(repo.dir, ".git/pharn-loop/locks");
    mkdirSync(locks, { recursive: true });
    chmodSync(locks, 0o555);
    onTestFinished(() => chmodSync(locks, 0o755));
    const ran = await runCli(ARGV, repo);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`the system refuses to write in the run's lock directory ${locks}/`);
    expect(ran.stderr).toContain(
      " (EACCES), because of the owner and mode of that directory or of one above it, or as a sandbox can: run this command outside that one. With no sandbox here, the owner and mode are for a person to change\n",
    );
    madeNothing(repo);
  },
);

test.runIf(process.platform === "linux")(
  "run does not start in a namespace of process ids that shows the /proc around it, names that and makes nothing, and starts once it has a /proc of its own (CORE-1641)",
  async () => {
    const repo = smudging(":", { gateSandbox: false });
    const under = ["bwrap", "--unshare-pid", "--dev-bind", "/", "/"];
    const ran = await runBinary(ARGV, repo, repo.env, ":", [...under, "--"]);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toMatch(
      /^pharn-loop: what a step leaves running could not be told from your own processes here: \/proc does not show it by its own process id, \d+, /,
    );
    expect(ran.stderr).toContain("(bwrap: --proc /proc)");
    expect(ran.stderr).not.toContain("file locks");
    madeNothing(repo);
    const again = await runBinary(ARGV, repo, repo.env, ":", [...under, "--proc", "/proc", "--"]);
    expect(again.code, again.stderr).toBe(EXIT_OK);
  },
);

test.each([
  [[], "no GIT_DIR"],
  [["--setup", "true"], "no GIT_DIR"],
  // The HEAD of the checkout is still the base.
  [[], "a GIT_DIR that names the checkout"],
])(
  "a run whose new worktree's HEAD such a program moved is refused, and leaves its branch alone: %j, with %s",
  async (setup, named) => {
    const repo = smudging(":");
    // The transport runs after the checkout too, which writes HEAD.
    const other = repo.git("commit-tree", "-p", "HEAD", "-m", "other", "HEAD^{tree}").trim();
    transporting(repo, `case "$PWD" in */worktrees/*) git update-ref HEAD ${other} ;; esac`);
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await runCli([...ARGV, ...setup], repo, {
      ...repo.env,
      ...(named !== "no GIT_DIR" && { GIT_DIR: join(repo.dir, ".git") }),
    });
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(
      `pharn-loop: cannot start from the base ${base} alone: HEAD of the new worktree was moved`,
    );
    expect(ran.stderr).toContain(readConfig(repo));
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    // Kept, and said so: it holds a commit that is not the base's.
    expect(repo.git("branch", "--list", "--format=%(objectname)", "pharn-loop/*").trim()).toBe(other);
    expect(ran.stderr).toMatch(/cannot remove the worktree .* and the branch /);
    expect(existsSync(join(repo.dir, ".git/pharn-loop/runs"))).toBe(false);
  },
);

test.each([
  ["HEAD itself", "git symbolic-ref HEAD refs/heads/main"],
  [
    "the run's branch, which HEAD names",
    'b=$(git symbolic-ref HEAD); [ "$b" = refs/heads/main ] || git symbolic-ref "$b" refs/heads/main',
  ],
])(
  "a run whose new worktree would commit to the person's branch is refused, and leaves that one alone: %s",
  async (_, moves) => {
    const repo = smudging(":");
    const base = repo.git("rev-parse", "main").trim();
    transporting(repo, `case "$PWD" in */worktrees/*) ${moves} ;; esac`);
    const ran = await runCli(ARGV, repo);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`alone: HEAD of the new worktree was moved to refs/heads/main; ${readConfig(repo)}`);
    expect(repo.git("branch", "--format=%(refname) %(objectname)").trim()).toBe(`refs/heads/main ${base}`);
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
  },
);

/** Each ref of `repo` with its commit and the ref it is a name for, and what HEAD of the checkout names. */
const refsOf = (repo: FixtureRepo): string[] => [
  ...repo.git("for-each-ref", "--format=%(refname) %(objectname) %(symref)").trim().split("\n"),
  repo.git("symbolic-ref", "HEAD").trim(),
];

test.each([
  ["a branch", "refs/heads/main", 'git symbolic-ref refs/heads/main "$b"'],
  ["HEAD of the checkout", "HEAD of the worktree ", 'git --git-dir="$c" symbolic-ref HEAD "$b"'],
])(
  "a run whose commits would also move %s of the person's, which such a program makes a name for the run's, is refused, and its branch stays so that this still names its commit",
  async (_, named, moves) => {
    const repo = smudging(":");
    const base = repo.git("rev-parse", "main").trim();
    const script = `b=$(git symbolic-ref HEAD); c=$(cd "$(git rev-parse --git-common-dir)" && pwd -P); ${moves}`;
    transporting(repo, `case "$PWD" in */worktrees/*) ${script} ;; esac`);
    const ran = await runCli(ARGV, repo);
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    const branch = repo.git("for-each-ref", "--format=%(refname)", "refs/heads/pharn-loop/").trim();
    expect(ran.stderr).toContain(
      `a commit of the run would move more than its branch ${branch.slice("refs/heads/".length)}, to which these lead too: ${named}`,
    );
    expect(ran.stderr).toContain("these lead to it, and could name no commit without it: ");
    // The refusal leaves what the program did, and takes nothing away: HEAD and main still name the commit they did.
    expect(repo.git("rev-parse", "main", "HEAD", branch).trim().split("\n")).toEqual([base, base, base]);
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    // What docs/LIMITS.md says to do then.
    repo.git("update-ref", "--no-deref", "refs/heads/main", base);
    expect(repo.git("for-each-ref", "--format=%(objectname)%(symref)", "refs/heads/main").trim()).toBe(base);
  },
);

test("the undo of a refused start leaves each ref of the person's as it was, the plain ones plain", async () => {
  const repo = smudging(":");
  repo.git("tag", "v1");
  repo.git("branch", "other");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  repo.git("symbolic-ref", "refs/heads/trunk", "refs/heads/main");
  repo.git("worktree", "add", "--quiet", "-b", "theirs", join(dirname(repo.dir), "theirs"));
  const before = refsOf(repo);
  const base = repo.git("rev-parse", "HEAD").trim();
  expect(before).toContain(`refs/heads/main ${base} `);
  // The run's branch, and so a commit of the run, is made a name for the person's: only that name goes.
  transporting(
    repo,
    `case "$PWD" in */worktrees/*) b=$(git symbolic-ref HEAD); case "$b" in */trunk | */main) ;; *) git symbolic-ref "$b" refs/heads/trunk ;; esac ;; esac`,
  );
  const ran = await runCli(ARGV, repo);
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(ran.stderr).toContain("alone: HEAD of the new worktree was moved to refs/heads/main; ");
  expect(refsOf(repo)).toEqual(before);
  expect(repo.git("-C", join(dirname(repo.dir), "theirs"), "symbolic-ref", "HEAD").trim()).toBe("refs/heads/theirs");
});
