// The oldest git the driver runs: how `git --version` is read, when `run` refuses it, and the docs that name it.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { GIT_MIN_VERSION, gitVersionOf, gitVersionRefusal } from "../../src/git.js";
import { EXACT } from "../../src/init/semver.js";

const TOO_OLD = (version: string): string =>
  `git ${version} is older than ${GIT_MIN_VERSION}, the oldest git this pharn-loop runs: install a newer git`;

/** What `spawnSync` gives for a `git --version` that exits 0 and prints `stdout`. */
const printed = (stdout: string) => ({ status: 0, signal: null, stdout });

describe("the version git prints", () => {
  test.each([
    ["git version 2.36.0\n", "2.36.0"],
    ["git version 2.39.5 (Apple Git-154)\n", "2.39.5"],
    ["git version 2.45.1.windows.1\n", "2.45.1"],
    ["git version 2.36.0.rc2\n", "2.36.0"],
    ["git version 2.47.GIT\n", "2.47.0"],
    ["git version 10.0.0\n", "10.0.0"],
    ["a notice from a wrapper\ngit version 2.40.0\n", "2.40.0"],
    ["git version 2.40.0\r\n", "2.40.0"],
  ])("%j is %s", (output, version) => {
    expect(gitVersionOf(output)).toBe(version);
  });

  test.each([["hub version 2.14.2\n"], [""], ["git version\n"], ["git version x.y\n"]])("%j is none", (output) => {
    expect(gitVersionOf(output)).toBeNull();
  });
});

describe("run refuses a git older than the minimum", () => {
  test("the minimum is an exact version", () => {
    expect(EXACT.test(GIT_MIN_VERSION)).toBe(true);
  });

  test("2.35.9 is refused, with the version it found", () => {
    expect(gitVersionRefusal(printed("git version 2.35.9\n"))).toBe(TOO_OLD("2.35.9"));
  });

  test.each([["2.36.0"], ["2.36.0.rc2"], ["2.36.1"], ["2.54.0 (Apple Git-157)"], ["3.0.0"], ["10.0.0"]])(
    "%s is not refused",
    (version) => {
      expect(gitVersionRefusal(printed(`git version ${version}\n`))).toBeNull();
    },
  );

  test.each([
    [
      "git that is not there",
      { error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }), status: null, stdout: "" },
      'cannot run "git --version": spawnSync git ENOENT',
    ],
    [
      "a git that exits 1",
      { status: 1, signal: null, stdout: "" },
      `cannot read git's version: "git --version" exited 1`,
    ],
    [
      "a git that is killed",
      { status: null, signal: "SIGKILL", stdout: "" },
      `cannot read git's version: "git --version" exited SIGKILL`,
    ],
    [
      "output that is not a version",
      printed("garbage\u001b[31m\nmore\n"),
      `cannot read git's version: "git --version" printed "garbage\\u001b[31m"`,
    ],
    ["no output", printed(""), `cannot read git's version: "git --version" printed ""`],
    [
      "a long line",
      printed(`${"x".repeat(500)}\n`),
      `cannot read git's version: "git --version" printed "${"x".repeat(100)}"`,
    ],
  ])("%s is refused", (_what, read, message) => {
    expect(gitVersionRefusal(read)).toBe(message);
  });

  test.each([["README.md"], ["docs/LIMITS.md"], ["FEATURES.md"]])("%s names the minimum", (path) => {
    const text = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(text).toContain(`git ${GIT_MIN_VERSION} or later`);
  });
});
