// Where a repository is, found from its files with no git started (CORE-1366): the same place git itself names.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { newRunId } from "../../src/driver/run-id.js";
import { createGit, gitProgram, passOverRepository } from "../../src/git.js";
import { checkoutsAbove, findRepository, misledProblem, placesOf, writableRoot } from "../../src/repository.js";
import { runCli, writeRunState } from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));

/** The directory that cannot be looked at, and with which error: a test can mount no share that does not answer. */
const unseen = vi.hoisted(() => ({ at: null as string | null, code: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const fail = (path: unknown): never => {
    throw Object.assign(new Error(`${unseen.code}: cannot look at '${path}'`), { code: unseen.code });
  };
  // What is in it answers, as in a directory a sandbox hides alone; no real path goes through it.
  const sees = <T extends (path: never, options?: never) => unknown>(look: T): T =>
    ((path, options) => (String(path) === unseen.at ? fail(path) : look(path, options))) as T;
  const resolves = <T extends (path: never, options?: never) => unknown>(look: T): T =>
    ((path, options) =>
      unseen.at !== null && `${path}/`.startsWith(`${unseen.at}/`) ? fail(path) : look(path, options)) as T;
  const realpathSync = Object.assign(resolves(fs.realpathSync), { native: resolves(fs.realpathSync.native) });
  return { ...fs, statSync: sees(fs.statSync), lstatSync: sees(fs.lstatSync), realpathSync };
});

/** Has every look at the directory `path` fail with `code` until the test ends. */
function hide(path: string, code: string): void {
  Object.assign(unseen, { at: path, code });
  onTestFinished(() => {
    unseen.at = null;
  });
}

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
    "a checkout whose .git is a symbolic link to the git directory of a linked worktree",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      mkdirSync(join(top, "other"));
      symlinkSync(join(repo.dir, ".git/worktrees/linked"), join(top, "other/.git"));
      return { cwd: join(top, "other") };
    },
  ],
  [
    "a GIT_DIR that is a symbolic link to the git directory of a linked worktree",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      symlinkSync(join(repo.dir, ".git/worktrees/linked"), join(top, "link"));
      return { cwd: join(top, "linked"), set: { GIT_DIR: join(top, "link") } };
    },
  ],
  [
    "a GIT_DIR that names a relative .git file through a symbolic link",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "in/linked"));
      writeFileSync(join(top, "in/linked/.git"), "gitdir: ../../repo/.git/worktrees/linked\n");
      symlinkSync(join(top, "in/linked"), join(top, "link"));
      return { cwd: join(top, "in/linked"), set: { GIT_DIR: join(top, "link/.git") } };
    },
  ],
  [
    "a .git file whose path goes up from a symbolic link",
    (_repo, top) => {
      mkdirSync(join(top, "in/deep"), { recursive: true });
      execFileSync("git", ["init", "--quiet", join(top, "in/repo")]);
      symlinkSync(join(top, "in/deep"), join(top, "link"));
      mkdirSync(join(top, "other"));
      // As text this is the other repository, `repo`.
      writeFileSync(join(top, "other/.git"), "gitdir: ../link/../repo/.git\n");
      return { cwd: join(top, "other") };
    },
  ],
  [
    "a .git file that leads through a symbolic link whose own path goes up from another",
    (_repo, top) => {
      mkdirSync(join(top, "in/deep"), { recursive: true });
      execFileSync("git", ["init", "--quiet", join(top, "in/repo")]);
      symlinkSync("in/deep", join(top, "link"));
      symlinkSync("link/../repo", join(top, "second"));
      mkdirSync(join(top, "other"));
      writeFileSync(join(top, "other/.git"), "gitdir: ../second/.git\n");
      return { cwd: join(top, "other") };
    },
  ],
  [
    "a commondir file whose path goes up from a symbolic link",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      mkdirSync(join(repo.dir, ".git/deep"));
      symlinkSync(join(repo.dir, ".git/deep"), join(top, "link"));
      writeFileSync(join(repo.dir, ".git/worktrees/linked/commondir"), `${top}/link/..\n`);
      return { cwd: join(top, "linked") };
    },
  ],
  [
    "a GIT_WORK_TREE whose path goes up from a symbolic link",
    (repo, top) => {
      symlinkSync(join(repo.dir, "src/deep"), join(top, "link"));
      return { cwd: repo.dir, set: { GIT_DIR: join(repo.dir, ".git"), GIT_WORK_TREE: "../link/.." } };
    },
  ],
  [
    "a repository whose objects are where GIT_OBJECT_DIRECTORY says, relative to the directory",
    (repo, top) => {
      renameSync(join(repo.dir, ".git/objects"), join(top, "objects"));
      return { cwd: join(repo.dir, "src"), set: { GIT_OBJECT_DIRECTORY: "../../objects" } };
    },
  ],
  [
    "a GIT_COMMON_DIR beside a commondir file that cannot be read, which git does not open",
    (repo, top) => {
      repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
      const file = join(repo.dir, ".git/worktrees/linked/commondir");
      rmSync(file);
      symlinkSync("commondir", file);
      return { cwd: join(top, "linked"), set: { GIT_COMMON_DIR: join(repo.dir, ".git") } };
    },
  ],
  [
    "a directory whose own .git holds a HEAD that names no ref or commit, which is passed over",
    (repo) => {
      for (const name of ["objects", "refs"]) mkdirSync(join(repo.dir, "src/.git", name), { recursive: true });
      writeFileSync(join(repo.dir, "src/.git/HEAD"), "nothing git reads\n");
      return { cwd: join(repo.dir, "src") };
    },
  ],
  [
    "a directory whose own .git holds a HEAD that is a symbolic link to a file, not to a ref, which is passed over",
    (repo) => {
      for (const name of ["objects", "refs"]) mkdirSync(join(repo.dir, "src/.git", name), { recursive: true });
      symlinkSync(join(repo.dir, ".git/HEAD"), join(repo.dir, "src/.git/HEAD"));
      return { cwd: join(repo.dir, "src") };
    },
  ],
  [
    "a directory of sources that holds head, objects and refs",
    (repo) => {
      for (const name of ["head", "objects", "refs"]) mkdirSync(join(repo.dir, "src", name));
      return { cwd: join(repo.dir, "src") };
    },
  ],
  [
    "a ceiling that cannot be read, which git leaves out",
    (repo, top) => {
      symlinkSync("loop", join(top, "loop"));
      return { cwd: join(repo.dir, "src"), set: { GIT_CEILING_DIRECTORIES: `${join(top, "loop")}:${dirname(top)}` } };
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

// The key of the seals is made from the path as it is spelled: with another spelling, no state would match its seal.
test("names the git directory as git does after the checkout was renamed in case only", () => {
  const { repo, top } = newRepo();
  repo.git("worktree", "add", "--quiet", "--detach", join(top, "linked"));
  // Where the file system tells REPO from repo, a renamed checkout is lost to its worktree: it keeps its name there.
  if (existsSync(join(top, "REPO"))) renameSync(repo.dir, join(top, "REPO"));
  const place = { cwd: join(top, "linked") };
  expect(findRepository(place.cwd, envOf(repo))).toEqual(saidByGit(repo, place));
  expect(findRepository(place.cwd, envOf(repo)).commonDir).toBe(join(repo.dir, ".git"));
});

// git prints such a GIT_DIR as it is given, so `run` makes the seals' key from the same path only when both follow it so.
test("a GIT_DIR whose path goes up from a symbolic link is the directory git opens, for run too", () => {
  const { repo, top } = newRepo();
  mkdirSync(join(top, "in/deep"), { recursive: true });
  execFileSync("git", ["init", "--quiet", join(top, "in/repo")]);
  symlinkSync(join(top, "in/deep"), join(top, "link"));
  const env = envOf(repo, { GIT_DIR: `${top}/link/../repo/.git`, GIT_WORK_TREE: repo.dir });
  expect(findRepository(repo.dir, env)).toEqual({ root: repo.dir, commonDir: join(top, "in/repo/.git") });
  expect(createGit(env).commonDir(repo.dir)).toBe(join(top, "in/repo/.git"));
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
    "a GIT_OBJECT_DIRECTORY that is not there",
    (repo, top) => ({ cwd: repo.dir, set: { GIT_OBJECT_DIRECTORY: join(top, "gone") } }),
    /^not inside a git work tree: no git repository at /,
  ],
  [
    "a .git file whose path goes up from a symbolic link to where nothing is, though as text it names a repository",
    (_repo, top) => {
      mkdirSync(join(top, "in/deep"), { recursive: true });
      symlinkSync(join(top, "in/deep"), join(top, "link"));
      mkdirSync(join(top, "other"));
      writeFileSync(join(top, "other/.git"), "gitdir: ../link/../repo/.git\n");
      return { cwd: join(top, "other") };
    },
    /^cannot find the repository: .*\/other\/\.git names no git directory$/,
  ],
  [
    "a GIT_DIR whose path goes up from a symbolic link to where nothing is",
    (_repo, top) => {
      mkdirSync(join(top, "in/deep"), { recursive: true });
      symlinkSync(join(top, "in/deep"), join(top, "link"));
      return { cwd: top, set: { GIT_DIR: "link/../repo/.git" } };
    },
    /^cannot find the repository: GIT_DIR names no git directory: "link\/\.\.\/repo\/\.git"$/,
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

describe("whether its files say which repository it is (CORE-1608)", () => {
  /** A repository with a linked worktree, whose own git directory is `own`. */
  const linked = () => {
    const { repo, top } = newRepo();
    const tree = join(top, "linked");
    repo.git("worktree", "add", "--quiet", "--detach", tree);
    return { repo, top, tree, git: join(repo.dir, ".git"), own: join(repo.dir, ".git/worktrees/linked") };
  };
  type Place = ReturnType<typeof linked>;
  /** Makes an empty git directory at `dir`. */
  const emptyGitDirectory = (dir: string): void => {
    for (const name of ["objects", "refs"]) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  };
  const AS_GIT_MAKES_IT: [string, (place: Place) => { cwd: string; set?: NodeJS.ProcessEnv }][] = [
    ["the main work tree", ({ repo }) => ({ cwd: repo.dir })],
    ["a linked worktree", ({ tree }) => ({ cwd: tree })],
    ["a linked worktree named by GIT_DIR", ({ repo, own }) => ({ cwd: repo.dir, set: { GIT_DIR: own } })],
    [
      "GIT_COMMON_DIR, beside which git opens no commondir",
      ({ repo, git }) => {
        writeFileSync(join(git, "commondir"), "evil\n");
        return { cwd: repo.dir, set: { GIT_DIR: git, GIT_COMMON_DIR: git } };
      },
    ],
    [
      "a commondir that leads to the same path through a link",
      ({ top, tree, git, own }) => {
        symlinkSync(git, join(top, "link"));
        writeFileSync(join(own, "commondir"), `${top}/link\n`);
        return { cwd: tree };
      },
    ],
    [
      "a linked worktree with a relative path, of a git directory kept elsewhere",
      ({ repo, top }) => {
        repo.git("init", "--quiet", `--separate-git-dir=${join(top, "apart")}`);
        repo.git("worktree", "add", "--quiet", "--detach", join(top, "second"));
        writeFileSync(join(top, "second/.git"), "gitdir: ../apart/worktrees/second\n");
        return { cwd: join(top, "second") };
      },
    ],
    [
      "a repository in a directory named worktrees",
      ({ repo, top }) => {
        repo.git("clone", "--quiet", repo.dir, join(top, "worktrees/x"));
        renameSync(join(top, "worktrees/x/.git"), join(top, "worktrees/.git"));
        return { cwd: join(top, "worktrees") };
      },
    ],
    [
      "one there beside a directory that git has too",
      ({ repo, top }) => {
        repo.git("clone", "--quiet", repo.dir, join(top, "worktrees"));
        mkdirSync(join(top, "objects"));
        return { cwd: join(top, "worktrees") };
      },
    ],
    [
      "a linked worktree whose .git is a link to its git directory, as git-annex makes it",
      ({ tree }) => {
        rmSync(join(tree, ".git"));
        symlinkSync("../repo/.git/worktrees/linked", join(tree, ".git"));
        return { cwd: tree };
      },
    ],
  ];
  test.each(AS_GIT_MAKES_IT)("%s does", (_, make) => {
    const place = linked();
    const { cwd, set } = make(place);
    expect(misledProblem(cwd, envOf(place.repo, set))).toBeNull();
  });

  const NOT_AS_GIT_MAKES_IT: [string, (place: Place) => string, RegExp][] = [
    [
      "a commondir in the repository's own",
      ({ repo, git }) => {
        writeFileSync(join(git, "commondir"), "../.git\n");
        return repo.dir;
      },
      /\/\.git\/commondir" is there, and git takes its hooks and settings from where it leads/,
    ],
    [
      "a commondir there that leads nowhere, as a link",
      ({ repo, git }) => {
        symlinkSync("nowhere", join(git, "commondir"));
        return repo.dir;
      },
      /\/\.git\/commondir" is there/,
    ],
    [
      "a linked worktree's that names another",
      ({ tree, git, own }) => {
        emptyGitDirectory(join(git, "other"));
        writeFileSync(join(own, "commondir"), "../../other\n");
        return tree;
      },
      /\/worktrees\/linked" is not as git makes/,
    ],
    [
      "the same, reached by a link in the place of the .git file",
      ({ tree, git, own }) => {
        rmSync(join(tree, ".git"));
        symlinkSync(own, join(tree, ".git"));
        emptyGitDirectory(join(git, "other"));
        writeFileSync(join(own, "commondir"), "../../other\n");
        return tree;
      },
      /\/worktrees\/linked" is not as git makes/,
    ],
    [
      "a linked worktree's that is a repository by itself",
      ({ tree, own }) => {
        rmSync(own, { recursive: true });
        emptyGitDirectory(own);
        return tree;
      },
      /\/worktrees\/linked" is not as git makes/,
    ],
    [
      "a linked worktree's that is a link",
      ({ tree, git, own }) => {
        emptyGitDirectory(join(git, "other"));
        mkdirSync(join(git, "other/worktrees"));
        renameSync(own, join(git, "other/worktrees/linked"));
        symlinkSync("../other/worktrees/linked", own);
        return tree;
      },
      /\/worktrees\/linked" is not as git makes/,
    ],
    [
      "a commondir where a .git file leads, whose path is quoted",
      ({ repo, top }) => {
        const named = join(top, 'na"med\u009b');
        repo.git("clone", "--quiet", "--bare", repo.dir, named);
        writeFileSync(join(named, "commondir"), ".\n");
        writeFileSync(join(repo.dir, "src/.git"), `gitdir: ${named}\n`);
        return join(repo.dir, "src");
      },
      /\/na\\"med\u009b\/commondir" is there, /,
    ],
    [
      "a worktree's that names another, whose path is quoted, and so is that of the directory it is in",
      ({ tree, git, own }) => {
        const owner = join(git, 'a"b\u009b');
        emptyGitDirectory(owner);
        emptyGitDirectory(join(owner, "other"));
        mkdirSync(join(owner, "worktrees"));
        const named = join(owner, "worktrees/x");
        renameSync(own, named);
        writeFileSync(join(named, "commondir"), "../../other\n");
        writeFileSync(join(tree, ".git"), `gitdir: ${named}\n`);
        return tree;
      },
      /\/a\\"b\u009b\/worktrees\/x" is not as git makes .* nor ".*\/a\\"b\u009b\/worktrees" may be a symbolic link\. /,
    ],
  ];
  test.each(NOT_AS_GIT_MAKES_IT)("%s does not", (_, make, says) => {
    const place = linked();
    expect(misledProblem(make(place), envOf(place.repo))).toMatch(says);
    // Nor when GIT_DIR names the linked worktree's own.
    if (says.source.includes("linked")) {
      expect(misledProblem(place.repo.dir, envOf(place.repo, { GIT_DIR: place.own }))).toMatch(says);
    }
  });
});

test("a .git and a commondir file full of line ends do not hold it", () => {
  const { repo } = newRepo();
  const lines = `${"\n".repeat(200_000)}x`;
  writeFileSync(join(repo.dir, "src/.git"), `gitdir: a${lines}`);
  writeFileSync(join(repo.dir, ".git/commondir"), lines);
  const from = performance.now();
  expect(() => findRepository(join(repo.dir, "src"), envOf(repo))).toThrow(/ names no git directory$/);
  expect(findRepository(repo.dir, envOf(repo)).commonDir).toBe(join(repo.dir, ".git"));
  expect(performance.now() - from).toBeLessThan(2_000);
});

test("a path through more symbolic links than the system follows is an error", () => {
  const { repo } = newRepo();
  for (let i = 0; i < 100; i += 1) symlinkSync(i === 0 ? ".git" : `l${i - 1}`, join(repo.dir, `l${i}`));
  writeFileSync(join(repo.dir, "src/.git"), "gitdir: ../l99\n");
  expect(() => findRepository(join(repo.dir, "src"), envOf(repo))).toThrow(/^ELOOP: /);
  expect(() => findRepository(repo.dir, envOf(repo, { GIT_WORK_TREE: "l99" }))).toThrow(
    /^cannot follow ".*\/l99": more than 40 symbolic links$/,
  );
});

test("the message of such an error quotes the path, which a turn can choose", () => {
  const { repo } = newRepo();
  const name = 'l"\u009b';
  for (let i = 0; i < 100; i += 1) symlinkSync(i === 0 ? ".git" : `${name}${i - 1}`, join(repo.dir, `${name}${i}`));
  expect(() => findRepository(repo.dir, envOf(repo, { GIT_WORK_TREE: `${name}99` }))).toThrow(
    /^cannot follow ".*\/l\\"\u009b99": more than 40 symbolic links$/,
  );
});

test("a directory it cannot read is an error, not a directory with no repository", () => {
  const { repo } = newRepo();
  // A symbolic link that leads back to itself, for a test that root can run too.
  symlinkSync(".git", join(repo.dir, "src/.git"));
  expect(() => findRepository(join(repo.dir, "src"), envOf(repo))).toThrow(/^ELOOP: /);
});

/** `repo` with one more worktree, at `path`; returns `path`. */
function withWorktree(repo: FixtureRepo, path: string, ...options: string[]): string {
  repo.git("worktree", "add", "--quiet", "--detach", ...options, path);
  return path;
}

// `run` starts no git in one of these directories, and `host` guards its record against them (CORE-1536).
const WORKTREES: [string, (repo: FixtureRepo, top: string) => string][] = [
  ["the main worktree alone", (repo) => repo.dir],
  [
    "a linked worktree, from the main one",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      return repo.dir;
    },
  ],
  ["a linked worktree, from itself", (repo, top) => withWorktree(repo, join(top, "linked"))],
  [
    "one whose record names it by a relative path",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      writeFileSync(join(repo.dir, ".git/worktrees/linked/gitdir"), "../../../../linked/.git\n");
      return repo.dir;
    },
  ],
  [
    "one with a newline in its name",
    (repo, top) => {
      withWorktree(repo, join(top, "a\nlinked one"));
      return repo.dir;
    },
  ],
  [
    "one whose directory is gone",
    (repo, top) => {
      rmSync(withWorktree(repo, join(top, "linked")), { recursive: true });
      return repo.dir;
    },
  ],
  [
    "those of a bare repository, itself listed as bare",
    (repo, top) => {
      repo.git("clone", "--quiet", "--bare", repo.dir, join(top, "bare.git"));
      repo.git("-C", join(top, "bare.git"), "worktree", "add", "--quiet", "--detach", join(top, "linked"));
      return join(top, "linked");
    },
  ],
  [
    "a checkout renamed in case only",
    (repo, top) => {
      const linked = withWorktree(repo, join(top, "linked"));
      // Where the file system tells REPO from repo, a renamed checkout is lost to its worktree: it keeps its name there.
      if (existsSync(join(top, "REPO"))) renameSync(repo.dir, join(top, "REPO"));
      return linked;
    },
  ],
];

test.each(WORKTREES)("the repository's worktrees are those git worktree list names: %s", (_name, make) => {
  const { repo, top } = newRepo();
  const cwd = make(repo, top);
  const git = createGit(envOf(repo));
  const places = placesOf(findRepository(cwd, envOf(repo)));
  const root = git.toplevel(cwd);
  expect(places).toEqual({ checkout: root, gitDir: git.commonDir(root), worktrees: git.worktrees(root) });
});

test("a git directory kept elsewhere names no main worktree: git does not record where it is", () => {
  const { repo, top } = newRepo();
  repo.git("init", "--quiet", `--separate-git-dir=${join(top, "apart")}`);
  const linked = withWorktree(repo, join(top, "linked"));
  expect(placesOf(findRepository(linked, envOf(repo)))).toEqual({
    checkout: linked,
    gitDir: join(top, "apart"),
    worktrees: [
      { path: join(top, "apart"), bare: true },
      { path: linked, bare: false },
    ],
  });
});

test("a worktree record that names nothing is left out", () => {
  const { repo } = newRepo();
  const records = join(repo.dir, ".git/worktrees");
  mkdirSync(join(records, "empty"), { recursive: true });
  writeFileSync(join(records, "empty/gitdir"), "\n");
  mkdirSync(join(records, "none"));
  writeFileSync(join(records, "file"), "");
  expect(readdirSync(records)).toHaveLength(3);
  expect(placesOf(findRepository(repo.dir, envOf(repo))).worktrees).toEqual([{ path: repo.dir, bare: false }]);
});

/** The file that says where the worktree `linked` of `repo` is. */
const recordOf = (repo: FixtureRepo): string => join(repo.dir, ".git/worktrees/linked/gitdir");

const NO_ERROR = /^$/;
/** What `clean` said before too: it cannot tell what a worktree holds whose record it cannot read. */
const CLEAN_REFUSES = /^pharn-loop: cannot clean run \S+: cannot tell whether its worktree holds the only copy of /;

/**
 * Each record of a worktree, `linked`, that cannot be read or followed, and what `run` and `clean` say with it. git made
 * each one first, so git's own list names it or leaves it out the same way every time.
 */
const UNREADABLE: [string, (repo: FixtureRepo, top: string) => void, { run?: RegExp; clean?: RegExp }?][] = [
  [
    "that names a worktree in a directory this user cannot read",
    (repo, top) => {
      withWorktree(repo, join(top, "private/linked"));
      chmodSync(join(top, "private"), 0);
      onTestFinished(() => chmodSync(join(top, "private"), 0o755));
    },
  ],
  [
    "that this user cannot read",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      chmodSync(recordOf(repo), 0);
    },
    { clean: CLEAN_REFUSES },
  ],
  [
    "that is a link to itself",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      rmSync(recordOf(repo));
      symlinkSync("gitdir", recordOf(repo));
    },
    { clean: CLEAN_REFUSES },
  ],
  [
    "that names a path through a link to itself",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      symlinkSync("loop", join(top, "loop"));
      writeFileSync(recordOf(repo), `${top}/loop/linked/.git\n`);
    },
  ],
  [
    "that names a path with a name longer than a file system takes",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      writeFileSync(recordOf(repo), `${top}/${"a".repeat(300)}/.git\n`);
    },
  ],
  [
    "that names a path with a NUL byte",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      writeFileSync(recordOf(repo), `${top}/a\0b/.git\n`);
    },
  ],
  ["that names a worktree whose .git is a link to itself", (repo, top) => loopingWorktree(repo, top)],
  [
    // On macOS stat answers EBADF there; Linux has nothing at that path.
    "that names a file descriptor nothing has open",
    (repo, top) => {
      withWorktree(repo, join(top, "linked"));
      writeFileSync(recordOf(repo), "/dev/fd/99/.git\n");
    },
  ],
  [
    "that names a worktree on a disk that gives an error",
    (repo, top) => hide(withWorktree(repo, join(top, "linked")), "EIO"),
  ],
  [
    "in a directory of records that is a link to itself",
    (repo) => symlinkSync("worktrees", join(repo.dir, ".git/worktrees")),
    // git itself can make no worktree there.
    { run: /^pharn-loop: cannot create the run's worktree /, clean: CLEAN_REFUSES },
  ],
];

