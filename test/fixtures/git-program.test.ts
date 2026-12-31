// Which git judges a run (CORE-1282): the one the version check read, found once and never in the run's worktree.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { newRunId } from "../../src/driver/run-id.js";
import type { RunState } from "../../src/driver/state.js";
import { makeGitDir } from "../../src/gate/git-dir.js";
import { findSandbox } from "../../src/gate/sandbox.js";
import {
  agentEnv,
  createGit,
  findOnPath,
  gitProgram,
  gitVersionProblem,
  judgeEnv,
  judgingGit,
  passOverRepository,
  programOnPath,
  recordedGitProblem,
  recordedGitVersionProblem,
  stepEnv,
  useRecordedGit,
} from "../../src/git.js";
import { checkoutsAbove, findRepository, placesOf } from "../../src/repository.js";
import {
  driverRepo,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  writeRunState,
} from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { sampleState, sampleStep } from "../support/sample-state.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

/** The directory access() answers for as on a file system mounted noexec, which a test cannot mount without root. */
const mounted = vi.hoisted(() => ({ noexec: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const accessSync: typeof fs.accessSync = (path, mode) => {
    const denied = mounted.noexec !== null && mode === fs.constants.X_OK && String(path).startsWith(mounted.noexec);
    if (denied) throw Object.assign(new Error(`EACCES: permission denied, access '${path}'`), { code: "EACCES" });
    fs.accessSync(path, mode);
  };
  return { ...fs, accessSync };
});

const REAL = gitProgram(isolatedGitEnv());

/** A repository with a change not committed, and the log that each git of `gitIn` writes its own path to. */
function changed(): { repo: FixtureRepo; log: string; gitIn: (dir: string) => string; ran: () => string[] } {
  const repo = createFixtureRepo({ "a.txt": "a\n" });
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "a.txt"), "b\n");
  const log = join(dirname(repo.dir), "log");
  const gitIn = (dir: string): string => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "git");
    writeFileSync(path, `#!/bin/sh\necho "$0" >> ${shellQuote(log)}\nexec ${shellQuote(REAL)} "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const ran = (): string[] => (existsSync(log) ? [...new Set(readFileSync(log, "utf8").trim().split("\n"))] : []);
  return { repo, log, gitIn, ran };
}

/** What a run asks git in its worktree at `cwd`: the version check, the driver's own calls, the check's, pharn-guard's. */
async function judge(env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  expect(gitVersionProblem(env)).toBeNull();
  const git = createGit(env);
  const base = git.head(cwd);
  expect(git.isClean(cwd)).toBe(false);
  const tree = git.tree(cwd);
  await git.commitAll(cwd, "change");
  expect(git.changedPaths(cwd, base, "HEAD", [":(top)"])).toContain("a.txt");
  const own = makeGitDir(env, cwd, git.commonDir(cwd));
  try {
    // As pharn-guard starts it: by its name.
    const read = (...args: string[]): string => execFileSync("git", args, { cwd, env: own.env, encoding: "utf8" });
    expect(read("rev-parse", "HEAD^{tree}").trim()).toBe(tree);
    expect(read("diff", "--name-only", `${base}...HEAD`)).toContain("a.txt");
  } finally {
    own.remove();
  }
}

describe("a git in the run's worktree is not run", () => {
  test.each([
    ["a relative entry", "bin", "bin"],
    ["the entry pnpm exec puts first", "./node_modules/.bin", "node_modules/.bin"],
    ["the working directory by its name", ".", ""],
    ["an empty entry", "", ""],
  ])("through %s of the PATH", async (_name, entry, dir) => {
    const { repo, gitIn, ran } = changed();
    gitIn(join(repo.dir, dir));
    const env = { ...repo.env, PATH: `${entry}:${repo.env.PATH}` };
    // The fixture holds: a git started by its name there is the planted one.
    execFileSync("git", ["--version"], { cwd: repo.dir, env });
    expect(ran()).toHaveLength(1);
    writeFileSync(join(dirname(repo.dir), "log"), "\n");

    await judge(env, repo.dir);
    expect(ran()).toEqual([""]);
  });

  test("through an absolute entry, or a symbolic link to the entry or to the git, that leads into a run's worktree", async () => {
    const { repo, gitIn, ran } = changed();
    const worktree = join(repo.stateHome, newRunId());
    repo.git("worktree", "add", "--quiet", "--detach", worktree);
    writeFileSync(join(worktree, "a.txt"), "b\n");
    const planted = gitIn(join(worktree, "bin"));
    const link = join(repo.stateHome, "link");
    symlinkSync(join(worktree, "bin"), link);
    // Read as text, `inner/../bin` is a directory that is not there: the system follows `inner` first.
    mkdirSync(join(worktree, "deep"));
    symlinkSync(join(worktree, "deep"), join(repo.stateHome, "inner"));
    const dots = `${repo.stateHome}/inner/../bin`;
    const linked = join(repo.stateHome, "linked");
    mkdirSync(linked);
    symlinkSync(planted, join(linked, "git"));

    await judge({ ...repo.env, PATH: [join(worktree, "bin"), link, dots, linked, repo.env.PATH].join(":") }, worktree);
    expect(ran()).toEqual([]);
  });
});

test("a directory of the PATH named through a symbolic link and `..` is the one the system finds", () => {
  const { repo, gitIn } = changed();
  gitIn(join(repo.stateHome, "releases/bin"));
  mkdirSync(join(repo.stateHome, "releases/5"));
  symlinkSync(join(repo.stateHome, "releases/5"), join(repo.stateHome, "current"));
  const entry = `${repo.stateHome}/current/../bin`;
  expect(gitProgram({ PATH: entry })).toBe(`${entry}/git`);
});

// The check's own git comes first on the PATH the check runs with: a wrapper must not be led back to it.
test("a git that is a wrapper, which starts the next git of the PATH, judges the run", async () => {
  const { repo, log, ran } = changed();
  const bin = join(repo.stateHome, "wrapper");
  mkdirSync(bin);
  // It leaves its own directory out, as the shim of a version manager does. A tenth call in a row ends a loop.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nDEPTH=$((\${DEPTH:-0} + 1))\nexport DEPTH\n[ "$DEPTH" -lt 10 ] || exit 9\necho "$0" >> ${shellQuote(log)}\n` +
      `PATH="$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF ${shellQuote(bin)} | paste -sd ':' -)"\nexec git "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);

  await judge({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` }, repo.dir);
  expect(ran()).toEqual([join(bin, "git")]);
});

