import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { isHarmless, spelledOut, withoutCredentials } from "../../src/gate/git-settings.js";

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
  ["user.name", "A\n\n \r\n\t core.sshcommand=x", false],
  ["user.name", "A\n\ncore.sshcommand", true],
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

test.each([
  ["https://h/x", "https://h/x"],
  ["https://u@h/x", "https://h/x"],
  ["https://u:p@h/x", "https://h/x"],
  ["https://u:p@ss@h/x", "https://h/x"],
  ["https://u://p@h/x", "https://h/x"],
  ["//u:p@h/x", "//h/x"],
  ["https://h/x?token=t", "https://h/x?…"],
  ["https://u:p@h/x?a=b&c=d 'https://v:q@i/y?e'", "https://h/x?… 'https://i/y?…'"],
  ["a https://u:p@h/x\nb https://i/y?t end", "a https://h/x\nb https://i/y?… end"],
  ["https://h/x https://i://j?t", "https://h/x https://i://j?…"],
  // A quote inside a query is part of it; one that closes the word stays.
  ["https://h/x?token=ab'cd", "https://h/x?…"],
  ['https://h/x?token=ab"cd end', "https://h/x?… end"],
  ["git 'https://h/x?a=1' x", "git 'https://h/x?…' x"],
  ["a@b //c", "a@b //c"],
  ["x?y", "x?y"],
])("%j is shown as %j, with no user, password and query of a URL", (value, shown) => {
  expect(withoutCredentials(value)).toBe(shown);
});

// A turn can write a value of any length: 80,000 slashes, or line breaks, took seconds, and twice as many four times as long
// (CORE-1625).
test.each(["/", "//", "://", "://a", "a:", "@", "?", "\n", "\n ", "\na.", "a"])(
  "a value of a million characters, all %j, is read at once",
  (part) => {
    const value = part.repeat(1_000_000 / part.length);
    const started = performance.now();
    withoutCredentials(value);
    isHarmless("user.name", value);
    expect(performance.now() - started).toBeLessThan(1_000);
  },
);

// The patterns for the git that lists what some tool passes over for a line of info/exclude (CORE-1621), each beside its
// line. A string holds one character for each byte.
test.each([
  ["src/a.js", ["src/a.js"]],
  ["a \t", ["a \t", "a"]],
  // An em space and a next-line character at the end, in UTF-8. An `à` ends in the byte of a no-break space.
  ["a\xe2\x80\x83", ["a\xe2\x80\x83", "a"]],
  ["a\xc2\x85", ["a\xc2\x85", "a"]],
  ["\xc3\xa0", ["\xc3\xa0"]],
  [" ", [" "]],
  ["*.{a,b}", ["*.{a,b}", "*.a", "*.b"]],
  ["{a,{b,c}}.js", ["{a,{b,c}}.js", "a.js", "b.js", "c.js"]],
  ["{!a,#b}", ["{!a,#b}", "\\!a", "\\#b"]],
  // A slash that is escaped, and one that is there twice.
  ["src\\/", ["src\\/", "src/"]],
  ["**//", ["**//", "**/"]],
  // A class of letters, digits and marks is git's own. One of anything else can stand for a `/`.
  ["*.py[cod]", ["*.py[cod]"]],
  ["[._]*.sw[a-p]", ["[._]*.sw[a-p]"]],
  ["v[0-9A-Fa-z]", ["v[0-9A-Fa-z]"]],
  ["a[!b]c", ["a[!b]c", "a/c"]],
  ["a[^b-d]c[e]", ["a[^b-d]c[e]", "a/c[e]"]],
  ["[!a]{b,c}[^d]", null],
  ["[!a]b[^c]", ["[!a]b[^c]", "[!a]b/", "/b[^c]", "/b/"]],
  ["[!a]".repeat(7), null],
  // What git cannot be asked.
  ["a}", null],
  ["{a", null],
  ["a.{js,t[sx]}", null],
  ["a\\{b,c}", null],
  [`{${"a,".repeat(100)}}`, null],
  ["{a}".repeat(10), null],
  ["{a,b}".repeat(7), null],
  ["a[.-0]c", null],
  ["a[/]c", null],
  ["a[[:punct:]]c", null],
  ["a[c", null],
  ["a".repeat(4097), null],
  ["a\xff", null],
])("the line %j of the exclude file is asked about as %j", (line, patterns) => {
  expect(spelledOut(line)).toEqual(patterns);
});

test("a long run of blanks in a line takes no time", () => {
  const started = performance.now();
  expect(spelledOut(`${" ".repeat(500_000)}x`)).toBeNull();
  expect(spelledOut(`x${" ".repeat(500_000)}`)).toEqual([`x${" ".repeat(500_000)}`, "x"]);
  expect(performance.now() - started).toBeLessThan(5_000);
});