/** A worktree at `linked` whose own `.git` leads back to itself. */
function loopingWorktree(repo: FixtureRepo, top: string): string {
  const linked = withWorktree(repo, join(top, "linked"));
  rmSync(join(linked, ".git"));
  symlinkSync(".git", join(linked, ".git"));
  return linked;
}

// A turn can write such a record, and a person's own worktree can be in a directory this user cannot read: the run that
// waits would then not be shown, answered or removed.
test.each(UNREADABLE)("no command stops at a worktree record %s", async (_name, make, says = {}) => {
  const { repo, top } = newRepo();
  const id = newRunId();
  mkdirSync(join(repo.dir, ".git/pharn-loop/runs", id), { recursive: true });
  writeRunState(
    repo,
    sampleState({
      id,
      base: repo.git("rev-parse", "HEAD").trim(),
      root: join(repo.stateHome, id),
      git: gitProgram(repo.env),
      driverPid: 2 ** 30, // no process has this id
      phase: "stopped",
      gateSandbox: null,
      steps: [sampleStep({ kind: "build", iteration: 1, questions: ["Which?"] })],
      stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
    }),
  );
  make(repo, top);

  expect(await runCli(["status", id], repo)).toMatchObject({ code: EXIT_OK, stderr: "" });
  const host = await runCli(["host", "status"], repo);
  expect(host).toMatchObject({ stdout: expect.stringContaining("host execution: not accepted"), stderr: "" });
  // Both read the run's state. The run waits for an answer, and has no work tree here to go on in.
  const resumed = await runCli(["resume", id], repo);
  expect(resumed).toMatchObject({ stdout: expect.stringContaining("Which?"), stderr: "" });
  const answered = await runCli(["answer", id, "yes"], repo);
  expect(answered.stderr).toContain(`pharn-loop: cannot answer run ${id}: its work tree ${join(repo.stateHome, id)} `);
  const ran = await runCli(["run", "a task", "--agent-command", "true", "--gate", "false"], repo);
  expect(ran.stderr).toMatch(says.run ?? NO_ERROR);
  if (says.run === undefined) expect(ran.stdout).toContain("blocked-at-entry");
  const cleaned = await runCli(["clean", id], repo);
  expect(cleaned.stderr).toMatch(says.clean ?? NO_ERROR);
  expect(cleaned.code).toBe(says.clean === undefined ? EXIT_OK : EXIT_STOPPED);
});

