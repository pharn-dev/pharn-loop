// Which process group the driver kills once a git of its commit has ended (CORE-1379). `process.kill` is a stand-in here:
// a kill of the wrong group would end the test runner, and the shell pipeline it runs in.
import { afterEach, expect, test, vi } from "vitest";
import { endGroupOf } from "../../src/git.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const refused = (code: string): Error => Object.assign(new Error(`kill ${code}`), { code });

/** Stands in for `process.kill`: `leader` is what the system says of the process git was, `group` of what is left in its group. */
const standIn = (leader: string | null, group: string | null = null) =>
  vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
    const code = signal === 0 ? leader : group;
    if (code !== null) throw refused(code);
    return true;
  });

test("what is left in the group git led is killed", () => {
  const kill = standIn("ESRCH");
  endGroupOf(4321);
  expect(kill.mock.calls).toEqual([
    [4321, 0],
    [-4321, "SIGKILL"],
  ]);
});

// The driver goes on once git's output is closed, which a process git's filter left can hold open long after git ended.
test.each([
  ["of the same user", null],
  ["of another user", "EPERM"],
])("a later process %s that was given git's id leads a group that is not git's: nothing is killed", (_, code) => {
  const kill = standIn(code);
  endGroupOf(4321);
  expect(kill.mock.calls).toEqual([[4321, 0]]);
});

test("a git that did not start, whose process id spawnSync gives as 0, has no group: the driver's own is not killed", () => {
  const kill = standIn(null);
  endGroupOf(0);
  expect(kill).not.toHaveBeenCalled();
});

test("a group nothing is left in is no error", () => {
  standIn("ESRCH", "ESRCH");
  expect(() => endGroupOf(4321)).not.toThrow();
});
