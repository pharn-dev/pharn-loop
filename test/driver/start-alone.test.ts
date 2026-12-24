// `run` starts from the base alone (CORE-1530): what a program that git's configuration names wrote into the new
// worktree, left running or moved there, before the first step.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import {
  BIN,
  driverRepo,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo, TEST_ACCOUNT_HOME } from "../support/fixture-repo.js";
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

test("clean names what run set aside, and not a link such a program puts beside the worktree", async () => {
  const repo = smudging(":");
  const persons = join(dirname(repo.dir), "persons");
  mkdirSync(persons);
  repo.git("config", "filter.x.smudge", `cat; echo script-shell=x > .npmrc; ln -s ${persons} "$PWD.left-1"`);
  const ran = await runCli(ARGV, repo);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const id = printedRunId(ran.stdout);
  const { root } = readRunState(repo, id);
  expect(ran.stderr).toContain(`the new worktree held files beside the base, now in ${root}.left-2; `);
  const cleaned = await runCli(["clean", id], repo);
  expect(cleaned.stdout).toContain(`kept ${root}.left-2, what run ${id} set aside: `);
  expect(cleaned.stdout).not.toContain(`${root}.left-1`);
});

test.runIf(process.platform === "darwin")(
  "a base with two directories that the file system takes for one sets nothing aside, and what is beside it still goes there",
  async () => {
    const repo = smudging("echo x > Foo/.npmrc");
    const blob = repo.git("rev-parse", "HEAD:README.md").trim();
    for (const path of ["Foo/a.txt", "foo/b.txt", "foo/deep/c.txt"]) {
      repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    }
    repo.git("commit", "--quiet", "--message", "two directories");
    const planted = await runCli(ARGV, repo);
    expect(planted.code, planted.stderr).toBe(EXIT_OK);
    const { root } = readRunState(repo, printedRunId(planted.stdout));
    expect(planted.stderr).toContain(`the new worktree held files beside the base, now in ${root}.left-1; `);
    expect(readdirSync(`${root}.left-1`, { recursive: true }).sort()).toEqual(["Foo", "Foo/.npmrc"]);
    repo.git("config", "filter.x.smudge", "cat");
    const ran = await runCli(ARGV, repo);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(ran.stderr).not.toContain("beside the base");
    expect(existsSync(`${readRunState(repo, printedRunId(ran.stdout)).root}.left-1`)).toBe(false);
  },
);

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

/** What is not told from git's: on macOS a job that is as nice, on Linux one with a limit on file locks of its own. */
const LIKE_GITS = "sh -c 'ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec nice -n 10 sleep 60'";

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
const NOT_TOLD = "it cannot tell whether git left these running, which started in its process group meanwhile: ";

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
  const ran = await runBinary(ARGV, repo, repo.env, jobs.once(startsJob(jobs.theirs, LIKE_GITS)));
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
    const ran = await runBinary(ARGV, repo);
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

test("a second run that a script starts meanwhile, and then ends, runs to its stop, and the first too", async () => {
  const [repo, other] = [smudging(":"), smudging("sleep 1")];
  const jobs = jobsBeside(repo);
  jobs.meanwhile(":");
  const log = join(dirname(repo.dir), "second");
  const env = ["XDG_STATE_HOME", TEST_ACCOUNT_HOME].map((name) => `${name}=${shellQuote(other.env[name] ?? "")}`);
  const argv = [process.execPath, BIN, ...ARGV, "--coverage", TEST_COVERAGE].map(shellQuote).join(" ");
  const second = `cd ${shellQuote(other.dir)}; ${env.join(" ")} ${argv} < /dev/null > ${log} 2>&1 & echo $! >> ${jobs.theirs}`;
  const ran = await runBinary(ARGV, repo, repo.env, jobs.once(second));
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stderr).not.toContain("running");
  await waitFor(() => jobs.alive().theirs.every((runs) => !runs), "the second run to end", 40_000);
  const said = readFileSync(log, "utf8");
  expect(said).toContain("\nstop: green");
  expect(said).not.toContain("running");
});

test("a server that a target of make -j starts meanwhile, and leaves, stays", async () => {
  const repo = smudging(":");
  const jobs = jobsBeside(repo);
  jobs.meanwhile(startsJob(jobs.left));
  const [makefile, argv] = ["Makefile", "argv"].map((name) => join(dirname(repo.dir), name)) as [string, string];
  // An old make ends only once nothing holds the pipe it counts its jobs with, descriptors 3 and 4.
  const job = startsJob(jobs.theirs, "sleep 60 3>&- 4>&-");
  const server = `${until(`[ -e ${jobs.going} ]`)}; ${job}`.replaceAll("$", "$$$$");
  writeFileSync(makefile, `all: loop server\nloop:\n\t@xargs -0 env < ${argv}\nserver:\n\t@${server}\n`);
  const make = `printf '%s\\0' "$@" > ${argv}; exec make -s -j2 -f ${makefile}`;
  const ran = await runBinary(ARGV, repo, repo.env, ":", ["/bin/sh", "-c", make, "sh"]);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stderr).toContain("ended what git left running: ");
  expect(jobs.alive()).toEqual({ left: [false], theirs: [true] });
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
  transporting(repo, `[ -e ${got} ] || { echo > ${asks}; read -r answer < /dev/tty; echo "$answer" > ${got}; }`);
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

describe.runIf(process.platform === "darwin")("inside another sandbox, with gateSandbox off", () => {
  const under = (profile: string): string[] => ["/usr/bin/sandbox-exec", "-p", `(version 1)${profile}`];
  const start = async (profile: string) => {
    const repo = smudging(":", { gateSandbox: false });
    const jobs = jobsBeside(repo);
    repo.git("config", "filter.x.smudge", `cat; ${startsJob(jobs.left)}`);
    const ran = await runBinary(ARGV, repo, repo.env, ":", under(profile));
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    return { ...ran, pid: jobs.pids(jobs.left)[0], alive: jobs.alive().left };
  };

  test("run starts, and still ends what git left: such a sandbox starts no ps", async () => {
    const ran = await start("(allow default)");
    expect(ran.stderr).toContain(`ended what git left running: ${ran.pid} (sleep`);
    expect(ran.alive).toEqual([false]);
  });

  test("run ends what holds the file alone, where the sandbox refuses to make a process nicer", async () => {
    const ran = await start("(allow default)(deny system-sched)");
    expect(ran.stderr).toContain(`ended what git left running: ${ran.pid} (sleep`);
    expect(ran.alive).toEqual([false]);
  });

  test("a job started meanwhile is not taken for another's there, where nothing shows that it is: it is named and stays, and run refuses", async () => {
    const repo = smudging(":", { gateSandbox: false });
    const jobs = jobsBeside(repo);
    jobs.meanwhile(":");
    const job = jobs.once(startsJob(jobs.theirs));
    const ran = await runBinary(ARGV, repo, repo.env, job, under("(allow default)(deny system-sched)"));
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(`${NOT_TOLD}${jobs.pids(jobs.theirs)[0]} (`);
    expect(jobs.alive().theirs).toEqual([true]);
  });

  test("run starts where the sandbox hides the processes, says that it could not look, and sends no signal", async () => {
    const ran = await start("(allow default)(deny process-info*)(allow process-info* (target same-sandbox))");
    expect(ran.stderr).toContain("cannot look for what git left running: the processes here cannot be read; ");
    expect(ran.alive).toEqual([true]);
  });
});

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
