import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { ACTIONS_VARIABLE, RUNNER_VARIABLE } from "../../src/place.js";

/** A git repository built at test time in a temporary directory. Never committed to this repository. */
export interface FixtureRepo {
  /** Absolute, symlink-free path of the work tree. */
  dir: string;
  /** The state home of the repository's runs (`XDG_STATE_HOME`), next to the work tree: their worktrees go there. */
  stateHome: string;
  /** `isolatedGitEnv()` with `XDG_STATE_HOME` set to `stateHome`: the environment to run the command line with. */
  env: NodeJS.ProcessEnv;
  /** Runs git in the work tree with the isolated environment and returns its standard output. */
  git: (...args: string[]) => string;
  /** Removes the temporary directory: the repository, and the state home with the worktrees of its runs. */
  cleanup: () => void;
}

/**
 * The environment every fixture git call runs with. The developer's global and system git configuration is not read,
 * so their commit signing, hooks or templates cannot change a test, and GIT_* variables inherited from a calling git
 * (a hook, a rebase) cannot point git at another repository. XDG_STATE_HOME names a directory that cannot be created, so
 * a run started with this environment can never put its worktree in the developer's own state home: a fixture
 * repository's `env` sets its own.
 */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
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
 * Creates a repository on branch `main` with one commit holding `files` (relative path to content), in `repo/` of a new
 * temporary directory, with the state home in `state/` next to it.
 */
export function createFixtureRepo(
  files: Readonly<Record<string, string>> = { "README.md": "# fixture\n" },
): FixtureRepo {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-fixture-")));
  const dir = join(top, "repo");
  const stateHome = join(top, "state");
  mkdirSync(dir);
  mkdirSync(stateHome);
  const env = { ...isolatedGitEnv(), XDG_STATE_HOME: stateHome };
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
  return { dir, stateHome, env, git, cleanup };
}
