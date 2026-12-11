// A run's branch name: made from the task, with only lowercase ASCII words and single dashes, and the run id's suffix.
import { describe, expect, test } from "vitest";
import { BRANCH_PREFIX, branchName, SLUG_MAX, slug } from "../../src/branch.js";

const ID = "20261211T103500123Z-a1b2c3";

describe("branchName", () => {
  test("is pharn-loop/<slug>-<the random part of the run id>", () => {
    expect(branchName("Add a rate limit to the login route", ID)).toBe(
      "pharn-loop/add-a-rate-limit-to-the-login-a1b2c3",
    );
  });

  test("refuses an id that is not a run id", () => {
    expect(() => branchName("task", "../../x")).toThrow("not a run id");
  });

  test("two runs of the same task get two branches", () => {
    expect(branchName("fix it", ID)).not.toBe(branchName("fix it", "20261211T103500124Z-0f0f0f"));
  });

  test("starts with the prefix", () => {
    expect(branchName("x", ID).startsWith(BRANCH_PREFIX)).toBe(true);
  });
});

describe("slug", () => {
  test.each([
    ["Fix the bug", "fix-the-bug"],
    ["  --Fix   the__bug!!  ", "fix-the-bug"],
    ["v2.3 release: notes", "v2-3-release-notes"],
    ["Zażółć gęślą jaźń", "za-g-l-ja"],
    ["", "run"],
    ["!!!", "run"],
    ["日本語のタスク", "run"],
    ["line one\nline two\u0007\u001b[31m", "line-one-line-two-31m"],
    ["a..b/.lock@{x}~^:?*[\\", "a-b-lock-x"],
    ["emoji 🚀 rocket", "emoji-rocket"],
  ])("%j -> %j", (task, expected) => {
    expect(slug(task)).toBe(expected);
  });

  test("a long task is cut at a dash, never in a word", () => {
    const cut = slug("implement the retry policy for every outgoing request");
    expect(cut).toBe("implement-the-retry-policy-for");
    expect(cut.length).toBeLessThanOrEqual(SLUG_MAX);
  });

  test("a word that ends at the limit is kept whole", () => {
    const words = "abcdefghij-abcdefghij-abcdefghij";
    expect(words.length).toBe(SLUG_MAX);
    expect(slug(`${words} more`)).toBe(words);
  });

  test("a long word with no dash is cut at the limit", () => {
    expect(slug("a".repeat(100))).toBe("a".repeat(SLUG_MAX));
  });

  test("holds only lowercase ASCII letters, digits and single dashes, never at either end", () => {
    let task = "";
    for (let code = 0; code < 0x300; code++) task += String.fromCharCode(code);
    const made = slug(task);
    for (const char of made) expect("abcdefghijklmnopqrstuvwxyz0123456789-".includes(char), char).toBe(true);
    expect(made.includes("--")).toBe(false);
    expect(made.startsWith("-") || made.endsWith("-")).toBe(false);
  });
});
