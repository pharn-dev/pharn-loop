import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SquashRequest } from "./driver/ports.js";
import { isRunId } from "./driver/run-id.js";
import { DIR_MODE } from "./driver/run-store.js";

// The git facts the command line and the driver read, and the few writes a run makes: its worktree and branch, a
// commit per agent turn, the squash and what `clean` removes. Every call passes git an argument list, never a shell
// string. Nothing here pushes or talks to a remote.

/**
 * What every write runs with: no hook of the repository runs, no commit is signed (publishing decides that, PL4.2), and
 * no background maintenance starts in the user's repository.
 */
const WRITE_CONFIG = [
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "commit.gpgSign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
];

/**
 * The variables that point git at a repository, its objects, a work tree or an index: those of `git rev-parse
 * --local-env-vars` that name a place. Set to the developer's checkout, they would make a command run in a run's
 * worktree act on the checkout instead, so nothing that runs there inherits them.
 */
export const LOCATION_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
] as const;

/** The variables that change how git reads a pathspec. `changedPaths` runs without them. */
const PATHSPEC_VARIABLES = [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

/** The pathspec of every path of the repository, wherever git runs in it. */
const ALL_PATHS = ":(top)";

/** The byte of `/`. */
const SLASH = 0x2f;

/** `env` without the LOCATION_VARIABLES, for git and every command that runs in a run's worktree. */
export function worktreeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of LOCATION_VARIABLES) delete out[name];
  return out;
}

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
  /**
   * The id `tree` would give for `cwd` if `paths`, each relative to it, were absent. The files stay. An ignored file,
   * or one that is not there, leaves the id unchanged.
   */
  treeWithout: (cwd: string, paths: readonly string[]) => string;
  /**
   * The text of the file at `path`, relative to the root, in `commit`, which may be any commit or tree id, or null when
   * it has no file there. Throws when git cannot read `commit` itself: a read that fails is never taken for a file that
   * is absent.
   */
  showFile: (cwd: string, commit: string, path: string) => string | null;
  /**
   * The paths, relative to the repository root, that differ between `from` and `to`, commits or trees, and match one of
   * `pathspecs`: added, removed or changed. A rename is both its paths, so a file moved into or out of a pathspec is
   * listed. `from` null is the empty tree: every matching path of `to` is added. None when `pathspecs` is empty.
   * Throws when git cannot compare the two commits.
   */
  changedPaths: (cwd: string, from: string | null, to: string, pathspecs: readonly string[]) => string[];
  /**
   * The paths, relative to the repository root, of the files in the work tree at `cwd` that git ignores and that match
   * one of `pathspecs`. A directory git ignores as a whole is not listed, nor are the files in it, so `node_modules/`
   * is never read. None when `pathspecs` is empty.
   */
  ignoredPaths: (cwd: string, pathspecs: readonly string[]) => string[];
  /**
   * The submodules `treeish`, a commit or tree id, records: each one's path relative to the repository root and the
   * commit it points to. Throws when git cannot read `treeish`.
   */
  gitlinks: (cwd: string, treeish: string) => { path: string; commit: string }[];
  /**
   * The paths, relative to the root of the work tree at `cwd`, of its files git does not ignore, tracked or not: what
   * `tree` reads. A checked-out submodule, or a repository nested in the work tree, is not itself listed: its own files
   * are, by their path from the root, read the same way. Any other directory git lists, such as a submodule that is not
   * checked out, is left out. A tracked file that is gone is listed. Each path is its bytes as git names it, which need
   * not be UTF-8 (Linux takes any byte but `/` and NUL in a name), so two names are never decoded into one. Throws when
   * git fails, or when the path of a checked-out submodule or nested repository is not UTF-8, since git cannot be
   * started in it.
   */
  files: (cwd: string) => Buffer[];
  /** True when git has an author and a committer identity for a commit made in `cwd`. */
  canCommit: (cwd: string) => boolean;
  /** Creates branch `branch` at `base` and checks it out in a new worktree at `path`. The parent directory is created. */
  addWorktree: (root: string, path: string, branch: string, base: string) => void;
  /** Commits every change in the work tree at `cwd`, untracked files included, even when there is none. */
  commitAll: (cwd: string, message: string) => void;
  /**
   * Replaces the branch's iterations, `base..tip`, with one commit that holds the tree of `tip`, and points `ref` at
   * `tip`. Returns the new commit. Done again after it was done, it changes nothing and returns the same commit; on a
   * branch that is not at `tip` and not squashed from it, it points `ref` at `tip` all the same and throws. `repo` is
   * any directory of the repository, its git directory included: the squash reads and writes refs only, so it needs no
   * worktree.
   */
  squash: (repo: string, request: SquashRequest) => string;
  /** Deletes branch `branch` when it is still at `at`; a branch that moved, or is gone, makes it throw. */
  deleteBranch: (root: string, branch: string, at: string) => void;
  /**
   * Removes the run's worktree at `path`, whose name must be a run id, and its record in the repository at `root`. Only
   * git removes the directory, once it has checked that it is still the worktree. A worktree whose directory, or the
   * directories above it, are gone has only its own record removed, by git. No other worktree's record is touched. The
   * run's record is found through the real path of the directories above `path`, a symbolic link among them whose
   * target is gone followed all the same, never through a symbolic link at `path`. A directory git does not know as a
   * worktree, a locked worktree, and a run whose worktree git records at another path, are refused. When git fails,
   * nothing more is removed, and it throws with what git said and with what lets clean remove the run, chosen from
   * whether git still records the worktree and whether anything is at `path`. Throws when git still records the worktree
   * afterwards.
   */
  removeWorktree: (root: string, path: string) => void;
  /** Deletes every ref under `prefix`, which ends with a slash, and returns their names. */
  deleteRefs: (root: string, prefix: string) => string[];
}