// git starts a filter by its name: without the relative entry it finds none, and goes on unless the filter is required. The
// driver has a file the turn changed cleaned with it required (CORE-1546).
test("a clean filter only a relative entry leads to is not run, and nothing is committed, required or not", async () => {
  const { repo } = changed();
  mkdirSync(join(repo.dir, "bin"));
  writeFileSync(join(repo.dir, "bin/upper-case"), "#!/bin/sh\ntr a-z A-Z\n", { mode: 0o755 });
  writeFileSync(join(repo.dir, ".gitattributes"), "*.txt filter=upper\n");
  repo.git("config", "filter.upper.clean", "upper-case");
  const git = createGit({ ...repo.env, PATH: `bin:${repo.env.PATH}` });
  const head = git.head(repo.dir);
  await expect(git.commitAll(repo.dir, "change")).rejects.toThrow("a.txt: clean filter 'upper' failed");

  repo.git("config", "filter.upper.required", "true");
  writeFileSync(join(repo.dir, "a.txt"), "c\n");
  await expect(git.commitAll(repo.dir, "change")).rejects.toThrow("a.txt: clean filter 'upper' failed");
  expect(git.head(repo.dir)).toBe(head);
});

test("a git put in an earlier directory of the PATH once the version is read is not run, by pharn-guard either", async () => {
  const { repo, gitIn, ran } = changed();
  // A path the check's own git must quote.
  const first = gitIn(join(repo.stateHome, "it's the first"));
  const earlier = join(repo.stateHome, "earlier");
  const env = { ...repo.env, PATH: [earlier, dirname(first), repo.env.PATH].join(":") };
  expect(gitVersionProblem(env)).toBeNull();
  gitIn(earlier);

  await judge(env, repo.dir);
  expect(ran()).toEqual([first]);
});

