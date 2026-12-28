import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isRunId } from "./driver/run-id.js";
import { escapeControlCharacters } from "./text.js";

// Where a run's worktree lives: `<state home>/pharn-loop/worktrees/<repository>-<key>/<run id>`, outside the developer's
// checkout, the repository's other worktrees and the git directory, which `run` checks before it makes anything
// (`placeRefusal`). Inside a work tree it would be a change in the developer's files; inside the git directory, tools
// that skip any path holding `/.git/`, such as Jest, would find no file in it. The state home is `$XDG_STATE_HOME`, or `~/.local/state`. The key
// is taken from the repository's git common directory, so two repositories with the same name do not share a directory.

/** The directory for state that outlives a process: `$XDG_STATE_HOME` when it is an absolute path, else `~/.local/state`. */
export function stateHome(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_STATE_HOME;
  // The XDG specification says a relative path is invalid and is to be ignored.
  if (xdg !== undefined && isAbsolute(xdg)) return xdg;
  const home = env.HOME;
  if (home === undefined || !isAbsolute(home)) {
    throw new Error("no place for the run's worktree: neither XDG_STATE_HOME nor HOME is an absolute path");
  }
  return join(home, ".local", "state");
}

/** The directory that holds the worktrees of the runs of the repository whose git common directory is `commonDir`. */
export function worktreesDir(env: NodeJS.ProcessEnv, commonDir: string): string {
  return join(stateHome(env), "pharn-loop", "worktrees", repositoryKey(commonDir));
}

/** `<repository>-<key>`: the name this host's files about the repository with the git common directory `commonDir` have. */
export function repositoryKey(commonDir: string): string {
  const real = realPath(commonDir);
  const name = basename(real) === ".git" ? basename(dirname(real)) : basename(real);
  const key = createHash("sha1").update(real).digest("hex").slice(0, 8);
  return `${safeName(name)}-${key}`;
}

/** The directories of a repository that nothing of the loop's own may be in. */
export interface RepositoryPlaces {
  /** The work tree the command runs in. */
  checkout: string;
  /** The git common directory. */
  gitDir: string;
  /** What `git worktree list` names, the main worktree first. */
  worktrees: readonly { path: string; bare: boolean }[];
  /**
   * The directories from the one the command runs in up that hold a `.git`, whatever that is: a superproject, or a
   * checkout whose files name another repository there. Only what looks for a git gives them (CORE-1536).
   */
  above?: readonly string[];
}

/** The worktree of run `id`. */
export function worktreePath(env: NodeJS.ProcessEnv, commonDir: string, id: string): string {
  if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
  return join(worktreesDir(env, commonDir), id);
}

/**
 * Why `run` does not put a run's worktree at `path`, or null when it may: `path` is in, or once created would be in,
 * the checkout, its git directory, or a worktree of `repo.worktrees`, what `git worktree list` names, the main one
 * first. A bare repository it lists is no work tree and is not guarded, nor is a worktree whose directory is gone, as
 * on a file system that is not mounted. The part of `path` that exists is resolved, symbolic links
 * included, and each directory from there up to the root is compared with those by device and inode, so a path that
 * differs only in case on a case-insensitive file system, or that reaches a directory by another name (a macOS
 * firmlink), is in it too. The innermost of them names the refusal, and the checkout before the git directory before
 * the worktrees when they are one directory. When the state home itself is outside them all, a symbolic link under it
 * leads there, and the refusal says so. Nothing is created.
 */
export function placeRefusal(env: NodeJS.ProcessEnv, path: string, repo: RepositoryPlaces): string | null {
  const inside = guardOf(path, repo);
  if (inside === null) return null;
  const xdg = env.XDG_STATE_HOME;
  const home = stateHome(env);
  const from =
    xdg !== undefined && isAbsolute(xdg)
      ? `XDG_STATE_HOME is ${xdg}`
      : `XDG_STATE_HOME is not set to an absolute path, so the state home is ${home}`;
  const advice =
    guardOf(home, repo) === null
      ? `${from}, which is outside both, but the path under it resolves to ${existingRealPath(path)}: remove the ` +
        "symbolic link that leads there, or set XDG_STATE_HOME to another absolute directory outside both"
      : `${from}: set XDG_STATE_HOME to an absolute directory outside both`;
  return escapeControlCharacters(
    `the run's worktree would be ${path}, inside ${inside.label} ${inside.dir}; it must be outside the repository's ` +
      `work tree and its git directory. ${advice}`,
  );
}

/**
 * The innermost directory of `repo` that `path` is in, or would be in once created, or null when it is in none, as
 * `placeRefusal` says: the part of `path` that exists is resolved, and it and each directory above it is compared with
 * them by device and inode. A directory of `repo` that is there and cannot be looked at, whatever the error, such as one
 * a sandbox hides or one on a network share that does not answer, is compared by its name in the directory above it: a
 * program in it can still start (CORE-1536).
 */
