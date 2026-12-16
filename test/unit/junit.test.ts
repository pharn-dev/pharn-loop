// How the tests port reads a runner's JUnit report: what counts as red before the build, and what does not. The reports
// below are what vitest 5.1.2 and node:test (Node 24) wrote for one test file of each kind (stack lines cut).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { clearJunit, countJunit, failureKind, readJunit } from "../../src/gate/junit.js";

const VITEST = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="6" failures="5" errors="0" time="0.007">
    <testsuite name="test/assert.test.ts" tests="2" failures="1" errors="0" skipped="0" time="0.004">
        <testcase classname="test/assert.test.ts" name="adds" time="0.003">
            <failure message="expected 2 to be 3 // Object.is equality" type="AssertionError">
AssertionError: expected 2 to be 3 // Object.is equality
            </failure>
        </testcase>
        <testcase classname="test/assert.test.ts" name="ok" time="0.0001">
        </testcase>
    </testsuite>
    <testsuite name="test/missing-export.test.ts" tests="2" failures="2" errors="0" skipped="0" time="0.002">
        <testcase classname="test/missing-export.test.ts" name="named" time="0.001">
            <failure message="nope is not a function" type="TypeError">
TypeError: nope is not a function
            </failure>
        </testcase>
        <testcase classname="test/missing-export.test.ts" name="ns" time="0.0002">
            <failure message="other2 is not a function" type="TypeError">
TypeError: other2 is not a function
            </failure>
        </testcase>
    </testsuite>
    <testsuite name="test/missing-module.test.ts" tests="1" failures="1" errors="0" skipped="0" time="0">
        <testcase classname="test/missing-module.test.ts" name="test/missing-module.test.ts" time="0">
            <failure message="Cannot find module &apos;../src/slug.js&apos; imported from /tmp/x/test/missing-module.test.ts" type="Error">
Error: Cannot find module &apos;../src/slug.js&apos; imported from /tmp/x/test/missing-module.test.ts
Serialized Error: { code: &apos;ERR_MODULE_NOT_FOUND&apos; }
            </failure>
        </testcase>
    </testsuite>
    <testsuite name="test/syntax.test.ts" tests="1" failures="1" errors="0" skipped="0" time="0">
        <testcase classname="test/syntax.test.ts" name="test/syntax.test.ts" time="0">
            <failure message="Transform failed with 1 error:

[PARSE_ERROR] Expected \`}\` but found \`EOF\`
 2 │ test(&quot;broken&quot;, () =&gt; { expect(1).toBe(1) ;
" type="Error">
Error: Transform failed with 1 error:
  Plugin: vite:oxc
            </failure>
        </testcase>
    </testsuite>
</testsuites>
`;

const NODE_TEST = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="adds" time="0.000894" classname="test" file="/tmp/x/test/a.test.mjs" failure="Expected values to be strictly equal:&#10;&#10;2 !== 3&#10;">
		<failure type="testCodeFailure" message="Expected values to be strictly equal:&#10;&#10;2 !== 3">
[Error [ERR_TEST_FAILURE]: Expected values to be strictly equal:

2 !== 3
] {
  code: 'ERR_TEST_FAILURE',
  failureType: 'testCodeFailure',
  cause: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
}
		</failure>
	</testcase>
	<testcase name="test/b.test.mjs" time="0.031681" classname="test" file="/tmp/x/test/b.test.mjs" failure="test failed">
		<failure type="testCodeFailure" message="test failed">
