// Where a repository is, found from its files with no git started (CORE-1366): the same place git itself names.
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { findRepository } from "../../src/repository.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** Where a command runs, and the variables of git's it runs with. */
interface Place {
  cwd: string;
  set?: NodeJS.ProcessEnv;
}

/** A repository with a file in a subdirectory, and the directory around it, which no repository is above. */
function newRepo(): { repo: FixtureRepo; top: string } {
  const repo = createFixtureRepo({ "src/deep/index.js": "export {};\n" });
  onTestFinished(repo.cleanup);
  return { repo, top: dirname(repo.dir) };
}

/** `repo.env` with `set`, for a lookup that stops below the directory the fixture is made in. */
function envOf(repo: FixtureRepo, set: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...repo.env, GIT_CEILING_DIRECTORIES: dirname(dirname(repo.dir)), ...set };
}

/** What git itself says of `place`; throws when git refuses it. */
function saidByGit(repo: FixtureRepo, { cwd, set }: Place): { root: string; commonDir: string } {
  const ask = (what: string): string =>
    execFileSync("git", ["rev-parse", what], { cwd, env: envOf(repo, set), encoding: "utf8", stdio: "pipe" }).trim();
  return { root: ask("--show-toplevel"), commonDir: resolve(cwd, ask("--git-common-dir")) };
}

/** Adds the submodule `lib` to `repo`, checked out. */
function withSubmodule(repo: FixtureRepo): string {
  const lib = createFixtureRepo();
  onTestFinished(lib.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  return join(repo.dir, "lib");
}

const FOUND: [string, (repo: FixtureRepo, top: string) => Place][] = [
  ["the top of the checkout", (repo) => ({ cwd: repo.dir })],
  ["a subdirectory", (repo) => ({ cwd: join(repo.dir, "src/deep") })],
  [
    "a linked worktree",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      return { cwd: join(top, "linked/src") };
    },
  ],
  [
    "a linked worktree whose .git file is relative",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      writeFileSync(join(top, "linked/.git"), "gitdir: ../repo/.git/worktrees/linked\n");
      return { cwd: join(top, "linked") };
    },
  ],
  [
    "a worktree of a bare repository",
    (repo, top) => {
      repo.git("clone", "--quiet", "--bare", repo.dir, join(top, "bare.git"));
      repo.git("-C", join(top, "bare.git"), "worktree", "add", "--quiet", "--detach", join(top, "linked"));
      return { cwd: join(top, "linked") };
    },
  ],
  ["a submodule", (repo) => ({ cwd: withSubmodule(repo) })],
  [
    "a checkout whose git directory is elsewhere",
    (repo, top) => {
      repo.git("init", "--quiet", `--separate-git-dir=${join(top, "apart")}`, join(top, "separate"));
      return { cwd: join(top, "separate") };
    },
  ],
  [
    "a checkout whose .git is a symbolic link",
    (repo, top) => {
      mkdirSync(join(top, "other"));
      symlinkSync(join(repo.dir, ".git"), join(top, "other/.git"));
      return { cwd: join(top, "other") };
    },
  ],
  [
    "a repository with no commit",
    (repo, top) => {
      repo.git("init", "--quiet", join(top, "unborn"));
      return { cwd: join(top, "unborn") };
    },
  ],
  [
    "a directory whose own .git is an empty directory, which is passed over",
    (repo) => {
      mkdirSync(join(repo.dir, "src/.git"));
      return { cwd: join(repo.dir, "src") };
    },
  ],
  ["GIT_DIR", (repo, top) => ({ cwd: top, set: { GIT_DIR: join(repo.dir, ".git") } })],
  ["a relative GIT_DIR", (repo) => ({ cwd: join(repo.dir, "src"), set: { GIT_DIR: "../.git" } })],
  [
    "a GIT_DIR that names a .git file",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      return { cwd: join(top, "linked"), set: { GIT_DIR: ".git" } };
    },
  ],
  [
    "GIT_DIR and a relative GIT_WORK_TREE",
    (repo) => ({ cwd: join(repo.dir, "src"), set: { GIT_DIR: join(repo.dir, ".git"), GIT_WORK_TREE: ".." } }),
  ],
  ["GIT_WORK_TREE alone", (repo) => ({ cwd: join(repo.dir, "src"), set: { GIT_WORK_TREE: repo.dir } })],
  [
    "GIT_COMMON_DIR",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      return { cwd: join(top, "linked"), set: { GIT_COMMON_DIR: join(repo.dir, ".git") } };
    },
  ],
  [
    "a ceiling at the directory it starts in, which git does not count",
    (repo) => ({ cwd: join(repo.dir, "src"), set: { GIT_CEILING_DIRECTORIES: join(repo.dir, "src") } }),
  ],
];

