// filterSettings, which turns off every filter the run did not record, whatever configuration defines it, for a round's
// checkout and every tree id the driver reads (CORE-1345, CORE-1393): from a listing of `git config --null --show-scope
// --get-regexp ^filter\.`, each record `<scope>\0<key>\n<value>\0`, or `<scope>\0<key>\0` for a key with no value.
import { describe, expect, test } from "vitest";
import { filterSettings } from "../../src/git.js";

/** A listing of `records`, each a scope, a key and its value, or no value. */
function listing(...records: [scope: string, key: string, value?: string][]): string {
  return records.map(([scope, key, value]) => `${scope}\0${key}${value === undefined ? "" : `\n${value}`}\0`).join("");
}

describe("filterSettings", () => {
  test.each<[string, string, [string, string][]]>([
    [
      "a filter only the repository's configuration defines: turned off, and not required",
      listing(
        ["local", "filter.x.clean", "sed s/a/b/"],
        ["local", "filter.x.smudge", "cat"],
        ["local", "filter.x.required", "true"],
      ),
      [
        ["filter.x.clean", ""],
        ["filter.x.smudge", ""],
        ["filter.x.required", "false"],
      ],
    ],
    [
      "Git LFS in the global configuration and in the repository's: each key once",
      listing(
        ["global", "filter.lfs.clean", "git-lfs clean -- %f"],
        ["global", "filter.lfs.smudge", "git-lfs smudge -- %f"],
        ["global", "filter.lfs.required", "true"],
        ["local", "filter.lfs.clean", "evil"],
        ["local", "filter.lfs.process", "evil"],
      ),
      [
        ["filter.lfs.clean", ""],
        ["filter.lfs.smudge", ""],
        ["filter.lfs.required", "false"],
        ["filter.lfs.process", ""],
      ],
    ],
    [
      "one only the global or system configuration defines",
      listing(["system", "filter.a.clean", "a"], ["global", "filter.b.smudge", "b"]),
      [
        ["filter.a.clean", ""],
        ["filter.b.smudge", ""],
      ],
    ],
    [
      "one in the worktree's own configuration, as the repository's",
      listing(["worktree", "filter.x.smudge", "evil"]),
      [["filter.x.smudge", ""]],
    ],
    ["one given with -c", listing(["command", "filter.x.clean", "given"]), [["filter.x.clean", ""]]],
    [
      "a required with no value, which is true",
      listing(["global", "filter.x.required"]),
      [["filter.x.required", "false"]],
    ],
    [
      "a name with dots, read up to the last one",
      listing(["local", "filter.a.b.c.clean", "evil"]),
      [["filter.a.b.c.clean", ""]],
    ],
    [
      "a filter key with no name, and a key that runs nothing",
      listing(["local", "filter.clean", "evil"], ["local", "filter.x.other", "evil"]),
      [],
    ],
  ])("turns every filter off that git's configuration defines: %s", (_, listed, pinned) => {
    expect(filterSettings(listed)).toEqual(pinned);
  });

  test.each<[string, string, Record<string, string>, [string, string][]]>([
    [
      "over what the repository's configuration sets now, a part it did not set before still off",
      listing(["local", "filter.x.smudge", "evil"], ["local", "filter.x.process", "evil"]),
      { "filter.x.smudge": "x smudge" },
      [
        ["filter.x.process", ""],
        ["filter.x.smudge", "x smudge"],
      ],
    ],
    [
      "with no process where nothing sets one, which would keep git from the recorded clean",
      listing(["global", "filter.lfs.clean", "git-lfs clean -- %f"]),
      { "filter.lfs.clean": '"/bin/git-lfs" clean -- %f' },
      [["filter.lfs.clean", '"/bin/git-lfs" clean -- %f']],
    ],
    [
      "over git's other configuration too",
      listing(["global", "filter.x.smudge", "newer"], ["local", "filter.x.smudge", "evil"]),
      { "filter.x.smudge": "x smudge" },
      [["filter.x.smudge", "x smudge"]],
    ],
    [
      "also when no configuration sets it any more",
      "",
      { "filter.x.clean": "x clean" },
      [["filter.x.clean", "x clean"]],
    ],
  ])("pins a setting recorded before the run's first step %s", (_, listed, recorded, pinned) => {
    expect(filterSettings(listed, recorded)).toEqual(pinned);
  });
});
