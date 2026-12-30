// What a stop says when git in the repository does not show a person what the run's commit holds (CORE-1534), and which
// runs such a stop ended.
import { expect, test } from "vitest";
import { shownOtherwise, stoppedByLook } from "../../src/driver/driver.js";
import type { Shown } from "../../src/driver/ports.js";
import type { RunState, StepRecord, SwapSettled } from "../../src/driver/state.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

const run = { branch: "pharn-loop/add-mul-1a2b", base: "0".repeat(40) };
const [id, other] = ["a".repeat(40), "b".repeat(40)];
const NOTHING: Shown = { mismatched: [], replaced: [], parents: null, name: null, taken: [], files: [] };
const files = Array.from({ length: 21 }, (_, at) => `src/${at}\n.js`);

test.each<[string, Partial<Shown>, string | null]>([
  ["nothing", {}, null],
  ["a false copy", { mismatched: [id] }, `git's objects ${id} do not hold what their ids name`],
  [
    "replace refs",
    {
      replaced: [
        { id, path: "src/a b.js" },
        { id, path: "" },
        { id: run.base, path: null },
        { id: other, path: null },
      ],
    },
    `replace refs in this repository show something else in the place of "src/a b.js" (${id}), "/" (${id}), ` +
      `the base commit ${run.base}, the run's commit ${other}`,
  ],
  [
    "other parents",
    { parents: other },
    `git in this repository gives the run's commit the parents ${other}, not the base`,
  ],
  ["no parent", { parents: "" }, "git in this repository gives the run's commit no parent, not the base"],
  [
    "another commit by the branch's name",
    { name: other },
    `git in this repository takes the name "${run.branch}" for the commit ${other}, not for the run's branch`,
  ],
  [
    "refs of its id",
    { taken: ["refs/tags/abcd", "refs/heads/abcd"] },
    "refs in this repository have a name that git takes for the id of the run's commit: refs/tags/abcd, refs/heads/abcd",
  ],
  [
    "other files",
    { files },
    `git in this repository does not show what the run's commit holds: ${files
      .slice(0, 20)
      .map((file) => JSON.stringify(file))
      .join(", ")}, and 1 more`,
  ],
])("%s", (_name, shown, why) => {
  expect(shownOtherwise({ ...NOTHING, ...shown }, run)).toBe(why);
});

/** The state of a run that stopped terminal (git-error) after the check `last`, with a red test turn or none. */
function stoppedAfter(
  last: Partial<StepRecord>,
  swap: SwapSettled | null,
  red = false,
  cause: "git-error" | "check-error" = "git-error",
): RunState {
  const { testFirst } = sampleState();
  const result = red ? { kind: "red" as const, assertion: 1, missing: 0, commit: id } : testFirst.result;
  return sampleState({
    phase: "stopped",
    stop: { stop: "terminal", cause, step: "a step" },
    testFirst: { ...testFirst, result },
    steps: [sampleStep({ kind: "check", iteration: 1, ...last })],
    swap,
  });
}

/** What only a run that passed its last check and has no further step has settled. */
const OFF: SwapSettled = { kind: "off", why: "no-test-command" };
const NOT_ONE: SwapSettled = { kind: "off", why: "not-one-command" };

test.each<[string, RunState, boolean]>([
  ["the last check of a run passed", stoppedAfter({}, OFF), true],
  ["its second check did, after a red test turn", stoppedAfter({ kind: "check-tests" }, OFF, true), true],
  ["only the first of the two did", stoppedAfter({}, null, true), false],
  ["the swap check ended", stoppedAfter({ kind: "swap" }, OFF), true],
  [
    "the swap check did not start, for a test command that is not one",
    stoppedAfter({ kind: "swap", exitCode: null }, NOT_ONE),
    true,
  ],
  // What the driver reads after the swap check failed: its result does not count.
  ["the swap check was not compared", stoppedAfter({ kind: "swap" }, null), false],
  ["the last check passed, and the swap check did not begin", stoppedAfter({}, null), false],
  // What the driver reads before the first agent turn failed: the run has no change to deliver.
  ["the check at entry did", stoppedAfter({ iteration: 0 }, null), false],
  ["the check was red", stoppedAfter({ exitCode: 1 }, null), false],
  ["the work tree could not be read after the check", stoppedAfter({ tree: null }, OFF), false],
  ["the check itself failed", stoppedAfter({}, null, false, "check-error"), false],
  ["a gate command was the last step", stoppedAfter({ kind: "gate" }, null), false],
])("when %s, whether the look stopped it", (_name, state, stopped) => {
  expect(stoppedByLook(state)).toBe(stopped);
});
