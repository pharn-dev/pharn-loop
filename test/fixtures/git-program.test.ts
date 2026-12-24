// Which git judges a run (CORE-1282): the one the version check read, found once and never in the run's worktree.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import { makeGitDir } from "../../src/gate/git-dir.js";
import {
  createGit,
  gitProgram,
  gitVersionProblem,
  judgingGit,
  recordedGitProblem,
  recordedGitVersionProblem,
  useRecordedGit,
} from "../../src/git.js";
import { runCli } from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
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

test.each([
  ["run", ["run", "a task", "--agent-command", "true"]],
  ["init", ["init", "--agent", "claude-code"]],
])("%s says so when only a relative entry of the PATH leads to a git", async (_name, argv) => {
  const { repo, gitIn, ran } = changed();
  gitIn(join(repo.dir, "bin"));
  const result = await runCli(argv, repo, { ...repo.env, PATH: "bin" });
  expect(result).toMatchObject({ stdout: "", stderr: `pharn-loop: ${NO_GIT}\n` });
  expect(result.code).not.toBe(0);
  expect(ran()).toEqual([]);
});

// They run the git a run's state names, so they read the state before they start any (CORE-1366).
const ID = newRunId();
const NO_RUN = `pharn-loop: no run ${ID} in this repository\n`;
test.each([
  ["resume", ["resume", ID], { stdout: "", stderr: NO_RUN }],
  ["answer", ["answer", ID, "yes"], { stdout: "", stderr: NO_RUN }],
  ["status", ["status", ID], { stdout: "", stderr: NO_RUN }],
  ["clean", ["clean"], { stdout: "removed 0 runs; kept 0\n", stderr: "" }],
])(
  "%s finds the repository and its runs with no git started, one on the PATH, a relative entry or none",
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
