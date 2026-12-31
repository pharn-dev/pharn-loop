import {
  accessSync,
  chmodSync,
  constants,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { pathBytes, pathText } from "./git.js";

// What a gate round does to the files of a run's worktree before it checks the turn's commit out (CORE-1266). `git.ts`
// checks first that the directory is the run's own worktree. Every name is read as its bytes, no symbolic link is
// followed, and a directory that another file system is mounted in is refused before anything in it is removed.

const SLASH = Buffer.from("/");
const DOT_GIT = Buffer.from(".git");

const at = (dir: Buffer, name: Buffer): Buffer => Buffer.concat([dir, SLASH, name]);

/** The entries of `dir`, but for the `.git` right in `root`. */
function entriesOf(dir: Buffer, root: Buffer): Dirent<Buffer>[] {
  const entries = readdirSync(dir, { encoding: "buffer", withFileTypes: true });
  return dir.equals(root) ? entries.filter(({ name }) => !name.equals(DOT_GIT)) : entries;
}

/** Where Linux says file systems are mounted, as `text`, the content of `/proc/self/mountinfo`, lists them. */
export function mountPoints(text: string): string[] {
  // The fifth field, with a space, a tab, a line feed and a backslash as `\` and three octal digits.
  return text
    .split("\n")
    .flatMap((line) => line.split(" ")[4] ?? [])
    .map((path) => path.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))));
}

/** The list in `list`, as latin1, or no text where there is none: only Linux, `platform`, has one, and must be able to read it. */
function listedMounts(list: string, platform: NodeJS.Platform): string {
  try {
    return readFileSync(list, "latin1");
  } catch (error) {
    if (platform === "linux") throw new Error(`cannot read the mount points in ${list}: ${(error as Error).message}`);
    return "";
  }
}

/**
 * A directory below `real`, a path with no symbolic link in it, that Linux's list of mount points, `list`, names, or null
 * when it names none there. Throws as listedMounts does.
 */
function listedBelow(real: string, list: string, platform: NodeJS.Platform): Buffer | null {
  const inside = Buffer.from(`${real === "/" ? "" : real}/`).toString("latin1");
  const mounted = mountPoints(listedMounts(list, platform)).find((path) => path.startsWith(inside) && path !== inside);
  return mounted === undefined ? null : Buffer.from(mounted, "latin1");
}

/**
 * True when another file system, or another directory of this one, is mounted at the directory `dir` itself: mountPointIn
 * finds those below one. Throws as that does.
 */
export function isMountPoint(
  dir: string,
  list = "/proc/self/mountinfo",
  platform: NodeJS.Platform = process.platform,
): boolean {
  const real = realpathSync(dir);
  const listed = mountPoints(listedMounts(list, platform)).includes(Buffer.from(real).toString("latin1"));
  return listed || lstatSync(real).dev !== lstatSync(dirname(real)).dev;
}

/**
 * A directory below `root` that another file system, or another directory of this one, is mounted at, or null when there
 * is none: removing the files below `root` would remove that one's too. A directory on another device is one. A bind
 * mount of the same device shows only in Linux's own list, `list`. Throws when a directory cannot be read, and on Linux,
 * `platform`, when that list cannot be read: such a mount would go unseen.
 */
export function mountPointIn(
  root: string,
  list = "/proc/self/mountinfo",
  platform: NodeJS.Platform = process.platform,
): string | null {
  const real = realpathSync(root);
  const listed = listedBelow(real, list, platform);
  if (listed !== null) return listed.toString();
  const top = Buffer.from(real);
  const { dev } = lstatSync(top);
  const pending: Buffer[] = [top];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of entriesOf(dir, top)) {
      if (!entry.isDirectory()) continue;
      const below = at(dir, entry.name);
      if (lstatSync(below).dev !== dev) return below.toString();
      pending.push(below);
    }
  }
  return null;
}

/**
 * The mark beside the worktree at `root` of when the driver last left it with no step running: an empty file whose
 * change time, set by the file system that holds the worktree, is that time.
 */
export function stampPath(root: string): string {
  return `${root}.stamp`;
}

