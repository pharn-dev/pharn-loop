// Which files of an index a turn renamed on disk in letter case or Unicode form alone (CORE-1601), decided from the names
// alone. src/git.ts reads those, from the index, the commits and the disk.
import { foldedPath } from "./letter-case.js";

/** A regular file as an index holds it: its path as pathText (git.ts) gives it, its mode and its id. */
export interface IndexEntry {
  path: string;
  mode: string;
  id: string;
}

/** A file of an index and its name on disk, `to`, which is another in letter case or Unicode form alone. */
export interface Renamed extends IndexEntry {
  to: string;
}

/** The files of an index, as namedOtherwise (git.ts) reads them: `files` with their name on disk, the others, and the submodules. */
export interface NamedOtherwise {
  files: Renamed[];
  others: IndexEntry[];
  submodules: string[];
}

/**
 * The files of an index that take the name they have on disk, `to`, as `git mv` would give it: a turn renamed them there in
 * letter case or Unicode form alone, and `git add` keeps the old name where the file system finds the file by both
 * (CORE-1601). `named` is what namedOtherwise gives, `held` the names that the commit the turn's is made on holds, and those
 * of the commit the turn started from. `isOneFile` says whether the disk finds by `path` the entry it lists as `listed`.
 *
 * Not one whose name on disk the turn did not give it. One that was there just before the turn, a file's or a directory's
 * above it, is of a setup command or a person (`known`), and stays as the index has it. One that `held` holds, or a
 * directory of it, is what the last checkout wrote: `git mv` or the turn's own index renamed the file since, or the commit
 * holds a pair such as `Lib/a.js` and `lib/b.js`, of which a checkout makes one directory, by one of the two names.
 *
 * A directory is renamed whole, with the files in it that git both tracks and ignores, which UNLISTED (git.ts) leaves out,
 * or, with a submodule in it, whose path `.gitmodules` names, not at all: in two directories, its files would not find each
 * other on Linux.
 */
export function renamesOnDisk(
  { files, others, submodules }: NamedOtherwise,
  held: ReadonlySet<string>,
  known: ReadonlySet<string>,
  isOneFile: (path: string, listed: string) => boolean,
): Renamed[] {
  if (files.length === 0) return [];
  const dirs = new Map<string, string>();
  // By the directory in any letter case: the turn can have renamed that one.
  const place = (names: readonly string[]): string => `${foldedPath(names.slice(0, -1).join("/"))}/${names.at(-1)}`;
  const wereThere = new Set<string>();
  for (const path of known) {
    const names = path.split("/");
    for (let end = names.length; end > 0; end--) wereThere.add(place(names.slice(0, end)));
  }
  const renamed = files.flatMap((file) => {
    const [was, is] = [file.path.split("/"), file.to.split("/")];
    const now = [...was];
    const places: [string, string][] = [];
    for (const [at, name] of is.entries()) {
      const upTo = (names: readonly string[]): string => names.slice(0, at + 1).join("/");
      if (name !== was[at]) {
        if (held.has(upTo(is))) return [];
        if (!wereThere.has(place(is.slice(0, at + 1)))) {
          now[at] = name;
          if (held.has(upTo(now)) || submodules.some((submodule) => submodule.startsWith(`${upTo(was)}/`))) return [];
        }
      }
      if (at < is.length - 1 && upTo(was) !== upTo(now)) places.push([upTo(was), upTo(now)]);
    }
    const to = now.join("/");
    if (to === file.path) return [];
    for (const [from, dir] of places) dirs.set(from, dir);
    return [{ ...file, to }];
  });
  if (dirs.size > 0) {
    for (const file of others) {
      let end = file.path.lastIndexOf("/");
      while (end > 0 && !dirs.has(file.path.slice(0, end))) end = file.path.lastIndexOf("/", end - 1);
      const dir = end > 0 ? dirs.get(file.path.slice(0, end)) : undefined;
      const to = `${dir}${file.path.slice(end)}`;
      if (dir !== undefined && isOneFile(file.path, to)) renamed.push({ ...file, to });
    }
  }
  return renamed;
}
