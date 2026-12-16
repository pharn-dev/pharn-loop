#!/usr/bin/env node
// A small test runner for driver tests: the project's test command, with a JUnit XML report as vitest writes one.
// Usage: node fake-test-runner.mjs <junit report>. In its working directory it loads every file named *.test.mjs, in
// path order, outside .git and node_modules. A file registers its tests with the global `test(name, fn)`. A file that
// does not load is one failed test case named after the file, as vitest reports it; a test that throws is a failed test
// case. Each failure's `type` is the error's name and its `message` the error's message, with its code when it has one:
// an assertion of node:assert is an AssertionError, a missing module an Error with the code ERR_MODULE_NOT_FOUND, a file
// that does not parse a SyntaxError. It writes the report, then exits 1 when a test failed, else 0, also with no test.
import { readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const report = process.argv[2];
// Thrown, not exited: Node prints it and the runner ends with a non-zero code before any test runs.
if (report === undefined) throw new Error("usage: fake-test-runner.mjs <junit report>");

/** The test files under `dir`, relative to the working directory, in path order. */
function testFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(path));
    else if (entry.name.endsWith(".test.mjs")) found.push(relative(process.cwd(), path));
  }
  return found.sort();
}

function xmlText(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function failureOf(error) {
  const name = error instanceof Error ? error.name : "Error";
  const code = typeof error?.code === "string" ? ` (${error.code})` : "";
  const message = `${error instanceof Error ? error.message : String(error)}${code}`;
  return `<failure type="${xmlText(name)}" message="${xmlText(message)}">${xmlText(message)}</failure>`;
}

const cases = [];
for (const file of testFiles(process.cwd())) {
  const tests = [];
  globalThis.test = (name, fn) => tests.push({ name, fn });
  try {
    await import(pathToFileURL(join(process.cwd(), file)).href);
  } catch (error) {
    cases.push({ file, name: file, failure: failureOf(error) });
    continue;
  }
  for (const { name, fn } of tests) {
    try {
      await fn();
      cases.push({ file, name, failure: null });
    } catch (error) {
      cases.push({ file, name, failure: failureOf(error) });
    }
  }
}

const failed = cases.filter((entry) => entry.failure !== null).length;
const body = cases
  .map(
    ({ file, name, failure }) =>
      `  <testcase classname="${xmlText(file)}" name="${xmlText(name)}">${failure ?? ""}</testcase>\n`,
  )
  .join("");
writeFileSync(
  report,
  `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites tests="${cases.length}" failures="${failed}">\n${body}</testsuites>\n`,
);
process.stdout.write(`${cases.length} tests, ${failed} failed\n`);
process.exitCode = failed > 0 ? 1 : 0;
