import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";
import type { Ports } from "../driver/ports.js";
import type { Conversions, GateWatch } from "../driver/state.js";
import {
  byteText,
  type Git,
  LackedObjectError,
  pathBytes,
  pathText,
  ReadTimeLimitError,
  startablePath,
  type TreeFiles,
  UnreadableObjectError,
} from "../git.js";
import { foldedPath, unicodePath } from "../letter-case.js";
import { escapeControlCharacters, shown } from "../text.js";
import { foldsLetterCase, programsFoldLetterCase } from "../worktree-path.js";
import { BOM, parseManifest, repeatedKeys } from "./discover.js";

// What a run may not change of how its gate runs, and how a change is found. The gate runs the base commit's text of
// its commands, but a command can call a package script by name (`npm run test:unit`) or read a file (a test runner's
// config), and those come from the work tree, which the agent edits. After every step but the check the driver asks
// the port this module builds what differs from the base; any difference stops the run.
//
// What is compared, with a fixed depth and no model:
// - the watched package scripts: their exact text in the root package.json, a script that is absent counting as a
//   value. They are the discovered scripts and the scripts a gate command or the setup command names, then every
//   script one of those names, and so on, each with its `pre` and `post` scripts. A name is a word of a command's text
//   (split at blanks, quotes, `=` and the shell's operators), the part of a word after a runner's prefix
//   (RUNNER_PREFIXES), or every script a word with `*` matches, `*` matching any characters; only names the base's
//   package.json defines are followed. A package manager's command that runs scripts no command names, `npm test` or
//   `npm install` and its `prepare`, names them too (IMPLIED_SCRIPTS), whether the base defines them or not, since
//   adding one changes what the command runs.
// - the install scripts of every other package.json in the repository, its name's case ignored, when the watched
//   scripts hold an install's (INSTALL_LIFECYCLE), with the programs it links into node_modules/.bin
//   (linkedPrograms): an install runs a workspace package's and a `file:` dependency's own install scripts too, and links
//   its programs, so adding, changing or removing one changes what the setup command runs or the gate (CORE-1360).
// - the settings test runners, coverage tools, linters and formatters read from the root package.json (MANIFEST_KEYS),
//   by their JSON value, and each one either side holds when a byte order mark was added at the file's start or
//   dropped from it: npm, pnpm and `node --run` drop the mark, so the scripts are compared by value alone, but some
//   tools read the file without dropping it and then silently lose their key.
// - a watched script or key that either side writes twice (manifestRepeats): `node --run` reads the first of a key's
//   values, and JSON.parse, npm and pnpm the last, so a script compared equal can still run differently. The tools'
//   own readers were not all measured, so a repeat under one of their keys counts too, whichever value each takes.
// - the gate files: the paths that match DEFAULT_GATE_FILES, the run's own patterns or a file the setup command reaches
//   (setupReach: one its text, a script it runs or a package manager's settings name, then one such a file names, and
//   so on) and were added, removed, changed or renamed in or out, in the tree the work tree holds after the step, and
//   inside each checked-out submodule, in its own work tree against the commit the base records for it. A name the setup
//   command gives finds a file as the file system does, in another letter case too where that one folds it (CORE-1600). In a
//   submodule the checkout does not hold it is looked up once the entry's setup command has checked that out (CORE-1603). The
//   patterns are matched here and not by git, whose `icase` folds ASCII letters alone (gateFileMatcher). A program that
//   git holds in a node_modules/.bin at any depth is one too (LOCAL_PROGRAM), and so is the file a link there leads to.
// - the gate files git ignores: from the first agent turn on, the files that match the same patterns and that git
//   ignores, by their content, against what the work tree held before that turn. A directory git ignores as a whole,
//   node_modules among them, is not read. A new `.gitignore` that a build or fix turn leaves there does not count: the
//   round's start removes it (CORE-1625).
// What is not followed: a file a command executes or reads that no pattern lists and no word names, a path a script
// computes, a file inside a directory git ignores as a whole, a workspace's own package.json but its install scripts and
// the programs it links, a script the base does not define, the text of a file inside a submodule that neither the checkout
// nor the entry's setup command has at the commit the base records, a dependency from a registry or a git
// remote, and configuration from outside the repository. docs/LIMITS.md says so.

/**
 * The gate files every run watches: test runners' and coverage tools' settings, build and task runners, the package
 * managers' settings that change how a script runs, and the configuration of the lint, format and type-check tools a
 * Node project's gate runs. Each is a pattern with no `/`, so it matches the file name at any depth. docs/LIMITS.md
 * lists them, and a test holds the two equal.
 */
export const DEFAULT_GATE_FILES: readonly string[] = [
  "vitest.config.*",
  "vitest.workspace.*",
  "vite.config.*",
  "jest.config.*",
  "playwright.config.*",
  "cypress.config.*",
  "karma.conf.*",
  ".mocharc*",
  "ava.config.*",
  ".nycrc*",
  ".c8rc*",
  ".coveragerc",
  "pytest.ini",
  "tox.ini",
  "noxfile.py",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Taskfile.yml",
  "Taskfile.yaml",
  ".npmrc",
  ".pnpmfile.*",
  "pnpm-workspace.yaml",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnp.cjs",
  ".pnp.loader.mjs",
  "bunfig.toml",
  "deno.json",
  "deno.jsonc",
  "biome.json",
  "biome.jsonc",
  "eslint.config.*",
  ".eslintrc*",
  ".eslintignore",
  ".prettierrc*",
  "prettier.config.*",
  ".prettierignore",
  ".stylelintrc*",
  "stylelint.config.*",
  ".stylelintignore",
  ".gitignore",
  ".ignore",
  ".rgignore",
  "tsconfig*.json",
  "jsconfig*.json",
  "ruff.toml",
  ".ruff.toml",
  "mypy.ini",
  ".mypy.ini",
  ".flake8",
  "pyrightconfig.json",
  ".pylintrc",
  "pylintrc",
];

/**
 * The keys of the root package.json whose value configures a tool a gate runs: Jest, AVA, Mocha, nyc and c8, ESLint's
 * legacy configuration and ignore list, Prettier and Stylelint. docs/LIMITS.md lists them, and a test holds the two
 * equal.
 */
export const MANIFEST_KEYS: readonly string[] = [
  "jest",
  "ava",
  "mocha",
  "nyc",
  "c8",
  "eslintConfig",
  "eslintIgnore",
  "prettier",
  "stylelint",
];

/** The prefixes of a word that runs a script by name, as `concurrently "npm:lint"` and `"node:lint"` take it. */
const RUNNER_PREFIXES = ["npm:", "pnpm:", "yarn:", "bun:", "node:", "deno:"] as const;

/**
 * The scripts npm runs around an install of the project's own dependencies, besides their `pre` and `post` scripts:
 * `npm install` and `npm ci` run `preinstall`, `install`, `postinstall`, `prepublish`, `preprepare`, `prepare` and
 * `postprepare`, and `dependencies` after node_modules changed. pnpm, Yarn and Bun run the same scripts, in part, and
 * pnpm runs `pnpm:devPreinstall` of the root before it installs.
 */
