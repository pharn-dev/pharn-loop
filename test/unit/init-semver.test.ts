// Which of two exact versions is newer (PL1.12, CORE-790): an older pharn-loop's init must not move a project back.
import { describe, expect, test } from "vitest";
import { EXACT, isNewer } from "../../src/init/semver.js";

describe("isNewer", () => {
  // Each pair in the order of Semantic Versioning 2.0.0, item 11: the first is older than the second.
  test.each([
    ["0.1.0", "0.2.0"],
    ["0.2.0", "0.2.1"],
    ["0.9.9", "1.0.0"],
    ["0.9.0", "0.10.0"],
    ["1.0.0-alpha", "1.0.0-alpha.1"],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta"],
    ["1.0.0-alpha.beta", "1.0.0-beta"],
    ["1.0.0-beta", "1.0.0-beta.2"],
    ["1.0.0-beta.2", "1.0.0-beta.11"],
    ["1.0.0-beta.11", "1.0.0-rc.1"],
    ["1.0.0-rc.1", "1.0.0"],
    ["0.0.0-old", "0.0.0"],
  ])("%s is older than %s", (older, newer) => {
    expect(isNewer(newer, older)).toBe(true);
    expect(isNewer(older, newer)).toBe(false);
  });

  test("a version is not newer than itself, and build metadata does not count", () => {
    expect(isNewer("0.2.0", "0.2.0")).toBe(false);
    expect(isNewer("0.2.0+build.2", "0.2.0+build.1")).toBe(false);
    expect(isNewer("0.2.0-rc.1", "0.2.0-rc.1")).toBe(false);
  });

  test.each(["^0.3.0", "latest", "0.3", "v0.3.0", "file:../pharn-loop", ""])(
    "%s, which is no exact version, is newer than none and older than none",
    (other) => {
      expect(EXACT.test(other)).toBe(false);
      expect(isNewer(other, "0.2.0")).toBe(false);
      expect(isNewer("0.2.0", other)).toBe(false);
    },
  );
});
