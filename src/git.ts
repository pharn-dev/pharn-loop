import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  /**
   * The id of the tree the work tree holds now: tracked changes and untracked files that are not ignored included. Two
   * work trees with the same files have the same id. The index of the work tree is not changed.
   */
  tree: (cwd: string) => string;
}

export function createGit(env: NodeJS.ProcessEnv): Git {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return {
    toplevel: (cwd) => git(cwd, "rev-parse", "--show-toplevel"),
    // git prints the path relative to `cwd` unless it is elsewhere. `--path-format=absolute` would do this, but git
    // before 2.31 does not know it and prints it back as a second line.
    commonDir: (cwd) => resolve(cwd, git(cwd, "rev-parse", "--git-common-dir")),
    hasCommit: (cwd) =>
      spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd, env, stdio: "ignore" }).status ===
      0,
    head: (cwd) => git(cwd, "rev-parse", "HEAD"),
    isClean: (cwd) => git(cwd, "status", "--porcelain", "--untracked-files=all") === "",
    tree: (cwd) => {
      // `git add --all` into a copy of the index, so the work tree's own index stays as it is. The copy keeps the
      // index's file stats, so git hashes only the files that changed.
      const index = resolve(cwd, git(cwd, "rev-parse", "--git-path", "index"));
      const dir = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
      try {
        const copy = join(dir, "index");
        if (existsSync(index)) copyFileSync(index, copy);
        const scoped = { ...env, GIT_INDEX_FILE: copy };
        execFileSync("git", ["add", "--all"], { cwd, env: scoped, stdio: ["ignore", "pipe", "pipe"] });
        return execFileSync("git", ["write-tree"], {
          cwd,
          env: scoped,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
