// A run in a sparse partial clone of a repository with many workspace packages, and one whose agent turn merges or
// cherry-picks files outside the sparse-checkout cone that the clone never fetched (CORE-1389), by the command line in
// the test process.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import { driverRepo, printedRunId, readRunState, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { type PartialClone, partialClone } from "../support/partial-clone.js";
import { stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const PACKAGES = 30;

function newClone(files: Record<string, string> = {}, how?: readonly string[]): PartialClone {
  const all: Record<string, string> = { "package.json": '{"name":"root","private":true}\n', ...files };
  for (let at = 0; at < PACKAGES; at++) {
    const dir = `packages/p${at}`;
    all[`${dir}/package.json`] = JSON.stringify({ name: `p${at}`, scripts: { postinstall: "node build.js" } });
    all[`${dir}/build.js`] = `// ${at}\n`;
  }
  const origin = driverRepo(all);
  onTestFinished(origin.cleanup);
  return partialClone(origin, how);
}

/** Runs a task in `clone`. `npm ci` never runs, after `true ||`: naming it makes the setup command an install. */
function start(clone: PartialClone): ReturnType<typeof runCli> {
  const agent = writeScenario({ steps: [{ write: "code.txt", content: "changed\n" }] });
  onTestFinished(agent.cleanup);
  const argv = ["run", "Make the feature", "--agent-command", stubAgentCommand(agent.path), "--gate", WRITES_COVERAGE];
  return runCli([...argv, "--test-first", "never", "--setup", "true || npm ci"], clone);
}

/**
 * A sparse partial clone whose cone is `in/` and whose `origin/other`, fetched with `--filter=blob:none` before `run`,
 * adds `othercone/added.txt`, a blob `main` does not hold and the clone has not fetched.
 */
function cloneWithUnfetchedBranch(): { clone: PartialClone; missingBlob: string } {
  const origin = driverRepo({ "in/app.txt": "base\n", "out/base.txt": "base\n" });
  onTestFinished(origin.cleanup);
  origin.git("checkout", "--quiet", "-b", "other");
  mkdirSync(join(origin.dir, "othercone"), { recursive: true });
  writeFileSync(join(origin.dir, "othercone", "added.txt"), "from other\n");
  origin.git("add", "othercone/added.txt");
  origin.git("commit", "--quiet", "--message", "other");
  const missingBlob = origin.git("rev-parse", "HEAD:othercone/added.txt").trim();
  origin.git("checkout", "--quiet", "main");
  writeFileSync(join(origin.dir, "in", "app.txt"), "main\n");
  origin.git("commit", "--quiet", "--all", "--message", "main");
  const clone = partialClone(origin);
  clone.git("sparse-checkout", "set", "in");
  clone.git("fetch", "--quiet", "origin", "other:refs/remotes/origin/other");
  clone.fetches();
  expect(
    clone.git("rev-list", "--objects", "--no-object-names", "--missing=print", "--no-walk", "origin/other"),
  ).toContain(`?${missingBlob}`);
  return { clone, missingBlob };
}

test("a run whose setup command installs fetches the files it reaches together, and the rest at the checkout", async () => {
  const clone = newClone({ "docs/a.md": "a\n" });
  const ran = await start(clone);
  expect(ran.stderr).toBe("");
  expect(ran.code).toBe(EXIT_OK);
  expect(readRunState(clone, printedRunId(ran.stdout)).watch.files).toContain(`packages/p${PACKAGES - 1}/build.js`);
  // The package.json files, the files their scripts name, and what the checkout still lacks.
  expect(clone.fetches()).toBe(3);
  expect(clone.lacks()).toEqual([]);
});

test.each(["--filter=blob:none", "--filter=tree:0", "--filter=tree:0 --sparse"])(
  "a run starts from the base alone in a clone made with %s, and ends green",
  async (how) => {
    const clone = newClone({}, how.split(" "));
    const ran = await start(clone);
    // Nothing was killed, and nothing was beside the base (CORE-1530).
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    expect(clone.lacks()).toEqual([]);
  },
);

test.each([
  ["the package.json files", {}],
  ["the configuration, which is not taken for a base without one", { [CONFIG_PATH]: '{ "maxIter": 2 }\n' }],
])("a run that cannot fetch %s is refused with git's error, and makes nothing", async (_, files) => {
  const clone = newClone(files);
  const gone = join(clone.stateHome, "gone");
  clone.git("remote", "set-url", "origin", `file://${gone}`);
  const ran = await start(clone);
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toMatch(/^pharn-loop: git .* failed: /u);
  expect(ran.stderr).toContain(gone);
  expect(clone.git("branch", "--list", "pharn-loop/*")).toBe("");
  expect(existsSync(join(clone.dir, ".git", "pharn-loop", "runs"))).toBe(false);
});

test("a turn in a sparse partial clone that merges a branch with its diffstat fetches files outside the cone and ends green", async () => {
  const { clone } = cloneWithUnfetchedBranch();
  const argv = [
    "run",
    "Merge other",
    "--agent-command",
    "git merge --no-edit origin/other",
    "--gate",
    WRITES_COVERAGE,
    "--test-first",
    "never",
  ];
  const ran = await runCli(argv, clone);
  expect(ran.stderr).toContain("othercone/added.txt | 1 +");
  expect(ran.stderr).not.toContain("pharn-loop:");
  expect(ran.code).toBe(EXIT_OK);
  const state = readRunState(clone, printedRunId(ran.stdout));
  expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  expect(readFileSync(join(state.root, "othercone", "added.txt"), "utf8")).toBe("from other\n");
  expect(clone.git("show", `${state.branch}:othercone/added.txt`)).toBe("from other\n");
  // One fetch for the base's worktree at `run`, and one during the turn's `git merge`: the round and the check make none.
  expect(clone.fetches()).toBe(2);
});

test.each([["git merge --no-stat --no-edit origin/other"], ["git cherry-pick --no-commit origin/other"]])(
  "a turn in a sparse partial clone that records an unfetched file without a diffstat (%s) stops terminal (git-error), naming the object",
  async (agentCommand) => {
    const { clone, missingBlob } = cloneWithUnfetchedBranch();
    const argv = [
      "run",
      "Merge other",
      "--agent-command",
      agentCommand,
      "--gate",
      WRITES_COVERAGE,
      "--test-first",
      "never",
    ];
    const ran = await runCli(argv, clone);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(clone, printedRunId(ran.stdout));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `gate ${JSON.stringify(WRITES_COVERAGE)} (iteration 1): the repository does not hold git's objects ${missingBlob} that the round reads, and a round fetches nothing`,
    });
    // Only `run`'s checkout of the base fetched: neither the turn nor the round fetched the missing blob.
    expect(clone.fetches()).toBe(1);
    expect(
      clone.git("rev-list", "--objects", "--no-object-names", "--missing=print", "--no-walk", state.branch),
    ).toContain(`?${missingBlob}`);
  },
);

