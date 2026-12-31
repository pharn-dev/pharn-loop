// What the commands say of a run while git gives no answer (CORE-1625): a file git opens can be a pipe, which an agent turn
// can make, or git can be slow once. `run`, `status`, `resume` and `clean` ask which commit HEAD names first, with a short
// limit, and `clean` asks again after a squash that it could not make. `clean` removes no run that a resume could go on with.
// The limits are 30 seconds and 2 minutes, which no run can change: the tests give `head`, `readAsJudge` and the look after
// the squash a shorter one, as those take it from a caller.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import type { RunState } from "../../src/driver/state.js";
import { gitSettings } from "../../src/gate/git-settings.js";
import { ReadTimeLimitError } from "../../src/git.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import { gitThatSquashes } from "../support/fake-git.js";
import { letGoOf } from "../support/fifo.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

// Each waits for a git several times, beside whole runs.
vi.setConfig({ testTimeout: 120_000 });

/** The limit of each, when a test sets one. */
const limits = vi.hoisted((): { head?: number; reading?: number; look?: number } => ({}));

/** What a test does as a reading of the git settings starts to ask where a path leads. */
const asks = vi.hoisted((): { of?: (path: string) => void } => ({}));

vi.mock("../../src/git.js", async (original) => {
  const real = await original<typeof import("../../src/git.js")>();
  return {
    ...real,
    createGit: (...[env, options]: Parameters<typeof real.createGit>) => {
      const git = real.createGit(env, {
        ...options,
        ...(limits.look !== undefined && { squashLookLimitMs: limits.look }),
      });
      return { ...git, head: (cwd: string) => git.head(cwd, limits.head) };
    },
    readAsJudge: ((cwd, env, about, read) =>
      real.readAsJudge(
        cwd,
        env,
        { ...about, limitMs: limits.reading ?? about.limitMs },
        read,
      )) as typeof real.readAsJudge,
    placeOnWay: (...[path, places]: Parameters<typeof real.placeOnWay>) => {
      asks.of?.(path);
      return real.placeOnWay(path, places);
    },
  };
});

/** Gives the gits their short limits for the rest of the test. */
function shorten(to: { head?: number; reading?: number; look?: number }): void {
  Object.assign(limits, to);
  onTestFinished(() => {
    delete limits.head;
    delete limits.reading;
    delete limits.look;
  });
}

const RUN = [
  ...["run", "Add a feature", "--test-first", "never", "--agent-command", WRITES_FEATURE],
  ...["--gate", WRITES_COVERAGE],
];

