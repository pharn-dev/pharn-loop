// The swap port against real processes: the call it makes of pharn-guard, played by the fake pharn-guard, what it does
// with the report, how the test command then runs on the base, and that no base tree outlives the check, also one a killed
// pharn-guard left. The same check with the real pinned pharn-guard and a real test runner is at the end, and as whole runs
// in test/driver/swap.test.ts.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { gateCommandEnv } from "../../src/command-ports.js";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import type { SwapRequest } from "../../src/driver/ports.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import {
  createSwapPort,
  FILTERED_FILE,
  NOT_ONE_COMMAND,
  readSwapReport,
  SWAP_REPORT_MAX_BYTES,
} from "../../src/gate/swap.js";
import { fileStats } from "../../src/gate/writes.js";
import { createGit } from "../../src/git.js";
import { swapPath } from "../../src/work-tree-files.js";
import { hostSandbox } from "../support/driver-harness.js";
import { type FakeSwap, fakePharnGuard } from "../support/fake-pharn-guard.js";
import { createFixtureRepo, expectParkedIntact, type FixtureRepo, parkedWorktree } from "../support/fixture-repo.js";
import {
  VITEST_BASE,
  VITEST_CALC,
  VITEST_COMMAND,
  VITEST_JUNIT,
  VITEST_SETUP,
  vitestFile,
} from "../support/swap-fixtures.js";
import { waitFor } from "../support/wait.js";

const BASE = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "89abcdef0123456789abcdef0123456789abcdef";

function scratchDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-swap-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newRepo(files?: Readonly<Record<string, string>>): FixtureRepo {
  const repo = createFixtureRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** A worktree of `repo` at HEAD, on a branch of its own, with a commit on top that adds `turn.txt`: a run's. */
function runTree(repo: FixtureRepo): string {
  const root = join(scratchDir(), "run");
  repo.git("worktree", "add", "--quiet", "-b", "run", root, "HEAD");
  writeFileSync(join(root, "turn.txt"), "turn\n");
  repo.git("-C", root, "add", "--all");
  repo.git("-C", root, "commit", "--quiet", "--message", "turn");
  return root;
}

/** A report pharn-guard could write, with `fields` replaced. */
function report(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    result: "proof",
    mode: "base-only",
    base: BASE,
    runner: "vitest",
    lockfileChanged: false,
    cases: [
      { path: "test/a.test.ts", id: "test/a.test.ts::adds", outcome: "assertion-failed", headPassed: true },
      { path: "test/a.test.ts", id: "test/a.test.ts::parses", outcome: "passed", headPassed: true },
    ],
    truncated: false,
    ...fields,
  };
}

/** What the swap port starts for `repo`, whose run's worktree is `root`, with `argv` as pharn-guard, and `request` changed. */
async function check(
  repo: FixtureRepo,
  root: string,
  argv: readonly [string, ...string[]],
  request: Partial<SwapRequest> = {},
  env: NodeJS.ProcessEnv = repo.env,
) {
  let output = "";
  const pids: number[] = [];
  const reportPath = join(scratchDir(), "swap-1.json");
  const result = await createSwapPort(env, argv, join(repo.dir, ".git")).run({
    command: "vitest run --coverage",
    cwd: root,
    base: repo.git("rev-parse", "HEAD").trim(),
    junit: ["reports/junit.xml"],
    path: ["node_modules/.bin"],
    reportPath,
    baseTimeoutMs: 240_000,
    timeoutMs: 60_000,
    sandbox: null,
    conversions: NO_CONVERSIONS,
    output: (chunk) => {
      output += chunk;
    },
    onStart: (pid) => pids.push(pid),
    ...request,
  });
  return { result, output, pids, reportPath };
}

/** Runs the swap port with the fake pharn-guard playing `swap`, for a run's worktree of a fixture repository. */
async function swapCheck(
  swap: FakeSwap,
  request: Partial<SwapRequest> = {},
  repo: FixtureRepo = newRepo(),
  env: NodeJS.ProcessEnv = repo.env,
) {
  const fake = fakePharnGuard({ swap });
  onTestFinished(fake.cleanup);
  const root = runTree(repo);
  const ran = await check(repo, root, fake.argv, request, env);
  return { ...ran, calls: fake.calls(), root, dir: swapPath(root), repo };
}