/**
 * True when a directory is at `path`, itself and not through a symbolic link: a link is a file of its own. False when
 * nothing is there, or a file is where a directory of the path should be.
 */
function isDirectory(path: string | Buffer): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The symbolic links placeOf follows at most, as many as Linux follows in one path. A loop of links ends there. */
const MAX_LINKS = 40;

/**
 * Where `path` is: the symbolic links of the directories above it resolved, as far up as they exist, and its last
 * component kept as it is, so a symbolic link at `path` itself is never followed. A symbolic link above it whose target
 * is gone is followed all the same, to at most MAX_LINKS links, as to a disk that is not mounted. git records a new
 * worktree's path this way, so a run's record is found whether its directory, and the directories above it, are still
 * there or not.
 */
function placeOf(path: string): string {
  const absolute = resolve(path);
  const below = [basename(absolute)];
  let dir = dirname(absolute);
  for (let links = 0; ; ) {
    try {
      return join(realpathSync(dir), ...below);
    } catch {
      // Not there, or not readable: a symbolic link is followed, and otherwise the directory above is tried.
    }
    const target = links < MAX_LINKS ? linkAt(dir) : null;
    if (target !== null) {
      links += 1;
      dir = resolve(dirname(dir), target);
      continue;
    }
    const parent = dirname(dir);
    if (parent === dir) return absolute;
    below.unshift(basename(dir));
    dir = parent;
  }
}

