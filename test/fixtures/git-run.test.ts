// The git writes of a run, against a real repository: its worktree and branch, a commit per agent turn, the squash, and
// what `clean` removes. None of them pushes, runs a hook or signs.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import type { LeftRunning, SquashRequest } from "../../src/driver/ports.js";
import type { Conversions } from "../../src/driver/state.js";
import { clearJunit } from "../../src/gate/junit.js";
import { clearCoverage } from "../../src/gate/pharn-guard.js";
import { createGit, type Git, gitProgram, LOCATION_VARIABLES, ReadTimeLimitError, worktreeEnv } from "../../src/git.js";
import { holdsControlCharacter } from "../../src/text.js";
import { cryptKey, fakeCrypt, fakeLfsSettings, installFakeCrypt, lfsThatRuns } from "../support/fake-filters.js";
import { gitThatSquashes } from "../support/fake-git.js";
import { letGoOf, plantFifo } from "../support/fifo.js";
import {
  createFixtureRepo,
  expectParkedIntact,
  type FixtureRepo,
  findsAnyLetterCase,
  parkedWorktree,
} from "../support/fixture-repo.js";
import { HOOK_EVENTS, logHooks } from "../support/hook-log.js";
import { letEndSoon } from "../support/let-end.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const REF = "refs/pharn-loop/runs/20261211T103500123Z-a1b2c3/iterations";
const BRANCH = "pharn-loop/feature-a1b2c3";
const RUN = "20261211T103500123Z-a1b2c3";
const BUILT_GIT = new URL("../../dist/git.js", import.meta.url).href;

interface Setup {
  repo: FixtureRepo;
  git: ReturnType<typeof createGit>;
  base: string;
  within: string;
  path: string;
}

/** A fixture repository with a run's worktree on its own branch at the base. */
function withWorktree(): Setup {
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  const git = createGit(repo.env);
  const base = git.head(repo.dir);
  const within = join(repo.stateHome, "worktrees");
  const path = join(within, RUN);
  git.addWorktree(repo.dir, path, BRANCH, base);
  return { repo, git, base, within, path };
}

/** Makes the squash commit and moves the branch to it, as the driver does once it looked at that commit. */
function squash(
  git: Git,
  dir: string,
  given: Omit<SquashRequest, "candidate" | "worktree"> & { worktree?: string },
): string | null {
  const request = { worktree: dir, ...given, candidate: `${dirname(REF)}/candidate` };
  const commit = git.squashCommit(dir, request);
  git.squash(dir, { ...request, commit });
  return commit;
}

/** A hook that would leave a mark when git runs it. */
function installHook(repo: FixtureRepo, name: string): string {
  const mark = join(repo.stateHome, `${name}.ran`);
  const hook = join(repo.dir, ".git", "hooks", name);
  mkdirSync(join(repo.dir, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch "${mark}"\nexit 1\n`);
  chmodSync(hook, 0o755);
  return mark;
}

describe("addWorktree", () => {
  test("checks the new branch out at the base in a new worktree, and leaves the checkout as it was", () => {
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "README.md"), "# changed\n");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "a", "b", "run");

    git.addWorktree(repo.dir, path, BRANCH, base);

    expect(git.head(path)).toBe(base);
    expect(repo.git("-C", path, "branch", "--show-current").trim()).toBe(BRANCH);
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("# app\n");
    expect(repo.git("branch", "--show-current").trim()).toBe("main");
    expect(repo.git("status", "--porcelain")).toBe(" M README.md\n");
  });

  test("checks every file of the base out, whatever sparse checkout the checkout has, and leaves the checkout's own as it was", () => {
    const repo = createFixtureRepo({ "README.md": "# app\n", "docs/a.md": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("sparse-checkout", "set", "--no-cone", "/*", "!/docs/");
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);

    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));

    expect(readFileSync(join(path, "docs/a.md"), "utf8")).toBe("a\n");
    expect(repo.git("-C", path, "ls-files", "-v", "docs/a.md")).toBe("H docs/a.md\n");
    expect(existsSync(join(repo.dir, "docs/a.md"))).toBe(false);
    expect(repo.git("sparse-checkout", "list")).toBe("/*\n!/docs/\n");
  });

  test("checks every file of the base out of a checkout in cone mode with a sparse index, and commits an edit outside the cone", async () => {
    const repo = createFixtureRepo({ "README.md": "# app\n", "docs/a.md": "a\n", "src/b.js": "b();\n" });
    onTestFinished(repo.cleanup);
    repo.git("sparse-checkout", "set", "--cone", "--sparse-index", "src");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "worktrees", RUN);

    git.addWorktree(repo.dir, path, BRANCH, base);

    expect(readFileSync(join(path, "docs/a.md"), "utf8")).toBe("a\n");
    const [held] = git.tree(path).split("+");
    expect(held).toBe(repo.git("rev-parse", `${base}^{tree}`).trim());
    writeFileSync(join(path, "docs/a.md"), "edited\n");
    await git.commitAll(path, "a turn");
    expect(repo.git("show", `${BRANCH}:docs/a.md`)).toBe("edited\n");
  });

  test("checks every file of the base out of a sparse partial clone, fetched from its remote", () => {
    const origin = createFixtureRepo({ "README.md": "# app\n", "docs/a.md": "a\n", "src/b.js": "b();\n" });
    onTestFinished(origin.cleanup);
    origin.git("config", "uploadpack.allowFilter", "true");
    const clone = join(origin.stateHome, "partial");
    origin.git("clone", "--quiet", "--filter=blob:none", "--sparse", `file://${origin.dir}`, clone);
    const inClone = (...args: string[]): string => origin.git("-C", clone, ...args);
    inClone("sparse-checkout", "set", "src");
    const missing = (): string => inClone("rev-list", "--objects", "--missing=print", "HEAD");
    expect(missing()).toMatch(/^\?/m);
    const git = createGit(origin.env, { fetches: true });
    const path = join(origin.stateHome, "worktrees", RUN);

    git.addWorktree(clone, path, BRANCH, git.head(clone));

    expect(readFileSync(join(path, "docs/a.md"), "utf8")).toBe("a\n");
    expect(missing()).not.toMatch(/^\?/m);
  });

  test("leaves no branch and no worktree when a sparse partial clone cannot fetch what the base holds", () => {
    const origin = createFixtureRepo({ "README.md": "# app\n", "docs/a.md": "a\n", "src/b.js": "b();\n" });
    onTestFinished(origin.cleanup);
    origin.git("config", "uploadpack.allowFilter", "true");
    const clone = join(origin.stateHome, "partial");
    origin.git("clone", "--quiet", "--filter=blob:none", "--sparse", `file://${origin.dir}`, clone);
    const inClone = (...args: string[]): string => origin.git("-C", clone, ...args);
    inClone("sparse-checkout", "set", "src");
    inClone("remote", "set-url", "origin", `file://${join(origin.stateHome, "gone")}`);
    const git = createGit(origin.env, { fetches: true });
    const path = join(origin.stateHome, "worktrees", RUN);

    expect(() => git.addWorktree(clone, path, BRANCH, git.head(clone))).toThrow(/reset --hard/);
    expect(inClone("branch", "--list", "pharn-loop/*")).toBe("");
    expect(inClone("worktree", "list", "--porcelain")).not.toContain(RUN);
    expect(existsSync(path)).toBe(false);
  });

  test("gives up on the checkout of a sparse partial clone whose remote does not answer, at its time limit, asking for no password, and leaves no branch and no worktree", () => {
    const origin = createFixtureRepo({ "README.md": "# app\n", "docs/a.md": "a\n", "src/b.js": "b();\n" });
    onTestFinished(origin.cleanup);
    origin.git("config", "uploadpack.allowFilter", "true");
    const clone = join(origin.stateHome, "partial");
    origin.git("clone", "--quiet", "--filter=blob:none", "--sparse", `file://${origin.dir}`, clone);
    const inClone = (...args: string[]): string => origin.git("-C", clone, ...args);
    inClone("sparse-checkout", "set", "src");
    // A remote that writes what git and Git Credential Manager were told about prompts, and then does not answer.
    const said = join(origin.stateHome, "env.txt");
    const remote = join(origin.stateHome, "remote.sh");
    writeFileSync(remote, `printf '%s %s\\n' "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE" > '${said}'\nexec sleep 10\n`);
    inClone("config", "protocol.ext.allow", "always");
    inClone("remote", "set-url", "origin", `ext::sh ${remote}`);
    const git = createGit(origin.env, { fetches: true });
    const path = join(origin.stateHome, "worktrees", RUN);

    const started = Date.now();
    expect(() => git.addWorktree(clone, path, BRANCH, git.head(clone), 1_500)).toThrow(
      /the checkout of the base was killed at its limit of 1\.5s/,
    );
    // The remote holds the fetch for 10 s: the limit ended it before that.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(readFileSync(said, "utf8")).toBe("0 never\n");
    expect(inClone("branch", "--list", "pharn-loop/*")).toBe("");
    expect(inClone("worktree", "list", "--porcelain")).not.toContain(RUN);
    expect(existsSync(path)).toBe(false);
  });

  test("runs no hook of the repository", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const mark = installHook(repo, "post-checkout");
    const git = createGit(repo.env);
    git.addWorktree(repo.dir, join(repo.stateHome, "run"), BRANCH, git.head(repo.dir));
    expect(existsSync(mark)).toBe(false);
  });

  test("refuses a branch that exists, and creates no worktree", () => {
    const { repo, git, base, path } = withWorktree();
    const other = join(repo.stateHome, "other");
    expect(() => git.addWorktree(repo.dir, other, BRANCH, base)).toThrow();
    expect(existsSync(join(other, "README.md"))).toBe(false);
    // The branch was there before the call: it is kept, at the base, with the worktree that has it checked out.
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
    expect(repo.git("-C", path, "branch", "--show-current").trim()).toBe(BRANCH);
  });

  test("keeps a branch of that name that was there before, at the base and checked out nowhere", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    repo.git("branch", BRANCH, base);
    expect(() => git.addWorktree(repo.dir, join(repo.stateHome, RUN), BRANCH, base)).toThrow(/already exists/);
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
  });

  test("leaves no branch and no worktree when the checkout fails: a required smudge filter that exits 1", () => {
    const repo = createFixtureRepo({ ".gitattributes": "code.txt filter=broken\n", "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.broken.clean", "cat");
    repo.git("config", "filter.broken.smudge", "false");
    repo.git("config", "filter.broken.required", "true");
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    expect(() => git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir))).toThrow(/smudge filter broken failed/);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
    expect(existsSync(path)).toBe(false);
  });

  test("throws what git said, and nothing more, when git fails before it creates the branch", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    // A branch below the run's name blocks it: git fails before it creates the run's branch.
    repo.git("branch", `${BRANCH}/below`, base);
    const path = join(repo.stateHome, "worktrees", RUN);
    let thrown: unknown;
    try {
      git.addWorktree(repo.dir, path, BRANCH, base);
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toMatch(/worktree add/);
    expect(String(thrown)).not.toContain("is kept");
    expect(repo.git("for-each-ref", "--format=%(refname)", "refs/heads/pharn-loop/").trim()).toBe(
      `refs/heads/${BRANCH}/below`,
    );
  });

  test("leaves no branch when the path is already there, and leaves what is there as it was", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "mine.txt"), "mine\n");
    expect(() => git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir))).toThrow(/already exists/);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(readFileSync(join(path, "mine.txt"), "utf8")).toBe("mine\n");
  });

  test("keeps the branch it created, and says so, when git fails and still records a worktree on it", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    // A git that adds the worktree and then fails, as one killed before it removes what it made.
    const bin = join(repo.stateHome, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n"${real}" "$@" || exit $?\ncase " $* " in *" worktree add "*) exit 1 ;; esac\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "worktrees", RUN);
    let thrown: unknown;
    try {
      git.addWorktree(repo.dir, path, BRANCH, base);
    } catch (error) {
      thrown = error;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    expect(message).toContain(`; the branch ${BRANCH} is kept: git still records the worktree `);
    expect(message).toMatch(new RegExp(`/${RUN} on it$`));
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
    expect(repo.git("-C", path, "branch", "--show-current").trim()).toBe(BRANCH);
  });

  test("keeps the branch it created, and says so, when the checkout fails and its worktree cannot be removed", () => {
    const repo = createFixtureRepo({ ".gitattributes": "code.txt filter=broken\n", "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.broken.clean", "cat");
    repo.git("config", "filter.broken.smudge", "false");
    repo.git("config", "filter.broken.required", "true");
    // A git that removes no worktree.
    const bin = join(repo.stateHome, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" worktree remove "*) exit 1 ;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "worktrees", RUN);
    expect(() => git.addWorktree(repo.dir, path, BRANCH, base)).toThrow(
      new RegExp(
        `smudge filter broken failed; the branch ${BRANCH} is kept: git still records the worktree .*/${RUN} on it$`,
      ),
    );
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
    expect(repo.git("-C", path, "branch", "--show-current").trim()).toBe(BRANCH);
  });

  test("keeps the branch it created, and says so, when git cannot delete it", () => {
    const repo = createFixtureRepo({ ".gitattributes": "code.txt filter=broken\n", "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.broken.clean", "cat");
    repo.git("config", "filter.broken.smudge", "false");
    repo.git("config", "filter.broken.required", "true");
    // git holds this lock while it rewrites the packed refs: a ref cannot be deleted meanwhile.
    const packedLock = join(repo.dir, ".git", "packed-refs.lock");
    writeFileSync(packedLock, "");
    onTestFinished(() => rmSync(packedLock, { force: true }));
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    expect(() => git.addWorktree(repo.dir, join(repo.stateHome, RUN), BRANCH, base)).toThrow(
      new RegExp(`smudge filter broken failed; the branch ${BRANCH} is kept: git update-ref .* failed: `),
    );
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
  });
});