function newRepo(): FixtureRepo {
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/**
 * A pipe at `path`, which nobody writes: a git that reads it waits. After 30 seconds it goes and lets that git on, so that
 * one with no limit fails the test and does not hold it for good: a git started by the test process holds that process.
 */
function plantPipe(path: string): void {
  execFileSync("mkfifo", [path]);
  const script = 'sleep 30; mv "$1" "$1.gone" && : > "$1.gone"';
  const lets = spawn("sh", ["-c", script, "sh", path], { stdio: "ignore", detached: true });
  onTestFinished(() => {
    try {
      process.kill(-(lets.pid as number), "SIGKILL");
    } catch {
      // It has ended.
    }
  });
}

const SILENT =
  "git did not say in 1s which commit HEAD names: a file it reads, such as .git/config or one that includes, may be a pipe";

/** `state` as a driver killed between two steps of the run leaves it, its branch at its last step's commit. */
function killed(repo: FixtureRepo, id: string): RunState {
  const state = readRunState(repo, id);
  repo.git("update-ref", `refs/heads/${state.branch}`, state.steps.at(-1)?.commit as string);
  const left = { ...state, phase: "gate", stop: null, squash: null, swap: null, inFlight: null } as RunState;
  writeRunState(repo, { ...left, driverStart: "Thu Jan  1 00:00:00 2026" });
  return readRunState(repo, id);
}

/** The run is as it was: its state, its worktree and its branch. */
function expectKept(repo: FixtureRepo, state: RunState): void {
  expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(true);
  expect(existsSync(join(state.root, "feature.txt"))).toBe(true);
}

describe("while git's configuration is a pipe", () => {
  /** Where each pipe is, and what has the git of the person's checkout read it. */
  const PIPES: Record<string, (repo: FixtureRepo) => string> = {
    "that .git/config includes": (repo) => {
      repo.git("config", "include.path", "pipe");
      return "pipe";
    },
    // The run's own git reads neither of these.
    "at .git/config.worktree": (repo) => {
      repo.git("config", "extensions.worktreeConfig", "true");
      return "config.worktree";
    },
    "that only the main checkout's git includes": (repo) => {
      repo.git("config", `includeIf.gitdir:${repo.dir}/.git.path`, "pipe");
      return "pipe";
    },
  };

  /** A run that stopped, in a repository whose `where` is a pipe since, and the short limit. */
  async function stopped(where: string): Promise<{ repo: FixtureRepo; id: string; state: RunState }> {
    const repo = newRepo();
    const id = printedRunId((await runCli(RUN, repo)).stdout);
    plantPipe(join(repo.dir, ".git", PIPES[where]?.(repo) as string));
    shorten({ head: 1_000 });
    return { repo, id, state: readRunState(repo, id) };
  }

  test.each(Object.keys(PIPES))("%s: clean says so and keeps the run", async (where) => {
    const { repo, id, state } = await stopped(where);
    const why = `cannot clean run ${id}: ${SILENT}. Look at that file, then try again\n`;
    for (const argv of [
      ["clean", id],
      ["clean", id, "--dry-run"],
    ]) {
      expect(await runCli(argv, repo)).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}` });
    }
    expectKept(repo, state);
  });

  test("clean without a run id asks once, and keeps every run", async () => {
    const repo = newRepo();
    const ids = [printedRunId((await runCli(RUN, repo)).stdout), printedRunId((await runCli(RUN, repo)).stdout)].sort();
    repo.git("config", "include.path", "pipe");
    plantPipe(join(repo.dir, ".git/pipe"));
    shorten({ head: 1_000 });
    expect(await runCli(["clean"], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: `kept run ${ids[1]}: not looked at, since git gave no answer for run ${ids[0]}\nremoved 0 runs; kept 2\n`,
      stderr: `pharn-loop: cannot clean run ${ids[0]}: ${SILENT}. Look at that file, then try again\n`,
    });
    expect(ids.every((id) => existsSync(join(fixtureRunsDir(repo), id)))).toBe(true);
  });

  test.each(Object.keys(PIPES))("%s: status and resume say so, whatever the run's state says", async (where) => {
    const { repo, id, state } = await stopped(where);
    // As a stop that names the pipe leaves it, as one of the setup command at entry, and as a run that never stopped.
    const states = {
      named: { gitSettingChanges: ['git file ".git/config.worktree"'] },
      "at entry": { gitSettingChanges: [] },
      "not read": { gitSettingChanges: null },
      "no stop": { phase: "gate", stop: null, squash: null, swap: null, inFlight: null },
    };
    for (const [what, other] of Object.entries(states)) {
      writeRunState(repo, { ...state, ...other } as RunState);
      const { stdout } = await runCli(["status", id], repo);
      expect(stdout, what).toContain(
        `\ngit: ${SILENT}. Look at that file, then pharn-loop status ${id} says the rest\n`,
      );
      expect(stdout, what).not.toContain("test integrity: ");
    }
    writeRunState(repo, state);
    expect((await runCli(["resume", id], repo)).stdout).toContain(`\ngit: ${SILENT}. Look at that file, then `);
  });

  test.each(Object.keys(PIPES))("%s: resume of a green run that is not squashed says so", async (where) => {
    const { repo, id, state } = await stopped(where);
    expect(state.stop).toMatchObject({ stop: "green" });
    // As a driver killed before the squash leaves it.
    writeRunState(repo, { ...state, squash: null });
    const why = `cannot resume run ${id}: ${SILENT}. Look at that file, then try again\n`;
    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: ${why}`,
    });
    expect(readRunState(repo, id)).toMatchObject({ stop: state.stop, squash: null });
  });

  test("run refuses to start where no earlier run kept a record, and makes nothing", async () => {
    const repo = newRepo();
    repo.git("config", "include.path", "pipe");
    plantPipe(join(repo.dir, ".git/pipe"));
    shorten({ head: 1_000 });
    const refused = await runCli(RUN, repo);
    expect(refused).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot start: ${SILENT}. Look at that file, then try again\n`,
    });
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  });
});

/**
 * `repo.env` with a `git` first on the PATH that hands every call to the real git, but the call number `at` of those whose
 * arguments hold `args`, counted from when `slow` holds that number: that one says nothing for a minute.
 */
function slowGit(
  repo: FixtureRepo,
  args: string,
): { env: NodeJS.ProcessEnv; slow: (at: number) => void; asked: () => number } {
  const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-slow-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const [at, asked] = [join(dir, "at"), join(dir, "asked")];
  const script = [
    "#!/bin/sh",
    `if [ -e ${shellQuote(at)} ]; then`,
    `  case "$*" in *${shellQuote(args)}*)`,
    `    echo >> ${shellQuote(asked)}`,
    `    [ "$(($(wc -l < ${shellQuote(asked)})))" = "$(cat ${shellQuote(at)})" ] && exec sleep 60 ;;`,
    "  esac",
    "fi",
    `exec ${shellQuote(real)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "git"), script, { mode: 0o755 });
  return {
    env: { ...repo.env, PATH: `${dir}:${repo.env.PATH ?? ""}` },
    slow: (number) => {
      rmSync(asked, { force: true });
      writeFileSync(at, `${number}\n`);
    },
    asked: () => (existsSync(asked) ? readFileSync(asked, "utf8").length : 0),
  };
}

