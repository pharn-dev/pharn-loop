import { lstatSync, readFileSync } from "node:fs";
import type { TestCounts } from "../driver/state.js";
import { clearCoverage, reportInside } from "./pharn-guard.js";

// The test runner's results, read from the JUnit XML reports the run names (`--junit`): how many test cases ran, how
// many failed, and how each failure failed. The driver decides from these counts alone and never reads a report.
//
// What counts as red. Before the build turn, a failing test is red when it failed on an assertion, or because the code
// it tests does not exist yet: a module or an export it imports is missing, a function it calls is not defined. A test
// file that does not load because of its own syntax error is not red: it detects nothing. Each failure is classified
// from the runner's result alone, never from the agent's words: first from the `type` attribute of its <failure> or
// <error> element, the error's class as the runner names it, then, for a runner that names no class there (vitest's
// "Error" for a file that did not load, node:test's "testCodeFailure"), from fixed markers in its `message` attribute
// and its text, in this order: a syntax error, an assertion, a missing module or name. A failure none of them names is
// `other`, and is not red: the loop never takes an unknown failure for proof. The types and markers are those that
// vitest 5, node:test (Node 24), Jest and pytest write; test/unit/junit.test.ts holds a report of each case.

/** Error classes that mean an assertion failed. */
const ASSERTION_TYPE = /(?:^|\.)(?:\w*AssertionError|AssertionFailedError|ComparisonFailure)$/;
/** Error classes that mean the test file itself does not parse. */
const SYNTAX_TYPES: ReadonlySet<string> = new Set(["SyntaxError", "IndentationError", "TabError"]);
/** Error classes that mean the code under test is missing: a module, an export, a name or an attribute. */
const MISSING_TYPES: ReadonlySet<string> = new Set([
  "TypeError",
  "ReferenceError",
  "ImportError",
  "ModuleNotFoundError",
  "AttributeError",
  "NameError",
  "NotImplementedError",
]);
/** Markers of a test file that does not parse, in a failure's message or text. */
const SYNTAX_MARKERS = ["SyntaxError", "PARSE_ERROR", "Transform failed", "IndentationError"] as const;
/** Markers of a failed assertion. */
const ASSERTION_MARKERS = ["AssertionError", "ERR_ASSERTION"] as const;
/** What native ESM says of an export the importing module names and the imported one does not have. */
const MISSING_EXPORT = "does not provide an export named";
/** Markers of code under test that does not exist yet. */
const MISSING_MARKERS = [
  "ERR_MODULE_NOT_FOUND",
  "Cannot find module",
  "Failed to load url",
  "Failed to resolve import",
  "No module named",
  "ModuleNotFoundError",
  "is not a function",
  "is not defined",
  "is not a constructor",
] as const;

export type FailureKind = "assertion" | "missing" | "other";

/** How one failure failed, from its element's `type` and `message` attributes and its text. */
export function failureKind(type: string, message: string, text: string): FailureKind {
  const name = type.trim();
  if (ASSERTION_TYPE.test(name)) return "assertion";
  const said = `${message}\n${text}`;
  // Native ESM names a missing export a SyntaxError of the importing module, though that module parses.
  if (said.includes(MISSING_EXPORT)) return "missing";
  if (SYNTAX_TYPES.has(name)) return "other";
  if (MISSING_TYPES.has(name)) return "missing";
  if (SYNTAX_MARKERS.some((marker) => said.includes(marker))) return "other";
  if (ASSERTION_MARKERS.some((marker) => said.includes(marker))) return "assertion";
  if (MISSING_MARKERS.some((marker) => said.includes(marker))) return "missing";
  return "other";
}

/**
 * One token of an XML document: a comment, a CDATA section, a processing instruction or declaration, an end tag, a start
 * tag with its attributes (values in either quote may hold `>`), text, or a `<` that starts none of them. No name and no
 * value holds a `<`, as in XML: a start tag that does not end is given up at the next `<`, so a malformed report is read
 * in time linear in its length.
 */