test.each(FOUND)("finds the repository git finds: %s", (_name, make) => {
  const { repo, top } = newRepo();
  const place = make(repo, top);
  expect(findRepository(place.cwd, envOf(repo, place.set))).toEqual(saidByGit(repo, place));
});

const REFUSED: [string, (repo: FixtureRepo, top: string) => Place, RegExp][] = [
  [
    "no repository",
    (_repo, top) => ({ cwd: top }),
    /^not inside a git work tree: no git repository at .* or above it$/,
  ],
  [
    "a ceiling below the repository",
    (repo) => ({ cwd: join(repo.dir, "src/deep"), set: { GIT_CEILING_DIRECTORIES: join(repo.dir, "src") } }),
    /^not inside a git work tree: no git repository at /,
  ],
  ["the git directory", (repo) => ({ cwd: join(repo.dir, ".git/refs") }), /\/\.git is a git directory$/],
  [
    "a bare repository",
    (repo, top) => {
      repo.git("clone", "--quiet", "--bare", repo.dir, join(top, "bare.git"));
      return { cwd: join(top, "bare.git") };
    },
    /\/bare\.git is a git directory$/,
  ],
  [
    "a .git file that holds something else",
    (repo) => {
      writeFileSync(join(repo.dir, "src/.git"), "nothing git reads\n");
      return { cwd: join(repo.dir, "src") };
    },
    /^cannot find the repository: .*\/src\/\.git names no git directory$/,
  ],
  [
    "a .git file whose git directory is gone",
    (repo) => {
      writeFileSync(join(repo.dir, "src/.git"), "gitdir: ../gone\n");
      return { cwd: join(repo.dir, "src") };
    },
    /^cannot find the repository: .*\/src\/\.git names no git directory$/,
  ],
  [
    "a GIT_DIR that is no git directory",
    (repo) => ({ cwd: repo.dir, set: { GIT_DIR: "src" } }),
    /^cannot find the repository: GIT_DIR names no git directory: "src"$/,
  ],
  [
    "an empty GIT_DIR",
    (repo) => ({ cwd: repo.dir, set: { GIT_DIR: "" } }),
    /^cannot find the repository: GIT_DIR names no git directory: ""$/,
  ],
];

test.each(REFUSED)("refuses what git refuses: %s", (_name, make, why) => {
  const { repo, top } = newRepo();
  const place = make(repo, top);
  expect(() => saidByGit(repo, place)).toThrow();
  expect(() => findRepository(place.cwd, envOf(repo, place.set))).toThrow(why);
});

describe("where it differs from git", () => {
  test("core.worktree does not move the root: the git directory is the same one", () => {
    const { repo, top } = newRepo();
    mkdirSync(join(top, "elsewhere"));
    repo.git("config", "core.worktree", join(top, "elsewhere"));
    expect(saidByGit(repo, { cwd: repo.dir }).root).toBe(join(top, "elsewhere"));
    expect(findRepository(repo.dir, envOf(repo))).toEqual({ root: repo.dir, commonDir: join(repo.dir, ".git") });
  });

  test("a FIFO in place of the commondir file is passed over, and does not hold it", () => {
    const { repo } = newRepo();
    execFileSync("mkfifo", [join(repo.dir, ".git/commondir")]);
    expect(findRepository(repo.dir, envOf(repo)).commonDir).toBe(join(repo.dir, ".git"));
  });
});

test("a directory it cannot read is an error, not a directory with no repository", () => {
  const { repo } = newRepo();
  // A symbolic link that leads back to itself, for a test that root can run too.
  symlinkSync(".git", join(repo.dir, "src/.git"));
  expect(() => findRepository(join(repo.dir, "src"), envOf(repo))).toThrow(/^ELOOP: /);
});
