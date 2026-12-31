// Which files a turn renamed on disk in letter case alone, decided from names: here on every system. The runs of a real git
// that these mirror are in test/fixtures/git-run.test.ts ("..., CORE-1601"), and most of what they show needs a disk that
// takes two such names for one file, as macOS's does and Linux's does not.
import { expect, test } from "vitest";
import { type IndexEntry, renamesOnDisk } from "../../src/disk-names.js";

const entry = (path: string): IndexEntry => ({ path, mode: "100644", id: `id of ${path}` });

/** What `git ls-tree -r -t` names of a commit that holds `paths`: them, and each directory above them. */
function tree(...paths: string[]): Set<string> {
  return new Set(paths.flatMap((path) => path.split("/").map((_, at, names) => names.slice(0, at + 1).join("/"))));
}

interface Names {
  /** The files of the index that the disk has by another name, each with that name. */
  files: Record<string, string>;
  /** The other files of the index. */
  others?: string[];
  submodules?: string[];
  /** The commits the turn's is made on: they hold these files. */
  held: string[];
  /** The files that were on disk under names the index does not hold, just before the turn. */
  known?: string[];
  /** The files of `others` that the disk finds by both names, by the new one. */
  disk?: string[];
}

/** Each file that is renamed, with its new name. */
function renames({ files, others = [], submodules = [], held, known = [], disk = [] }: Names): Record<string, string> {
  const named = Object.entries(files).map(([path, to]) => ({ ...entry(path), to }));
  const isOneFile = (path: string, listed: string): boolean =>
    disk.includes(listed) && path.toLowerCase() === listed.toLowerCase();
  const found = renamesOnDisk(
    { files: named, others: others.map(entry), submodules },
    tree(...held),
    new Set(known),
    isOneFile,
  );
  // Each keeps the mode and the id the index has for it.
  expect(found).toEqual(found.map(({ path, to }) => ({ ...entry(path), to })));
  const pairs = found.map(({ path, to }): [string, string] => [path, to]);
  expect(new Set(pairs.map(([path]) => path)).size).toBe(pairs.length);
  return Object.fromEntries(pairs);
}

// "a file and a directory renamed on disk are in the commit by their new names"
test("a file and a directory renamed in letter case alone take their new names", () => {
  const files = { "src/Dir/a.js": "src/dir/a.js", "src/impl.js": "src/Impl.js" };
  expect(renames({ files, held: Object.keys(files) })).toEqual(files);
});

// "so is one beside a file that git tracks and ignores, and neither is taken for the other": where the disk tells the two
// names apart, no file of the index has another name there.
test("no file is renamed when the disk has each by the name of the index", () => {
  const others = ["src/Dir/a.js", "src/impl.js"];
  expect(renames({ files: {}, others, held: others, disk: ["src/dir/a.js", "src/Impl.js"] })).toEqual({});
});

// "a directory renamed on disk is whole in the commit, with a file in it that git tracks and ignores"
test("a directory takes along the files in it that git tracks and ignores, at any depth, and no other file", () => {
  const files = { "src/Dir/a.js": "src/dir/a.js" };
  const others = ["gen.json", "src/Dir/gen.json", "src/Dir/sub/gen.json", "src/Dirs/gen.json", "src/impl.js"];
  const disk = ["src/dir/gen.json", "src/dir/sub/gen.json"];
  expect(renames({ files, others, held: ["src/Dir/a.js", ...others], disk })).toEqual({
    ...files,
    "src/Dir/gen.json": "src/dir/gen.json",
    "src/Dir/sub/gen.json": "src/dir/sub/gen.json",
  });
});

// The same, played on macOS with src/Dir/gen.json deleted by the turn: the commit holds src/dir/a.js and not that file.
test("a file that the disk does not have in the renamed directory is not taken along", () => {
  const files = { "src/Dir/a.js": "src/dir/a.js" };
  const others = ["src/Dir/gen.json"];
  expect(renames({ files, others, held: ["src/Dir/a.js", ...others], disk: [] })).toEqual(files);
});

// "a file renamed on disk before the turn, as a setup command can, keeps its name in the commit where the two are one"
test("a file whose name was there before the turn keeps the one of the index, beside a directory the turn renamed", () => {
  const files = { "src/Dir/a.js": "src/dir/a.js", "src/impl.js": "src/Impl.js" };
  expect(renames({ files, held: Object.keys(files), known: ["src/Impl.js"] })).toEqual({
    "src/Dir/a.js": "src/dir/a.js",
  });
});