/**
 * Marks now beside the worktree at `root` as the time the driver last left it with no step running. The mark is made
 * anew, so its change time is the file system's clock now. Never throws: without a mark a resume counts the work tree as
 * touched, which only sets aside what it would remove.
 */
export function markIdle(root: string): void {
  const stamp = stampPath(root);
  const make = (): bigint => {
    rmSync(stamp, { force: true });
    writeFileSync(stamp, "", { flag: "wx", mode: 0o600 });
    return lstatSync(stamp, { bigint: true }).ctimeNs;
  };
  try {
    // A file system's clock can move in coarse ticks, and a file the run wrote just before may share the mark's time. The
    // mark is made again until that clock has moved past the first one, for at most 2 s, so that a file as new as the mark
    // is not the run's (touchedSince).
    const first = make();
    const until = Date.now() + 2000;
    while (make() === first && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  } catch {
    // No mark: the next resume sets aside what it would remove.
  }
}

/** Removes the mark beside the worktree at `root`, when there is one. Never throws. */
export function removeStamp(root: string): void {
  try {
    rmSync(stampPath(root), { force: true });
  } catch {
    // Left beside the worktree: it holds nothing.
  }
}

/**
 * The directory beside the worktree at `root` that holds the swap check's base tree while that check runs
 * (src/gate/swap.ts). Its last part is not the run's id alone, so nothing takes it for the run's worktree.
 */
export function swapPath(root: string): string {
  return `${root}.swap`;
}

/**
 * What removeSwap throws for a file system mounted at `dir`. The message has its path, for the output. The cause, which a
 * stop shows, has none: a turn can choose it.
 */
function mountedAt(dir: Buffer): Error {
  const cause = "another file system is mounted in its directory beside the worktree; the output says where";
  return new Error(`another file system is mounted at ${JSON.stringify(pathText(dir))}`, { cause });
}

/**
 * Removes the swap check's directory beside the worktree at `root`, with whatever a check that did not end, a test or a
 * turn left in it, a `.git` right in it included: nothing when there is none. A directory in it that `user`, the run's
 * user, owns and made read-only is opened first, a symbolic link is removed and never followed. Throws when it cannot be
 * removed, and before it removes anything when another file system is mounted at it or in it, whose files would go too:
 * each directory is asked about before it is opened or read, by its device and, on Linux, `platform`, by the list of mount
 * points, `list`, as mountPointIn does. Those opened until then stay opened: they are the check's own, and only wait to be
 * removed.
 */
export function removeSwap(
  root: string,
  list = "/proc/self/mountinfo",
  platform: NodeJS.Platform = process.platform,
  user: number = process.getuid?.() ?? -1,
): void {
  const dir = swapPath(root);
  const there = lstatSync(dir, { throwIfNoEntry: false });
  if (there === undefined) return;
  if (there.isDirectory()) {
    const top = Buffer.from(dir);
    // First: opening a directory changes it.
    if (isMountPoint(dir, list, platform)) throw mountedAt(top);
    const listed = listedBelow(realpathSync(dir), list, platform);
    if (listed !== null) throw mountedAt(listed);
    const isOurs = (below: Buffer): boolean => {
      if (lstatSync(below).dev !== there.dev) throw mountedAt(below);
      return true;
    };
    // For a stop, as in mountedAt.
    const cause =
      "its directory beside the worktree holds one the run's user does not own and cannot write; the output says which";
    openBelow(top, user, isOurs, cause);
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * True when anything below `root`, its own `.git` left out, was made, changed, renamed or moved there after the mark
 * `markIdle` made beside it, or at the same time: no one can set a change time back, and both times come from the clock
 * of the file system that holds them. True as well when there is no mark, or when `root` is on another file system than
 * its mark, whose clock may differ. Throws when a directory cannot be read.
 */
export function touchedSince(root: string): boolean {
  const stamp = lstatSync(stampPath(root), { bigint: true, throwIfNoEntry: false });
  if (stamp === undefined || stamp.dev !== lstatSync(root, { bigint: true }).dev) return true;
  const top = Buffer.from(root);
  const pending: Buffer[] = [top];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of entriesOf(dir, top)) {
      const path = at(dir, entry.name);
      // As new as the mark counts: in the same tick of a coarse clock it may have come after it.
      if (lstatSync(path, { bigint: true }).ctimeNs >= stamp.ctimeNs) return true;
      if (entry.isDirectory()) pending.push(path);
    }
  }
  return false;
}

/**
 * Opens for `user` the directory `top` and each one below it, as openDirectories says, and returns what it returns.
 * `enters` is asked about each one below before it is opened or read, by its path, and by that path relative to `top` as
 * latin1 text of its bytes: one it says false of is left as it is, with what it holds. `cause`, when given, is the cause of
 * the error for a directory the user does not own and cannot write and enter.
 */
function openBelow(
  top: Buffer,
  user: number,
  enters: (dir: Buffer, path: string) => boolean,
  cause?: string,
): Map<string, number> {
  const opened = new Map<string, number>();
  const open = (dir: Buffer): void => {
    const { uid, mode } = lstatSync(dir);
    if (uid === user) {
      if ((mode & 0o700) === 0o700) return;
      opened.set(dir.toString("latin1"), mode & 0o7777);
      chmodSync(dir, (mode & 0o7777) | 0o700);
      return;
    }
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
    } catch {
      const what = JSON.stringify(pathText(dir));
      const why = `cannot remove what ${what} holds: the run's user does not own it and cannot write it`;
      throw new Error(why, { cause });
    }
  };
  open(top);
  const pending: [Buffer, string][] = [[top, ""]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [dir, prefix] = next;
    for (const entry of readdirSync(dir, { encoding: "buffer", withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = `${prefix}${entry.name.toString("latin1")}`;
      const below = at(dir, entry.name);
      if (!enters(below, path)) continue;
      open(below);
      pending.push([below, `${path}/`]);
    }
  }
  return opened;
}

/**
 * Opens for the run's user, `user`, each directory below `root`, `root` itself included and its own `.git` and the paths
 * of `spared`, relative to `root`, left out, so that what it holds can be removed: a turn may have made one read-only. A
 * directory the user owns that it cannot read, write or enter is given those rights, and its mode is recorded; no
 * symbolic link is followed. Returns the mode each opened directory had, by its path as `latin1` text of its bytes.
 * Throws before it changes anything below a directory the user does not own and cannot write and enter, and when a
 * directory cannot be read; those it opened until then stay opened.
 */
export function openDirectories(
  root: string,
  spared: readonly string[],
  user: number = process.getuid?.() ?? -1,
): Map<string, number> {
  // Its own `.git`, and the spared paths.
  const skipped = new Set([".git", ...spared.map((path) => pathBytes(path).toString("latin1"))]);
  return openBelow(Buffer.from(root), user, (_, path) => !skipped.has(path));
}

/**
 * Runs `act` while each directory below `root`, `root` itself included, that `user`, the run's user, owns and can read and
 * enter but not write, can be written too, and gives each one still there its mode back. One that cannot be read stays as it
 * is, and so does what it holds: git reads nothing there either. No symbolic link is followed.
 */
export async function withReadOnlyOpened(
  root: string,
  act: () => Promise<void>,
  user: number = process.getuid?.() ?? -1,
): Promise<void> {
  const opened: [Buffer, number][] = [];
  const top = Buffer.from(root);
  const pending: Buffer[] = [top];
  try {
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      const { uid, mode } = lstatSync(dir);
      if (uid === user && (mode & 0o700) === 0o500) {
        opened.push([dir, mode & 0o7777]);
        chmodSync(dir, (mode & 0o7777) | 0o200);
      }
      let entries: Dirent<Buffer>[] = [];
      try {
        entries = entriesOf(dir, top);
      } catch {
        // git cannot read it either.
      }
      for (const entry of entries) if (entry.isDirectory()) pending.push(at(dir, entry.name));
    }
    await act();
  } finally {
    for (const [dir, mode] of opened.reverse()) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true) chmodSync(dir, mode);
    }
  }
}

