import type { Ports } from "../driver/ports.js";
import type { GateWatch } from "../driver/state.js";
import type { Git } from "../git.js";

// What a run may not change of how its gate runs, and how a change is found. The gate runs the base commit's text of
// its commands, but a command can call a package script by name (`npm run test:unit`) or read a file (a test runner's
// config), and those come from the work tree, which the agent edits. After each committed agent turn the driver asks
// the port this module builds what differs from the base; any difference stops the run for a person.
//
// What is compared, with a fixed depth and no model:
// - the watched package scripts: their exact text in the root package.json, a script that is absent counting as a
//   value. They are the discovered scripts and the scripts a gate command names, then every script one of those names,
//   and so on, each with its `pre` and `post` scripts. A name is a word of a command's text, the part of a word after
//   `npm:`, `pnpm:`, `yarn:` or `bun:`, `test` for npm's aliases `t` and `tst`, or every script a word with `*`
//   matches, `*` matching any characters; only names the base's package.json defines are followed.
// - the gate files: the paths that match DEFAULT_GATE_FILES or the run's own patterns and were added, removed, changed
//   or renamed in or out.
// What is not followed: a file a command executes or reads that no pattern lists, a file git ignores (node_modules
// among them), a workspace's own package.json, a script the base does not define, and configuration from outside the
// repository. docs/LIMITS.md says so.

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
  "conftest.py",
  "tox.ini",
  "noxfile.py",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Taskfile.yml",
  "Taskfile.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "biome.json",
  "biome.jsonc",
  "eslint.config.*",
  ".eslintrc*",
  ".prettierrc*",
  "prettier.config.*",
  "tsconfig*.json",
];

/** The prefixes of a word that runs a script by name, as `concurrently "npm:lint"` takes it. */
const RUNNER_PREFIXES = ["npm:", "pnpm:", "yarn:", "bun:"] as const;

/** npm's aliases of `npm test`. */
const TEST_ALIASES: ReadonlySet<string> = new Set(["t", "tst"]);

/** What separates the words of a command's text: blanks, quotes and the shell's operators. */
const WORD_SEPARATORS = /[\s'"`;&|()<>]+/u;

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
  const table = scriptsOf(manifest);
  if (table === null) return [];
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
 * The pathspecs that match `patterns`: one with no `/` matches the file name at any depth, one with `/` is relative to
 * the repository root, wherever git runs. `*` matches within a name, and case is ignored, as on a case-insensitive file
 * system.
 */
export function gateFilePathspecs(patterns: readonly string[]): string[] {
  return patterns.map((pattern) => `:(top,glob,icase)${pattern.includes("/") ? "" : "**/"}${pattern}`);
}

/**
 * The watched scripts whose text differs between the package.json texts `base` and `head`, each as
 * `package.json script "<name>"`. A file that is absent or is not JSON, or a script that is absent, counts as a value
 * of its own.
 */
export function scriptChanges(base: string | null, head: string | null, scripts: readonly string[]): string[] {
  const before = scriptsOf(base) ?? {};
  const after = scriptsOf(head) ?? {};
  const scriptText = (table: Record<string, unknown>, name: string): string =>
    JSON.stringify(Object.hasOwn(table, name) ? table[name] : null);
  return scripts
    .filter((name) => scriptText(before, name) !== scriptText(after, name))
    .map((name) => `package.json script ${JSON.stringify(name)}`);
}

/**
 * The driver's `gateChanges` port: what differs between the base and a turn's commit of the watched scripts in the
 * root package.json and of the gate files, scripts first. Throws when git cannot read it.
 */
export function createGateChangesPort(git: Pick<Git, "showFile" | "changedPaths">): Ports["gateChanges"] {
  return ({ root, base, commit, watch }) => [
    ...scriptChanges(
      git.showFile(root, base, "package.json"),
      git.showFile(root, commit, "package.json"),
      watch.scripts,
    ),
    ...git
      .changedPaths(root, base, commit, gateFilePathspecs(watch.files))
      .map((path) => `file ${JSON.stringify(path)}`),
  ];
}

/** The whole watch of a run: the scripts it compares and the default gate files with the run's own patterns. */
export function gateWatch(
  manifest: string | null,
  discovered: readonly string[],
  commands: readonly string[],
  patterns: readonly string[],
): GateWatch {
  return { scripts: watchedScripts(manifest, discovered, commands), files: [...DEFAULT_GATE_FILES, ...patterns] };
}

/** The `scripts` object of a package.json text, or null when it is absent, is not JSON or has none. */
function scriptsOf(manifest: string | null): Record<string, unknown> | null {
  if (manifest === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return null;
  }
  const scripts = typeof parsed === "object" && parsed !== null ? (parsed as { scripts?: unknown }).scripts : undefined;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return null;
  return scripts as Record<string, unknown>;
}

/** The scripts of `table` that `text` names, by the rules at the top of this file. */
function namesIn(text: string, table: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const word of text.split(WORD_SEPARATORS)) {
    if (word === "") continue;
    const prefix = RUNNER_PREFIXES.find((runner) => word.startsWith(runner));
    for (const candidate of prefix === undefined ? [word] : [word, word.slice(prefix.length)]) {
      names.push(candidate);
      if (TEST_ALIASES.has(candidate)) names.push("test");
      if (candidate.includes("*")) names.push(...Object.keys(table).filter((name) => globMatches(candidate, name)));
    }
  }
  return names.filter((name) => Object.hasOwn(table, name));
}

/** True when `name` matches `pattern`, where `*` matches any characters and every other character itself. */
function globMatches(pattern: string, name: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[\\^$.|?+()[\]{}]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "su").test(name);
}
