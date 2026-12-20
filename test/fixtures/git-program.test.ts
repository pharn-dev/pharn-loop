// Which git judges a run (CORE-1282): the one the version check read, found once and never in the run's worktree.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import { makeGitDir } from "../../src/gate/git-dir.js";
import { createGit, gitProgram, gitVersionProblem } from "../../src/git.js";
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
function judge(env: NodeJS.ProcessEnv, cwd: string): void {
  expect(gitVersionProblem(env)).toBeNull();
  const git = createGit(env);
  const base = git.head(cwd);
  expect(git.isClean(cwd)).toBe(false);
  const tree = git.tree(cwd);
  git.commitAll(cwd, "change");
  expect(git.changedPaths(cwd, base, "HEAD", [":(top)"])).toContain("a.txt");
  const own = makeGitDir(env, cwd);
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
  ])("through %s of the PATH", (_name, entry, dir) => {
    const { repo, gitIn, ran } = changed();
    gitIn(join(repo.dir, dir));
    const env = { ...repo.env, PATH: `${entry}:${repo.env.PATH}` };
    // The fixture holds: a git started by its name there is the planted one.
    execFileSync("git", ["--version"], { cwd: repo.dir, env });
    expect(ran()).toHaveLength(1);
    writeFileSync(join(dirname(repo.dir), "log"), "\n");

    judge(env, repo.dir);
    expect(ran()).toEqual([""]);
  });

  test("through an absolute entry, or a symbolic link, that leads into the worktree of a run", () => {
    const { repo, gitIn, ran } = changed();
    const worktree = join(repo.stateHome, newRunId());
    repo.git("worktree", "add", "--quiet", "--detach", worktree);
    writeFileSync(join(worktree, "a.txt"), "b\n");
    gitIn(join(worktree, "bin"));
    const link = join(repo.stateHome, "link");
    symlinkSync(join(worktree, "bin"), link);

    judge({ ...repo.env, PATH: [join(worktree, "bin"), link, repo.env.PATH].join(":") }, worktree);
    expect(ran()).toEqual([]);
  });
});

test("a git put in an earlier directory of the PATH once the version is read is not run, by pharn-guard either", () => {
  const { repo, gitIn, ran } = changed();
  // A path the check's own git must quote.
  const first = gitIn(join(repo.stateHome, "it's the first"));
  const earlier = join(repo.stateHome, "earlier");
  const env = { ...repo.env, PATH: [earlier, dirname(first), repo.env.PATH].join(":") };
  expect(gitVersionProblem(env)).toBeNull();
  gitIn(earlier);

  judge(env, repo.dir);
  expect(ran()).toEqual([first]);
});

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
    expect(() => makeGitDir(repo.env, repo.dir)).toThrow(refusal);
    expect(readdirSync(temp)).toEqual([]);
  });

  test("a temporary directory mounted noexec", () => {
    const { repo, temp } = inTemp("temp");
    makeGitDir(repo.env, repo.dir).remove();
    mounted.noexec = temp;
    onTestFinished(() => {
      mounted.noexec = null;
    });
    expect(() => makeGitDir(repo.env, repo.dir)).toThrow(refusal);
    expect(readdirSync(temp)).toEqual([]);
  });
});

test("without a PATH, git is the one in the system's own directories", () => {
  const { repo } = changed();
  const { PATH: _, ...env } = repo.env;
  judge(env, repo.dir);
});

test.each(["bin", "", "/no/such/directory"])("a PATH of %j holds no git the driver runs", (path) => {
  expect(gitVersionProblem({ ...isolatedGitEnv(), PATH: path })).toBe(
    "cannot find git: no directory of the PATH holds it, and a relative or an empty entry is not searched",
  );
});
