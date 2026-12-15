// Measures what the size limits of a fix prompt hold (src/driver/prompt.ts): how many failures of real tools are in the
// end of their output, and how many fix objects of the pinned pharn-guard fit. Run `pnpm build`, then
// `node measurements/fix-prompt-limits.mjs`. It works in a temporary directory and prints the tables of
// fix-prompt-limits.md.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tailText } from "../dist/driver/tail.js";
import { checkArgs, pharnGuardArgv, redFixes } from "../dist/gate/pharn-guard.js";

const LIMITS = [1024, 2048, 4096, 8192, 16384];
const COUNTS = [1, 5, 20, 50];
const modules = join(dirname(dirname(fileURLToPath(import.meta.url))), "node_modules");
const numbers = (count) => Array.from({ length: count }, (_, index) => index + 100);

function inDirectory(files, work) {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-measure-"));
  try {
    const put = (name, text) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    };
    for (const [name, text] of Object.entries(files)) put(name, text);
    return work(dir, put);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The standard output of `argv`, run in `dir`, which must exit with `expected`. */
function run(dir, argv, expected) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== expected) throw new Error(`${argv.join(" ")} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

// Each tool fails on `count` things. `mark` is in what it says about failure `n` and nowhere else: tools also print the
// lines around a failure, which belong to its neighbours.
const body = (n) => `  const value = { id: ${n}, name: "got-${n}" };\n  `;
const TOOLS = {
  vitest: {
    files: (count) => ({
      "a.test.js": `import { expect, test } from "vitest";\n${numbers(count)
        .map((n) => `test("case ${n}", () => {\n${body(n)}expect(value.name).toBe("want-${n}");\n});\n`)
        .join("")}`,
    }),
    argv: [join(modules, ".bin/vitest"), "run"],
    mark: (n) => `expected 'got-${n}'`,
  },
  "node --test": {
    files: (count) => ({
      "a.test.mjs": `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${numbers(count)
        .map((n) => `test("case ${n}", () => {\n${body(n)}assert.equal(value.name, "want-${n}");\n});\n`)
        .join("")}`,
    }),
    argv: [process.execPath, "--test"],
    mark: (n) => `actual: 'got-${n}'`,
  },
  tsc: {
    files: (count) => ({
      "a.ts": numbers(count)
        .map((n) => `export const a${n}: number = lost_${n};\n`)
        .join(""),
    }),
    argv: [join(modules, ".bin/tsc"), "--noEmit", "--ignoreConfig", "a.ts"],
    mark: (n) => `'lost_${n}'`,
  },
  "biome lint": {
    files: (count) => ({
      "a.js": numbers(count)
        .map((n) => `if (lost_${n} == 1) f(${n});\n`)
        .join(""),
      "biome.json": `{ "linter": { "rules": { "suspicious": { "noDoubleEquals": "error" } } } }`,
    }),
    argv: [join(modules, ".bin/biome"), "lint", "a.js"],
    mark: (n) => `a.js:${n - 99}:`,
  },
};

console.log(`| Tool | Failures | Output, bytes | ${LIMITS.map((limit) => `In the last ${limit}`).join(" | ")} |`);
console.log(`| --- | ---: | ---: | ${LIMITS.map(() => "---:").join(" | ")} |`);
for (const [tool, { files, argv, mark }] of Object.entries(TOOLS)) {
  for (const count of COUNTS) {
    const output = inDirectory(files(count), (dir) => {
      symlinkSync(modules, join(dir, "node_modules"));
      // As a gate command runs: with no terminal, and both streams read.
      const result = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
      if (result.status === 0 || result.status === null) throw new Error(`${tool} exited ${result.status}`);
      return Buffer.from(result.stdout + result.stderr);
    });
    const held = LIMITS.map((limit) => {
      const tail = tailText(output, limit);
      return numbers(count).filter((n) => tail.includes(mark(n))).length;
    });
    console.log(`| ${tool} | ${count} | ${output.length} | ${held.join(" | ")} |`);
  }
}

/** The fix objects of a change that leaves `count` files uncovered, or deletes `count` test files. */
function fixesOf(kind, count) {
  const source = (n) => `src/features/billing/invoice-${n}.js`;
  const testFile = (n) => `test/features/billing/invoice-${n}.test.js`;
  const start = {
    ".pharn/ci.yml": "coverage:\n  threshold: 80\ntest_integrity:\n  mode: block\n",
    ...(kind === "deleted" &&
      Object.fromEntries(
        numbers(count).map((n) => [testFile(n), 'import { test } from "node:test";\ntest("a", () => {});\n']),
      )),
  };
  return inDirectory(start, (dir, put) => {
    const identity = ["-c", "user.name=m", "-c", "user.email=m@example.invalid", "-c", "commit.gpgsign=false"];
    const git = (...args) => run(dir, ["git", ...identity, ...args], 0);
    const commit = () => {
      git("add", "--all");
      git("commit", "--quiet", "--no-verify", "--message", "m");
    };
    git("init", "--quiet");
    commit();
    const base = git("rev-parse", "HEAD").trim();
    if (kind === "deleted") git("rm", "--quiet", "-r", "test");
    else for (const n of numbers(count)) put(source(n), "export const a = 1;\nexport const b = 2;\n");
    put("README.md", "r\n");
    commit();
    const uncovered = (n) => `SF:${source(n)}\nDA:1,0\nDA:2,0\nend_of_record\n`;
    put("lcov.info", kind === "deleted" ? "SF:x.js\nDA:1,1\nend_of_record\n" : numbers(count).map(uncovered).join(""));
    put("report.json", run(dir, [...pharnGuardArgv(), ...checkArgs(base, "lcov.info")], 1));
    return redFixes(join(dir, "report.json")).fixes.map((line) => Buffer.byteLength(line) + 1);
  });
}

console.log(`\n| Red check | Fix objects | Bytes | ${LIMITS.map((limit) => `Whole in ${limit}`).join(" | ")} |`);
console.log(`| --- | ---: | ---: | ${LIMITS.map(() => "---:").join(" | ")} |`);
for (const [kind, name] of [
  ["uncovered", "uncovered files"],
  ["deleted", "deleted test files"],
]) {
  for (const count of COUNTS) {
    const sizes = fixesOf(kind, count);
    const whole = LIMITS.map((limit) => {
      let used = 0;
      let fit = 0;
      for (const size of sizes) {
        used += size;
        if (used > limit) break;
        fit++;
      }
      return fit;
    });
    const total = sizes.reduce((sum, size) => sum + size, 0);
    console.log(`| ${count} ${name} | ${sizes.length} | ${total} | ${whole.join(" | ")} |`);
  }
}
