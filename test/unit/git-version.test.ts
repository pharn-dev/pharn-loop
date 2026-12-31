// The oldest git the driver runs: how `git --version` is read, when `run` refuses it, and the docs that name it.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { GIT_MIN_VERSION, GIT_VERSION_TIMEOUT_MS, gitVersionOf, gitVersionRefusal } from "../../src/git.js";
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
    ["git version 2.45.2.vfs.0.0\n", "2.45.2"],
    ["git version 2.43.0.rc0.dirty\n", "2.43.0"],
    ["git version 2.35.1.677.gabcdef0\n", "2.35.1"],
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

  test.each([
    ["2.35.9", "2.35.9"],
    ["2.35.1.677.gabcdef0", "2.35.1"],
  ])("%s is refused, with the version it found", (version, found) => {
    expect(gitVersionRefusal(printed(`git version ${version}\n`))).toBe(TOO_OLD(found));
  });

  test("a git a run's state names is refused with no advice: what to do is said with it", () => {
    expect(gitVersionRefusal(printed("git version 2.35.9\n"), GIT_VERSION_TIMEOUT_MS, null)).toBe(
      "git 2.35.9 is older than 2.36.0, the oldest git this pharn-loop runs",
    );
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
      "a git that does not start, with a control character in its path",
      {
        error: Object.assign(new Error("spawnSync /b\u009b/git EACCES"), { code: "EACCES" }),
        status: null,
        stdout: "",
      },
      'cannot run "git --version": spawnSync /b\\u009b/git EACCES',
    ],
    [
      "a git that exits 1",
      { status: 1, signal: null, stdout: "", stderr: "" },
      `cannot read git's version: "git --version" exited 1`,
    ],
    [
      "a git that exits 69 and says why",
      { status: 69, signal: null, stdout: "", stderr: "You have not agreed to the Xcode license.\nmore\n" },
      `cannot read git's version: "git --version" exited 69: "You have not agreed to the Xcode license."`,
    ],
    [
      "a git that exits 1 with a control character on its error output",
      { status: 1, signal: null, stdout: "", stderr: "bad\u009b2J\n" },
      `cannot read git's version: "git --version" exited 1: "bad\\u009b2J"`,
    ],
    [
      "a git killed at its limit",
      {
        error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
        status: null,
        signal: "SIGTERM",
        stdout: "",
      },
      `cannot read git's version: "git --version" was killed at its limit of ${GIT_VERSION_TIMEOUT_MS / 1000}s`,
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
    [
      "output with C1 control characters and DEL",
      printed("\u009b2J\u007fx\n"),
      `cannot read git's version: "git --version" printed "\\u009b2J\\u007fx"`,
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

  test.each([["docs/quick-start.md"], ["docs/LIMITS.md"], ["FEATURES.md"]])("%s names the minimum", (path) => {
    const text = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(text).toContain(`git ${GIT_MIN_VERSION} or later`);
  });
});
