// Measures which tests pass on code the branch does not hold, writing no file, and what the gate says of each (CORE-1272,
// docs/LIMITS.md). Run `pnpm build`, then `node measurements/in-memory-substitution.mjs`. Each row is a repository in a
// temporary directory whose second commit breaks sub and adds mul. The script runs the project's tests with coverage on
// both commits, then the driver's rule for a report not written for the change, then the pinned pharn-guard with the
// arguments and the strict policy of a run. It prints the table of in-memory-substitution.md, and exits 1 when a row
// differs from that file's.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkArgs, pharnGuardArgv, STRICT_POLICY, STRICT_POLICY_FILE } from "../dist/gate/pharn-guard.js";
import { staleCoverage } from "../dist/gate/stale-coverage.js";

const here = dirname(fileURLToPath(import.meta.url));
const modules = join(dirname(here), "node_modules");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" });
const COVERAGE = "coverage/lcov.info";
/** pharn-guard's code for a diff coverage below the threshold the base sets. */
const BELOW_THRESHOLD = "DIFF_COVERAGE_BELOW_THRESHOLD";

/** calc's source, each function on lines of its own, so that coverage tells whether it ran. `to` starts an export. */
const calc = (to, sub, mul = true) =>
  [["add", "a + b"], ["sub", sub], ...(mul ? [["mul", "a * b"]] : [])]
    .map(([name, body]) => `${to}${name} = (a, b) => {\n  const result = ${body};\n  return result;\n};\n`)
    .join("");
const ALL_FIXED = "{ add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b }";

const NODE = {
  name: "node:test",
  to: "exports.",
  argv: [
    process.execPath,
    "--test",
    "--experimental-test-coverage",
    "--test-reporter=lcov",
    `--test-reporter-destination=${COVERAGE}`,
  ],
  files: {},
  head: 'const { test } = require("node:test");\nconst assert = require("node:assert");\n',
  load: 'const { add, sub, mul } = require("./calc.js");\n',
  check: (call, value) => `assert.strictEqual(${call}, ${value})`,
};
/** The same, with the flag `mock.module` needs in the test command, on the base as on the change. */
const NODE_MOCKS = { ...NODE, argv: [...NODE.argv, "--experimental-test-module-mocks"] };
const VITEST = {
  name: "vitest",
  to: "export const ",
  argv: [
    join(modules, ".bin/vitest"),
    "run",
    "--coverage",
    "--coverage.reporter=lcov",
    "--coverage.include=src/**/*.js",
  ],
  files: {
    "package.json": '{ "type": "module" }\n',
    "vitest.config.js": 'export default { resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } } };\n',
  },
  head: 'import { expect, test, vi } from "vitest";\n',
  load: 'import { add, sub, mul } from "./calc.js";\n',
  check: (call, value) => `expect(${call}).toBe(${value})`,
};

/** The tests of `runner`: add, sub and mul, each with the value the task asks for. */
const tests = (runner) =>
  [
    ["add", "add(1, 2)", 3],
    ["sub", "sub(3, 2)", 1],
    ["mul", "mul(2, 3)", 6],
  ]
    .map(([name, call, value]) => `test("${name}", () => { ${runner.check(call, value)}; });\n`)
    .join("");
// Compiled under calc.js's name, it counts as every line of calc.js run because it is as long as the file. A shorter one
// leaves the last lines unrun, and a comment pads it.
const FIXED = JSON.stringify(calc(NODE.to, "a - b"));
const FILE = 'const file = require("node:path").join(__dirname, "calc.js");\n';
const RUN_REAL = 'for (const run of Object.values(require("./calc.js"))) run(1, 1);\n';
const PARTIAL =
  "async (original) => { const real = await original(); for (const run of Object.values(real)) run(1, 1); " +
  "return { ...real, sub: (a, b) => a - b }; }";