test("a turn with no transport records the merge commit before its diffstat fails, and fetching the named object lets the next run pass", async () => {
  const { clone, missingBlob } = cloneWithUnfetchedBranch();
  const baseArgv = ["run", "Merge other", "--gate", WRITES_COVERAGE, "--test-first", "never"];
  const ran = await runCli(
    [...baseArgv, "--agent-command", "GIT_ALLOW_PROTOCOL= git merge --no-edit origin/other || true"],
    clone,
  );
  expect(ran.code).toBe(EXIT_STOPPED);
  const state = readRunState(clone, printedRunId(ran.stdout));
  expect(state.stop).toEqual({
    stop: "terminal",
    cause: "git-error",
    step: `gate ${JSON.stringify(WRITES_COVERAGE)} (iteration 1): the repository does not hold git's objects ${missingBlob} that the round reads, and a round fetches nothing`,
  });
  // `run` fetched the base, `git merge` started one blocked fetch for its diffstat, and the round made none.
  expect(clone.fetches()).toBe(2);
  expect(
    clone.git("rev-list", "--objects", "--no-object-names", "--missing=print", "--no-walk", state.branch),
  ).toContain(`?${missingBlob}`);

  clone.git("fetch", "--quiet", "origin", missingBlob);
  clone.fetches();
  const next = await runCli([...baseArgv, "--agent-command", "git merge --no-stat --no-edit origin/other"], clone);
  expect(next.code).toBe(EXIT_OK);
  const nextState = readRunState(clone, printedRunId(next.stdout));
  expect(nextState.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  expect(readFileSync(join(nextState.root, "othercone", "added.txt"), "utf8")).toBe("from other\n");
  expect(clone.fetches()).toBe(0);
});
