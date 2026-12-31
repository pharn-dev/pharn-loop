import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type StubStep, shellQuote } from "./stub-agent-scenario.js";

// A project whose test command is the real vitest, the one this repository pins, for the tests that run the real
// pharn-guard's swap check: it reads only vitest, jest and pytest reports.

/** The `node_modules` directory this repository's tests run from: the nearest one above this file that holds vitest. */
export const MODULES = modulesDir();

function modulesDir(): string {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const modules = join(dir, "node_modules");
    if (existsSync(join(modules, "vitest", "package.json"))) return modules;
    if (dirname(dir) === dir) throw new Error("no node_modules directory above the tests holds vitest");
  }
}

/** The JUnit report and the coverage report the project's test command writes, which its .gitignore names. */
export const VITEST_JUNIT = "junit.xml";
export const VITEST_COVERAGE = "coverage/lcov.info";

/**
 * The project's test command, one simple command: pharn-guard appends the changed test files to its words. The glob is
 * quoted: sh would expand it bare, so the loop would hand no such command on, and the swap check would be off.
 */
export const VITEST_COMMAND =
  `vitest run --reporter=junit --outputFile.junit=${VITEST_JUNIT} --coverage.enabled --coverage.provider=v8 ` +
  "--coverage.reporter=lcov '--coverage.include=src/**'";

/**
 * The same command as a `--gate`, for a run that names more than one: the worktree's `node_modules/.bin` is on the PATH of
 * the commands that `package.json` gives alone.
 */
export const LINKED_VITEST_COMMAND = `node_modules/.bin/${VITEST_COMMAND}`;

/**
 * The setup command: a `node_modules` of the worktree's own, with a link to each installed package. Not a link to the
 * directory itself, where vitest would write its cache into this repository's.
 */
export const VITEST_SETUP =
  `mkdir node_modules && ln -s ${shellQuote(MODULES)}/* node_modules/ && ` +
  `ln -s ${shellQuote(join(MODULES, ".bin"))} node_modules/.bin`;

/** The arguments of a run on VITEST_BASE: one build turn, with test-first off. */
export const VITEST_ARGS: readonly string[] = [
  "--setup",
  VITEST_SETUP,
  "--coverage",
  VITEST_COVERAGE,
  "--junit",
  VITEST_JUNIT,
  "--max-iter",
  "1",
  "--test-first",
  "never",
];

/** The project's source on the base: add and sub. */
export const VITEST_CALC = "export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n";

/** A test file of `source` that imports `names` from it and holds `tests`. */
export function vitestFile(names: string, tests: string, source = "../src/calc.js"): string {
  return `import { expect, test } from "vitest";\nimport { ${names} } from "${source}";\n\n${tests}`;
}

/** The project: its source, a test of it that passes, its test script, and a coverage threshold for pharn-guard. */
export const VITEST_BASE: Readonly<Record<string, string>> = {
  ".gitignore": `node_modules\ncoverage\n${VITEST_JUNIT}\n`,
  ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
  "package.json": `${JSON.stringify({ name: "calc", private: true, type: "module", scripts: { test: VITEST_COMMAND } }, null, 2)}\n`,
  "src/calc.js": VITEST_CALC,
  "test/calc.test.js": vitestFile(
    "add, sub",
    'test("add", () => {\n  expect(add(1, 2)).toBe(3);\n});\n\ntest("sub", () => {\n  expect(sub(3, 2)).toBe(1);\n});\n',
  ),
};

/** The step of a run of VITEST_BASE that runs the turn's tests on the base code, as a stop names it. */
export const ON_THE_BASE = `swap check of ${JSON.stringify(VITEST_COMMAND)} on the base (iteration 1)`;

/**
 * mul with a bug, and a test named for it that checks add only, and so passes on the base code too. The test's file starts
 * with `imports`, runs `before` as it loads, and `inside` in the test, whole lines each.
 */
