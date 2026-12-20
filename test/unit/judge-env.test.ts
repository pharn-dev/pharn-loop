// The environment of every git that judges a run (CORE-1275): what an inherited value cannot change.
import { devNull } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import { judgeEnv } from "../../src/git.js";

const SETTINGS = "'core.useReplaceRefs'='false' 'core.commitGraph'='false'";
const AS_RECORDED = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: join(devNull, "no-grafts"),
  GIT_CONFIG_PARAMETERS: SETTINGS,
};

test("turns replace refs, the grafts file and the commit-graph file off, whatever the environment sets, and keeps the rest", () => {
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

test("drops GIT_DIFF_OPTS, which sets a diff's context over any option", () => {
  expect(judgeEnv({ GIT_DIFF_OPTS: "-u3" })).toEqual(AS_RECORDED);
});

test.each([
  ["a relative entry", "bin:/usr/bin:../bin:/bin", "/usr/bin:/bin"],
  ["the entry pnpm exec puts first", "./node_modules/.bin:/bin", "/bin"],
  ["the working directory, by its name or as an empty entry", ".::/usr/bin::/bin:", "/usr/bin:/bin"],
  ["an entry in a run's worktree", `/runs/${newRunId()}/node_modules/.bin:/bin`, "/bin"],
])("leaves %s out of the PATH, and keeps the rest in order", (_name, path, kept) => {
  expect(judgeEnv({ PATH: path }).PATH).toBe(kept);
});

test.each(["", ":", "bin"])("a PATH of %j names no directory then, not the working directory", (path) => {
  expect(judgeEnv({ PATH: path }).PATH).toBe(join(devNull, "no-path"));
});

test("drops a GIT_EXEC_PATH that is relative or in a run's worktree, and keeps any other", () => {
  expect(judgeEnv({ GIT_EXEC_PATH: "exec" })).toEqual(AS_RECORDED);
  expect(judgeEnv({ GIT_EXEC_PATH: `/runs/${newRunId()}/exec` })).toEqual(AS_RECORDED);
  expect(judgeEnv({ GIT_EXEC_PATH: "/opt/git/exec" })).toEqual({ GIT_EXEC_PATH: "/opt/git/exec", ...AS_RECORDED });
});

test("given its own result, changes nothing", () => {
  const env = judgeEnv({ PATH: "bin:/bin", GIT_GLOB_PATHSPECS: "1" });
  expect(judgeEnv(env)).toEqual(env);
});

test("puts its settings after those the environment passes git, so they win, and only once", () => {
  const given = "'core.useReplaceRefs'='true'";
  const env = judgeEnv({ GIT_CONFIG_PARAMETERS: given });
  expect(env.GIT_CONFIG_PARAMETERS).toBe(`${given} ${SETTINGS}`);
  expect(judgeEnv(env)).toEqual(env);
});