/** The conversions of a run that recorded the filter `stored`. */
const STORED = { ...NO_CONVERSIONS, filters: { "filter.stored.smudge": "cat", "filter.stored.clean": "cat" } };

/** Commits `files` in the run's worktree `root`; null for one that is removed. */
function commitIn(repo: FixtureRepo, root: string, files: Readonly<Record<string, string | null>>): void {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, path));
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  }
  repo.git("-C", root, "add", "--all");
  repo.git("-C", root, "commit", "--quiet", "--message", "more");
}

/** The paths of the worktrees git records for `repo`. */
function worktrees(repo: FixtureRepo): string[] {
  return repo
    .git("worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

describe("the swap port", () => {
  test("calls pharn-guard's test command in its base-only mode, from the run's worktree, with RUNNER_TEMP its own", async () => {
    const { result, calls, dir, repo, root } = await swapCheck({});
    const base = repo.git("rev-parse", "HEAD").trim();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.cwd).toBe(root);
    expect(call?.args).toEqual([
      "test",
      "--junit",
      "reports/junit.xml",
      "--swap-check",
      "--swap-base",
      base,
      "--swap-report",
      expect.stringMatching(/swap-1\.json$/),
      "--swap-head-junit",
      "reports/junit.xml",
      "--swap-timeout",
      "240",
      "--",
      "/bin/sh",
      join(dir, "base-run"),
      "vitest",
      "run",
      "--coverage",
    ]);
    expect(call?.env.RUNNER_TEMP).toBe(dir);
    // pharn-guard reads the run through a git directory made for this check, never the repository's.
    expect(call?.env.GIT_DIR).toMatch(/pharn-loop-git-/);
    expect(existsSync(call?.env.GIT_DIR ?? "")).toBe(false);
    // The fake's default report: the run changed no test.
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, off: null });
    expect(result.swap).toEqual({
      result: "not-applicable",
      reason: "no-changed-test",
      runner: null,
      lockfileChanged: false,
      outcomes: { "assertion-failed": 0, "exception-failed": 0, passed: 0, "cannot-run": 0, indeterminate: 0 },
      truncated: false,
    });
    expect(existsSync(dir)).toBe(false);
  });

  test("starts nothing for a test command that is not one command", async () => {
    const { result, calls, pids } = await swapCheck({}, { command: "pnpm build && vitest run" });
    expect(calls).toEqual([]);
    expect(pids).toEqual([]);
    expect(result).toEqual({
      spawnError: NOT_ONE_COMMAND,
      timedOut: false,
      report: null,
      swap: null,
      off: "not-one-command",
    });
  });

  test.each<[string, Record<string, string>, Record<string, string>]>([
    ["the base's .gitattributes", { ".gitattributes": "*.bin filter=stored\n" }, {}],
    ["its own .gitattributes", { "code.txt": "ok\n" }, { ".gitattributes": "*.bin filter=stored\n" }],
  ])("starts nothing when the run adds a file in a filter it recorded, by %s", async (_name, base, own) => {
    const repo = newRepo(base);
    const root = runTree(repo);
    commitIn(repo, root, { ...own, "test/data.bin": "raw\n" });
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    const { result, pids } = await check(repo, root, fake.argv, { conversions: STORED });
    expect(fake.calls()).toEqual([]);
    expect(pids).toEqual([]);
    expect(result).toEqual({
      spawnError: FILTERED_FILE,
      timedOut: false,
      report: null,
      swap: null,
      off: "filtered-file",
    });
    expect(existsSync(swapPath(root))).toBe(false);
  });

  test.each([
    ["the run did not record the filter", { "test/data.bin": "raw\n" }, NO_CONVERSIONS],
    ["the run changed only other files", { "test/data.txt": "raw\n" }, STORED],
    ["the run deleted the file in the filter", { "old.bin": null }, STORED],
  ])("is started when %s", async (_name, files, conversions) => {
    const repo = newRepo({ ".gitattributes": "*.bin filter=stored\n", "old.bin": "old\n" });
    const root = runTree(repo);
    commitIn(repo, root, files);
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    const { result } = await check(repo, root, fake.argv, { conversions });
    expect(fake.calls()).toHaveLength(1);
    expect(result).toMatchObject({ exitCode: 0, off: null });
  });

  test("reads the report pharn-guard wrote, as it validates", async () => {
    const repo = newRepo();
    const base = repo.git("rev-parse", "HEAD").trim();
    const { result, reportPath } = await swapCheck({ report: report({ base }) }, {}, repo);
    expect(result.report).toBe(reportPath);
    expect(result.swap).toEqual({
      result: "proof",
      reason: null,
      runner: "vitest",
      lockfileChanged: false,
      outcomes: { "assertion-failed": 1, "exception-failed": 0, passed: 1, "cannot-run": 0, indeterminate: 0 },
      truncated: false,
    });
  });

  test.each([
    ["exits 2 with a report", { report: report(), exit: 2 }],
    ["exits 0 with no report", { report: null }],
    ["writes a report that is not JSON", { report: "{" }],
    ["writes a report against another base", { report: report({ base: OTHER }) }],
  ] as const)("keeps no summary when pharn-guard %s", async (_name, swap) => {
    const { result } = await swapCheck(swap);
    expect(result.swap).toBeNull();
    expect(result.off).toBeNull();
  });

  test("the repository never records the base tree, and a user's worktree that was moved away keeps its record", async () => {
    const repo = newRepo();
    const parked = parkedWorktree(repo);
    let during: string[] = [];
    const log = join(scratchDir(), "during");
    // While the base tree is there: what git lists in the user's repository, read by the test command on the base.
    const command = `/bin/sh -c 'git -C "$0" worktree list --porcelain > "$1"' ${repo.dir} ${log}`;
    const { root, result } = await swapCheck({ tree: true, run: true }, { command }, repo);
    during = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    expect(result).toMatchObject({ exitCode: 0 });
    expect(during.sort()).toEqual([repo.dir, parked.path, root].sort());
    expect(worktrees(repo).sort()).toEqual([repo.dir, parked.path, root].sort());
    expectParkedIntact(repo, parked);
  });

  test("a pharn-guard that prunes git's worktrees reaches no record of the user's", async () => {
    const repo = newRepo();
    const parked = parkedWorktree(repo);
    const root = runTree(repo);
    const dir = scratchDir();
    const prunes = join(dir, "prunes.mjs");
    writeFileSync(
      prunes,
      'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["worktree", "prune", "--expire=now"]);\n',
    );
    const { result } = await check(repo, root, [process.execPath, prunes]);
    expect(result).toMatchObject({ exitCode: 0, swap: null });
    expect(worktrees(repo).sort()).toEqual([repo.dir, parked.path, root].sort());
    expectParkedIntact(repo, parked);
  });

  test("removes the base tree a pharn-guard killed at the step's limit left, also a read-only directory in it", async () => {
    const repo = newRepo({ "lib/a.txt": "a\n" });
    const parked = parkedWorktree(repo);
    const command = "/bin/sh -c 'mkdir -p shut/in && chmod 500 shut'";
    const { result, calls, dir, root, pids, output } = await swapCheck(
      { tree: true, run: true, hang: true },
      { command, timeoutMs: 3_000 },
      repo,
    );
    expect(result).toMatchObject({ timedOut: true, swap: null });
    expect(output).not.toContain("cannot remove");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(calls[0]?.env.GIT_DIR ?? "/")).toBe(false);
    expect(worktrees(repo).sort()).toEqual([repo.dir, parked.path, root].sort());
    expectParkedIntact(repo, parked);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  test("removes what a killed check left beside the worktree before it starts", async () => {
    const repo = newRepo();
    const root = runTree(repo);
    const dir = swapPath(root);
    mkdirSync(join(dir, "pharn-guard-swap-old", "base", "shut", "in"), { recursive: true });
    chmodSync(join(dir, "pharn-guard-swap-old", "base", "shut"), 0o500);
    writeFileSync(join(dir, "base-run"), "exit 1\n");
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    let during: string[] = [];
    const { result } = await check(repo, root, fake.argv, {
      onStart: () => {
        during = readdirSync(dir);
      },
    });
    expect(result).toMatchObject({ exitCode: 0, swap: { result: "not-applicable" } });
    expect(during).toEqual(["base-run"]);
    expect(existsSync(dir)).toBe(false);
  });

  test("a process id that cannot be recorded stops the driver, before pharn-guard runs, with nothing left", async () => {
    const repo = newRepo();
    const root = runTree(repo);
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    const onStart = (): never => {
      throw new Error("no space left");
    };
    await expect(check(repo, root, fake.argv, { onStart })).rejects.toThrow("no space left");
    expect(fake.calls()).toEqual([]);
    expect(existsSync(swapPath(root))).toBe(false);
  });

  test("a signal that stops the driver removes the base tree, the sandbox's files and the git directory first", async () => {
    const repo = newRepo();
    const root = runTree(repo);
    const dir = swapPath(root);
    const fake = fakePharnGuard({ swap: { tree: true, hang: true } });
    onTestFinished(fake.cleanup);
    const made: string[] = [];
    // The driver's own process goes on: a stand-in takes the signal it sends itself, and says what is there then.
    const there: boolean[][] = [];
    const kill = process.kill.bind(process);
    const stopped = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== process.pid) return kill(pid, signal);
      there.push(made.map((path) => existsSync(path)));
      return true;
    });
    onTestFinished(() => stopped.mockRestore());
    const sandbox = { sandbox: hostSandbox(), pinned: fileStats(createGit(repo.env), { root }) };
    // A driver that did stop would not go on from this, and the check never settles.
    void check(repo, root, fake.argv, { sandbox }).catch(() => {});
    await waitFor(() => existsSync(join(dir, "pharn-guard-swap-fake/base/.git")), "the base tree");
    const [profile = ""] =
      /[^\s']*\/pharn-loop-sandbox-[^/\s']+/.exec(readFileSync(join(dir, "base-run"), "utf8")) ?? [];
    made.push(dir, fake.calls()[0]?.env.GIT_DIR ?? "", profile);
    expect(made.map((path) => existsSync(path))).toEqual([true, true, true]);

    process.emit("SIGTERM", "SIGTERM");
    await waitFor(() => there.length > 0, "the driver to stop");
    expect(there).toEqual([[false, false, false]]);
  }, 30_000);

  test("a link at the directory's path is removed, and what it leads to stays", async () => {
    const repo = newRepo();
    const root = runTree(repo);
    const kept = join(scratchDir(), "kept");
    mkdirSync(kept);
    writeFileSync(join(kept, "mine.txt"), "mine\n");
    symlinkSync(kept, swapPath(root));
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    expect((await check(repo, root, fake.argv)).result).toMatchObject({ exitCode: 0 });
    expect(existsSync(swapPath(root))).toBe(false);
    expect(readdirSync(kept)).toEqual(["mine.txt"]);
  });

  // Only macOS mounts a disk image without root. On Linux the list of mount points shows a bind mount too.
  test.runIf(process.platform === "darwin")(
    "a disk mounted at the directory's path is not emptied",
    async () => {
      const repo = newRepo();
      const root = runTree(repo);
      const dir = swapPath(root);
      const image = join(scratchDir(), "disk.dmg");
      mkdirSync(dir);
      execFileSync("hdiutil", ["create", "-quiet", "-size", "2m", "-fs", "HFS+", "-volname", "disk", image]);
      execFileSync("hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", dir, image]);
      const fake = fakePharnGuard({});
      onTestFinished(fake.cleanup);
      try {
        writeFileSync(join(dir, "work.txt"), "a person's\n");
        const { result, output } = await check(repo, root, fake.argv);
        expect(readFileSync(join(dir, "work.txt"), "utf8")).toBe("a person's\n");
        expect(result).toMatchObject({
          spawnError: expect.stringContaining("another file system is mounted at "),
          swap: null,
        });
        expect(output).toContain(`pharn-loop: cannot remove ${dir}, which the swap check made: another file system`);
        expect(fake.calls()).toEqual([]);
      } finally {
        execFileSync("hdiutil", ["detach", "-quiet", "-force", dir]);
      }
    },
    60_000,
  );

  test("stops when an object of the base does not hold what its id names", async () => {
    const repo = newRepo({ "code.txt": "ok\n" });
    const root = runTree(repo);
    const id = repo.git("rev-parse", "HEAD:code.txt").trim();
    const other = repo.git("rev-parse", "run:turn.txt").trim();
    const place = (oid: string): string => join(repo.dir, ".git/objects", oid.slice(0, 2), oid.slice(2));
    chmodSync(place(id), 0o644);
    writeFileSync(place(id), readFileSync(place(other)));
    const fake = fakePharnGuard({});
    onTestFinished(fake.cleanup);
    const { result, output } = await check(repo, root, fake.argv);
    const what = `git's objects ${id} do not hold what their ids name`;
    expect(result).toMatchObject({ spawnError: what, swap: null, failed: { what } });
    expect(output).toContain(id);
    expect(fake.calls()).toEqual([]);
    expect(existsSync(swapPath(root))).toBe(false);
  });
});

