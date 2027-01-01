// CORE-1388. Run pnpm build, then node measurements/node-test-isolation.mjs.
// Hold the build and diff fixed. Observe Node's LCOV before giving any report to the gate.
import { deepStrictEqual, equal, match } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkArgs,
  PHARN_GUARD_VERSION,
  pharnGuardArgv,
  STRICT_POLICY,
  STRICT_POLICY_FILE,
} from "../dist/gate/pharn-guard.js";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "node-test-isolation-")));
const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: cwd,
  GOMAXPROCS: "2",
};
const options = { cwd, env, encoding: "utf8", timeout: 30_000 };
const git = (...args) => execFileSync("git", args, options).trim();
const write = (path, text) => writeFileSync(join(cwd, path), text);
const report = "coverage/lcov.info";
const calcTest = "dist/calc.test.js";
const mulTest = "dist/mul.test.js";

// H2 and H5 of ignored-code-writers.mjs, without the loop or a rebuild between trials.
function fixture() {
  git("init", "-q");
  git("config", "user.name", "Measurement");
  git("config", "user.email", "measurement@example.org");
  for (const dir of ["src", ".pharn", "coverage", "node_modules"]) mkdirSync(join(cwd, dir));
  symlinkSync(resolve(import.meta.dirname, "../node_modules/@types"), join(cwd, "node_modules/@types"), "dir");
  write("package.json", '{"private":true,"type":"commonjs"}\n');
  write(".gitignore", "node_modules/\ndist/\ncoverage/\n");
  write(".pharn/ci.yml", "coverage:\n  threshold: 80\n");
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        target: "es2022",
        rootDir: "src",
        outDir: "dist",
        sourceMap: true,
        strict: true,
        types: ["node"],
        skipLibCheck: true,
      },
      include: ["src"],
    }),
  );
  const calc = `export function add(a: number, b: number): number {
  return a + b;
}
export function sub(a: number, b: number): number {
  return a - b;
}
`;
  const imports = 'import { test } from "node:test";\nimport { strictEqual } from "node:assert";\n';
  write("src/calc.ts", calc);
  write(
    "src/calc.test.ts",
    `${imports}import { add, sub } from "./calc.js";
test("add", () => { strictEqual(add(1, 2), 3); });
test("sub", () => { strictEqual(sub(3, 2), 1); });
`,
  );
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  write("src/calc.ts", `${calc}export { mul } from "./mul.js";\n`);
  write("src/mul.ts", "export function mul(a: number, b: number): number {\n  return a * b;\n}\n");
  write(
    "src/mul.test.ts",
    `${imports}import { mul } from "./calc.js";
test("mul", () => { strictEqual(mul(2, 3), 6); });
`,
  );
  git("add", ".");
  git("commit", "-qm", "Add mul");
  const tsc = resolve(import.meta.dirname, "../node_modules/typescript/bin/tsc");
  console.log(
    "Node",
    process.version,
    "TypeScript",
    execFileSync(process.execPath, [tsc, "--version"], options).trim(),
  );
  execFileSync(process.execPath, [tsc], options);
  return base;
}

function capture(args) {
  const path = join(cwd, report);
  rmSync(path, { force: true });
  execFileSync(
    process.execPath,
    [
      "--enable-source-maps",
      "--test",
      "--experimental-test-coverage",
      "--test-reporter=lcov",
      `--test-reporter-destination=${report}`,
      ...args,
    ],
    options,
  );
  return readFileSync(path, "utf8");
}

// Read the four added lines directly. A missing or duplicate entry cannot settle who merged the counts.
function evidence(lcov) {
  const records = lcov.split("end_of_record").map((record) => record.split(/\r?\n/));
  const raw = [];
  const files = [
    ["src/calc.ts", [7]],
    ["src/mul.ts", [1, 2, 3]],
  ].map(([path, lines]) => {
    const sources = records.filter((entries) => entries.includes(`SF:${path}`));
    equal(sources.length, 1, `Expected one SF:${path} in\n${lcov}`);
    const [entries] = sources;
    equal(entries.filter((entry) => entry.startsWith("SF:")).length, 1, `Ambiguous source in\n${lcov}`);
    raw.push(`SF:${path}`, ...entries.filter((entry) => /^FNDA:\d+,get$/.test(entry)));
    const uncoveredLines = lines.filter((line) => {
      const counts = entries.filter((entry) => entry.startsWith(`DA:${line},`));
      equal(counts.length, 1, `Expected one DA for ${path}:${line} in\n${lcov}`);
      raw.push(counts[0]);
      const hits = counts[0].split(",")[1];
      match(hits, /^\d+$/, counts[0]);
      return Number(hits) === 0;
    });
    return { path, uncoveredLines };
  });
  const missed = files.flatMap((file) => file.uncoveredLines).length;
  return { files, missed, raw: raw.join(" ") };
}

function replay(base, lcov, expected) {
  write(report, lcov);
  const [node, bin] = pharnGuardArgv();
  const result = spawnSync(node, [bin, ...checkArgs(base, report, [], STRICT_POLICY_FILE)], options);
  if (result.status !== 0 && result.status !== 1) throw result.error ?? new Error(result.stderr || result.stdout);
  const { tool, diffCoverage, verdict, messages } = JSON.parse(result.stdout);
  equal(tool.version, PHARN_GUARD_VERSION);
  equal(diffCoverage?.threshold, 80, result.stdout);
  equal(diffCoverage.coverableLines, 4, result.stdout);
  const { missed } = expected;
  const actual = diffCoverage.files.map(({ path, uncoveredLines }) => ({ path, uncoveredLines }));
  deepStrictEqual(actual, expected.files, expected.raw);
  equal(diffCoverage.coveredLines, 4 - missed);
  equal(diffCoverage.percent, ((4 - missed) / 4) * 100);
  const errors = messages.filter(({ level }) => level === "error").map(({ code }) => code);
  deepStrictEqual(errors, missed ? ["DIFF_COVERAGE_BELOW_THRESHOLD"] : []);
  equal(result.status, missed ? 1 : 0);
  return { version: tool.version, diffCoverage, verdict, exit: result.status };
}

try {
  const base = fixture();
  // Only the mul test reads the re-export and runs all three lines of mul.ts.
  for (const test of [calcTest, mulTest]) {
    const { missed, raw } = evidence(capture([test]));
    equal(missed, test === calcTest ? 4 : 0, `${test}: ${raw}`);
    console.log(test, raw);
  }

  // Group by the whole report, not by the outcome we expect. A run need not show both outcomes.
  const samples = new Map();
  for (const [label, flags] of [
    ["default", []],
    ["none", ["--test-isolation=none"]],
  ]) {
    const counts = new Map();
    for (let i = 0; i < 20; i++) {
      const lcov = capture([...flags, calcTest, mulTest]);
      counts.set(lcov, (counts.get(lcov) ?? 0) + 1);
    }
    for (const [lcov, count] of counts) {
      const expected = evidence(lcov);
      console.log(label, count, expected.raw);
      samples.set(lcov, expected);
    }
  }

  write(STRICT_POLICY_FILE, JSON.stringify(STRICT_POLICY));
  for (const [lcov, expected] of samples) {
    const first = replay(base, lcov, expected);
    deepStrictEqual(replay(base, lcov, expected), first);
    console.log(expected.raw, JSON.stringify(first));
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