const INSTALL_SCRIPTS: readonly string[] = ["install", "prepublish", "prepare", "dependencies", "pnpm:devPreinstall"];

/**
 * The scripts an install runs from the package.json of a workspace package or of a dependency the repository holds
 * (`file:`, `link:`), as from the root's: compared in every package.json of the repository when the watched scripts
 * hold one of them.
 */
const INSTALL_LIFECYCLE: ReadonlySet<string> = new Set(
  ["install", "prepublish", "prepare"].flatMap((name) => [`pre${name}`, name, `post${name}`]),
);

/** The pathspec of every path of the repository, wherever git runs in it. */
const ALL_PATHS = ":(top)";

/**
 * The same for the files git ignores (ignoredPaths): it matches each file and no directory, whose path git takes with its
 * last `/`. ALL_PATHS matches a directory too, and git then does not look into one that holds no tracked file.
 */
const ALL_FILES = ":(top,glob)**/?*";

/**
 * The programs an install links into node_modules/.bin from the package.json of a workspace package or of a dependency
 * the repository holds, as one value: its `bin`, under its `name` when `bin` is a string, and its `directories.bin`. The
 * gate puts node_modules/.bin first on the PATH, so they are compared with the install scripts. A package.json that is
 * absent, is not JSON or links nothing gives the same value.
 */
function linkedPrograms(manifest: string | null): string {
  const top = objectOf(manifest) ?? {};
  const bin = Object.hasOwn(top, "bin") ? top.bin : null;
  const directories = Object.hasOwn(top, "directories") ? top.directories : null;
  const directory =
    typeof directories === "object" && directories !== null && Object.hasOwn(directories, "bin")
      ? (directories as Record<string, unknown>).bin
      : null;
  return JSON.stringify({
    bin: typeof bin === "string" ? { [JSON.stringify(top.name ?? null)]: bin } : (bin ?? null),
    directory: directory ?? null,
  });
}

/**
 * The commands of npm (and pnpm, Yarn and Bun, which share the words) that run scripts their text does not name, with
 * the scripts each runs. Each name is watched with its `pre` and `post` scripts, whether the base defines it or not.
 * Words that are common shell commands, `rm`, `ln` and `add`, are left out.
 */
const IMPLIED_SCRIPTS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ...["t", "tst"].map((word): [string, readonly string[]] => [word, ["test"]]),
  ...[
    "install",
    "i",
    "in",
    "ins",
    "inst",
    "insta",
    "instal",
    "isnt",
    "isnta",
    "isntal",
    "isntall",
    "ci",
    "clean-install",
    "ic",
    "install-clean",
    "isntall-clean",
    "rebuild",
    "rb",
    "update",
    "up",
    "upgrade",
    "dedupe",
    "ddp",
    "prune",
  ].map((word): [string, readonly string[]] => [word, INSTALL_SCRIPTS]),
  ...["it", "install-test", "cit", "sit", "install-ci-test", "clean-install-test"].map(
    (word): [string, readonly string[]] => [word, [...INSTALL_SCRIPTS, "test"]],
  ),
  ["pack", ["pack", "prepare"]],
  ["publish", ["publish", "publishOnly", "pack", "prepare"]],
  ["restart", ["restart", "stop", "start"]],
]);

/**
 * What separates the words of a command's text: blanks, quotes, `=` (so `node --run=test` and `--target=test` give
 * their name) and the shell's operators.
 */
const WORD_SEPARATORS = /[\s'"`;&|()<>=]+/u;

/**
 * The package scripts the gate depends on: the closure of `discovered` and of the scripts the `commands` name, through
 * the scripts each one names, with every reached script's `pre` and `post` scripts, whether the base defines them or
 * not. `manifest` is the base commit's package.json, or null when it has none. Sorted, with no duplicate.
 */
export function watchedScripts(
  manifest: string | null,
  discovered: readonly string[],
  commands: readonly string[],
): string[] {
  // A base with no scripts still has the ones a package manager's command runs unnamed: adding one changes the gate.
  const table = scriptsOf(manifest) ?? {};
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (name: string): void => {
    if (reached.has(name)) return;
    reached.add(name);
    queue.push(name);
  };
  for (const name of discovered) reach(name);
  for (const command of commands) for (const name of namesIn(command, table)) reach(name);
  const watched = new Set<string>();
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    for (const script of [name, `pre${name}`, `post${name}`]) {
      watched.add(script);
      const text = Object.hasOwn(table, script) ? table[script] : undefined;
      if (typeof text === "string") for (const called of namesIn(text, table)) reach(called);
    }
  }
  return [...watched].sort();
}

/**
 * The path of a program git holds in a `node_modules/.bin`, or of a `node_modules` or a `.bin` in one that is itself an
 * entry of the commit, such as a link to a directory of programs. The gate commands and `npm run` have that directory first
 * on the PATH, so a program of a turn's commit there stands in for any other, `node` too (CORE-1599). Not among the ignored
 * gate files: an install changes those there. Its case is folded beyond ASCII letters, since APFS opens `node_module\u017f`,
 * which ends with a long s, as node_modules.
 */
const LOCAL_PROGRAM = /(?:^|\/)node_modules(?:\/\.bin(?:\/[^/]+)?)?$/iu;

/** True for a line of the gateChanges port that names one of them, rather than what a link there leads to. */
export function namesLocalProgram(change: string): boolean {
  return change.startsWith('file "') && LOCAL_PROGRAM.test(JSON.parse(change.slice("file ".length)) as string);
}

/** The most bytes a link is read of: more than the longest path macOS or Linux opens. */
const MAX_LINK_BYTES = 8 * 1024;

/**
 * Where the links among those programs of a tree lead in it, one link far, since npm installs each program as a link to a
 * file of its package: the file, or the directory whose programs count, the `.bin` in it for a link at node_modules. The
 * text of a program that is no link names no path of the tree.
 */
function behindLinks({ paths, texts }: TreeFiles): string[] {
  const held = [...paths].filter((path) => LOCAL_PROGRAM.test(path));
  return [...texts(held, MAX_LINK_BYTES)].map(([path, text = ""]) =>
    posix.join(posix.dirname(path), text, /node_modules$/iu.test(path) ? ".bin" : "."),
  );
}

/** One name of a path, or of a pattern, in the two forms the matcher compares. */
interface NameForms {
  /** Where letter case is not told apart (foldedPath). */
  folded: string;
  /** By its bytes, ASCII letters in one case: what git's `icase` compares. */
  bytes: string;
}

/**
 * The forms of `name`, one part of a path as pathText gives it. It is read again on its own: a part that is UTF-8 is its
 * text, also in a path whose other part is not.
 */
function formsOf(name: string): NameForms {
  const bytes = pathBytes(name);
  return { folded: foldedPath(pathText(bytes)), bytes: byteText(bytes).toUpperCase() };
}

