import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { expect } from "vitest";
import { ACTIONS_VARIABLE, RUNNER_VARIABLE } from "../../src/place.js";

/** A git repository built at test time in a temporary directory. Never committed to this repository. */
export interface FixtureRepo {
  /** Absolute, symlink-free path of the work tree. */
  dir: string;
  /** The state home of the repository's runs (`XDG_STATE_HOME`), next to the work tree: their worktrees go there. */
  stateHome: string;
  /**
   * The home directory that stands in for the account's, next to the work tree: the acceptances of this host go there.
   * `runCli` passes it, and `env` names it to the built binary (`account-home.mjs`).
   */
  home: string;
  /**
   * `isolatedGitEnv()` with `XDG_STATE_HOME` set to `stateHome` and `TEST_ACCOUNT_HOME` to `home`: the environment to run
   * the command line with.
   */
  env: NodeJS.ProcessEnv;
  /** Runs git in the work tree with the isolated environment and returns its standard output. */
  git: (...args: string[]) => string;
  /** Removes the temporary directory: the repository, the home, and the state home with the worktrees of its runs. */
  cleanup: () => void;
}

/** The variable that `account-home.mjs`, and nothing of the product, reads the account's home directory from. */
export const TEST_ACCOUNT_HOME = "PHARN_LOOP_TEST_ACCOUNT_HOME";

/** A home directory that cannot be created: what a test that names none gets in place of the account's. */
export const NO_HOME = join(devNull, "no-account-home");

/**
 * The environment every fixture git call runs with. The developer's global and system git configuration is not read,
 * so their commit signing, hooks or templates cannot change a test, and GIT_* variables inherited from a calling git
 * (a hook, a rebase) cannot point git at another repository. XDG_STATE_HOME names a directory that cannot be created, so
 * a run started with this environment can never put its worktree in the developer's own state home: a fixture
 * repository's `env` sets its own. The PATH has no relative entry: `pnpm exec` puts `./node_modules/.bin` first, and in a
 * run's worktree that is where a cheat puts a program, so a test would end otherwise than under `pnpm test`.
 */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  if (env.PATH !== undefined) env.PATH = env.PATH.split(delimiter).filter(isAbsolute).join(delimiter);
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.XDG_STATE_HOME = join(devNull, "no-state-home");
  // A run reads where it executes from these two (src/place.ts). They are set, not inherited, so a test reads the same
  // on a developer's machine and in CI: a GitHub-hosted runner, where a run starts with no flag. `hostEnv` is a host.
  env[ACTIONS_VARIABLE] = "true";
  env[RUNNER_VARIABLE] = "github-hosted";
  return env;
}

/** `env` as a host has it: without the variables of a GitHub-hosted runner, so a run there is `local`. */
export function hostEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const host = { ...env };
  delete host[ACTIONS_VARIABLE];
  delete host[RUNNER_VARIABLE];
  return host;
}

/**
 * True when a fixture's files are found by their paths in another letter case, as macOS's file system does by default: a
 * temporary directory on a volume that tells letter case apart finds none so, on macOS too.
 */