export function guardOf(path: string, repo: RepositoryPlaces): { dir: string; label: string } | null {
  const guarded = [
    { dir: repo.checkout, label: "this checkout" },
    { dir: repo.gitDir, label: "the git directory" },
    ...repo.worktrees.flatMap((worktree, index) =>
      worktree.bare ? [] : [{ dir: worktree.path, label: index === 0 ? "the main worktree" : "the worktree" }],
    ),
    ...(repo.above ?? []).map((dir) => ({ dir, label: "a checkout above this directory," })),
  ].flatMap((entry) => {
    const id = identity(entry.dir);
    return id === null ? [] : [{ ...entry, id }];
  });
  for (let at = existingRealPath(path); ; at = dirname(at)) {
    const id = identity(at);
    const inside = guarded.find((entry) => entry.id === id);
    if (inside !== undefined) return inside;
    if (dirname(at) === at) break;
  }
  // The real path of what is in a directory that cannot be looked at cannot be read either: `path` as it is spelled can.
  for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) {
    const id = nameIn(at);
    const inside = guarded.find((entry) => entry.id === id);
    if (inside !== undefined) return inside;
  }
  return null;
}

/**
 * The deepest of `path` and its ancestors that exists, with its symbolic links resolved. A dangling symbolic link is
 * walked past: `mkdir -p` cannot create through it, so making the worktree fails there.
 */
function existingRealPath(path: string): string {
  let at = resolve(path);
  for (;;) {
    try {
      return realpathSync(at);
    } catch (error) {
      if (dirname(at) === at) throw error;
      at = dirname(at);
    }
  }
}

/**
 * The device and inode of what is at `path`, symbolic links followed: one directory has one, whatever its name. Null when
 * nothing is there, as for a worktree whose directory was removed or is not mounted, and `nameIn` when it cannot be looked
 * at for any other reason: a turn can write a worktree record that names any path, and no command may stop at one.
 */
function identity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? null : nameIn(path);
  }
}

/**
 * What stands for a `path` that cannot be looked at: its name in the directory above it, which `stat` never answers. Names
 * that differ in case only, or in their Unicode form, count as one: whether the file system tells them apart is not known.
 */
function nameIn(path: string): string {
  const above = dirname(path);
  return above === path ? path : `${identity(above) ?? above}/${basename(path).normalize("NFC").toLowerCase()}`;
}

/** The path without symbolic links, so one repository has one key whichever way it is reached; as given when it is gone. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The repository's name with every character but ASCII letters, digits, `.`, `_` and `-` made a dash, at most 40. */
function safeName(name: string): string {
  let out = "";
  for (const char of name) {
    const code = char.charCodeAt(0);
    const fits =
      char.length === 1 &&
      ((code >= 0x61 && code <= 0x7a) ||
        (code >= 0x41 && code <= 0x5a) ||
        (code >= 0x30 && code <= 0x39) ||
        char === "." ||
        char === "_" ||
        char === "-");
    out += fits ? char : "-";
  }
  out = out.slice(0, 40);
  // A name of dots alone would be `.` or `..` in the path.
  return out === "" || out.replaceAll(".", "") === "" ? "repo" : out;
}

/**
 * True when the file system that `path` is on, or would be on once created, takes two names that differ in letter case
 * alone for one, as macOS's does by default. It is asked for a name that is there, with its letters in the other case: one
 * in the deepest directory of `path` that exists, or in one above it on the same file system. Nothing is written. True too
 * when no name there tells, as on a new volume: what a run then compares with its base is more, never less.
 */
export function foldsLetterCase(path: string): boolean {
  try {
    const top = existingRealPath(path);
    const { dev } = statSync(top, { bigint: true });
    for (let dir = top; statSync(dir, { bigint: true }).dev === dev; dir = dirname(dir)) {
      const names = readdirSync(dir);
      for (const name of names) {
        const other = inOtherCase(name);
        if (other === name) continue;
        if (names.includes(other)) return false;
        const found = entry(join(dir, other));
        // No name of its own, as listed above: the other finds this one. Its inode is not asked: a file put in its place
        // meanwhile has another.
        if (found) return true;
        // Gone since it was listed: it says nothing.
        if (entry(join(dir, name))) return false;
      }
      if (dirname(dir) === dir) break;
    }
  } catch {
    // A directory that cannot be read tells nothing.
  }
  return true;
}

/**
 * True when a program is found by its name in any letter case where a shell, in /bin, or npm, beside node, is: `NPM ci` in
 * a setup script then runs npm.
 */
export const programsFoldLetterCase = (): boolean => ["/bin", dirname(process.execPath)].some(foldsLetterCase);

/** `name` with each ASCII letter in its other case. */
function inOtherCase(name: string): string {
  return name.replace(/[A-Za-z]/gu, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

/** True when there is an entry at `path`, a symbolic link that leads nowhere included. */
function entry(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}
