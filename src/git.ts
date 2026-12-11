import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
   * The id of the tree the work tree holds now: tracked changes, files marked assume-unchanged or skip-worktree, and
   * untracked files that are not ignored included. With checked-out submodules, a hash of their own work trees follows
   * it after a "+". Two work trees with the same files have the same id. The index of the work tree is not changed;
   * ignored files are not read.
   */
  tree: (cwd: string) => string;
}

export function createGit(env: NodeJS.ProcessEnv): Git {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const tree = (cwd: string): string => {
    // `git add --all` into a copy of the index, so the work tree's own index stays as it is. The copy keeps the
    // index's file stats, so git hashes only the files that changed.
    const index = resolve(cwd, git(cwd, "rev-parse", "--git-path", "index"));
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
    try {
      const copy = join(dir, "index");
      if (existsSync(index)) copyFileSync(index, copy);
      const scoped = { ...env, GIT_INDEX_FILE: copy };
      const run = (args: string[], input?: string): string =>
        execFileSync("git", args, { cwd, env: scoped, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
      // A file marked assume-unchanged, or skip-worktree and present on disk, would keep the copy's old contents:
      // the marks are cleared in the copy. A skip-worktree file absent from a sparse checkout stays as it is.
      // git applies one of these marks' options per call, so each mark is cleared on its own.
      const entries = run(["ls-files", "-v", "-z"])
        .split("\0")
        .filter((entry) => entry.length > 2);
      const assumed = entries.filter((entry) => /^[a-z]/.test(entry)).map((entry) => entry.slice(2));
      const skipped = entries
        .filter((entry) => /^[sS]/.test(entry) && existsSync(join(cwd, entry.slice(2))))
        .map((entry) => entry.slice(2));
      if (assumed.length > 0)
        run(["update-index", "--no-assume-unchanged", "-z", "--stdin"], `${assumed.join("\0")}\0`);
      if (skipped.length > 0) run(["update-index", "--no-skip-worktree", "-z", "--stdin"], `${skipped.join("\0")}\0`);
      // In a sparse checkout, `git add --all` passes over files outside the sparse definition even when present;
      // `--sparse` reads them, and the files still marked skip-worktree stay as indexed. Git before 2.34 does not know
      // `--sparse` and fails, so a sparse checkout there stops the run rather than going unchecked.
      const sparse = spawnSync("git", ["config", "--type=bool", "--get", "core.sparseCheckout"], {
        cwd,
        env,
        encoding: "utf8",
      });
      run(sparse.stdout.trim() === "true" ? ["add", "--sparse", "--all"] : ["add", "--all"]);
      const id = run(["write-tree"]).trim();
      // A submodule is recorded by its commit, not its files: the id of each checked-out submodule's own work tree is
      // added, so an edit inside one changes the result too.
      const submodules = run(["ls-files", "--stage", "-z"])
        .split("\0")
        .filter((entry) => entry.startsWith("160000 "))
        .map((entry) => entry.slice(entry.indexOf("\t") + 1))
        .filter((path) => existsSync(join(cwd, path, ".git")))
        .map((path) => `${path}\0${tree(join(cwd, path))}`);
      if (submodules.length === 0) return id;
      return `${id}+${createHash("sha1").update(submodules.join("\0")).digest("hex")}`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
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
    tree: (cwd) => tree(cwd),
  };
}