export function findsAnyLetterCase(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-letters-"));
  try {
    return existsSync(dir.toUpperCase());
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/**
 * Creates a repository on branch `main` with one commit holding `files` (relative path to content), in `repo/` of a new
 * temporary directory, with the state home in `state/` and the account's home in `home/` next to it.
 */
export function createFixtureRepo(
  files: Readonly<Record<string, string>> = { "README.md": "# fixture\n" },
): FixtureRepo {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-fixture-")));
  const dir = join(top, "repo");
  const stateHome = join(top, "state");
  const home = join(top, "home");
  mkdirSync(dir);
  mkdirSync(stateHome);
  mkdirSync(home);
  const env = { ...isolatedGitEnv(), XDG_STATE_HOME: stateHome, [TEST_ACCOUNT_HOME]: home };
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  const cleanup = (): void => rmSync(top, { recursive: true, force: true });
  try {
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "pharn-loop fixture");
    git("config", "user.email", "fixture@example.invalid");
    for (const [path, content] of Object.entries(files)) {
      const relative = normalize(path);
      // A parent-directory component, not a name that starts with two dots: `..config` stays inside the repo.
      if (isAbsolute(relative) || relative === ".." || relative.startsWith(`..${sep}`)) {
        throw new Error(`fixture path outside the repo: ${path}`);
      }
      const target = join(dir, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    git("add", "--all");
    // --allow-empty: a fixture with no files still gets its one commit.
    git("commit", "--quiet", "--allow-empty", "--message", "fixture: initial commit");
  } catch (error) {
    cleanup();
    throw error;
  }
  return { dir, stateHome, home, env, git, cleanup };
}

/** A second worktree of a fixture repository, whose directory was moved away, as to a disk that is not mounted. */
export interface ParkedWorktree {
  /** Where git records the worktree, and where `restore` puts its directory back. */
  path: string;
  /** Moves the directory back to `path`. */
  restore: () => void;
}

/**
 * Adds a worktree on a new branch `other` next to `repo`'s work tree, with `wip` staged as "only in the index" and
 * changed after as "later working copy", then moves its directory away. git still records it, as prunable: a
 * `git worktree prune` would drop its record and its index, with what it has staged. `repo.cleanup` removes it.
 */
export function parkedWorktree(repo: FixtureRepo): ParkedWorktree {
  const top = dirname(repo.dir);
  const path = join(top, "other");
  const parked = join(top, "parked");
  repo.git("worktree", "add", "--quiet", "-b", "other", path);
  writeFileSync(join(path, "wip"), "only in the index\n");
  repo.git("-C", path, "add", "wip");
  writeFileSync(join(path, "wip"), "later working copy\n");
  renameSync(path, parked);
  return { path, restore: () => renameSync(parked, path) };
}

/**
 * Expects the parked worktree to be as `parkedWorktree` left it: recorded, as prunable, with its index. Then restores
 * its directory and expects git to read what it had staged and the file to hold what it held.
 */
export function expectParkedIntact(repo: FixtureRepo, parked: ParkedWorktree): void {
  const records = repo.git("worktree", "list", "--porcelain").split("\n\n");
  const record = records.find((lines) => lines.startsWith(`worktree ${parked.path}\n`));
  expect(record ?? `no record of ${parked.path}`).toMatch(/\nprunable/);
  expect(existsSync(join(repo.dir, ".git", "worktrees", "other", "index"))).toBe(true);
  parked.restore();
  expect(repo.git("-C", parked.path, "show", ":wip")).toBe("only in the index\n");
  expect(readFileSync(join(parked.path, "wip"), "utf8")).toBe("later working copy\n");
  expect(repo.git("-C", parked.path, "status", "--porcelain")).toBe("AM wip\n");
}

/**
 * `count` empty files whose paths are 354 to 357 bytes long, each with a two-byte character: with the default 3,000,
 * both of git's listings of their index, `ls-files -v -z` and `ls-files --stage -z`, are longer than Node's default
 * 1 MiB buffer. Paths that sort after `samples/` come last. `readRecords`' own test covers a character split across the
 * blocks the driver reads in.
 */
export function largeIndexFiles(count = 3000): Record<string, string> {
  const dir = `samples/${"a-directory-name-of-ordinary-length/".repeat(8)}`;
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) files[`${dir}representative-use-case-with-a-typical-source-path-ż-${i}.js`] = "";
  return files;
}

/**
 * The bytes git prints on standard output for `args` in `repo`, read with no buffer limit. `repo.git` holds Node's
 * default 1 MiB, so a test measures a large listing with this.
 */
export function gitOutputBytes(repo: FixtureRepo, ...args: string[]): number {
  const result = spawnSync("git", args, { cwd: repo.dir, env: repo.env, maxBuffer: Number.POSITIVE_INFINITY });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.length;
}