// The git a run's state keeps (CORE-1356): `resume` and `answer` are new processes, which look git up again.
describe("the git a run's state names", () => {
  test("is the git that judges the run, by the path it was found at; none without a PATH", () => {
    const { repo, gitIn } = changed();
    const first = gitIn(join(repo.stateHome, "first"));
    const env = { ...repo.env, PATH: [dirname(first), repo.env.PATH].join(":") };
    expect(judgingGit(env)).toBe(first);
    expect(judgingGit(env)).toBe(gitProgram(env));
    expect(judgingGit({ ...repo.env, PATH: "bin" })).toBeNull();
    const { PATH: _, ...pathless } = repo.env;
    expect(judgingGit(pathless)).toBeNull();
  });

  test("judges the run, pharn-guard's calls too, when a later process finds another first; put back, the PATH's git is found again", async () => {
    const { repo, gitIn, ran } = changed();
    const first = gitIn(join(repo.stateHome, "first"));
    const earlier = join(repo.stateHome, "earlier");
    const planted = gitIn(earlier);
    // A process finds git once for each PATH: the same directories by another name stand for a later process.
    const later = { ...repo.env, PATH: [earlier, `${dirname(first)}/`, repo.env.PATH].join(":") };
    const restore = useRecordedGit(later, first);

    await judge(later, repo.dir);
    expect(ran()).toEqual([first]);
    restore();
    expect(gitProgram(later)).toBe(planted);
  });

  test("does nothing when it names no git", () => {
    const { repo, gitIn } = changed();
    const planted = gitIn(join(repo.stateHome, "planted"));
    const env = { ...repo.env, PATH: [dirname(planted), repo.env.PATH].join(":") };
    const restore = useRecordedGit(env, null);
    expect(gitProgram(env)).toBe(planted);
    restore();
  });

  test("judges the run in a process with no PATH too, pharn-guard's calls included; put back, the system's own git is found again", async () => {
    const { repo, gitIn, ran } = changed();
    const first = gitIn(join(repo.stateHome, "first"));
    const { PATH: _, ...pathless } = repo.env;
    expect(recordedGitProblem(first, pathless)).toBeNull();
    const restore = useRecordedGit(pathless, first);
    try {
      expect(gitProgram(pathless)).toBe(first);
      await judge(pathless, repo.dir);
      expect(ran()).toEqual([first]);
    } finally {
      restore();
    }
    expect(gitProgram(pathless)).toBe("git");
  });

  /** Each git a state can name, made in `home`; null when it names none. */
  const NAMED: [string, (home: string) => string | null, RegExp | null][] = [
    ["a program", (home) => program(join(home, "bin")), null],
    // As Homebrew's git is: a link whose target moves on each update.
    ["a link to a program", (home) => link(program(join(home, "Cellar/2.47/bin")), join(home, "bin")), null],
    ["a git that is gone", (home) => join(home, "gone/git"), /is no longer a program this user can run$/],
    ["a directory", (home) => directory(join(home, "bin/git")), /is no longer a program this user can run$/],
    ["a file this user cannot run", (home) => notRunnable(join(home, "bin")), /is no longer a program/],
    ["a program in a run's worktree", (home) => program(join(home, newRunId(), "bin")), /is in a run's worktree$/],
    [
      "a link to a program in a run's worktree",
      (home) => link(program(join(home, newRunId(), "bin")), join(home, "bin")),
      /is in a run's worktree$/,
    ],
    ["no git, for a process with a PATH", () => null, /^it started with no PATH, and its state names no git$/],
  ];

  test.each(NAMED)("%s", (_name, make, problem) => {
    const { repo } = changed();
    const git = make(repo.stateHome);
    const said = recordedGitProblem(git, repo.env);
    if (problem === null) expect(said).toBeNull();
    else expect(said).toMatch(problem);
    if (git !== null && problem !== null) expect(said).toContain(`the git it started with, ${JSON.stringify(git)}, `);
  });

  test("no git, for a process with no PATH, as the run had none", () => {
    const { PATH: _, ...pathless } = isolatedGitEnv();
    expect(recordedGitProblem(null, pathless)).toBeNull();
  });
});

test.each([
  ["at 2.36.0", "echo 'git version 2.36.0'", null],
  [
    "older than 2.36.0",
    "echo 'git version 2.35.9'",
    "git 2.35.9 is older than 2.36.0, the oldest git this pharn-loop runs",
  ],
  ["whose version cannot be read", "echo; exit 1", `cannot read git's version: "git --version" exited 1`],
])("the version of the git a run's state names: a git %s, read with a PATH and with none", (_name, body, problem) => {
  const { repo } = changed();
  const git = join(repo.stateHome, "versioned", "git");
  mkdirSync(dirname(git), { recursive: true });
  writeFileSync(git, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const { PATH: _, ...pathless } = repo.env;
  for (const env of [repo.env, pathless]) {
    const before = gitProgram(env);
    expect(recordedGitVersionProblem(git, env)).toBe(problem);
    expect(gitProgram(env)).toBe(before);
  }
});

test("the version of the system's own git is read for a run that names none, in a process with no PATH", () => {
  const { repo } = changed();
  const { PATH: _, ...pathless } = repo.env;
  expect(recordedGitVersionProblem(null, pathless)).toBeNull();
  // An old git in the system's place: a test cannot change what is in /usr/bin.
  const old = join(repo.stateHome, "old", "git");
  mkdirSync(dirname(old));
  writeFileSync(old, "#!/bin/sh\necho 'git version 2.35.9'\n", { mode: 0o755 });
  const restore = useRecordedGit(pathless, old);
  try {
    expect(recordedGitVersionProblem(null, pathless)).toBe(
      "git 2.35.9 is older than 2.36.0, the oldest git this pharn-loop runs",
    );
  } finally {
    restore();
  }
});

/** A program `git` in `dir`, made here. */
function program(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git"), "#!/bin/sh\n", { mode: 0o755 });
  return join(dir, "git");
}

/** A file `git` in `dir` that no one may run, made here. */
function notRunnable(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git"), "#!/bin/sh\n", { mode: 0o644 });
  return join(dir, "git");
}

/** A directory at `path`, made here. */
function directory(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

/** A program `name` in `dir`, made here. */
function programNamed(name: string, dir: string): string {
  writeFileSync(join(directory(dir), name), "#!/bin/sh\n", { mode: 0o755 });
  return join(dir, name);
}

/** A symbolic link `git` in `dir` to `target`, made here. */
function link(target: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  symlinkSync(target, join(dir, "git"));
  return join(dir, "git");
}

// pharn-guard starts git by its name: a PATH that does not lead to the check's own git leads to the next one.
describe("the check's git directory is not made, and nothing is left, when its git would be passed over", () => {
  /** An environment, and the temporary directory `name`, made and set for this test. */
  function inTemp(name: string): { repo: FixtureRepo; temp: string } {
    const { repo } = changed();
    const temp = join(repo.stateHome, name);
    mkdirSync(temp, { recursive: true });
    vi.stubEnv("TMPDIR", temp);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    return { repo, temp };
  }
  const refusal = /^pharn-guard would not run the git at ".*": the temporary directory is mounted noexec, /;

  test.each([
    ["a colon in its path", "a:b"],
    ["a path in a run's worktree", newRunId()],
  ])("a temporary directory with %s", (_name, dir) => {
    const { repo, temp } = inTemp(dir);
    expect(() => makeGitDir(repo.env, repo.dir, join(repo.dir, ".git"))).toThrow(refusal);
    expect(readdirSync(temp)).toEqual([]);
  });

  test("a temporary directory mounted noexec", () => {
    const { repo, temp } = inTemp("temp");
    makeGitDir(repo.env, repo.dir, join(repo.dir, ".git")).remove();
    mounted.noexec = temp;
    onTestFinished(() => {
      mounted.noexec = null;
    });
    expect(() => makeGitDir(repo.env, repo.dir, join(repo.dir, ".git"))).toThrow(refusal);
    expect(readdirSync(temp)).toEqual([]);
  });
});

test("without a PATH, git is the one in the system's own directories", async () => {
  const { repo } = changed();
  const { PATH: _, ...env } = repo.env;
  await judge(env, repo.dir);
});

const NO_GIT = "cannot find git: no directory of the PATH holds it, and a relative or an empty entry is not searched";

test.each(["bin", "", "/no/such/directory"])("a PATH of %j holds no git the driver runs", (path) => {
  expect(gitVersionProblem({ ...isolatedGitEnv(), PATH: path })).toBe(NO_GIT);
});

test("run says so when only a relative entry of the PATH leads to a git", async () => {
  const { repo, gitIn, ran } = changed();
  gitIn(join(repo.dir, "bin"));
  const result = await runCli(["run", "a task", "--agent-command", "true"], repo, { ...repo.env, PATH: "bin" });
  expect(result).toMatchObject({ stdout: "", stderr: `pharn-loop: ${NO_GIT}\n` });
  expect(result.code).not.toBe(0);
  expect(ran()).toEqual([]);
});

// The first four run the git a run's state names, so they read the state before they start any (CORE-1366). The last two
// need none (CORE-1536).
const ID = newRunId();
const NO_RUN = `pharn-loop: no run ${ID} in this repository\n`;
test.each([
  ["resume", ["resume", ID], { stdout: "", stderr: NO_RUN }],
  ["answer", ["answer", ID, "yes"], { stdout: "", stderr: NO_RUN }],
  ["status", ["status", ID], { stdout: "", stderr: NO_RUN }],
  ["clean", ["clean"], { stdout: "removed 0 runs; kept 0\n", stderr: "" }],
  ["host", ["host", "status"], { stdout: expect.stringContaining("host execution: not accepted: "), stderr: "" }],
  ["init", ["init", "--agent", "codex", "--check"], { stdout: expect.stringContaining("missing "), stderr: "" }],
])(
  "%s finds the repository and what it needs of it with no git started, one on the PATH, a relative entry or none",
  async (_name, argv, said) => {
    const { repo, gitIn, ran } = changed();
    const planted = dirname(gitIn(join(repo.stateHome, "planted")));
    gitIn(join(repo.dir, "bin"));
    for (const PATH of [`${planted}:${repo.env.PATH}`, "bin", "/no/such/directory"]) {
      expect(await runCli(argv, repo, { ...repo.env, PATH })).toMatchObject(said);
    }
    expect(ran()).toEqual([]);
  },
);

// A git in the repository is one an agent turn can have written there, as the checkout's node_modules/.bin holds, which
// npx puts first (CORE-1536).
describe("a git in the repository", () => {
  /** What is said of the git at `git`, reached through `through`: the directory's other programs are not found either. */
  const passedOver = (git: string, through: string): string =>
    `the git at "${git}" on the PATH is passed over: it is reached through ${through}, where an agent turn can write. ` +
    "A run's git and pharn-guard then find no other program in that directory of the PATH either, such as a filter's " +
    "or python3";

  /**
   * Leaves the run ID in `repo`, stopped, whose own git is `git`. Called before a git is planted: `pnpm exec` puts a
   * relative node_modules/.bin on the PATH the fixture's own git is found on.
   */
  function runWith(repo: FixtureRepo, git: string, overrides: Partial<RunState> = {}): void {
    mkdirSync(join(repo.dir, ".git/pharn-loop/runs", ID), { recursive: true });
    writeRunState(
      repo,
      sampleState({
        id: ID,
        base: repo.git("rev-parse", "HEAD").trim(),
        root: join(repo.stateHome, ID),
        git,
        driverPid: 2 ** 30, // no process has this id
        phase: "stopped",
        stop: { stop: "cap", cause: "iteration-cap", step: "check (iteration 1)" },
        ...overrides,
      }),
    );
  }
  /** The same, whose own git is gone. */
  const runWithNoGit = (repo: FixtureRepo): void => runWith(repo, join(repo.stateHome, "gone/git"));
  /** The same, which waits for an answer. */
  const ASKED: Partial<RunState> = {
    gateSandbox: null,
    steps: [sampleStep({ kind: "build", iteration: 1, questions: ["Which?"] })],
    stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
  };
  const RUN = ["run", "a task", "--agent-command", "true", "--gate", "false"];
  /** What each command that reaches a git, or once did, says when the planted one is passed over. */
  const COMMANDS: [string, string[], { said: string | RegExp; names: boolean }][] = [
    // The gate is red on the base: the run is made and judged, and no agent turn starts.
    ["run", RUN, { said: /blocked-at-entry/, names: true }],
    ["init", ["init", "--agent", "codex", "--check"], { said: /^missing /, names: false }],
    ["host accept", ["host", "accept"], { said: /^accepted: /, names: false }],
    ["host revoke", ["host", "revoke"], { said: /^no acceptance is recorded /, names: false }],
    ["host status", ["host", "status"], { said: /host execution: not accepted/, names: false }],
    ["status, for a run whose git is gone", ["status", ID], { said: `run ${ID}\n`, names: true }],
    ["clean, for a run whose git is gone", ["clean", ID], { said: `removed the state of run ${ID}`, names: true }],
  ];

  test.each(COMMANDS)("no command starts one planted in the checkout: %s", async (_name, argv, { said, names }) => {
    const { repo, gitIn, ran } = changed();
    runWithNoGit(repo);
    const planted = gitIn(join(repo.dir, "node_modules/.bin"));
    const result = await runCli(argv, repo, { ...repo.env, PATH: `${dirname(planted)}:${repo.env.PATH}` });
    expect(ran()).toEqual([]);
    expect(result.stdout, result.stderr).toMatch(said);
    const line = `pharn-loop: ${passedOver(planted, `this checkout ${repo.dir}`)}\n`;
    expect(result.stderr.startsWith("pharn-loop: the git at ")).toBe(names);
    if (names) expect(result.stderr).toContain(line);
  });

  /** Each way an entry of the PATH leads to a git in the repository: the entry, and where the command runs. */
  type Form = (repo: FixtureRepo, linked: string) => { entry: string; cwd: string; through: string };
  const FORMS: [string, Form][] = [
    [
      "the checkout's node_modules/.bin",
      (repo) => ({
        entry: dirname(program(join(repo.dir, "node_modules/.bin"))),
        cwd: repo.dir,
        through: `this checkout ${repo.dir}`,
      }),
    ],
    [
      "a linked worktree",
      (repo, linked) => ({
        entry: dirname(program(join(linked, "bin"))),
        cwd: repo.dir,
        through: `the worktree ${linked}`,
      }),
    ],
    [
      "the main worktree, from a linked one",
      (repo, linked) => ({
        entry: dirname(program(join(repo.dir, "bin"))),
        cwd: linked,
        through: `the main worktree ${repo.dir}`,
      }),
    ],
    [
      "the git directory",
      (repo) => ({
        entry: dirname(program(join(repo.dir, ".git/bin"))),
        cwd: repo.dir,
        through: `the git directory ${join(repo.dir, ".git")}`,
      }),
    ],
    [
      "an entry outside it that links there",
      (repo) => {
        program(join(repo.dir, "bin"));
        symlinkSync(join(repo.dir, "bin"), join(repo.stateHome, "link"));
        return { entry: join(repo.stateHome, "link"), cwd: repo.dir, through: `this checkout ${repo.dir}` };
      },
    ],
    [
      "a git outside it that links there",
      (repo) => ({
        entry: dirname(link(program(join(repo.dir, "bin")), join(repo.stateHome, "out"))),
        cwd: repo.dir,
        through: `this checkout ${repo.dir}`,
      }),
    ],
    [
      "an entry in it that links out",
      (repo) => {
        program(join(repo.stateHome, "store/bin"));
        symlinkSync(join(repo.stateHome, "store"), join(repo.dir, "env"));
        return { entry: join(repo.dir, "env/bin"), cwd: repo.dir, through: `this checkout ${repo.dir}` };
      },
    ],
  ];

  test.each(FORMS)("is passed over, and the next git of the PATH is found: %s", (_name, make) => {
    const { repo } = changed();
    const linked = join(repo.stateHome, "linked");
    repo.git("worktree", "add", "--quiet", "--detach", linked);
    const { entry, cwd, through } = make(repo, linked);
    const next = program(join(repo.stateHome, "next"));
    const env = { ...repo.env, PATH: `${entry}:${dirname(next)}` };
    // The fixture holds: this git is the first one of the PATH.
    expect(gitProgram(env)).toBe(`${entry}/git`);
    expect(passOverRepository(env, placesOf(findRepository(cwd, env)))).toBe(passedOver(`${entry}/git`, through));
    expect(gitProgram(env)).toBe(next);
    expect(judgingGit(env)).toBe(next);
  });

  /** Makes `dir` a git directory as git finds one, with no commit. */
  function emptyGitDirectory(dir: string): void {
    for (const name of ["objects", "refs"]) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  }

  /** Where a command runs whose repository, as its files say, is not the checkout around it, or does not name it. */
  const BELOW: [string, (repo: FixtureRepo) => string, says?: string][] = [
    [
      "a subdirectory with an empty git directory of its own",
      (repo) => {
        emptyGitDirectory(join(repo.dir, "src/.git"));
        return join(repo.dir, "src");
      },
    ],
    [
      "a linked worktree in the checkout whose commondir names another git directory",
      (repo) => {
        repo.git("worktree", "add", "--quiet", "--detach", ".trees/x");
        emptyGitDirectory(join(repo.dir, ".git/other"));
        writeFileSync(join(repo.dir, ".git/worktrees/x/commondir"), "../../other\n");
        return join(repo.dir, ".trees/x");
      },
      // Its files are not as git writes them, so no command goes on there (CORE-1608).
      '/.git/worktrees/x" is not as git makes the git directory of a linked worktree, ',
    ],
    [
      "a linked worktree in a checkout whose git directory is kept elsewhere",
      (repo) => {
        repo.git("init", "--quiet", `--separate-git-dir=${join(repo.stateHome, "apart")}`);
        repo.git("worktree", "add", "--quiet", "--detach", ".trees/x");
        return join(repo.dir, ".trees/x");
      },
    ],
    [
      "a submodule",
      (repo) => {
        const lib = createFixtureRepo();
        onTestFinished(lib.cleanup);
        repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
        return join(repo.dir, "lib");
      },
    ],
  ];

  test.each(BELOW)(
    "one in a checkout above the directory a command runs in is passed over: %s",
    async (_name, make, says = "pharn-loop: no run in this repository\n") => {
      const { repo, gitIn, ran } = changed();
      const dir = make(repo);
      const planted = gitIn(join(repo.dir, "node_modules/.bin"));
      const result = await runCli(
        ["status"],
        { ...repo, dir },
        { ...repo.env, PATH: `${dirname(planted)}:${repo.env.PATH}` },
      );
      const through = `a checkout above this directory, ${repo.dir}`;
      expect(result).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
      const [first, ...then] = result.stderr.split(/(?<=\n)/);
      expect(first).toBe(`pharn-loop: ${passedOver(planted, through)}\n`);
      expect(then).toEqual([expect.stringContaining(says)]);
      expect(ran()).toEqual([]);
    },
  );

  test("a git of a home that is itself a repository is used, in a project below it", async () => {
    const { repo, gitIn } = changed();
    const top = dirname(repo.dir);
    emptyGitDirectory(join(top, ".git"));
    const alias = join(repo.stateHome, "alias");
    symlinkSync(top, alias);
    const env = { ...repo.env, PATH: `${dirname(gitIn(join(top, ".local/bin")))}:${repo.env.PATH}` };
    const none = "pharn-loop: no run in this repository\n";
    // The home by its name, through a link, and a directory below it: the repository holds each.
    for (const home of [top, alias, repo.home]) {
      expect((await runCli(["status"], { ...repo, home }, env)).stderr).toBe(none);
    }
    // The control: with the account's home elsewhere, it is a repository around the project like any other.
    expect((await runCli(["status"], { ...repo, home: "/" }, env)).stderr).toBe(
      `pharn-loop: ${passedOver(`${top}/.local/bin/git`, `a checkout above this directory, ${top}`)}\n${none}`,
    );
  });

  test("a git outside the repository is not passed over, with a worktree of it gone or behind a file", () => {
    const { repo } = changed();
    for (const name of ["gone/linked", "file/linked"]) {
      repo.git("worktree", "add", "--quiet", "--detach", join(repo.stateHome, name));
      rmSync(dirname(join(repo.stateHome, name)), { recursive: true });
    }
    writeFileSync(join(repo.stateHome, "file"), "");
    const next = program(join(repo.stateHome, "next"));
    const env = { ...repo.env, PATH: dirname(next) };
    expect(passOverRepository(env, placesOf(findRepository(repo.dir, env)))).toBeNull();
    expect(gitProgram(env)).toBe(next);
  });

  test("the entry that holds it is left out of the judge's PATH, and an entry of the checkout with no git stays", () => {
    const { repo } = changed();
    const planted = dirname(program(join(repo.dir, "node_modules/.bin")));
    const venv = directory(join(repo.dir, ".venv/bin"));
    const next = dirname(program(join(repo.stateHome, "next")));
    const env = { ...repo.env, PATH: [planted, venv, next].join(":") };
    passOverRepository(env, placesOf(findRepository(repo.dir, env)));
    expect(judgeEnv(env).PATH).toBe([venv, next].join(":"));
    // The git a run's state names, put in place after, does not bring the entry back.
    const restore = useRecordedGit(env, REAL);
    expect(judgeEnv(env).PATH).toBe([venv, next].join(":"));
    restore();
  });

  // pharn-guard starts a python3 by its name, and git a filter's program (CORE-1599).
  test("a node_modules/.bin of the repository with no git in it is left out of the judge's PATH too, and nothing says so", () => {
    const { repo } = changed();
    const local = join(repo.dir, "node_modules/.bin");
    programNamed("python3", local);
    const venv = directory(join(repo.dir, ".venv/bin"));
    const next = dirname(program(join(repo.stateHome, "next")));
    const absent = join(repo.dir, "packages/a/node_modules/.bin");
    const outside = directory(join(repo.stateHome, "global/node_modules/.bin"));
    const env = { ...repo.env, PATH: [local, absent, outside, venv, next].join(":") };
    expect(passOverRepository(env, placesOf(findRepository(repo.dir, env)))).toBeNull();
    expect(judgeEnv(env).PATH).toBe([outside, venv, next].join(":"));
    const restore = useRecordedGit(env, REAL);
    expect(judgeEnv(env).PATH).toBe([outside, venv, next].join(":"));
    restore();
  });

  describe("the PATH of a run's commands", () => {
    /** The PATH a step in the worktree /run gets when `entries` are the person's, for a command that runs in `cwd`. */
    const stepPath = (repo: FixtureRepo, cwd: string, entries: string[]): string[] | undefined => {
      const env = { ...repo.env, PATH: entries.join(":") };
      passOverRepository(env, { ...placesOf(findRepository(cwd, env)), above: checkoutsAbove(cwd, null) });
      return stepEnv(env, "/run").PATH?.split(":");
    };

    test("ends with each node_modules/.bin of the repository, and has the worktree's own in its place", () => {
      const { repo } = changed();
      const local = directory(join(repo.dir, "node_modules/.bin"));
      const inPackage = join(repo.dir, "packages/a/node_modules/.bin/");
      const alias = join(repo.stateHome, "alias");
      symlinkSync(repo.dir, alias);
      const venv = directory(join(repo.dir, ".venv/bin"));
      const outside = directory(join(repo.stateHome, "node_modules/.bin"));
      const relative = "./node_modules/.bin";
      expect(
        stepPath(repo, repo.dir, [relative, inPackage, local, `${alias}/node_modules/.bin`, venv, outside, "/usr/bin"]),
      ).toEqual([
        relative,
        "/run/packages/a/node_modules/.bin",
        "/run/node_modules/.bin",
        "/run/node_modules/.bin",
        venv,
        outside,
        "/usr/bin",
        inPackage,
        local,
        `${alias}/node_modules/.bin`,
      ]);
    });

    test("ends with one that a link in the repository leads out of it, or that a link outside leads into it", () => {
      const { repo } = changed();
      directory(join(repo.stateHome, "store/.bin"));
      symlinkSync(join(repo.stateHome, "store"), join(repo.dir, "node_modules"));
      directory(join(repo.dir, "tools/.bin"));
      directory(join(repo.stateHome, "other"));
      symlinkSync(join(repo.dir, "tools"), join(repo.stateHome, "other/node_modules"));
      const local = join(repo.dir, "node_modules/.bin");
      const other = join(repo.stateHome, "other/node_modules/.bin");
      expect(stepPath(repo, repo.dir, [local, other, "/usr/bin"])).toEqual([
        "/run/node_modules/.bin",
        "/usr/bin",
        local,
        other,
      ]);
    });

    test("ends with one of another worktree, or of a checkout above, with nothing in its place", () => {
      const { repo } = changed();
      const linked = join(repo.dir, ".trees/x");
      repo.git("worktree", "add", "--quiet", "--detach", linked);
      const main = directory(join(repo.dir, "node_modules/.bin"));
      const own = directory(join(linked, "node_modules/.bin"));
      expect(stepPath(repo, linked, [own, main, "/usr/bin"])).toEqual([
        "/run/node_modules/.bin",
        "/usr/bin",
        own,
        main,
      ]);
      const apart = join(repo.dir, "vendor/lib");
      emptyGitDirectory(join(apart, ".git"));
      expect(stepPath(repo, apart, [main, "/usr/bin"])).toEqual(["/usr/bin", main]);
    });

    test("ends with that of each directory above the checkout, which npx names too, with nothing in its place", () => {
      const { repo } = changed();
      const local = join(repo.dir, "node_modules/.bin");
      const above = [dirname(repo.dir), dirname(dirname(repo.dir)), "/"].map((dir) => join(dir, "node_modules/.bin"));
      expect(stepPath(repo, repo.dir, [local, ...above, "/usr/bin"])).toEqual([
        "/run/node_modules/.bin",
        "/usr/bin",
        local,
        ...above,
      ]);
      const env = { ...repo.env, PATH: [local, ...above, "/usr/bin"].join(":") };
      expect(judgeEnv(env).PATH).toBe("/usr/bin");
    });

    test("ends with one that is written otherwise, or that a link with another name leads to", () => {
      const { repo } = changed();
      const local = directory(join(repo.dir, "node_modules/.bin"));
      const link = join(repo.stateHome, "tools");
      symlinkSync(local, link);
      const entries = [`${repo.dir}/node_modules//.bin`, `${local}/.`, link];
      if (process.platform === "darwin") entries.push(local.replace(/repo\/node_modules/, "REPO/Node_Modules"));
      expect(stepPath(repo, repo.dir, ["/usr/bin", ...entries])).toEqual([
        "/usr/bin",
        ...entries.map(() => "/run/node_modules/.bin"),
        ...entries,
      ]);
    });

    test("is the person's own when it holds none, or when there is none", () => {
      const { repo } = changed();
      const { PATH: _, ...noPath } = repo.env;
      for (const env of [{ ...repo.env, PATH: "/usr/bin:/bin" }, noPath]) {
        passOverRepository(env, placesOf(findRepository(repo.dir, env)));
        expect(stepEnv(env, "/run")).toBe(env);
      }
    });
  });

  test("the PATH of the agent holds no entry that leads into a run's worktree, and ends with the repository's", () => {
    const { repo } = changed();
    const local = join(repo.dir, "node_modules/.bin");
    const worktree = directory(join(repo.stateHome, newRunId(new Date()), "node_modules/.bin"));
    symlinkSync(worktree, join(repo.stateHome, "link"));
    const entries = ["./node_modules/.bin", "", local, worktree, join(repo.stateHome, "link"), "/usr/bin", "/bin"];
    const env = { ...repo.env, PATH: entries.join(":") };
    passOverRepository(env, placesOf(findRepository(repo.dir, env)));
    expect(agentEnv(env).PATH).toBe(`/usr/bin:/bin:${local}`);
    expect(agentEnv({ PATH: "bin:" }).PATH).toBe("/dev/null/no-path");
    expect(agentEnv({})).toEqual({});
  });

  test("another program that pharn-loop finds in a node_modules/.bin above the checkout is passed over too", () => {
    const { repo } = changed();
    const planted = programNamed("bwrap", join(dirname(repo.dir), "node_modules/.bin"));
    const env = { ...repo.env, PATH: dirname(planted) };
    passOverRepository(env, placesOf(findRepository(repo.dir, env)));
    const why = `"${planted}", is reached through a directory above this checkout, where an agent turn can write`;
    expect(findOnPath("bwrap", env)).toEqual({ program: null, passedOver: why });
  });

  test.each<[string, (repo: FixtureRepo) => string]>([
    ["in node_modules/.bin", (repo) => dirname(programNamed("bwrap", join(repo.dir, "node_modules/.bin")))],
    ["in another directory", (repo) => dirname(programNamed("bwrap", join(repo.dir, "tools")))],
    [
      "behind a link outside",
      (repo) => {
        programNamed("bwrap", join(repo.dir, "tools"));
        symlinkSync(join(repo.dir, "tools"), join(repo.stateHome, "link"));
        return join(repo.stateHome, "link");
      },
    ],
  ])("another program that pharn-loop finds there by its name is passed over too: %s", (_name, make) => {
    const { repo } = changed();
    const planted = make(repo);
    const next = programNamed("bwrap", join(repo.stateHome, "next"));
    const env = { ...repo.env, PATH: `${planted}:${dirname(next)}` };
    // The fixture holds: it is the first one of the PATH.
    expect(programOnPath("bwrap", env)).toBe(`${planted}/bwrap`);
    passOverRepository(env, placesOf(findRepository(repo.dir, env)));
    expect(programOnPath("bwrap", env)).toBe(next);

    const alone = { ...repo.env, PATH: planted };
    passOverRepository(alone, placesOf(findRepository(repo.dir, alone)));
    const why = `"${planted}/bwrap", is reached through this checkout ${repo.dir}, where an agent turn can write`;
    expect(findOnPath("bwrap", alone)).toEqual({ program: null, passedOver: why });
    // The gate's sandbox says so, not that there is none.
    expect(findSandbox(alone, "linux")).toEqual({ problem: `the bubblewrap (bwrap) on the PATH, ${why}` });
    expect(findSandbox(env, "linux")).toEqual({ kind: "bwrap", program: next });
  });

  test("a GIT_EXEC_PATH that leads into it is left out, with a PATH and with none, and one outside it stays", () => {
    const { repo } = changed();
    const inside = directory(join(repo.dir, "env/core"));
    const outside = directory(join(repo.stateHome, "core"));
    symlinkSync(inside, join(repo.stateHome, "link"));
    const { PATH: _, ...noPath } = repo.env;
    for (const base of [repo.env, noPath]) {
      const passed = (GIT_EXEC_PATH: string): string | undefined => {
        const env = { ...base, GIT_EXEC_PATH };
        // Nothing is said: the git that judges the run is the same one.
        expect(passOverRepository(env, placesOf(findRepository(repo.dir, env)))).toBeNull();
        return judgeEnv(env).GIT_EXEC_PATH;
      };
      expect(passed(inside)).toBeUndefined();
      expect(passed(`${outside}/../../repo/env/core`)).toBeUndefined();
      expect(passed(join(repo.stateHome, "link"))).toBeUndefined();
      expect(passed(outside)).toBe(outside);
    }
  });

  test("run starts none in a GIT_EXEC_PATH of the checkout, which git starts its own programs from", async () => {
    const { repo, gitIn, ran } = changed();
    const core = directory(join(repo.dir, "env/core"));
    const real = execFileSync(REAL, ["--exec-path"], { encoding: "utf8" }).trim();
    for (const name of readdirSync(real)) if (name !== "git") symlinkSync(join(real, name), join(core, name));
    gitIn(core);
    const result = await runCli(RUN, repo, { ...repo.env, GIT_EXEC_PATH: core });
    expect(result.stdout, result.stderr).toContain("blocked-at-entry");
    expect(ran()).toEqual([]);
  });

  /** A directory outside `repo` whose git is a wrapper: it starts the next git of its PATH. */
  function wrapper(repo: FixtureRepo): string {
    const own = directory(join(repo.stateHome, "wrapper"));
    const others = `PATH="$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF ${shellQuote(own)} | paste -sd ':' -)"`;
    writeFileSync(join(own, "git"), `#!/bin/sh\n${others}\nexec git "$@"\n`, { mode: 0o755 });
    return own;
  }

  test("a git that is a wrapper, which starts the next git of the PATH, does not start one planted there", () => {
    const { repo, gitIn, ran } = changed();
    const own = wrapper(repo);
    const head = repo.git("rev-parse", "HEAD").trim();
    const planted = gitIn(join(repo.dir, "node_modules/.bin"));
    const env = { ...repo.env, PATH: [own, dirname(planted), repo.env.PATH].join(":") };
    passOverRepository(env, placesOf(findRepository(repo.dir, env)));
    expect(gitProgram(env)).toBe(join(own, "git"));
    expect(createGit(env).head(repo.dir)).toBe(head);
    expect(ran()).toEqual([]);
  });

  // The run's own git is asked its version before the run goes on, which is enough to start the next one of the PATH.
  test.each([
    ["resume", ["resume", ID], { stdout: expect.stringContaining("Which?") }],
    ["answer", ["answer", ID, "yes"], { stderr: expect.stringContaining(`cannot answer run ${ID}: its work tree `) }],
  ])("%s starts none planted behind a run's own git that is a wrapper", async (_name, argv, said) => {
    const { repo, gitIn, ran } = changed();
    const own = wrapper(repo);
    runWith(repo, join(own, "git"), ASKED);
    const planted = gitIn(join(repo.dir, "node_modules/.bin"));
    const result = await runCli(argv, repo, { ...repo.env, PATH: [own, dirname(planted), repo.env.PATH].join(":") });
    expect(ran()).toEqual([]);
    expect(result).toMatchObject(said);
    expect(result.stderr).toContain(`the git at "${planted}" on the PATH is passed over: `);
  });

  // `run` records no such git, so a state that names one was most likely written by that git itself.
  test.each([
    ["resume refuses", ["resume", ID], { code: EXIT_STOPPED, stdout: "" }],
    ["answer refuses", ["answer", ID, "yes"], { code: EXIT_STOPPED, stdout: "" }],
    ["status goes on", ["status", ID], { code: EXIT_OK, stdout: expect.stringContaining(`run ${ID}\n`) }],
    [
      "clean goes on",
      ["clean", ID],
      { code: EXIT_OK, stdout: expect.stringContaining(`removed the state of run ${ID}`) },
    ],
  ])("one a run's state names is not started: %s", async (_name, argv, said) => {
    const { repo, gitIn, ran } = changed();
    const planted = join(repo.dir, "node_modules/.bin/git");
    runWith(repo, planted, ASKED);
    gitIn(dirname(planted));
    const result = await runCli(argv, repo, { ...repo.env, PATH: `${dirname(planted)}:${repo.env.PATH}` });
    const where = `is reached through this checkout ${repo.dir}, where an agent turn can write`;
    const first = `pharn-loop: ${passedOver(planted, `this checkout ${repo.dir}`)}\n`;
    const refusal =
      `pharn-loop: cannot ${argv[0]} run ${ID}: the git its state names, "${planted}", ${where}: ` +
      `pharn-loop clean ${ID} removes it\n`;
    expect(result).toEqual({ ...said, stderr: said.code === EXIT_STOPPED ? `${first}${refusal}` : first });
    expect(ran()).toEqual([]);
  });

  // An encryption filter that keeps its program beside the team's own git, in a superproject: the file must not be
  // committed as it is on disk because that git is passed over (CORE-1546).
  test.each([
    ["no git beside it", false, false],
    ["a git beside it, and the filter not required", true, false],
    ["a git beside it, and the filter required", true, true],
  ])(
    "a clean filter's program is found with its directory alone, and the run stops without it: %s",
    async (_name, hasGit, required) => {
      const repo = driverRepo({ ".gitattributes": "*.bin filter=enc\n" });
      onTestFinished(repo.cleanup);
      const mono = directory(join(repo.stateHome, "mono"));
      emptyGitDirectory(join(mono, ".git"));
      const project = join(mono, "pkg");
      repo.git("worktree", "add", "--quiet", "--detach", project);
      const tools = join(mono, "tools/bin");
      if (hasGit) program(tools);
      writeFileSync(join(directory(tools), "enc-clean"), "#!/bin/sh\ntr a-z A-Z\n", { mode: 0o755 });
      repo.git("config", "filter.enc.clean", "enc-clean");
      if (required) repo.git("config", "filter.enc.required", "true");

      const argv = ["run", "a task", "--agent-command", "echo secret > a.bin", "--gate", WRITES_COVERAGE];
      const env = { ...repo.env, PATH: `${tools}:${repo.env.PATH}` };
      const { code, stdout, stderr } = await runCli(argv, { ...repo, dir: project }, env);
      const state = readRunState(repo, printedRunId(stdout));
      const [last] = state.steps.slice(-1);
      if (!hasGit) {
        expect(stderr).not.toContain("is passed over");
        expect(state.stop, stderr).toMatchObject({ stop: "green" });
        expect(repo.git("show", `${last?.commit}:a.bin`)).toBe("SECRET\n");
        return;
      }
      expect(code).toBe(EXIT_STOPPED);
      expect(stderr).toContain(
        `pharn-loop: ${passedOver(`${tools}/git`, `a checkout above this directory, ${mono}`)}\n`,
      );
      expect(state.stop).toMatchObject({ stop: "terminal", cause: "git-error" });
      expect(state.stop?.step).toContain("clean filter 'enc' failed");
      expect(last).toMatchObject({ kind: "build", commit: state.base });
      expect(repo.git("log", "--format=%H", state.branch).trim()).toBe(state.base);
    },
  );

  // A Homebrew tap: the checkouts above a directory are not those of the worktree a run was started in.
  test("a run started in a worktree outside the checkout that holds its git goes on there, and is refused with that advice below it", async () => {
    const { repo, gitIn, ran } = changed();
    const brew = directory(join(repo.stateHome, "brew"));
    emptyGitDirectory(join(brew, ".git"));
    const own = gitIn(join(brew, "bin"));
    const tap = join(brew, "Library/Taps/x/tap");
    repo.git("worktree", "add", "--quiet", "--detach", tap);
    const env = { ...repo.env, PATH: `${dirname(own)}:${repo.env.PATH}` };
    const started = await runCli(RUN, repo, env);
    expect(started.stdout, started.stderr).toContain("blocked-at-entry");
    expect(started.stderr).not.toContain("is passed over");
    expect(ran()).toEqual([own]);
    runWith(repo, own, ASKED);
    expect(await runCli(["resume", ID], repo, env)).toMatchObject({
      stdout: expect.stringContaining("Which?"),
      stderr: "",
    });
    rmSync(join(dirname(repo.dir), "log"));

    const above = `a checkout above this directory, ${brew}`;
    const first = `pharn-loop: ${passedOver(own, above)}\n`;
    const why = `the git its state names, "${own}", is reached through ${above}, where an agent turn can write`;
    for (const argv of [
      ["resume", ID],
      ["answer", ID, "yes"],
    ]) {
      const refusal =
        `pharn-loop: cannot ${argv[0]} run ${ID}: ${why}: if you know that git, go on with the run from a worktree of ` +
        `the repository outside ${brew}, such as the one it was started in; pharn-loop clean ${ID} removes it\n`;
      expect(await runCli(argv, { ...repo, dir: tap }, env)).toEqual({
        code: EXIT_STOPPED,
        stdout: "",
        stderr: `${first}${refusal}`,
      });
    }
    // The run that has not stopped is kept, and it is not said that no resume can go on with it.
    runWith(repo, own, { phase: "entry", stop: null });
    expect(await runCli(["clean", "--dry-run"], { ...repo, dir: tap }, env)).toMatchObject({
      stdout: expect.stringContaining(
        `would keep run ${ID}: it has not stopped and cannot be resumed from this directory: ${why}; ` +
          `pharn-loop clean ${ID} removes it\n`,
      ),
      stderr: first,
    });
    expect(ran()).toEqual([]);
  });

  test("a worktree record that names the directory of a run's own git, as a turn can write one, does not stop the run", async () => {
    const { repo, gitIn, ran } = changed();
    const own = gitIn(join(repo.stateHome, "own"));
    runWith(repo, own, ASKED);
    mkdirSync(join(repo.dir, ".git/worktrees/x"), { recursive: true });
    writeFileSync(join(repo.dir, ".git/worktrees/x/gitdir"), `${dirname(own)}/.git\n`);
    expect(await runCli(["resume", ID], repo)).toMatchObject({ stdout: expect.stringContaining("Which?"), stderr: "" });
    expect(await runCli(["clean", ID], repo)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(ran()).toEqual([own]);
  });

  const NONE_OUTSIDE =
    "cannot find git outside this repository and any checkout above this directory: put the directory of a git an " +
    "agent turn cannot write on the PATH\n";
  test.each([
    ["run", RUN, `pharn-loop: ${NONE_OUTSIDE}`],
    ["clean, for a run whose git is gone", ["clean", ID], `, and ${NONE_OUTSIDE}`],
  ])("%s refuses, says what to do and changes nothing when it is the only one", async (_name, argv, says) => {
    const { repo, gitIn, ran } = changed();
    runWithNoGit(repo);
    const planted = gitIn(join(repo.dir, "node_modules/.bin"));
    const result = await runCli(argv, repo, { ...repo.env, PATH: dirname(planted) });
    expect(result).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    const [first, second, ...rest] = result.stderr.split(/(?<=\n)/);
    expect(first).toContain(`the git at "${planted}" on the PATH is passed over: `);
    expect(second?.endsWith(says), second).toBe(true);
    expect(rest).toEqual([]);
    expect(ran()).toEqual([]);
    expect(readdirSync(join(repo.dir, ".git/pharn-loop/runs"))).toEqual([ID]);
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });
});