// "a file that a turn renames in a directory renamed before it stays beside the others of that one"
test("a file the turn renamed in a directory renamed before it stays in the directory of the index", () => {
  const files = { "src/Dir/a.js": "src/dir/A.js", "src/Dir/b.js": "src/dir/b.js" };
  const others = ["src/Dir/gen.json"];
  const known = ["src/dir/a.js", "src/dir/b.js"];
  const held = [...Object.keys(files), ...others];
  expect(renames({ files, others, held, known, disk: ["src/dir/gen.json"] })).toEqual({
    "src/Dir/a.js": "src/Dir/A.js",
  });
});

// Its counterpart, played on macOS: a setup command renames src/Dir/a.js to src/Dir/A.js, and the turn src/Dir to src/dir.
// The commit holds src/dir/a.js.
test("a file renamed before the turn keeps its name in a directory the turn renamed", () => {
  const files = { "src/Dir/a.js": "src/dir/A.js" };
  expect(renames({ files, held: Object.keys(files), known: ["src/Dir/A.js"] })).toEqual({
    "src/Dir/a.js": "src/dir/a.js",
  });
});

test.each<[string, Names]>([
  // "a pair of directories the base holds stays, and so does what a turn edits there"
  [
    "of a pair of directories that a checkout makes one",
    { files: { "src/dir/b.js": "src/Dir/b.js" }, others: ["src/Dir/a.js"], held: ["src/Dir/a.js", "src/dir/b.js"] },
  ],
  // Played on macOS: the turn renames src/Dir/b.js to src/Dir/B.js there, and the commit holds src/dir/b.js. docs/LIMITS.md
  // says so: what is in such a pair keeps its name until `git mv` renames it.
  [
    "of a pair, which was there before the turn too, for a file the turn renamed in it",
    {
      files: { "src/dir/b.js": "src/Dir/B.js" },
      others: ["src/Dir/a.js"],
      held: ["src/Dir/a.js", "src/dir/b.js"],
      known: ["src/Dir/b.js"],
    },
  ],
  // "a pair that a turn makes one directory with git mv is so in the commit"
  [
    "of a directory that git mv has left on disk under its old name",
    {
      files: { "src/dir/a.js": "src/Dir/a.js", "src/dir/b.js": "src/Dir/b.js" },
      held: ["src/Dir/a.js", "src/dir/b.js"],
    },
  ],
  // "a file that a turn renames in the index alone is renamed in the commit"
  ["of a file renamed in the index alone", { files: { "src/Impl.js": "src/impl.js" }, held: ["src/impl.js"] }],
])("a name that the last checkout wrote is no rename: that %s", (_, names) => {
  expect(renames(names)).toEqual({});
});

// The pair again, played on macOS: a setup command renames src to SRC, and the turn SRC/Dir to SRC/dir. The commit holds
// the pair as it was.
test("nor is one that the commit holds in the directory of the index, when that was renamed before the turn", () => {
  const files = { "src/Dir/a.js": "SRC/dir/a.js", "src/dir/b.js": "SRC/dir/b.js" };
  expect(renames({ files, held: Object.keys(files), known: ["SRC/Dir/a.js", "SRC/Dir/b.js"] })).toEqual({});
});

// "a directory with a submodule in it keeps its name in the commit where the two are one"
test("a directory with a submodule in it is not renamed, nor any file in it", () => {
  const files = { "src/Dir/a.js": "src/dir/a.js" };
  const others = ["src/Dir/gen.json"];
  const submodules = ["src/Dir/lib"];
  const held = ["src/Dir/a.js", ...others, ...submodules];
  expect(renames({ files, others, submodules, held, disk: ["src/dir/gen.json"] })).toEqual({});
});

// Played on macOS with that submodule: the commit holds src/Dir/A.js and src/Dir/lib.
test("a file renamed beside a submodule takes its new name", () => {
  const files = { "src/Dir/a.js": "src/Dir/A.js" };
  expect(renames({ files, submodules: ["src/Dir/lib"], held: ["src/Dir/a.js", "src/Dir/lib"] })).toEqual(files);
});

// Both played on macOS, at a commit that holds the pair: it then holds src/DIR/a.js and src/DIR/b.js, and src/IMPL.js alone.
test.each([
  ["directories", { "src/Dir/a.js": "src/DIR/a.js", "src/dir/b.js": "src/DIR/b.js" }],
  ["files", { "src/Impl.js": "src/IMPL.js", "src/impl.js": "src/IMPL.js" }],
])("a pair of %s that the disk has as one takes the one name the turn gave that", (_, files) => {
  expect(renames({ files, held: Object.keys(files) })).toEqual(files);
});