test("no git may come from a worktree whose .git is a link to itself: what is beside that can still be started", () => {
  const { repo, top } = newRepo();
  const linked = loopingWorktree(repo, top);
  writeFileSync(join(linked, "git"), "#!/bin/sh\n", { mode: 0o755 });
  const env = { ...envOf(repo), PATH: `${linked}:${repo.env.PATH}` };
  expect(passOverRepository(env, placesOf(findRepository(repo.dir, env)))).toContain(
    `the git at "${linked}/git" on the PATH is passed over: it is reached through the worktree ${linked}, `,
  );
});

// A sandbox that hides the directory alone, a disk with an error, and a mount or a share that does not answer for a while:
// what is in the directory can be started all the same, so no error may take it out of what is guarded.
test.each(["EPERM", "EACCES", "EIO", "EBADF", "ENOTCONN", "ESTALE", "ETIMEDOUT"])(
  "no git may come from a worktree that cannot be looked at (%s), and one beside it may",
  (code) => {
    const { repo, top } = newRepo();
    const linked = withWorktree(repo, join(top, "linked"));
    const git = (dir: string): string => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "git"), "#!/bin/sh\n", { mode: 0o755 });
      return dir;
    };
    const planted = git(join(linked, "deep/bin"));
    symlinkSync(planted, join(top, "link"));
    const next = git(join(top, "linked too"));
    hide(linked, code);
    // By its name, and through a link outside it.
    for (const entry of [planted, join(top, "link")]) {
      const env = { ...envOf(repo), PATH: `${entry}:${next}` };
      expect(passOverRepository(env, placesOf(findRepository(repo.dir, env)))).toContain(
        `the git at "${entry}/git" on the PATH is passed over: it is reached through the worktree ${linked}, `,
      );
      expect(gitProgram(env)).toBe(join(next, "git"));
    }
  },
);