/** True when `name` matches `part`, one part of a pattern, in one of the forms. */
function partMatches(part: NameForms | undefined, name: NameForms): boolean {
  const one = (glob: string, text: string): boolean => glob === text || (glob.includes("*") && globMatches(glob, text));
  return part !== undefined && (one(part.folded, name.folded) || one(part.bytes, name.bytes));
}

/**
 * Whether one of `patterns` matches a path from the run's root: one with no `/` matches the file name at any depth, one
 * with `/` the whole path, and one with `/` and no `*` all below a directory of that name too. `*` matches within a name.
 * Names compare on every system as where letter case is not told apart (foldedPath). Not by a pathspec: git's `icase` folds
 * ASCII letters alone, and APFS opens `vite\u017ft.config.ts`, written with a long s, as vitest.config.ts (CORE-1630). A
 * name that git's would match counts too: by its bytes, where `ci*` finds one whose `i` has a combining accent after it.
 * For the files of the submodule at `submodule`, by their paths from the root too, a pattern with `/` that names the
 * submodule or a directory above it matches none: it names the commit recorded for it, and what a setup command builds
 * there is no change of that.
 */
export function gateFileMatcher(patterns: readonly string[], submodule = ""): (path: string) => boolean {
  const depth = submodule === "" ? 0 : submodule.split("/").length;
  // Each pattern as it is written and as git on macOS composes it, as changedPaths takes a pathspec.
  const asked = [...new Set(patterns.flatMap((pattern) => [pattern, unicodePath(pattern)]))]
    .map((pattern) => pattern.split("/"))
    .filter((parts) => parts.length === 1 || parts.length > depth)
    .map((parts) => ({ parts: parts.map(formsOf), globs: parts.slice(depth).some((part) => part.includes("*")) }));
  return (path) => {
    const names = path.split("/").map(formsOf);
    return asked.some(({ parts, globs }) => {
      const held = parts.length === 1 ? names.slice(-1) : globs ? names : names.slice(0, parts.length);
      return held.length === parts.length && held.every((name, at) => partMatches(parts[at], name));
    });
  };
}

/**
 * Whether `pattern` has a part that is `.git`, in any letter case. git takes no path with one into a commit, at any depth
 * and whatever is configured, so such a pattern matches no gate file. A part with a `*` matches other names too. Not by
 * foldedPath, which takes `.g\u0131t` for it: a commit can hold that name, as it can hold `git~1` and `.git.`, which git
 * refuses only under core.protectNTFS.
 */
export function namesGitDirectory(pattern: string): boolean {
  return pattern.split("/").some((part) => part.toLowerCase() === ".git");
}

/** True for the path of a package.json, at any depth: an install finds one by that name as a gate file is found. */
const isManifest = gateFileMatcher(["package.json"]);

/**
 * The watched scripts and keys a package.json text writes twice, named as manifestChanges names them: a script when the
 * text writes `scripts` twice at its top, or a key twice in `scripts` at that script's name or inside its value; a key
 * when the text writes it twice at its top or a key twice anywhere inside its value. `node --run` reads the first of
 * a key's values, and JSON.parse, npm and pnpm the last, so a script compared equal can still run differently. The
 * tools' own readers were not all measured, so a repeat under one of their keys counts too, whichever value each takes.
 * A text that is absent or is not JSON writes none.
 */
export function manifestRepeats(
  manifest: string | null,
  scripts: readonly string[],
  keys: readonly string[],
): string[] {
  const repeats = repeatsOf(manifest);
  return [
    ...scripts.filter(repeats.script).map((name) => `package.json script ${JSON.stringify(name)}`),
    ...(repeats.scripts ? [SCRIPTS_KEY] : []),
    ...keys.filter(repeats.key).map((key) => `package.json key ${JSON.stringify(key)}`),
  ];
}

/**
 * What a run says of `manifest`, the package.json of the base commit `base`, when that writes twice a script or key of
 * `watch` (manifestRepeats), or null when it writes each once. npm, pnpm and the comparison read the last value,
 * `node --run` the first, and the tools' own readers were not all measured, so what runs cannot be told. A name is text
 * from outside, shown as text.
 */
export function repeatsProblem(
  base: string,
  manifest: string | null,
  watch: Pick<GateWatch, "scripts" | "keys">,
): string | null {
  const repeated = manifestRepeats(manifest, watch.scripts, watch.keys);
  if (repeated.length === 0) return null;
  return (
    `package.json at ${base} writes twice a script or key the run compares with the base, in ${escapeControlCharacters(repeated.join(", "))}: ` +
    "readers of package.json do not agree on which value counts (npm and pnpm read the last, node --run the first); " +
    "keep one and commit it"
  );
}

/**
 * `scripts` written twice at the top: the watched scripts are found in the last, and `node --run` reads the first, which
 * can hold others. Named whatever the run watches, so a base that holds it is refused (cli.ts).
 */
const SCRIPTS_KEY = 'package.json key "scripts"';

/**
 * Which watched scripts and keys a package.json text writes twice, by the rule of manifestRepeats. A text that is
 * absent or is not JSON writes none.
 */
function repeatsOf(manifest: string | null): {
  scripts: boolean;
  script: (name: string) => boolean;
  key: (key: string) => boolean;
} {
  const paths = manifest !== null && objectOf(manifest) !== null ? repeatedKeys(manifest) : [];
  return {
    scripts: paths.some((path) => path.length === 1 && path[0] === "scripts"),
    script: (name) => paths.some(([top, below]) => top === "scripts" && (below === undefined || below === name)),
    key: (key) => paths.some(([top]) => top === key),
  };
}

/**
 * What differs between the package.json texts `base` and `head`: the watched scripts by their text, each as
 * `package.json script "<name>"`, then the keys of MANIFEST_KEYS that `keys` holds by their JSON value, each as
 * `package.json key "<key>"`. A file that is absent or is not JSON, or a script or key that is absent, counts as a
 * value of its own. Both texts are read as npm reads them (parseManifest), so a byte order mark at the start of either
 * is dropped. When one has the mark and the other does not, every key of `keys` that either side holds counts as
 * changed too: a tool that reads the file without dropping the mark finds no JSON and silently drops its key. The
 * scripts are still compared by value, since npm, pnpm and `node --run` all drop the mark. A watched script or key that
 * either side writes twice (manifestRepeats) counts as changed as well. `file` names the package.json in each line: the
 * root's by default, another by its path in quotes, as `"pkgs/a/package.json" script "<name>"`.
 */
