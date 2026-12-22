// What a run reads in its base's `.gitattributes` and in git's listing of the configuration to record the filters that
// convert the base (CORE-1369): text only.
import { describe, expect, test } from "vitest";
import { configRecords, filterKey, gitCryptKey, knownFilters, namedFilters, smudges } from "../../src/conversions.js";

test("configRecords reads a value with a line break or an equals sign, and a key with no value as true", () => {
  expect(configRecords("local\0filter.a.clean\nx = 1\ny\0global\0filter.b.required\0")).toEqual([
    { scope: "local", key: "filter.a.clean", value: "x = 1\ny" },
    { scope: "global", key: "filter.b.required", value: "true" },
  ]);
  expect(configRecords("")).toEqual([]);
});

test.each<[string, ReturnType<typeof filterKey>]>([
  ["filter.a.clean", { name: "a", part: "clean" }],
  ["filter.a.b.process", { name: "a.b", part: "process" }],
  ["filter..smudge", { name: "", part: "smudge" }],
  ["filter.clean", null],
  ["filter.a.other", null],
  ["diff.a.clean", null],
])("filterKey(%j)", (key, parts) => {
  expect(filterKey(key)).toEqual(parts);
});

test.each<[string, string, string[]]>([
  [
    "one per pattern, each once",
    "*.bin filter=lfs -text\n*.key filter=git-crypt diff=git-crypt\n*.x\tfilter=lfs\n",
    ["lfs", "git-crypt"],
  ],
  ["one of a macro", "[attr]secret filter=crypt\n*.key secret\n", ["crypt"]],
  [
    "none of a comment, an unset one, one with no name, or a pattern that looks like one",
    "# *.a filter=x\n*.b -filter\n*.c filter\nfilter=d text\n",
    [],
  ],
  ["one on a line that ends with CRLF", "*.bin filter=lfs\r\n", ["lfs"]],
])("namedFilters names %s", (_, text, names) => {
  expect(namedFilters(text)).toEqual(names);
});

describe("knownFilters", () => {
  /** What it keeps of `settings`, each a key of the filter `name`, with every absolute path but one in /repo outside. */
  const kept = (name: string, settings: Record<string, string>): string[] => {
    const records = Object.entries(settings).map(([part, value]) => `local\0filter.${name}.${part}\n${value}\0`);
    return Object.keys(knownFilters([name], records.join(""), (path) => !path.startsWith("/repo/")));
  };
  const LFS = {
    clean: "git-lfs clean -- %f",
    smudge: "git-lfs smudge -- %f",
    process: "git-lfs filter-process",
    required: "true",
  };
  const CRYPT = { clean: '"git-crypt" clean', smudge: '"git-crypt" smudge', required: "true" };

  test.each<[string, string, Record<string, string>]>([
    ["Git LFS as git lfs install sets it", "lfs", LFS],
    [
      "Git LFS with --skip-smudge",
      "lfs",
      { ...LFS, smudge: "git-lfs smudge --skip -- %f", process: "git-lfs filter-process --skip" },
    ],
    ["git-crypt as git-crypt unlock sets it", "git-crypt", CRYPT],
    [
      "git-crypt with a named key, by its absolute path",
      "git-crypt-ops",
      { clean: '"/opt/my bin/git-crypt" clean --key-name=ops', smudge: "/opt/bin/git-crypt smudge --key-name=ops" },
    ],
  ])("keeps %s", (_, name, settings) => {
    expect(kept(name, settings)).toEqual(Object.keys(settings).map((part) => `filter.${name}.${part}`));
  });

  test.each<[string, string, Record<string, string>]>([
    ["another filter", "crypt", { clean: "git-crypt clean" }],
    ["a script of the repository", "lfs", { ...LFS, clean: "sh tools/clean.sh" }],
    ["a relative path", "git-crypt", { ...CRYPT, clean: "tools/git-crypt clean" }],
    ["a program inside the repository", "git-crypt", { ...CRYPT, clean: '"/repo/tools/git-crypt" clean' }],
    ["a program of another name", "git-crypt", { ...CRYPT, clean: '"/opt/not-git-crypt" clean' }],
    ["a program found by a command", "git-crypt", { ...CRYPT, clean: '"$(git rev-parse --git-dir)/git-crypt" clean' }],
    ["a double-quoted path git writes a file's name into", "lfs", { ...LFS, clean: '"/opt/%f/git-lfs" clean -- %f' }],
    ["a single-quoted path git writes a file's name into", "lfs", { ...LFS, clean: "'/opt/%f/git-lfs' clean -- %f" }],
    ["a second command", "lfs", { ...LFS, clean: "git-lfs clean -- %f; sh x.sh" }],
    ["a key file elsewhere", "git-crypt", { ...CRYPT, smudge: "git-crypt smudge --key-file=/k" }],
    ["a process git-crypt does not set", "git-crypt", { ...CRYPT, process: "git-crypt process" }],
    ["an empty command", "lfs", { ...LFS, smudge: "" }],
  ])("keeps no setting of a filter with %s", (_, name, settings) => {
    expect(kept(name, settings)).toEqual([]);
  });

  test("keeps the last value of each setting, and only of the filters named", () => {
    const listing =
      "global\0filter.lfs.clean\nsh x.sh\0local\0filter.lfs.clean\ngit-lfs clean -- %f\0local\0filter.git-crypt.clean\ngit-crypt clean\0";
    expect(knownFilters(["lfs"], listing, () => true)).toEqual({ "filter.lfs.clean": "git-lfs clean -- %f" });
  });
});

test("smudges is true for a filter with a smudge or a process command only", () => {
  const filters = {
    "filter.a.smudge": "cat",
    "filter.b.process": "p",
    "filter.c.clean": "c",
    "filter.d.smudge": "",
  };
  expect(["a", "b", "c", "d", "constructor"].map((name) => smudges(filters, name))).toEqual([
    true,
    true,
    false,
    false,
    false,
  ]);
});

describe("gitCryptKey", () => {
  test.each<[string, string, Record<string, string>, string | null]>([
    ["git-crypt's own command", "git-crypt", { smudge: '"git-crypt" smudge' }, "default"],
    ["a named key", "git-crypt-ops", { smudge: '"/opt/git-crypt" smudge --key-name=ops' }, "ops"],
    ["no smudge command", "git-crypt", { clean: "git-crypt clean" }, null],
    ["another filter", "crypt", { smudge: "crypt smudge" }, null],
  ])("%s", (_, name, parts, key) => {
    const filters = Object.fromEntries(Object.entries(parts).map(([part, value]) => [`filter.${name}.${part}`, value]));
    expect(gitCryptKey(filters, name)).toBe(key);
  });
});