test.runIf(process.platform === "darwin")(
  "in a sandbox that hides a worktree's directory, status goes on and passes over a git in it",
  () => {
    const { repo, top } = newRepo();
    const linked = withWorktree(repo, join(top, "linked"));
    mkdirSync(join(linked, "bin"));
    writeFileSync(join(linked, "bin/git"), "#!/bin/sh\n", { mode: 0o755 });
    const profile = `(version 1)(allow default)(deny file-read* (literal ${JSON.stringify(linked)}))`;
    const env = { ...repo.env, PATH: `${linked}/bin:${repo.env.PATH}` };
    const status = [process.execPath, BIN, "status"];
    const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, ...status], {
      cwd: repo.dir,
      env,
      encoding: "utf8",
    });
    expect(result.stderr).toContain(`it is reached through the worktree ${linked}, where an agent turn can write`);
    expect(result.stderr).toMatch(/\npharn-loop: no run in this repository\n$/);
    expect(result.status).toBe(EXIT_STOPPED);
  },
);

// A turn can have the first `.git` from the directory up lead to another repository: no git may come from any of these.
test("the checkouts above a directory are those that hold a .git, whatever it is, but not one the home is in", () => {
  const { repo, top } = newRepo();
  const deep = join(repo.dir, "src/deep");
  mkdirSync(join(top, ".git"));
  symlinkSync("gone", join(repo.dir, "src/.git"));
  symlinkSync(top, join(top, "alias"));
  const inside = [join(repo.dir, "src"), repo.dir];
  expect(checkoutsAbove(deep, null)).toEqual([...inside, top]);
  // The home itself, by its name and through a link, one below the directory that holds a .git, and one not made yet.
  for (const home of [top, join(top, "alias"), repo.home, join(top, "none/yet")]) {
    expect(checkoutsAbove(deep, home), home).toEqual(inside);
  }
  // The directory it starts in counts, by the path its links lead to.
  symlinkSync(join(repo.dir, "src"), join(top, "link"));
  expect(checkoutsAbove(join(top, "link"), repo.home)).toEqual(inside);
});