export function manifestChanges(
  base: string | null,
  head: string | null,
  scripts: readonly string[],
  keys: readonly string[],
  file = "package.json",
): string[] {
  const value = (table: Record<string, unknown>, name: string): string =>
    JSON.stringify(Object.hasOwn(table, name) ? table[name] : null);
  const differ = (before: Record<string, unknown>, after: Record<string, unknown>, name: string): boolean =>
    value(before, name) !== value(after, name);
  const beforeScripts = scriptsOf(base) ?? {};
  const afterScripts = scriptsOf(head) ?? {};
  const beforeTop = objectOf(base) ?? {};
  const afterTop = objectOf(head) ?? {};
  const markMoved = base !== null && head !== null && base.startsWith(BOM) !== head.startsWith(BOM);
  const before = repeatsOf(base);
  const after = repeatsOf(head);
  const keyChanged = (key: string): boolean =>
    differ(beforeTop, afterTop, key) ||
    (markMoved && (Object.hasOwn(beforeTop, key) || Object.hasOwn(afterTop, key))) ||
    before.key(key) ||
    after.key(key);
  return [
    ...scripts
      .filter((name) => differ(beforeScripts, afterScripts, name) || before.script(name) || after.script(name))
      .map((name) => `${file} script ${JSON.stringify(name)}`),
    ...(before.scripts || after.scripts ? [`${file} key "scripts"`] : []),
    ...keys.filter(keyChanged).map((key) => `${file} key ${JSON.stringify(key)}`),
  ];
}

/**
 * The files of the work tree at `root` that git ignores and that match the gate file patterns of `watch`, each with a
 * hash of its content (or, for a symbolic link, of its target). The run keeps it from before its first agent turn.
 */
export function ignoredGateFiles(
  git: Pick<Git, "ignoredPaths">,
  root: string,
  watch: Pick<GateWatch, "files">,
): Record<string, string> {
  // No prototype, so a file named `__proto__` is kept like any other.
  const files: Record<string, string> = Object.create(null);
  for (const path of git.ignoredPaths(root, [ALL_FILES]).filter(gateFileMatcher(watch.files)).sort()) {
    // The file system gets the path's bytes, and a link's target is read as its bytes.
    const full = pathBytes(join(root, path));
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    const hash = createHash("sha256");
    if (stat.isSymbolicLink()) hash.update("link\0").update(readlinkSync(full, { encoding: "buffer" }));
    else if (stat.isFile()) hash.update("file\0").update(readFileSync(full));
    else hash.update("other");
    files[path] = hash.digest("hex");
  }
  return files;
}

/**
 * The ignored gate files added, removed or changed from `before` to `after`, each as `ignored file "<path>"`. A new
 * `.gitignore` counts for nothing where a round follows, which removes it with what it ignores: a tool that a turn runs
 * writes one in a directory of its own, as husky does in `.husky/_`, pytest and ruff in their caches and Python in `.venv`.
 */
export function ignoredChanges(
  before: Record<string, string>,
  after: Record<string, string>,
  roundFollows = false,
): string[] {
  const goes = (path: string): boolean =>
    roundFollows && !Object.hasOwn(before, path) && posix.basename(path) === ".gitignore";
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths]
    .filter((path) => !goes(path))
    .filter(
      (path) =>
        (Object.hasOwn(before, path) ? before[path] : null) !== (Object.hasOwn(after, path) ? after[path] : null),
    )
    .sort()
    .map((path) => `ignored file ${JSON.stringify(path)}`);
}

/**
 * The driver's `gateChanges` port: what differs between the base and the tree the work tree holds after a step: the
 * root package.json's watched scripts and keys, the gate files and the programs of LOCAL_PROGRAM, the same inside each
 * checked-out submodule against the commit the base records for it (all of them when the base records none), and, when
 * the run holds them, the ignored gate files against that record, in this order. Throws when git cannot read it.
 */
export function createGateChangesPort(
  git: Pick<
    Git,
    "showFile" | "filesOf" | "changedPaths" | "ignoredPaths" | "gitlinks" | "holdTrees" | "tree" | "treeId"
  >,
): Ports["gateChanges"] {
  /**
   * The gate files among `changed`, the paths that differ between `base` (none when it is null) and the tree held now in
   * the repository at `dir`, whose path from the run's root is `prefix`, each as its line: those `isGateFile` takes, by
   * their path from the run's root, and the programs of LOCAL_PROGRAM with what their links lead to at `base` (behindLinks).
   */
  const gateFiles = (
    dir: string,
    base: string | null,
    changed: readonly string[],
    isGateFile: (path: string) => boolean,
    prefix: string,
    objects?: string,
  ): string[] => {
    const links = base === null || changed.length === 0 ? [] : behindLinks(git.filesOf(dir, base, undefined, objects));
    const behind = links.map(foldedPath);
    // A link in place of a directory on the way counts as well.
    const leadsTo = (path: string): boolean =>
      behind.some((at) => path === at || posix.dirname(path) === at || at.startsWith(`${path}/`));
    return changed
      .filter((path) => isGateFile(`${prefix}${path}`) || LOCAL_PROGRAM.test(path) || leadsTo(foldedPath(path)))
      .map((path) => `file ${JSON.stringify(`${prefix}${path}`)}`);
  };
  /**
   * The gate files (gateFiles, by `patterns`) that changed inside the submodules checked out in the repository at `dir`,
   * whose tree is `tree` as `tree` gives it, from those `base` records (none when it is null), each named by its path from
   * the run's root, through `prefix`. A tree with no "+" has no checked-out submodule, and nothing more is read.
   */
  const inSubmodules = (
    dir: string,
    prefix: string,
    base: string | null,
    tree: string,
    patterns: readonly string[],
    scripts: readonly string[],
    conversions: Conversions,
    objects?: string,
  ): string[] => {
    const [id = tree, checkedOut] = tree.split("+");
    if (checkedOut === undefined) return [];
    const before = new Map(
      (base === null ? [] : git.gitlinks(dir, base, objects)).map(({ path, commit }) => [path, commit]),
    );
    const changes: string[] = [];
    for (const { path } of git.gitlinks(dir, id, objects)) {
      if (!existsSync(pathBytes(join(dir, path, ".git")))) continue;
      const subdir = startablePath(join(dir, path));
      const full = `${prefix}${path}`;
      const from = before.get(path) ?? null;
      // The submodule's work tree as it is, edits not committed in it included; its own submodules follow a "+".
      // Read with the filters the run recorded that hold there, as the driver reads it.
      const subtree = git.tree(subdir, conversions, true);
      const [held = subtree, nested] = subtree.split("+");
      // Nothing changed in one at the base's tree, unless it has submodules of its own: git hashes the commit it reads
      // that tree from.
      if (from !== null && git.treeId(subdir, from) === held && nested === undefined) continue;
      // Its trees are read from the copy too, which its repository's are put in first (CORE-1383).
      git.holdTrees(subdir, objects, from === null ? [held] : [from, held]);
      const changed = git.changedPaths(subdir, from, held, [ALL_PATHS], objects);
      changes.push(...gateFiles(subdir, from, changed, gateFileMatcher(patterns, full), `${full}/`, objects));
      // A submodule's package.json, its own root's included, is one an install of the superproject can run.
      changes.push(...installScripts(subdir, from, held, changed, scripts, `${full}/`, objects));
      changes.push(...inSubmodules(subdir, `${full}/`, from, subtree, patterns, scripts, conversions, objects));
    }
    return changes;
  };
  /**
   * The install scripts of `scripts` that changed in a package.json among `changed`, the paths that differ in the
   * repository at `dir` between `base` (none when it is null) and `id`, then the programs it links (linkedPrograms), each
   * named by its path from the run's root, through `prefix`: an install runs a workspace package's and a `file:`
   * dependency's own scripts, and links its programs into node_modules/.bin. The run's root package.json is compared on its
   * own.
   */
  function installScripts(
    dir: string,
    base: string | null,
    id: string,
    changed: readonly string[],
    scripts: readonly string[],
    prefix: string,
    objects?: string,
  ): string[] {
    const lifecycle = scripts.filter((name) => INSTALL_LIFECYCLE.has(name));
    if (lifecycle.length === 0) return [];
    return changed
      .filter((path) => isManifest(path) && `${prefix}${path}` !== "package.json")
      .flatMap((path) => {
        const before = base === null ? null : git.showFile(dir, base, path, objects);
        const after = git.showFile(dir, id, path, objects);
        const file = JSON.stringify(`${prefix}${path}`);
        return [
          ...manifestChanges(before, after, lifecycle, [], file),
          ...(linkedPrograms(before) === linkedPrograms(after) ? [] : [`${file} key "bin"`]),
        ];
      });
  }
  return ({ root, base, tree, watch, ignored, roundFollows, conversions, objects }) => {
    // A tree id with a "+" carries the hash of checked-out submodules' work trees: git reads the part before it, and
    // each submodule's own work tree is compared on its own.
    const [id = tree] = tree.split("+");
    const changed = git.changedPaths(root, base, id, [ALL_PATHS], objects);
    return [
      ...manifestChanges(
        git.showFile(root, base, "package.json", objects),
        git.showFile(root, id, "package.json", objects),
        watch.scripts,
        watch.keys,
      ),
      ...installScripts(root, base, id, changed, watch.scripts, "", objects),
      ...gateFiles(root, base, changed, gateFileMatcher(watch.files), "", objects),
      ...inSubmodules(root, "", base, tree, watch.files, watch.scripts, conversions, objects),
      ...(ignored === null ? [] : ignoredChanges(ignored, ignoredGateFiles(git, root, watch), roundFollows)),
    ];
  };
}

