// What a run takes over from the records that earlier runs kept of the refs, and what a person takes of one (CORE-1661): pure
// code, with no git. test/fixtures/refs.test.ts holds what a run then stops for, and test/fixtures/left-refs.test.ts the files.
import { describe, expect, test } from "vitest";
import type { EarlierRef } from "../../src/driver/state.js";
import { acceptedAt, type FoundRefs, movedByRuns, type Refs } from "../../src/gate/refs.js";

const MAIN = "refs/remotes/origin/main";

describe("a ref that is not where an earlier run found it (CORE-1661)", () => {
  const [P, X, Y, Z] = ["a", "b", "c", "d"].map((char) => char.repeat(40)) as [string, string, string, string];
  const [TAG, BRANCH] = ["refs/tags/origin/main", "refs/heads/origin/main"];
  /** A ref that git finds by three names has them in git's order. */
  const FULL = [MAIN, "remotes/origin/main"];
  const OF_MAIN = [...FULL, "origin/main"];
  const OF_TAG = [TAG, "tags/origin/main"];
  const run = (was: Refs, after: Refs | null, earlier: FoundRefs["earlier"] = []): FoundRefs => ({
    before: was,
    earlier,
    after,
  });
  const entry = (ref: string, names: string[], was: string | null, led = was): EarlierRef => ({ ref, names, was, led });
  const branch = (name: string): string[] => [`refs/heads/${name}`, `heads/${name}`, name];
  /** The tag that a run left where the name origin/main led to `was`. */
  const tagged = (was: string): EarlierRef => entry(TAG, ["origin/main"], was, null);

  test.each<[string, FoundRefs[], Refs, FoundRefs["earlier"]]>([
    ["is nothing where all are as it found them", [run({ [MAIN]: P }, { [MAIN]: P })], { [MAIN]: P }, []],
    [
      "is held against that, where the run left it",
      [run({ [MAIN]: P }, { [MAIN]: X })],
      { [MAIN]: X },
      [entry(MAIN, OF_MAIN, P)],
    ],
    [
      "is the person's, where it moved again once the run had ended",
      [run({ [MAIN]: P }, { [MAIN]: X })],
      { [MAIN]: Y },
      [],
    ],
    ["is the person's, where they removed it once the run had ended", [run({ [MAIN]: P }, { [MAIN]: P })], {}, []],
    [
      "is held against that wherever it leads, when nothing says how that run ended",
      [run({ [MAIN]: P }, null)],
      { [MAIN]: Y },
      [entry(MAIN, OF_MAIN, P)],
    ],
    [
      "is a tag that takes the name, also one that only shows once that run had ended",
      [run({ [MAIN]: P }, { [MAIN]: P })],
      { [MAIN]: P, [TAG]: X },
      [tagged(P)],
    ],
    [
      "is a new main, which a tool asks for by itself",
      [run({ [MAIN]: P }, null)],
      { [MAIN]: P, "refs/heads/main": X },
      [entry("refs/heads/main", ["main"], null)],
    ],
    [
      "is a new main since that run had ended too: git can have passed over it",
      [run({ [MAIN]: P }, { [MAIN]: P })],
      { [MAIN]: P, "refs/heads/main": X },
      [entry("refs/heads/main", ["main"], null)],
    ],
    [
      "is a new tag where that run left it, for its history alone",
      [run({}, { "refs/tags/v9": X })],
      { "refs/tags/v9": X },
      [{ ...entry("refs/tags/v9", ["refs/tags/v9"], null), inHistory: true }],
    ],
    [
      "is not a new tag, or a new branch, since that run had ended",
      [run({}, {})],
      { "refs/tags/v9": X, "refs/heads/new": X },
      [],
    ],
    ["is not a new branch of a name that no gate asked for", [run({}, null)], { "refs/heads/new": X }, []],
    [
      "is not a new branch behind a tag of its name, which takes no name",
      [run({ "refs/tags/1.2": P }, { "refs/tags/1.2": P })],
      { "refs/tags/1.2": P, "refs/heads/1.2": X },
      [],
    ],
    [
      "is one that is gone too, for the next to come back by",
      [run({ "refs/heads/x": P }, null)],
      {},
      [entry("refs/heads/x", branch("x"), P)],
    ],
    [
      "is handed on by a run between, and held against each place that one of the two found it at",
      [run({ [MAIN]: X }, { [MAIN]: Y }, [entry(MAIN, OF_MAIN, P)])],
      { [MAIN]: Y },
      [entry(MAIN, OF_MAIN, P), entry(MAIN, OF_MAIN, X)],
    ],
    [
      "is handed on no more once it moved again after that run",
      [run({ [MAIN]: X }, { [MAIN]: X }, [entry(MAIN, OF_MAIN, P)])],
      { [MAIN]: Y },
      [],
    ],
    [
      "is handed on by its name when a run between put the ref back and left a tag in front of it",
      [run({ [MAIN]: X }, { [MAIN]: P, [TAG]: Y }, [entry(MAIN, OF_MAIN, P)])],
      { [MAIN]: P, [TAG]: Y },
      [tagged(P), entry(MAIN, FULL, X), tagged(X)],
    ],
    [
      "is handed on by its name when a person fetched after a run between that left such a tag",
      [run({ [MAIN]: X }, { [MAIN]: X, [TAG]: Y }, [entry(MAIN, OF_MAIN, P)])],
      { [MAIN]: Z, [TAG]: Y },
      [tagged(P), tagged(X)],
    ],
    [
      "is a tag held against where each of its names led",
      [
        run(
          { [MAIN]: P, "refs/remotes/tags/origin/main": X },
          { [MAIN]: P, "refs/remotes/tags/origin/main": X, [TAG]: Y },
        ),
      ],
      { [MAIN]: P, "refs/remotes/tags/origin/main": X, [TAG]: Y },
      [tagged(P), entry(TAG, ["tags/origin/main"], X, null)],
    ],
    [
      "is a branch that a run between left for the name in place of such a tag",
      [run({ [MAIN]: P, [TAG]: X }, { [MAIN]: P, [BRANCH]: Y }, [tagged(P)])],
      { [MAIN]: P, [BRANCH]: Y },
      [entry(BRANCH, ["origin/main"], P, null), entry(BRANCH, ["origin/main"], X, null), entry(TAG, OF_TAG, X)],
    ],
    [
      "is a branch by the name alone that it has once a person removed the tag before it",
      [run({ "refs/tags/v1": P, "refs/heads/v1": X }, { "refs/tags/v1": P, "refs/heads/v1": X })],
      { "refs/heads/v1": X },
      [entry("refs/heads/v1", ["v1"], P, X)],
    ],
    [
      "is a branch by the names that a tag of its name leaves it",
      [run({ "refs/tags/v1": P, "refs/heads/v1": Y }, { "refs/tags/v1": P, "refs/heads/v1": X })],
      { "refs/tags/v1": P, "refs/heads/v1": X },
      [entry("refs/heads/v1", ["refs/heads/v1", "heads/v1"], Y)],
    ],
    [
      "is no more a new tag that a person removed, whose name leads to what they fetched",
      [run({ [MAIN]: P, [TAG]: X }, { [MAIN]: P, [TAG]: X }, [tagged(P)])],
      { [MAIN]: Z },
      [],
    ],
    [
      "is a tag that went during a run between by its own names alone, and not what a person fetched",
      [run({ [MAIN]: P, [TAG]: X }, { [MAIN]: P }, [tagged(P)])],
      { [MAIN]: Z },
      [entry(TAG, OF_TAG, X)],
    ],
    [
      "is one that the person made between two runs, held against where the second found it",
      [run({ "refs/heads/develop": P }, { "refs/heads/develop": X }), run({}, {})],
      { "refs/heads/develop": X },
      [entry("refs/heads/develop", branch("develop"), P)],
    ],
    [
      "may have a name that every object has",
      [run({ constructor: P }, null), run({ "refs/heads/toString": P }, { "refs/heads/toString": P })],
      { constructor: X, "refs/heads/toString": P, toString: X },
      [entry("constructor", ["constructor"], P), entry("toString", ["toString"], P, null)],
    ],
  ])("%s", (_, runs, now, expected) => {
    expect(movedByRuns(runs, now)).toEqual(expected);
  });

  describe("once a person took it where it leads", () => {
    const develop = entry("refs/heads/develop", branch("develop"), P);
    const taken = (moved: EarlierRef[], now: Refs, next: Refs): EarlierRef[] =>
      movedByRuns([acceptedAt(moved, now, true)], next);

    test("is theirs, and so is what they fetch after that", () => {
      const moved = [entry(MAIN, OF_MAIN, P)];
      expect(acceptedAt(moved, { [MAIN]: X }, true)).toEqual(run({ [MAIN]: X }, { [MAIN]: X }));
      expect(taken(moved, { [MAIN]: X }, { [MAIN]: X })).toEqual([]);
      expect(taken(moved, { [MAIN]: X }, { [MAIN]: Y })).toEqual([]);
    });

    test("is not when git did not show it then", () => {
      expect(taken([entry(MAIN, OF_MAIN, P)], { [MAIN]: X }, { [MAIN]: X, [TAG]: Y })).toEqual([tagged(X)]);
      expect(taken([develop], {}, {})).toEqual([develop]);
      expect(taken([develop], {}, { "refs/heads/develop": X })).toEqual([develop]);
    });

    test("counts when it moves later, while something of the run may still run", () => {
      const now = { [MAIN]: X };
      expect(acceptedAt([], now, false)).toEqual(run(now, null));
      expect(movedByRuns([acceptedAt([], now, false)], { [MAIN]: Y })).toEqual([entry(MAIN, OF_MAIN, X)]);
    });
  });
});