const VERSION = "[core]\n\trepositoryformatversion = 0\n";
const PER_WORKTREE = `${VERSION}[extensions]\n\tworktreeConfig = true\n`;
const BARE = "[core]\n\tbare = true\n";

/** Configurations of a `.git`, a `config.worktree` beside it, and what git makes of them: a work tree, none, or an error. */
const CONFIGURED: [string, "work tree" | "bare" | "error", string, string?][] = [
  ["bare with no value", "bare", `${VERSION}\tbare\n`],
  ["bare with no value, where the file ends", "bare", `${VERSION}\tbare`],
  ["bare with an empty value", "work tree", `${VERSION}\tbare =\n`],
  ["the section and bare on one line", "bare", `${VERSION}[core]bare = true\n`],
  ["a quoted value", "bare", `${VERSION}\tbare = "true"\n`],
  ["a value quoted in part, before a comment", "bare", `${VERSION}\tbare = tr"ue" ; no\n`],
  ["a later bare of another section, after a true one", "bare", `${VERSION}\tbare = true\n[alias]\n\tbare = log\n`],
  ["bare in another section alone", "work tree", `${VERSION}[mytool]\n\tbare = true\n`],
  ["bare in a subsection of core", "work tree", `${VERSION}[core "x"]\n\tbare = true\n`],
  ["bare in a comment", "work tree", `${VERSION}# bare = true\n; bare = true\n`],
  ["a value another line goes on with", "bare", `${VERSION}\tbare = tr\\\nue\n`],
  ["a comment that ends in a backslash", "work tree", `${VERSION}\tbare = false ; \\\n[a]\n\tb = true\n`],
  ["upper case", "bare", `${VERSION}[CORE]\n\tBARE = TRUE\n`],
  ["a byte order mark and carriage returns", "bare", `\uFEFF${VERSION}\tbare = true\n`.replaceAll("\n", "\r\n")],
  ["on", "bare", `${VERSION}\tbare = on\n`],
  ["off", "work tree", `${VERSION}\tbare = off\n`],
  ["a hexadecimal number", "bare", `${VERSION}\tbare = 0x1\n`],
  ["an octal number with a unit", "bare", `${VERSION}\tbare = 01k\n`],
  ["a negative number", "bare", `${VERSION}\tbare = -1\n`],
  ["zeros", "work tree", `${VERSION}\tbare = 00\n`],
  ["false after true", "work tree", `${VERSION}\tbare = true\n\tbare = false\n`],
  ["true after false", "bare", `${VERSION}\tbare = false\n\tbare = true\n`],
  ["true with no format version", "work tree", BARE],
  ["true in a config.worktree left over, with its extension off", "work tree", VERSION, BARE],
  ["true in config.worktree, with its extension on", "bare", PER_WORKTREE, BARE],
  ["false in config.worktree after true", "work tree", `${PER_WORKTREE}${BARE}`, "[core]\n\tbare = false\n"],
  ["true in an included file, which git does not follow for it", "work tree", `${VERSION}[include]\n\tpath = more\n`],
  ["false in an included file after true", "bare", `${VERSION}\tbare = true\n[include]\n\tpath = more\n`],
  ["text that is no boolean, also before a true one", "error", `${VERSION}\tbare = maybe\n\tbare = true\n`],
  ["a number too large", "error", `${VERSION}\tbare = 2g\n`],
  ["a line git cannot read", "error", `${VERSION}\tbare = false\n\t= 3\n`],
  ["a value with a quote left open", "error", `${VERSION}\tname = "a\n`],
];