/**
 * What the setup command reaches: the files a word names (setupReach), and the texts whose words can name a root package
 * script or an install, the setup command's first, which the run watches as it watches a gate command's (gateWatch).
 */
export interface SetupReach {
  files: string[];
  commands: string[];
}

/** What setupReach reads of the base commit. */
export interface SetupBase {
  /**
   * The text of the file the base holds at `path`, relative to the root, or null when it holds no file there. Inside a
   * submodule the base records, the text at the commit it records, or undefined when that cannot be read here.
   */
  read: (path: string) => string | null | undefined;
  /**
   * Reads those of `paths` the base holds together, before `read` is asked for each: in a partial clone that is one
   * fetch rather than one for each file. `read` gives a file of more than `largest` bytes as undefined then. What an
   * earlier call read is dropped. `read` gives the same without it, but for `largest`.
   */
  ahead?: (paths: Iterable<string>, largest?: number) => void;
  /** The paths of the package.json files the base holds, at any depth. */
  manifests: readonly string[];
  /**
   * The base's own name of the file that `path` finds where the setup command runs, or `path` when it finds none. Without
   * it, a path finds the file of its exact name alone.
   */
  nameOf?: (path: string) => string;
}

/**
 * What the setup command can reach of the base commit `base` of the repository at `root`, for setupReach: its files,
 * listed once, and its package.json files. A file inside a submodule the base records is read from the submodule
 * checked out at `root`, at the commit the base records: undefined when it is not checked out there or git cannot read
 * that commit in it. A file larger than git's output may be read whole (64 MiB) is undefined too. Throws with git's
 * error when git cannot read or fetch a file that is there, and when a listing or a read is killed at its time limit:
 * what the setup command reaches cannot be told then. The base's trees are read from `objects`, a copy of them, and a
 * submodule's are copied there first (holdTrees): it throws when an object it reads does not hold what its id names.
 * A submodule whose path `hidden` holds counts as one that is not checked out. `unread` names, by their paths, the
 * submodules a path was asked for in that could not be read. With `folds`, a path finds a file whose name differs from it
 * in letter case too, as where the file system of the run's worktree does not tell letter case apart (foldsLetterCase);
 * one that differs in Unicode form alone it always finds.
 */
export function setupBaseOf(
  git: Pick<Git, "filesOf" | "gitlinks" | "holdTrees" | "holdsCommit">,
  root: string,
  base: string,
  objects?: string,
  hidden: readonly string[] = [],
  folds = false,
): SetupBase & { unread: () => string[] } {
  const files = git.filesOf(root, base, undefined, objects);
  // A path finds the file of its own name first. Where two names of the base find one file, both hold the same contents,
  // or `run` refuses the base (CORE-1372), and a gate file's pattern matches both, so either will do.
  const keyOf = folds ? foldedPath : unicodePath;
  const byKey = new Map<TreeFiles, ReadonlyMap<string, string>>();
  /** The name `of` holds of the file `path` finds in it, or undefined when it finds none. */
  const nameIn = (of: TreeFiles, path: string): string | undefined => {
    if (of.paths.has(path)) return path;
    let names = byKey.get(of);
    if (names === undefined) {
      names = new Map([...of.paths].reverse().map((name) => [keyOf(name), name]));
      byKey.set(of, names);
    }
    return names.get(keyOf(path));
  };
  const links = git.gitlinks(root, base, objects).map((link) => ({ ...link, key: `${keyOf(link.path)}/` }));
  // The files of each submodule a path was asked for in, null when they cannot be read here.
  const inSubmodules = new Map<string, TreeFiles | null>();
  const submodule = (link: { path: string; commit: string }): TreeFiles | null => {
    const known = inSubmodules.get(link.path);
    if (known !== undefined) return known;
    const dir = join(root, link.path);
    let held: TreeFiles | null = null;
    // Without its own .git, git would read the repository above it.
    if (!hidden.includes(link.path) && existsSync(pathBytes(join(dir, ".git")))) {
      try {
        held = git.filesOf(startablePath(dir), link.commit);
      } catch (error) {
        // Its repository lacks the commit, or its path is one git cannot be started in. A listing killed at its time limit
        // says neither, nor does an error of the system, which has a code: git did not start, or its output was not read.
        if (error instanceof ReadTimeLimitError || (error as NodeJS.ErrnoException).code !== undefined) throw error;
        // The commit is there, so a tree of it is gone, or is not what its id names.
        if (objects !== undefined && git.holdsCommit(dir, link.commit)) {
          const said = error instanceof Error ? error.message : String(error);
          throw new UnreadableObjectError(
            `git cannot list the files of the submodule checked out at ${JSON.stringify(dir)}: ${said}`,
          );
        }
      }
      // Read again from the copy, which gets the trees git found or fetched above. Outside the try: a tree whose content is
      // not its id's stops the run, and is no submodule that cannot be read (CORE-1535).
      if (held !== null && objects !== undefined) {
        git.holdTrees(startablePath(dir), objects, [link.commit]);
        held = git.filesOf(startablePath(dir), link.commit, undefined, objects);
      }
    }
    inSubmodules.set(link.path, held);
    return held;
  };
  /**
   * The files that hold the file `path` finds, null when they cannot be read here, its path in them, and its name from the
   * root; undefined when it finds none.
   */
  const holderOf = (path: string): { of: TreeFiles | null; at: string; name: string } | undefined => {
    const name = nameIn(files, path);
    if (name !== undefined) return { of: files, at: name, name };
    const key = keyOf(path);
    const link =
      links.find((candidate) => path.startsWith(`${candidate.path}/`)) ??
      links.find((candidate) => key.startsWith(candidate.key));
    if (link === undefined) return undefined;
    const of = submodule(link);
    const asked = path.split("/").slice(link.path.split("/").length).join("/");
    const at = of === null ? asked : nameIn(of, asked);
    return at === undefined ? undefined : { of, at, name: `${link.path}/${at}` };
  };
  let read = new Map<string, string | undefined>();
  return {
    read: (path) => {
      if (read.has(path)) return read.get(path);
      const holder = holderOf(path);
      if (holder === undefined) return null;
      return holder.of?.texts([holder.at]).get(holder.at);
    },
    nameOf: (path) => holderOf(path)?.name ?? path,
    manifests: [...files.paths].filter(isManifest),
    unread: () => [...inSubmodules].filter(([, held]) => held === null).map(([path]) => path),
    ahead: (paths, largest) => {
      read = new Map();
      // By the files that hold them, each path as the run names it by its path there.
      const asked = new Map<TreeFiles, Map<string, string>>();
      for (const path of paths) {
        const holder = holderOf(path);
        if (holder === undefined || holder.of === null) continue;
        const names = asked.get(holder.of) ?? new Map<string, string>();
        asked.set(holder.of, names.set(holder.at, path));
      }
      for (const [of, names] of asked) {
        for (const [at, text] of of.texts(names.keys(), largest)) read.set(names.get(at) ?? at, text);
      }
    },
  };
}