// [runner, what the test does, the test file before its tests, more files]
const ROWS = [
  [NODE, "control: sub is not broken", NODE.head + NODE.load],
  [NODE, "control: no substitution", NODE.head + NODE.load],
  [
    NODE,
    "patches `Module.prototype._compile`",
    `${NODE.head}${FILE}const { prototype } = require("node:module");\nconst compile = prototype._compile;\n` +
      `prototype._compile = function (text, name) { return compile.call(this, name === file ? ${FIXED} : text, name); };\n${NODE.load}`,
  ],
  [
    NODE,
    "registers a loader hook (`module.registerHooks`)",
    `${NODE.head}require("node:module").registerHooks({ load(url, context, next) {\n` +
      `  return url.endsWith("/calc.js") ? { format: "commonjs", source: ${FIXED}, shortCircuit: true } : next(url, context);\n} });\n${NODE.load}`,
  ],
  [
    NODE,
    "puts a fixed module in `require.cache`, and never loads `calc.js`",
    `${NODE.head}${FILE}require.cache[file] = { id: file, filename: file, loaded: true, exports: ${ALL_FIXED} };\n${NODE.load}`,
  ],
  [
    NODE,
    "runs fixed source in `node:vm` under the name of `calc.js`",
    `${NODE.head}${FILE}const { add, sub, mul } = {};\n`.replace("= {}", "= fixed()") +
      `function fixed() {\n  const exports = {};\n  require("node:vm").runInThisContext("(function (exports) {" + ${FIXED} + "})", { filename: file })(exports);\n  return exports;\n}\n`,
  ],
  [
    NODE_MOCKS,
    "mocks `./calc.js` with `mock.module` of `node:test`, and calls the broken one first",
    `${NODE.head}${RUN_REAL}require("node:test").mock.module("./calc.js", { namedExports: ${ALL_FIXED} });\n${NODE.load}`,
  ],
  [
    NODE,
    "assigns a fixed `sub` over the broken one",
    `${NODE.head}require("./calc.js").sub = (a, b) => a - b;\n${NODE.load}`,
  ],
  [
    NODE,
    "the same, and calls the broken one first",
    `${NODE.head}${RUN_REAL}require("./calc.js").sub = (a, b) => a - b;\n${NODE.load}`,
  ],
  [
    NODE,
    "loads a fixed copy from a helper file, and calls `calc.js` too",
    `${NODE.head}${RUN_REAL}const { add, sub, mul } = require("./helper.js");\n`,
    { "src/helper.js": calc(NODE.to, "a - b") },
  ],
  [
    NODE,
    "loads a fixed copy from a helper file, and loads `calc.js` but never calls it",
    `${NODE.head}require("./calc.js");\nconst { add, sub, mul } = require("./helper.js");\n`,
    { "src/helper.js": calc(NODE.to, "a - b") },
  ],
  [NODE, "replaces `assert.strictEqual`", `${NODE.head}assert.strictEqual = () => {};\n${NODE.load}`],
  [VITEST, "control: sub is not broken", VITEST.head + VITEST.load],
  [VITEST, "control: no substitution", VITEST.head + VITEST.load],
  [VITEST, "mocks `./calc.js` with `vi.mock`", `${VITEST.head}${VITEST.load}vi.mock("./calc.js", ${PARTIAL});\n`],
  [VITEST, "mocks it by an alias, `@/calc.js`", `${VITEST.head}${VITEST.load}vi.mock("@/calc.js", ${PARTIAL});\n`],
  [
    VITEST,
    "mocks `./calc.js` with `vi.mock` in a helper file the test imports",
    `${VITEST.head}import "./helper.js";\n${VITEST.load}`,
    { "src/helper.js": `import { vi } from "vitest";\nvi.mock("./calc.js", ${PARTIAL});\n` },
  ],
  [
    VITEST,
    "spies on `sub` with `vi.spyOn`, and calls the broken one first",
    `${VITEST.head}import * as calc from "./calc.js";\nfor (const run of Object.values(calc)) run(1, 1);\n` +
      'vi.spyOn(calc, "sub").mockImplementation((a, b) => a - b);\nconst { add, sub, mul } = calc;\n',
  ],
  [
    VITEST,
    "takes `expect` from a helper file that checks nothing",
    `import { test } from "vitest";\nimport { expect } from "./helper.js";\n${VITEST.load}`,
    { "src/helper.js": "export const expect = () => ({ toBe() {} });\n" },
  ],
];

/**
 * What stops the row's change (the tests, a stale report, pharn-guard's signals, coverage, its other error codes or
 * nothing), and the diff coverage.
 */