describe("the test command on the base", () => {
  /** The command that writes, to files of `out`, where it runs and its environment, one variable to a NUL. */
  const says = (out: string): string => `/bin/sh -c 'pwd -P > "$0/cwd"; env -0 > "$0/env"' ${out}`;
  const variables = (out: string): Map<string, string> =>
    new Map(
      readFileSync(join(out, "env"), "utf8")
        .split("\0")
        .filter((entry) => entry !== "")
        .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
    );

  test.each([["in the gate's sandbox"], ["with no sandbox"]])(
    "%s, runs in the base tree with the gate's environment, and not with pharn-guard's git",
    async (where) => {
      const repo = newRepo({ "code.txt": "ok\n" });
      const out = scratchDir();
      const env = {
        ...repo.env,
        GIT_AUTHOR_NAME: "it's\na name",
        RUNNER_TEMP: "/the/runner's",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "of the gate",
      };
      const root = runTree(repo);
      const fake = fakePharnGuard({ swap: { tree: true, run: true } });
      onTestFinished(fake.cleanup);
      const sandbox =
        where === "with no sandbox"
          ? null
          : { sandbox: hostSandbox(), pinned: fileStats(createGit(repo.env), { root }) };
      let script = "";
      const onStart = (): void => {
        script = readFileSync(join(swapPath(root), "base-run"), "utf8");
      };
      const { result, output } = await check(repo, root, fake.argv, { command: says(out), sandbox, onStart }, env);
      expect(result, output).toMatchObject({ exitCode: 0 });
      // The gate's environment can hold a token: the file on disk holds none of its values.
      expect(script).toContain("GIT_AUTHOR_NAME");
      for (const value of ["a name", "of the gate", "/the/runner's"]) expect(script).not.toContain(value);
      expect(readFileSync(join(out, "cwd"), "utf8")).toBe(`${swapPath(root)}/pharn-guard-swap-fake/base\n`);
      const seen = variables(out);
      const gate = gateCommandEnv(env, root, ["node_modules/.bin"]);
      const gits = (names: Iterable<string>) => [...names].filter((name) => name.startsWith("GIT_")).sort();
      expect(gits(seen.keys())).toEqual(gits(Object.keys(gate)));
      for (const [name, value] of Object.entries(gate)) {
        // sh keeps these for itself.
        if (!["PWD", "OLDPWD", "SHLVL", "_"].includes(name)) expect(seen.get(name), name).toBe(value);
      }
      for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY"]) expect(seen.has(name), name).toBe(false);
      expect(seen.get("GIT_AUTHOR_NAME")).toBe("it's\na name");
      expect(seen.get("RUNNER_TEMP")).toBe("/the/runner's");
      // What pharn-guard adds for pytest reaches it.
      expect(seen.get("PYTHONPATH")).toBe("/added");
      // What hands the values to the script does not.
      expect([...seen.keys()].filter((name) => name.startsWith("PHARN_LOOP_GATE_ENV_"))).toEqual([]);
      expect(seen.get("PATH")).toBe([join(root, "node_modules/.bin"), repo.env.PATH].join(delimiter));
    },
  );

  /** A program that writes, to `out`, where it runs, the directory it is in and its arguments. */
  const program = (out: string): string =>
    `#!/bin/sh\n{ pwd -P; (cd "$(dirname "$0")" && pwd -P); printf '%s\\n' "$@"; } > '${out}'\n`;

  test("a program the base does not hold runs from the run's worktree, in the base tree, with its arguments as they are", async () => {
    const repo = newRepo({ ".gitignore": "tools\nreports\n" });
    const root = runTree(repo);
    const out = join(scratchDir(), "ran");
    // What the setup command and the gate left in the run's worktree.
    for (const dir of ["tools", "reports"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "tools/run"), program(out), { mode: 0o755 });
    writeFileSync(join(root, "reports/junit.xml"), "<testsuites/>\n");
    const fake = fakePharnGuard({ swap: { tree: true, run: true } });
    onTestFinished(fake.cleanup);
    const { result, output } = await check(repo, root, fake.argv, { command: "tools/run reports/junit.xml" });
    expect(result, output).toMatchObject({ exitCode: 0 });
    expect(existsSync(out), output).toBe(true);
    expect(readFileSync(out, "utf8")).toBe(
      `${swapPath(root)}/pharn-guard-swap-fake/base\n${root}/tools\nreports/junit.xml\n`,
    );
  });

  test("a program the base holds is the base's own", async () => {
    const out = join(scratchDir(), "ran");
    const repo = newRepo({ "tools/run": program(out) });
    repo.git("update-index", "--chmod=+x", "tools/run");
    repo.git("commit", "--quiet", "--message", "a program");
    repo.git("checkout", "--quiet", "--", "tools/run");
    const root = runTree(repo);
    const fake = fakePharnGuard({ swap: { tree: true, run: true } });
    onTestFinished(fake.cleanup);
    const { output } = await check(repo, root, fake.argv, { command: "tools/run reports/junit.xml" });
    expect(existsSync(out), output).toBe(true);
    const base = `${swapPath(root)}/pharn-guard-swap-fake/base`;
    expect(readFileSync(out, "utf8")).toBe(`${base}\n${base}/tools\nreports/junit.xml\n`);
  });

  test("cannot move a directory of the run's worktree in the gate's sandbox, as the gate cannot", async () => {
    const repo = newRepo({ "src/a.txt": "a\n" });
    const root = runTree(repo);
    const out = join(scratchDir(), "moved");
    const command = `/bin/sh -c 'mv "$0/src" "$0/away"; echo $? > "$1"' ${root} ${out}`;
    const pinned = fileStats(createGit(repo.env), { root });
    const fake = fakePharnGuard({ swap: { tree: true, run: true } });
    onTestFinished(fake.cleanup);
    await check(repo, root, fake.argv, { command, sandbox: { sandbox: hostSandbox(), pinned } });
    expect(readFileSync(out, "utf8")).not.toBe("0\n");
    expect(existsSync(join(root, "src/a.txt"))).toBe(true);
  });

  test("that the sandbox does not start is no result of the tests", async () => {
    const repo = newRepo();
    const base = repo.git("rev-parse", "HEAD").trim();
    const sandbox = { sandbox: { ...hostSandbox(), program: "/usr/bin/false" }, pinned: new Map() };
    const none = report({ base, result: "no-proof", reason: "cannot-run" });
    const { result } = await swapCheck({ tree: true, run: true, report: none }, { sandbox }, repo);
    const what = expect.stringContaining("did not start the test command on the base; the output says why");
    expect(result).toMatchObject({ spawnError: what, swap: null, failed: { what } });
    // With no changed test the command is not started, and that is a result.
    const { result: early } = await swapCheck({}, { sandbox });
    expect(early).toMatchObject({ exitCode: 0, swap: { reason: "no-changed-test" } });
  });
});

