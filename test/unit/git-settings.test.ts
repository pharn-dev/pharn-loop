import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { isHarmless } from "../../src/gate/git-settings.js";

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
  const harmless = given.filter((key) => VALUES.some((value) => isHarmless(key, value)));
  expect(harmless.sort()).toEqual(["branch.x.description", "user.email", "user.name"]);
  // A name with a hyphen, which an editor's or a hosting tool's setting of a branch has, is none of git's.
  expect(given.filter((key) => /^branch\..*-/.test(key))).toEqual([]);
});

test.each([
  ["user.name", "A", true],
  ["user.name", "A\ncore.sshcommand=x", false],
  ["user.signingkey", "A", false],
  ["branch.a.b.description", "two\nlines = b.c", true],
  ["branch.x.vscode-merge-base", "origin/main", true],
  ["branch.x.later", "x", false],
  ["lfs.repositoryformatversion", "0", true],
  ["lfs.repositoryformatversion", "1", false],
  ["lfs.https://h/x.access", "basic", true],
  ["lfs.https://h/x.access", "x", false],
  ["lfs.customtransfer.x=y.access", "basic", false],
  // What another branch tracks decides `main@{upstream}`, a new submodule's URL what `git submodule update` clones, a hint
  // what `git status` prints, and the others what a gate command's `git pull` and `git push` do.
  ["branch.x.remote", "origin", false],
  ["branch.x.merge", "refs/heads/x", false],
  ["branch.x.pushremote", "origin", false],
  ["branch.x.rebase", "true", false],
  ["submodule.x.url", "../x", false],
  ["submodule.x.active", "true", false],
  ["advice.statushints", "false", false],
  ["pull.rebase", "false", false],
  ["pull.ff", "only", false],
  ["lfs.https://h/x.locksverify", "false", false],
  ["remote.x.url", "https://h/x", false],
  ["core.whitespace", "-trailing-space", false],
  ["core.attributesfile", "x", false],
  ["core.excludesfile", "x", false],
] as const)("a change of %s to %j stops no run: %s", (key, value, harmless) => {
  expect(isHarmless(key, value)).toBe(harmless);
});