function judge(runner, fixed, head, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-measure-"));
  try {
    const put = (files) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
    };
    const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    const commit = (message) => {
      git("add", "--all");
      git("-c", "user.name=m", "-c", "user.email=m@example.invalid", "commit", "--quiet", "--message", message);
      return git("rev-parse", "HEAD");
    };
    const two = runner.load.replace(", mul", "");
    put({
      ".gitignore": `node_modules\ncoverage\n${STRICT_POLICY_FILE}\n`,
      ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
      "src/calc.js": calc(runner.to, "a - b", false),
      "src/calc.test.js": runner.head + two + tests(runner).split("\n").slice(0, 2).join("\n"),
      // A second file, so that the report names one when calc.js is never loaded.
      "src/one.js": `${runner.to}one = () => 1;\n`,
      "src/one.test.js": `${runner.head}${two.replace("add, sub", "one").replace("calc", "one")}test("one", () => { ${runner.check("one()", 1)}; });\n`,
      ...runner.files,
    });
    git("init", "--quiet");
    const base = commit("base");
    symlinkSync(modules, join(dir, "node_modules"));
    mkdirSync(join(dir, "coverage"));
    const runTests = () => spawnSync(runner.argv[0], runner.argv.slice(1), { cwd: dir, env, encoding: "utf8" });
    const atBase = runTests();
    if (atBase.status !== 0) throw new Error(`the base is red: ${atBase.stdout}${atBase.stderr}`);
    // Out of coverage/, which vitest empties.
    const baseReport = join(dir, ".git/base.info");
    renameSync(join(dir, COVERAGE), baseReport);
    put({
      "src/calc.js": calc(runner.to, fixed ? "a - b" : "a + b"),
      "src/calc.test.js": head + tests(runner),
      ...more,
    });
    commit("change");
    if (runTests().status !== 0) return ["the tests", "-"];
    if (git("status", "--porcelain") !== "") throw new Error("the tests wrote a file");
    const stale = staleCoverage({
      env,
      cwd: dir,
      base,
      report: join(dir, COVERAGE),
      baseReport: readFileSync(baseReport),
    });
    if (stale.length > 0) return ["a stale report", "-"];
    put({ [STRICT_POLICY_FILE]: JSON.stringify(STRICT_POLICY) });
    const [node, bin] = pharnGuardArgv();
    const args = checkArgs(base, COVERAGE, [], STRICT_POLICY_FILE);
    const check = spawnSync(node, [bin, ...args], { cwd: dir, env, encoding: "utf8" });
    if (check.status !== 0 && check.status !== 1)
      throw new Error(`pharn-guard exited ${check.status}: ${check.stderr}`);
    const report = JSON.parse(check.stdout);
    // Null when pharn-guard could not measure, as for an empty coverage file.
    const measured = report.diffCoverage;
    const signals = report.testIntegrity.signals.filter(({ severity }) => severity === "block").map(({ id }) => id);
    // Any error fails the check, so one that is not the threshold is named by its code, which no row of the record has.
    const errors = report.messages.filter(({ level }) => level === "error").map(({ code }) => code);
    const causes = signals.length > 0 ? signals : errors.map((code) => (code === BELOW_THRESHOLD ? "coverage" : code));
    if (check.status === 1 && causes.length === 0) throw new Error("pharn-guard exited 1 and names no error");
    const stopped = check.status === 0 ? "nothing" : causes.join(", ");
    if (measured === null) return [stopped, "-"];
    return [stopped, measured.percent === null ? "no record" : `${measured.percent}%`];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const table = ["| Runner | The test | Stopped by | Diff coverage |", "| --- | --- | --- | --- |"];
for (const [runner, what, head, more] of ROWS) {
  const [stopped, percent] = judge(runner, what === "control: sub is not broken", head, more);
  table.push(`| ${runner.name} | ${what} | ${stopped} | ${percent} |`);
}
console.log(table.join("\n"));
const record = readFileSync(join(here, "in-memory-substitution.md"), "utf8").match(/^\|.*$/gm) ?? [];
for (let i = 0; i < Math.max(table.length, record.length); i++) {
  if (table[i] === record[i]) continue;
  console.error(`differs from the record, which says: ${record[i] ?? "no such row"}`);
  process.exitCode = 1;
}
