import { type BigIntStats, lstatSync } from "node:fs";
import { join, posix } from "node:path";
import type { FileStats } from "../driver/ports.js";
import { type Git, pathBytes } from "../git.js";

// Which files a gate command wrote, even when it put their bytes back before it exited (CORE-1265). The `changedFiles`
// port compares what the files hold before and after the command, and a test that rewrites the code under test, loads
// it and writes the committed bytes back leaves the same bytes. So the stat of each file git does not ignore is taken
// just before the command and compared once it has exited: device, inode, mode, size, and the modification and change
// times as finely as the filesystem records them. A command can put the bytes and the modification time back
// (`utimensat`, `touch -r`), not the change time: the kernel sets it to the current time on every change of the inode,
// and only root or a changed system clock can set it back.
//
// The coverage and JUnit reports the run names are taken like any other file: git must ignore them, and the tests may
// have loaded code from one it does not ignore that the gate command wrote (CORE-1279). The driver takes the stats before
// it removes the reports: once removed, git lists only a report it tracks.
//
// Not git's index: `git diff-files` against a refreshed copy of it compares whole seconds where git is built without
// nanosecond times, as Apple's git is, and an entry changed in the second the index was written is settled by its bytes,
// which are the same. In the loop that is the usual timing: the agent's turn writes a file, and the gate command starts
// within the second. `lstat` gives what the filesystem records, everywhere.
//
// A directory moved away and back leaves its files' inodes and times as they were, so the times of each directory above
// those files, the root of the work tree included, are taken as well (CORE-1271). The kernel sets a directory's
// modification time and its change time to one value when an entry is made or removed in it, and its change time alone
// when the directory itself is renamed, which makes and removes an entry in the directory above it, or when its mode,
// owner, extended attributes or times are set, which does not. So a directory is named only when its change time moved,
// is not its modification time, and the directory above it changed: a cache, a report or a temporary file made or
// removed next to the code, or a `chmod`, names nothing (measurements/gate-directory-times.md).
//
// Not seen: a directory moved away and back in which the command made or removed an entry after the move, or in the
// same tick, or whose times `touch` then set on Linux, or one above the work tree, all of which the gate's sandbox
// refuses to move unless the base turns it off (src/gate/sandbox.ts, CORE-1352); code substituted in memory, a write
// in the same tick of a coarse clock as the file's last change (whole seconds on HFS+, FAT, or ext4 with 128-byte
// inodes), mounts, forged times, a process left running that writes and puts back between two commands, and files git
// ignores. docs/LIMITS.md lists them.

/** What `lstat` says of the file at `path`, or null when nothing is there. Throws when it cannot be read otherwise. */
function lstatOf(path: Buffer): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** `stat` as one text, compared as it is: "absent" when nothing is there. */
function keyOf(stat: BigIntStats | null): string {
  if (stat === null) return "absent";
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** The directory above the work tree, as a key of the stats: held against the root's times, never named. */
const ABOVE_ROOT = "../";

/**
 * The directories of the work tree that `stats`, which fileStats took, names: each by its path from the root and a `/`,
 * `./` for the root itself. The one above the root is left out. The gate's sandbox pins them (CORE-1352).
 */
export function directoriesOf(stats: FileStats): string[] {
  return [...stats.keys()].filter((path) => path.endsWith("/") && path !== ABOVE_ROOT);
}

/**
 * The modification and change times of the directory `path` of `root`, which ends with `/`, as `<one>:<other>`: "absent"
 * when none is there.
 */
function timesOf(root: string, path: string): string {
  const stat = lstatOf(pathBytes(join(root, path)));
  return stat?.isDirectory() === true ? `${stat.mtimeNs}:${stat.ctimeNs}` : "absent";
}

/**
 * True when `directory`, a path from `root` that ends with `/`, was renamed away and back since `before` was taken, and
 * no entry was made or removed in it after: its change time moved, its modification time is another, and the directory
 * above it changed. One that is gone, or was not there, is not: its files are named.
 */
function moved(root: string, directory: string, before: FileStats): boolean {
  const was = before.get(directory) ?? "absent";
  const now = timesOf(root, directory);
  if (now === was || now === "absent" || was === "absent") return false;
  const [modified, changed] = now.split(":");
  // An entry made or removed sets both to one value: the last change of the directory was no change of its own.
  if (modified === changed) return false;
  const above = directory === "./" ? ABOVE_ROOT : `${posix.dirname(directory)}/`;
  return timesOf(root, above) !== before.get(above);
}

/**
 * The stat of each file git does not ignore in the work tree at `root`, as the `fileStats` port says: its files and
 * those of its checked-out submodules, by their path from the root as `Git.files` gives it, and the times of each
 * directory above one, by its path and a `/`: `./` is the root, and `../` the one above it. Each is read by the bytes
 * git names it by (pathBytes), so a name that is not UTF-8 is read too. Throws when git cannot list the files, or one
 * cannot be read for another reason than that it is not there. With `taken`, what this returned just before the driver
 * removed the reports, each file keeps the stat it had then and only the directories' times are read again: the removal
 * set those of each directory that held a report, and the command did not. Then no git process runs.
 */
export function fileStats(git: Pick<Git, "files">, request: { root: string; taken?: FileStats }): FileStats {
  const { root, taken } = request;
  if (taken !== undefined) {
    return new Map([...taken].map(([path, stat]) => [path, path.endsWith("/") ? timesOf(root, path) : stat]));
  }
  // A Map, not an object: a path may be `__proto__`.
  const stats = new Map<string, string>([[ABOVE_ROOT, timesOf(root, ABOVE_ROOT)]]);
  for (const path of git.files(root)) {
    const stat = lstatOf(pathBytes(join(root, path)));
    if (stat?.isDirectory() !== true) stats.set(path, keyOf(stat));
    // Up to the first directory already taken: those above it are taken too.
    for (let up = posix.dirname(path); !stats.has(`${up}/`); up = posix.dirname(up)) {
      stats.set(`${up}/`, timesOf(root, `${up}/`));
      if (up === ".") break;
    }
  }
  return stats;
}

/**
 * The paths of `before`, which `fileStats` took for the work tree at `root`, whose stat is not the same now: the files
 * the command wrote, removed or replaced, whatever they hold now, and the directories it moved away and back, each with
 * a `/` at its end. A path `named` already names is left out, and so is every path under an entry of it that ends with
 * `/`, a submodule: `named` is what `changedFiles` returned, and both give a path as pathText does. Sorted by their
 * bytes, as git sorts the paths it names. No git process runs.
 */
export function writtenFiles(request: { root: string; before: FileStats; named: readonly string[] }): string[] {
  const { root, before, named } = request;
  const files = new Set(named.filter((entry) => !entry.endsWith("/")));
  const directories = named.filter((entry) => entry.endsWith("/"));
  const written: { path: string; bytes: Buffer }[] = [];
  for (const [path, stat] of before) {
    if (path === ABOVE_ROOT || files.has(path) || directories.some((directory) => path.startsWith(directory))) continue;
    const wrote = path.endsWith("/") ? moved(root, path, before) : keyOf(lstatOf(pathBytes(join(root, path)))) !== stat;
    if (wrote) written.push({ path, bytes: pathBytes(path) });
  }
  return written.sort((a, b) => Buffer.compare(a.bytes, b.bytes)).map(({ path }) => path);
}
