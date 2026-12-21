// filterSettings, which turns off the filters a turn can define in the repository's own configuration for a round's
// checkout and every tree id the driver reads (CORE-1345): from a listing of `git config --null --show-scope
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
      "Git LFS in the global configuration and in the repository's: the global values",
      listing(
        ["global", "filter.lfs.clean", "git-lfs clean -- %f"],
        ["global", "filter.lfs.smudge", "git-lfs smudge -- %f"],
        ["global", "filter.lfs.process", "git-lfs filter-process"],
        ["global", "filter.lfs.required", "true"],
        ["local", "filter.lfs.clean", "evil"],
        ["local", "filter.lfs.smudge", "evil"],
        ["local", "filter.lfs.process", "evil"],
        ["local", "filter.lfs.required", "true"],
      ),
      [
        ["filter.lfs.clean", "git-lfs clean -- %f"],
        ["filter.lfs.smudge", "git-lfs smudge -- %f"],
        ["filter.lfs.process", "git-lfs filter-process"],
        ["filter.lfs.required", "true"],
      ],
    ],
    [
      "local clean and smudge over a global Git LFS with no process: only those two, to the global values",
      listing(
        ["global", "filter.lfs.clean", "lfs clean"],
        ["global", "filter.lfs.smudge", "lfs smudge"],
        ["global", "filter.lfs.required", "true"],
        ["local", "filter.lfs.clean", "evil"],
        ["local", "filter.lfs.smudge", "evil"],
      ),
      [
        ["filter.lfs.clean", "lfs clean"],
        ["filter.lfs.smudge", "lfs smudge"],
      ],
    ],
    [
      "a local process where no other configuration defines one: empty",
      listing(["global", "filter.lfs.clean", "lfs clean"], ["local", "filter.lfs.process", "evil"]),
      [["filter.lfs.process", ""]],
    ],
    [
      "a local required where no other configuration sets it: false",
      listing(["global", "filter.lfs.clean", "lfs clean"], ["local", "filter.lfs.required", "true"]),
      [["filter.lfs.required", "false"]],
    ],
    [
      "a filter only the global or system configuration defines: nothing",
      listing(["system", "filter.a.clean", "a"], ["global", "filter.b.smudge", "b"]),
      [],
    ],
    [
      "one in the worktree's own configuration, as the repository's",
      listing(["worktree", "filter.x.smudge", "evil"]),
      [["filter.x.smudge", ""]],
    ],
    [
      "a value given with -c wins over the global one",
      listing(
        ["global", "filter.x.clean", "global"],
        ["local", "filter.x.clean", "evil"],
        ["command", "filter.x.clean", "given"],
      ),
      [["filter.x.clean", "given"]],
    ],
    [
      "a required with no value, which is true",
      listing(["global", "filter.x.required"], ["local", "filter.x.required"]),
      [["filter.x.required", "true"]],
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
  ])(
    "pins every filter the repository's own configuration names to git's other configuration, and turns it off where none defines it: %s",
    (_, listed, pinned) => {
      expect(filterSettings(listed)).toEqual(pinned);
    },
  );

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