describe("the swap port with the real pharn-guard", () => {
  /**
   * A run's worktree whose one commit fixes sub with a test of it. The test writes the directory it runs in to `log`, so
   * the tests below know where pharn-guard made its base tree. Its JUnit report is there, as the gate leaves it.
   */
  function newRun(base: Readonly<Record<string, string>> = VITEST_BASE) {
    const repo = newRepo(base);
    const top = scratchDir();
    const root = join(top, "run");
    const log = join(top, "cwd.log");
    repo.git("worktree", "add", "--quiet", "-b", "run", root, "HEAD");
    execFileSync("sh", ["-c", VITEST_SETUP], { cwd: root, env: repo.env });
    writeFileSync(join(root, "src/calc.js"), VITEST_CALC.replace("a - b", "Math.max(a - b, 0)"));
    writeFileSync(
      join(root, "test/floor.test.js"),
      `import { appendFileSync } from "node:fs";\n${vitestFile(
        "sub",
        `test("floor", () => {\n  appendFileSync(${JSON.stringify(log)}, \`\${process.cwd()}\\n\`);\n  expect(sub(1, 2)).toBe(0);\n});\n`,
      )}`,
    );
    repo.git("-C", root, "add", "--all");
    repo.git("-C", root, "commit", "--quiet", "--message", "turn");
    const env = { ...repo.env, PATH: `${join(root, "node_modules/.bin")}${delimiter}${repo.env.PATH}` };
    execFileSync("sh", ["-c", VITEST_COMMAND], { cwd: root, env, stdio: "ignore" });
    const pinned = fileStats(createGit(repo.env), { root });
    const request = {
      command: VITEST_COMMAND,
      junit: [VITEST_JUNIT],
      baseTimeoutMs: 120_000,
      timeoutMs: 180_000,
      sandbox: { sandbox: hostSandbox(), pinned },
    };
    return { repo, root, log, request };
  }

  test("makes its base tree in the run's directory, and leaves the worktree and the repository as they were", async () => {
    const { repo, root, log, request } = newRun();
    const parked = parkedWorktree(repo);
    const left = (): unknown => ({
      status: repo.git("-C", root, "status", "--porcelain", "--ignored"),
      head: repo.git("-C", root, "rev-parse", "HEAD"),
      junit: readFileSync(join(root, VITEST_JUNIT), "utf8"),
      worktrees: worktrees(repo).sort(),
      beside: readdirSync(join(root, "..")).filter((name) => name !== "cwd.log"),
    });
    const before = left();
    const { result, output } = await check(repo, root, pharnGuardArgv(), request);
    expect(result, output).toMatchObject({ exitCode: 0, swap: { result: "proof", runner: "vitest" } });
    // Once by the gate, in the run's worktree, and once on the base, in a tree under the run's own directory: a
    // pharn-guard that stops reading RUNNER_TEMP, where the port looks for what a killed one left, fails here.
    const [gate, base, ...more] = readFileSync(log, "utf8").trim().split("\n");
    expect(gate).toBe(root);
    expect(base?.startsWith(`${swapPath(root)}${sep}`), base).toBe(true);
    expect(more).toEqual([]);
    expect(left()).toEqual(before);
    expectParkedIntact(repo, parked);
  }, 180_000);

  test("reads a run whose last commit joins a branch of the turn's own, which began before the run's base", async () => {
    // What the driver's commit is after a turn that went back to a branch on which it had committed (CORE-1660).
    const { repo, root, request } = newRun();
    const commit = (...args: string[]): string => repo.git("-C", root, "commit-tree", ...args).trim();
    const earlier = commit("-m", "before the base", "HEAD~1^{tree}");
    const own = commit("-m", "on the turn's branch", "-p", earlier, "-p", "HEAD~1", "HEAD^{tree}");
    repo.git("-C", root, "update-ref", "HEAD", commit("-m", "joined", "-p", "HEAD", "-p", own, "HEAD^{tree}"));
    const base = repo.git("rev-parse", "HEAD").trim();
    const { result, output } = await check(repo, root, pharnGuardArgv(), request);
    expect(result, output).toMatchObject({ exitCode: 0, swap: { result: "proof", runner: "vitest" } });
    expect(JSON.parse(readFileSync(result.report as string, "utf8"))).toMatchObject({ base });
    expect(existsSync(swapPath(root))).toBe(false);
  }, 180_000);

  test("a base that keeps a file in a filter the run recorded is not checked out: no-proof, never a proof", async () => {
    // Git LFS's pointer would stand in the file's place there, and a test that reads it would fail for that alone.
    const { repo, root, log, request } = newRun({
      ...VITEST_BASE,
      ".gitattributes": "*.bin filter=stored\n",
      "data.bin": "a pointer\n",
    });
    const conversions = { ...NO_CONVERSIONS, filters: { "filter.stored.smudge": "cat", "filter.stored.clean": "cat" } };
    const { result, output } = await check(repo, root, pharnGuardArgv(), { ...request, conversions });
    expect(result, output).toMatchObject({ exitCode: 0, swap: { result: "no-proof", reason: "worktree-failed" } });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([root]);
    expect(existsSync(swapPath(root))).toBe(false);
  }, 180_000);
});

describe("readSwapReport", () => {
  function written(text: string): string {
    const path = join(scratchDir(), "swap.json");
    writeFileSync(path, text);
    return path;
  }

  test.each([
    ["proof", report()],
    [
      "proof by an exception from the source",
      report({ cases: [{ path: "t.py", id: "t.py::x", outcome: "exception-failed", headPassed: true }] }),
    ],
    ["tests-do-not-detect-change", report({ result: "tests-do-not-detect-change", cases: [] })],
    ["no-proof with its reason", report({ result: "no-proof", reason: "cannot-run" })],
    ["not-applicable with its reason", report({ result: "not-applicable", reason: "no-source-change", cases: [] })],
    ["a report with no runner", report({ runner: undefined })],
    ["a report with a field pharn-guard adds later", report({ seconds: 3 })],
  ])("reads %s", (_name, value) => {
    const summary = readSwapReport(written(JSON.stringify(value)), BASE);
    expect(summary?.result).toBe(value.result);
  });

  test.each([
    ["not JSON", "{"],
    ["JSON that is not an object", "[]"],
    ["an unknown result", JSON.stringify(report({ result: "pass" }))],
    ["the two-run mode", JSON.stringify(report({ mode: "two-run" }))],
    ["another base", JSON.stringify(report({ base: OTHER }))],
    ["a base that is not an object id", JSON.stringify(report({ base: "main" }))],
    ["a reason with a proof", JSON.stringify(report({ reason: "cannot-run" }))],
    ["no reason with no-proof", JSON.stringify(report({ result: "no-proof" }))],
    ["an unknown reason", JSON.stringify(report({ result: "no-proof", reason: "tired" }))],
    ["an unknown runner", JSON.stringify(report({ runner: "mocha" }))],
    ["a lockfileChanged that is not a boolean", JSON.stringify(report({ lockfileChanged: "no" }))],
    ["a truncated that is not a boolean", JSON.stringify(report({ truncated: 0 }))],
    ["cases that are not a list", JSON.stringify(report({ cases: {} }))],
    [
      "more cases than pharn-guard writes",
      JSON.stringify(
        report({
          cases: Array.from({ length: 201 }, (_, i) => ({
            path: "t",
            id: `t${i}`,
            outcome: "passed",
            headPassed: true,
          })),
        }),
      ),
    ],
    [
      "a case with an unknown outcome",
      JSON.stringify(report({ cases: [{ path: "t", id: "i", outcome: "skipped", headPassed: true }] })),
    ],
    [
      "a case with no id",
      JSON.stringify(report({ cases: [{ path: "t", id: "", outcome: "passed", headPassed: true }] })),
    ],
    [
      "a case whose headPassed is not a boolean",
      JSON.stringify(report({ cases: [{ path: "t", id: "i", outcome: "passed", headPassed: 1 }] })),
    ],
    [
      "a proof with no case that passed on the head and failed on the base",
      JSON.stringify(report({ cases: [{ path: "t", id: "i", outcome: "assertion-failed", headPassed: false }] })),
    ],
  ])("refuses %s", (_name, text) => {
    expect(readSwapReport(written(text), BASE)).toBeNull();
  });

  test("refuses a file over pharn-guard's limit, a link, a directory and a missing file", () => {
    expect(readSwapReport(written(" ".repeat(SWAP_REPORT_MAX_BYTES + 1)), BASE)).toBeNull();
    const dir = scratchDir();
    const target = join(dir, "target.json");
    writeFileSync(target, JSON.stringify(report()));
    symlinkSync(target, join(dir, "link.json"));
    expect(readSwapReport(target, BASE)).not.toBeNull();
    expect(readSwapReport(join(dir, "link.json"), BASE)).toBeNull();
    mkdirSync(join(dir, "dir.json"));
    expect(readSwapReport(join(dir, "dir.json"), BASE)).toBeNull();
    expect(readSwapReport(join(dir, "none.json"), BASE)).toBeNull();
    // A FIFO there never answers a read: the driver must not wait for it.
    execFileSync("mkfifo", [join(dir, "fifo.json")]);
    expect(readSwapReport(join(dir, "fifo.json"), BASE)).toBeNull();
  });
});