describe("clean <id> of a run that a resume can go on with", () => {
  // HEAD is read by the look that comes first and by the comparison with the run's last step, and the settings and the refs
  // by the readings that a resume makes too.
  test.each([
    ["which commit HEAD names", "rev-parse HEAD", { head: 3_000 }],
    ["the git settings", "config --null --show-origin", { reading: 3_000 }],
    ["the refs", "for-each-ref", { reading: 3_000 }],
  ])("keeps it whichever time git is slow to say %s", async (_, args, limit) => {
    const repo = newRepo();
    const { env, slow, asked } = slowGit(repo, args);
    const id = printedRunId((await runCli(RUN, repo, env)).stdout);
    const state = killed(repo, id);
    const goesOn = `pharn-loop: cannot clean run ${id}: it has not stopped: pharn-loop resume ${id} goes on with it\n`;
    // Never slow: how often it asks.
    slow(0);
    expect((await runCli(["clean", id], repo, env)).stderr).toBe(goesOn);
    const times = asked();
    expect(times).toBeGreaterThan(0);
    shorten(limit);
    for (const at of [1, times]) {
      slow(at);
      const kept = await runCli(["clean", id], repo, env);
      expect(kept, `call ${at} of ${times}`).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
      const says =
        /^pharn-loop: cannot clean run \S+: .*(?:git did not say in 3s|at its limit of 3s).*, then try again\n$/;
      expect(kept.stderr).toMatch(says);
      expectKept(repo, state);
    }
    slow(0);
    expect((await runCli(["clean", id], repo, env)).stderr).toBe(goesOn);
    expect((await runCli(["resume", id], repo, env)).code).toBe(EXIT_OK);
  });

  // It has no record of its own, so what is read there is held against what another run found (CORE-1626).
  test("keeps one that had no agent turn when git is slow to say the git settings, though another run left a file", async () => {
    const repo = newRepo();
    const { env, slow, asked } = slowGit(repo, "config --null --show-origin");
    const { id, root } = await startRun(fixtureRun({ ...repo, env }, { gates: [WRITES_COVERAGE] }), {
      ...fixturePorts(repo),
      changedBeside: async () => "held",
    });
    await runCli([...RUN, "--agent-command", `${WRITES_FEATURE} && git config alias.x status`], repo, env);
    repo.git("config", "--unset", "alias.x");
    shorten({ reading: 3_000 });
    slow(1);
    const kept = await runCli(["clean", id], repo, env);
    expect(asked()).toBe(1);
    expect(kept).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(kept.stderr).toContain(`cannot clean run ${id}: nothing says whether a resume can go on with it: `);
    expect(existsSync(root)).toBe(true);
    slow(0);
    expect((await runCli(["clean", id], repo, env)).stderr).toContain(`pharn-loop resume ${id} goes on with it\n`);
  });
});

