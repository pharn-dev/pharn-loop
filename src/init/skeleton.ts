// The files of a new Node project that `pharn-loop init --new` writes, so that a run can start from an empty repository
// (CORE-1925): a test command that passes and writes the coverage and JUnit reports, one source file and one test of it.
// It is a fixed template, and no model writes it: the commit that holds it is the base that judges the first run.
//
// - vitest, since the swap check reads only vitest, jest and pytest. The test script is one simple command, its glob quoted
//   so that sh does not expand it, or the check could not add test files to it.
// - One test that passes: with none, vitest exits 1, there is no coverage to report, and `--test-first auto` is off.
// - The versions are the ones this package is tested with, from its own package.json (src/version.ts).

/** The texts of the new project's files, by their path relative to the repository root, but for its `.gitignore`. */
export interface Skeleton {
  manifest: string;
  files: Readonly<Record<string, string>>;
}

/** The versions of the test tools the new project gets. */
export interface SkeletonVersions {
  vitest: string;
  coverageV8: string;
}

/** The command that installs the new project's packages before its gate, and the reports its test script writes. */
export const SKELETON_SETUP = "npm ci";
export const SKELETON_COVERAGE = "coverage/lcov.info";
export const SKELETON_JUNIT = "reports/junit.xml";

/** What git ignores in the new project, with no `/` at the end: a link of the name counts too (CORE-1599). */
export const SKELETON_IGNORED: readonly string[] = ["node_modules", "coverage", "reports"];

export const IGNORE_FILE = ".gitignore";
const SOURCE = "src/index.js";
const TEST = "test/index.test.js";
/** Every path of the skeleton but package.json, which init writes in other projects too. */
export const SKELETON_PATHS: readonly string[] = [IGNORE_FILE, SOURCE, TEST];

const NAME = "my-project";

const TEST_SCRIPT =
  "vitest run --coverage.enabled --coverage.provider=v8 --coverage.reporter=lcov '--coverage.include=src/**' " +
  `--reporter=default --reporter=junit --outputFile.junit=${SKELETON_JUNIT}`;

/** The new project's package.json, with no pin of pharn-loop yet, its source file and its test. */
export function skeletonOf({ vitest, coverageV8 }: SkeletonVersions): Skeleton {
  const manifest = {
    name: NAME,
    version: "0.0.0",
    private: true,
    type: "module",
    scripts: { test: TEST_SCRIPT },
    devDependencies: { "@vitest/coverage-v8": coverageV8, vitest },
  };
  return {
    manifest: `${JSON.stringify(manifest, null, 2)}\n`,
    files: {
      [SOURCE]: `/** The project's name. A first file with a test that passes: replace both with your own. */\nexport const projectName = () => "${NAME}";\n`,
      [TEST]:
        'import { expect, test } from "vitest";\nimport { projectName } from "../src/index.js";\n\n' +
        `test("the project has a name", () => {\n  expect(projectName()).toBe("${NAME}");\n});\n`,
    },
  };
}

/** True when `line` of a `.gitignore` takes the directory `name` at the root back in: `!name`, or a pattern that matches it. */
function takesBack(line: string, name: string): boolean {
  if (!line.startsWith("!")) return false;
  const pattern = line
    .slice(1)
    .trimEnd()
    .replace(/^(?:\/|\*\*\/)/, "")
    .replace(/\/$/, "");
  // Any one character for a set in brackets: a line too many is harmless, one too few leaves a report git does not ignore.
  const source = pattern
    .replace(/\[[^\]]*\]/g, "?")
    .replace(/[\\^$.|+()[\]{}]/g, "\\$&")
    .replace(/\*+/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${source}$`).test(name);
}

/**
 * The `.gitignore` of the new project: the one that is there, `existing`, as it is, with each line of SKELETON_IGNORED at
 * its end that it lacks, or that a later line takes back. git goes by the last line that matches.
 */
export function withIgnored(existing: string | null): string {
  const text = existing ?? "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const missing = SKELETON_IGNORED.filter((name) => {
    const at = lines.lastIndexOf(name);
    return at === -1 || lines.slice(at + 1).some((line) => takesBack(line, name));
  });
  if (missing.length === 0) return text;
  const start = text === "" || text.endsWith("\n") ? text : `${text}${eol}`;
  return start + missing.map((line) => `${line}${eol}`).join("");
}

/** What the root of a repository with no code may hold: git's own, what a host creates a repository with, agents' files. */
const NO_CODE: ReadonlySet<string> = new Set([
  ".git",
  ".DS_Store",
  IGNORE_FILE,
  ".gitattributes",
  "CLAUDE.md",
  "AGENTS.md",
  ".claude",
  ".agents",
  ".codex",
  ".pharn",
]);
/** A readme, in any language when its ending says it is a text, and a license, by its name: `license-server` is code. */
const TEXT = "\\.(?:md|markdown|txt|rst|adoc|asciidoc|org)";
const LICENSES = "mit|apache|bsd|isc|mpl|gpl|lgpl|agpl|cc0|zlib|boost|unlicense";
const README_OR_LICENSE = new RegExp(
  `^(?:readme(?:(?:[._-][a-z_-]+)?${TEXT})?|licen[cs]e(?:-(?:${LICENSES})(?:-[\\d.]*\\d)?(?:-clause)?)?(?:${TEXT})?)$`,
  "i",
);

/**
 * The names among `names`, the entries of a repository's root, that make it one with code: none when it is empty but for
 * a readme, a license, git's files and agents' files. A closed list, so a name it does not know counts as code.
 */
export function codeIn(names: Iterable<string>): string[] {
  return [...names].filter((name) => !NO_CODE.has(name) && !README_OR_LICENSE.test(name)).sort();
}
