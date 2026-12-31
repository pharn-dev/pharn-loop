import { join } from "node:path";
import { pathText } from "../git.js";
import type { GitDir } from "./git-dir.js";
import { nulFields, readGit } from "./git-read.js";
import { sourceLanguage } from "./stale-coverage.js";

// Whether git showed pharn-guard the text of what the run changed (CORE-1273). pharn-guard reads the change from one
// `git diff`, which prints no line of a file git takes for binary: one a `.gitattributes` marks `-diff` or `binary`, or
// one that holds a NUL byte. An agent turn can write either; no setting and no other attributes file is read here
// (git-dir.ts). pharn-guard 0.19.0 fails on most such files, or reads them from their commit, but says nothing of hidden
// characters in a source file with a NUL byte near its start that the base marks `linguist-vendored` (CORE-1949). With a
// git older than 2.41 it reads the work tree's `.gitattributes`, as this does. So its pass counts only when no file is
// hidden from it that the base commit does not hide itself: also a clean source file the run marks, which 0.19.0 has read.

/**
 * The JavaScript, TypeScript and Python files the run's commits change, from `base` to HEAD in the work tree at `cwd`,
 * whose text git does not show through `git`, the git directory pharn-guard reads, though no `.gitattributes` of the
 * base commit marks them: those are the files whose text pharn-guard judges. A deleted file is left out: pharn-guard
 * judges a deleted test by its path. So is one the run only renamed or gave another mode, for which git has no line to
 * show, marked or not. Sorted, each path as pathText gives it. Throws, with git's message, when git cannot say.
 */
export function hiddenFiles(request: { git: GitDir; cwd: string; base: string }): string[] {
  const { git, cwd, base } = request;
  const range = `${base}...HEAD`;
  const shown = ["--no-ext-diff", "--find-renames", "--diff-filter=d"];
  // Each change is `<added>\t<removed>\t<path>`, both counts `-` for a file git takes for binary. A renamed file has no
  // path there: its old and its new path follow, each a field of its own.
  const fields = nulFields(readGit(cwd, git.env, ["diff", "--numstat", "-z", ...shown, range]));
  const hidden: Buffer[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? Buffer.alloc(0);
    let path = field.subarray(field.indexOf("\t", field.indexOf("\t") + 1) + 1);
    if (path.length === 0) {
      i += 2;
      path = fields[i] ?? path;
    }
    if (field.indexOf("-\t-\t") === 0 && sourceLanguage(pathText(path)) !== null) hidden.push(path);
  }
  if (hidden.length === 0) return [];
  const same = sameText(readGit(cwd, git.env, ["diff", "--raw", "-z", "--no-abbrev", ...shown, range]));
  const marked = markedAt(base, git, hidden);
  return hidden
    .map(pathText)
    .filter((path) => !same.has(path) && !marked.has(path))
    .sort();
}

/**
 * The paths of the raw diff `listing` whose old and new side are one blob: `--numstat` counts those as binary too. Not a
 * file that became a symbolic link, or the other way round (`T`): git shows that as a file deleted and one added.
 */
function sameText(listing: Buffer): Set<string> {
  // Each change is `:<old mode> <new mode> <old id> <new id> <status>`, then its path, and a rename's new path.
  const fields = nulFields(listing);
  const same = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , from, to, status] = String(fields[i]).split(" ");
    if (status?.startsWith("R")) i++;
    const path = fields[i + 1];
    if (path !== undefined && from === to && status !== "T") same.add(pathText(path));
  }
  return same;
}

/**
 * Those of `paths` that the `.gitattributes` files the commit `base` records mark `-diff`, or `binary`, which stands for
 * it. git reads them from an index of that commit, kept in the check's git directory, which holds no attributes itself:
 * no file of the work tree is read.
 */
function markedAt(base: string, { env, dir }: GitDir, paths: readonly Buffer[]): Set<string> {
  const reading = { ...env, GIT_INDEX_FILE: join(dir, "base-index") };
  readGit(dir, reading, ["read-tree", base]);
  const input = Buffer.concat(paths.flatMap((path) => [path, Buffer.from("\0")]));
  // Three fields for each path: the path, `diff`, and its value, `unset` for `-diff`.
  const answer = nulFields(readGit(dir, reading, ["check-attr", "--cached", "-z", "--stdin", "diff"], input));
  const marked = new Set<string>();
  for (let i = 0; i + 2 < answer.length; i += 3) {
    const [path, , value] = answer.slice(i, i + 3);
    if (path !== undefined && value?.toString() === "unset") marked.add(pathText(path));
  }
  return marked;
}
