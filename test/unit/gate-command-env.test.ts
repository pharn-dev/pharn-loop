// The environment of the setup and gate commands: what git reads there, whatever the run's own environment sets.
import { expect, test } from "vitest";
import { gateCommandEnv } from "../../src/command-ports.js";

test("git reads no commit-graph file, whatever the environment sets before, and the rest is kept (CORE-1943)", () => {
  const given = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.commitGraph",
    GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_PARAMETERS: "'core.commitGraph'='true'",
  };
  const before = { ...given };
  expect(gateCommandEnv(given, "/worktree", [])).toEqual({
    ...given,
    // git takes the last value, and reads GIT_CONFIG_COUNT before this variable.
    GIT_CONFIG_PARAMETERS: "'core.commitGraph'='true' 'protocol.ext.allow'='never' 'core.commitGraph'='false'",
  });
  expect(given).toEqual(before);
});
