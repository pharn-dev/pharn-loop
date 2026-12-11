import { execFileSync, spawnSync } from "node:child_process";

// The git facts the command line and the driver read. Every call passes git an argument list, never a shell string.

export interface Git {
  /** The top of the work tree that contains `cwd`. Throws when `cwd` is not inside a work tree. */
  toplevel: (cwd: string) => string;
  /** The absolute path of the repository's common git directory. In a linked worktree it is the main `.git`. */
  commonDir: (cwd: string) => string;
  /** True when the repository has at least one commit. */
  hasCommit: (cwd: string) => boolean;
  /** The commit HEAD points to. */
  head: (cwd: string) => string;
  /** True when `git status` lists nothing, untracked files included whatever the user's configuration says. */
  isClean: (cwd: string) => boolean;
}

export function createGit(env: NodeJS.ProcessEnv): Git {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return {
    toplevel: (cwd) => git(cwd, "rev-parse", "--show-toplevel"),
    // --path-format needs git 2.31 or later.
    commonDir: (cwd) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    hasCommit: (cwd) =>
      spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd, env, stdio: "ignore" }).status ===
      0,
    head: (cwd) => git(cwd, "rev-parse", "HEAD"),
    isClean: (cwd) => git(cwd, "status", "--porcelain", "--untracked-files=all") === "",
  };
}
