// The test file rules match the pinned pharn-guard's, so the loop and its gate agree on what a test turn may change.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { isTestFile, TEST_BASENAMES, TEST_DIRECTORIES } from "../../src/test-files.js";

const BUNDLE = readFileSync(new URL("../../node_modules/pharn-guard/index.js", import.meta.url), "utf8");

/** How the bundle names the extensions inside its first pattern: a template literal's placeholder. */
const PLACEHOLDER = ["$", '{JS_TS_EXTENSIONS.join("|")}'].join("");

/** The text of the pinned pharn-guard's `core/src/testFiles.ts`, up to `isTestFile`. */
function bundledRules(): string {
  const start = BUNDLE.indexOf("// ../core/src/testFiles.ts");
  const end = BUNDLE.indexOf("function isTestFile(", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return BUNDLE.slice(start, end);
}

describe("the test file rules", () => {
  test("hold the directories of the pinned pharn-guard", () => {
    const listed = /TEST_DIRECTORIES = \/\* @__PURE__ \*\/ new Set\(\[([^\]]*)\]\)/.exec(bundledRules())?.[1] ?? "";
    expect(JSON.parse(`[${listed}]`)).toEqual([...TEST_DIRECTORIES]);
  });

  test("hold the file name patterns of the pinned pharn-guard", () => {
    const rules = bundledRules();
    const extensions = /JS_TS_EXTENSIONS = Object\.freeze\(\[([^\]]*)\]\)/.exec(BUNDLE)?.[1] ?? "";
    const js = (JSON.parse(`[${extensions}]`) as string[]).join("|");
    const block = /TEST_BASENAME = \[([\s\S]*?)\n\];/.exec(rules)?.[1] ?? "";
    const bundled = block
      .split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .filter((line) => line !== "")
      .map((line) =>
        line.startsWith("new RegExp(")
          ? `/${line.slice("new RegExp(`".length, -"`)".length).replace(PLACEHOLDER, js).replaceAll("\\\\", "\\")}/`
          : line,
      );
    expect(TEST_BASENAMES.map(String)).toEqual(bundled);
  });

  test.each([
    ["test/slug.test.mjs", true],
    ["src/slug.test.ts", true],
    ["src/slug.spec.tsx", true],
    ["e2e/login.e2e.ts", true],
    ["tests/helpers.ts", true],
    ["pkg/__tests__/fixtures/data.json", true],
    ["app/test_models.py", true],
    ["app/models_test.py", true],
    ["server/handler_test.go", true],
    ["src/slug.mjs", false],
    ["src/testing.ts", false],
    ["test", false],
    [".pharn/loop.json", false],
    ["vitest.config.ts", false],
    ["README.md", false],
  ])("%s is a test: %s", (path, expected) => {
    expect(isTestFile(path)).toBe(expected);
  });
});