/**
 * `base`, with a file whose content the repository lacks named and not followed, as one of a submodule that is not there,
 * when it is not on disk under `root` either: a sparse checkout of a partial clone leaves it out. One that is on disk the
 * setup command can run, so what it reaches cannot be told, and that throws. Any other failure to read one throws too:
 * git can have checked out a file that it cannot read here, such as one whose object says another size than it holds,
 * which an earlier run's turn can have stored where the setup command clones from.
 */
function passingOver(base: SetupBase, root: string): SetupBase {
  // Without what `ahead` read, `read` asks for each file on its own, and says which one is lacked.
  const { ahead } = base;
  return {
    ...base,
    read: (path) => {
      try {
        return base.read(path);
      } catch (error) {
        if (!(error instanceof LackedObjectError)) throw error;
        const name = base.nameOf?.(path) ?? path;
        if (lstatSync(join(root, name), { throwIfNoEntry: false }) === undefined) return undefined;
        throw new Error(
          `${shown(name)} is on disk, where the setup command can run it, and its content cannot be read, so what ` +
            `it reaches cannot be told: ${error.message}`,
        );
      }
    },
    ...(ahead && {
      ahead: (paths, largest) => {
        try {
          ahead(paths, largest);
        } catch (error) {
          if (!(error instanceof LackedObjectError)) throw error;
        }
      },
    }),
  };
}

/**
 * The driver's `watchAfterSetup` port. `run` follows what the setup command reaches in a submodule as the checkout it is
 * started in has it, and that one can lack the submodule, or the commit the base records for it: an agent turn of an
 * earlier run can have removed it, and so does a clone that has not fetched it yet (CORE-1603). The entry's setup command
 * has checked it out in the run's worktree, so what it reaches is read there again, at the commits the base records, by the
 * same rule (setupBaseOf, setupReach). A file whose content the submodule's repository lacks, as a sparse checkout of a
 * partial clone does, is named and not followed when it is not on disk: nothing is fetched here. One that is on disk, and
 * any other one git cannot read, throws. So does a package.json that writes twice a script that is watched from here on: `run`
 * refuses that base where it can read the submodule.
 */
export function createWatchAfterSetupPort(
  git: Pick<Git, "showFile" | "filesOf" | "gitlinks" | "holdTrees" | "holdsCommit">,
): Ports["watchAfterSetup"] {
  return ({ root, base, tree, setup, watch, objects }) => {
    // A tree with no "+" has no checked-out submodule: `run` read all there is.
    if (!tree.includes("+")) return watch;
    const manifest = git.showFile(root, base, "package.json", objects);
    const held = setupBaseOf(git, root, base, objects, [], foldsLetterCase(root));
    const { files, commands } = setupReach(setup, manifest, passingOver(held, root), programsFoldLetterCase());
    const wider = {
      scripts: [...new Set([...watch.scripts, ...watchedScripts(manifest, [], commands)])].sort(),
      keys: watch.keys,
      files: [...new Set([...watch.files, ...files])],
    };
    const twice = repeatsProblem(base, manifest, wider);
    if (twice !== null) throw new Error(twice);
    return wider;
  };
}

/**
 * The package managers' files at the root that can name a file an install runs: pnpm's `pnpmfile`, Yarn's `yarnPath`
 * and `plugins`, Bun's `preload`, and pnpm's default hooks file, which can load another. They are gate files themselves
 * (DEFAULT_GATE_FILES); the files they name are followed.
 */
const PACKAGE_MANAGER_SETTINGS: readonly string[] = [
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "pnpm-workspace.yaml",
  ".yarnrc.yml",
  ".yarnrc",
  "bunfig.toml",
];

/**
 * The files an install reads whether a word names them or not, which a turn that adds a dependency changes: never named.
 * A package.json's scripts are compared by name instead.
 */
const DEPENDENCY_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

/** The most bytes of a named file whose words are followed: a larger one is named, and the files it names are not. */
const FOLLOWED_BYTES = 1024 * 1024;

/**
 * The programs that run a package script or an install by its name: the package managers and the runners that start
 * one (`npx pnpm install`), each by its file name, so `node_modules/.bin/pnpm` too. `node` and `deno` count only before
 * `--run` and `task`.
 */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun", "corepack", "npx", "pnpx", "bunx"]);

/** The shell's own words before which the next one is a program a text runs. */
const SHELL_WORDS: ReadonlySet<string> = new Set(["source", ".", "exec", "then", "do", "else"]);

/** The programs before which the next word is a program a text runs: shells and runtimes, by programOf. */
const FILE_RUNNERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "node",
  "python",
  "python3",
  "ruby",
  "perl",
  "bun",
  "deno",
  "tsx",
  "ts-node",
]);

/** What separates the commands of a shell text, and the arguments of a call in a program's (`execSync("npm ci")`). */
const SCRIPT_COMMAND_SEPARATORS = /[\n\r;&|(){}`]+/u;

/** What separates the commands of a shell text. */
const SHELL_COMMAND_SEPARATORS = /[\n\r;&|`]+/u;

