// pharn-guard is pinned: one exact version in package.json, the same in the code, and named in every check's command.
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  checkArgs,
  checkCommand,
  PHARN_GUARD_PACKAGE,
  PHARN_GUARD_VERSION,
  STRICT_POLICY,
  STRICT_POLICY_FILE,
  STRICT_SIGNALS,
} from "../../src/gate/pharn-guard.js";
import { codeOnly } from "../support/source-scan.js";

const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const BASE = "0123456789abcdef0123456789abcdef01234567";

describe("the pin", () => {
  test("package.json depends on pharn-guard at an exact version, the one the code calls", () => {
    expect(PHARN_GUARD_PACKAGE).toBe("pharn-guard");
    const pinned = manifest.dependencies?.[PHARN_GUARD_PACKAGE];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned).toBe(PHARN_GUARD_VERSION);
  });

  test("package.json does not depend on pharn-ci, the gate's old name", () => {
    expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })).not.toContain("pharn-ci");
  });
});

describe("checkArgs", () => {
  test("always carries the base, a JSON report, the coverage report and test integrity in block mode, and nothing else", () => {
    expect(checkArgs(BASE, "coverage/lcov.info", [])).toEqual([
      "check",
      "--base",
      BASE,
      "--format",
      "json",
      "--coverage",
      "coverage/lcov.info",
      "--test-integrity",
      "block",
    ]);
  });

  test("adds one --junit for each JUnit file, in order", () => {
    expect(checkArgs(BASE, "c.info", ["reports/a.xml", "reports/b.xml"]).slice(7, -2)).toEqual([
      "--junit",
      "reports/a.xml",
      "--junit",
      "reports/b.xml",
    ]);
    expect(checkArgs(BASE, "c.info", ["reports/a.xml"]).slice(7, -2)).toEqual(["--junit", "reports/a.xml"]);
  });

  // The mode is the loop's own: no value of the run's or the base's turns it down, and nothing comes after the policy.
  test("adds the policy file last, when there is one, and keeps the mode block", () => {
    expect(checkArgs(BASE, "c.info", ["r.xml"], STRICT_POLICY_FILE).slice(7)).toEqual([
      "--junit",
      "r.xml",
      "--test-integrity",
      "block",
      "--policy-file",
      ".pharn-loop-policy.json",
    ]);
  });
});

describe("the strict policy", () => {
  // pharn-guard's examples/policy-strict.json at v0.17.0, its test-integrity part: the package does not ship the file.
  test("is the test-integrity part of pharn-guard's strict example policy", () => {
    expect(STRICT_POLICY).toEqual({
      version: 1,
      test_integrity: { mode: "block", signals: { TI06: "block", TI07: "block", TI12: "block", TI17: "block" } },
    });
    expect(STRICT_SIGNALS).toEqual(["TI06", "TI07", "TI12", "TI17"]);
  });
});

describe("checkCommand", () => {
  test("names the pinned version, as npx runs it", () => {
    expect(checkCommand(BASE, "coverage/lcov.info", [])).toBe(
      `pharn-guard@${PHARN_GUARD_VERSION} check --base ${BASE} --format json --coverage coverage/lcov.info ` +
        "--test-integrity block",
    );
  });

  test("quotes a coverage path sh would split or expand", () => {
    expect(checkCommand(BASE, "my cov/it's $HOME.info", [])).toBe(
      `pharn-guard@${PHARN_GUARD_VERSION} check --base ${BASE} --format json --coverage 'my cov/it'\\''s $HOME.info' ` +
        "--test-integrity block",
    );
  });

  test("names each JUnit file, quoted as sh needs", () => {
    expect(checkCommand(BASE, "c.info", ["reports/junit.xml", "my reports/j.xml"])).toBe(
      `pharn-guard@${PHARN_GUARD_VERSION} check --base ${BASE} --format json --coverage c.info --junit reports/junit.xml ` +
        `--junit 'my reports/j.xml' --test-integrity block`,
    );
  });
});

// Every process the loop starts from pharn-guard's package gets `--base` through checkArgs, or is the `--version` probe:
// a call site that built its own arguments would let pharn-guard fall back to the work tree's .pharn/ci.yml.
describe("every call of pharn-guard in src/", () => {
  const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
  const files = (readdirSync(SRC, { recursive: true, encoding: "utf8" }) as string[])
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({ name: name.split(sep).join("/"), code: codeOnly(readFileSync(join(SRC, name), "utf8")) }));

  test("starts the pinned pharn-guard only as the check port, the swap port or the version probe", () => {
    const uses = files.flatMap(({ name, code }) =>
      [...code.matchAll(/(\w+)\((?:[^()]|\(\))*?\bpharnGuardArgv\(\)/g)].map((match) => `${name}: ${match[1]}`),
    );
    expect(uses.sort()).toEqual(["cli.ts: createCheckPort", "cli.ts: createSwapPort", "cli.ts: installedVersion"]);
    // No other file names it, nor the program a test puts in its place.
    const naming = files.filter(({ code }) => code.includes("pharnGuardArgv") || code.includes("pharnGuard ??"));
    expect(naming.map(({ name }) => name).sort()).toEqual(["cli.ts", "gate/pharn-guard.ts"]);
  });

  test("gives the check port's process its arguments from checkArgs, and the probe only --version", () => {
    const [gate] = files.filter(({ name }) => name === "gate/pharn-guard.ts");
    const spreads = [...(gate?.code ?? "").matchAll(/\[\.\.\.(argv|args)\b[^\]]*\]/g)].map((match) => match[0]);
    expect(spreads).toEqual([
      '[...args, ""]',
      "[...argv, ...checkArgs(request.base, request.coverage, request.junit, request.policy)]",
    ]);
    // The version probe takes the program and its own arguments apart, and adds only --version: a string, emptied above.
    expect(gate?.code).toContain("const [program, ...args] = argv;");
  });

  test("names createCheckPort and installedVersion only where the command line builds its ports and the probe", () => {
    const callers = files.filter(
      ({ name, code }) =>
        name !== "gate/pharn-guard.ts" && (code.includes("createCheckPort(") || code.includes("installedVersion(")),
    );
    expect(callers.map(({ name }) => name)).toEqual(["cli.ts"]);
  });
});