const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[^\s=/<>]+(?:\s*=\s*(?:"[^"<]*"|'[^'<]*'))?)*)\s*(\/?)>|([^<]+)|</y;
const ATTRIBUTE = /([^\s=/<>]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;

/**
 * What one JUnit XML report holds, or null when it is no JUnit report: it has no <testsuites>, <testsuite> or
 * <testcase> element. A test case counts once, whatever number of failures it holds; it is classified by its first. A
 * test case that was skipped and did not fail did not run, and is not counted.
 */
export function countJunit(xml: string): TestCounts | null {
  const counts: TestCounts = { tests: 0, failed: 0, assertion: 0, missing: 0 };
  let junit = false;
  /** The failures of the open <testcase>, or null outside one. */
  let failures: FailureKind[] | null = null;
  /** True when the open <testcase> holds a <skipped>. */
  let skipped = false;
  /** The open <failure> or <error>: its attributes and its text so far. */
  let failure: { type: string; message: string; text: string } | null = null;
  const close = (): void => {
    if (failures === null) return;
    const [first] = failures;
    if (skipped && first === undefined) {
      failures = null;
      return;
    }
    counts.tests++;
    if (first !== undefined) {
      counts.failed++;
      if (first === "assertion") counts.assertion++;
      if (first === "missing") counts.missing++;
    }
    failures = null;
  };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(xml); match !== null && match[0] !== ""; match = TOKEN.exec(xml)) {
    const [, cdata, endName, startName, attributes = "", selfClosing, text] = match;
    if (text !== undefined || cdata !== undefined) {
      if (failure !== null) failure.text += cdata ?? decode(text ?? "");
      continue;
    }
    if (startName !== undefined) {
      if (startName === "testsuites" || startName === "testsuite") junit = true;
      if (startName === "testcase") {
        close();
        junit = true;
        failures = [];
        skipped = false;
        if (selfClosing === "/") close();
      } else if (startName === "skipped" && failures !== null) {
        skipped = true;
      } else if ((startName === "failure" || startName === "error") && failures !== null) {
        const attrs = attributesOf(attributes);
        const opened = { type: attrs.get("type") ?? "", message: attrs.get("message") ?? "", text: "" };
        if (selfClosing === "/") failures.push(failureKind(opened.type, opened.message, ""));
        else failure = opened;
      }
      continue;
    }
    if (endName === "failure" || endName === "error") {
      if (failure !== null && failures !== null)
        failures.push(failureKind(failure.type, failure.message, failure.text));
      failure = null;
    } else if (endName === "testcase") {
      close();
    }
  }
  close();
  return junit ? counts : null;
}

function attributesOf(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const [, name, double, single] of text.matchAll(ATTRIBUTE)) {
    if (name !== undefined) attrs.set(name, decode(double ?? single ?? ""));
  }
  return attrs;
}

const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** `text` with XML's character references and five named entities replaced; any other reference is kept. */
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const code = ref[1] === "x" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref] ?? whole;
  });
}

/**
 * The counts of the JUnit reports at `junit`, relative to `cwd`, added up, or null when none of them is there and is a
 * JUnit report. A report that cannot be read counts as one that is not there, and so does one that `clearJunit` would
 * not remove: a path whose directory is outside `cwd`, or that is not a regular file, such as a symbolic link. Such a
 * report could be one no command of this run wrote.
 */
export function readJunit(request: { cwd: string; junit: readonly string[] }): TestCounts | null {
  const total: TestCounts = { tests: 0, failed: 0, assertion: 0, missing: 0 };
  let found = false;
  for (const path of request.junit) {
    let xml: string;
    try {
      // A directory above the report that cannot be searched throws here: the report cannot be read.
      const inside = reportInside(request.cwd, path);
      if (inside === null || !lstatSync(inside).isFile()) continue;
      xml = readFileSync(inside, "utf8");
    } catch {
      continue;
    }
    const counts = countJunit(xml);
    if (counts === null) continue;
    found = true;
    total.tests += counts.tests;
    total.failed += counts.failed;
    total.assertion += counts.assertion;
    total.missing += counts.missing;
  }
  return found ? total : null;
}

/**
 * Removes the JUnit reports at `junit`, relative to `cwd`, as the coverage report is removed: before a round, and before
 * the tests run after the test turn, so only a report that command wrote is read.
 */
export function clearJunit(request: { cwd: string; junit: readonly string[] }): void {
  for (const path of request.junit) clearCoverage({ cwd: request.cwd, coverage: path });
}