/** The file name of a word that is a path. */
const fileNameOf = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

/**
 * The program a word names: `node_modules/.bin/pnpm` is `pnpm`. With `folds`, `NPM` is `npm` too, as the shell finds it
 * where the file system that holds the programs does not tell letter case apart.
 */
const programOf = (word: string, folds: boolean): string => (folds ? fileNameOf(word).toLowerCase() : fileNameOf(word));

/** True when the word after `word` is a program the text runs. A shell reads its own words in their letter case alone. */
const runsNext = (word: string, folds: boolean): boolean =>
  SHELL_WORDS.has(fileNameOf(word)) || FILE_RUNNERS.has(programOf(word, folds));

/**
 * The parts of a followed file's text that can run a root package script or an install, for namesIn: each command from
 * a package manager's word (SCRIPT_RUNNERS, `node --run`, `deno task`) to its end, and each word that runs a script by
 * its prefix (`npm:lint`). The rest of a file, its loops, comments and code, runs no script: `in` in `for f in *` or
 * `i` in `for (let i = 0; …)` is not `npm in` or `npm i` (CORE-1360).
 */
export function scriptCommandsOf(text: string, folds = false): string[] {
  const commands: string[] = [];
  for (const command of text.split(SCRIPT_COMMAND_SEPARATORS)) {
    const words = command.split(WORD_SEPARATORS).filter((word) => word !== "");
    const start = words.findIndex((word, at) => {
      const program = programOf(word, folds);
      if (program === "node") return words[at + 1] === "--run";
      if (program === "deno") return words[at + 1] === "task";
      return SCRIPT_RUNNERS.has(program);
    });
    if (start !== -1) commands.push(words.slice(start).join(" "));
    commands.push(...words.filter((word) => RUNNER_PREFIXES.some((prefix) => word.startsWith(prefix))));
  }
  return commands;
}

/**
 * The words of `text` that name a program it runs: the first word of a shell command when it holds a `/`
 * (`./tools/local.sh`), and a word with a `/` or a `.` that a FILE_RUNNERS word starts, past its flags
 * (`sh -e tools/local.sh`, `node gen.js`). A flag is never one.
 */
function runWordsOf(text: string, folds: boolean): Set<string> {
  const runs = new Set<string>();
  for (const command of text.split(SHELL_COMMAND_SEPARATORS)) {
    const words = command.split(WORD_SEPARATORS).filter((word) => word !== "");
    let before: string | undefined;
    for (const [at, word] of words.entries()) {
      if (word.startsWith("-")) continue;
      if (at === 0 ? word.includes("/") : before !== undefined && runsNext(before, folds))
        if (/[/.]/u.test(word)) runs.add(word);
      before = word;
    }
  }
  return runs;
}

/**
 * The files the setup command reaches, which the run then compares as gate files: the setup command runs again before
 * each round, on the turn's commit, so a script it runs is part of how the gate runs. They are the files of the base a
 * word names in the setup command's text, in the text of each root package.json script the setup command alone reaches
 * (watchedScripts), in the package managers' settings at the root (PACKAGE_MANAGER_SETTINGS) and, when the setup command
 * runs an install, in the install scripts of every other package.json of the base; then those a word of a named file's
 * own text names, and so on, to any depth (CORE-1360). A followed file's commands that start with a package manager
 * name root scripts and installs as the setup command's words do (scriptCommandsOf): `npm ci` in `setup.sh` is an
 * install, and those commands are among `commands`, which the run watches; its other words name none. A program a text
 * runs that the base does not hold is named too (runWordsOf), so a turn cannot add it. A file is named, read and
 * followed by the base's own name of it (SetupBase.nameOf), whatever a word calls it. With `programsFold`, a package
 * manager, a shell or a runtime counts in any letter case: the file system that holds the programs does not tell letter
 * case apart. A word is split as a script's name is (WORD_SEPARATORS), with
 * each leading `./` dropped, and is taken from the root, and, for a text in a directory below it, from that directory
 * too: an install runs a package's scripts there, and a script names a file beside it. A word that cannot be a gate file
 * pattern is skipped: an absolute one, one that starts with `:` or `!`, one with an empty, `.` or `..` part from the root
 * or that leaves the root from its directory, or one that holds `\`, `*`, `?`, `[`, `]`, `{` or `}`. So is a path with
 * a `.git` part (namesGitDirectory), as joined and by the base's name of it: no commit holds a file there. A path
 * inside a submodule the base records is named when the commit it records holds a file there, and followed; when that
 * commit cannot be read, it is named and not followed. A package.json and a lockfile are never named
 * (DEPENDENCY_FILES), and a file over FOLLOWED_BYTES or with a NUL byte is named, not followed, as is one git cannot
 * read whole. Sorted, with no duplicate. A path a script computes is not named (docs/LIMITS.md).
 */
export function setupReach(setup: string, manifest: string | null, base: SetupBase, programsFold = false): SetupReach {
  const named = new Set<string>();
  const followed = new Set<string>();
  const table = scriptsOf(manifest) ?? {};
  // The texts whose words can name a root package script or an install: the setup command's, and each followed file's
  // commands that start with a package manager.
  const commands = [setup];
  /** Each path by the name the base holds of the file it finds, which git compares and a second word can name otherwise. */
  const nameOf = (path: string): string => base.nameOf?.(path) ?? path;
  // `dir` is the directory of the text's file, from which its words are taken as well as from the root; `cwd` the one
  // it runs in: the root, but for a package.json's install scripts, which an install runs in that package's directory.
  const queue: { text: string; dir: string; cwd: string }[] = [{ text: setup, dir: "", cwd: "" }];
  base.ahead?.(PACKAGE_MANAGER_SETTINGS);
  for (const path of PACKAGE_MANAGER_SETTINGS) {
    const text = base.read(path);
    if (typeof text === "string") queue.push({ text, dir: "", cwd: "" });
  }
  /** The paths the words of `texts` name that are not named yet: what following them reads. */
  function* wordsOf(texts: readonly { text: string; dir: string }[]): Generator<string> {
    for (const { text, dir } of texts) {
      for (const word of new Set(text.split(WORD_SEPARATORS))) {
        for (const path of pathsOf(word, dir).map(nameOf)) if (isFollowable(path)) yield path;
      }
    }
  }
  /**
   * Whether `path` is one to read and name: not named yet, no package.json or lockfile, and not under a `.git`, which
   * no commit holds. Asked of the joined path, by the base's name of it, and not of the word: `.git/../x.sh` leads out
   * of one.
   */
  const isFollowable = (path: string): boolean =>
    !named.has(path) && !DEPENDENCY_FILES.has(posix.basename(path).toLowerCase()) && !namesGitDirectory(path);
  const seeded = new Set<string>();
  let installs = false;
  for (;;) {
    const reached = watchedScripts(manifest, [], commands);
    for (const name of reached) {
      if (seeded.has(name)) continue;
      seeded.add(name);
      const text = Object.hasOwn(table, name) ? table[name] : undefined;
      if (typeof text === "string") queue.push({ text, dir: "", cwd: "" });
    }
    if (!installs && reached.some((name) => INSTALL_LIFECYCLE.has(name))) {
      installs = true;
      base.ahead?.(base.manifests);
      for (const path of base.manifests) {
        if (path === "package.json") continue;
        const scripts = scriptsOf(base.read(path) ?? null) ?? {};
        const dir = directoryOf(path);
        for (const name of INSTALL_LIFECYCLE) {
          const text = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
          if (typeof text === "string") queue.push({ text, dir, cwd: dir });
        }
      }
    }
    if (queue.length === 0) break;
    // The texts found so far, then those they name, and so on: each such level is read together, so in a partial clone
    // a run fetches as many times as the files are deep, not once for each.
    while (queue.length > 0) {
      const level = queue.splice(0);
      base.ahead?.(wordsOf(level), FOLLOWED_BYTES);
      for (const next of level) {
        const runs = runWordsOf(next.text, programsFold);
        // Each word once: a second one in the same text names nothing the first did not.
        for (const word of new Set(next.text.split(WORD_SEPARATORS))) {
          for (const path of pathsOf(word, next.dir).map(nameOf)) {
            if (!isFollowable(path)) continue;
            const text = base.read(path);
            if (text === null) {
              // A program the text runs that the base does not hold (`[ -f tools/local.sh ] && sh tools/local.sh`): a turn
              // that adds it has the setup command run it. Taken from the directory the text runs in alone.
              if (runs.has(word) && path === runPathOf(word, next.cwd)) named.add(path);
              continue;
            }
            named.add(path);
            if (text === undefined || followed.has(path) || Buffer.byteLength(text) > FOLLOWED_BYTES) continue;
            if (text.includes("\0")) continue;
            followed.add(path);
            commands.push(...scriptCommandsOf(text, programsFold));
            queue.push({ text, dir: directoryOf(path), cwd: "" });
          }
        }
      }
    }
  }
  return { files: [...named].sort(), commands };
}