/** What the symbolic link at `path` names, or null when `path` is not one or cannot be read. */
function linkAt(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

/** True when anything is at `path`, a symbolic link whose target is gone included. */
function there(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The path inside `cwd` that removing `target` removes (directory symbolic links resolved), relative to `cwd` with
 * forward slashes, or null when `target` is absolute, escapes `cwd`, is absent or names a directory.
 */
function removablePathInWorktree(cwd: string, target: string): string | null {
  if (isAbsolute(target)) return null;
  const full = join(cwd, target);
  let root: string;
  let dir: string;
  try {
    root = realpathSync(cwd);
    dir = realpathSync(dirname(full));
  } catch {
    return null;
  }
  const inside = relative(root, dir);
  // Outside only when the first component is `..`: a directory named `..cache` is inside.
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  const resolved = join(dir, basename(full));
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined || stat.isDirectory()) return null;
  return relative(root, resolved).split(sep).join("/");
}

export function createGit(env: NodeJS.ProcessEnv): Git {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  /**
   * Stages every change in the work tree at `cwd` into the index that `indexEnv` names, untracked files included. `tree`
   * stages into a copy of the index and a turn's commit into the index itself, the same way, so the commit holds what
   * the gate saw.
   */
  const stageAll = (cwd: string, indexEnv: NodeJS.ProcessEnv): void => {
    const run = (args: string[], input?: string): string =>
      execFileSync("git", args, { cwd, env: indexEnv, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
    // A file marked assume-unchanged, or skip-worktree and present on disk, would keep the index's old contents: the
    // marks are cleared. A skip-worktree file absent from a sparse checkout stays as it is.
    // git applies one of these marks' options per call, so each mark is cleared on its own.
    const entries = run(["ls-files", "-v", "-z"])
      .split("\0")
      .filter((entry) => entry.length > 2);
    const assumed = entries.filter((entry) => /^[a-z]/.test(entry)).map((entry) => entry.slice(2));
    const skipped = entries
      .filter((entry) => /^[sS]/.test(entry) && existsSync(join(cwd, entry.slice(2))))
      .map((entry) => entry.slice(2));
    if (assumed.length > 0) run(["update-index", "--no-assume-unchanged", "-z", "--stdin"], `${assumed.join("\0")}\0`);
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
  };
  const tree = (cwd: string, without: readonly string[] = []): string => {
    // `git add --all` into a copy of the index, so the work tree's own index stays as it is. The copy keeps the
    // index's file stats, so git hashes only the files that changed. `without` is dropped from that copy before the
    // id is taken, and the work tree itself is not changed.
    const index = resolve(cwd, git(cwd, "rev-parse", "--git-path", "index"));
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-index-"));
    try {
      const copy = join(dir, "index");
      if (existsSync(index)) {
        copyFileSync(index, copy);
        // git hashes a file again when its recorded stat is as new as the index: a same-size edit in that second
        // looks clean otherwise. The copy keeps the index's time, so that check holds for it too.
        const { atime, mtime } = statSync(index);
        utimesSync(copy, atime, mtime);
      }
      const scoped = { ...env, GIT_INDEX_FILE: copy };
      stageAll(cwd, scoped);
      const run = (args: string[]): string =>
        execFileSync("git", args, { cwd, env: scoped, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      for (const path of without) {
        const target = removablePathInWorktree(cwd, path);
        if (target !== null)
          run(["--literal-pathspecs", "rm", "--cached", "-q", "-f", "--ignore-unmatch", "--", target]);
      }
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
  const files = (cwd: string): Buffer[] => {
    const pathspecEnv = { ...env };
    for (const name of PATHSPEC_VARIABLES) delete pathspecEnv[name];
    // Names come NUL-separated and untrimmed, as bytes: decoded as UTF-8, a byte that is not would become U+FFFD, and
    // the name would lead to no file. A repository nested in the work tree, untracked, is one entry ending in "/"; a
    // submodule is its path; each of them, checked out, is read as `tree` reads it.
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard", "--", ALL_PATHS],
      { cwd, env: pathspecEnv, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
    );
    const root = Buffer.from(`${cwd}${sep}`);
    // By the name's bytes, one character per byte: an unmerged path is listed once per stage.
    const listed = new Map<string, Buffer>();
    let start = 0;
    for (let end = out.indexOf(0); end !== -1; start = end + 1, end = out.indexOf(0, start)) {
      const entry = out.subarray(start, end);
      if (entry.length === 0) continue;
      const slash = entry[entry.length - 1] === SLASH;
      const path = slash ? entry.subarray(0, -1) : entry;
      const full = Buffer.concat([root, path]);
      if (isDirectory(full)) {
        if (!existsSync(Buffer.concat([full, Buffer.from(`${sep}.git`)]))) continue;
        const name = path.toString("utf8");
        if (!Buffer.from(name, "utf8").equals(path)) {
          throw new Error(`git cannot be started in ${JSON.stringify(name)}: its path is not UTF-8`);
        }
        for (const file of files(join(cwd, name))) {
          const nested = Buffer.concat([path, Buffer.from("/"), file]);
          listed.set(nested.toString("latin1"), nested);
        }
      } else if (!slash) {
        listed.set(path.toString("latin1"), path);
      }
    }
    return [...listed.values()];
  };
  const write = (cwd: string, ...args: string[]): string => git(cwd, ...WRITE_CONFIG, ...args);
  /** The worktrees of the repository at `root`, each as the lines of its `git worktree list --porcelain` record. */
  const worktreeRecords = (root: string): string[][] => {
    const records: string[][] = [[]];
    for (const line of git(root, "worktree", "list", "--porcelain", "-z").split("\0")) {
      if (line === "") records.push([]);
      else records.at(-1)?.push(line);
    }
    return records.filter((lines) => lines.length > 0);
  };
  const succeeds = (cwd: string, ...args: string[]): boolean =>
    spawnSync("git", args, { cwd, env, stdio: "ignore" }).status === 0;
  /** The commit `name` names, or null when it names none. */
  const commitOf = (cwd: string, name: string): string | null => {
    const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], {
      cwd,
      env,
      encoding: "utf8",
    });
    return result.status === 0 ? result.stdout.trim() : null;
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
    treeWithout: (cwd, paths) => tree(cwd, paths),
    showFile: (cwd, commit, path) => {
      // A commit or tree git cannot read throws here, so the null below means only that the path is absent.
      git(cwd, "rev-parse", "--verify", "--quiet", `${commit}^{tree}`);
      const object = `${commit}:${path}`;
      const type = spawnSync("git", ["cat-file", "-t", object], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (type.status !== 0 || type.stdout.trim() !== "blob") return null;
      return execFileSync("git", ["cat-file", "blob", object], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    changedPaths: (cwd, from, to, pathspecs) => {
      if (pathspecs.length === 0) return [];
      // The empty tree's id depends on the repository's object format, so git computes it.
      const start = from ?? git(cwd, "hash-object", "-t", "tree", devNull);
      // The pathspecs mean what they say whatever the environment sets: GIT_LITERAL_PATHSPECS would turn their magic off.
      const pathspecEnv = { ...env };
      for (const name of PATHSPEC_VARIABLES) delete pathspecEnv[name];
      // Names come NUL-separated and untrimmed: a path may start or end with a space, or hold a line break. No external
      // diff or text conversion of the user's configuration runs; the paths are relative to the root, wherever `cwd` is.
      // A changed gitlink is named whatever `diff.ignoreSubmodules` or a submodule's `ignore` says.
      const out = execFileSync(
        "git",
        [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-relative",
          "--no-renames",
          "--ignore-submodules=none",
          "--name-only",
          "-z",
          start,
          to,
          "--",
          ...pathspecs,
        ],
        { cwd, env: pathspecEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
      );
      return out.split("\0").filter((path) => path !== "");
    },
    ignoredPaths: (cwd, pathspecs) => {
      if (pathspecs.length === 0) return [];
      const pathspecEnv = { ...env };
      for (const name of PATHSPEC_VARIABLES) delete pathspecEnv[name];
      // `--directory` lists a directory ignored as a whole as one entry ending in "/", without reading what it holds.
      const out = execFileSync(
        "git",
        [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "--full-name",
          "-z",
          "--",
          ...pathspecs,
        ],
        { cwd, env: pathspecEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
      );
      return out.split("\0").filter((path) => path !== "" && !path.endsWith("/"));
    },
    gitlinks: (cwd, treeish) => {
      const out = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", treeish], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
      // Each entry is "<mode> <type> <object>\t<path>"; a submodule is mode 160000, type commit.
      return out
        .split("\0")
        .filter((entry) => entry.startsWith("160000 commit "))
        .map((entry) => {
          const tab = entry.indexOf("\t");
          return { path: entry.slice(tab + 1), commit: entry.slice("160000 commit ".length, tab) };
        });
    },
    files: (cwd) => files(cwd),
    canCommit: (cwd) => succeeds(cwd, "var", "GIT_AUTHOR_IDENT") && succeeds(cwd, "var", "GIT_COMMITTER_IDENT"),
    addWorktree: (root, path, branch, base) => {
      mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
      write(root, "worktree", "add", "--quiet", "-b", branch, path, base);
    },
    commitAll: (cwd, message) => {
      stageAll(cwd, env);
      write(cwd, "commit", "--quiet", "--allow-empty", "--no-verify", "--message", message);
    },
    squash: (root, { branch, base, tip, ref, message }) => {
      const head = `refs/heads/${branch}`;
      const current = commitOf(root, head);
      if (current === tip) {
        // The iterations are kept first: a squash cut short leaves them reachable, and the branch at `tip`.
        write(root, "update-ref", "-m", "pharn-loop: keep the iterations", ref, tip);
        const squashed = write(root, "commit-tree", `${tip}^{tree}`, "-p", base, "-m", message);
        // Moved only from `tip`: a branch that moved meanwhile is left as it is, and the call throws.
        write(root, "update-ref", "-m", "pharn-loop: squash the iterations", head, squashed, tip);
        return squashed;
      }
      if (current !== null && commitOf(root, ref) === tip) {
        const parents = git(root, "rev-list", "--parents", "-n", "1", current).split(" ").slice(1);
        const sameTree = git(root, "rev-parse", `${current}^{tree}`) === git(root, "rev-parse", `${tip}^{tree}`);
        if (parents.length === 1 && parents[0] === base && sameTree) return current;
      }
      // Kept all the same: the run's last commit stays reachable whatever the branch holds, even once its worktree, and
      // with it a detached HEAD that held the commit, is removed.
      write(root, "update-ref", "-m", "pharn-loop: keep the iterations", ref, tip);
      throw new Error(`the branch ${branch} is at ${current ?? "no commit"}, not at the run's last commit ${tip}`);
    },
    deleteBranch: (root, branch, at) => {
      // Deleted only from `at`, so a branch that someone moved meanwhile is kept.
      write(root, "update-ref", "-m", "pharn-loop: the run did not start", "-d", `refs/heads/${branch}`, at);
    },
    removeWorktree: (root, path) => {
      // Only a worktree of this repository named by a run id is removed: a path from a state file that names anything
      // else is refused.
      if (!isRunId(basename(path))) throw new Error(`not a run's worktree: ${path}`);
      // Compared without the symbolic links above the path: git may record the path it was given or the one it
      // resolved, and the directories may be gone.
      const target = placeOf(path);
      const record = (): string[] | undefined =>
        worktreeRecords(root).find(
          ([first = ""]) => first.startsWith("worktree ") && placeOf(first.slice("worktree ".length)) === target,
        );
      const known = record();
      if (known === undefined) {
        // git records the run's worktree somewhere else: moved with `git worktree move`, or behind a path that no
        // longer leads to it. Its record is kept, and so is the run, so that its branch is not deleted from under it.
        const elsewhere = worktreeRecords(root)
          .map(([first = ""]) => (first.startsWith("worktree ") ? first.slice("worktree ".length) : ""))
          .find((recorded) => basename(recorded) === basename(path));
        if (elsewhere !== undefined) {
          throw new Error(
            `git records the worktree of run ${basename(path)} at ${elsewhere}, not at ${path}, and nothing was ` +
              "removed; once git no longer records it, clean removes the run",
          );
        }
        // Nothing to remove: the record is gone, the run's or one git cannot list. Nothing is pruned for it.
        if (there(path)) {
          throw new Error(
            `${path} is not a worktree of this repository; once nothing is at ${path}, clean removes the run`,
          );
        }
        return;
      }
      // Someone locked it so that git keeps it: it is not removed, and nothing of it is.
      if (known.some((line) => line === "locked" || line.startsWith("locked "))) {
        throw new Error(`the worktree ${path} is locked: git worktree unlock ${path} lets clean remove it`);
      }
      // --force: the run has stopped, and what its worktree still holds, checked-out submodules included, is not
      // committed by anyone. Only git removes the directory, and only once it has checked that the directory is still
      // this worktree, its `.git` pointing back at git's record of it. Only the run's record and directory are removed,
      // and nothing is pruned: a prune drops the record and the index of every worktree whose directory is missing, a
      // user's worktree that is moved away or on a disk that is not mounted included. git is given the exact path it
      // recorded, so it finds the record even when the directory, and the directories above it, are gone (git 2.17 and
      // later), and then removes only the record, with its submodules' git directories.
      const [first = ""] = known;
      const recorded = first.slice("worktree ".length);
      const present = there(path);
      const removed = spawnSync("git", [...WRITE_CONFIG, "worktree", "remove", "--force", recorded], {
        cwd: root,
        env,
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe"],
      });
      if (removed.status !== 0) {
        // What git said, or why it said nothing: it did not start, or a signal ended it.
        const said = (
          removed.error?.message ||
          removed.stderr?.trim() ||
          `git exited with ${removed.status ?? removed.signal}`
        )
          .split(/\s*\n\s*/)
          .join(" ");
        // The advice is chosen from what is left, not from git's text: whether git still records the worktree, and
        // whether anything is at its path.
        if (record() !== undefined) {
          if (there(path)) {
            throw new Error(
              `git refused to remove the worktree ${path}, and nothing more was removed: ${said}; ` +
                `once nothing is at ${path}, clean removes the run`,
            );
          }
          if (!present) {
            throw new Error(
              `git did not remove its record of the worktree ${path}, whose directory was already gone, and nothing ` +
                `more was removed: ${said}; once git can remove its record, clean removes the run`,
            );
          }
          throw new Error(
            `git removed the worktree ${path} but not its record, and nothing more was removed: ${said}; ` +
              "once git can remove its record, clean removes the run",
          );
        }
        if (!there(path)) {
          throw new Error(
            `git removed its record of the worktree ${path} but not all of its directory in the repository, and ` +
              `nothing more was removed: ${said}; clean removes the run`,
          );
        }
        throw new Error(
          `git removed its record of the worktree ${path} but not all of its files, and nothing more was removed: ` +
            `${said}; removing what is left of ${path} lets clean remove the run`,
        );
      }
      // A worktree git still records is not removed, whatever the steps above returned.
      if (record() !== undefined) throw new Error(`git still records the worktree ${path} after removing it`);
    },
    deleteRefs: (root, prefix) => {
      if (!prefix.endsWith("/")) throw new Error(`not a ref prefix: ${prefix}`);
      const refs = git(root, "for-each-ref", "--format=%(refname)", prefix)
        .split("\n")
        .filter((name) => name !== "");
      for (const name of refs) write(root, "update-ref", "-d", name);
      return refs;
    },
  };
}