describe("what else leads to the run's branch (CORE-1530)", () => {
  const ref = `refs/heads/${BRANCH}`;

  /** A repository with the run's branch at HEAD, and a branch of a person's with a worktree. */
  function withBranch() {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    repo.git("branch", BRANCH);
    const theirs = join(repo.stateHome, "theirs");
    repo.git("worktree", "add", "--quiet", "-b", "theirs", theirs);
    return { repo, git: createGit(repo.env), base: repo.git("rev-parse", "HEAD").trim(), theirs };
  }

  test.each<[string, (repo: FixtureRepo, theirs: string) => void, string]>([
    ["a branch", (repo) => repo.git("symbolic-ref", "refs/heads/main", ref), "refs/heads/main"],
    [
      "a branch, through another name",
      (repo) => {
        repo.git("symbolic-ref", "refs/heads/zz", ref);
        repo.git("symbolic-ref", "refs/heads/main", "refs/heads/zz");
      },
      "refs/heads/main, refs/heads/zz",
    ],
    ["a tag", (repo) => repo.git("symbolic-ref", "refs/tags/v1", ref), "refs/tags/v1"],
    [
      "a remote-tracking branch",
      (repo) => repo.git("symbolic-ref", "refs/remotes/origin/main", ref),
      "refs/remotes/origin/main",
    ],
    [
      "a branch whose file is a link to the run's",
      (repo) => {
        rmSync(join(repo.dir, ".git/refs/heads/main"));
        symlinkSync(join(repo.dir, ".git", ref), join(repo.dir, ".git/refs/heads/main"));
      },
      "the link refs/heads/main",
    ],
    [
      "HEAD of another worktree",
      (repo, theirs) => repo.git("-C", theirs, "symbolic-ref", "HEAD", ref),
      "HEAD of the worktree ",
    ],
    // One branch where the file system does not tell letter case apart.
    [
      "a branch, by the name in capitals (CORE-1643)",
      (repo) => {
        const capitals = `refs/heads/${BRANCH.toUpperCase()}`;
        if (!findsAnyLetterCase()) repo.git("branch", BRANCH.toUpperCase());
        repo.git("symbolic-ref", "refs/heads/main", capitals);
      },
      "refs/heads/main",
    ],
  ])("%s is named, and the branch is not deleted from under it", (_, moves, named) => {
    const { repo, git, base, theirs } = withBranch();
    expect(git.leadTo(repo.dir, BRANCH)).toEqual([]);
    moves(repo, theirs);
    const others = git.leadTo(repo.dir, BRANCH).join(", ");
    // HEAD of the checkout names main.
    expect(others.replace(/, HEAD of the worktree \S+$/, "")).toMatch(new RegExp(`^${named}`));
    expect(() => git.deleteBranch(repo.dir, BRANCH, base)).toThrow(
      `these lead to it, and could name no commit without it: ${others}`,
    );
    expect(repo.git("rev-parse", "main", "HEAD", BRANCH).trim().split("\n")).toEqual([base, base, base]);
    expect(repo.git("-C", theirs, "rev-parse", "HEAD").trim()).toBe(base);
  });

  test("HEAD of the run's own worktree is not named, and with nothing else the branch goes, and it alone", () => {
    const { repo, git, base, theirs } = withBranch();
    repo.git("-C", theirs, "symbolic-ref", "HEAD", ref);
    expect(git.leadTo(repo.dir, BRANCH, theirs)).toEqual([]);
    repo.git("-C", theirs, "symbolic-ref", "HEAD", "refs/heads/theirs");
    git.deleteBranch(repo.dir, BRANCH, base);
    expect(repo.git("for-each-ref", "--format=%(refname) %(objectname)%(symref)").trim().split("\n")).toEqual([
      `refs/heads/main ${base}`,
      `refs/heads/theirs ${base}`,
    ]);
  });

  test("addWorktree keeps the branch when its checkout fails and a program made a person's branch a name for it", () => {
    const repo = createFixtureRepo({ ".gitattributes": "code.txt filter=broken\n", "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.broken.clean", "cat");
    repo.git("config", "filter.broken.smudge", `git symbolic-ref refs/heads/theirs ${ref}; false`);
    repo.git("config", "filter.broken.required", "true");
    repo.git("branch", "theirs");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    expect(() => git.addWorktree(repo.dir, join(repo.stateHome, RUN), BRANCH, base)).toThrow(
      `the branch ${BRANCH} is kept: these lead to it, and could name no commit without it: refs/heads/theirs`,
    );
    expect(repo.git("rev-parse", "theirs", "HEAD").trim().split("\n")).toEqual([base, base]);
  });
});

describe("addWorktree on a base that git's checkout converts (CORE-1370)", () => {
  interface Base {
    repo: FixtureRepo;
    /** Sets `settings` in the repository's own configuration, or in the global one. */
    set: (scope: "local" | "global", settings: Record<string, string>) => void;
    /** Writes and commits `files`, each as git stages it at that moment. */
    commit: (files: Record<string, string>) => void;
    info: (line: string) => void;
    /** Git LFS as test/support/fake-lfs.mjs, with its objects beside the repository. */
    lfs: Record<string, string>;
  }
  const ROT = { "filter.rot.clean": "tr a-z b-za", "filter.rot.smudge": "tr b-za a-z", "filter.rot.required": "true" };
  const STRIP = { "filter.strip.clean": "sed 's/ out//'" };
  const LIKE_NBSTRIPOUT = { "filter.strip.smudge": "cat", "filter.strip.required": "true" };
  const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/;

  function newBase(): Base {
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const global = join(dirname(repo.dir), "gitconfig");
    writeFileSync(global, "");
    repo.env.GIT_CONFIG_GLOBAL = global;
    return {
      repo,
      set: (scope, settings) => {
        for (const [key, value] of Object.entries(settings)) {
          repo.git("config", ...(scope === "global" ? ["--file", global] : ["--local"]), key, value);
        }
      },
      commit: (files) => {
        for (const [path, content] of Object.entries(files)) writeFileSync(join(repo.dir, path), content);
        repo.git("add", ...Object.keys(files));
        repo.git("commit", "--quiet", "--message", "base");
      },
      info: (line) => {
        mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
        writeFileSync(join(repo.dir, ".git", "info", "attributes"), `${line}\n`);
      },
      lfs: fakeLfsSettings(repo),
    };
  }

  /** What addWorktree throws for the base at HEAD, or null; the worktree's path. */
  function add({ repo }: Base, env: NodeJS.ProcessEnv = repo.env): { said: string | null; path: string } {
    const path = join(repo.stateHome, "worktrees", RUN);
    const git = createGit(env);
    try {
      git.addWorktree(repo.dir, path, BRANCH, repo.git("rev-parse", "HEAD").trim());
    } catch (error) {
      return { said: (error as Error).message, path };
    }
    return { said: null, path };
  }

  function expectNothingLeft({ repo }: Base, path: string): void {
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
    expect(existsSync(path)).toBe(false);
  }

  test("takes a base where git splits its index and writes no hash of it, and loses such an index (CORE-1618)", () => {
    const base = newBase();
    base.set("global", { "core.splitIndex": "true", "feature.manyFiles": "true" });

    const { said, path } = add(base);

    expect(said).toBeNull();
    expect(base.repo.git("-C", path, "ls-files")).toBe("README.md\n");
  });

  const UNKNOWN_FILTER =
    /^git wrote "s\.key" with the filter rot: a run takes only what Git LFS and git-crypt convert, /;
  const NOT_AS_COMMITTED =
    /^git wrote "\S+" otherwise than the commit holds it: .* goes in a \.gitattributes the commit holds: /;
  const RECORDED =
    /^git would record "s\.key" otherwise than the base holds it once checked out: .* take the filter out /;
  const PLAIN_SECRET =
    /^the base holds "s\.key" in plaintext, and git would encrypt it with the filter git-crypt at the run's first commit, .* Run git add --renormalize :\/ in the checkout and commit the result, then set it up so .* or take that filter out /;
  /** Commits `content` in plaintext, and then sets up git-crypt for it, whose command line starts with `prefix`. */
  const plainSecret =
    (scope: "global" | "local", prefix = "", content = "secret\n") =>
    ({ repo, set, commit }: Base): void => {
      commit({ "s.key": content });
      commit({ ".gitattributes": "s.key filter=git-crypt\n" });
      mkdirSync(dirname(cryptKey(repo)), { recursive: true });
      writeFileSync(cryptKey(repo), "key\n");
      const program = `${prefix}"${fakeCrypt(repo)}"`;
      set(scope, { "filter.git-crypt.clean": `${program} clean`, "filter.git-crypt.smudge": `${program} smudge` });
    };
  const REFUSED =
    /^git would record "docs\/a\.t" otherwise than the base holds it once checked out: .* Run git add --renormalize :\/ in the checkout, .* and run again/;

  test.each<[string, RegExp, (base: Base) => void]>([
    [
      "an attribute in .git/info/attributes",
      NOT_AS_COMMITTED,
      ({ commit, info }) => {
        commit({ "a.txt": "a\nb\n" });
        info("a.txt text eol=crlf");
      },
    ],
    [
      "a filter of the repository's own configuration that only .git/info/attributes names",
      NOT_AS_COMMITTED,
      ({ set, commit, info }) => {
        commit({ "s.key": "secret\n" });
        set("local", ROT);
        info("s.key filter=rot");
      },
    ],
    ...(["global", "local"] as const).map((scope): [string, RegExp, (base: Base) => void] => [
      `a filter of the ${scope} configuration that is not Git LFS or git-crypt, which the base's own .gitattributes name`,
      UNKNOWN_FILTER,
      ({ set, commit }) => {
        set(scope, ROT);
        commit({ ".gitattributes": "s.key filter=rot\n" });
        commit({ "s.key": "secret\n" });
      },
    ]),
    // The two filters a round runs. No other has git record a file of the base otherwise there (CORE-1616).
    ...(["global", "local"] as const).flatMap((scope): [string, RegExp, (base: Base) => void][] => [
      [
        `Git LFS of the ${scope} configuration over a file committed without it`,
        RECORDED,
        ({ set, commit, lfs }) => {
          commit({ "s.key": "secret\n" });
          commit({ ".gitattributes": "s.key filter=lfs -text\n" });
          set(scope, lfs);
        },
      ],
      [`git-crypt of the ${scope} configuration over a secret in plaintext`, RECORDED, plainSecret(scope)],
      [
        `git-crypt of the ${scope} configuration, not as git-crypt unlock sets it up, over a secret in plaintext`,
        PLAIN_SECRET,
        plainSecret(scope, "env X=1 "),
      ],
      [
        `git-crypt of the ${scope} configuration, not as git-crypt unlock sets it up, over an empty file`,
        PLAIN_SECRET,
        plainSecret(scope, "env X=1 ", ""),
      ],
    ]),
    [
      "git-crypt of the repository's own configuration that only .git/info/attributes names, over a secret in plaintext",
      PLAIN_SECRET,
      (base) => {
        plainSecret("local")(base);
        base.commit({ ".gitattributes": "" });
        base.info("s.key filter=git-crypt");
      },
    ],
  ])("refuses, naming the file, and leaves no branch and no worktree: %s", (_, says, build) => {
    const base = newBase();
    build(base);
    const { said, path } = add(base);
    expect(said).toMatch(says);
    expectNothingLeft(base, path);
  });

  test.each(["global", "local"] as const)(
    "takes a base with a secret in plaintext under git-crypt of the %s configuration once what the refusal says is done, and starts no clean filter to refuse it (CORE-1616)",
    (scope) => {
      const base = newBase();
      const { repo, set } = base;
      // Its clean command alone: git runs the smudge one at the checkout, before the base is judged.
      const started = join(dirname(repo.dir), "started");
      plainSecret(scope, "env X=1 ")(base);
      set(scope, { "filter.git-crypt.clean": `echo >> '${started}'; "${fakeCrypt(repo)}" clean` });
      const refused = add(base);
      expect(refused.said).toMatch(PLAIN_SECRET);
      expectNothingLeft(base, refused.path);
      expect(existsSync(started)).toBe(false);
      // Encrypted by the filter that is there: `git-crypt unlock` refuses the checkout while git shows the file changed.
      repo.git("add", "--renormalize", ":/");
      repo.git("commit", "--quiet", "--message", "encrypted");
      expect(repo.git("status", "--porcelain")).toBe("");
      const program = `"${fakeCrypt(repo)}"`;
      set(scope, { "filter.git-crypt.clean": `${program} clean`, "filter.git-crypt.smudge": `${program} smudge` });
      expect(repo.git("cat-file", "blob", "HEAD:s.key")).toMatch(/^\0GITCRYPT\0/);
      const { said, path } = add(base);
      expect(said).toBeNull();
      expect(readFileSync(join(path, "s.key"), "utf8")).toBe("secret\n");
    },
  );

  test.each(["local", "global"] as const)(
    "takes the base as it is, and once the output of git add --renormalize . is committed, and starts no filter of the %s configuration that only cleans (CORE-1532, CORE-1616)",
    (scope) => {
      const base = newBase();
      base.commit({ "a.t": "a out\n" });
      // It writes a file beside the one it cleans, as a filter in Python leaves a __pycache__.
      base.set(scope, { "filter.strip.clean": `${STRIP["filter.strip.clean"]}; echo > planted` });
      base.info("*.t filter=strip");
      const was = add(base);
      expect(was.said).toBeNull();
      expect(readFileSync(join(was.path, "a.t"), "utf8")).toBe("a out\n");
      expect(readdirSync(was.path).sort()).toEqual([".git", "README.md", "a.t"]);
      base.repo.git("worktree", "remove", "--force", was.path);
      base.repo.git("branch", "--quiet", "-D", BRANCH);
      base.repo.git("add", "--renormalize", ".");
      base.repo.git("commit", "--quiet", "--message", "renormalized");
      const { said, path } = add(base);
      expect(said).toBeNull();
      expect(readFileSync(join(path, "a.t"), "utf8")).toBe("a\n");
      expect(readdirSync(path).sort()).toEqual([".git", "README.md", "a.t"]);
    },
  );

  test.each<[string, (repo: FixtureRepo) => void]>([
    ["from a directory below the top", () => {}],
    ["in a sparse checkout that leaves the file out", (repo) => repo.git("sparse-checkout", "set", "src")],
    ["in one with patterns of its own", (repo) => repo.git("sparse-checkout", "set", "--no-cone", "/*", "!/docs/")],
    [
      "on a release tag",
      (repo) => {
        repo.git("tag", "v1");
        repo.git("checkout", "--quiet", "--detach", "v1");
      },
    ],
  ])("takes the base once what the refusal says is done, %s (CORE-1532)", (_, checkout) => {
    const base = newBase();
    const { repo } = base;
    for (const dir of ["docs", "src"]) mkdirSync(join(repo.dir, dir));
    base.commit({ "docs/a.t": "a\r\nb\r\n", "src/b.txt": "b\n" });
    base.commit({ ".gitattributes": "*.t text\n" });
    checkout(repo);
    const refused = add(base);
    expect(refused.said).toMatch(REFUSED);
    expectNothingLeft(base, refused.path);
    repo.git("sparse-checkout", "disable");
    repo.git("-C", join(repo.dir, "src"), "add", "--renormalize", ":/");
    repo.git("commit", "--quiet", "--message", "renormalized");
    const { said, path } = add(base);
    expect(said).toBeNull();
    expect(readFileSync(join(path, "docs/a.t"), "utf8")).toBe("a\nb\n");
  });

  test("names a file git would record otherwise though its stat in the worktree's index says it is unchanged", () => {
    // git hashes a file again only when its stat differs from the index's or is as new as the index (CORE-1390). The
    // time a long checkout ends at is put after every file's here by a git that waits: every file then looks clean.
    const base = newBase();
    base.commit({ "a.txt": "a\r\nb\r\n" });
    base.commit({ ".gitattributes": "*.txt text\n" });
    const bin = join(base.repo.stateHome, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { env: base.repo.env, encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" reset --hard "*) "${real}" "$@" || exit $?; ` +
        `touch -t 203001010000 "$("${real}" rev-parse --git-path index)"; exit 0 ;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const { said, path } = add(base, { ...base.repo.env, PATH: `${bin}:${base.repo.env.PATH}` });
    expect(said).toMatch(/^git would record "a\.txt" otherwise than the base holds it once checked out: /);
    expectNothingLeft(base, path);
  });

  /** Commits each of `entries`, its path and content, to the base from the index alone. */
  function commitFromIndex({ repo }: Base, entries: Record<string, string>): void {
    const call = { cwd: repo.dir, env: repo.env, encoding: "utf8" } as const;
    for (const [path, input] of Object.entries(entries)) {
      const blob = execFileSync("git", ["hash-object", "-w", "--no-filters", "--stdin"], { ...call, input }).trim();
      repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    }
    repo.git("commit", "--quiet", "--message", "a pair");
  }

  test("refuses two paths the file system takes for one, naming both and no attribute, and takes them where it does not (CORE-1372)", () => {
    const base = newBase();
    commitFromIndex(base, { "Impl.js": "first\n", "impl.js": "last\n" });
    writeFileSync(join(base.repo.stateHome, "Folds"), "");
    const folds = existsSync(join(base.repo.stateHome, "folds"));
    // The required macOS job cannot take the other branch unseen.
    if (process.platform === "darwin") expect(folds).toBe(true);
    const { said, path } = add(base);
    if (folds) {
      expect(said).toBe(
        'git wrote "Impl.js" otherwise than the commit holds it: the file system takes "Impl.js" and "impl.js" for one ' +
          "path, and holds only one of the two. Rename one, or run on a file system that tells them apart, as Linux's do",
      );
      expectNothingLeft(base, path);
    } else {
      expect(said).toBeNull();
      expect(readFileSync(join(path, "Impl.js"), "utf8")).toBe("first\n");
      expect(readFileSync(join(path, "impl.js"), "utf8")).toBe("last\n");
    }
  });

  test("names both, not the filter, when a filter that no round runs leaves each as it is (CORE-1372)", () => {
    const base = newBase();
    base.set("global", { "filter.fmt.clean": "cat", "filter.fmt.smudge": "cat" });
    base.commit({ ".gitattributes": "*.js filter=fmt\n" });
    commitFromIndex(base, { "Impl.js": "first\n", "impl.js": "last\n" });
    const { said } = add(base);
    if (process.platform === "darwin")
      expect(said).toContain('the file system takes "Impl.js" and "impl.js" for one path');
    else expect(said).toBeNull();
  });

  test("takes two paths that differ only in letter case with the same contents, wherever it runs (CORE-1372)", () => {
    const base = newBase();
    commitFromIndex(base, { "Impl.js": "same\n", "impl.js": "same\n" });
    const { said, path } = add(base);
    expect(said).toBeNull();
    for (const name of ["Impl.js", "impl.js"]) expect(readFileSync(join(path, name), "utf8")).toBe("same\n");
  });

  test("reads the worktree, not the checkout that GIT_DIR and GIT_WORK_TREE name", () => {
    const base = newBase();
    base.commit({ "a.txt": "a\r\nb\r\n" });
    base.commit({ ".gitattributes": "*.txt text\n" });
    const index = readFileSync(join(base.repo.dir, ".git", "index"));
    const env = { ...base.repo.env, GIT_DIR: join(base.repo.dir, ".git"), GIT_WORK_TREE: base.repo.dir };
    const { said, path } = add(base, env);
    expect(said).toMatch(/^git would record "a\.txt" otherwise /);
    expect(readFileSync(join(base.repo.dir, ".git", "index")).equals(index)).toBe(true);
    expectNothingLeft(base, path);
  });

  test.each<[string, (base: Base) => void, string, string | RegExp]>([
    [
      "attributes the base commits, with core.autocrlf set",
      ({ set, commit }) => {
        commit({ ".gitattributes": "* text=auto eol=crlf\n", "a.txt": "a\nb\n" });
        set("local", { "core.autocrlf": "true" });
      },
      "a.txt",
      "a\r\nb\r\n",
    ],
    [
      "ident the base commits",
      ({ commit }) => commit({ ".gitattributes": "id.txt ident\n", "id.txt": "$Id$\n" }),
      "id.txt",
      /^\$Id: /,
    ],
    [
      "core.autocrlf=input",
      ({ set, commit }) => {
        commit({ "a.txt": "a\nb\n" });
        set("local", { "core.autocrlf": "input" });
      },
      "a.txt",
      "a\nb\n",
    ],
    [
      "CRLF line ends under * text=auto, which git leaves as they are",
      ({ commit }) => {
        commit({ "a.txt": "a\r\nb\r\n" });
        commit({ ".gitattributes": "* text=auto\n" });
      },
      "a.txt",
      "a\r\nb\r\n",
    ],
    [
      "Git LFS in git's global configuration",
      ({ set, commit, lfs }) => {
        set("global", lfs);
        commit({ ".gitattributes": "*.bin filter=lfs -text\n" });
        commit({ "d.bin": "content\n" });
      },
      "d.bin",
      "content\n",
    ],
    [
      "Git LFS in both git's global and the repository's own configuration",
      ({ set, commit, lfs }) => {
        set("global", lfs);
        set("local", lfs);
        commit({ ".gitattributes": "*.bin filter=lfs -text\n" });
        commit({ "d.bin": "content\n" });
      },
      "d.bin",
      "content\n",
    ],
    [
      "Git LFS pointers where no configuration sets Git LFS",
      ({ repo, set, commit, lfs }) => {
        set("local", lfs);
        commit({ ".gitattributes": "*.bin filter=lfs -text\n" });
        commit({ "d.bin": "content\n" });
        repo.git("config", "--local", "--remove-section", "filter.lfs");
      },
      "d.bin",
      POINTER,
    ],
    [
      "a filter of the repository's own configuration that changes nothing",
      ({ set, commit }) => {
        set("local", { "filter.same.clean": "cat", "filter.same.smudge": "cat" });
        commit({ ".gitattributes": "*.t filter=same\n", "a.t": "a\n" });
      },
      "a.t",
      "a\n",
    ],
    [
      "Git LFS only in the repository's own configuration",
      ({ set, commit, lfs }) => {
        set("local", lfs);
        commit({ ".gitattributes": "*.bin filter=lfs -text\n" });
        commit({ "d.bin": "content\n" });
      },
      "d.bin",
      "content\n",
    ],
    [
      "core.autocrlf=true, with the line ends the commit holds",
      ({ set, commit }) => {
        commit({ "a.txt": "a\nb\n" });
        set("local", { "core.autocrlf": "true" });
      },
      "a.txt",
      "a\nb\n",
    ],
    [
      "a clean filter alone of the repository's own configuration, over a file committed without it",
      ({ set, commit }) => {
        commit({ "a.t": "a out\n" });
        commit({ ".gitattributes": "*.t filter=strip\n" });
        set("local", STRIP);
      },
      "a.t",
      "a out\n",
    ],
    // The run delivers it so, as with the same filter in the repository's own configuration (CORE-1616).
    ...(
      [
        ["over a file committed without it", STRIP, "the commit"],
        // As nbstripout sets its filter up: `smudge = cat` writes the file at a checkout, unchanged.
        ["that is required, with a smudge that changes nothing", { ...STRIP, ...LIKE_NBSTRIPOUT }, "the commit"],
        // As `nbstripout --install --global` does: the global attributes file names it, and the commit does not.
        ["that the global attributes file names", { ...STRIP, ...LIKE_NBSTRIPOUT }, "the global attributes file"],
        ["that only .git/info/attributes names", STRIP, ".git/info/attributes"],
        [
          "that is required, whose program is not there",
          { ...LIKE_NBSTRIPOUT, "filter.strip.clean": ".venv/bin/strip" },
          "the commit",
        ],
      ] as const
    ).map(([what, settings, names]): [string, (base: Base) => void, string, string] => [
      `a clean filter of git's global configuration ${what}`,
      ({ repo, set, commit, info }) => {
        commit({ "a.t": "a out\n" });
        const rule = "*.t filter=strip\n";
        const attributes = join(dirname(repo.dir), "attributes");
        if (names === "the commit") commit({ ".gitattributes": rule });
        else if (names === ".git/info/attributes") info(rule);
        else writeFileSync(attributes, rule);
        set("global", { ...settings, "core.attributesFile": attributes });
      },
      "a.t",
      "a out\n",
    ]),
    // As `nbstripout --install` does (CORE-1532).
    [
      "a required clean filter of the repository's own configuration that only .git/info/attributes names, over the same file",
      ({ set, commit, info }) => {
        commit({ "a.t": "a out\n" });
        set("local", { ...STRIP, "filter.strip.smudge": "cat", "filter.strip.required": "true" });
        info("*.t filter=strip");
      },
      "a.t",
      "a out\n",
    ],
    // The setup command may make its program (CORE-1532).
    [
      "a required clean filter whose program is not there",
      ({ set, commit, info }) => {
        commit({ "a.t": "a out\n" });
        set("local", { "filter.x.clean": ".venv/bin/strip", "filter.x.smudge": "cat", "filter.x.required": "true" });
        info("*.t filter=x");
      },
      "a.t",
      "a out\n",
    ],
    [
      "a clean filter of the repository's own configuration that changes no file of the base",
      ({ set, commit }) => {
        set("local", { ...STRIP, "filter.strip.smudge": "cat", "filter.strip.required": "true" });
        commit({ ".gitattributes": "*.t filter=strip\n", "a.t": "a out\n" });
      },
      "a.t",
      "a\n",
    ],
    [
      "a clean filter of the repository's own configuration that no attributes give a file of the base",
      ({ set, commit }) => {
        commit({ ".gitattributes": "*.other filter=strip\n", "a.t": "a out\n" });
        set("local", STRIP);
      },
      "a.t",
      "a out\n",
    ],
  ])("checks the base out: %s", (_, build, path, holds) => {
    const base = newBase();
    build(base);
    const added = add(base);
    expect(added.said).toBeNull();
    const content = readFileSync(join(added.path, path), "utf8");
    if (typeof holds === "string") expect(content).toBe(holds);
    else expect(content).toMatch(holds);
  });

  test("checks a base with a submodule and a sparse checkout out", () => {
    const base = newBase();
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    base.repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
    base.commit({ "a.txt": "a\n" });
    base.repo.git("sparse-checkout", "set", "--no-cone", "/*", "!/a.txt");
    const added = add(base);
    expect(added.said).toBeNull();
    expect(readFileSync(join(added.path, "a.txt"), "utf8")).toBe("a\n");
  });
});

describe("two names that differ only in letter case, under core.ignoreCase=true (CORE-1372)", () => {
  /** A volume of macOS that tells letter case apart, until the test ends. Skips the test where none can be made. */
  function lettersApart(skip: (condition: boolean, note: string) => void): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-volume-")));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const [image, volume] = [join(dir, "letters.dmg"), join(dir, "letters")];
    mkdirSync(volume);
    const hdiutil = (...args: string[]): boolean => spawnSync("hdiutil", args).status === 0;
    const create = ["create", "-quiet", "-size", "20m", "-fs", "Case-sensitive APFS", "-volname", "letters", image];
    skip(!hdiutil(...create), "hdiutil makes no case-sensitive volume here");
    // Before the directory is removed: what is registered last runs first.
    onTestFinished(() => void hdiutil("detach", "-quiet", "-force", volume));
    skip(!hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", volume, image), "hdiutil mounts no volume here");
    return volume;
  }

  /**
   * A run's worktree whose repository sets core.ignoreCase and whose base holds src/impl.js and src/Dir/a.js; on `volume`
   * (lettersApart), where one is given.
   */
  function ignoringCase(volume?: string): Setup & { apart: boolean; paths: () => string[] } {
    const repo = createFixtureRepo({ "src/impl.js": "base\n", "src/Dir/a.js": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "core.ignoreCase", "true");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    const within = volume ?? join(repo.stateHome, "worktrees");
    const path = join(within, RUN);
    git.addWorktree(repo.dir, path, BRANCH, base);
    const apart = !existsSync(join(path, "SRC"));
    // The required macOS job cannot take the other branch unseen.
    if (process.platform === "darwin") expect(apart).toBe(volume !== undefined);
    const paths = (): string[] => repo.git("-C", path, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n");
    return { repo, git, base, within, path, apart, paths };
  }

  test("a file beside a tracked one is in the work tree's id, and in the commit where they are two", async () => {
    const { git, path, apart, paths } = ignoringCase();
    const was = git.tree(path);
    writeFileSync(join(path, "src/Impl.js"), "new\n");
    expect(git.tree(path)).not.toBe(was);
    await git.commitAll(path, "turn");
    expect(paths()).toEqual(["src/Dir/a.js", ...(apart ? ["src/Impl.js"] : []), "src/impl.js"]);
  });

  test("a .GIT that a turn links to .git does not pass for a file system that takes the two for one", () => {
    const { git, path, apart } = ignoringCase();
    if (!apart) return expect(existsSync(join(path, ".GIT"))).toBe(true);
    linkSync(join(path, ".git"), join(path, ".GIT"));
    // git takes no such path into an index, which it says only when it does not take it for .git.
    expect(() => git.tree(path)).toThrow("invalid path '.GIT'");
  });

  test.each<[string, (setup: ReturnType<typeof ignoringCase>) => void]>([
    ["", () => {}],
    [
      ", with a clean filter that no round runs",
      ({ repo }) => {
        mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
        writeFileSync(join(repo.dir, ".git/info/attributes"), "*.js filter=x\n");
        repo.git("config", "filter.x.clean", "cat");
      },
    ],
    [", where the person sets core.ignoreCase to false", ({ repo }) => repo.git("config", "core.ignoreCase", "false")],
    [
      ", which the turn committed",
      ({ repo, path }) => {
        repo.git("-C", path, "add", "--all");
        repo.git("-C", path, "commit", "--quiet", "--allow-empty", "--message", "the turn's own");
      },
    ],
  ])("a file and a directory renamed on disk are in the commit by their new names%s (CORE-1601)", async (_, sets) => {
    const setup = ignoringCase();
    const { git, base, path, paths } = setup;
    renameSync(join(path, "src/impl.js"), join(path, "src/Impl.js"));
    renameSync(join(path, "src/Dir"), join(path, "src/dir"));
    sets(setup);
    await git.commitAll(path, "turn", undefined, base);
    expect(paths()).toEqual(["src/Impl.js", "src/dir/a.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  // Two entries of one file, which the look at a name on disk takes for one that was renamed.
  test("a hard link to a file under its name in another letter case is in the commit beside it where they are two (CORE-1601)", async ({
    skip,
  }) => {
    const { git, base, path, apart, paths } = ignoringCase();
    skip(!apart, "the file system does not tell letter case apart");
    linkSync(join(path, "src/impl.js"), join(path, "src/Impl.js"));
    await git.commitAll(path, "turn", undefined, base);
    expect(paths()).toEqual(["src/Dir/a.js", "src/Impl.js", "src/impl.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  // `git add` does not take back a file that git ignores.
  test("so is one beside a file that git tracks and ignores, and neither is taken for the other (CORE-1601)", async ({
    skip,
  }) => {
    const { git, base, path, apart, paths } = ignoringCase(
      process.platform === "darwin" ? lettersApart(skip) : undefined,
    );
    skip(!apart, "the file system does not tell letter case apart");
    writeFileSync(join(path, ".gitignore"), "src/impl.js\n/src/Dir/\n");
    linkSync(join(path, "src/impl.js"), join(path, "src/Impl.js"));
    mkdirSync(join(path, "src/dir"));
    linkSync(join(path, "src/Dir/a.js"), join(path, "src/dir/a.js"));
    await git.commitAll(path, "turn", undefined, base);
    expect(paths()).toEqual([".gitignore", "src/Dir/a.js", "src/Impl.js", "src/dir/a.js", "src/impl.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  test("a file renamed and renamed back leaves the commit with the base's tree (CORE-1601)", async () => {
    const { git, base, path } = ignoringCase();
    for (const [from, to] of [
      ["impl.js", "Impl.js"],
      ["Impl.js", "impl.js"],
    ] as const) {
      renameSync(join(path, "src", from), join(path, "src", to));
    }
    await git.commitAll(path, "turn");
    expect(git.treeId(path, "HEAD")).toBe(git.treeId(path, base));
  });

  /** The same, at a commit that holds src/Dir/a.js and src/dir/b.js: where the file system folds them, in one directory. */
  function withPair(): ReturnType<typeof ignoringCase> {
    const setup = ignoringCase();
    const { repo, git, path } = setup;
    const blob = repo.git("rev-parse", "HEAD:src/Dir/a.js").trim();
    repo.git("-C", path, "update-index", "--add", "--cacheinfo", `100644,${blob},src/dir/b.js`);
    repo.git("-C", path, "commit", "--quiet", "--message", "a pair");
    git.checkOutAlone(repo.dir, path, { keep: [], before: "HEAD", setAside: false });
    return { ...setup, base: git.head(path) };
  }

  test.each(["true", "false"])(
    "a pair of directories the base holds stays, and so does what a turn edits there, with core.ignoreCase=%s (CORE-1601)",
    async (value) => {
      const { repo, git, base, path, paths } = withPair();
      repo.git("config", "core.ignoreCase", value);
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
      writeFileSync(join(path, "src/dir/b.js"), "b\n");
      await git.commitAll(path, "turn", undefined, base);
      expect(paths()).toEqual(["src/Dir/a.js", "src/dir/b.js", "src/impl.js"]);
      expect(repo.git("-C", path, "show", "HEAD:src/dir/b.js")).toBe("b\n");
    },
  );

  // The disk keeps the old name of the directory where the two are one, until the next round's checkout.
  test.each([
    ["", false],
    [" and commits it", true],
  ])(
    "a pair that a turn makes one directory with git mv%s is so in the commit, and in the tree id read after it (CORE-1601)",
    async (_, commits) => {
      const { repo, git, base, path, paths } = withPair();
      repo.git("-C", path, "mv", "src/Dir/a.js", "src/dir/a.js");
      if (commits) repo.git("-C", path, "commit", "--quiet", "--message", "the turn's own");
      await git.commitAll(path, "turn", undefined, base);
      expect(paths()).toEqual(["src/dir/a.js", "src/dir/b.js", "src/impl.js"]);
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    },
  );

  // The disk has the name the checkout gave it, so the turn renamed nothing there.
  test.each([
    ["", false],
    [" and commits", true],
  ])(
    "a file that a turn renames in the index alone%s is renamed in the commit, and in the tree id read after it (CORE-1601)",
    async (_, commits) => {
      const { repo, git, base, path, apart, paths } = ignoringCase();
      const blob = repo.git("rev-parse", "HEAD:src/impl.js").trim();
      repo.git("-C", path, "update-index", "--force-remove", "src/impl.js");
      repo.git("-C", path, "update-index", "--add", "--cacheinfo", `100644,${blob},src/Impl.js`);
      if (commits) repo.git("-C", path, "commit", "--quiet", "--message", "the turn's own");
      await git.commitAll(path, "turn", undefined, base);
      // Where the two names are two files, the disk has no src/Impl.js.
      expect(paths()).toEqual(["src/Dir/a.js", apart ? "src/impl.js" : "src/Impl.js"]);
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    },
  );

  // `git mv` leaves the directory under its old name on disk, where the two are one.
  test.each([
    ["", false],
    [" and commits", true],
  ])(
    "a file that a turn moves with git mv to its directory's name in another letter case%s is there in the commit, and in that of the next turn (CORE-1601)",
    async (_, commits) => {
      const { repo, git, base, path, paths } = ignoringCase();
      mkdirSync(join(path, "src/dir"), { recursive: true });
      repo.git("-C", path, "mv", "src/Dir/a.js", "src/dir/a.js");
      if (commits) repo.git("-C", path, "commit", "--quiet", "--message", "the turn's own");
      await git.commitAll(path, "turn", undefined, base);
      expect(paths()).toEqual(["src/dir/a.js", "src/impl.js"]);
      // With no round between, the disk still has the old name, which the next turn finds there.
      const known = await git.unlisted(path);
      await git.commitAll(path, "turn", undefined, git.head(path), undefined, undefined, undefined, known);
      expect(paths()).toEqual(["src/dir/a.js", "src/impl.js"]);
    },
  );

  test("a directory renamed on disk is whole in the commit, with a file in it that git tracks and ignores (CORE-1601)", async () => {
    const { repo, git, path, apart, paths } = ignoringCase();
    writeFileSync(join(path, ".gitignore"), "gen.json\n");
    writeFileSync(join(path, "src/Dir/gen.json"), "{}\n");
    repo.git("-C", path, "add", "--force", ".gitignore", "src/Dir/gen.json");
    repo.git("-C", path, "commit", "--quiet", "--message", "ignored");
    renameSync(join(path, "src/Dir"), join(path, "src/dir"));
    await git.commitAll(path, "turn");
    // Where the two are two, git sees the file gone, and ignores the new one.
    const ignored = apart ? [] : ["src/dir/gen.json"];
    expect(paths()).toEqual([".gitignore", "src/dir/a.js", ...ignored, "src/impl.js"]);
  });

  test("a directory with a submodule in it keeps its name in the commit where the two are one (CORE-1601)", async ({
    skip,
  }) => {
    const { repo, git, path, apart, paths } = ignoringCase();
    skip(apart, "the file system tells letter case apart");
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    const add = ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "src/Dir/lib"];
    repo.git("-C", path, ...add);
    repo.git("-C", path, "commit", "--quiet", "--message", "a submodule");
    renameSync(join(path, "src/Dir"), join(path, "src/dir"));
    await git.commitAll(path, "turn");
    expect(paths()).toEqual([".gitmodules", "src/Dir/a.js", "src/Dir/lib", "src/impl.js"]);
  });

  test("a file renamed on disk before the turn, as a setup command can, keeps its name in the commit where the two are one (CORE-1601)", async () => {
    const { git, base, path, apart, paths } = ignoringCase();
    renameSync(join(path, "src/impl.js"), join(path, "src/Impl.js"));
    const known = await git.unlisted(path);
    expect([...known]).toEqual(["src/Impl.js"]);
    renameSync(join(path, "src/Dir"), join(path, "src/dir"));
    await git.commitAll(path, "turn", undefined, base, undefined, undefined, undefined, known);
    expect(paths()).toEqual([apart ? "src/Impl.js" : "src/dir/a.js", apart ? "src/dir/a.js" : "src/impl.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  test("a file that a turn renames in a directory renamed before it stays beside the others of that one (CORE-1601)", async () => {
    const { repo, git, path, apart, paths } = ignoringCase();
    writeFileSync(join(path, "src/Dir/b.js"), "b\n");
    repo.git("-C", path, "add", "src/Dir/b.js");
    repo.git("-C", path, "commit", "--quiet", "--message", "two in it");
    const base = git.head(path);
    renameSync(join(path, "src/Dir"), join(path, "src/dir"));
    const known = await git.unlisted(path);
    renameSync(join(path, "src/dir/a.js"), join(path, "src/dir/A.js"));
    await git.commitAll(path, "turn", undefined, base, undefined, undefined, undefined, known);
    // Where the two are one, the directory keeps the name it has in the base.
    const dir = apart ? "src/dir" : "src/Dir";
    expect(paths()).toEqual([`${dir}/A.js`, `${dir}/b.js`, "src/impl.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  test("a new file that a pattern of .gitignore matches in another letter case alone is in the commit with core.ignoreCase=false (CORE-1601)", async () => {
    const { repo, git, path, paths } = ignoringCase();
    repo.git("config", "core.ignoreCase", "false");
    writeFileSync(join(path, ".gitignore"), "Logs/\n");
    mkdirSync(join(path, "src/logs"));
    writeFileSync(join(path, "src/logs/index.js"), "new\n");
    await git.commitAll(path, "turn");
    expect(paths()).toEqual([".gitignore", "src/Dir/a.js", "src/impl.js", "src/logs/index.js"]);
  });

  // git opens a `.gitignore` to list the files it does not track, and waits for a writer that never comes (CORE-1546).
  test.each([
    ["", false],
    [", with a clean filter", true],
  ])(
    "a FIFO in place of a .gitignore ends the commit and the look before a turn at their limit%s",
    async (_, filter) => {
      const { repo, git, base, path } = ignoringCase();
      if (filter) repo.git("config", "filter.x.clean", "cat");
      const fifo = join(path, "src/.gitignore");
      const written = join(repo.stateHome, "written");
      execFileSync("mkfifo", [fifo]);
      // Written in the end, so that a git with no limit fails the test and does not hold it for ever.
      const writes = 'sleep 15; : > "$1"; while :; do : > "$0"; done';
      const writer = spawn("sh", ["-c", writes, fifo, written], { stdio: "ignore" });
      onTestFinished(() => void writer.kill("SIGKILL"));
      await expect(git.commitAll(path, "turn", undefined, base, 1000)).rejects.toThrow("killed at its limit of 1s");
      expect(git.head(path)).toBe(base);
      expect(existsSync(written)).toBe(false);
      await expect(git.unlisted(path, 1000)).rejects.toThrow("killed at its limit of 1s");
      expect(existsSync(written)).toBe(false);
    },
  );
});

describe("a file the base holds under a decomposed name (CORE-1601)", () => {
  const [DECOMPOSED, COMPOSED] = ["src/cafe\u0301.js", "src/caf\u00e9.js"];

  /** A repository whose base holds it, put there by the index alone: git on macOS composes a name it is given. */
  function decomposed({ files = {}, within }: { files?: Record<string, string>; within?: string } = {}) {
    const repo = createFixtureRepo({ "a.js": "a\n", ...files });
    onTestFinished(repo.cleanup);
    const call = { cwd: repo.dir, env: repo.env, encoding: "utf8" } as const;
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { ...call, input: "base\n" }).trim();
    const records = ["update-index", "--add", "-z", "--index-info"];
    execFileSync("git", records, { ...call, input: `100644 ${blob}\t${DECOMPOSED}\0` });
    repo.git("commit", "--quiet", "--message", "decomposed");
    const git = createGit(repo.env, { fetches: true });
    const path = join(within ?? repo.stateHome, "worktrees", RUN);
    const add = () => git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    const paths = () =>
      repo.git("-C", path, "ls-tree", "-r", "-z", "--name-only", "HEAD", "src").split("\0").filter(Boolean);
    const renames = async () => {
      renameSync(join(path, DECOMPOSED), join(path, "src/x.js"));
      renameSync(join(path, "src/x.js"), join(path, COMPOSED));
      await git.commitAll(path, "turn");
    };
    return { repo, git, path, add, paths, renames };
  }

  test("is taken by run, and stays under that name when a turn edits it and adds a file under a composed one", async () => {
    const { git, path, add, paths } = decomposed();
    add();
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    writeFileSync(join(path, DECOMPOSED), "edited\n");
    writeFileSync(join(path, "src/th\u00e9.js"), "new\n");
    await git.commitAll(path, "turn");
    expect(paths()).toEqual([DECOMPOSED, "src/th\u00e9.js"]);
    expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
  });

  test("stays where a clean filter that no round runs covers it", async () => {
    const { repo, git, path, add, paths } = decomposed({ files: { ".gitattributes": "*.js filter=x\n" } });
    repo.git("config", "filter.x.clean", "cat");
    add();
    writeFileSync(join(path, "a.js"), "b\n");
    await git.commitAll(path, "turn");
    expect(paths()).toEqual([DECOMPOSED]);
    expect(readFileSync(join(path, DECOMPOSED), "utf8")).toBe("base\n");
  });

  test("takes the composed name when a turn renames it so", async () => {
    const { add, paths, renames } = decomposed();
    add();
    await renames();
    expect(paths()).toEqual([COMPOSED]);
  });

  // Such a volume tells letter case apart, and still takes the two Unicode forms of a name for one.
  test.runIf(process.platform === "darwin")(
    "takes the composed name on a case-sensitive volume too, and no second one",
    async ({ skip }) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-volume-")));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const [image, within] = [join(dir, "letters.dmg"), join(dir, "letters")];
      mkdirSync(within);
      const hdiutil = (...args: string[]): boolean => spawnSync("hdiutil", args).status === 0;
      const create = ["create", "-quiet", "-size", "20m", "-fs", "Case-sensitive APFS", "-volname", "letters", image];
      skip(!hdiutil(...create), "hdiutil makes no case-sensitive volume here");
      // Before the directory is removed: what is registered last runs first.
      onTestFinished(() => void hdiutil("detach", "-quiet", "-force", within));
      skip(!hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", within, image), "hdiutil mounts no volume here");
      const { path, add, paths, renames } = decomposed({ within });
      add();
      expect([existsSync(join(path, "SRC")), existsSync(join(path, COMPOSED))]).toEqual([false, true]);
      await renames();
      expect(paths()).toEqual([COMPOSED]);
    },
  );
});

describe("commitAll", () => {
  test("kills what a filter leaves running in the background, and nothing else of the driver's own process group", async () => {
    const { git, path, repo } = withWorktree();
    const pids = join(repo.stateHome, "pids");
    const info = join(repo.dir, ".git/info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "attributes"), "README.md filter=x\n");
    // Each start of the filter leaves a process that holds none of git's streams, so git does not wait for it.
    repo.git("config", "filter.x.clean", `cat; sleep 30 < /dev/null > /dev/null 2>&1 & echo $! >> '${pids}'`);
    // Another process of the driver's group, as the `tee` of a person's `pharn-loop run | tee log` is.
    const tee = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      tee.kill("SIGKILL");
    });
    writeFileSync(join(path, "README.md"), "# changed\n");

    await git.commitAll(path, "pharn-loop: iteration 1 (build)");

    // The filter ran, and its output was committed.
    expect(repo.git("-C", path, "show", "HEAD:README.md")).toBe("# changed\n");
    const left = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    onTestFinished(() => {
      for (const pid of left) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(left.length).toBeGreaterThan(0);
    await waitFor(() => left.every((pid) => !isAlive(pid)), "what the filter left running to be gone");
    expect(isAlive(tee.pid as number)).toBe(true);
  });

  test("commits every change, untracked files included, on the run's branch", async () => {
    const { git, base, path, repo } = withWorktree();
    writeFileSync(join(path, "README.md"), "# changed\n");
    writeFileSync(join(path, "new.txt"), "new\n");

    await git.commitAll(path, "pharn-loop: iteration 1 (build)");

    const head = git.head(path);
    expect(repo.git("-C", path, "rev-parse", `${head}^`).trim()).toBe(base);
    expect(repo.git("-C", path, "diff", "--name-only", `${base}...${head}`)).toBe("README.md\nnew.txt\n");
    expect(repo.git("-C", path, "status", "--porcelain")).toBe("");
    expect(repo.git("-C", path, "log", "-1", "--format=%s").trim()).toBe("pharn-loop: iteration 1 (build)");
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(head);
  });

  test("commits an edit to a file marked assume-unchanged or skip-worktree, as the work tree's tree id reads it", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", "b.txt": "b\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    repo.git("-C", path, "update-index", "--assume-unchanged", "a.txt");
    repo.git("-C", path, "update-index", "--skip-worktree", "b.txt");
    writeFileSync(join(path, "a.txt"), "a edited\n");
    writeFileSync(join(path, "b.txt"), "b edited\n");
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    expect(repo.git("show", `${BRANCH}:a.txt`)).toBe("a edited\n");
    expect(repo.git("show", `${BRANCH}:b.txt`)).toBe("b edited\n");
    expect(git.tree(path)).toBe(repo.git("rev-parse", `${BRANCH}^{tree}`).trim());
  });

  test("commits where a submodule set to ignore = all is, as the tree id reads it, and no file git ignores", async () => {
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    const repo = createFixtureRepo({ ".gitignore": "*.log\nlab\n" });
    onTestFinished(repo.cleanup);
    // A name with a pathspec's wildcard, beside a submodule and an ignored file it matches: only its own path is staged.
    for (const path of ["l*b", "lib"]) {
      repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, path);
      repo.git("config", "-f", ".gitmodules", `submodule.${path}.ignore`, "all");
    }
    repo.git("commit", "--quiet", "--all", "--message", "add the submodules");
    const identity = ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid"];
    repo.git("-C", "l*b", ...identity, "commit", "--quiet", "--allow-empty", "--message", "the same files");
    for (const file of ["debug.log", "lab"]) writeFileSync(join(repo.dir, file), "ignored\n");
    const git = createGit(repo.env);
    const base = git.head(repo.dir);

    await git.commitAll(repo.dir, "pharn-loop: iteration 1 (build)");

    expect(git.changedPaths(repo.dir, base, "HEAD", [":(top)"])).toEqual(["l*b"]);
    expect(repo.git("rev-parse", "HEAD:l*b")).toBe(repo.git("-C", "l*b", "rev-parse", "HEAD"));
    expect(git.tree(repo.dir).split("+")[0]).toBe(repo.git("rev-parse", "HEAD^{tree}").trim());
  });

  test("stages each submodule as git does: one moved, removed, replaced by a file, emptied, and added", async () => {
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const paths = ["same", "moved", "gone", "file", "empty"];
    for (const path of paths) {
      repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, path);
    }
    repo.git("commit", "--quiet", "--message", "add the submodules");
    const identity = ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid"];
    repo.git("-C", "moved", ...identity, "commit", "--quiet", "--allow-empty", "--message", "moved");
    for (const path of ["gone", "file", "empty"]) rmSync(join(repo.dir, path), { recursive: true });
    writeFileSync(join(repo.dir, "file"), "a file\n");
    mkdirSync(join(repo.dir, "empty"));
    repo.git("clone", "--quiet", lib.dir, "added");
    writeFileSync(join(repo.dir, "a.txt"), "b\n");
    const git = createGit(repo.env);

    await git.commitAll(repo.dir, "pharn-loop: iteration 1 (build)");

    const listed = repo.git("ls-tree", "HEAD", "a.txt", "added", ...paths);
    const at = (path: string): string => repo.git("-C", path, "rev-parse", "HEAD").trim();
    const blob = (path: string): string => repo.git("hash-object", path).trim();
    expect(listed.trimEnd().split("\n")).toEqual([
      `100644 blob ${blob("a.txt")}\ta.txt`,
      `160000 commit ${at("added")}\tadded`,
      `160000 commit ${at("same")}\tempty`,
      `100644 blob ${blob("file")}\tfile`,
      `160000 commit ${at("moved")}\tmoved`,
      `160000 commit ${at("same")}\tsame`,
    ]);
    expect(git.tree(repo.dir).split("+")[0]).toBe(repo.git("rev-parse", "HEAD^{tree}").trim());
  });

  test.each<[string, Record<string, string>, boolean]>([
    ["core.splitIndex and index.skipHash", { "core.splitIndex": "true", "index.skipHash": "true" }, false],
    ["core.splitIndex and feature.manyFiles", { "core.splitIndex": "true", "feature.manyFiles": "true" }, false],
    ["feature.manyFiles, and an index the turn split", { "feature.manyFiles": "true" }, true],
  ])(
    "commits the turn's change alone with %s, with which git loses an index it splits (CORE-1618)",
    async (_, settings, splits) => {
      const { git, base, path, repo } = withWorktree();
      for (const [key, value] of Object.entries(settings)) repo.git("config", key, value);
      if (splits) repo.git("-C", path, "update-index", "--split-index");
      writeFileSync(join(path, "b.txt"), "b\n");

      await git.commitAll(path, "turn");

      expect(repo.git("diff", "--name-status", base, BRANCH)).toBe("A\tb.txt\n");
      expect(repo.git("-C", path, "ls-files")).toBe("README.md\nb.txt\n");
    },
  );

  test("commits a turn that changed nothing too, so every turn has its commit", async () => {
    const { git, base, path, repo } = withWorktree();
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    const head = git.head(path);
    expect(head).not.toBe(base);
    expect(repo.git("rev-parse", `${head}^{tree}`)).toBe(repo.git("rev-parse", `${base}^{tree}`));
  });

  test("runs no hook and signs nothing, whatever the repository asks", async () => {
    const { git, path, repo } = withWorktree();
    const mark = installHook(repo, "pre-commit");
    repo.git("config", "commit.gpgSign", "true");
    repo.git("config", "gpg.program", "false");
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    expect(existsSync(mark)).toBe(false);
    expect(repo.git("-C", path, "log", "-1", "--format=%G?").trim()).toBe("N");
  });

  describe("a clean filter (CORE-1546)", () => {
    const UPPER = "tr a-z A-Z";
    /** A long-running filter that turns `a - b` of a file's line 2 into `a + b`. */
    const PROCESS = [process.execPath, fileURLToPath(new URL("../support/process-filter.mjs", import.meta.url))]
      .map(shellQuote)
      .join(" ");
    /** The same, which answers that it cannot, for each file. */
    const FAILS = `${PROCESS} fails`;
    /** A run's worktree whose base gives `*.key` the filter `x`, which cleans with `clean`, beside a file it covers. */
    const withFilter = (clean: string, content = "BASE\n") => {
      const repo = createFixtureRepo({ ".gitattributes": "*.key filter=x\n", ".gitignore": "*.key\n", "a.txt": "a\n" });
      onTestFinished(repo.cleanup);
      writeFileSync(join(repo.dir, "base.key"), content);
      repo.git("add", "--force", "base.key");
      repo.git("commit", "--quiet", "--message", "a file the filter covers");
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      repo.git("config", "filter.x.clean", clean);
      const inPath = (...args: string[]): string =>
        repo.git("-C", path, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args);
      /** Stages a file as the turn does while the filter fails, with a time git trusts the index for. */
      const stageRaw = (file: string, content: string): void => {
        writeFileSync(join(path, file), content);
        utimesSync(join(path, file), 1_577_880_000, 1_577_880_000);
        inPath("-c", "filter.x.clean=exit 1", "-c", "filter.x.required=false", "add", "--force", file);
        expect(inPath("show", `:${file}`)).toBe(content);
      };
      return { repo, git, base, path, inPath, stageRaw };
    };

    test.each<[string, RegExp, (repo: FixtureRepo) => void]>([
      [
        "a command that exits 1",
        /external filter 'cat; exit 1' failed 1/,
        (repo) => repo.git("config", "filter.x.clean", "cat; exit 1"),
      ],
      [
        "a program that is not there",
        /external filter 'no-such-program-here'/,
        (repo) => repo.git("config", "filter.x.clean", "no-such-program-here"),
      ],
      [
        "a process that answers that it cannot",
        // git says no more of an answer. It does of a process that does not start.
        /--stdin failed: fatal: base\.key: clean filter 'x' failed$/,
        (repo) => repo.git("config", "filter.x.process", FAILS),
      ],
      [
        // git says first that it cannot start the program, and only then for which file (CORE-1614).
        "a required one, whose program is not in the worktree",
        /fatal: cannot exec '\.venv\/bin\/strip'/,
        (repo) => {
          repo.git("config", "filter.x.clean", ".venv/bin/strip");
          repo.git("config", "filter.x.required", "true");
        },
      ],
    ])("that fails on a file the turn changed commits nothing: %s", async (_, said, configure) => {
      const { repo, git, base, path } = withFilter(UPPER);
      configure(repo);
      writeFileSync(join(path, "base.key"), "secret\n");

      let thrown: unknown;
      try {
        await git.commitAll(path, "turn");
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown)).toMatch(said);
      expect(thrown).toMatchObject({ cause: "base.key: clean filter 'x' failed" });
      expect(git.head(path)).toBe(base);
    });

    test("cleans again a file the turn staged, or committed, as it was on disk", async () => {
      const { git, base, path, inPath, stageRaw } = withFilter(UPPER);
      stageRaw("committed.key", "secret\n");
      inPath("commit", "--quiet", "--message", "the turn's own");
      stageRaw("base.key", "secret too\n");

      await git.commitAll(path, "turn", undefined, base);

      expect(inPath("show", "HEAD:committed.key")).toBe("SECRET\n");
      // The turn's own commit is the run's history, and holds what the turn put in it.
      expect(inPath("show", "HEAD^:committed.key")).toBe("secret\n");
      expect(inPath("show", "HEAD:base.key")).toBe("SECRET TOO\n");
      expect(inPath("status", "--porcelain")).toBe("");
    });

    const REQUIRED = { "filter.x.clean": UPPER, "filter.x.required": "true" };
    test.each<[string, Record<string, string>, Conversions?]>([
      ["core.ignoreStat, with which git reads no file again", { "core.ignoreStat": "true" }],
      ["a required filter, turned off for that git add alone", REQUIRED],
      ["one the run recorded, as Git LFS's", REQUIRED, { filters: REQUIRED, files: {}, keys: {} }],
    ])("cleans again a file the turn staged as it was on disk: %s", async (_, settings, conversions) => {
      const { repo, git, path, inPath, stageRaw } = withFilter(UPPER);
      for (const [key, value] of Object.entries(settings)) repo.git("config", key, value);
      stageRaw("base.key", "secret\n");

      await git.commitAll(path, "turn", conversions);

      expect(inPath("show", "HEAD:base.key")).toBe("SECRET\n");
    });

    test("commits nothing when it cannot look at a file it has to clean again", async () => {
      const { git, base, path, stageRaw } = withFilter(UPPER);
      const keys = join(path, "keys");
      mkdirSync(keys);
      onTestFinished(() => chmodSync(keys, 0o700));
      stageRaw("keys/a.key", "secret\n");
      chmodSync(keys, 0o600);

      await expect(git.commitAll(path, "turn")).rejects.toThrow(/^EACCES.*keys\/a\.key/);
      expect(git.head(path)).toBe(base);
    });

    test("commits nothing when the name of a changed file's filter is not UTF-8, so that git cannot be told to require it", async () => {
      const { repo, git, base, path } = withFilter(UPPER);
      writeFileSync(join(path, ".gitattributes"), Buffer.from("*.key filter=caf\xe9\n", "latin1"));
      appendFileSync(join(repo.dir, ".git/config"), Buffer.from('[filter "caf\xe9"]\n\tclean = exit 1\n', "latin1"));
      writeFileSync(join(path, "base.key"), "secret\n");

      await expect(git.commitAll(path, "turn")).rejects.toThrow('"base.key": its filter\'s name is not UTF-8');
      expect(git.head(path)).toBe(base);
    });

    test("quotes the name of such a file, which a turn chose", async () => {
      const { repo, git, path } = withFilter(UPPER);
      writeFileSync(join(path, ".gitattributes"), Buffer.from("*.key filter=caf\xe9\n", "latin1"));
      appendFileSync(join(repo.dir, ".git/config"), Buffer.from('[filter "caf\xe9"]\n\tclean = cat\n', "latin1"));
      const name = 'a"b\u009b.key';
      writeFileSync(join(path, name), "secret\n");
      repo.git("-C", path, "add", "--force", "--", name);

      await expect(git.commitAll(path, "turn")).rejects.toThrow('"a\\"b\u009b.key": its filter\'s name is not UTF-8');
    });

    test("names the file when git fails before it has read every path it is given", async () => {
      const { repo, git, path } = withFilter(UPPER);
      repo.git("config", "filter.x.process", FAILS);
      // More than a pipe holds: 300 paths of 600 bytes.
      const deep = join(...["a", "b", "c"].map((name) => name.repeat(200)));
      mkdirSync(join(path, deep), { recursive: true });
      writeFileSync(join(path, ".gitignore"), "");
      for (let at = 0; at < 300; at += 1) writeFileSync(join(path, deep, `${at}.key`), "secret\n");

      await expect(git.commitAll(path, "turn")).rejects.toThrow(/\.key: clean filter 'x' failed$/);
    });

    test.each([
      ["", false],
      [", required", true],
    ])(
      "that fails on a file the turn wrote again as it was stops nothing, once it works on what the turn changed%s",
      async (_, required) => {
        const { repo, path, inPath, stageRaw } = withFilter(
          'text=$(cat); [ "$text" != BASE ] && echo "$text" | tr a-z A-Z',
        );
        repo.git("config", "filter.x.required", String(required));
        stageRaw("new.key", "secret\n");
        writeFileSync(join(path, "base.key"), "BASE\n");
        utimesSync(join(path, "base.key"), 1_609_502_400, 1_609_502_400);
        // git reads a file again when the index is not of a later second. Here that is so whatever the clock says: this git
        // dates the index before base.key once it has staged new.key without its stat.
        const index = inPath("rev-parse", "--git-path", "index").trim();
        const bin = join(repo.stateHome, "bin");
        mkdirSync(bin);
        const real = shellQuote(gitProgram(repo.env));
        const script =
          `#!/bin/sh\ncase "$*" in *" --index-info") ${real} "$@" && : > ${shellQuote(join(bin, "dated"))} && ` +
          `exec touch -t 202001010000 ${shellQuote(index)};; esac\nexec ${real} "$@"\n`;
        writeFileSync(join(bin, "git"), script, { mode: 0o755 });

        await createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` }).commitAll(path, "turn");

        expect(existsSync(join(bin, "dated"))).toBe(true);
        expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe("new.key\n");
        expect(inPath("show", "HEAD:new.key")).toBe("SECRET\n");
      },
    );

    test("that does not end is killed with its git at the commit's limit, and nothing is committed", async () => {
      const { repo, git, base, path } = withFilter(UPPER);
      const pid = join(repo.stateHome, "pid");
      repo.git("config", "filter.x.clean", `echo $$ > ${shellQuote(pid)}; exec sleep 600`);
      writeFileSync(join(path, "base.key"), "secret\n");

      // A limit that passes before the filter starts ends the same way.
      await expect(git.commitAll(path, "turn", undefined, undefined, 500)).rejects.toMatchObject({
        message: expect.stringMatching(/^the commit was killed at its limit of 0\.5s, in git /),
        cause: "the commit was killed at its limit of 0.5s",
      });
      if (existsSync(pid)) {
        const filter = Number(readFileSync(pid, "utf8"));
        await waitFor(() => !isAlive(filter), "the filter to be gone");
      }
      expect(git.head(path)).toBe(base);
      expect(existsSync(join(repo.git("-C", path, "rev-parse", "--absolute-git-dir").trim(), "index.lock"))).toBe(
        false,
      );
    });

    test("runs no more once HEAD is the turn's commit: one that then fails would report a turn that is committed as not", async () => {
      const { repo, git, base, path, inPath } = withFilter(UPPER);
      const ref = join(repo.dir, ".git", "refs", "heads", BRANCH);
      repo.git("config", "filter.x.clean", `grep -q ${base} ${shellQuote(ref)} && ${UPPER}`);
      repo.git("config", "filter.x.required", "true");
      writeFileSync(join(path, "base.key"), "secret\n");
      // git reads a file of a later time than the index again whenever it writes the index, whatever the clock says.
      const later = Date.now() / 1000 + 3600;
      utimesSync(join(path, "base.key"), later, later);

      await git.commitAll(path, "turn");

      expect(inPath("show", "HEAD:base.key")).toBe("SECRET\n");
    });

    /** Has the filter leave a process in a session of its own once, which holds git's output, and gives its id. */
    const leavesOnce = (repo: FixtureRepo, starts: (pid: string) => string): (() => number) => {
      const pid = join(repo.stateHome, "pid");
      // On its first start only: each git waits a while for its output to close.
      repo.git("config", "filter.x.clean", `[ -e ${shellQuote(pid)} ] || ${starts(shellQuote(pid))}; ${UPPER}`);
      onTestFinished(() => {
        if (existsSync(pid) && isAlive(Number(readFileSync(pid, "utf8")))) {
          process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL");
        }
      });
      return () => Number(readFileSync(pid, "utf8"));
    };

    test("that leaves a process in a session of its own, holding git's output, does not hold the commit, and the process is ended", async () => {
      const { repo, path, inPath } = withFilter(UPPER);
      const said: string[] = [];
      const git = createGit(repo.env, { say: (text) => said.push(text) });
      const holder =
        'use POSIX; exit if fork; setsid; close STDOUT; open my $f, ">", shift; print $f $$; close $f; exec "sleep", "600"';
      const pid = leavesOnce(repo, (file) => `perl -e ${shellQuote(holder)} ${file} < /dev/null`);
      writeFileSync(join(path, "base.key"), "secret\n");

      await git.commitAll(path, "turn");

      expect(inPath("show", "HEAD:base.key")).toBe("SECRET\n");
      await waitFor(() => !isAlive(pid()), "what the filter left running to be gone");
      const what = `a program git started for the turn's commit left running: ${pid()} (sleep 600, started `;
      expect(said.join("")).toContain(`pharn-loop: ended what ${what}`);
    });

    test("that leaves one which is not told from a person's is not committed, and the process stays", async () => {
      letEndSoon();
      const { repo, git, base, path, inPath } = withFilter(UPPER);
      const drops = "exec 3<&-; ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null";
      const holder =
        'use POSIX; exit if fork; setsid; close STDOUT; open my $f, ">", shift; print $f $$; close $f; exec "sleep", "600"';
      const pid = leavesOnce(repo, (file) => `(${drops}; perl -e ${shellQuote(holder)} ${file} < /dev/null)`);
      writeFileSync(join(path, "base.key"), "secret\n");

      await expect(git.commitAll(path, "turn")).rejects.toThrow(
        /^it cannot tell whether a program git started for the turn's commit left these running, which started meanwhile: \d+ \(sleep 600, /,
      );

      expect(inPath("rev-parse", "HEAD").trim()).toBe(base);
      expect(isAlive(pid())).toBe(true);
    });

    test("that leaves one which is not told and then fails says why git failed, and the error names the process", async () => {
      letEndSoon();
      const { repo, git, base, path, inPath } = withFilter(UPPER);
      const drops = "exec 3<&-; ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null";
      const holder =
        'use POSIX; exit if fork; setsid; close STDOUT; open my $f, ">", shift; print $f $$; close $f; exec "sleep", "600"';
      const pid = leavesOnce(repo, (file) => `(${drops}; perl -e ${shellQuote(holder)} ${file} < /dev/null); exit 1`);
      repo.git("config", "filter.x.required", "true");
      writeFileSync(join(path, "base.key"), "secret\n");

      const failed = await git.commitAll(path, "turn").then(
        () => null,
        (error: Error & { left?: LeftRunning }) => error,
      );

      expect(failed?.message).toContain("clean filter 'x' failed");
      expect(failed?.left?.processes).toContainEqual(expect.objectContaining({ pid: pid(), command: "sleep 600" }));
      expect(inPath("rev-parse", "HEAD").trim()).toBe(base);
    });

    test("starts none, a recorded one included, once what they left running was looked for (CORE-1643)", async () => {
      const { repo, git, path, inPath } = withFilter(UPPER);
      const log = join(repo.stateHome, "log");
      const clean = `ps -o command= -p $PPID >> ${shellQuote(log)}; ${UPPER}`;
      writeFileSync(join(path, "base.key"), "secret\n");
      // git reads a file of a later time than the index again whenever it writes the index.
      const later = Date.now() / 1000 + 3600;
      utimesSync(join(path, "base.key"), later, later);

      await git.commitAll(path, "turn", { filters: { "filter.x.clean": clean }, files: {}, keys: {} });
      expect(inPath("show", "HEAD:base.key")).toBe("SECRET\n");
      expect(readFileSync(log, "utf8")).not.toBe("");
      expect(readFileSync(log, "utf8")).not.toMatch(/ (?:write-tree|commit-tree|update-ref)\b/);
      expect(git.tree(path, { filters: { "filter.x.clean": UPPER }, files: {}, keys: {} })).toBe(
        git.treeId(path, "HEAD"),
      );
    });

    test.each<[string, Record<string, string>, (inPath: (...args: string[]) => string) => void]>([
      ["one of a filter that is not required", {}, () => {}],
      ["one of a required filter", { "filter.x.required": "true" }, () => {}],
      ["one of a long-running filter", { "filter.x.process": PROCESS }, () => {}],
      [
        "one the turn staged and committed itself, cleaned",
        {},
        (inPath) => {
          inPath("add", "--force", "base.key");
          inPath("commit", "--quiet", "--message", "the turn's own");
        },
      ],
      ["one the turn only renormalized", {}, (inPath) => inPath("add", "--renormalize", "base.key")],
    ])(
      "leaves a file the turn did not touch as the commit before holds it, and cleans what the turn wrote: %s (CORE-1532)",
      async (_, settings, turn) => {
        // As the long-running filter does: one that changes line 2 each time it finds it so, in `raw` and not in `clean`.
        const [raw, clean] = ["BASE\na - b\n", "BASE\na + b\n"];
        const { repo, git, base, path, inPath } = withFilter("sed '2s/a - b/a + b/'", raw);
        for (const [key, value] of Object.entries(settings)) repo.git("config", key, value);
        // Another time, so that git reads the file again whichever second it was checked out in.
        utimesSync(join(path, "base.key"), 1_577_880_000, 1_577_880_000);
        turn(inPath);
        writeFileSync(join(path, "a.txt"), "b\n");
        writeFileSync(join(path, "new.key"), raw);
        inPath("add", "--force", "new.key");

        await git.commitAll(path, "turn", undefined, base);

        expect(inPath("diff", "--name-only", base, "HEAD")).toBe("a.txt\nnew.key\n");
        expect(inPath("show", "HEAD:base.key")).toBe(raw);
        expect(inPath("show", "HEAD:new.key")).toBe(clean);
        // The round reads the same tree there, with the filter off.
        expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());

        // A later turn that changes a line of the file gets it cleaned whole, and leaves the one of the turn before alone.
        const first = git.head(path);
        writeFileSync(join(path, "base.key"), `${raw}more\n`);
        writeFileSync(join(path, "new.key"), clean);
        await git.commitAll(path, "turn", undefined, first);
        expect(inPath("diff", "--name-only", first, "HEAD")).toBe("base.key\n");
        expect(inPath("show", "HEAD:base.key")).toBe(`${clean}more\n`);
      },
    );

    /** A worktree whose turn left `file`, `content` in the base, as it was, with another time so that git reads it again. */
    const leftAlone = (files: Record<string, string>, file: string, attributes?: string) => {
      const repo = createFixtureRepo(files);
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const path = join(repo.stateHome, "worktrees", RUN);
      const base = git.head(repo.dir);
      git.addWorktree(repo.dir, path, BRANCH, base);
      repo.git("config", "filter.strip.clean", "sed /output/d");
      if (attributes !== undefined) {
        mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
        writeFileSync(join(repo.dir, ".git/info/attributes"), attributes);
      }
      utimesSync(join(path, file), 1_577_880_000, 1_577_880_000);
      const inPath = (...args: string[]): string => repo.git("-C", path, ...args);
      return { repo, git, base, path, inPath };
    };
    const STRIPPED = "*.t filter=strip\n";

    test.each<[string, string, string | undefined, string]>([
      ["it adds a line to .gitattributes", "*.txt text\n", STRIPPED, "a\n"],
      ["it changes the filter a line of .gitattributes names", "*.t filter=other\n", STRIPPED, "a\n"],
      ["it adds a line for other files", STRIPPED, `${STRIPPED}*.txt text\n`, "a output\na\n"],
      ["it leaves .gitattributes alone", STRIPPED, undefined, "a output\na\n"],
    ])(
      "a file the turn left alone is committed cleaned when the turn puts it under the filter, and else as it was: %s (CORE-1532)",
      async (_, was, now, holds) => {
        const files = { ".gitattributes": was, "a.t": "a output\na\n" };
        const { git, base, path, inPath } = leftAlone(files, "a.t");
        if (now !== undefined) writeFileSync(join(path, ".gitattributes"), now);

        await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

        expect(inPath("show", "HEAD:a.t")).toBe(holds);
        expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
      },
    );

    test.each<[string, Record<string, string>, string]>([
      ["set the filter up", {}, "a\n"],
      ["gave the filter another program", { "filter.strip.clean": "cat" }, "a\n"],
      ["made a filter required that was there", { "filter.strip.clean": "sed /output/d" }, "a output\na\n"],
    ])(
      "commits a file the turn left alone cleaned when the turn %s, by the programs there were before it (CORE-1532)",
      async (_, before, holds) => {
        const files = { ".gitattributes": STRIPPED, "a.t": "a output\na\n" };
        const { repo, git, base, path, inPath } = leftAlone(files, "a.t");
        repo.git("config", "filter.strip.required", "true");
        const programs = new Map(Object.entries(before).map(([key, value]) => [key.split(".")[1] ?? "", value]));

        await git.commitAll(path, "turn", undefined, base, undefined, programs);

        expect(inPath("show", "HEAD:a.t")).toBe(holds);
      },
    );

    test("commits the LF line ends a turn asks for with text=auto and git add --renormalize, also of a file a filter covers (CORE-1532)", async () => {
      const files = { ".gitattributes": STRIPPED, "a.t": "a\r\nb\r\n", "b.txt": "b\r\nb\r\n" };
      const { git, base, path, inPath } = leftAlone(files, "a.t");
      writeFileSync(join(path, ".gitattributes"), `* text=auto\n${STRIPPED}`);
      inPath("add", "--renormalize", ".");

      await git.commitAll(path, "turn", undefined, base);

      expect(inPath("show", "HEAD:a.t")).toBe("a\nb\n");
      expect(inPath("show", "HEAD:b.txt")).toBe("b\nb\n");
    });

    test("commits the tree that the step then records when the turn deletes a .gitattributes, with a filter of .git/info/attributes (CORE-1532)", async () => {
      const files = { ".gitattributes": "*.t text eol=crlf\n", "a.t": "a\noutput\n" };
      const { git, base, path, inPath } = leftAlone(files, "a.t", STRIPPED);
      rmSync(join(path, ".gitattributes"));

      await git.commitAll(path, "turn", undefined, base);

      expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
    });

    /** A worktree whose base keeps secret.txt under git-crypt, set up since by its stand-in, which no run recorded. */
    const withCrypt = (secret: string) => {
      const repo = createFixtureRepo({ ".gitattributes": "secret.txt filter=git-crypt\n", "secret.txt": secret });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const path = join(repo.stateHome, "worktrees", RUN);
      installFakeCrypt(repo, { "other.txt": "other\n" });
      repo.git("config", "--remove-section", "filter.git-crypt");
      const base = git.head(repo.dir);
      git.addWorktree(repo.dir, path, BRANCH, base);
      const program = `"${fakeCrypt(repo)}"`;
      repo.git("config", "filter.git-crypt.clean", `${program} clean`);
      repo.git("config", "filter.git-crypt.smudge", `${program} smudge`);
      return { repo, git, base, path, inPath: (...args: string[]): string => repo.git("-C", path, ...args) };
    };

    test("never puts a file back in plaintext that git-crypt covers, whoever set it up, and does not encrypt one twice (CORE-1532)", async () => {
      const { repo, git, base, path, inPath } = withCrypt("hunter two\n");
      const touch = (): void => utimesSync(join(path, "secret.txt"), 1_577_880_000, 1_577_880_000);
      touch();

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      const encrypted = inPath("rev-parse", "HEAD:secret.txt");
      expect(inPath("show", "HEAD:secret.txt")).toMatch(/^\0GITCRYPT\0/);
      // As the round checks it out, with no filter: encrypted on disk.
      const first = git.head(path);
      writeFileSync(
        join(path, "secret.txt"),
        execFileSync("git", ["cat-file", "blob", encrypted.trim()], { cwd: path, env: repo.env }),
      );
      touch();
      await git.commitAll(path, "turn", undefined, first, undefined, git.cleanPrograms(path));
      expect(inPath("rev-parse", "HEAD:secret.txt")).toBe(encrypted);
    });

    test("stores what a turn wrote into a file under git-crypt only encrypted: its plaintext is no object of the repository (CORE-1532)", async () => {
      const { repo, git, base, path, inPath } = withCrypt("hunter two\n");
      const secret = "the turn's own secret\n";
      writeFileSync(join(path, "secret.txt"), secret);
      const id = execFileSync("git", ["hash-object", "--stdin"], {
        cwd: repo.dir,
        env: repo.env,
        input: secret,
        encoding: "utf8",
      });

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(inPath("show", "HEAD:secret.txt")).toMatch(/^\0GITCRYPT\0/);
      const objects = repo.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
      expect(objects).toContain(inPath("rev-parse", "HEAD:secret.txt").trim());
      expect(objects).not.toContain(id.trim());
    });

    test("finds what the turn left alone in a repository whose path holds a colon and a quote (CORE-1532)", async () => {
      const { repo, inPath, path, git } = leftAlone({ ".gitattributes": STRIPPED, "a.t": "a output\na\n" }, "a.t");
      const odd = join(repo.stateHome, 'o:d"d');
      repo.git("clone", "--quiet", repo.dir, odd);
      const at = (...args: string[]): string => repo.git("-C", odd, "-c", "core.quotePath=false", ...args);
      for (const key of ["user.name", "user.email"]) at("config", key, repo.git("config", key).trim());
      at("config", "filter.strip.clean", "sed /output/d");
      utimesSync(join(odd, "a.t"), 1_577_880_000, 1_577_880_000);

      await git.commitAll(odd, "turn");

      expect(at("show", "HEAD:a.t")).toBe(inPath("show", "HEAD:a.t"));
      expect(existsSync(path)).toBe(true);
    });

    test("starts a filter once for a file it puts back, as for any other (CORE-1532)", async () => {
      const { repo, git, base, path, inPath } = leftAlone(
        { ".gitattributes": STRIPPED, "a.t": "a output\n", "b.txt": "b\n" },
        "a.t",
      );
      const log = join(repo.stateHome, "starts");
      repo.git("config", "filter.strip.clean", `echo >> ${shellQuote(log)}; sed /output/d`);
      repo.git("config", "filter.strip.required", "true");
      writeFileSync(join(path, "b.txt"), "c\n");

      await git.commitAll(path, "turn", undefined, base);

      expect(inPath("diff", "--name-only", base, "HEAD")).toBe("b.txt\n");
      expect(readFileSync(log, "utf8")).toBe("\n");
    });

    test("the read of what the turn left alone is under the commit's limit, and leaves nothing behind when it is killed (CORE-1532)", async () => {
      const { repo, base, path } = leftAlone({ ".gitattributes": STRIPPED, "a.t": "a output\n" }, "a.t");
      const temporary = join(repo.stateHome, "tmp");
      const bin = join(repo.stateHome, "bin");
      for (const dir of [temporary, bin]) mkdirSync(dir);
      const pid = join(bin, "pid");
      const real = shellQuote(gitProgram(repo.env));
      // The git that reads the files into an index of the driver's own hangs: no filter runs there that could.
      const script =
        `#!/bin/sh\ncase "$GIT_INDEX_FILE:$*" in *pharn-loop-index-*:*"update-index -z --stdin") ` +
        `echo $$ > ${shellQuote(pid)}; exec sleep 600;; esac\nexec ${real} "$@"\n`;
      writeFileSync(join(bin, "git"), script, { mode: 0o755 });
      vi.stubEnv("TMPDIR", temporary);
      onTestFinished(() => void vi.unstubAllEnvs());
      const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });

      await expect(git.commitAll(path, "turn", undefined, base, 3_000)).rejects.toMatchObject({
        cause: "the commit was killed at its limit of 3s",
      });

      expect(isAlive(Number(readFileSync(pid, "utf8")))).toBe(false);
      expect(git.head(path)).toBe(base);
      expect(readdirSync(temporary)).toEqual([]);
    });

    test("cleans no file a second time that the turn before wrote and this one leaves alone (CORE-1532)", async () => {
      const { git, base, path, inPath } = withFilter("cat; echo cleaned");
      writeFileSync(join(path, "base.key"), "one\n");
      await git.commitAll(path, "turn", undefined, base);
      expect(inPath("show", "HEAD:base.key")).toBe("one\ncleaned\n");
      const first = git.head(path);
      // The round between two turns checks the commit out.
      writeFileSync(join(path, "base.key"), "one\ncleaned\n");
      writeFileSync(join(path, "a.txt"), "b\n");

      await git.commitAll(path, "turn", undefined, first);

      expect(inPath("diff", "--name-only", first, "HEAD")).toBe("a.txt\n");
    });

    test("keeps the mode the turn gave a file it left alone otherwise, whose line ends differ on disk, and cleans one that was a link (CORE-1532)", async () => {
      const repo = createFixtureRepo({ ".gitattributes": "*.key text eol=crlf filter=x\n", "base.key": "BASE\n" });
      onTestFinished(repo.cleanup);
      symlinkSync("A", join(repo.dir, "link.key"));
      repo.git("add", "link.key");
      repo.git("commit", "--quiet", "--message", "link");
      const git = createGit(repo.env);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
      expect(readFileSync(join(path, "base.key"), "utf8")).toBe("BASE\r\n");
      repo.git("config", "filter.x.clean", "tr A-Z a-z");
      chmodSync(join(path, "base.key"), 0o755);
      rmSync(join(path, "link.key"));
      writeFileSync(join(path, "link.key"), "A");

      await git.commitAll(path, "turn");

      const at = (file: string): string => repo.git("-C", path, "ls-tree", "HEAD", file);
      expect(at("base.key")).toBe(repo.git("ls-tree", "HEAD", "base.key").replace("100644", "100755"));
      expect(at("link.key")).toMatch(/^100644 /);
      expect(repo.git("-C", path, "show", "HEAD:link.key")).toBe("a");
    });

    test("that fails on a file the turn did not change stops nothing", async () => {
      const { git, path, inPath } = withFilter("exit 1");
      writeFileSync(join(path, "a.txt"), "b\n");

      await git.commitAll(path, "turn");

      expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe("a.txt\n");
    });

    test.each([
      ["exits 1", "exit 1"],
      ["has no program in the worktree", ".venv/bin/strip"],
    ])(
      "that is required and %s stops nothing when the turn left its files alone, whatever the clock says (CORE-1614)",
      async (_, clean) => {
        const { repo, git, path, inPath } = withFilter(clean);
        repo.git("config", "filter.x.required", "true");
        writeFileSync(join(path, "a.txt"), "b\n");
        // git reads a file of a later time than the index again whenever it writes the index.
        const later = Date.now() / 1000 + 3600;
        utimesSync(join(path, "base.key"), later, later);

        await git.commitAll(path, "turn");

        expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe("a.txt\n");
      },
    );

    /** The index of a worktree, as git lists it, and how it commits as the turn does. */
    const asTurn = (inPath: (...args: string[]) => string) => ({
      index: () => inPath("ls-files", "--stage", "-v"),
      commits: () => inPath("commit", "--quiet", "--message", "the turn's own"),
    });
    const OLD = 1_577_880_000;
    const LATER = 1_577_990_000;

    /**
     * A worktree whose turn put base.key, `BASE` in the base, under the filter `x`, which works in the turn: git read the
     * file since, whatever second it was checked out in, so it does not read it again unless its time changes.
     */
    const putUnder = (required: boolean) => {
      const { path, repo, git, base } = withFilterOf("# none\n");
      const inPath = (...args: string[]): string =>
        repo.git("-C", path, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args);
      utimesSync(join(path, "base.key"), OLD, OLD);
      inPath("update-index", "-q", "--refresh");
      repo.git("config", "filter.x.clean", UPPER);
      repo.git("config", "filter.x.required", String(required));
      writeFileSync(join(path, ".gitattributes"), "*.key filter=x\n");
      return { path, repo, git, base, inPath };
    };
    const withFilterOf = (attributes: string) => {
      const repo = createFixtureRepo({ ".gitattributes": attributes, "a.txt": "a\n", "base.key": "BASE\n" });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      return { repo, git, base, path };
    };

    const FORMS: [string, (path: string, inPath: (...args: string[]) => string) => void][] = [
      ["and git does not read it again", () => {}],
      ["and git reads it again", (path) => utimesSync(join(path, "base.key"), LATER, LATER)],
      [
        "staged it converted, and git reads it again",
        (path, inPath) => {
          inPath("add", "--renormalize", "base.key");
          utimesSync(join(path, "base.key"), LATER, LATER);
        },
      ],
      [
        "committed it converted, and git reads it again",
        (path, inPath) => {
          inPath("add", "--all");
          inPath("add", "--renormalize", "base.key");
          asTurn(inPath).commits();
          expect(inPath("show", "HEAD:base.key")).toBe("CONVERTED\n");
          utimesSync(join(path, "base.key"), LATER, LATER);
        },
      ],
    ];
    test.each(FORMS.flatMap(([name, turn]) => [true, false].map((required) => [name, required, turn] as const)))(
      "that fails on a file the turn put under it, %s, commits nothing, required: %s (CORE-1614)",
      async (_, required, turn) => {
        const { repo, git, base, path, inPath } = putUnder(required);
        // Another content than the base's, though the file on disk is the base's.
        repo.git("config", "filter.x.clean", "cat > /dev/null; echo CONVERTED");
        turn(path, inPath);
        const [head, index] = [git.head(path), asTurn(inPath).index()];
        const programs = git.cleanPrograms(path);
        repo.git("config", "filter.x.clean", "exit 1");

        await expect(
          git.commitAll(path, "turn", undefined, base, undefined, new Map([...programs, ["x", "exit 1"]])),
        ).rejects.toMatchObject({ cause: "base.key: clean filter 'x' failed" });

        expect(git.head(path)).toBe(head);
        expect(asTurn(inPath).index()).toBe(index);
      },
    );

    test("cleans a file the turn put under it, though git does not read it again (CORE-1614)", async () => {
      const { repo, git, base, path, inPath } = putUnder(true);
      repo.git("config", "filter.x.clean", "tr A-Z a-z");

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(inPath("show", "HEAD:base.key")).toBe("base\n");
      expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
    });

    test("that fails on a file only a .gitattributes git ignores puts under it stops nothing: the commit does not say it is converted (CORE-1614)", async () => {
      const repo = createFixtureRepo({ ".gitignore": ".gitattributes\n", "a.txt": "a\n", "base.key": "BASE\n" });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      repo.git("config", "filter.x.clean", "exit 1");
      repo.git("config", "filter.x.required", "true");
      writeFileSync(join(path, ".gitattributes"), "*.key filter=x\n");
      writeFileSync(join(path, "a.txt"), "b\n");
      utimesSync(join(path, "base.key"), LATER, LATER);

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(repo.git("-C", path, "diff", "--name-only", base, "HEAD")).toBe("a.txt\n");
    });

    test("that the turn set up, and that fails on a file whose attribute the base gives, commits nothing, though git does not read it again (CORE-1614)", async () => {
      const { repo, git, base, path, inPath } = withFilter("exit 1");
      utimesSync(join(path, "base.key"), OLD, OLD);
      inPath("-c", "filter.x.clean=", "update-index", "-q", "--refresh");
      // Read just before the turn, when git's configuration had no such filter. A turn can set one up outside the repository.
      const programs = new Map<string, string>();
      repo.git("config", "filter.x.required", "true");

      await expect(git.commitAll(path, "turn", undefined, base, undefined, programs)).rejects.toThrow(
        "base.key: clean filter 'x' failed",
      );
    });

    test("cleans a file the turn put under it by deleting the .gitattributes that took it off, and no other (CORE-1614)", async () => {
      const repo = createFixtureRepo({
        ".gitattributes": "*.key filter=x\n",
        "base.key": "BASE\n",
        "sub/.gitattributes": "*.key -filter\n",
        "sub/own.key": "OWN\n",
      });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      repo.git("config", "filter.x.clean", "tr A-Z a-z");
      rmSync(join(path, "sub/.gitattributes"));

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(repo.git("-C", path, "show", "HEAD:sub/own.key")).toBe("own\n");
      expect(repo.git("-C", path, "show", "HEAD:base.key")).toBe("BASE\n");
    });

    test("that fails on a file it covered before stops nothing when the turn writes the same rule elsewhere (CORE-1614)", async () => {
      const { repo, git, base, path, inPath } = withFilter("exit 1");
      repo.git("config", "filter.x.required", "true");
      writeFileSync(join(path, ".gitattributes"), "* text=auto\n\n# keys\nbase.key filter=x\n");
      utimesSync(join(path, "base.key"), LATER, LATER);

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe(".gitattributes\n");
    });

    test.each([
      ["works", UPPER],
      ["fails", "exit 1"],
    ])(
      "one the run recorded that %s cleans a file the turn put under it, though git does not read it again, or stops (CORE-1614)",
      async (how, clean) => {
        const { git, base, path, inPath } = putUnder(true);
        inPath("config", "filter.x.clean", "tr A-Z a-z");
        const filters = { "filter.x.clean": how === "works" ? "tr A-Z a-z" : clean, "filter.x.required": "true" };

        const committed = git.commitAll(path, "turn", { filters, files: {}, keys: {} }, base);

        if (how === "fails") await expect(committed).rejects.toThrow("base.key: clean filter 'x' failed");
        else {
          await committed;
          expect(inPath("show", "HEAD:base.key")).toBe("base\n");
        }
      },
    );

    test.each([[true], [false]])(
      "that fails leaves nothing of the turn staged or stored as it is on disk, required: %s (CORE-1614)",
      async (required) => {
        const { repo, git, base, path, inPath } = withFilter("exit 1");
        repo.git("config", "filter.x.required", String(required));
        writeFileSync(join(path, "base.key"), "the turn's secret\n");
        writeFileSync(join(path, ".gitignore"), "");
        writeFileSync(join(path, "new.key"), "another secret\n");
        const index = asTurn(inPath).index();

        await expect(git.commitAll(path, "turn")).rejects.toThrow("clean filter 'x' failed");

        expect(git.head(path)).toBe(base);
        expect(asTurn(inPath).index()).toBe(index);
        const objects = repo.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
        for (const file of ["base.key", "new.key"]) {
          expect(objects).not.toContain(inPath("hash-object", "--no-filters", file).trim());
        }
        // The person makes the filter work, and commits what is staged.
        repo.git("config", "filter.x.clean", UPPER);
        writeFileSync(join(path, "a.txt"), "b\n");
        inPath("add", "--all");
        asTurn(inPath).commits();
        expect(inPath("show", "HEAD:base.key")).toBe("THE TURN'S SECRET\n");
        expect(inPath("show", "HEAD:new.key")).toBe("ANOTHER SECRET\n");
      },
    );

    test.each([
      [true, false],
      [false, false],
      [true, true],
      [false, true],
    ])(
      "starts once for each file the turn changed, and stops at the first it fails on, required: %s, git reads the file the turn left alone again: %s (CORE-1614)",
      async (required, again) => {
        const { repo, git, path, inPath } = withFilter(UPPER);
        const log = join(repo.stateHome, "starts");
        // By name: how often git reads base.key, which the turn left alone, depends on the clock.
        const logs = `echo %f >> ${shellQuote(log)}`;
        const cleaned = (): string[] => readFileSync(log, "utf8").trimEnd().split("\n");
        const ofTurn = (): string[] => cleaned().filter((name) => name !== "base.key");
        const time = again ? Date.now() / 1000 + 3600 : OLD;
        utimesSync(join(path, "base.key"), time, time);
        inPath("-c", "filter.x.clean=", "update-index", "-q", "--refresh");
        repo.git("config", "filter.x.required", String(required));
        writeFileSync(join(path, ".gitignore"), "");
        const files = Array.from({ length: 20 }, (_, at) => `${at}.key`);
        for (const file of files) writeFileSync(join(path, file), "secret\n");

        repo.git("config", "filter.x.clean", `${logs}; exit 1`);
        await expect(git.commitAll(path, "turn")).rejects.toThrow(/\d\.key: clean filter 'x' failed$/);
        expect(ofTurn()).toHaveLength(1);
        expect(cleaned().includes("base.key")).toBe(again);

        rmSync(log);
        repo.git("config", "filter.x.clean", `${logs}; ${UPPER}`);
        await git.commitAll(path, "turn");
        expect(ofTurn().sort()).toEqual([...files].sort());
        expect(cleaned().includes("base.key")).toBe(again);
        expect(inPath("show", "HEAD:7.key")).toBe("SECRET\n");
      },
    );

    test("that writes a file when git reads again one the turn left alone has it in no commit of a turn that adds another (CORE-1614)", async () => {
      const { repo, git, path, inPath } = withFilter(UPPER);
      // Outside the worktree too: what the filter writes there is taken back before the commit (CORE-1613).
      const started = join(repo.stateHome, "started");
      repo.git("config", "filter.x.clean", `echo %f | tee -a filter.log >> ${shellQuote(started)}; cat`);
      const later = Date.now() / 1000 + 3600;
      utimesSync(join(path, "base.key"), later, later);
      inPath("-c", "filter.x.clean=", "update-index", "-q", "--refresh");
      writeFileSync(join(path, ".gitignore"), "");
      writeFileSync(join(path, "new.key"), "new\n");

      await git.commitAll(path, "turn");

      expect(readFileSync(started, "utf8").split("\n")).toContain("base.key");
      expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe(".gitignore\nnew.key\n");
    });

    test.each([
      ["whose rule stands above it", { ".gitattributes": "*.key filter=x\n" }, false, false],
      ["whose rule moves with it", { "keys/.gitattributes": "*.key filter=x\n" }, false, false],
      ["whose rule moves with it, staged by the turn", { "keys/.gitattributes": "*.key filter=x\n" }, true, false],
      ["whose rule moves with it, the filter recorded", { "keys/.gitattributes": "*.key filter=x\n" }, false, true],
    ])(
      "goes on when the turn moves a directory it covers and leaves a symbolic link there, %s (CORE-1614)",
      async (_, rule, stages, recorded) => {
        const repo = createFixtureRepo({ ...rule, "a.txt": "a\n", "keys/base.key": "BASE\n" });
        onTestFinished(repo.cleanup);
        const git = createGit(repo.env);
        const base = git.head(repo.dir);
        const path = join(repo.stateHome, "worktrees", RUN);
        git.addWorktree(repo.dir, path, BRANCH, base);
        repo.git("config", "filter.x.clean", "tr A-Z a-z");
        mkdirSync(join(path, "lib"));
        renameSync(join(path, "keys"), join(path, "lib/keys"));
        symlinkSync("lib/keys", join(path, "keys"));
        if (stages) repo.git("-C", path, "-c", "filter.x.clean=", "add", "--all");
        const conversions = recorded ? { filters: { "filter.x.clean": "tr A-Z a-z" }, files: {}, keys: {} } : undefined;

        await git.commitAll(path, "turn", conversions, base, undefined, git.cleanPrograms(path));

        expect(repo.git("-C", path, "show", "HEAD:lib/keys/base.key")).toBe("base\n");
        expect(repo.git("-C", path, "show", "HEAD:keys")).toBe("lib/keys");
      },
    );

    test("goes on when the turn makes a directory of a file, or a file of a directory, with a .gitattributes there (CORE-1614)", async () => {
      const repo = createFixtureRepo({
        "a.key": "A\n",
        notes: "a file\n",
        "was/.gitattributes": "*.key filter=x\n",
        "was/b.key": "B\n",
      });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      repo.git("config", "filter.x.clean", "tr A-Z a-z");
      rmSync(join(path, "notes"));
      mkdirSync(join(path, "notes"));
      writeFileSync(join(path, "notes/.gitattributes"), "*.key filter=x\n");
      writeFileSync(join(path, "notes/new.key"), "NEW\n");
      rmSync(join(path, "was/.gitattributes"));
      mkdirSync(join(path, "was/.gitattributes"));
      writeFileSync(join(path, "was/.gitattributes/a.txt"), "a\n");

      await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

      expect(repo.git("-C", path, "show", "HEAD:notes/new.key")).toBe("new\n");
      expect(repo.git("-C", path, "diff", "--no-renames", "--name-only", base, "HEAD").trim().split("\n")).toEqual([
        "notes",
        "notes/.gitattributes",
        "notes/new.key",
        "was/.gitattributes",
        "was/.gitattributes/a.txt",
      ]);
    });

    test.each([
      ["puts a file under it commits nothing", "# none\n", "*.key filter=x\n", "STOPS"],
      [
        "keeps the rule of a file it left alone stops nothing",
        "*.key filter=x\n",
        "# keys\n*.key filter=x\n",
        "BASE\n",
      ],
    ])(
      "that fails, when a .gitattributes the turn staged and left off the disk, marked skip-worktree, %s (CORE-1614)",
      async (_, was, now, holds) => {
        const { repo, git, base, path } = withFilterOf(was);
        writeFileSync(join(path, ".gitattributes"), now);
        repo.git("-C", path, "add", ".gitattributes");
        repo.git("-C", path, "update-index", "--skip-worktree", ".gitattributes");
        rmSync(join(path, ".gitattributes"));
        repo.git("config", "filter.x.clean", "exit 1");
        repo.git("config", "filter.x.required", "true");

        const committed = git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

        if (holds === "STOPS") await expect(committed).rejects.toThrow("base.key: clean filter 'x' failed");
        else {
          await committed;
          expect(repo.git("-C", path, "show", "HEAD:.gitattributes")).toBe(now);
          expect(repo.git("-C", path, "show", "HEAD:base.key")).toBe(holds);
        }
      },
    );

    test("cleans a secret the turn staged in plaintext though the base holds the same encrypted object at a path the turn puts under git-crypt (CORE-1614)", async () => {
      const held = "\0GITCRYPT\0the same";
      const files = { ".gitattributes": "b.key filter=git-crypt\n", "a.key": held, "b.key": held };
      const repo = createFixtureRepo(files);
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      // So that git does not read a.key again, whichever second it was checked out in: it would encrypt it twice, as before.
      utimesSync(join(path, "a.key"), OLD, OLD);
      repo.git("-C", path, "update-index", "-q", "--refresh");
      writeFileSync(join(path, "b.key"), "secret\n");
      utimesSync(join(path, "b.key"), OLD, OLD);
      repo.git("-C", path, "add", "b.key");
      writeFileSync(join(path, ".gitattributes"), "*.key filter=git-crypt\n");
      const filters = {
        "filter.git-crypt.clean": `printf '\\0GITCRYPT\\0'; ${UPPER}`,
        "filter.git-crypt.required": "true",
      };

      await git.commitAll(path, "turn", { filters, files: {}, keys: {} }, base);

      expect(repo.git("-C", path, "show", "HEAD:b.key")).toBe("\0GITCRYPT\0SECRET\n");
      expect(repo.git("-C", path, "show", "HEAD:a.key")).toBe(held);
    });

    test("that fails on a file the turn left alone, whose time is still to come, stops nothing beside a file the turn changed (CORE-1614)", async () => {
      const { repo, git, path, inPath } = withFilter("case %f in base*) exit 1;; esac; tr a-z A-Z");
      repo.git("config", "filter.x.required", "true");
      const later = Date.now() / 1000 + 3600;
      utimesSync(join(path, "base.key"), later, later);
      // The turn's own git read it since, so its stat is in the index.
      inPath("-c", "filter.x.clean=", "-c", "filter.x.required=false", "update-index", "-q", "--refresh");
      writeFileSync(join(path, ".gitignore"), "");
      writeFileSync(join(path, "new.key"), "secret\n");

      await git.commitAll(path, "turn");

      expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe(".gitignore\nnew.key\n");
      expect(inPath("show", "HEAD:new.key")).toBe("SECRET\n");
      // The time the driver gives the index meanwhile, later than any file's, does not stay.
      const index = inPath("rev-parse", "--path-format=absolute", "--git-path", "index").trim();
      expect(lstatSync(index).mtimeMs).toBeLessThan(Date.now() + 1000);
    });

    test("that writes a file beside the one it cleans has it in no commit of that turn (CORE-1614)", async () => {
      const { git, path, inPath, repo } = withFilter(UPPER);
      repo.git("config", "filter.x.clean", `echo cleaned > filter.log; ${UPPER}`);
      writeFileSync(join(path, "base.key"), "secret\n");

      await git.commitAll(path, "turn");

      expect(inPath("diff", "--name-only", "HEAD^", "HEAD")).toBe("base.key\n");
    });

    test.each([
      ["and git does not read it again", false, false],
      ["and git reads it again", true, false],
      ["recorded, and git does not read it again", false, true],
    ])(
      "does not encrypt twice a file the base holds encrypted that the turn puts under git-crypt, %s (CORE-1614)",
      async (_, touches, recorded) => {
        const { repo, git, path, inPath } = withCrypt("hunter two\n");
        utimesSync(join(path, "secret.txt"), OLD, OLD);
        await git.commitAll(path, "turn");
        const encrypted = inPath("rev-parse", "HEAD:secret.txt");
        // As a base that lacks the rule holds it, and its checkout with no filter gives it.
        writeFileSync(
          join(path, "secret.txt"),
          execFileSync("git", ["cat-file", "blob", encrypted.trim()], { cwd: path, env: repo.env }),
        );
        writeFileSync(join(path, ".gitattributes"), "# none\n");
        await git.commitAll(path, "turn");
        expect(inPath("rev-parse", "HEAD:secret.txt")).toBe(encrypted);
        const before = git.head(path);
        writeFileSync(join(path, ".gitattributes"), "secret.txt filter=git-crypt\n");
        if (touches) utimesSync(join(path, "secret.txt"), LATER, LATER);

        const clean = repo.git("config", "filter.git-crypt.clean").trim();
        const conversions = recorded
          ? { filters: { "filter.git-crypt.clean": clean }, files: {}, keys: {} }
          : undefined;
        await git.commitAll(path, "turn", conversions, before, undefined, git.cleanPrograms(path));

        expect(inPath("rev-parse", "HEAD:secret.txt")).toBe(encrypted);
      },
    );

    test("does not put back a secret the turn encrypted with git-crypt when git-crypt fails since: nothing is committed (CORE-1614)", async () => {
      const { repo, git, base, path, inPath } = withCrypt("hunter two\n");
      repo.git("config", "filter.git-crypt.required", "true");
      const asAgent = (...args: string[]): string =>
        inPath("-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args);
      asAgent("add", "--renormalize", "secret.txt");
      asTurn(asAgent).commits();
      expect(inPath("show", "HEAD:secret.txt")).toMatch(/^\0GITCRYPT\0/);
      const head = git.head(path);
      repo.git("config", "filter.git-crypt.clean", "exit 1");
      utimesSync(join(path, "secret.txt"), LATER, LATER);

      await expect(
        git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path)),
      ).rejects.toMatchObject({ cause: "secret.txt: clean filter 'git-crypt' failed" });
      expect(git.head(path)).toBe(head);
    });

    test.each([
      ["writes a file beside the one it cleans", "echo planted > planted.txt"],
      ["writes a file in a directory of its own", "mkdir -p cache/a && echo planted > cache/a/b"],
      ["writes another line each time", "echo line >> log.txt"],
      ["appends to a file git tracks", "echo line >> a.txt"],
      ["removes a file git tracks", "rm -f a.txt"],
    ])("that %s leaves none of it, in the commit or in the work tree (CORE-1613)", async (_, writes) => {
      const { git, base, path, inPath } = withFilter(`${UPPER}; ${writes}; echo ignored > ignored.key`);
      writeFileSync(join(path, "base.key"), "secret\n");

      await git.commitAll(path, "turn");

      expect(inPath("diff", "--name-only", base, "HEAD")).toBe("base.key\n");
      expect(inPath("show", "HEAD:base.key")).toBe("SECRET\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
      expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("a\n");
      // What git ignores stays, as it does until a round starts.
      expect(existsSync(join(path, "ignored.key"))).toBe(true);
    });

    /**
     * A run's worktree whose base gives `*.key` the filter `x` and holds `files` beside `a.key`, once the turn has written
     * `base.key` and given `a.key` another time, so that git reads it, and starts the filter, before it comes to the rest.
     * The time of each of `files` is still to come, so that git reads them again then, as it does those checked out in the
     * second the index was written in, however slow the machine is.
     */
    const withFiles = (clean: string, files: Readonly<Record<string, string>>) => {
      const attributes = { ".gitattributes": "*.key filter=x\n", ".gitignore": "ignored/\n", "a.key": "a\n" };
      const repo = createFixtureRepo({ ...attributes, ...files });
      onTestFinished(repo.cleanup);
      const git = createGit(repo.env);
      const base = git.head(repo.dir);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, base);
      const later = Date.now() / 1000 + 3600;
      for (const name of Object.keys(files)) utimesSync(join(path, name), later, later);
      repo.git("-C", path, "update-index", "-q", "--refresh");
      repo.git("config", "filter.x.clean", clean);
      utimesSync(join(path, "a.key"), 1_577_880_000, 1_577_880_000);
      writeFileSync(join(path, "base.key"), "secret\n");
      const changed = (): string => repo.git("diff", "--name-status", base, BRANCH);
      return { repo, git, base, path, changed };
    };
    /** Lets a filter's command run git elsewhere than where the git that started it does. */
    const ELSEWHERE = "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE";
    const MAKES_REPOSITORY =
      `${ELSEWHERE}; [ -d n ] || { git init --quiet n && ` +
      "git -C n -c user.name=x -c user.email=x@example.invalid commit --quiet --allow-empty --message x; } > /dev/null 2>&1";

    test.each([
      ["appends to a file that comes after it", "echo line >> z.txt"],
      ["puts a link in the place of one", "ln -sfn a.txt z.txt"],
      ["makes one executable", "chmod +x z.txt"],
      ["appends to one it cleans too", "echo line >> z.key"],
      ["makes a repository", MAKES_REPOSITORY],
      ["writes a file and has .gitignore name it", "echo planted.txt >> .gitignore; echo planted > planted.txt"],
      ["empties .gitignore", ": > .gitignore"],
      [
        "appends to one and makes a .gitattributes",
        "echo line >> z.txt; mkdir -p x; echo '*.y text' > x/.gitattributes",
      ],
      ["makes a .gitignore that names its file", "echo planted.txt > sub/.gitignore; echo planted > sub/planted.txt"],
      ["makes a .gitignore that takes a file off the project's", "echo '!.env' > sub/.gitignore"],
      [
        "makes a .gitattributes by which git would write a file back otherwise",
        "echo line >> sub/z.txt; echo '* text eol=crlf' > sub/.gitattributes",
      ],
      ["makes a .gitattributes by which git reads a file otherwise", "echo '* text' > sub/.gitattributes"],
      // Only once `git add` has read z.txt, as the filter of base.key starts: git stops at a directory it finds there itself.
      [
        "puts a directory in the place of one",
        "[ %f != base.key ] || [ -d z.txt ] || { rm z.txt && mkdir z.txt && echo x > z.txt/x; }",
      ],
    ])("that %s leaves none of it, and what the project ignores stays (CORE-1613)", async (_, writes) => {
      const { git, path, changed } = withFiles(`cat; ${writes}`, {
        ".gitignore": "ignored/\n.env\n",
        "a.txt": "a\n",
        "sub/dos.txt": "one\r\ntwo\r\n",
        "sub/z.txt": "z\n",
        "z.txt": "z\n",
        "z.key": "z\n",
      });
      // Read again too, but not once more when git next writes the index.
      utimesSync(join(path, "sub/dos.txt"), 1_577_880_000, 1_577_880_000);
      mkdirSync(join(path, "ignored"));
      for (const name of ["ignored/dep", "sub/.env"]) writeFileSync(join(path, name), "ours\n");

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
      for (const name of ["ignored/dep", "sub/.env"]) expect(readFileSync(join(path, name), "utf8")).toBe("ours\n");
    });

    test.each([
      ["assume-unchanged", ["--assume-unchanged"], false, "true"],
      ["skip-worktree, and takes off the disk", ["--skip-worktree"], true, "true"],
      [
        "skip-worktree, and takes off the disk, beside a .gitattributes of its own,",
        ["--skip-worktree"],
        true,
        "echo '* text eol=crlf' > sub/.gitattributes",
      ],
    ])("that writes a file the turn marks %s leaves none of it (CORE-1613)", async (_, marks, removes, makes) => {
      const clean = `cat; echo planted > sub/z.txt; ${makes}`;
      const { repo, git, path, changed } = withFiles(clean, { "sub/a.txt": "a\n", "sub/z.txt": "z\n" });
      // With a filter that writes nothing: this git may start one too, and what that wrote would be the turn's.
      repo.git("-C", path, "-c", "filter.x.clean=cat", "update-index", ...marks, "sub/z.txt");
      if (removes) rmSync(join(path, "sub/z.txt"));

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    });

    test("that writes a file leaves alone what a sparse checkout left out, and what the turn changed, made or cloned (CORE-1613)", async () => {
      const files = {
        "in/a.txt": "a\n",
        "out/b.txt": "b\n",
        "gone.txt": "g\n",
        file: "f\n",
        "dir/f": "f\n",
        "z.txt": "z\n",
      };
      const { repo, git, path, changed } = withFiles("cat; echo planted > planted.txt; echo line >> z.txt", files);
      const inPath = (...args: string[]): string =>
        repo.git("-C", path, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args);
      inPath("-c", "filter.x.clean=cat", "sparse-checkout", "set", "in");
      for (const name of ["gone.txt", "file", "dir"]) rmSync(join(path, name), { recursive: true, force: true });
      mkdirSync(join(path, "file"));
      writeFileSync(join(path, "file/now"), "now\n");
      writeFileSync(join(path, "dir"), "now\n");
      writeFileSync(join(path, "new.txt"), "new\n");
      inPath("init", "--quiet", "dep");
      inPath("-C", "dep", "commit", "--quiet", "--allow-empty", "--message", "dep");
      writeFileSync(join(path, "dep/draft"), "draft\n");

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\nA\tdep\nA\tdir\nD\tdir/f\nD\tfile\nA\tfile/now\nD\tgone.txt\nA\tnew.txt\n");
      expect(readFileSync(join(path, "dep/draft"), "utf8")).toBe("draft\n");
      expect(existsSync(join(path, "out/b.txt"))).toBe(false);
      expect(existsSync(join(path, "planted.txt"))).toBe(false);
    });

    test("that writes a file has git commit each file the turn made, however the turn spells its directory (CORE-1613)", async () => {
      const { repo, git, path, changed } = withFiles("cat; echo planted > planted.txt", { "Dir/a.txt": "a\n" });
      const inPath = (...args: string[]): string => repo.git("-C", path, "-c", "filter.x.clean=cat", ...args);
      renameSync(join(path, "Dir"), join(path, "moved"));
      renameSync(join(path, "moved"), join(path, "dir"));
      writeFileSync(join(path, "dir/new.txt"), "new\n");
      for (const [name, args] of [
        ["staged.txt", []],
        ["announced.txt", ["--intent-to-add"]],
      ] as const) {
        writeFileSync(join(path, name), "turn\n");
        inPath("add", ...args, name);
      }

      await git.commitAll(path, "turn");

      const names = changed().toLowerCase().split("\n");
      for (const name of ["base.key", "dir/new.txt", "staged.txt", "announced.txt"])
        expect(names).toContain(`a\t${name}`);
      expect(names.join()).not.toContain("planted");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    });

    test.each([
      ["left it on disk", false],
      ["staged it", true],
    ])(
      "that writes a file which the turn put under it does not have the file committed as the base holds it, when the turn wrote the .gitattributes and %s (CORE-1613)",
      async (_, stages) => {
        const { repo, git, path } = withFiles(`${UPPER}; echo line >> sub/z.txt`, { "sub/z.txt": "secret\n" });
        writeFileSync(join(path, "sub/.gitattributes"), "z.txt filter=x\n");
        if (stages) repo.git("-C", path, "-c", "filter.x.clean=cat", "add", "sub/.gitattributes");
        utimesSync(join(path, "sub/z.txt"), 1_577_880_000, 1_577_880_000);

        await git.commitAll(path, "turn");

        expect(repo.git("show", `${BRANCH}:sub/z.txt`)).toMatch(/^SECRET\n/);
      },
    );

    test("that writes to the file it cleans does not have it committed in plaintext, when the turn staged it so (CORE-1613)", async () => {
      const { repo, git, path } = withFiles(`${UPPER}; echo line >> base.key; echo line >> z.txt`, { "z.txt": "z\n" });
      repo.git("-C", path, "-c", "filter.x.clean=cat", "add", "base.key");

      await git.commitAll(path, "turn");

      expect(repo.git("show", `${BRANCH}:base.key`)).toMatch(/^SECRET\n/);
      expect(repo.git("show", `${BRANCH}:z.txt`)).toBe("z\n");
    });

    test("that the turn set up, and that writes to a file it covers, does not have it committed in plaintext (CORE-1613)", async () => {
      const { repo, git, base, path } = withFiles(`${UPPER}; echo line >> z.key; echo line >> z.txt`, {
        "z.key": "secret\n",
        "z.txt": "z\n",
      });
      utimesSync(join(path, "z.key"), 1_577_880_000, 1_577_880_000);

      // As cleanPrograms gave them just before the turn, when git's configuration had no such filter.
      await git.commitAll(path, "turn", undefined, base, undefined, new Map());

      expect(repo.git("show", `${BRANCH}:z.key`)).toMatch(/^SECRET\n/);
      expect(repo.git("show", `${BRANCH}:z.txt`)).toBe("z\n");
    });

    test("that makes a .gitattributes puts back no secret in plaintext that git-crypt covers since the setup command (CORE-1613)", async () => {
      const { repo, git, path } = withFiles("cat; mkdir -p sub; echo '* ident' > sub/.gitattributes", {
        ".gitattributes": "*.key filter=x\ns.txt filter=git-crypt\n",
        "s.txt": "secret\n",
      });
      repo.git("config", "filter.git-crypt.clean", `printf '\\0GITCRYPT\\0'; ${UPPER}`);
      utimesSync(join(path, "s.txt"), 1_577_880_000, 1_577_880_000);

      await git.commitAll(path, "turn");

      expect(repo.git("show", `${BRANCH}:s.txt`)).toBe("\0GITCRYPT\0SECRET\n");
    });

    test("that writes to a file git tracks leaves none of it, also when the turn changed a .gitattributes (CORE-1613)", async () => {
      const { git, path, changed } = withFiles("cat; echo line >> z.txt", { "z.txt": "z\n" });
      mkdirSync(join(path, "sub"));
      writeFileSync(join(path, "sub/.gitattributes"), "*.md text\n");

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\nA\tsub/.gitattributes\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
    });

    test.each<[string, string, string[]]>([
      ["the turn made read-only, with an empty one in it", "true", ["mkdir", "-p", "ro/empty"]],
      ["the turn made read-only, where it writes", "echo line >> ro/z.txt", []],
      ["the turn made read-only, with a file it would change", "true", ["touch", "-t", "202001010000", "ro/z.key"]],
      ["it made read-only itself", "[ -d own ] || { mkdir own && echo x > own/x && chmod 555 own; }", []],
    ])("stops nothing for a directory %s (CORE-1613)", async (_, writes, [program = "true", ...args]) => {
      const { repo, git, path, changed } = withFiles(`tr a-z A-Z; ${writes}`, { "ro/z.txt": "z\n", "ro/z.key": "z\n" });
      execFileSync(program, args, { cwd: path, env: repo.env });
      chmodSync(join(path, "ro"), 0o555);
      onTestFinished(() => void execFileSync("chmod", ["-R", "u+w", path]));

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
      expect(lstatSync(join(path, "ro")).mode & 0o777).toBe(0o555);
    });

    test("leaves a directory git sees nothing in: an empty one, as the setup command makes, and one with only what git ignores (CORE-1613)", async () => {
      const { git, path, changed } = withFiles("cat; mkdir -p cache/a && echo planted > cache/a/b", {
        ".gitignore": "*.log\n",
      });
      for (const dir of ["tmp", "deep/empty", "logs"]) mkdirSync(join(path, dir), { recursive: true });
      writeFileSync(join(path, "logs/a.log"), "ours\n");

      await git.commitAll(path, "turn");

      expect(changed()).toBe("A\tbase.key\n");
      expect(git.tree(path)).toBe(git.treeId(path, "HEAD"));
      for (const name of ["tmp", "deep/empty", "logs/a.log"]) expect(existsSync(join(path, name))).toBe(true);
      expect(existsSync(join(path, "cache/a/b"))).toBe(false);
    });

    test("goes on beside a directory git cannot read, and leaves what it holds (CORE-1613)", async () => {
      const { git, path, changed } = withFiles("cat; echo planted > planted.txt", {});
      mkdirSync(join(path, "locked"));
      writeFileSync(join(path, "locked/f"), "f\n");
      chmodSync(join(path, "locked"), 0);
      const open = (): void => chmodSync(join(path, "locked"), 0o755);
      onTestFinished(open);

      await git.commitAll(path, "turn");

      open();
      expect(changed()).toBe("A\tbase.key\n");
      expect(existsSync(join(path, "planted.txt"))).toBe(false);
      expect(readFileSync(join(path, "locked/f"), "utf8")).toBe("f\n");
    });

    test("whose file cannot be taken back commits nothing, and git says which it is (CORE-1613)", async () => {
      const { repo, base, path } = withFiles("cat; echo line >> z.txt", { "z.txt": "z\n" });
      const bin = join(repo.stateHome, "bin");
      mkdirSync(bin);
      const real = shellQuote(gitProgram(repo.env));
      const refuses = `case "$*" in *" checkout-index "*) echo "unable to unlink old 'z.txt'" >&2; exit 1;; esac`;
      writeFileSync(join(bin, "git"), `#!/bin/sh\n${refuses}\nexec ${real} "$@"\n`, { mode: 0o755 });
      const git = createGit({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` });

      await expect(git.commitAll(path, "turn")).rejects.toThrow("unable to unlink old 'z.txt'");

      expect(git.head(path)).toBe(base);
      expect(repo.git("-C", path, "diff", "--cached", "--name-only")).toBe("");
    });

    test.each<[string, (repo: FixtureRepo, path: string) => string, boolean]>([
      ["names it as the work tree", (repo) => `git config --worktree core.worktree ${shellQuote(repo.dir)}`, true],
      ["says that the worktree has none", () => "git config --worktree core.bare true", true],
      [
        "puts a link to it in the worktree's place",
        (repo, path) =>
          `mv ${shellQuote(path)} ${shellQuote(`${path}.moved`)}; ln -s ${shellQuote(repo.dir)} ${shellQuote(path)}`,
        false,
      ],
    ])("changes nothing in a person's checkout when it %s (CORE-1613)", async (_, does, commits) => {
      const { repo, git, base, path } = withFiles("cat", { "code.txt": "ok\n" });
      const once = shellQuote(join(repo.stateHome, "once"));
      const then = `${ELSEWHERE}; [ -e ${once} ] || { touch ${once}; git config extensions.worktreeConfig true; ${does(repo, path)}; }`;
      repo.git("config", "filter.x.clean", `cat; ${then}`);
      const theirs = { "code.txt": "changed\n", "mine.txt": "mine\n", "base.key": "a person's\n" };
      for (const [name, content] of Object.entries(theirs)) writeFileSync(join(repo.dir, name), content);
      const indexed = lstatSync(join(repo.dir, ".git/index")).mtimeMs;

      const committed = git.commitAll(path, "turn");

      if (commits) await committed;
      else await expect(committed).rejects.toThrow("was replaced while the driver committed the turn");
      for (const [name, content] of Object.entries(theirs))
        expect(readFileSync(join(repo.dir, name), "utf8")).toBe(content);
      expect(lstatSync(join(repo.dir, ".git/index")).mtimeMs).toBe(indexed);
      expect(repo.git("rev-parse", "main").trim()).toBe(base);
      expect(repo.git("diff", "--cached", "--name-only")).toBe("");
      expect(repo.git("rev-parse", BRANCH).trim() === base).toBe(!commits);
      if (commits) expect(repo.git("show", `${BRANCH}:base.key`)).toBe("secret\n");
    });

    test("that writes to a file of Git LFS has git-lfs put it back with none of the repository's settings (CORE-1613)", async () => {
      const { repo, git, path, changed } = withFiles("cat; echo line >> a.bin", { "a.bin": "bin\n" });
      const log = join(repo.stateHome, "smudged");
      const says = `echo "url=$(git config lfs.url)" >> ${shellQuote(log)}`;
      const filters = { ...lfsThatRuns(repo, `cat; ${says}`), "filter.lfs.required": "true" };
      for (const [key, value] of Object.entries(filters)) repo.git("config", key, value);
      repo.git("config", "lfs.url", "https://turn.example.invalid");
      writeFileSync(join(repo.dir, ".git/info/attributes"), "*.bin filter=lfs\n");

      await git.commitAll(path, "turn", { filters, files: {}, keys: {} });

      expect(changed()).toBe("A\tbase.key\n");
      expect(readFileSync(join(path, "a.bin"), "utf8")).toBe("bin\n");
      expect(readFileSync(log, "utf8")).toBe("url=\n");
    });

    test("cleans a path with a line feed", async () => {
      const { git, path, inPath, stageRaw } = withFilter(UPPER);
      stageRaw("two\nlines.key", "secret\n");

      await git.commitAll(path, "turn");

      expect(inPath("show", "HEAD:two\nlines.key")).toBe("SECRET\n");
    });

    describe("of a file the turn left off the disk, marked skip-worktree (CORE-1604)", () => {
      /** Marks `file` in the worktree at `path` and removes it, as a sparse checkout does. */
      const leavesOut = (path: string, inPath: (...args: string[]) => string, file: string): void => {
        inPath("update-index", "--skip-worktree", file);
        rmSync(join(path, file));
      };

      test.each([
        ["staged", false],
        ["committed", true],
      ])("commits nothing when the turn %s it as it was on disk, and names it", async (_, commits) => {
        const { git, base, path, inPath, stageRaw } = withFilter(UPPER);
        stageRaw("away.key", "secret\n");
        if (commits) inPath("commit", "--quiet", "--message", "the turn's own");
        leavesOut(path, inPath, "away.key");
        const [head, index] = [git.head(path), inPath("ls-files", "-v", "--stage")];

        await expect(git.commitAll(path, "turn", undefined, base)).rejects.toThrow(
          'the turn staged "away.key" otherwise than its clean filter leaves it, and left it off the disk',
        );

        expect(git.head(path)).toBe(head);
        expect(inPath("ls-files", "-v", "--stage")).toBe(index);
      });

      test("commits it when the turn staged it converted, though its git then took it off the disk", async () => {
        const { git, base, path, inPath } = withFilter(UPPER);
        writeFileSync(join(path, "away.key"), "secret\n");
        inPath("add", "--force", "away.key");
        inPath("commit", "--quiet", "--message", "the turn's own");
        inPath("sparse-checkout", "set", "--no-cone", "/*", "!/*.key");
        expect(existsSync(join(path, "away.key"))).toBe(false);

        await git.commitAll(path, "turn", undefined, base);

        expect(inPath("diff", "--name-only", base, "HEAD")).toBe("away.key\n");
        expect(inPath("show", "HEAD:away.key")).toBe("SECRET\n");
        expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
      });

      test("commits nothing when the turn committed it raw in a directory that a sparse index holds as one entry", async () => {
        const { git, base, path, inPath, stageRaw } = withFilter(UPPER);
        mkdirSync(join(path, "d/e"), { recursive: true });
        stageRaw("d/e/away.key", "secret\n");
        inPath("commit", "--quiet", "--message", "the turn's own");
        // As git leaves it with the filter failing: with it, the file would be another than the index's, and stay.
        inPath("-c", "filter.x.clean=", "sparse-checkout", "set", "--cone", "--sparse-index", "s");
        expect(inPath("ls-files", "--sparse")).toContain("d/\n");

        await expect(git.commitAll(path, "turn", undefined, base)).rejects.toThrow('the turn staged "d/e/away.key"');
      });

      test.each([
        ["", "100644"],
        [", also with another mode", "100755"],
      ])("commits one the turn put under the filter converted%s", async (_, mode) => {
        const { repo, git, base, path, inPath } = putUnder(false);
        if (mode === "100755") inPath("update-index", "--chmod=+x", "base.key");
        repo.git("config", "filter.x.clean", "tr A-Z a-z");
        leavesOut(path, inPath, "base.key");

        await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

        expect(inPath("show", "HEAD:base.key")).toBe("base\n");
        expect(inPath("ls-tree", "HEAD", "base.key").slice(0, 6)).toBe(mode);
        expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
      });

      test("commits one the turn put under the filter converted in a directory that cannot be written, whose mode it keeps", async () => {
        const { git, path, inPath } = withFilter(UPPER);
        mkdirSync(join(path, "ro"));
        writeFileSync(join(path, "ro/a.txt"), "a\n");
        inPath("add", "ro/a.txt");
        inPath("commit", "--quiet", "--message", "an earlier turn's");
        const before = git.head(path);
        appendFileSync(join(path, ".gitattributes"), "a.txt filter=x\n");
        leavesOut(path, inPath, "ro/a.txt");
        chmodSync(join(path, "ro"), 0o555);
        onTestFinished(() => chmodSync(join(path, "ro"), 0o755));

        await git.commitAll(path, "turn", undefined, before);

        expect(inPath("show", "HEAD:ro/a.txt")).toBe("A\n");
        expect(lstatSync(join(path, "ro")).mode & 0o777).toBe(0o555);
      });

      test("commits the link that leads nowhere which the turn left in its place, and not what it had staged", async () => {
        const { git, base, path, inPath, stageRaw } = withFilter(UPPER);
        stageRaw("away.key", "secret\n");
        leavesOut(path, inPath, "away.key");
        symlinkSync("nowhere", join(path, "away.key"));

        await git.commitAll(path, "turn", undefined, base);

        expect(inPath("ls-tree", "HEAD", "away.key").slice(0, 6)).toBe("120000");
        expect(inPath("show", "HEAD:away.key")).toBe("nowhere");
      });

      test("commits nothing when a link git ignores stands in place of its directory", async () => {
        const { git, base, path, inPath, stageRaw } = withFilter(UPPER);
        mkdirSync(join(path, "d"));
        stageRaw("d/away.key", "secret\n");
        inPath("update-index", "--skip-worktree", "d/away.key");
        rmSync(join(path, "d"), { recursive: true });
        symlinkSync("nowhere", join(path, "d"));
        writeFileSync(join(path, ".gitignore"), "d\n");

        await expect(git.commitAll(path, "turn", undefined, base)).rejects.toThrow('the turn staged "d/away.key"');

        expect(git.head(path)).toBe(base);
      });

      test.each([
        ["file", (at: string): void => writeFileSync(at, "one page\n"), "one page\n"],
        ["link", (at: string): void => symlinkSync("a.txt", at), "a.txt"],
      ])("commits the %s the turn left in place of its directory, and keeps it on disk", async (_, leaves, held) => {
        const { git, base, path, inPath } = withFilter(UPPER);
        mkdirSync(join(path, "d"));
        writeFileSync(join(path, "d/away.key"), "secret\n");
        inPath("add", "--force", "d/away.key");
        inPath("commit", "--quiet", "--message", "the turn's own");
        inPath("update-index", "--skip-worktree", "d/away.key");
        rmSync(join(path, "d"), { recursive: true });
        leaves(join(path, "d"));

        await git.commitAll(path, "turn", undefined, base);

        expect(inPath("diff", "--name-only", base, "HEAD")).toBe("d\n");
        expect(inPath("show", "HEAD:d")).toBe(held);
        expect(lstatSync(join(path, "d")).isDirectory()).toBe(false);
        expect(git.tree(path)).toBe(inPath("rev-parse", "HEAD^{tree}").trim());
      });

      test.each([
        ["staged raw, off the disk, behind a link git ignores", true],
        ["on disk, in a directory git ignores", false],
      ])("commits nothing when a .gitattributes git ignores takes it from its filter: %s", async (_, isOff) => {
        const { repo, git, base, path, inPath, stageRaw } = withFilter(UPPER);
        appendFileSync(join(repo.dir, ".git/info/exclude"), "d\n");
        mkdirSync(join(path, "d"));
        stageRaw("d/away.key", "secret\n");
        const rules = join(isOff ? join(repo.stateHome, "elsewhere") : join(path, "d"), ".gitattributes");
        if (isOff) {
          inPath("update-index", "--skip-worktree", "d/away.key");
          rmSync(join(path, "d"), { recursive: true });
          mkdirSync(dirname(rules));
          symlinkSync(dirname(rules), join(path, "d"));
        }
        writeFileSync(rules, "away.key -filter\n");

        await expect(git.commitAll(path, "turn", undefined, base)).rejects.toThrow(
          '"d/.gitattributes", which git ignores, takes "d/away.key" from the clean filter',
        );

        expect(git.head(path)).toBe(base);
      });

      test("commits a turn that left a directory nobody can search in place of a sparse one", async () => {
        const { git, base, path, inPath } = withFilter(UPPER);
        mkdirSync(join(path, "d"));
        writeFileSync(join(path, "d/a.txt"), "a\n");
        inPath("add", "d/a.txt");
        inPath("commit", "--quiet", "--message", "the turn's own");
        inPath("update-index", "--skip-worktree", "d/a.txt");
        rmSync(join(path, "d/a.txt"));
        chmodSync(join(path, "d"), 0);
        onTestFinished(() => chmodSync(join(path, "d"), 0o755));

        await git.commitAll(path, "turn", undefined, base);

        expect(inPath("show", "HEAD:d/a.txt")).toBe("a\n");
      });

      test("starts no filter for one the turn left alone, nor for a symbolic link it puts under one", async () => {
        const { repo, git, path } = withFilterOf("*.key filter=x\n");
        const inPath = (...args: string[]): string =>
          repo.git("-C", path, "-c", "user.name=agent", "-c", "user.email=agent@example.invalid", ...args);
        symlinkSync("base.key", join(path, "link"));
        inPath("add", "--all");
        inPath("commit", "--quiet", "--message", "a link");
        const base = git.head(path);
        repo.git("config", "filter.x.clean", "exit 1");
        writeFileSync(join(path, ".gitattributes"), "*.key filter=x\nlink filter=x\n");
        for (const file of ["base.key", "link"]) leavesOut(path, inPath, file);

        await git.commitAll(path, "turn", undefined, base, undefined, git.cleanPrograms(path));

        expect(inPath("diff", "--name-only", base, "HEAD")).toBe(".gitattributes\n");
      });

      test.each([
        ["encrypted, leaves it so", true],
        ["in plaintext, commits nothing", false],
      ])("under git-crypt, staged by the turn %s", async (_, encrypts) => {
        const repo = createFixtureRepo({ ".gitattributes": "*.secret filter=git-crypt\n" });
        onTestFinished(repo.cleanup);
        installFakeCrypt(repo, { "a.secret": "one\n" });
        const git = createGit(repo.env);
        const base = git.head(repo.dir);
        const path = join(repo.stateHome, "worktrees", RUN);
        const conversions = git.addWorktree(repo.dir, path, BRANCH, base);
        const inPath = (...args: string[]): string => repo.git("-C", path, ...args);
        writeFileSync(join(path, "b.secret"), "two\n");
        const off = ["-c", "filter.git-crypt.clean=", "-c", "filter.git-crypt.required=false"];
        inPath(...(encrypts ? [] : off), "add", "b.secret");
        const staged = inPath("rev-parse", ":b.secret");
        leavesOut(path, inPath, "b.secret");

        const committed = git.commitAll(path, "turn", conversions, base);

        if (encrypts) await committed;
        else
          await expect(committed).rejects.toThrow(
            'the turn staged "b.secret" otherwise than its clean filter leaves it',
          );
        if (encrypts) expect(inPath("rev-parse", "HEAD:b.secret")).toBe(staged);
        else expect(git.head(path)).toBe(base);
      });
    });
  });
});

describe("worktreeEnv", () => {
  test("drops every variable that points git at a place, and keeps the rest", () => {
    const env: NodeJS.ProcessEnv = {
      HOME: "/home/a",
      GIT_AUTHOR_NAME: "a",
      ...Object.fromEntries(LOCATION_VARIABLES.map((n) => [n, "/x"])),
    };
    expect(worktreeEnv(env)).toEqual({ HOME: "/home/a", GIT_AUTHOR_NAME: "a" });
    expect(env.GIT_DIR).toBe("/x");
  });
});

describe("canCommit", () => {
  test("is true with an identity and false without one", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    expect(git.canCommit(repo.dir)).toBe(true);
    repo.git("config", "--unset", "user.email");
    repo.git("config", "--unset", "user.name");
    repo.git("config", "user.useConfigOnly", "true");
    expect(git.canCommit(repo.dir)).toBe(false);
  });
});

describe("the branch a turn's commit goes to (CORE-1643)", () => {
  /** A run's worktree with a change, its git directories, and what commits it on the run's branch. */
  function turned() {
    const setup = withWorktree();
    const { repo, git, path } = setup;
    writeFileSync(join(path, "a.txt"), "a\n");
    const inPath = (...args: string[]) => repo.git("-C", path, ...args).trim();
    const place = { root: join(repo.dir, ".git"), branch: BRANCH };
    const commit = (): Promise<void> => git.commitAll(path, "turn", undefined, undefined, undefined, undefined, place);
    return { ...setup, inPath, commit, own: inPath("rev-parse", "--absolute-git-dir") };
  }

  test.each<[string, (setup: ReturnType<typeof turned>) => void]>([
    ["a branch that no worktree has checked out", ({ inPath }) => inPath("checkout", "--quiet", "-b", "theirs")],
    ["no branch", ({ inPath }) => inPath("checkout", "--quiet", "--detach")],
    [
      "a branch, by a link in the place of HEAD",
      ({ inPath, own }) => {
        inPath("branch", "theirs");
        rmSync(join(own, "HEAD"));
        symlinkSync("refs/heads/theirs", join(own, "HEAD"));
      },
    ],
    [
      "no branch, with the run's own gone",
      ({ inPath }) => {
        inPath("checkout", "--quiet", "--detach");
        inPath("branch", "--quiet", "-D", BRANCH);
      },
    ],
    [
      "another branch, a filter's doing",
      ({ repo, inPath }) => {
        inPath("branch", "theirs");
        mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
        writeFileSync(join(repo.dir, ".git/info/attributes"), "a.txt filter=x\n");
        repo.git("config", "filter.x.clean", "git symbolic-ref HEAD refs/heads/theirs; cat");
      },
    ],
  ])("is the run's, whatever HEAD names: %s", async (_, moves) => {
    const setup = turned();
    const { repo, base, inPath, commit } = setup;
    moves(setup);
    await commit();
    expect(inPath("symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
    expect(inPath("rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([base]);
    expect(inPath("diff", "--name-only", base, "HEAD")).toBe("a.txt");
    expect(inPath("status", "--porcelain")).toBe("");
    const others = repo.git(
      "for-each-ref",
      "--format=%(refname) %(objectname)%(symref)",
      "refs/heads/main",
      "refs/heads/theirs",
    );
    for (const line of others.trim().split("\n")) expect(line.split(" ")[1]).toBe(base);
  });

  test("is not made when git cannot move the run's: nothing else moves", async () => {
    const { repo, base, inPath, commit } = turned();
    inPath("checkout", "--quiet", "--detach");
    inPath("branch", "--quiet", "-D", BRANCH);
    // git writes no ref where one is below it.
    repo.git("branch", `${BRANCH}/x`);
    await expect(commit()).rejects.toThrow(`cannot lock ref 'refs/heads/${BRANCH}'`);
    expect(inPath("rev-parse", "HEAD", "main", `${BRANCH}/x`).split("\n")).toEqual([base, base, base]);
  });

  test("is not made when `.git` of the worktree names the checkout's git directory, whose HEAD stays detached", async () => {
    const { repo, git, base, path, commit } = turned();
    repo.git("checkout", "--quiet", "--detach");
    writeFileSync(join(path, ".git"), `gitdir: ${join(repo.dir, ".git")}\n`);
    await expect(commit()).rejects.toThrow("is not the worktree git records there: its .git names another");
    expect(git.headRef(repo.dir)).toBeNull();
    expect(repo.git("rev-parse", "HEAD", "main", BRANCH).trim().split("\n")).toEqual([base, base, base]);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("is not made when git cannot put HEAD back: the run's branch is where it was", async () => {
    const { base, inPath, own, commit } = turned();
    inPath("checkout", "--quiet", "--detach");
    writeFileSync(join(own, "HEAD.lock"), "");
    await expect(commit()).rejects.toThrow("HEAD.lock");
    expect(inPath("rev-parse", "HEAD", "main", BRANCH).split("\n")).toEqual([base, base, base]);
    expect(inPath("diff", "--cached", "--name-only")).toBe("");
    rmSync(join(own, "HEAD.lock"));
    // With no branch before it, there is none after it.
    inPath("branch", "--quiet", "-D", BRANCH);
    writeFileSync(join(own, "HEAD.lock"), "");
    await expect(commit()).rejects.toThrow("HEAD.lock");
    expect(inPath("branch", "--list", BRANCH)).toBe("");
  });

  test("is not made when HEAD left the commit the turn started from: the run's branch keeps that commit", async () => {
    const { repo, git, base, path, inPath, commit } = turned();
    await commit();
    const first = inPath("rev-parse", "HEAD");
    writeFileSync(join(path, "b.txt"), "b\n");
    inPath("checkout", "--quiet", "--detach", base);
    const place = { root: join(repo.dir, ".git"), branch: BRANCH };
    await expect(git.commitAll(path, "turn", undefined, first, undefined, undefined, place)).rejects.toThrow(
      `HEAD is at ${base.slice(0, 7)}, which does not descend from ${first.slice(0, 7)}, the commit the step before it left`,
    );
    expect(inPath("rev-parse", BRANCH, "main", "HEAD").split("\n")).toEqual([first, base, base]);
  });

  describe("of a turn that committed everything itself, off the run's branch (CORE-1660)", () => {
    /** As `turned`, with the change committed by the turn after `git checkout --quiet` with `leaves`. */
    function committed(...leaves: string[]) {
      const setup = turned();
      const { repo, git, path, inPath } = setup;
      const commits = (file: string): string => {
        writeFileSync(join(path, file), `${file}\n`);
        inPath("add", file);
        inPath("commit", "--quiet", "-m", "theirs");
        return inPath("rev-parse", "HEAD");
      };
      inPath("checkout", "--quiet", ...leaves);
      const place = { root: join(repo.dir, ".git"), branch: BRANCH };
      const commitFrom = (before: string, ledTo: string[] = []): Promise<void> =>
        git.commitAll(path, "turn", undefined, before, undefined, undefined, place, undefined, ledTo);
      const parentsOf = (commit: string): string[] =>
        inPath("rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
      return { ...setup, commits, commitFrom, parentsOf, theirs: commits("a.txt") };
    }

    test.each([["a branch it made", ["-b", "feature/x"]] as const, ["no branch", ["--detach"]] as const])(
      "is on top of the turn's own, with HEAD on %s",
      async (_, leaves) => {
        const { base, inPath, commit, parentsOf, theirs } = committed(...leaves);
        await commit();
        expect(parentsOf("HEAD")).toEqual([theirs]);
        expect(inPath("log", "-1", "--format=%s")).toBe("turn");
        expect(inPath("rev-parse", "HEAD^{tree}")).toBe(inPath("rev-parse", `${theirs}^{tree}`));
        expect(inPath("rev-parse", "main")).toBe(base);
        expect(inPath("symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
        expect(inPath("status", "--porcelain")).toBe("");
      },
    );

    test("goes on a join with the run's branch for each later turn that goes back to that branch, also one that changes nothing", async () => {
      const { base, inPath, commit, commits, commitFrom, parentsOf } = committed("-b", "feature/x");
      await commit();
      for (const file of ["b.txt", null, "c.txt"]) {
        const before = inPath("rev-parse", BRANCH);
        inPath("checkout", "--quiet", "feature/x");
        if (file !== null) commits(file);
        const theirs = inPath("rev-parse", "feature/x");
        await commitFrom(before);
        const [join = "", ...more] = parentsOf("HEAD");
        expect(more).toEqual([]);
        expect(parentsOf(join)).toEqual([theirs, before]);
        const trees = inPath("rev-parse", "HEAD^{tree}", `${join}^{tree}`, `${theirs}^{tree}`).split("\n");
        expect(new Set(trees).size).toBe(1);
      }
      expect(inPath("diff", "--name-only", base, "HEAD").split("\n")).toEqual(["a.txt", "b.txt", "c.txt"]);
      expect(inPath("rev-parse", "main")).toBe(base);
      expect(inPath("symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
      expect(inPath("status", "--porcelain")).toBe("");
    });

    test("holds, on a join, what the later turn left uncommitted, and is the last one that is no merge", async () => {
      const { path, inPath, commit, commits, commitFrom } = committed("-b", "feature/x");
      await commit();
      const before = inPath("rev-parse", "HEAD");
      inPath("checkout", "--quiet", "feature/x");
      commits("b.txt");
      writeFileSync(join(path, "c.txt"), "c\n");
      await commitFrom(before);
      expect(inPath("diff", "--name-only", "HEAD~1", "HEAD")).toBe("c.txt");
      expect(inPath("rev-list", "--no-merges", "-n", "1", "HEAD")).toBe(inPath("rev-parse", "HEAD"));
    });

    /** Each leaves HEAD on feature/x, which lacks what the run's branch holds, and gives the commit the run's branch is at. */
    const LOST: [string, (setup: ReturnType<typeof committed>) => Promise<string>][] = [
      [
        "a file the earlier turn left uncommitted",
        async ({ path, inPath, commit }) => {
          writeFileSync(join(path, "b.txt"), "b\n");
          await commit();
          return inPath("rev-parse", BRANCH);
        },
      ],
      [
        // The base has the same files as the run's branch then, and the last commit the two share has not.
        "the removal of a file by a turn on the run's branch since",
        async ({ inPath, commit, commitFrom }) => {
          await commit();
          inPath("rm", "--quiet", "a.txt");
          await commitFrom(inPath("rev-parse", BRANCH));
          return inPath("rev-parse", BRANCH);
        },
      ],
      [
        // The two share two last commits then, and one of them has the same files as the run's branch.
        "what a merge on the run's branch left out of another branch, which HEAD's has merged",
        async ({ inPath, commit, commits, commitFrom }) => {
          await commit();
          const first = inPath("rev-parse", BRANCH);
          inPath("checkout", "--quiet", "-b", "side", "feature/x");
          commits("b.txt");
          inPath("checkout", "--quiet", BRANCH);
          inPath("merge", "--quiet", "--no-edit", "-s", "ours", "side");
          await commitFrom(first);
          inPath("checkout", "--quiet", "--detach", first);
          inPath("merge", "--quiet", "--no-edit", "side");
          inPath("branch", "--quiet", "--force", "feature/x", "HEAD");
          return inPath("rev-parse", BRANCH);
        },
      ],
    ];

    test.each(LOST)("is not made when the branch the turn went back to lacks %s", async (_, plays) => {
      const setup = committed("-b", "feature/x");
      const { inPath, commitFrom } = setup;
      const before = await plays(setup);
      inPath("checkout", "--quiet", "feature/x");
      await expect(commitFrom(before)).rejects.toThrow(
        new RegExp(
          `^HEAD is at \\w+, which does not descend from ${before.slice(0, 7)}, the commit the step before it left$`,
        ),
      );
      expect(inPath("rev-parse", BRANCH)).toBe(before);
    });

    test("is not made when the turn committed on the run's branch first, and is once that branch no longer holds it", async () => {
      const { base, inPath, commit, commits, commitFrom, parentsOf, theirs } = committed("-b", "feature/x");
      await commit();
      const before = inPath("rev-parse", BRANCH);
      const lost = commits("b.txt");
      inPath("checkout", "--quiet", "feature/x");
      await expect(commitFrom(before)).rejects.toThrow(
        `HEAD is at ${theirs.slice(0, 7)}, which does not descend from ${lost.slice(0, 7)}, where the turn left the run's branch`,
      );
      expect(inPath("rev-parse", BRANCH)).toBe(lost);
      inPath("branch", "--quiet", "--force", BRANCH, base);
      await commitFrom(before);
      expect(parentsOf("HEAD~1")).toEqual([theirs, before]);
    });

    test("is not made when the branch the turn went back to holds a commit that a ref led to before the turn", async () => {
      const { inPath, commit, commits, commitFrom, parentsOf, theirs } = committed("-b", "feature/x");
      await commit();
      const before = inPath("rev-parse", BRANCH);
      const tree = inPath("rev-parse", `${theirs}^{tree}`);
      const foreign = inPath("commit-tree", tree, "-p", theirs, "-m", "someone else's");
      inPath("update-ref", "refs/heads/feature/x", foreign);
      inPath("checkout", "--quiet", "feature/x");
      const second = commits("b.txt");
      // A ref can lead to a tree too, and to an object that is gone.
      const others = [tree, "1".repeat(40)];
      await expect(commitFrom(before, [foreign, ...others])).rejects.toThrow(
        `the commit the step before it left, and holds ${foreign.slice(0, 7)}, which a ref led to before the turn`,
      );
      expect(inPath("rev-parse", BRANCH)).toBe(before);
      await commitFrom(before, [theirs, before, ...others]);
      expect(parentsOf("HEAD~1")).toEqual([second, before]);
    });

    test("gets one on top that holds what the turn left uncommitted, and the turn's branch stays", async () => {
      const { path, inPath, commit, theirs } = committed("-b", "feature/x");
      writeFileSync(join(path, "b.txt"), "b\n");
      await commit();
      expect(inPath("rev-parse", `${BRANCH}~1`, "feature/x").split("\n")).toEqual([theirs, theirs]);
      expect(inPath("diff", "--name-only", theirs, BRANCH)).toBe("b.txt");
    });

    test("is made when other refs and HEAD of another worktree are at the turn's own already, and none of them moves", async () => {
      const { repo, inPath, commit, theirs } = committed("-b", "feature/x");
      repo.git("checkout", "--quiet", "--detach", theirs);
      const refs = ["refs/tags/v1", "refs/remotes/origin/x", "refs/heads/main"];
      for (const ref of refs) repo.git("update-ref", ref, theirs);
      await commit();
      expect(inPath("rev-parse", `${BRANCH}~1`, ...refs).split("\n")).toEqual([theirs, theirs, theirs, theirs]);
      expect(repo.git("rev-parse", "HEAD").trim()).toBe(theirs);
    });

    test("does not move the run's branch when a symbolic ref names it, and names that ref alone", async () => {
      const { repo, inPath, commit, theirs } = committed("-b", "feature/x");
      repo.git("checkout", "--quiet", "--detach");
      inPath("branch", "--quiet", "-D", BRANCH);
      repo.git("symbolic-ref", "refs/heads/main", `refs/heads/${BRANCH}`);
      await expect(commit()).rejects.toThrow(/to which these lead too: refs\/heads\/main$/);
      expect(inPath("branch", "--list", BRANCH)).toBe("");
      expect(inPath("symbolic-ref", "HEAD")).toBe("refs/heads/feature/x");
      expect(inPath("rev-parse", "HEAD")).toBe(theirs);
    });

    test("is taken back when a ref that was at that commit already leads to the run's branch once it moved", async () => {
      const { repo, base, inPath, commit, theirs } = committed("-b", "feature/x");
      repo.git("branch", "theirs", theirs);
      repo.git("pack-refs", "--all");
      const heads = join(repo.dir, ".git/refs/heads");
      mkdirSync(heads, { recursive: true });
      // The link goes through the directory of the run's branch, which is there only once the branch moves: until then git
      // reads the packed ref, and from then on the file, a symbolic ref to the run's branch.
      writeFileSync(join(repo.dir, ".git/names-it"), `ref: refs/heads/${BRANCH}\n`);
      rmSync(join(heads, dirname(BRANCH)), { recursive: true, force: true });
      rmSync(join(heads, "theirs"), { force: true });
      symlinkSync(`${dirname(BRANCH)}/../../../names-it`, join(heads, "theirs"));
      expect(repo.git("for-each-ref", "--format=%(objectname)%(symref)", "refs/heads/theirs").trim()).toBe(theirs);
      await expect(commit()).rejects.toThrow(/to which these lead too: refs\/heads\/theirs$/);
      expect(inPath("rev-parse", BRANCH, "main").split("\n")).toEqual([base, base]);
      expect(inPath("symbolic-ref", "HEAD")).toBe("refs/heads/feature/x");
    });

    test("is taken back when git cannot put HEAD back", async () => {
      const { base, inPath, own, commit, theirs } = committed("-b", "feature/x");
      writeFileSync(join(own, "HEAD.lock"), "");
      await expect(commit()).rejects.toThrow("HEAD.lock");
      expect(inPath("rev-parse", BRANCH, "feature/x").split("\n")).toEqual([base, theirs]);
      expect(inPath("symbolic-ref", "HEAD")).toBe("refs/heads/feature/x");
    });

    test("is taken back from a join too when git cannot put HEAD back", async () => {
      const { inPath, own, commit, commitFrom, theirs } = committed("-b", "feature/x");
      await commit();
      const before = inPath("rev-parse", BRANCH);
      inPath("checkout", "--quiet", "feature/x");
      writeFileSync(join(own, "HEAD.lock"), "");
      await expect(commitFrom(before)).rejects.toThrow("HEAD.lock");
      expect(inPath("rev-parse", BRANCH, "feature/x").split("\n")).toEqual([before, theirs]);
      expect(inPath("symbolic-ref", "HEAD")).toBe("refs/heads/feature/x");
    });
  });

  test("waits no longer for a lock than a second, whatever git's configuration says", async () => {
    const { repo, base, inPath, commit } = turned();
    repo.git("config", "core.filesRefLockTimeout", "60000");
    writeFileSync(join(repo.dir, ".git/refs/heads", `${BRANCH}.lock`), "");
    const start = performance.now();
    await expect(commit()).rejects.toThrow(`${BRANCH}.lock`);
    expect(performance.now() - start).toBeLessThan(30_000);
    expect(inPath("rev-parse", BRANCH, "main").split("\n")).toEqual([base, base]);
  });

  test.each<[string, (setup: ReturnType<typeof turned>) => void, string]>([
    [
      "a link to the file of the run's, which git packed, leads there",
      ({ repo }) => {
        repo.git("pack-refs", "--all");
        mkdirSync(join(repo.dir, ".git/refs/heads"), { recursive: true });
        rmSync(join(repo.dir, ".git/refs/heads/main"), { force: true });
        symlinkSync(BRANCH, join(repo.dir, ".git/refs/heads/main"));
      },
      "the link refs/heads/main",
    ],
    [
      "a symbolic ref names the run's, which is gone",
      ({ repo, inPath }) => {
        repo.git("checkout", "--quiet", "--detach");
        inPath("branch", "-m", "elsewhere");
        repo.git("symbolic-ref", "refs/heads/main", `refs/heads/${BRANCH}`);
      },
      "refs/heads/main",
    ],
    [
      "a link to the directory of the run's gives it another name",
      ({ repo }) => symlinkSync(dirname(BRANCH), join(repo.dir, ".git/refs/heads/theirs")),
      "the link refs/heads/theirs",
    ],
    [
      // git reads the refs of that directory as the repository's, and the link leads nowhere until the branch moves.
      "a link in a directory that another link leads to names the file of the run's, which git packed",
      ({ repo }) => {
        repo.git("branch", "feature/x");
        repo.git("pack-refs", "--all");
        const elsewhere = join(repo.stateHome, "elsewhere");
        mkdirSync(elsewhere, { recursive: true });
        symlinkSync(join(repo.dir, ".git/refs/heads", BRANCH), join(elsewhere, "x"));
        // A loop is followed once.
        symlinkSync(elsewhere, join(elsewhere, "loop"));
        symlinkSync("itself", join(elsewhere, "itself"));
        mkdirSync(join(repo.dir, ".git/refs/heads"), { recursive: true });
        rmSync(join(repo.dir, ".git/refs/heads/feature"), { recursive: true, force: true });
        symlinkSync(elsewhere, join(repo.dir, ".git/refs/heads/feature"));
      },
      "the link refs/heads/feature/x",
    ],
    [
      // The system follows `l` first, and takes the directory above where it leads.
      "a link leads to the file of the run's, which git packed, by a `..` after another link",
      ({ repo }) => {
        const elsewhere = join(repo.stateHome, "elsewhere");
        mkdirSync(join(elsewhere, "sub"), { recursive: true });
        symlinkSync(join(elsewhere, "sub"), join(repo.stateHome, "l"));
        symlinkSync(join(repo.dir, ".git/refs/heads", dirname(BRANCH)), join(elsewhere, "up"));
        repo.git("pack-refs", "--all");
        mkdirSync(join(repo.dir, ".git/refs/heads"), { recursive: true });
        rmSync(join(repo.dir, ".git/refs/heads/main"), { force: true });
        symlinkSync(`${repo.stateHome}/l/../up/${basename(BRANCH)}`, join(repo.dir, ".git/refs/heads/main"));
      },
      "the link refs/heads/main",
    ],
    [
      "a symbolic ref names the run's, which is gone, with HEAD detached",
      ({ repo, inPath }) => {
        repo.git("checkout", "--quiet", "--detach");
        inPath("checkout", "--quiet", "--detach");
        inPath("branch", "--quiet", "-D", BRANCH);
        repo.git("symbolic-ref", "refs/heads/main", `refs/heads/${BRANCH}`);
      },
      "refs/heads/main",
    ],
    ...(process.platform === "darwin"
      ? [
          [
            "a link names the file of the run's in capitals",
            ({ repo }: ReturnType<typeof turned>) => {
              rmSync(join(repo.dir, ".git/refs/heads/main"), { force: true });
              symlinkSync(BRANCH.toUpperCase(), join(repo.dir, ".git/refs/heads/main"));
            },
            "the link refs/heads/main",
          ] as [string, (setup: ReturnType<typeof turned>) => void, string],
        ]
      : []),
  ])("is not made when %s, and nothing moves", async (_, moves, named) => {
    const setup = turned();
    const { repo, git, base, path, inPath, commit } = setup;
    moves(setup);
    const refs = () => [
      repo.git("for-each-ref", "--format=%(refname) %(objectname)"),
      ...[repo.dir, path].map((dir) => git.headRef(dir)),
    ];
    const before = refs();
    await expect(commit()).rejects.toThrow(`to which these lead too: ${named}`);
    expect(refs()).toEqual(before);
    expect(inPath("rev-parse", "HEAD")).toBe(base);
    // The index is as the turn left it.
    expect(inPath("diff", "--cached", "--name-only")).toBe("");
  });

  // Whichever of the two the driver reads first, the other is another directory.
  test.runIf(!findsAnyLetterCase()).each(["theirs", "THEIRS"])(
    "a link in one of two directories that differ in letter case alone, each behind a link, is named: the one in %s",
    (holds) => {
      const { repo, git } = turned();
      for (const name of ["theirs", "THEIRS"]) {
        mkdirSync(join(repo.stateHome, name));
        symlinkSync(join(repo.stateHome, name), join(repo.dir, ".git/refs/heads", name));
      }
      symlinkSync(join(repo.dir, ".git/refs/heads", BRANCH), join(repo.stateHome, holds, "x"));
      expect(git.leadTo(join(repo.dir, ".git"), BRANCH)).toContain(`the link refs/heads/${holds}/x`);
    },
  );

  test("moves the run's branch alone when main shares its file by a hard link: git writes another file", async () => {
    const { repo, base, inPath, commit } = turned();
    const [theirs, ours] = ["main", BRANCH].map((name) => join(repo.dir, ".git/refs/heads", name)) as [string, string];
    rmSync(theirs);
    linkSync(ours, theirs);
    await commit();
    expect(inPath("rev-parse", "main", `${BRANCH}~1`).split("\n")).toEqual([base, base]);
  });

  test("is not made when HEAD left what the turn committed on the run's: the run's branch keeps that commit", async () => {
    const { base, inPath, commit } = turned();
    inPath("add", "a.txt");
    inPath("commit", "--quiet", "-m", "theirs");
    const theirs = inPath("rev-parse", "HEAD");
    inPath("checkout", "--quiet", "--detach", base);
    await expect(commit()).rejects.toThrow(
      `HEAD is at ${base.slice(0, 7)}, which does not descend from ${theirs.slice(0, 7)}, where the turn left the run's branch`,
    );
    expect(inPath("rev-parse", BRANCH, "main").split("\n")).toEqual([theirs, base]);
  });

  test("is not made when HEAD is on a branch with no commit, and says so", async () => {
    const { base, inPath, commit } = turned();
    inPath("checkout", "--quiet", "--orphan", "fresh");
    await expect(commit()).rejects.toThrow(
      "HEAD of the run's worktree names no commit: it is on refs/heads/fresh, which has none",
    );
    expect(inPath("rev-parse", BRANCH, "main").split("\n")).toEqual([base, base]);
  });

  test.each<[string, (setup: ReturnType<typeof turned>) => string, boolean]>([
    ["HEAD", ({ own }) => join(own, "logs/HEAD"), true],
    ["HEAD, once the branch moved", ({ own }) => join(own, "logs/HEAD"), false],
    ["the run's branch", ({ repo }) => join(repo.dir, ".git/logs/refs/heads", BRANCH), true],
  ])(
    "is given up, with no lock left, when a FIFO is in the place of the reflog of %s",
    { timeout: 60_000 },
    async (_, at, on) => {
      const setup = turned();
      const { repo, git, base, path, inPath, own } = setup;
      if (!on) inPath("checkout", "--quiet", "--detach");
      const fifo = at(setup);
      rmSync(fifo, { force: true });
      execFileSync("mkfifo", [fifo]);
      // Read in the end, so that a git with no limit fails the test and does not hold it for ever.
      const reader = spawn("sh", ["-c", 'sleep 15; exec cat "$0"', fifo], { stdio: "ignore" });
      onTestFinished(() => void reader.kill("SIGKILL"));
      const place = { root: join(repo.dir, ".git"), branch: BRANCH };
      await expect(git.commitAll(path, "turn", undefined, undefined, 2_000, undefined, place)).rejects.toThrow(
        "was killed at its limit of 2s",
      );
      expect(inPath("rev-parse", BRANCH, "HEAD", "main").split("\n")).toEqual([base, base, base]);
      expect(existsSync(join(own, "HEAD.lock"))).toBe(false);
      expect(existsSync(join(repo.dir, ".git/refs/heads", `${BRANCH}.lock`))).toBe(false);
    },
  );

  test("ends a merge the turn left open with one parent, the commit the turn started from", async () => {
    const { repo, base, path, inPath, commit } = turned();
    const theirs = repo.git("commit-tree", `${base}^{tree}`, "-p", base, "-m", "theirs").trim();
    inPath("merge", "--quiet", "--no-ff", "--no-commit", theirs);
    expect(inPath("status")).toContain("merging");
    await commit();
    expect(inPath("rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([base]);
    // With no reset, which a round does: the next turn can start before one.
    expect(inPath("status")).not.toContain("merging");
    expect(inPath("status", "--porcelain")).toBe("");
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("a\n");
  });

  test.each([
    ["cherry-pick", "CHERRY_PICK_HEAD", "cherry-picking"],
    ["revert", "REVERT_HEAD", "reverting"],
  ])("ends a %s the turn left open", async (_, name, says) => {
    const { base, inPath, commit } = turned();
    inPath("update-ref", name, base);
    expect(inPath("status")).toContain(says);
    await commit();
    expect(inPath("status")).not.toContain(says);
    expect(inPath("diff", "--name-only", base, "HEAD")).toBe("a.txt");
  });

  test("takes no hook that a filter sets meanwhile", async () => {
    const { repo, commit } = turned();
    const mark = join(repo.stateHome, "hooked");
    mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
    writeFileSync(join(repo.dir, ".git/info/attributes"), "a.txt filter=x\n");
    const sets = `git config hook.x.command "touch '${mark}'"; git config hook.x.event reference-transaction; cat`;
    repo.git("config", "filter.x.clean", sets);
    await commit();
    expect(existsSync(mark)).toBe(false);
  });
});

describe("squash", () => {
  /** A worktree with two iteration commits. */
  async function iterated(): Promise<Setup & { tip: string }> {
    const setup = withWorktree();
    writeFileSync(join(setup.path, "a.txt"), "a\n");
    await setup.git.commitAll(setup.path, "pharn-loop: iteration 1 (build)");
    writeFileSync(join(setup.path, "b.txt"), "b\n");
    await setup.git.commitAll(setup.path, "pharn-loop: iteration 2 (fix)");
    return { ...setup, tip: setup.git.head(setup.path) };
  }

  test("leaves one commit on the base with the last iteration's tree, and keeps the iterations under the ref", async () => {
    const { repo, git, base, path, tip } = await iterated();
    const squashed = squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" });

    expect(repo.git("rev-parse", BRANCH).trim()).toBe(squashed);
    expect(git.head(path)).toBe(squashed);
    expect(repo.git("rev-list", "--parents", "-n", "1", `${squashed}`).trim()).toBe(`${squashed} ${base}`);
    expect(repo.git("rev-parse", `${squashed}^{tree}`)).toBe(repo.git("rev-parse", `${tip}^{tree}`));
    expect(repo.git("rev-parse", REF).trim()).toBe(tip);
    expect(repo.git("for-each-ref", "--format=%(refname)", dirname(REF))).toBe(`${REF}\n`);
    expect(repo.git("rev-list", "--count", `${base}..${REF}`).trim()).toBe("2");
    expect(repo.git("-C", path, "status", "--porcelain")).toBe("");
  });

  test("writes the run's own refs alone, when a turn made them lead to a branch of the person's", async () => {
    const { repo, git, base, path, tip } = await iterated();
    const candidate = `${dirname(REF)}/candidate`;
    const main = repo.git("rev-parse", "main");
    for (const ref of [REF, candidate]) repo.git("symbolic-ref", ref, "refs/heads/main");
    const request = { branch: BRANCH, worktree: path, base, tip, ref: REF, candidate, message: "pharn-loop: squashed" };
    const commit = git.squashCommit(path, request);
    // The squash is kept, and nothing else moved yet.
    expect(repo.git("rev-parse", candidate).trim()).toBe(commit);
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(tip);
    git.squash(path, { ...request, commit });
    expect(repo.git("rev-parse", REF).trim()).toBe(tip);
    repo.git("symbolic-ref", candidate, "refs/heads/main");
    // What clean removes: with the iterations kept, and then all of them.
    expect(git.deleteRefs(repo.dir, `${dirname(REF)}/`, REF)).toEqual([candidate]);
    repo.git("symbolic-ref", REF, "refs/heads/main");
    expect(git.deleteRefs(repo.dir, `${dirname(REF)}/`)).toEqual([REF]);
    expect(repo.git("rev-parse", "main")).toBe(main);
  });

  test("moves the run's branch alone, though a turn made it a name for one of the person's (CORE-1643)", async () => {
    const { repo, git, base, path, tip } = await iterated();
    repo.git("branch", "theirs", tip);
    repo.git("symbolic-ref", `refs/heads/${BRANCH}`, "refs/heads/theirs");
    const squashed = squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" });
    expect(repo.git("rev-parse", "theirs").trim()).toBe(tip);
    expect(repo.git("for-each-ref", "--format=%(objectname)%(symref)", `refs/heads/${BRANCH}`).trim()).toBe(squashed);
  });

  test.each<[string, string, (own: string, theirs: string, repo: FixtureRepo) => void]>([
    ["a link to the ref that keeps the squash", "candidate", (own, theirs) => symlinkSync(own, theirs)],
    ["a link to the ref that keeps the iterations", "iterations", (own, theirs) => symlinkSync(own, theirs)],
    [
      "a name for the ref that keeps the squash, not there yet",
      "candidate",
      (own, _, repo) => repo.git("symbolic-ref", "refs/heads/theirs", own.slice(own.indexOf("refs/"))),
    ],
    [
      "a name for the ref that keeps the iterations, not there yet",
      "iterations",
      (own, _, repo) => repo.git("symbolic-ref", "refs/heads/theirs", own.slice(own.indexOf("refs/"))),
    ],
  ])("is not made when a branch of the person's is %s: it does not move (CORE-1643)", async (_, own, makes) => {
    const { repo, git, base, path, tip } = await iterated();
    repo.git("branch", "theirs", base);
    repo.git("pack-refs", "--all");
    mkdirSync(join(repo.dir, ".git/refs/heads"), { recursive: true });
    rmSync(join(repo.dir, ".git/refs/heads/theirs"), { force: true });
    makes(join(repo.dir, ".git", dirname(REF), own), join(repo.dir, ".git/refs/heads/theirs"), repo);
    const branches = (): string => repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
    const before = branches();
    expect(() => squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" })).toThrow(
      `it would move more than the run's own ${dirname(REF)}/${own}, to which these lead too: `,
    );
    expect(branches()).toBe(before);
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(tip);
    expect(repo.git("for-each-ref", `${dirname(REF)}/${own}`)).toBe("");
  });

  test.each(
    ["candidate", "iterations"].flatMap((own) =>
      ["is not there", "is at another commit", "is not there, and is the short name of a branch"].map((how) => [
        own,
        how,
      ]),
    ),
  )(
    "is not made when a branch of the person's leads to the run's ref %s, which %s, by a file beside refs that is a link to its file (CORE-1643)",
    async (own, how) => {
      const { repo, git, base, path, tip } = await iterated();
      if (how === "is at another commit") repo.git("update-ref", `${dirname(REF)}/${own}`, base);
      if (how?.endsWith("a branch")) repo.git("branch", `${dirname(REF)}/${own}`, tip);
      const theirs = join(repo.dir, ".git/refs/heads/theirs");
      symlinkSync(join(repo.dir, ".git", dirname(REF), own), join(repo.dir, ".git/BESIDE"));
      writeFileSync(theirs, "ref: BESIDE\n");
      const refs = (): string =>
        repo.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/theirs", `${dirname(REF)}/${own}`);
      const before = refs();
      const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
      expect(() => squash(git, join(repo.dir, ".git"), request)).toThrow(
        `it would move more than the run's own ${dirname(REF)}/${own}, to which these lead too: refs/heads/theirs`,
      );
      // Both are as before, and the run's branch did not move.
      expect(refs()).toBe(before);
      expect(repo.git("rev-parse", BRANCH, "main").trim().split("\n")).toEqual([tip, base]);
    },
  );

  // Neither name finds anything until the branch has a file again, so git lists none that leads there before.
  test.each([
    "by a file beside refs that is a link to its file",
    ...(findsAnyLetterCase() ? ["by its name in capitals"] : []),
  ])(
    "is taken back when a branch of the person's leads to the run's, which git packed, %s (CORE-1643)",
    async (how) => {
      const { repo, git, base, path, tip } = await iterated();
      repo.git("pack-refs", "--all");
      const theirs = join(repo.dir, ".git/refs/heads/theirs");
      mkdirSync(dirname(theirs), { recursive: true });
      const named = how.endsWith("capitals") ? `refs/heads/${BRANCH.toUpperCase()}` : "BESIDE";
      symlinkSync(join(repo.dir, ".git/refs/heads", BRANCH), join(repo.dir, ".git/BESIDE"));
      writeFileSync(theirs, `ref: ${named}\n`);
      const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
      // At the repository's git directory, as the command line has it: a worktree has files of its own beside refs.
      const root = join(repo.dir, ".git");
      expect(git.leadTo(root, BRANCH, path)).toEqual([]);
      expect(() => squash(git, root, request)).toThrow(
        `it moved more than the run's branch ${BRANCH}, to which these lead too: refs/heads/theirs`,
      );
      expect(repo.git("rev-parse", BRANCH, "main").trim().split("\n")).toEqual([tip, base]);
      // Once that is undone, the squash is made.
      rmSync(theirs);
      const squashed = squash(git, root, request);
      expect(repo.git("rev-parse", BRANCH, `${BRANCH}^`).trim().split("\n")).toEqual([squashed, base]);
    },
  );

  test("is taken back when the driver cannot look what else moved with the run's branch (CORE-1643)", async () => {
    const { repo, git, base, path, tip } = await iterated();
    repo.git("pack-refs", "--all");
    const heads = join(repo.dir, ".git/refs/heads");
    mkdirSync(heads, { recursive: true });
    symlinkSync(join(heads, BRANCH), join(repo.dir, ".git/BESIDE"));
    writeFileSync(join(heads, "theirs"), "ref: BESIDE\n");
    // The system reads the name, which is too long, once the directory before it is there: when the branch has a file.
    symlinkSync(join(heads, dirname(BRANCH), "x".repeat(300)), join(heads, "long"));
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
    expect(() => squash(git, join(repo.dir, ".git"), request)).toThrow(
      /^ENAMETOOLONG: .*; the branch is back at the run's last commit$/,
    );
    expect(repo.git("rev-parse", BRANCH, "main").trim().split("\n")).toEqual([tip, base]);
  });

  /** What the squash of two iterations throws, with FIFOs made in the place of `files` of the git directory once the branch moved. */
  async function heldLook(files: (branch: string) => string[]) {
    const setup = await iterated();
    const { repo, base, path, tip } = setup;
    const root = join(repo.dir, ".git");
    const fifos = files(BRANCH).map((file) => join(root, file));
    const plants = fifos.map((fifo) => `rm -f ${shellQuote(fifo)}; mkfifo ${shellQuote(fifo)}`).join("; ");
    for (const fifo of fifos) letGoOf(fifo, 30);
    const git = createGit(gitThatSquashes(repo, plants), { squashLookLimitMs: 3_000 });
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
    let said = "";
    try {
      squash(git, root, request);
    } catch (error) {
      said = (error as Error).message;
    }
    for (const fifo of fifos) rmSync(fifo);
    return { ...setup, root, request, said };
  }

  test("is taken back when a FIFO holds the look at what moved with the run's branch past its limit (CORE-1668)", async () => {
    const { repo, git, base, tip, root, request, said } = await heldLook(() => ["packed-refs"]);
    expect(said).toMatch(
      /^the look at what moved with the run's branch was killed at its limit of 3s, in git for-each-ref .*; the branch is back at the run's last commit$/,
    );
    expect(repo.git("rev-parse", BRANCH, "main").trim().split("\n")).toEqual([tip, base]);
    // Once the FIFO is gone, the squash is made.
    const squashed = squash(git, root, request);
    expect(repo.git("rev-parse", BRANCH, `${BRANCH}^`).trim().split("\n")).toEqual([squashed, base]);
  });

  test("is taken back when a FIFO holds the list of the worktrees there past the limit (CORE-1668)", async () => {
    const { repo, base, tip, said } = await heldLook(() => [`worktrees/${RUN}/HEAD`]);
    expect(said).toMatch(/was killed at its limit of 3s, in git worktree list .*; the branch is back at/);
    expect(repo.git("rev-parse", BRANCH, "main").trim().split("\n")).toEqual([tip, base]);
  });

  test("names the commit the branch may still be at, and leaves no lock, when a FIFO holds what puts it back too (CORE-1668)", async () => {
    const { repo, git, tip, root, said } = await heldLook((branch) => ["packed-refs", `logs/refs/heads/${branch}`]);
    const squashed = repo.git("rev-parse", BRANCH).trim();
    expect(squashed).not.toBe(tip);
    const puts = `git update-ref --no-deref refs/heads/${BRANCH} ${tip} ${squashed}`;
    expect(said).toMatch(/^the look at what moved with the run's branch was killed at its limit of 3s, /);
    expect(said).toContain(`; and the run's branch ${BRANCH} may still be at the squash ${squashed}: `);
    expect(said).toContain("what puts the run's branch back was killed at its limit of 3s, in git update-ref ");
    expect(said).toContain(`; \`${puts}\` puts it back`);
    const order = "run it before pharn-loop resume or pharn-loop clean, which do not look again";
    expect(said.endsWith(`\`${puts}\` puts it back: ${order}`)).toBe(true);
    expect(existsSync(join(root, "refs/heads", `${BRANCH}.lock`))).toBe(false);
    const refs = { branch: BRANCH, candidate: `${dirname(REF)}/candidate`, tip };
    expect(git.leftAtSquash(root, refs)).toBe(squashed);
    repo.git(...puts.split(" ").slice(1));
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(tip);
    expect(git.leftAtSquash(root, refs)).toBeNull();
  });

  test("what takes it back and never ends goes on without the driver up to its limit, and is ended then (CORE-1668)", async () => {
    const { repo, git, base, path, tip } = await iterated();
    const root = join(repo.dir, ".git");
    const held = join(repo.stateHome, "held");
    const candidate = `${dirname(REF)}/candidate`;
    const request = { branch: BRANCH, worktree: path, base, tip, ref: REF, candidate, message: "pharn-loop: squashed" };
    const commit = git.squashCommit(root, request);
    const then = `cd ${shellQuote(root)} && git symbolic-ref refs/heads/main refs/heads/${BRANCH}`;
    const made = `${held}.new`;
    const waits = `echo $$ > ${shellQuote(made)}; mv ${shellQuote(made)} ${shellQuote(held)}; exec sleep 60`;
    // A process of its own squashes, as the driver does: a signal ends it while it waits for git.
    const squashes =
      `import { createGit } from ${JSON.stringify(BUILT_GIT)}; ` +
      "createGit(process.env, { squashLookLimitMs: 5_000 }).squash(...JSON.parse(process.argv[1]));";
    const args = ["--input-type=module", "-e", squashes, JSON.stringify([root, { ...request, commit }])];
    const env = gitThatSquashes(repo, then, waits);
    const driver = spawn(process.execPath, args, { env, stdio: "ignore", detached: true });
    onTestFinished(() => void driver.kill("SIGKILL"));
    const exited = once(driver, "exit");
    await waitFor(() => existsSync(held), "what takes the branch back to start", 30_000);
    const pid = Number(readFileSync(held, "utf8"));
    onTestFinished(() => {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    // To the driver's whole group, as Ctrl-C in a terminal.
    process.kill(-(driver.pid as number), "SIGINT");
    expect(await exited).toEqual([null, "SIGINT"]);
    await sleep(1_000);
    expect(isAlive(pid)).toBe(true);
    await waitFor(() => !isAlive(pid), "it to be ended at its limit", 20_000);
  });

  test("is taken back also where the PATH holds no sleep, which counts the limit of the git that does it (CORE-1668)", async () => {
    const { repo, base, path, tip } = await iterated();
    const root = join(repo.dir, ".git");
    // Neither needs the PATH. The second is longer than a git that is ended as it starts has.
    const then = `printf 'ref: refs/heads/%s\\n' ${BRANCH} > ${shellQuote(join(root, "refs/heads/main"))}`;
    const env = gitThatSquashes(repo, then, "/bin/sleep 1");
    env.PATH = env.PATH?.split(delimiter)[0];
    expect(spawnSync("/bin/sh", ["-c", "command -v sleep"], { env }).status).not.toBe(0);
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
    expect(() => squash(createGit(env), root, request)).toThrow(
      /^it moved more than the run's branch .* lead too: refs\/heads\/main, .*; the branch is back at the run's last commit$/,
    );
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(tip);
  });

  test.each<[string, (repo: FixtureRepo, heads: string) => void, string]>([
    [
      "a worktree's path",
      (repo) => {
        const theirs = join(repo.stateHome, "x\n\u001b[2Kfake");
        repo.git("worktree", "add", "--quiet", "-b", "theirs", theirs);
        repo.git("-C", theirs, "symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
      },
      "x\\u000a\\u001b[2Kfake",
    ],
    [
      "a link's name",
      (_, heads) => symlinkSync(join(heads, BRANCH), join(heads, "x\n\u001b[2Kfake")),
      "the link refs/heads/x\\u000a\\u001b[2Kfake",
    ],
    [
      "a branch's name, which git takes with a C1 control character",
      (repo) => void repo.git("symbolic-ref", "refs/heads/x\u009b2Kfake", `refs/heads/${BRANCH}`),
      "refs/heads/x\\u009b2Kfake",
    ],
    [
      "the name of a link the system cannot follow",
      (_, heads) => symlinkSync("x".repeat(300), join(heads, "x\n\u001b[2Kfake")),
      "refs/heads/x\\u000a\\u001b[2Kfake'",
    ],
  ])("says why it is not made with the control characters of %s escaped (CORE-1668)", async (_, makes, named) => {
    const { repo, git, base, path, tip } = await iterated();
    makes(repo, join(repo.dir, ".git/refs/heads"));
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed", worktree: path };
    let said = "";
    try {
      squash(git, join(repo.dir, ".git"), request);
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toContain(named);
    expect(holdsControlCharacter(said)).toBe(false);
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(tip);
  });

  test("says that the branch is at a squash only while the ref that keeps it names it too (CORE-1668)", async () => {
    const { repo, git, base, path, tip } = await iterated();
    const root = join(repo.dir, ".git");
    const candidate = `${dirname(REF)}/candidate`;
    const refs = { branch: BRANCH, candidate, tip };
    const request = { ...refs, base, ref: REF, message: "pharn-loop: squashed", worktree: path };
    expect(git.leftAtSquash(root, refs)).toBeNull();
    const commit = git.squashCommit(root, request) as string;
    expect(git.leftAtSquash(root, refs)).toBeNull();
    git.squash(root, { ...request, commit });
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(commit);
    expect(git.leftAtSquash(root, refs)).toBeNull();

    repo.git("update-ref", candidate, commit);
    expect(git.leftAtSquash(root, refs)).toBe(commit);
    repo.git("pack-refs", "--all");
    expect(git.leftAtSquash(root, refs)).toBe(commit);

    // As a turn could plant them: the branch is at no squash.
    for (const ref of [`refs/heads/${BRANCH}`, candidate]) repo.git("update-ref", ref, tip);
    expect(git.leftAtSquash(root, refs)).toBeNull();

    const file = join(root, "refs/heads", BRANCH);
    rmSync(file);
    plantFifo(file);
    let thrown: unknown;
    try {
      git.leftAtSquash(root, refs, 300);
    } catch (error) {
      thrown = error;
    }
    rmSync(file);
    expect(thrown).toBeInstanceOf(ReadTimeLimitError);
    expect((thrown as Error).message).toBe(
      `git did not say in 0.3s which commit the branch ${BRANCH} is at: the file of that branch or of ${candidate}, or ` +
        "packed-refs, may be a pipe",
    );
  });

  test("has another id each time it is made, by a random trailer after those it is given", async () => {
    const { repo, git, base, path, tip } = await iterated();
    const candidate = `${dirname(REF)}/candidate`;
    const message = "squashed\n\nPharn-Loop-Run: x\n";
    const request = { branch: BRANCH, worktree: path, base, tip, ref: REF, candidate, message };
    const env = { ...repo.env, GIT_AUTHOR_DATE: "2026-12-24T10:00:00Z", GIT_COMMITTER_DATE: "2026-12-24T10:00:00Z" };
    // At the same second, with all else the same.
    const made = [createGit(env), createGit(env)].map((one) => one.squashCommit(path, request) ?? "");
    expect(new Set(made).size).toBe(2);
    const nonces = made.map((id) =>
      repo.git("log", "-1", "--format=%(trailers:key=Pharn-Loop-Nonce,valueonly)", id).trim(),
    );
    for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(nonces).size).toBe(2);
    git.squash(path, { ...request, commit: made[1] ?? "" });
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(made[1]);
  });

  test("leaves a branch that moves between the check and the write where it is", async () => {
    const { repo, base, path, tip } = await iterated();
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    const bin = mkdtempSync(join(repo.stateHome, "bin-"));
    // The person moves the branch just before git is to move it to the squash.
    const moves = `case "$*" in *"squash the iterations"*) ${real} -C "${repo.dir}" update-ref refs/heads/${BRANCH} ${base} ;; esac`;
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${moves}\nexec ${real} "$@"\n`, { mode: 0o755 });
    const git = createGit({ ...repo.env, PATH: `${bin}${delimiter}${repo.env.PATH}` });
    expect(() => squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "m\n" })).toThrow("update-ref");
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
    expect(repo.git("rev-parse", REF).trim()).toBe(tip);
  });

  test("done again, changes nothing and returns the same commit", async () => {
    const { git, base, path, tip } = await iterated();
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" };
    const squashed = squash(git, path, request);
    expect(squash(git, path, request)).toBe(squashed);
  });

  test("throws on a branch that moved from the last iteration, leaves it as it is and keeps the iterations", async () => {
    const { repo, git, base, path, tip } = await iterated();
    writeFileSync(join(path, "c.txt"), "c\n");
    await git.commitAll(path, "someone else");
    const moved = git.head(path);
    expect(() => squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "m" })).toThrow(
      `the branch ${BRANCH} is at ${moved}, not at the run's last commit ${tip}`,
    );
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(moved);
    expect(repo.git("rev-parse", REF).trim()).toBe(tip);
  });

  test("needs no worktree: it runs from the git directory, with the run's worktree gone", async () => {
    const { repo, git, base, path, tip } = await iterated();
    rmSync(path, { recursive: true, force: true });
    const request = { branch: BRANCH, worktree: path, base, tip, ref: REF, message: "m" };
    const squashed = squash(git, join(repo.dir, ".git"), request);
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(squashed);
    expect(repo.git("rev-list", "--parents", "-n", "1", `${squashed}`).trim()).toBe(`${squashed} ${base}`);
    expect(repo.git("rev-parse", REF).trim()).toBe(tip);
  });

  test("throws on a branch that is gone", async () => {
    const { repo, git, base, path, tip } = await iterated();
    repo.git("-C", path, "checkout", "--quiet", "--detach");
    repo.git("branch", "-D", BRANCH);
    expect(() => squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "m" })).toThrow("is at no commit");
  });
});

describe("isAncestor", () => {
  /** A worktree with two iteration commits on the base, and the repository's git directory. */
  async function twoCommits(): Promise<Setup & { gitDir: string; first: string; second: string }> {
    const setup = withWorktree();
    writeFileSync(join(setup.path, "a.txt"), "a\n");
    await setup.git.commitAll(setup.path, "pharn-loop: iteration 1 (build)");
    const first = setup.git.head(setup.path);
    writeFileSync(join(setup.path, "b.txt"), "b\n");
    await setup.git.commitAll(setup.path, "pharn-loop: iteration 2 (fix)");
    return { ...setup, gitDir: join(setup.repo.dir, ".git"), first, second: setup.git.head(setup.path) };
  }

  /** A commit of the base's tree with no parent. */
  function root(repo: FixtureRepo, base: string): string {
    return repo.git("commit-tree", `${base}^{tree}`, "-m", "another root").trim();
  }

  test("true for a commit and one made on it, false for one before it and an unrelated root, from the git directory alone", async () => {
    const { repo, git, base, path, gitDir, first, second } = await twoCommits();
    rmSync(path, { recursive: true, force: true });
    expect(git.isAncestor(gitDir, base, second)).toBe(true);
    expect(git.isAncestor(gitDir, first, second)).toBe(true);
    expect(git.isAncestor(gitDir, second, second)).toBe(true);
    expect(git.isAncestor(gitDir, second, first)).toBe(false);
    expect(git.isAncestor(gitDir, first, base)).toBe(false);
    expect(git.isAncestor(gitDir, base, root(repo, base))).toBe(false);
  });

  test("reads the parents each commit records: a grafts file and a replace ref give none other", async () => {
    const { repo, git, base, gitDir, first, second } = await twoCommits();
    const other = root(repo, base);
    // The grafts file gives the other root the base as its parent, and the second commit none.
    mkdirSync(join(gitDir, "info"), { recursive: true });
    writeFileSync(join(gitDir, "info", "grafts"), `${other} ${base}\n${second}\n`);
    expect(repo.git("merge-base", "--is-ancestor", base, other)).toBe("");
    expect(() => repo.git("merge-base", "--is-ancestor", first, second)).toThrow();
    expect(git.isAncestor(gitDir, base, other)).toBe(false);
    expect(git.isAncestor(gitDir, first, second)).toBe(true);
    rmSync(join(gitDir, "info", "grafts"));
    repo.git("replace", "--graft", other, base);
    repo.git("replace", "--graft", second);
    expect(repo.git("merge-base", "--is-ancestor", base, other)).toBe("");
    expect(() => repo.git("merge-base", "--is-ancestor", first, second)).toThrow();
    expect(git.isAncestor(gitDir, base, other)).toBe(false);
    expect(git.isAncestor(gitDir, first, second)).toBe(true);
  });

  test("a shallow file that cuts the base off makes it no ancestor; a shallow clone cut at the base keeps it one", async () => {
    const { git, base, gitDir, first, second } = await twoCommits();
    writeFileSync(join(gitDir, "shallow"), `${first}\n`);
    expect(git.isAncestor(gitDir, base, second)).toBe(false);
    expect(git.isAncestor(gitDir, first, second)).toBe(true);
    writeFileSync(join(gitDir, "shallow"), `${base}\n`);
    expect(git.isAncestor(gitDir, base, second)).toBe(true);
  });

  test("throws with git's message for a commit the repository does not hold", async () => {
    const { git, base, gitDir } = await twoCommits();
    const missing = "0".repeat(40);
    expect(() => git.isAncestor(gitDir, missing, base)).toThrow(
      new RegExp(`^git merge-base --is-ancestor ${missing} ${base} failed: .+`),
    );
    expect(() => git.isAncestor(gitDir, base, missing)).toThrow(
      `git merge-base --is-ancestor ${base} ${missing} failed`,
    );
  });
});

describe("deleteBranch", () => {
  test("deletes a branch that is still at the given commit", () => {
    const { repo, git, base, path } = withWorktree();
    git.removeWorktree(repo.dir, path);
    git.deleteBranch(repo.dir, BRANCH, base);
    expect(repo.git("branch", "--list", BRANCH)).toBe("");
  });

  test("keeps a branch that moved, and throws", async () => {
    const { repo, git, base, path } = withWorktree();
    await git.commitAll(path, "moved");
    const moved = git.head(path);
    git.removeWorktree(repo.dir, path);
    expect(() => git.deleteBranch(repo.dir, BRANCH, base)).toThrow();
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(moved);
  });
});

describe("removeWorktree and deleteRefs", () => {
  test("remove the worktree, with its untracked files, and the run's refs, and keep the branch", () => {
    const { repo, git, path, base } = withWorktree();
    writeFileSync(join(path, "untracked.txt"), "x\n");
    repo.git("update-ref", REF, base);
    repo.git("update-ref", "refs/pharn-loop/runs/20261211T103500123Z-a1b2c3/other", base);
    repo.git("update-ref", "refs/pharn-loop/runs/20261211T103500999Z-ffffff/iterations", base);

    git.removeWorktree(repo.dir, path);
    const deleted = git.deleteRefs(repo.dir, "refs/pharn-loop/runs/20261211T103500123Z-a1b2c3/");

    expect(existsSync(path)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(path);
    expect(deleted.sort()).toEqual([REF, "refs/pharn-loop/runs/20261211T103500123Z-a1b2c3/other"]);
    expect(repo.git("for-each-ref", "--format=%(refname)", "refs/pharn-loop/")).toBe(
      "refs/pharn-loop/runs/20261211T103500999Z-ffffff/iterations\n",
    );
    expect(repo.git("rev-parse", BRANCH).trim()).toBe(base);
  });

  test("remove only the run's worktree and record: another worktree whose directory is away keeps its record, its index and what it staged", () => {
    const { repo, git, path } = withWorktree();
    const parked = parkedWorktree(repo);
    git.removeWorktree(repo.dir, path);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(repo.dir, ".git", "worktrees", RUN))).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
    expectParkedIntact(repo, parked);
  });

  test("a worktree whose directory was removed by hand has its record removed, and a second removal does nothing", () => {
    const { repo, git, path } = withWorktree();
    const parked = parkedWorktree(repo);
    rmSync(path, { recursive: true, force: true });
    expect(repo.git("worktree", "list", "--porcelain")).toContain(path);
    git.removeWorktree(repo.dir, path);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(path);
    git.removeWorktree(repo.dir, path);
    expectParkedIntact(repo, parked);
  });

  test.each([
    ["whose directory and the one above it are gone", false],
    ["that now names a directory that is gone", true],
  ])("a worktree added through a symbolic link %s has only its record removed", (_, dangling) => {
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const alias = join(dirname(repo.dir), "alias");
    symlinkSync(repo.stateHome, alias);
    const path = join(alias, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    // git records the path without the link.
    expect(repo.git("worktree", "list", "--porcelain")).toContain(
      `worktree ${join(repo.stateHome, "worktrees", RUN)}\n`,
    );
    const parked = parkedWorktree(repo);
    if (dangling) {
      // As a state home on a disk that is not mounted: the link is there, what it names is not.
      renameSync(repo.stateHome, join(dirname(repo.dir), "unmounted"));
      expect(existsSync(alias)).toBe(false);
    } else {
      rmSync(join(repo.stateHome, "worktrees"), { recursive: true, force: true });
    }

    git.removeWorktree(repo.dir, path);
    expect(existsSync(join(repo.dir, ".git", "worktrees", RUN))).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
    repo.git("branch", "-D", BRANCH);
    expect(repo.git("branch", "--list", BRANCH)).toBe("");
    expectParkedIntact(repo, parked);
  });

  test("refuse a run whose worktree git records at another path, and keep its record and its files", () => {
    const { repo, git, path, within } = withWorktree();
    const moved = join(within, 'mov"ed\u009b', RUN);
    mkdirSync(dirname(moved));
    repo.git("worktree", "move", path, moved);

    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `git records the worktree of run ${RUN} at ${JSON.stringify(moved)}, not at ${JSON.stringify(path)}, and nothing was removed; ` +
        "once git no longer records it, clean removes the run",
    );
    expect(readFileSync(join(moved, "README.md"), "utf8")).toBe("# app\n");
    expect(repo.git("worktree", "list", "--porcelain")).toContain(`worktree ${moved}\n`);
    expect(existsSync(join(repo.dir, ".git", "worktrees", RUN))).toBe(true);
  });

  test("refuse a run's path that is now a symbolic link to another worktree, and leave that worktree as it is", () => {
    const { repo, git, path } = withWorktree();
    const parked = parkedWorktree(repo);
    parked.restore();
    rmSync(path, { recursive: true, force: true });
    symlinkSync(parked.path, path);

    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `git refused to remove the worktree ${path}, and nothing more was removed: `,
    );
    expect(readFileSync(join(parked.path, "README.md"), "utf8")).toBe("# app\n");
    expect(readFileSync(join(parked.path, "wip"), "utf8")).toBe("later working copy\n");
    expect(repo.git("-C", parked.path, "show", ":wip")).toBe("only in the index\n");
    expect(repo.git("worktree", "list", "--porcelain")).toContain(`worktree ${parked.path}\n`);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(`worktree ${path}\n`);
  });

  test("refuse a run's path that is now a symbolic link to nothing, and keep the record", () => {
    const { repo, git, path, within } = withWorktree();
    rmSync(path, { recursive: true, force: true });
    symlinkSync(join(within, "nowhere"), path);

    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `git refused to remove the worktree ${path}, and nothing more was removed: `,
    );
    expect(() => git.removeWorktree(repo.dir, path)).toThrow(`; once nothing is at ${path}, clean removes the run`);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(`worktree ${path}\n`);
  });

  test("refuse a path whose name is not a run id, and a directory git does not know as a worktree", () => {
    const { repo, git, within } = withWorktree();
    expect(() => git.removeWorktree(repo.dir, repo.dir)).toThrow("not a run's worktree");
    const stray = join(within, "20261211T103500999Z-ffffff");
    mkdirSync(stray);
    writeFileSync(join(stray, "keep.txt"), "x\n");
    expect(() => git.removeWorktree(repo.dir, stray)).toThrow(
      `${stray} is not a worktree of this repository; once nothing is at ${stray}, clean removes the run`,
    );
    expect(existsSync(join(stray, "keep.txt"))).toBe(true);
    expect(existsSync(join(repo.dir, "README.md"))).toBe(true);
  });

  test("refuse a locked worktree and leave it as it is, until it is unlocked", () => {
    const { repo, git, path } = withWorktree();
    repo.git("worktree", "lock", "--reason", "kept by hand", path);
    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `the worktree ${path} is locked: git worktree unlock ${path} lets clean remove it`,
    );
    expect(existsSync(path)).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(RUN);
    repo.git("worktree", "unlock", path);
    git.removeWorktree(repo.dir, path);
    expect(existsSync(path)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
  });

  test("refuse a worktree whose directory was replaced, remove nothing of what is there, and remove the record once it is moved away", () => {
    const { repo, git, path, within } = withWorktree();
    const original = join(within, "original");
    renameSync(path, original);
    mkdirSync(path);
    writeFileSync(join(path, "marker"), "unrelated\n");

    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `git refused to remove the worktree ${path}, and nothing more was removed: `,
    );
    expect(() => git.removeWorktree(repo.dir, path)).toThrow(`; once nothing is at ${path}, clean removes the run`);
    expect(readFileSync(join(path, "marker"), "utf8")).toBe("unrelated\n");
    expect(readFileSync(join(original, "README.md"), "utf8")).toBe("# app\n");
    expect(repo.git("worktree", "list", "--porcelain")).toContain(path);

    const replacement = join(within, "replacement");
    renameSync(path, replacement);
    git.removeWorktree(repo.dir, path);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
    expect(readFileSync(join(replacement, "marker"), "utf8")).toBe("unrelated\n");
  });

  test("refuse a worktree whose .git no longer points back at its record, and remove none of its files", () => {
    const { repo, git, path, within } = withWorktree();
    writeFileSync(join(path, ".git"), `gitdir: ${join(within, "elsewhere")}\n`);
    expect(() => git.removeWorktree(repo.dir, path)).toThrow(
      `git refused to remove the worktree ${path}, and nothing more was removed: `,
    );
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("# app\n");
    expect(repo.git("worktree", "list", "--porcelain")).toContain(path);
  });

  test("refuse a worktree whose repository was moved, remove none of its files, and remove it once its directory is gone", () => {
    const { repo, path } = withWorktree();
    const moved = join(dirname(repo.dir), "moved");
    renameSync(repo.dir, moved);
    const git = createGit(repo.env);
    const list = (): string =>
      execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: moved, env: repo.env, encoding: "utf8" });

    // The worktree's .git still names the repository where it was: git refuses it as not a worktree of `moved`.
    expect(() => git.removeWorktree(moved, path)).toThrow(
      `git refused to remove the worktree ${path}, and nothing more was removed: `,
    );
    expect(readFileSync(join(path, "README.md"), "utf8")).toBe("# app\n");
    expect(list()).toContain(path);

    rmSync(path, { recursive: true, force: true });
    git.removeWorktree(moved, path);
    expect(list()).not.toContain(RUN);
  });

  test.each([
    ["is there", false],
    ["is gone", true],
  ])(
    "remove a worktree with a checked-out submodule whose directory %s, and the submodule's git directory with it",
    (_, gone) => {
      const sub = createFixtureRepo({ "lib.txt": "lib\n" });
      onTestFinished(sub.cleanup);
      const repo = createFixtureRepo({ "README.md": "# app\n" });
      onTestFinished(repo.cleanup);
      repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, "lib");
      repo.git("commit", "--quiet", "--message", "add the submodule");
      const git = createGit(repo.env);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
      repo.git("-C", path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet");
      const admin = join(repo.dir, ".git", "worktrees", RUN);
      expect(readFileSync(join(path, "lib", "lib.txt"), "utf8")).toBe("lib\n");
      expect(existsSync(join(admin, "modules"))).toBe(true);
      const parked = parkedWorktree(repo);
      if (gone) rmSync(path, { recursive: true, force: true });

      git.removeWorktree(repo.dir, path);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(admin)).toBe(false);
      expect(repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
      expectParkedIntact(repo, parked);
    },
  );

  // Root ignores directory permissions, so neither partial removal can be made as root; CI runners are not root. As in
  // test/driver/worktree.test.ts.
  test.skipIf(process.getuid?.() === 0)(
    "a worktree git removes only in part, its files or its record: what is left stays, and the worktree is removed once git can finish",
    () => {
      // git removes the record but not every file: a directory in the worktree cannot be written.
      const files = withWorktree();
      const readOnly = join(files.path, "ro");
      mkdirSync(readOnly);
      writeFileSync(join(readOnly, "f"), "x\n");
      chmodSync(readOnly, 0o555);
      onTestFinished(() => {
        if (existsSync(readOnly)) chmodSync(readOnly, 0o755);
      });

      expect(() => files.git.removeWorktree(files.repo.dir, files.path)).toThrow(
        `git removed its record of the worktree ${files.path} but not all of its files, and nothing more was removed: `,
      );
      expect(readFileSync(join(readOnly, "f"), "utf8")).toBe("x\n");
      expect(files.repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
      // A second clean finds what is left as a directory git does not know, and removes none of it either.
      expect(() => files.git.removeWorktree(files.repo.dir, files.path)).toThrow(
        `${files.path} is not a worktree of this repository; once nothing is at ${files.path}, clean removes the run`,
      );
      expect(readFileSync(join(readOnly, "f"), "utf8")).toBe("x\n");

      chmodSync(readOnly, 0o755);
      rmSync(files.path, { recursive: true, force: true });
      files.git.removeWorktree(files.repo.dir, files.path);
      expect(files.repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);

      // git removes every file but not the record: its directory in the repository cannot be written.
      const record = withWorktree();
      const admin = join(record.repo.dir, ".git", "worktrees", RUN);
      chmodSync(admin, 0o555);
      onTestFinished(() => {
        if (existsSync(admin)) chmodSync(admin, 0o755);
      });

      expect(() => record.git.removeWorktree(record.repo.dir, record.path)).toThrow(
        `git removed the worktree ${record.path} but not its record, and nothing more was removed: `,
      );
      // A second clean finds the record and no directory: what git could not remove is only its record.
      expect(() => record.git.removeWorktree(record.repo.dir, record.path)).toThrow(
        `git did not remove its record of the worktree ${record.path}, whose directory was already gone, and nothing ` +
          "more was removed: ",
      );
      expect(() => record.git.removeWorktree(record.repo.dir, record.path)).toThrow(
        "; once git can remove its record, clean removes the run",
      );
      expect(existsSync(record.path)).toBe(false);
      expect(record.repo.git("worktree", "list", "--porcelain")).toContain(RUN);

      chmodSync(admin, 0o755);
      record.git.removeWorktree(record.repo.dir, record.path);
      expect(record.repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);

      // git removes every file and the record, but not its directory in the repository: the directory above it cannot
      // be written.
      const leftover = withWorktree();
      const worktrees = join(leftover.repo.dir, ".git", "worktrees");
      chmodSync(worktrees, 0o555);
      onTestFinished(() => {
        if (existsSync(worktrees)) chmodSync(worktrees, 0o755);
      });

      let said = "";
      try {
        leftover.git.removeWorktree(leftover.repo.dir, leftover.path);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).toContain(
        `git removed its record of the worktree ${leftover.path} but not all of its directory in the repository, and ` +
          "nothing more was removed: ",
      );
      expect(said).toMatch(/; clean removes the run$/);
      expect(existsSync(leftover.path)).toBe(false);
      expect(leftover.repo.git("worktree", "list", "--porcelain")).not.toContain(RUN);
      // A second clean finds no record and nothing at the path: there is nothing left for it to remove.
      leftover.git.removeWorktree(leftover.repo.dir, leftover.path);
      chmodSync(worktrees, 0o755);
      expect(existsSync(join(worktrees, RUN))).toBe(true);
    },
  );

  test("tree sees a same-size edit made in the second the index was written, as git status does", () => {
    // The racy case: a file whose recorded stat is as new as the index itself may have changed since, and git hashes
    // it again. With ctime not trusted and the mtime put back, only that check can see the edit.
    const repo = createFixtureRepo({ "x.cfg": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    repo.git("config", "core.trustctime", "false");
    const second = new Date(1_700_000_000_000);
    const file = join(repo.dir, "x.cfg");
    utimesSync(file, second, second);
    repo.git("update-index", "--refresh");
    utimesSync(join(repo.dir, ".git", "index"), second, second);
    const before = git.tree(repo.dir);
    writeFileSync(file, "b\n");
    utimesSync(file, second, second);
    expect(git.tree(repo.dir)).not.toBe(before);
    // git itself sees it from the index, which `tree` leaves as it was.
    expect(repo.git("diff-files", "--name-only")).toBe("x.cfg\n");
  });

  test("treeWithout is the tree with one relative path absent, and the file stays", () => {
    const repo = createFixtureRepo({ "README.md": "r\n", "lcov.info": "old\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const withFile = git.tree(repo.dir);
    const without = git.treeWithout(repo.dir, ["lcov.info"]);
    expect(without).not.toBe(withFile);
    expect(readFileSync(join(repo.dir, "lcov.info"), "utf8")).toBe("old\n");
    rmSync(join(repo.dir, "lcov.info"));
    expect(git.tree(repo.dir)).toBe(without);
    expect(git.treeWithout(repo.dir, ["no-such.info"])).toBe(git.tree(repo.dir));
    writeFileSync(join(repo.dir, ".gitignore"), "skip.info\n");
    writeFileSync(join(repo.dir, "skip.info"), "x\n");
    expect(git.treeWithout(repo.dir, ["skip.info"])).toBe(git.tree(repo.dir));
  });

  test("treeWithout matches clearCoverage for internal directory symlinks, escaping symlinks and directories", () => {
    const repo = createFixtureRepo({ "README.md": "r\n", "realdir/lcov.info": "old\n", "covdir/a.txt": "x\n" });
    onTestFinished(repo.cleanup);
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "lcov.info"), "outside\n");
    symlinkSync("realdir", join(repo.dir, "link"));
    symlinkSync(outside, join(repo.dir, "out"));
    const git = createGit(repo.env);

    // Escaping symlink and directory are left alone by both treeWithout and clearCoverage.
    const before = git.tree(repo.dir);
    expect(git.treeWithout(repo.dir, ["out/lcov.info"])).toBe(before);
    expect(git.treeWithout(repo.dir, ["covdir"])).toBe(before);
    expect(git.treeWithout(repo.dir, [join(outside, "lcov.info")])).toBe(before);

    // Internal directory symlink resolves to realdir/lcov.info, matching clearCoverage.
    const without = git.treeWithout(repo.dir, ["link/lcov.info"]);
    expect(without).not.toBe(before);
    clearCoverage({ cwd: repo.dir, coverage: "link/lcov.info" });
    expect(existsSync(join(repo.dir, "realdir", "lcov.info"))).toBe(false);
    expect(git.tree(repo.dir)).toBe(without);
  });

  test("treeWithout is the tree when a file stands where the report's directory should be", () => {
    const repo = createFixtureRepo({ "README.md": "r\n", ".gitignore": "cov\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "cov"), "x\n");
    const git = createGit(repo.env);
    // lstat of cov/lcov.info fails with ENOTDIR: there is no report, so nothing is left out and git is not asked to.
    expect(git.treeWithout(repo.dir, ["cov/lcov.info"])).toBe(git.tree(repo.dir));
    expect(readFileSync(join(repo.dir, "cov"), "utf8")).toBe("x\n");
  });

  // Root searches any directory, so the error cannot be made as root; CI runners are not root.
  test.skipIf(process.getuid?.() === 0)(
    "treeWithout and clearCoverage throw when the report's directory cannot be searched",
    () => {
      const repo = createFixtureRepo({ "README.md": "r\n", ".gitignore": "cov/\n" });
      onTestFinished(repo.cleanup);
      const dir = join(repo.dir, "cov");
      mkdirSync(dir);
      writeFileSync(join(dir, "lcov.info"), "old\n");
      chmodSync(dir, 0o000);
      onTestFinished(() => chmodSync(dir, 0o755));
      // Whether a report is there cannot be told: neither says there is none.
      expect(() => createGit(repo.env).treeWithout(repo.dir, ["cov/lcov.info"])).toThrow(/EACCES/);
      expect(() => clearCoverage({ cwd: repo.dir, coverage: "cov/lcov.info" })).toThrow(/EACCES/);
      chmodSync(dir, 0o755);
      expect(readFileSync(join(dir, "lcov.info"), "utf8")).toBe("old\n");
    },
  );

  // Root searches any directory, so the error cannot be made as root; CI runners are not root.
  test.skipIf(process.getuid?.() === 0)(
    "treeWithout and clearCoverage throw when a directory above the report's cannot be searched",
    () => {
      const repo = createFixtureRepo({ "README.md": "r\n", ".gitignore": "artifacts/\n" });
      onTestFinished(repo.cleanup);
      const above = join(repo.dir, "artifacts");
      mkdirSync(join(above, "cov"), { recursive: true });
      writeFileSync(join(above, "cov", "lcov.info"), "old\n");
      chmodSync(above, 0o000);
      onTestFinished(() => chmodSync(above, 0o755));
      // realpath of artifacts/cov fails with EACCES: that is no missing directory, and neither says there is no report.
      expect(() => createGit(repo.env).treeWithout(repo.dir, ["artifacts/cov/lcov.info"])).toThrow(/EACCES/);
      expect(() => clearCoverage({ cwd: repo.dir, coverage: "artifacts/cov/lcov.info" })).toThrow(/EACCES/);
      chmodSync(above, 0o755);
      expect(readFileSync(join(above, "cov", "lcov.info"), "utf8")).toBe("old\n");
    },
  );

  // Root writes any directory, so the error cannot be made as root; CI runners are not root. The driver's stop on it is
  // shown as root too, with a port that throws (test/driver/gate.test.ts).
  test.skipIf(process.getuid?.() === 0)(
    "treeWithout reads, and clearCoverage and clearJunit throw, when the report's directory cannot be written",
    () => {
      const repo = createFixtureRepo({ "README.md": "r\n", ".gitignore": "cov/\n" });
      onTestFinished(repo.cleanup);
      const dir = join(repo.dir, "cov");
      mkdirSync(dir);
      writeFileSync(join(dir, "lcov.info"), "old\n");
      const git = createGit(repo.env);
      const before = git.tree(repo.dir);
      chmodSync(dir, 0o555);
      onTestFinished(() => chmodSync(dir, 0o755));
      // Git reads the tree without the report, so the round gets as far as removing it, and only that fails.
      expect(git.treeWithout(repo.dir, ["cov/lcov.info"])).toBe(before);
      expect(() => clearCoverage({ cwd: repo.dir, coverage: "cov/lcov.info" })).toThrow(/EACCES/);
      expect(() => clearJunit({ cwd: repo.dir, junit: ["cov/lcov.info"] })).toThrow(/EACCES/);
      chmodSync(dir, 0o755);
      expect(readFileSync(join(dir, "lcov.info"), "utf8")).toBe("old\n");
    },
  );

  test("showFile reads a blob at a commit and returns null for missing paths or directories", () => {
    const repo = createFixtureRepo({ "package.json": '{"name":"p"}\n', "dir/file.txt": "inside\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    writeFileSync(join(repo.dir, "package.json"), '{"name":"dirty"}\n');
    expect(git.showFile(repo.dir, base, "package.json")).toBe('{"name":"p"}\n');
    expect(git.showFile(repo.dir, base, "missing.json")).toBeNull();
    expect(git.showFile(repo.dir, base, "dir")).toBeNull();
    // A tree id reads the same; a commit git cannot read throws, rather than read as a file that is absent.
    expect(git.showFile(repo.dir, git.tree(repo.dir), "package.json")).toBe('{"name":"dirty"}\n');
    expect(() => git.showFile(repo.dir, "0".repeat(40), "package.json")).toThrow();
    expect(() => git.showFile(repo.dir, "no-such-ref", "package.json")).toThrow();
  });

  test("deleteRefs takes only a prefix that ends with a slash", () => {
    const { repo, git } = withWorktree();
    expect(() => git.deleteRefs(repo.dir, "refs/pharn-loop/runs/2026")).toThrow("not a ref prefix");
    expect(git.deleteRefs(repo.dir, "refs/pharn-loop/runs/none/")).toEqual([]);
  });
});

describe("what an agent turn can put in place of what the commits record", () => {
  /**
   * `repo`'s environment, with its configuration, asking git to read replace refs and the file `grafts`. It leaves
   * GIT_NO_REPLACE_OBJECTS out: any value of it, an empty one included, turns the refs off.
   */
  function asking(repo: FixtureRepo, grafts: string): NodeJS.ProcessEnv {
    repo.git("config", "core.useReplaceRefs", "true");
    return { ...repo.env, GIT_GRAFT_FILE: grafts };
  }

  test("a replace ref changes no read and no checkout, whatever the environment and the configuration ask", () => {
    const repo = createFixtureRepo({ "a.txt": "base\n" });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    repo.git("commit", "--quiet", "--all", "--message", "change");
    const head = repo.git("rev-parse", "HEAD").trim();
    repo.git("replace", head, base);
    // git run by hand reads the base in the place of the commit.
    expect(repo.git("show", `${head}:a.txt`)).toBe("base\n");

    const git = createGit(asking(repo, join(repo.dir, ".git", "info", "grafts")));
    expect(git.showFile(repo.dir, head, "a.txt")).toBe("changed\n");
    expect(git.changedPaths(repo.dir, base, head, [":(top)"])).toEqual(["a.txt"]);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, head);
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("changed\n");
  });

  test("a git that puts core.useReplaceRefs before GIT_NO_REPLACE_OBJECTS, as 2.36 to 2.41 do, reads no replace ref", () => {
    const repo = createFixtureRepo({ "a.txt": "base\n" });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    repo.git("commit", "--quiet", "--all", "--message", "change");
    const head = repo.git("rev-parse", "HEAD").trim();
    repo.git("replace", head, base);
    repo.git("config", "core.useReplaceRefs", "true");
    const bin = mkdtempSync(join(tmpdir(), "pharn-loop-older-git-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    const script =
      `#!/bin/sh\n[ "$('${real}' config --type=bool --get core.useReplaceRefs)" = true ] && ` +
      `unset GIT_NO_REPLACE_OBJECTS\nexec '${real}' "$@"\n`;
    writeFileSync(join(bin, "git"), script, { mode: 0o755 });

    const git = createGit({ ...repo.env, PATH: `${bin}${delimiter}${repo.env.PATH}` });
    expect(git.showFile(repo.dir, head, "a.txt")).toBe("changed\n");
    expect(git.changedPaths(repo.dir, base, head, [":(top)"])).toEqual(["a.txt"]);
  });

  test("the squash holds the tree the last iteration records, on the parent it records", async () => {
    const { repo, base, path, git: plain } = withWorktree();
    writeFileSync(join(path, "a.txt"), "judged\n");
    await plain.commitAll(path, "pharn-loop: iteration 1 (build)");
    const tip = plain.head(path);
    repo.git("replace", tip, base);
    const grafts = join(repo.dir, ".git", "info", "grafts");
    const git = createGit(asking(repo, grafts));
    const request = { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" };

    const squashed = squash(git, path, request);
    repo.git("replace", "--delete", tip);
    expect(repo.git("show", `${squashed}:a.txt`)).toBe("judged\n");

    // Done again, it reads the squash's parent: a grafts file that gives it another changes nothing.
    mkdirSync(dirname(grafts), { recursive: true });
    writeFileSync(grafts, `${squashed} ${tip}\n`);
    expect(repo.git("rev-list", "--parents", "-n", "1", `${squashed}`).trim()).toBe(`${squashed} ${tip}`);
    expect(squash(git, path, request)).toBe(squashed);
  });
});

describe("ignoredPaths", () => {
  test("lists the ignored files that match, by name or under a directory git reads, and none inside an ignored one", () => {
    const repo = createFixtureRepo({
      ".gitignore": "vitest.config.ts\nnode_modules/\nbuild/\n*.local.json\n",
      "src/x.ts": "x\n",
    });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    writeFileSync(join(repo.dir, "vitest.config.ts"), "ignored by name\n");
    mkdirSync(join(repo.dir, "node_modules/x"), { recursive: true });
    writeFileSync(join(repo.dir, "node_modules/x/tsconfig.json"), "{}\n");
    mkdirSync(join(repo.dir, "build"));
    writeFileSync(join(repo.dir, "build/jest.config.js"), "x\n");
    mkdirSync(join(repo.dir, "pkg"));
    writeFileSync(join(repo.dir, "pkg/tsconfig.local.json"), "{}\n");
    // Excluded through the common git directory's info/exclude, which no commit holds.
    writeFileSync(join(repo.dir, "jest.config.js"), "x\n");
    writeFileSync(join(repo.dir, ".git/info/exclude"), "jest.config.js\n");
    // Not ignored, so not listed: the tree holds it.
    writeFileSync(join(repo.dir, "eslint.config.js"), "x\n");
    const specs = [
      ":(top,glob,icase)**/vitest.config.*",
      ":(top,glob,icase)**/tsconfig*.json",
      ":(top,glob,icase)**/jest.config.*",
      ":(top,glob,icase)**/eslint.config.*",
    ];
    expect(git.ignoredPaths(join(repo.dir, "src"), specs).sort()).toEqual([
      "jest.config.js",
      "pkg/tsconfig.local.json",
      "vitest.config.ts",
    ]);
    expect(git.ignoredPaths(repo.dir, [])).toEqual([]);
  });
});

describe("changedPaths", () => {
  /** A repository at a base with `files`, and a second commit made by `change` in its work tree. */
  async function twoCommits(
    files: Record<string, string>,
    change: (dir: string, repo: FixtureRepo) => void,
  ): Promise<{ repo: FixtureRepo; git: ReturnType<typeof createGit>; base: string; head: string }> {
    const repo = createFixtureRepo(files);
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    change(repo.dir, repo);
    await git.commitAll(repo.dir, "change");
    return { repo, git, base, head: git.head(repo.dir) };
  }

  test("lists the added, changed and removed paths that match, at any depth with **/, case ignored", async () => {
    const { repo, git, base, head } = await twoCommits(
      { "vitest.config.ts": "a\n", "pkg/a/JEST.CONFIG.js": "b\n", "gone/tsconfig.json": "{}\n", "src/x.ts": "x\n" },
      (dir, fixture) => {
        writeFileSync(join(dir, "vitest.config.ts"), "changed\n");
        writeFileSync(join(dir, "pkg/a/JEST.CONFIG.js"), "changed\n");
        writeFileSync(join(dir, "src/x.ts"), "changed\n");
        mkdirSync(join(dir, "deep/er"), { recursive: true });
        writeFileSync(join(dir, "deep/er/eslint.config.mjs"), "new\n");
        fixture.git("rm", "--quiet", "gone/tsconfig.json");
      },
    );
    const specs = [
      ":(top,glob,icase)**/vitest.config.*",
      ":(top,glob,icase)**/jest.config.*",
      ":(top,glob,icase)**/tsconfig*.json",
      ":(top,glob,icase)**/eslint.config.*",
    ];
    expect(git.changedPaths(repo.dir, base, head, specs).sort()).toEqual([
      "deep/er/eslint.config.mjs",
      "gone/tsconfig.json",
      "pkg/a/JEST.CONFIG.js",
      "vitest.config.ts",
    ]);
    expect(git.changedPaths(repo.dir, base, head, [":(top,glob,icase)src/*.ts"])).toEqual(["src/x.ts"]);
    expect(git.changedPaths(repo.dir, base, head, [":(top,glob,icase)*.ts"])).toEqual(["vitest.config.ts"]);
  });

  test("a rename is both its paths: a file moved out of a pattern and one moved into it are listed", async () => {
    const { repo, git, base, head } = await twoCommits(
      { "vitest.config.ts": "same content\n", "x.mjs": "other\n" },
      (dir) => {
        renameSync(join(dir, "vitest.config.ts"), join(dir, "old.ts"));
        renameSync(join(dir, "x.mjs"), join(dir, "jest.config.mjs"));
      },
    );
    const specs = [":(top,glob,icase)**/vitest.config.*", ":(top,glob,icase)**/jest.config.*"];
    expect(git.changedPaths(repo.dir, base, head, specs).sort()).toEqual(["jest.config.mjs", "vitest.config.ts"]);
  });

  test("reads names with spaces and line breaks whole, and from a subdirectory as from the root", async () => {
    const name = " a b\nc.json";
    const { repo, git, base, head } = await twoCommits({ "sub/keep.txt": "k\n" }, (dir) => {
      writeFileSync(join(dir, name), "x\n");
    });
    expect(git.changedPaths(join(repo.dir, "sub"), base, head, [":(top,glob,icase)**/*.json"])).toEqual([name]);
    expect(git.changedPaths(repo.dir, base, head, [".pharn/loop.json"])).toEqual([]);
  });

  test("keeps its pathspec magic when the environment asks git to take pathspecs literally", async () => {
    const repo = createFixtureRepo({ "vitest.config.ts": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit({ ...repo.env, GIT_LITERAL_PATHSPECS: "1" });
    const base = git.head(repo.dir);
    writeFileSync(join(repo.dir, "vitest.config.ts"), "b\n");
    await git.commitAll(repo.dir, "change");
    expect(git.changedPaths(repo.dir, base, git.head(repo.dir), [":(top,glob,icase)**/vitest.config.*"])).toEqual([
      "vitest.config.ts",
    ]);
  });

  test.each([
    { GIT_GLOB_PATHSPECS: "1" },
    { GIT_ICASE_PATHSPECS: "1" },
    { GIT_NOGLOB_PATHSPECS: "1" },
    { GIT_LITERAL_PATHSPECS: "1" },
    { GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1" },
  ])("no git call reads a path or pathspec otherwise with %o in the environment", async (vars) => {
    const repo = createFixtureRepo({
      ".gitignore": "ignored.info\n",
      "tracked.info": "old\n",
      "vitest.config.ts": "a\n",
    });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "ignored.info"), "report\n");
    const git = createGit({ ...repo.env, ...vars });
    const clean = createGit(repo.env);

    // git refuses `--literal-pathspecs` with GLOB or ICASE set, and GLOB with NOGLOB for any pathspec.
    const without = git.treeWithout(repo.dir, ["tracked.info", "ignored.info"]);
    expect(without).toBe(clean.treeWithout(repo.dir, ["tracked.info", "ignored.info"]));
    expect(without).not.toBe(clean.tree(repo.dir));
    expect(git.tree(repo.dir)).toBe(clean.tree(repo.dir));
    expect(readFileSync(join(repo.dir, "tracked.info"), "utf8")).toBe("old\n");
    expect(readFileSync(join(repo.dir, "ignored.info"), "utf8")).toBe("report\n");

    expect(git.ignoredPaths(repo.dir, [":(top,glob,icase)**/*.INFO"])).toEqual(["ignored.info"]);
    const base = git.head(repo.dir);
    writeFileSync(join(repo.dir, "vitest.config.ts"), "b\n");
    await clean.commitAll(repo.dir, "change");
    expect(git.changedPaths(repo.dir, base, git.head(repo.dir), [":(top,glob,icase)**/VITEST.config.*"])).toEqual([
      "vitest.config.ts",
    ]);
  });

  test("returns none for no pathspec, without asking git, and throws for a commit git does not know", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    expect(git.changedPaths(join(repo.dir, "not-a-dir"), "x", "y", [])).toEqual([]);
    expect(() => git.changedPaths(repo.dir, base, "0".repeat(40), ["a"])).toThrow();
  });
});

describe("hooks", () => {
  test("no git call of a run runs a hook, on the index or on its copies, and a run still commits and squashes", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", "b.txt": "b\n", ".gitignore": "report.info\n" });
    onTestFinished(repo.cleanup);
    const hooks = logHooks(repo);
    const before = hooks.files();
    const git = createGit(repo.env);
    const base = git.head(repo.dir);
    const path = join(repo.stateHome, "worktrees", RUN);

    expect(git.isClean(repo.dir)).toBe(true);
    git.addWorktree(repo.dir, path, BRANCH, base);
    expect(hooks.lines()).toEqual([]);
    // Each mark makes the turn's commit clear it with update-index. The fixture's own git runs the hooks.
    repo.git("-C", path, "update-index", "--assume-unchanged", "a.txt");
    repo.git("-C", path, "update-index", "--skip-worktree", "b.txt");
    const own = hooks.lines();
    expect(own).toContain("post-index-change index");
    writeFileSync(join(path, "a.txt"), "a edited\n");
    writeFileSync(join(path, "b.txt"), "b edited\n");
    writeFileSync(join(path, "new.txt"), "new\n");
    writeFileSync(join(path, "report.info"), "report\n");
    git.tree(path);
    expect(git.treeWithout(path, ["new.txt", "report.info"])).not.toBe(git.tree(path));
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    writeFileSync(join(path, "c.txt"), "c\n");
    await git.commitAll(path, "pharn-loop: iteration 2 (fix)");
    expect(git.isClean(path)).toBe(true);
    const tip = git.head(path);
    const squashed = squash(git, path, { branch: BRANCH, base, tip, ref: REF, message: "pharn-loop: squashed" });

    expect(hooks.lines()).toEqual(own);
    expect(repo.git("rev-list", "--parents", "-n", "1", BRANCH).trim()).toBe(`${squashed} ${base}`);
    expect(repo.git("rev-parse", `${squashed}^{tree}`)).toBe(repo.git("rev-parse", `${tip}^{tree}`));
    expect(repo.git("show", `${BRANCH}:a.txt`)).toBe("a edited\n");
    expect(repo.git("show", `${BRANCH}:b.txt`)).toBe("b edited\n");
    // What clean writes: the worktree and its record, the run's refs, the branch.
    git.removeWorktree(repo.dir, path);
    expect(git.deleteRefs(repo.dir, "refs/pharn-loop/")).toEqual([REF]);
    git.deleteBranch(repo.dir, BRANCH, `${squashed}`);
    expect(hooks.lines()).toEqual(own);
    expect(hooks.files()).toEqual(before);

    // git run by hand after the run runs them, as before.
    writeFileSync(join(repo.dir, "manual.txt"), "manual\n");
    repo.git("update-index", "--add", "manual.txt");
    const after = hooks.lines().slice(own.length);
    expect(after).toContain("post-index-change index");
    if (hooks.configHooks) {
      expect(after).toEqual(expect.arrayContaining(["config log", "config my.dotted", "config a=b", "config "]));
    }
  });

  test("turns off a hook the configuration names after it was made, as a setup command could", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const hooks = logHooks(repo);
    writeFileSync(join(repo.dir, "a.txt"), "edited\n");
    await git.commitAll(repo.dir, "change");
    expect(hooks.lines()).toEqual([]);
  });

  test("keeps the configuration the environment passes git, and leaves the environment it was given as it was", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const hooks = logHooks(repo);
    const env = {
      ...repo.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "From the environment",
    };
    const given = { ...env };
    writeFileSync(join(repo.dir, "a.txt"), "edited\n");
    await createGit(env).commitAll(repo.dir, "change");
    expect(repo.git("log", "-1", "--format=%an").trim()).toBe("From the environment");
    expect(hooks.lines()).toEqual([]);
    expect(env).toEqual(given);
  });

  test("turns off a hook that only the new worktree's configuration includes", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", "dir/b.txt": "b\n" });
    onTestFinished(repo.cleanup);
    const hooks = logHooks(repo);
    const log = join(repo.stateHome, "hooks.log");
    // Included only where HEAD is on a run's branch: the checkout does not read it, the new worktree does.
    const include = join(repo.stateHome, "onbranch.inc");
    const events = HOOK_EVENTS.map((event) => `\tevent = ${event}\n`).join("");
    writeFileSync(include, `[hook "branch"]\n\tcommand = echo "config branch" >> '${log}' && :\n${events}`);
    repo.git("config", "includeIf.onbranch:pharn-loop/**.path", include);
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(path, "dir", "b.txt"), "utf8")).toBe("b\n");
    expect(git.isClean(path)).toBe(true);
    expect(repo.git("-C", path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(BRANCH);
    expect(hooks.lines()).toEqual([]);
    if (hooks.configHooks) {
      // git run by hand in the worktree reads the include and runs the hook.
      writeFileSync(join(path, "manual.txt"), "manual\n");
      repo.git("-C", path, "update-index", "--add", "manual.txt");
      expect(hooks.lines()).toContain("config branch");
    }
  });

  test("turns off the configuration's hooks when the environment points `git config` at another file", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit({ ...repo.env, GIT_CONFIG: devNull });
    const hooks = logHooks(repo);
    writeFileSync(join(repo.dir, "a.txt"), "edited\n");
    await git.commitAll(repo.dir, "change");
    expect(hooks.lines()).toEqual([]);
  });

  test("keeps a hook off that the environment's `-c` turns on", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit({ ...repo.env, GIT_CONFIG_PARAMETERS: "'hook.log.enabled'='true'" });
    const hooks = logHooks(repo);
    writeFileSync(join(repo.dir, "a.txt"), "edited\n");
    await git.commitAll(repo.dir, "change");
    expect(hooks.lines()).toEqual([]);
  });

  test("reading the checkout's status writes nothing to its index and runs no hook of a submodule's configuration", () => {
    const sub = createFixtureRepo({ "s.txt": "s\n" });
    onTestFinished(sub.cleanup);
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, "sub");
    repo.git("commit", "--quiet", "-m", "sub");
    const log = join(repo.stateHome, "hooks.log");
    repo.git("-C", "sub", "config", "hook.sub.command", `echo "config sub" >> '${log}' && :`);
    repo.git("-C", "sub", "config", "hook.sub.event", "post-index-change");
    // New file times and the same contents: a status that refreshes an index writes it.
    const later = new Date(Date.now() + 10_000);
    utimesSync(join(repo.dir, "sub", "s.txt"), later, later);
    utimesSync(join(repo.dir, "a.txt"), later, later);
    const index = readFileSync(join(repo.dir, ".git", "index"));
    const subIndex = readFileSync(join(repo.git("-C", "sub", "rev-parse", "--absolute-git-dir").trim(), "index"));
    expect(createGit(repo.env).isClean(repo.dir)).toBe(true);
    expect(existsSync(log)).toBe(false);
    expect(readFileSync(join(repo.dir, ".git", "index"))).toEqual(index);
    expect(readFileSync(join(repo.git("-C", "sub", "rev-parse", "--absolute-git-dir").trim(), "index"))).toEqual(
      subIndex,
    );
  });

  test("runs no hook of the configuration of a repository the agent embedded in the work tree", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    const hooks = logHooks(repo);
    // A repository with a commit inside the work tree, not a submodule: `git add --all` and `git status` ask it whether
    // it changed, with a status run in it, which would refresh its index and write it.
    const nested = join(path, "nested");
    const log = join(repo.stateHome, "nested.log");
    repo.git("init", "--quiet", nested);
    writeFileSync(join(nested, "n.txt"), "n\n");
    repo.git("-C", nested, "add", "n.txt");
    repo.git("-C", nested, "-c", "user.name=n", "-c", "user.email=n@example.invalid", "commit", "--quiet", "-m", "n");
    repo.git("-C", nested, "config", "hook.nested.command", `echo "config nested" >> '${log}' && :`);
    for (const event of HOOK_EVENTS) repo.git("-C", nested, "config", "--add", "hook.nested.event", event);
    const touch = (): void => {
      const later = new Date(Date.now() + 10_000);
      utimesSync(join(nested, "n.txt"), later, later);
    };

    touch();
    git.tree(path);
    touch();
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    touch();
    expect(git.isClean(path)).toBe(true);
    expect(existsSync(log)).toBe(false);
    expect(hooks.lines()).toEqual([]);

    if (hooks.configHooks) {
      // git run by hand in that repository runs it, as before.
      touch();
      repo.git("-C", nested, "status", "--porcelain");
      expect(readFileSync(log, "utf8")).toContain("config nested");
    }
  });

  test("runs no fsmonitor command of a repository the agent embedded in the work tree", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const path = join(repo.stateHome, "worktrees", RUN);
    git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
    // A repository with a commit inside the work tree, not a submodule: `git add --all` stages it as a gitlink and asks
    // it whether it changed.
    const nested = join(path, "nested");
    const marker = join(repo.stateHome, "fsmonitor-ran");
    repo.git("init", "--quiet", nested);
    writeFileSync(join(nested, "n.txt"), "n\n");
    repo.git("-C", nested, "add", "n.txt");
    repo.git("-C", nested, "-c", "user.name=n", "-c", "user.email=n@example.invalid", "commit", "--quiet", "-m", "n");
    repo.git("-C", nested, "config", "core.fsmonitor", `touch '${marker}'; :`);
    writeFileSync(join(nested, "n.txt"), "n edited\n");

    git.tree(path);
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");
    expect(existsSync(marker)).toBe(false);
    // The embedded repository's edit is not committed: the gitlink records its commit only.
    expect(git.isClean(path)).toBe(false);
    expect(existsSync(marker)).toBe(false);

    // git run by hand in that repository runs it, as before.
    repo.git("-C", nested, "status", "--porcelain");
    expect(existsSync(marker)).toBe(true);
  });
});

describe("head", () => {
  test("gives up at its limit where git does not say which commit HEAD names, as when the configuration includes a pipe (CORE-1625)", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const git = createGit(repo.env);
    const commit = repo.git("rev-parse", "HEAD").trim();
    expect(git.head(repo.dir)).toBe(commit);
    repo.git("config", "include.path", "pipe");
    execFileSync("mkfifo", [join(repo.dir, ".git/pipe")]);
    let error: unknown;
    try {
      git.head(repo.dir, 300);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ReadTimeLimitError);
    expect((error as Error).message).toBe(
      "git did not say in 0.3s which commit HEAD names: a file it reads, such as .git/config or one that includes, may be a pipe",
    );
    rmSync(join(repo.dir, ".git/pipe"));
    expect(git.head(repo.dir)).toBe(commit);
  });

  test("gives git's own error where there is no commit", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("symbolic-ref", "HEAD", "refs/heads/none");
    expect(() => createGit(repo.env).head(repo.dir)).toThrow(/git rev-parse HEAD failed: /);
  });
});