[Error: test failed] { code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure', cause: 'test failed', exitCode: 1, signal: null }
		</failure>
	</testcase>
	<!-- tests 2 -->
</testsuites>
`;

describe("countJunit", () => {
  test("vitest: an assertion, two missing exports and a missing module are red; a file that does not parse is not", () => {
    expect(countJunit(VITEST)).toEqual({ tests: 6, failed: 5, assertion: 1, missing: 3 });
  });

  test("node:test: an assertion is red; a file that does not load, whose reason the report does not give, is not", () => {
    expect(countJunit(NODE_TEST)).toEqual({ tests: 2, failed: 2, assertion: 1, missing: 0 });
  });

  test("counts a test case with several failures once, by its first", () => {
    const xml =
      '<testsuite><testcase name="a"><failure type="AssertionError"/><error type="TypeError">x</error></testcase></testsuite>';
    expect(countJunit(xml)).toEqual({ tests: 1, failed: 1, assertion: 1, missing: 0 });
  });

  test("counts a self-closed test case as a test that did not fail, and a skipped one as no test: it did not run", () => {
    const xml = '<testsuites><testcase name="a"/><testcase name="b"><skipped/></testcase></testsuites>';
    expect(countJunit(xml)).toEqual({ tests: 1, failed: 0, assertion: 0, missing: 0 });
    const skippedOnly = '<testsuite><testcase name="pending"><skipped message="todo"></skipped></testcase></testsuite>';
    expect(countJunit(skippedOnly)).toEqual({ tests: 0, failed: 0, assertion: 0, missing: 0 });
  });

  test("reads a malformed start tag once: a tag that does not end is given up at the next <", () => {
    const xml = `<testsuite><testcase name="a"/><a ${"x<a ".repeat(50_000)}</testsuite>`;
    expect(countJunit(xml)).toEqual({ tests: 1, failed: 0, assertion: 0, missing: 0 });
  });

  test("reads a CDATA text, a comment and an attribute that holds >", () => {
    const xml =
      '<testsuites><!-- <testcase name="no"/> --><testcase name="a > b"><error message="x > y"><![CDATA[ModuleNotFoundError: No module named app]]></error></testcase></testsuites>';
    expect(countJunit(xml)).toEqual({ tests: 1, failed: 1, assertion: 0, missing: 1 });
  });

  test("a report with no test case holds 0 tests; text that is no JUnit report holds none", () => {
    expect(countJunit('<?xml version="1.0"?><testsuites tests="0"></testsuites>')).toEqual({
      tests: 0,
      failed: 0,
      assertion: 0,
      missing: 0,
    });
    expect(countJunit("<html><body>no</body></html>")).toBeNull();
    expect(countJunit("not xml < at all")).toBeNull();
  });
});

describe("failureKind", () => {
  test.each([
    ["AssertionError", "", "", "assertion"],
    ["JestAssertionError", "", "", "assertion"],
    ["org.opentest4j.AssertionFailedError", "", "", "assertion"],
    ["TypeError", "slug is not a function", "", "missing"],
    ["ReferenceError", "slug is not defined", "", "missing"],
    ["ModuleNotFoundError", "", "", "missing"],
    ["SyntaxError", "Unexpected end of input", "", "other"],
    ["SyntaxError", "The requested module './slug.mjs' does not provide an export named 'kebab'", "", "missing"],
    ["IndentationError", "", "", "other"],
    ["Error", "Cannot find module '../src/slug.mjs'", "", "missing"],
    ["Error", "Failed to resolve import ../src/slug", "", "missing"],
    ["Error", "Transform failed with 1 error", "[PARSE_ERROR]", "other"],
    ["", "assert 1 == 2", "AssertionError: assert 1 == 2", "assertion"],
    ["", "collection failure", "E   SyntaxError: invalid syntax", "other"],
    ["Error", "not implemented yet", "", "other"],
    ["testCodeFailure", "test failed", "", "other"],
  ] as const)("type %j, message %j, text %j: %s", (type, message, text, kind) => {
    expect(failureKind(type, message, text)).toBe(kind);
  });
});

describe("readJunit and clearJunit", () => {
  function dir(): string {
    const path = mkdtempSync(join(tmpdir(), "pharn-loop-junit-"));
    onTestFinished(() => rmSync(path, { recursive: true, force: true }));
    return path;
  }

  test("add up the reports that are there, and are null when none is", () => {
    const cwd = dir();
    expect(readJunit({ cwd, junit: ["a.xml", "b.xml"] })).toBeNull();
    writeFileSync(join(cwd, "a.xml"), VITEST);
    writeFileSync(join(cwd, "b.xml"), NODE_TEST);
    writeFileSync(join(cwd, "c.xml"), "no report");
    expect(readJunit({ cwd, junit: ["a.xml", "b.xml", "c.xml", "d.xml"] })).toEqual({
      tests: 8,
      failed: 7,
      assertion: 2,
      missing: 3,
    });
    expect(readJunit({ cwd, junit: ["c.xml"] })).toBeNull();
    clearJunit({ cwd, junit: ["a.xml", "b.xml", "d.xml"] });
    expect(readJunit({ cwd, junit: ["a.xml", "b.xml"] })).toBeNull();
  });

  test("count no report through a symbolic link, or in a directory outside the work tree: no command of the run wrote it", () => {
    const cwd = dir();
    const outside = dir();
    writeFileSync(join(outside, "old.xml"), VITEST);
    symlinkSync(join(outside, "old.xml"), join(cwd, "linked.xml"));
    symlinkSync(outside, join(cwd, "reports"));
    expect(readJunit({ cwd, junit: ["linked.xml", "reports/old.xml", "../old.xml"] })).toBeNull();
    mkdirSync(join(cwd, "inside"));
    writeFileSync(join(cwd, "inside", "junit.xml"), NODE_TEST);
    expect(readJunit({ cwd, junit: ["inside/junit.xml"] })).toEqual(countJunit(NODE_TEST));
  });
});