/**
 * The path `word` names, its leading `./` dropped, or null when it cannot be a gate file pattern: empty, absolute,
 * starting with `:` or `!`, or holding `\`, `*`, `?`, `[`, `]`, `{` or `}`. Its parts are not checked here: setupReach
 * skips a path with a `.git` one.
 */
function wordPath(word: string): string | null {
  let path = word;
  while (path.startsWith("./")) path = path.slice(2);
  if (path === "" || path.startsWith("/") || path.startsWith(":") || path.startsWith("!")) return null;
  if (/[\\*?[\]{}]/u.test(path)) return null;
  return path;
}

/** The directory of the file at `path`, "" for the root. */
const directoryOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/** An empty, `.` or `..` part of a path. */
const UNPLAIN_PART = /(?:^|\/)\.{0,2}(?:\/|$)/u;

/** True when `path` has no empty, `.` or `..` part. */
const plainPath = (path: string): boolean => !UNPLAIN_PART.test(path);

/** `path` from the directory `dir` below the root, relative to the root, or null when it leaves the root. */
function joinedPath(dir: string, path: string): string | null {
  // Most words of a large base: nothing to normalize.
  if (plainPath(path)) return `${dir}/${path}`;
  const joined = posix.normalize(posix.join(dir, path));
  return plainPath(joined) ? joined : null;
}

/**
 * The paths relative to the root that `word` can name in a text in the directory `dir` ("" for the root): the word
 * itself from the root, and from `dir` when it is below the root. None when the word cannot be a gate file pattern for
 * another reason than a `.git` part.
 */
function pathsOf(word: string, dir: string): string[] {
  const path = wordPath(word);
  if (path === null) return [];
  const paths: string[] = [];
  if (plainPath(path)) paths.push(path);
  const joined = dir === "" ? null : joinedPath(dir, path);
  if (joined !== null && !paths.includes(joined)) paths.push(joined);
  return paths;
}

/**
 * The path `word` names run from the directory `cwd` ("" for the root), or null when it cannot be a gate file pattern
 * for another reason than a `.git` part.
 */
function runPathOf(word: string, cwd: string): string | null {
  const path = wordPath(word);
  if (path === null) return null;
  if (cwd !== "") return joinedPath(cwd, path);
  return plainPath(path) ? path : null;
}

/**
 * The whole watch of a run: the scripts it compares, the package.json keys, and the default gate files with the run's
 * own patterns. `commands` are the gate commands and the setup command, whose scripts are compared alike.
 */
export function gateWatch(
  manifest: string | null,
  discovered: readonly string[],
  commands: readonly string[],
  patterns: readonly string[],
): GateWatch {
  return {
    scripts: watchedScripts(manifest, discovered, commands),
    keys: [...MANIFEST_KEYS],
    files: [...DEFAULT_GATE_FILES, ...patterns],
  };
}

/**
 * The top-level object of a package.json text, read as npm reads it (parseManifest), or null when it is absent, is not
 * JSON or is not an object.
 */
function objectOf(manifest: string | null): Record<string, unknown> | null {
  if (manifest === null) return null;
  let parsed: unknown;
  try {
    parsed = parseManifest(manifest);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** The `scripts` object of a package.json text, or null when it is absent, is not JSON or has none. */
function scriptsOf(manifest: string | null): Record<string, unknown> | null {
  const scripts = objectOf(manifest)?.scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return null;
  return scripts as Record<string, unknown>;
}

/** The scripts of `table` that `text` names, by the rules at the top of this file. */
function namesIn(text: string, table: Record<string, unknown>): string[] {
  const names: string[] = [];
  const implied: string[] = [];
  for (const word of text.split(WORD_SEPARATORS)) {
    if (word === "") continue;
    const prefix = RUNNER_PREFIXES.find((runner) => word.startsWith(runner));
    for (const candidate of prefix === undefined ? [word] : [word, word.slice(prefix.length)]) {
      names.push(candidate);
      implied.push(...(IMPLIED_SCRIPTS.get(candidate) ?? []));
      if (candidate.includes("*")) names.push(...Object.keys(table).filter((name) => globMatches(candidate, name)));
    }
  }
  return [...names.filter((name) => Object.hasOwn(table, name)), ...implied];
}

/**
 * True when `name` matches `pattern` as a whole, where `*` matches any characters and every other character itself,
 * compared by code point. It goes back only to the last `*`, so it takes at most the product of the two lengths in
 * steps, whatever the pattern: a command's text cannot make it slow.
 */
export function globMatches(pattern: string, name: string): boolean {
  const glob = [...pattern];
  const text = [...name];
  let at = 0;
  let next = 0;
  let star = -1;
  let resume = 0;
  while (next < text.length) {
    if (at < glob.length && glob[at] === "*") {
      star = at;
      at += 1;
      resume = next;
    } else if (at < glob.length && glob[at] === text[next]) {
      at += 1;
      next += 1;
    } else if (star !== -1) {
      at = star + 1;
      resume += 1;
      next = resume;
    } else {
      return false;
    }
  }
  while (at < glob.length && glob[at] === "*") at += 1;
  return at === glob.length;
}
