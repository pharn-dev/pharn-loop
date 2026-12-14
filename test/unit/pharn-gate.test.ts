// pharn-gate is pinned: one exact version in package.json, the same in the code, and named in every check's command.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { checkArgs, checkCommand, PHARN_GATE_PACKAGE, PHARN_GATE_VERSION } from "../../src/gate/pharn-gate.js";

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const BASE = "0123456789abcdef0123456789abcdef01234567";

describe("the pin", () => {
  test("package.json depends on pharn-gate at an exact version, the one the code calls", () => {
    expect(PHARN_GATE_PACKAGE).toBe("pharn-gate");
    const pinned = manifest.dependencies?.[PHARN_GATE_PACKAGE];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned).toBe(PHARN_GATE_VERSION);
  });

  test("package.json does not depend on pharn-ci, the gate's old name", () => {
    expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })).not.toContain("pharn-ci");
  });
});

describe("checkArgs", () => {
  test("always carries the base, a JSON report and the coverage report, and nothing else", () => {
    expect(checkArgs(BASE, "coverage/lcov.info", [])).toEqual([
      "check",
      "--base",
      BASE,
      "--format",
      "json",
      "--coverage",
      "coverage/lcov.info",
    ]);
  });

  test("adds one --junit for each JUnit file, in order", () => {
    expect(checkArgs(BASE, "c.info", ["reports/a.xml", "reports/b.xml"]).slice(7)).toEqual([
      "--junit",
      "reports/a.xml",
      "--junit",
      "reports/b.xml",
    ]);
    expect(checkArgs(BASE, "c.info", ["reports/a.xml"]).slice(7)).toEqual(["--junit", "reports/a.xml"]);
  });
});

describe("checkCommand", () => {
  test("names the pinned version, as npx runs it", () => {
    expect(checkCommand(BASE, "coverage/lcov.info", [])).toBe(
      `pharn-gate@${PHARN_GATE_VERSION} check --base ${BASE} --format json --coverage coverage/lcov.info`,
    );
  });

  test("quotes a coverage path sh would split or expand", () => {
    expect(checkCommand(BASE, "my cov/it's $HOME.info", [])).toBe(
      `pharn-gate@${PHARN_GATE_VERSION} check --base ${BASE} --format json --coverage 'my cov/it'\\''s $HOME.info'`,
    );
  });

  test("names each JUnit file, quoted as sh needs", () => {
    expect(checkCommand(BASE, "c.info", ["reports/junit.xml", "my reports/j.xml"])).toBe(
      `pharn-gate@${PHARN_GATE_VERSION} check --base ${BASE} --format json --coverage c.info --junit reports/junit.xml ` +
        `--junit 'my reports/j.xml'`,
    );
  });
});