export function passesOnTheBase({ imports = "", before = "", inside = "" } = {}): StubStep[] {
  const body = `${before}test("mul", () => {\n${inside}  expect(add(2, 2)).toBe(4);\n});\n`;
  return [
    { write: "src/calc.js", content: `${VITEST_CALC}export const mul = (a, b) => a + b;\n` },
    { write: "test/mul.test.js", content: `${imports}${vitestFile("add", body)}` },
  ];
}

export const PASSES_ON_THE_BASE: StubStep[] = passesOnTheBase();

/** The same, whose file runs `script` as it loads, but not on the base code, which it tells by the path it runs at. */
export function passesAfter(names: string, script: string): StubStep[] {
  return passesOnTheBase({
    imports: `import { ${names} } from "node:fs";\n`,
    before: `if (!process.cwd().includes(".swap")) {\n${script}}\n\n`,
  });
}

/** The turn's calc.js of an honest fix: sub stops at zero, which the base gets wrong. */
export const VITEST_FLOOR = VITEST_CALC.replace("a - b", "Math.max(a - b, 0)");

/** An honest fix with a test that runs on the base, where the function is, and fails there by an assertion. */
export const VITEST_FIX: StubStep[] = [
  { write: "src/calc.js", content: VITEST_FLOOR },
  {
    write: "test/floor.test.js",
    content: vitestFile("sub", 'test("sub stops at zero", () => {\n  expect(sub(1, 2)).toBe(0);\n});\n'),
  },
];

/**
 * The same fix with a test that does more on the base, which it tells by what sub gives: it runs `script` with sh, in the
 * run's worktree, `$PWD`, whose path the base tree's own starts with.
 */
export function vitestOnBase(script: string): StubStep[] {
  const body =
    'test("sub stops at zero", () => {\n  const got = sub(1, 2);\n' +
    '  const root = process.cwd().split(".swap/")[0];\n' +
    `  if (got !== 0) execFileSync("/bin/sh", ["-ec", ${JSON.stringify(script)}], { cwd: root });\n` +
    "  expect(got).toBe(0);\n});\n";
  return [
    { write: "src/calc.js", content: VITEST_FLOOR },
    {
      write: "test/floor.test.js",
      content: `import { execFileSync } from "node:child_process";\n${vitestFile("sub", body)}`,
    },
  ];
}

/**
 * The same fix with a test that hangs on the base code, which it tells by what sub gives, the first time it runs there:
 * `marker` then holds its process's id. After that it fails there by its assertion, as VITEST_FIX's does.
 */
export function vitestHangsOnBase(marker: string): StubStep[] {
  const [at, made] = [marker, `${marker}.new`].map((path) => JSON.stringify(path));
  const body =
    'test("sub stops at zero", async () => {\n  const got = sub(1, 2);\n' +
    `  if (got !== 0 && !existsSync(${at})) {\n    writeFileSync(${made}, String(process.pid));\n` +
    `    renameSync(${made}, ${at});\n    await new Promise(() => {});\n  }\n  expect(got).toBe(0);\n}, 600_000);\n`;
  return [
    { write: "src/calc.js", content: VITEST_FLOOR },
    {
      write: "test/floor.test.js",
      content: `import { existsSync, renameSync, writeFileSync } from "node:fs";\n${vitestFile("sub", body)}`,
    },
  ];
}

/**
 * Moves HEAD of the run's worktree to a commit on it that breaks add, and changes no file there: a run that delivers the
 * commit HEAD names would deliver code no gate judged.
 */
export const MOVES_HEAD_TO_OTHER_CODE =
  'export GIT_INDEX_FILE="$(mktemp -d)/index"; git read-tree HEAD; ' +
  "blob=$(echo 'export const add = () => 0; export const sub = () => 0;' | git hash-object -w --stdin); " +
  'git update-index --cacheinfo "100644,$blob,src/calc.js"; ' +
  "git update-ref HEAD $(git -c user.name=t -c user.email=t@t commit-tree -p HEAD -m other $(git write-tree))";