test("clean keeps a green run when what held the look at its squash would hold the gits that remove it (CORE-1668)", async () => {
  const repo = newRepo();
  const fifo = join(repo.dir, ".git/packed-refs");
  const plants = join(repo.stateHome, "plants");
  const env = gitThatSquashes(repo, `if [ -e ${shellQuote(plants)} ]; then mkfifo ${shellQuote(fifo)}; fi`);
  const id = printedRunId((await runCli(RUN, repo, env)).stdout);
  // As a driver killed before the squash leaves it.
  const state = { ...readRunState(repo, id), squash: null };
  const tip = state.steps.at(-1)?.commit as string;
  repo.git("update-ref", `refs/heads/${state.branch}`, tip);
  writeRunState(repo, state);
  expect(existsSync(fifo)).toBe(false);

  writeFileSync(plants, "");
  shorten({ head: 2_000, look: 2_000 });
  letGoOf(fifo, 30);
  const kept = await runCli(["clean", id], repo, env);
  rmSync(fifo);
  rmSync(plants);
  expect(kept).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  const [look, why, ...rest] = kept.stderr.split("\n");
  expect(look).toMatch(
    /^pharn-loop: cannot squash the iterations of run .* was killed at its limit of 2s, .* is back at /,
  );
  expect(why).toBe(
    `pharn-loop: cannot clean run ${id}: ${SILENT.replace("in 1s", "in 2s")}. Look at that file, then try again`,
  );
  expect(rest).toEqual([""]);
  expectKept(repo, state);
  expect(readRunState(repo, id)).toMatchObject({ stop: { stop: "green" }, squash: null });
  expect(repo.git("rev-parse", state.branch).trim()).toBe(tip);

  const cleaned = await runCli(["clean", id], repo, env);
  expect(cleaned).toMatchObject({ code: EXIT_OK, stderr: "" });
  expect(cleaned.stdout).toContain(`squashed the iterations of run ${id}: ${repo.git("rev-parse", state.branch)}`);
  expect(existsSync(state.root)).toBe(false);
  expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
});

test("a reading of the git settings ends at its limit between two values that name a long path, with no git to start", async () => {
  const repo = newRepo();
  const { env } = repo;
  const config = join(repo.dir, ".git/config");
  const before = readFileSync(config, "utf8");
  const long = "/".repeat(100_000);
  /** What ended the reading of `count` such values, when it did not end by itself, and the values it looked at. */
  const reads = async (count: number): Promise<{ looked: string[]; error: unknown }> => {
    const values = Array.from({ length: count }, (_, at) => `\tx${at} = "${long}${at}"\n`);
    writeFileSync(config, `${before}[long]\n${values.join("")}`);
    const looked = new Set<string>();
    asks.of = (path) => {
      if (!path.startsWith(long)) return;
      looked.add(path.slice(long.length));
      // One such value takes from one to many seconds, by the load of the machine. So the clock says how long the first
      // one took, not the machine: with several to read, past any limit.
      if (count > 1) ahead = 60 * 60_000;
    };
    const error = await gitSettings(repo.dir, env).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    return { looked: [...looked], error };
  };
  let ahead = 0;
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
  onTestFinished(() => {
    clock.mockRestore();
    delete asks.of;
  });
  expect(await reads(1)).toEqual({ looked: ["0"], error: null });
  const many = await reads(20);
  // The limit, and not another failure that would also be quick. No git was killed at it: none ran.
  expect(many.error).toBeInstanceOf(ReadTimeLimitError);
  expect((many.error as Error).message).toBe(
    "the reading of the repository's git settings was ended at its limit of 120s",
  );
  // It ended before the next value.
  expect(many.looked).toEqual(["0"]);
});
