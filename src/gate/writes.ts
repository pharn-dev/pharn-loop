import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import type { FileStats } from "../driver/ports.js";
import type { Git } from "../git.js";
import { reportInside } from "./pharn-guard.js";

// Which files a gate command wrote, even when it put their bytes back before it exited (CORE-1265). The `changedFiles`
// port compares what the files hold before and after the command, and a test that rewrites the code under test, loads
// it and writes the committed bytes back leaves the same bytes. So the stat of each file git does not ignore is taken
// just before the command and compared once it has exited: device, inode, mode, size, and the modification and change
// times as finely as the filesystem records them. A command can put the bytes and the modification time back
// (`utimensat`, `touch -r`), not the change time: the kernel sets it to the current time on every change of the inode,
// and only root or a changed system clock can set it back.
//
// Not git's index: `git diff-files` against a refreshed copy of it compares whole seconds where git is built without
// nanosecond times, as Apple's git is, and an entry changed in the second the index was written is settled by its bytes,
// which are the same. In the loop that is the usual timing: the agent's turn writes a file, and the gate command starts
// within the second. `lstat` gives what the filesystem records, everywhere.
//
// Not seen: a directory moved away and back (its files keep their inodes and times), code substituted in memory, a
// write in the same tick of a coarse clock as the file's last change (whole seconds on HFS+, FAT, or ext4 with 128-byte
// inodes), mounts, forged times, a process left running that writes and puts back between two commands, and files git
// ignores. docs/LIMITS.md lists them.

/**
 * The paths, relative to `root` and with `/`, that name the reports at `paths`: each as written, normalized, and, when
 * its directory is inside `root` through a symbolic link, its real path too.
 */
export function reportPaths(root: string, paths: readonly string[]): Set<string> {
  const reports = new Set(paths.map((path) => posix.normalize(path)));
  const realRoot = realpathSync(root);
  for (const path of paths) {
    const real = reportInside(root, path);
    if (real !== null) reports.add(relative(realRoot, real).split(sep).join(posix.sep));
  }
  return reports;
}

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

/** The bytes of the path of the file at `path`, the bytes git named it by, in the work tree at `root`. */
function under(root: string, path: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${root}${sep}`), path]);
}

/**
 * The stat of each file git does not ignore in the work tree at `root`, as the `fileStats` port says: its files and
 * those of its checked-out submodules, by the bytes of their path from the root, but the file at exactly a path of
 * `except`, the reports, as `changedFiles` leaves them out. A directory is not taken. Each file is read by the bytes git
 * names it by, so a name that is not UTF-8 is read too. Throws when git cannot list the files, or a file cannot be read
 * for another reason than that it is not there.
 */
export function fileStats(git: Pick<Git, "files">, request: { root: string; except: readonly string[] }): FileStats {
  const { root, except } = request;
  const reports = reportPaths(root, except);
  // A Map, not an object: a path may be `__proto__`. Keyed by the path's bytes, one character per byte: two names that
  // are not UTF-8 may decode to the same text.
  const stats = new Map<string, string>();
  for (const path of git.files(root)) {
    // The reports are text, as the run names them.
    if (reports.has(path.toString("utf8"))) continue;
    const stat = lstatOf(under(root, path));
    if (stat?.isDirectory() !== true) stats.set(path.toString("latin1"), keyOf(stat));
  }
  return stats;
}

/**
 * The paths of `before`, which `fileStats` took for the work tree at `root`, whose stat is not the same now: the files
 * the command wrote, removed or replaced, whatever they hold now. A path `named` already names is left out, and so is
 * every path under an entry of it that ends with `/`, a submodule: `named` is what `changedFiles` returned, as text, so
 * each path is compared with it decoded as UTF-8. Each path is named decoded so, and sorted by its bytes, as git sorts
 * the paths it names. No git process runs.
 */
export function writtenFiles(request: { root: string; before: FileStats; named: readonly string[] }): string[] {
  const { root, before, named } = request;
  const files = new Set(named.filter((entry) => !entry.endsWith("/")));
  const directories = named.filter((entry) => entry.endsWith("/"));
  const written: Buffer[] = [];
  for (const [key, stat] of before) {
    const bytes = Buffer.from(key, "latin1");
    const path = bytes.toString("utf8");
    if (files.has(path) || directories.some((directory) => path.startsWith(directory))) continue;
    if (keyOf(lstatOf(under(root, bytes))) !== stat) written.push(bytes);
  }
  return written.sort(Buffer.compare).map((bytes) => bytes.toString("utf8"));
}
