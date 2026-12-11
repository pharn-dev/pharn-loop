import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

/** A git repository built at test time in a temporary directory. Never committed to this repository. */
export interface FixtureRepo {
  /** Absolute, symlink-free path of the work tree. */
  dir: string;
  /** Runs git in the work tree with the isolated environment and returns its standard output. */
  git: (...args: string[]) => string;
  /** Removes the temporary directory. */
  cleanup: () => void;
}

/**
 * The environment every fixture git call runs with. The developer's global and system git configuration is not read,
 * so their commit signing, hooks or templates cannot change a test, and GIT_* variables inherited from a calling git
 * (a hook, a rebase) cannot point git at another repository.
 */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

/** Creates a repository on branch `main` with one commit holding `files` (relative path to content). */
export function createFixtureRepo(
  files: Readonly<Record<string, string>> = { "README.md": "# fixture\n" },
): FixtureRepo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-fixture-")));
  const env = isolatedGitEnv();
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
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
  return { dir, git, cleanup };
}
