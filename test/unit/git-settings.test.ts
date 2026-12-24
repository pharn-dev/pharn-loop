import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { harmlessChange } from "../../src/gate/git-settings.js";

// Which settings a turn may change with no stop (CORE-1577), against git's own list: every other one counts, and so does
// one that a later git adds.

/** A value for each setting that a value decides, and one no value of a word or a number is. */
const VALUES = ["true", "0", "basic", "a command"];

test("no setting of git's own list is harmless but these", () => {
  const listed = spawnSync("git", ["help", "--config"], { encoding: "utf8" });
  const keys = listed.stdout.split("\n").filter((line) => /^[a-z][\w-]*\.\S+$/i.test(line));
  expect(keys.length).toBeGreaterThan(500);
  // git gives the first and the last part of a key in lower case.
  const given = keys.map((key) => key.toLowerCase().replaceAll(/<[^>]*>|\*/g, "x"));
  const harmless = given.filter((key) => VALUES.some((value) => harmlessChange(key, value, null) !== null));
  expect(harmless.filter((key) => !key.startsWith("advice.")).sort()).toEqual(
    [
      "branch.x.description",
      "branch.x.merge",
      "branch.x.pushremote",
      "branch.x.rebase",
      "branch.x.remote",
      "pull.ff",
      "pull.rebase",
      "submodule.x.active",
      "submodule.x.url",
      "user.email",
      "user.name",
    ].filter((key) => given.includes(key)),
  );
  // A name with a hyphen, which an editor's or a hosting tool's setting of a branch has, is none of git's.
  expect(given.filter((key) => /^branch\..*-/.test(key))).toEqual([]);
});

test.each([
  ["user.name", "A", "any"],
  ["user.name", "A\ncore.sshcommand=x", null],
  ["user.signingkey", "A", null],
  ["branch.a.b.description", "two\nlines = b.c", "any"],
  ["branch.x.vscode-merge-base", "origin/main", "any"],
  ["branch.x.merge", "refs/heads/x", "added or removed"],
  ["branch.run.merge", "refs/heads/x", null],
  ["branch.run.x.merge", "refs/heads/x", "added or removed"],
  ["branch.x.mergeoptions", "--strategy=x", null],
  ["branch.x.later", "x", null],
  ["submodule.x.url", "../x", "added"],
  ["submodule.x.active", "true", "added"],
  ["submodule.x.active", "false", null],
  ["submodule.x.update", "none", null],
  ["remote.x.url", "https://h/x", null],
  ["remote.x.fetch", "+refs/heads/*:refs/remotes/x/*", null],
  ["lfs.https://h/x.access", "basic", "any"],
  ["lfs.https://h/x.access", "x", null],
  ["lfs.customtransfer.x=y.access", "basic", null],
  ["lfs.url", "https://h/x", null],
  ["pull.rebase", "interactive", null],
  ["advice.x", "x", null],
  ["core.whitespace", "-trailing-space", null],
  ["core.attributesfile", "x", null],
  ["core.excludesfile", "x", null],
  ["diff.x.textconv", "x", null],
  ["merge.x.driver", "x", null],
  ["url.x.insteadof", "y", null],
] as const)("a change of %s to %j may be: %s", (key, value, change) => {
  expect(harmlessChange(key, value, "run")).toBe(change);
});
