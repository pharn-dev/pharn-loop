import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathText, worktreeEnv } from "../git.js";
import { nulFields, readGit } from "./git-read.js";
import { sourceLanguage } from "./stale-coverage.js";

// Whether git showed pharn-guard the text of what the run changed (CORE-1273). pharn-guard reads the change from one
// `git diff`, which prints no line of a file git takes for binary: one an attribute marks `-diff` or `binary`, in a
// `.gitattributes`, in `.git/info/attributes` or in the file `core.attributesFile` names, one a setting such as
// `diff.default.binary` or `core.bigFileThreshold` makes binary, or one that holds a NUL byte. An agent turn can write
// each of these. pharn-guard 0.16.0 fails on most such files, but it only warns about an added test file, and says
// nothing of an added source file the coverage report does not name, nor, without a coverage threshold, more than a
// warning about any source file: a `.only`, an assertion that compares a value with itself or a coverage-ignore comment
// there passed. So its pass counts only when no file is hidden from it that the base commit does not hide itself.

/**
 * The JavaScript, TypeScript and Python files the run's commits change, from `base` to HEAD in the work tree at `cwd`,
 * whose text git does not show in `env`, pharn-guard's environment, though no `.gitattributes` of the base commit marks
 * them: those are the files whose text pharn-guard judges. A deleted file is left out: pharn-guard judges a deleted test
 * by its path. So is one the run only renamed or gave another mode, for which git has no line to show, marked or not.
 * Sorted, each path as pathText gives it. Throws, with git's message, when git cannot say.
 */
export function hiddenFiles(request: { env: NodeJS.ProcessEnv; cwd: string; base: string }): string[] {
  const { cwd, base } = request;
  const env = worktreeEnv(request.env);
  const range = `${base}...HEAD`;
  const shown = ["--no-ext-diff", "--find-renames", "--diff-filter=d"];
  // Each change is `<added>\t<removed>\t<path>`, both counts `-` for a file git takes for binary. A renamed file has no
  // path there: its old and its new path follow, each a field of its own.
  const fields = nulFields(readGit(cwd, env, ["diff", "--numstat", "-z", ...shown, range]));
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
  const same = sameText(readGit(cwd, env, ["diff", "--raw", "-z", "--no-abbrev", ...shown, range]));
  const marked = markedAt(base, cwd, env, hidden);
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
 * it. git reads them from an index of that commit, in an empty repository that shares only the objects of the one at
 * `cwd`: no file of the work tree, of the shared git directory or of the user's configuration is read.
 */
function markedAt(base: string, cwd: string, env: NodeJS.ProcessEnv, paths: readonly Buffer[]): Set<string> {
  // Two lines: the format of the objects' ids, then the directory that holds them.
  const asked = ["rev-parse", "--show-object-format", "--path-format=absolute", "--git-path", "objects"];
  const said = readGit(cwd, env, asked).toString();
  const format = said.slice(0, said.indexOf("\n"));
  const objects = said.slice(format.length + 1).replace(/\n$/, "");
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-attributes-"));
  try {
    const alone: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_"))),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.attributesFile",
      GIT_CONFIG_VALUE_0: devNull,
    };
    readGit(dir, alone, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, dir]);
    const reading = { ...alone, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: objects };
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