test.each(CONFIGURED)(
  "init writes where git has a work tree, by core.bare: %s (%s)",
  (_name, kind, config, perWorktree) => {
    const { repo } = newRepo();
    writeFileSync(join(repo.dir, ".git/config"), config);
    if (perWorktree !== undefined) writeFileSync(join(repo.dir, ".git/config.worktree"), perWorktree);
    const included = config.includes("bare = true") ? "false" : "true";
    writeFileSync(join(repo.dir, ".git/more"), `[core]\n\tbare = ${included}\n`);
    const root = (): string => writableRoot(repo.dir, envOf(repo));
    const git = (): string => saidByGit(repo, { cwd: repo.dir }).root;
    if (kind === "work tree") {
      expect(git()).toBe(repo.dir);
      expect(root()).toBe(repo.dir);
      return;
    }
    const says = {
      bare: /this operation must be run in a work tree/,
      error: /bad (?:boolean config value|config line)/,
    };
    expect(git).toThrow(says[kind]);
    expect(root).toThrow(
      kind === "bare"
        ? `not inside a git work tree: "${repo.dir}/.git" is a bare repository`
        : /: git (?:cannot read line \d+ of|reads no boolean in) /,
    );
  },
);

test("a repository that a .git file leads to is named in quotes: a turn can write that file", () => {
  const { repo, top } = newRepo();
  const named = join(top, 'na"med\u009b');
  repo.git("clone", "--quiet", "--bare", repo.dir, named);
  writeFileSync(join(repo.dir, "src/.git"), `gitdir: ${named}\n`);
  const root = (): string => writableRoot(join(repo.dir, "src"), envOf(repo));
  expect(root).toThrow(`: ${JSON.stringify(named)} is a bare repository`);
  writeFileSync(join(named, "config"), `${VERSION}= 3\n`);
  expect(root).toThrow(`: git cannot read line 3 of ${JSON.stringify(join(named, "config"))}`);
});