/**
 * Puts back the modes `opened` recorded for the directory `from` and those below it, now moved to `to`, deepest first:
 * a directory set aside keeps the mode it had.
 */
function restoreModes(opened: ReadonlyMap<string, number>, from: Buffer, to: Buffer): void {
  const key = from.toString("latin1");
  const moved = [...opened].filter(([path]) => path === key || path.startsWith(`${key}/`));
  moved.sort(([a], [b]) => b.length - a.length);
  for (const [path, mode] of moved) {
    chmodSync(Buffer.concat([to, Buffer.from(path.slice(key.length), "latin1")]), mode);
  }
}

/** Makes the next free directory `<root>.left-<n>` beside `root`, on its file system, and returns its path. */
function makeAside(root: string): string {
  for (let n = 1; ; n += 1) {
    const aside = `${root}.left-${n}`;
    try {
      mkdirSync(aside, { mode: 0o700 });
      return aside;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** The directories `makeAside` made beside `root`, which no command removes: they may hold a person's files. */
export function asidesOf(root: string): string[] {
  const prefix = `${basename(root)}.left-`;
  let names: string[];
  try {
    names = readdirSync(dirname(root));
  } catch {
    return [];
  }
  const numbers = names.flatMap((name) => (name.startsWith(prefix) ? [Number(name.slice(prefix.length))] : []));
  return numbers
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => a - b)
    .map((n) => `${root}.left-${n}`)
    .filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true);
}

/** `path`, latin1 text of its bytes, as a file system that ignores letter case and Unicode's normal forms compares it. */
const foldedName = (path: string): string =>
  Buffer.from(path, "latin1").toString("utf8").normalize("NFC").toLowerCase();

/** The directories above each of `paths`, relative paths, as they are. */
function directoriesOf(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const dir = path.slice(0, end);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  return dirs;
}

/**
 * Removes everything below `root` but its own `.git` and the paths of `keep`, relative to `root`, with the directories
 * that hold them. With `committed`, the paths of the files the checked-out commit holds, which the caller knows to be as
 * the commit holds them, only those are removed: any other entry is moved, at its path, to a directory that `makeAside`
 * makes, whose path is returned, and a directory moved there gets back the mode `opened`, from `openDirectories`, recorded
 * for it and those below it. Null when nothing was moved. A symbolic link goes, and what it names stays. Throws at the
 * first entry that cannot go.
 */
export function emptyWorkTree(
  root: string,
  keep: readonly string[],
  committed: readonly Buffer[] | null,
  opened: ReadonlyMap<string, number> = new Map(),
): string | null {
  const kept = new Set(keep.map((path) => pathBytes(path).toString("latin1")));
  const held = new Set((committed ?? []).map((path) => path.toString("latin1")));
  const entered = directoriesOf([...kept, ...held]);
  const top = Buffer.from(root);
  let aside: string | null = null;
  // The names of the commit by how a file system that takes two names for one reads them, made when one is not found.
  let folded: Map<string, string[]> | undefined;
  /** The name the commit holds what is at `path` under: its own, or one the file system takes for it (CORE-1372). */
  const nameOf = (path: string, from: Buffer): string => {
    if (committed === null || held.has(path) || entered.has(path)) return path;
    folded ??= Map.groupBy([...held, ...entered], foldedName);
    const { dev, ino } = lstatSync(from);
    const isHere = (name: string): boolean => {
      const other = lstatSync(at(top, Buffer.from(name, "latin1")), { throwIfNoEntry: false });
      return other?.ino === ino && other.dev === dev;
    };
    return folded.get(foldedName(path))?.find(isHere) ?? path;
  };
  const empty = (dir: Buffer, prefix: string): void => {
    for (const entry of entriesOf(dir, top)) {
      const from = at(dir, entry.name);
      const path = nameOf(`${prefix}${entry.name.toString("latin1")}`, from);
      if (kept.has(path)) continue;
      if (entry.isDirectory() && entered.has(path)) {
        empty(from, `${path}/`);
      } else if (committed === null || (entry.isDirectory() ? readdirSync(from).length === 0 : held.has(path))) {
        rmSync(from, { recursive: true, force: true });
      } else {
        aside ??= makeAside(root);
        mkdirSync(Buffer.concat([Buffer.from(`${aside}/`), Buffer.from(prefix, "latin1")]), { recursive: true });
        const to = Buffer.concat([Buffer.from(`${aside}/`), Buffer.from(path, "latin1")]);
        renameSync(from, to);
        if (entry.isDirectory()) restoreModes(opened, from, to);
      }
    }
  };
  empty(top, "");
  return aside;
}
