// Which process group the driver kills once a git of its commit has ended (CORE-1379). `process.kill` is a stand-in here:
// a kill of the wrong group would end the test runner, and the shell pipeline it runs in.
import { afterEach, expect, test, vi } from "vitest";
import { endGroupOf } from "../../src/git.js";

afterEach(() => {
  vi.restoreAllMocks();
});

test("what is left in the group git led is killed", () => {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  endGroupOf(4321);
  expect(kill.mock.calls).toEqual([[-4321, "SIGKILL"]]);
});

test("a git that did not start, whose process id spawnSync gives as 0, has no group: the driver's own is not killed", () => {
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  endGroupOf(0);
  expect(kill).not.toHaveBeenCalled();
});

test("a group nothing is left in is no error", () => {
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  expect(() => endGroupOf(4321)).not.toThrow();
});
