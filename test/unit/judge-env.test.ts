// The environment of every git that judges a run (CORE-1275): what an inherited value cannot change.
import { devNull } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { judgeEnv } from "../../src/git.js";

const AS_RECORDED = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: join(devNull, "no-grafts") };

test("turns replace refs and the grafts file off, whatever the environment sets, and keeps the rest", () => {
  expect(judgeEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin", ...AS_RECORDED });
  const given = { GIT_NO_REPLACE_OBJECTS: "", GIT_GRAFT_FILE: ".git/info/grafts", GIT_REPLACE_REF_BASE: "refs/x/" };
  const before = { ...given };
  expect(judgeEnv(given)).toEqual({ GIT_REPLACE_REF_BASE: "refs/x/", ...AS_RECORDED });
  expect(given).toEqual(before);
});

test("drops every variable that changes how git reads a pathspec", () => {
  const pathspecs = {
    GIT_LITERAL_PATHSPECS: "1",
    GIT_GLOB_PATHSPECS: "1",
    GIT_NOGLOB_PATHSPECS: "1",
    GIT_ICASE_PATHSPECS: "1",
  };
  expect(judgeEnv(pathspecs)).toEqual(AS_RECORDED);
});

test("given its own result, changes nothing", () => {
  const env = judgeEnv({ PATH: "/bin", GIT_GLOB_PATHSPECS: "1" });
  expect(judgeEnv(env)).toEqual(env);
});
