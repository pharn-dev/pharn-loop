// A submodule the setup command checks out, against the check for an empty change (E12, CORE-1233) and the check for
// files a submodule holds that the run's commits do not record (E18, CORE-1262). The run's commits hold a submodule as
// the commit it records, never its files: checking it out changes no commit, so a turn that changes nothing after it is
// red before the gate, and only a turn that moves that commit changes the run. A turn that leaves an edit inside the
// checked-out submodule, which it did not commit there, is red before the gate too, whatever else it changed: the gate
// would run on files the squash does not hold. So is a turn that writes into the directory of a submodule with no
// repository in it, and one after which no gate command would run on a commit it records: it moved or added a submodule
// that is not checked out, or emptied one that was (CORE-1277). A resume still sees an edit inside a checked-out one,
// which no commit holds. A turn is compared with what the run held
// just before the first agent turn, so what the setup command writes or checks out, a file git does not ignore, a
// submodule moved to another commit or a file left inside a submodule, is not the agent's change. A turn that undoes
// it, and leaves the base's tree, changes nothing either. A commit the agent makes inside the checked-out submodule
// exists only in the worktree's own copy of it: `clean` keeps the run until that commit is pushed (CORE-1263).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
import { iterationsRef, runRefs } from "../../src/driver/ports.js";
import { promptFor } from "../../src/driver/prompt.js";
import type { RunState } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  stopShown,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import { expectedHead } from "../support/expected-prompt.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Make the feature";

/** Checks out the submodules the base records, as a project's setup command does. */
const SETUP = "git -c protocol.file.allow=always submodule update --init --quiet";

/** The empty-change reason the next fix turn gets after a turn that left no change. */
const EMPTY = "the run's commits hold no change from the base";

/** The reason a turn that left files in `lib` that the run's commits do not record is red (E18). */
const UNRECORDED = `the submodule "lib" holds files the run's commits do not record`;

/** The reason a turn after which the submodule at `path`, which its commit records, is not checked out is red (E18). */
const missing = (path: string): string =>
  `the submodule ${JSON.stringify(path)} is not checked out at the commit the run's commits record for it`;

/** Empties lib's directory, with nothing of git's configuration changed. */
const EMPTIES_LIB = "rm -rf lib && mkdir lib";

/** The stop of a turn that deinitialises `lib`, `step` the turn: git takes its settings out of the repository's configuration. */
const DEINITIALISED = (step: string): StopReason => ({
  stop: "needs-person",
  cause: "gate-command-changed",
  step: `${step}: git setting "submodule.lib.active", git setting "submodule.lib.url" changed since the run recorded them`,
});

/** The stop of a test turn that changed the files of `lib`. */
const NOT_TESTS: StopReason = {
  stop: "needs-person",
  cause: "non-test-change",
  step: 'test turn: "lib/" changed and not tests',
};

/** Commits inside `lib`, with an identity of its own: the clone `submodule update` makes has none. */
const COMMIT_IN_LIB =
  "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --all --message mul";

/** The same for what is staged there only: `--all` would stage the work tree over it. */
const COMMIT_STAGED_IN_LIB =
  "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --message staged";

/**
 * The real driver and the real pharn-guard each start several processes, a few seconds where the machine is busy: past
 * the default limit of a test.
 */
const RUN_TIMEOUT_MS = 120_000;

/**
 * A fixture repository whose submodule `lib` the base records at the first of its two commits, not checked out in a new
 * worktree. `next` is its second commit, which a clone of it holds too.
 */
function withLib(): { repo: FixtureRepo; first: string; next: string } {
  const lib = createFixtureRepo({ file: "library\n" });
  onTestFinished(lib.cleanup);
  const first = lib.git("rev-parse", "HEAD").trim();
  writeFileSync(join(lib.dir, "file"), "library, next\n");
  lib.git("commit", "--quiet", "--all", "--message", "next");
  const next = lib.git("rev-parse", "HEAD").trim();
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("-C", "lib", "checkout", "--quiet", first);
  repo.git("add", "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  return { repo, first, next };
}

/**
 * A fixture repository whose submodule `lib` records its own submodule `vendor`, both at their one commit. Checking lib
 * out with SETUP leaves vendor's directory empty: SETUP does not recurse.
 */
function withNestedLib(): FixtureRepo {
  const vendor = createFixtureRepo({ "v.js": "vendor\n" });
  onTestFinished(vendor.cleanup);
  const lib = createFixtureRepo({ file: "library\n" });
  onTestFinished(lib.cleanup);
  lib.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", vendor.dir, "vendor");
  lib.git("commit", "--quiet", "--message", "add the submodule vendor");
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  return repo;
}

/** Sets a sparse checkout in `lib` that leaves a.txt out. */
const SPARSE_LIB = "git -C lib sparse-checkout set --no-cone '/*' '!/a.txt'";

/** A fixture repository whose submodule `lib` holds a.txt and b.txt, not checked out in a new worktree. */
function withSparseLib(): FixtureRepo {
  const lib = createFixtureRepo({ "a.txt": "a\n", "b.txt": "b\n" });
  onTestFinished(lib.cleanup);
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add the submodule lib");
  return repo;
}

/** The stub agent playing a turn that changes nothing, and how many turns it played. */
function noOpAgent(): { command: string; sessions: () => number } {
  const scenario = writeScenario({ steps: [] });
  onTestFinished(scenario.cleanup);
  return { command: stubAgentCommand(scenario.path), sessions: () => turnsPlayed(scenario.path) };
}

/** Each step of `state` as `<kind> <iteration>`. */
function trace(state: RunState): string[] {
  return state.steps.map((step) => `${step.kind} ${step.iteration}`);
}

describe("a submodule the setup command checks out", () => {
  test(
    "a turn that changes nothing after it is red before the gate: at a cap of one the run stops at the cap, not green",
    async () => {
      // The issue's reproduction: no coverage threshold at the base, so the pinned pharn-guard only warns about the
      // empty change and exits 0 after the turn's commit.
      const { repo } = withLib();
      const agent = noOpAgent();
      const argv = ["run", TASK, "--max-iter", "1", "--setup", SETUP, "--agent-command", agent.command];
      const ran = await runCli([...argv, "--gate", WRITES_COVERAGE], repo, repo.env, pharnGuardArgv());

      expect(ran.code).toBe(EXIT_STOPPED);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${EMPTY}` });
      expect(state.squash).toBeNull();
      // No gate command and no check ran after the turn.
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(agent.sessions()).toBe(1);
      // The setup command checked the submodule out: the work tree's id now carries its hash, which the base's did not.
      expect(existsSync(join(state.root, "lib", "file"))).toBe(true);
      const build = state.steps.at(-1);
      expect(state.baseTree).not.toContain("+");
      expect(build?.tree).toContain("+");
      // The run's commits hold the base's tree: the turn's commit and the branch hold no change.
      const treeOf = (commit: string) => repo.git("rev-parse", `${commit}^{tree}`).trim();
      expect(treeOf(build?.commit ?? "")).toBe(treeOf(state.base));
      expect(build?.tree?.split("+")[0]).toBe(treeOf(state.base));
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "with turns left, the next fix turn is told that the run's commits hold no change",
    async () => {
      const { repo } = withLib();
      const agent = noOpAgent();
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: agent.command, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `fix (iteration 2): ${EMPTY}` });
      expect(state.squash).toBeNull();
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "fix 2"]);
      expect(agent.sessions()).toBe(2);
      const fix = state.steps.find((step) => step.kind === "fix");
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8")).toBe(
        `${expectedHead(state, 2, "1m0s")}\nThe gate is red after iteration 1: ${EMPTY}, so the gate commands did not run.\n`,
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn that moves the commit the submodule records changes the run: the gate judges it, and the squash holds it",
    async () => {
      const { repo, next } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: `git -C lib checkout --quiet ${next}`, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1", "check 1"]);
      expect(state.squash).not.toBeNull();
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("lib\n");
      expect(repo.git("rev-parse", `${squash}:lib`).trim()).toBe(next);
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["with other files", `printf 'library, mul\\n' > lib/file && ${COMMIT_IN_LIB}`],
    ["with the same files", `${COMMIT_IN_LIB} --allow-empty`],
  ])(
    "a commit %s made inside it counts though .gitmodules says ignore = all: the gate judges it, and the squash holds it",
    async (_files, agent) => {
      const { repo, first } = withLib();
      repo.git("config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
      repo.git("commit", "--quiet", "--all", "--message", "ignore lib");
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: `${agent} && echo x > code.txt`, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      const libHead = repo.git("-C", join(state.root, "lib"), "rev-parse", "HEAD").trim();
      expect(libHead).not.toBe(first);
      expect(repo.git("rev-parse", `${state.squash}:lib`).trim()).toBe(libHead);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a resume still sees an edit inside it, which no commit holds, and goes on once the edit is undone",
    async () => {
      const { repo } = withLib();
      const agent = noOpAgent();
      const stopped = await startRun(
        fixtureRun(repo, { task: TASK, setup: SETUP, agent: agent.command, cap: 1 }),
        fixturePorts(repo),
      );
      expect(stopped.stop?.step).toBe(`build (iteration 1): ${EMPTY}`);
      // As a driver killed after it recorded the build turn and before it ran the fix turn would have left it.
      const path = join(fixtureRunsDir(repo), stopped.id, "state.json");
      const planted = { ...stopped, phase: "fix", iteration: 2, cap: 2, stop: null };
      writeRunState(repo, planted as RunState);
      const before = readFileSync(path, "utf8");

      writeFileSync(join(stopped.root, "lib", "file"), "edited\n");
      const refused = await resumeRun(stopped.id, fixturePorts(repo));
      expect(refused.kind).toBe("refused");
      if (refused.kind === "refused") {
        // A literal prefix: a temporary directory's name may hold characters a regular expression reads as syntax.
        expect(refused.reason.startsWith(`its work tree ${stopped.root} changed since the run's last step: `)).toBe(
          true,
        );
      }
      expect(readFileSync(path, "utf8")).toBe(before);

      writeFileSync(join(stopped.root, "lib", "file"), "library\n");
      const resumed = await resumeRun(stopped.id, fixturePorts(repo));
      expect(resumed.kind).toBe("stopped");
      if (resumed.kind === "stopped") {
        expect(resumed.state.stop).toEqual({
          stop: "cap",
          cause: "iteration-cap",
          step: `fix (iteration 2): ${EMPTY}`,
        });
      }
      expect(agent.sessions()).toBe(2);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn whose only work is an edit inside it, not committed there, is red for that submodule: the run stops at the cap",
    async () => {
      const { repo } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: "printf 'edited\\n' > lib/file", cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      // E18 comes before E12: the turn's commit holds no change, and the reason names the submodule that holds one.
      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(state.squash).toBeNull();
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      // The work tree's id sees the edit after the "+"; the tree a commit holds, before it, does not.
      const check = state.steps.find((step) => step.kind === "check");
      const build = state.steps.at(-1);
      const [checkTree, checkFiles] = (check?.tree ?? "").split("+");
      const [buildTree, buildFiles] = (build?.tree ?? "").split("+");
      expect(buildTree).toBe(checkTree);
      expect(buildFiles).toBeDefined();
      expect(buildFiles).not.toBe(checkFiles);
      expect(readFileSync(join(state.root, "lib", "file"), "utf8")).toBe("edited\n");
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a turn that leaves files in a submodule the run's commits do not record (E18)", () => {
  test(
    "an edit inside a checked-out submodule, beside a change the commit holds, is red before the gate: the run stops at the cap",
    async () => {
      const { repo, first } = withLib();
      const agent = "printf 'edited\\n' > lib/file && echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(state.squash).toBeNull();
      // No gate command and no check ran on the edit.
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      const build = state.steps.at(-1);
      expect(build?.unrecordedSubmodules).toEqual(["lib"]);
      // The turn's commit holds code.txt and records lib at the base's commit: not the edit.
      expect(repo.git("diff", "--name-only", state.base, build?.commit ?? "")).toBe("code.txt\n");
      expect(repo.git("rev-parse", `${build?.commit}:lib`).trim()).toBe(first);
      expect(state.submodulesBeforeTurns).toEqual({});
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "with turns left, the next fix turn is told which submodule, and that the gate commands did not run",
    async () => {
      const { repo } = withLib();
      const agent = "printf 'edited\\n' > lib/file && echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `fix (iteration 2): ${UNRECORDED}` });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "fix 2"]);
      const fix = state.steps.find((step) => step.kind === "fix");
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8")).toBe(
        `${expectedHead(state, 2, "1m0s")}\nThe gate is red after iteration 1: ${UNRECORDED}, so the gate commands did not run.\n`,
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the same edit committed inside the submodule counts: the gate judges it, and the squash records the new commit",
    async () => {
      const { repo } = withLib();
      const agent = `printf 'library, mul\\n' > lib/file && ${COMMIT_IN_LIB} && echo x > code.txt`;
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1", "check 1"]);
      expect(state.steps.find((step) => step.kind === "build")?.unrecordedSubmodules).toEqual([]);
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("code.txt\nlib\n");
      const libHead = repo.git("-C", join(state.root, "lib"), "rev-parse", "HEAD").trim();
      expect(repo.git("rev-parse", `${squash}:lib`).trim()).toBe(libHead);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "an edit in a submodule whose repository the turn moved away is red, naming the submodule",
    async () => {
      const { repo } = withLib();
      const away = join(dirname(repo.dir), "lib-git");
      const agent = `mv lib/.git ${JSON.stringify(away)} && printf 'edited\\n' > lib/file && echo x > code.txt`;
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "code written into the directory of a submodule that is not checked out is red, naming the submodule",
    async () => {
      const { repo } = withLib();
      const agent = "printf 'mul\\n' > lib/mul.js && echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(trace(state)).toEqual(["entry 0", "check 0", "build 1"]);
      // The turn's commit holds no file of lib: git sees none in a directory that holds no repository.
      const build = state.steps.at(-1);
      expect(repo.git("diff", "--name-only", state.base, build?.commit ?? "")).toBe("code.txt\n");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a gate command that edits inside a checked-out submodule stops the run after it, naming the submodule (E17)",
    async () => {
      const { repo } = withLib();
      // Only after the turn, so the command passes the entry round on the base.
      const gate = "if [ -f feature.txt ]; then printf 'edited\\n' > lib/file; fi";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: WRITES_FEATURE, gates: [gate], cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({
        stop: "needs-person",
        cause: "gate-changed-files",
        step: `gate ${JSON.stringify(gate)} (iteration 1): "lib/" changed by the command`,
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1"]);
      expect(state.squash).toBeNull();
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a submodule whose recorded commit no gate command ran on (E18, CORE-1277)", () => {
  /** A commit no repository holds. */
  const NOWHERE = "1".repeat(40);

  /** An agent command whose first turn runs `first` and every later one `later`. */
  function inTurns(repo: FixtureRepo, first: string, later: string): string {
    const played = JSON.stringify(join(dirname(repo.dir), "played"));
    return `if [ -e ${played} ]; then ${later}; else touch ${played} && ${first}; fi`;
  }

  test.each([
    ["moved to another commit", "lib", (next: string) => `git update-index --cacheinfo 160000,${next},lib`],
    ["moved to a commit no repository holds", "lib", () => `git update-index --cacheinfo 160000,${NOWHERE},lib`],
    [
      "added, with an empty directory",
      "vendor/x",
      (next: string) => `mkdir -p vendor/x && git update-index --add --cacheinfo 160000,${next},vendor/x`,
    ],
    [
      "added in the index only, marked skip-worktree",
      "vendor/x",
      (next: string) =>
        `git update-index --add --cacheinfo 160000,${next},vendor/x && git update-index --skip-worktree vendor/x`,
    ],
  ])(
    "one that is not checked out, %s, beside a change the gate passes, is red before the gate",
    async (_how, path, agent) => {
      const { repo, first, next } = withLib();
      const run = fixtureRun(repo, { task: TASK, agent: `echo x > code.txt && ${agent(next)}`, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `build (iteration 1): ${missing(path)}`,
      });
      expect(state.squash).toBeNull();
      expect(trace(state)).toEqual(["entry 0", "check 0", "build 1"]);
      // lib is not checked out before the turn either: that record exempts it only at the commit it had then.
      expect(state.notCheckedOutBeforeTurns).toEqual({ lib: first });
      const build = state.steps.at(-1);
      expect(build?.notCheckedOut).toEqual([path]);
      expect(build?.unrecordedSubmodules).toEqual([]);
      // The turn's commit does record it: nothing else would have stopped the run.
      const recorded = repo.git("rev-parse", `${build?.commit}:${path}`).trim();
      expect([next, NOWHERE]).toContain(recorded);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one inside a checked-out submodule, not checked out and moved by a commit there, is red, naming the inner one",
    async () => {
      const repo = withNestedLib();
      const agent =
        `git -C lib update-index --cacheinfo 160000,${NOWHERE},vendor && ${COMMIT_STAGED_IN_LIB} && ` +
        "echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      const step = `build (iteration 1): ${missing("lib/vendor")}`;
      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(Object.keys(state.notCheckedOutBeforeTurns ?? {})).toEqual(["lib/vendor"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one inside a checked-out submodule that setup checked out too and the turn deinitialised is red, naming the inner one",
    async () => {
      const repo = withNestedLib();
      const agent = "echo x > code.txt && git -C lib submodule --quiet deinit --force vendor";
      const run = fixtureRun(repo, { task: TASK, setup: `${SETUP} --recursive`, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      const step = `build (iteration 1): ${missing("lib/vendor")}`;
      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step });
      expect(state.notCheckedOutBeforeTurns).toEqual({});
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["only checks it out", "green", SETUP],
    [
      "moves that one by a commit there",
      "cap",
      `${SETUP} && git -C lib update-index --cacheinfo 160000,${NOWHERE},vendor && ${COMMIT_STAGED_IN_LIB}`,
    ],
  ])(
    "one inside a submodule that only the turn checked out: when the turn %s, the run stops %s",
    async (_how, stop, agent) => {
      const repo = withNestedLib();
      const run = fixtureRun(repo, { task: TASK, agent: `echo x > code.txt && ${agent}`, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      // vendor is not checked out in either run. Before the turn lib was not either, so nothing recorded vendor.
      expect(Object.keys(state.notCheckedOutBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.stop?.stop).toBe(stop);
      const named = state.steps.find((step) => step.kind === "build")?.notCheckedOut;
      expect(named).toEqual(stop === "green" ? [] : ["lib/vendor"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command checked out and the turn deinitialised is red, though the turn's commit records it as before",
    async () => {
      const { repo, first } = withLib();
      const agent = "echo x > code.txt && git submodule --quiet deinit --force lib";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      // It takes the submodule out of git's configuration too, which stops the run first (CORE-1577).
      expect(state.stop).toEqual(DEINITIALISED("build (iteration 1)"));
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(state.notCheckedOutBeforeTurns).toEqual({});
      expect(repo.git("rev-parse", `${state.steps.at(-1)?.commit}:lib`).trim()).toBe(first);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command checked out and the turn emptied is red, though the turn's commit records it as before",
    async () => {
      const { repo, first } = withLib();
      const agent = `echo x > code.txt && ${EMPTIES_LIB}`;
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `build (iteration 1): ${missing("lib")}`,
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(state.notCheckedOutBeforeTurns).toEqual({});
      expect(repo.git("rev-parse", `${state.steps.at(-1)?.commit}:lib`).trim()).toBe(first);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "stays red after a fix turn that leaves it: a turn is judged from before the first one, not from the one before it",
    async () => {
      const { repo, next } = withLib();
      const agent = inTurns(repo, `git update-index --cacheinfo 160000,${next},lib`, "echo x > code.txt");
      const run = fixtureRun(repo, { task: TASK, agent, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `fix (iteration 2): ${missing("lib")}` });
      expect(trace(state)).toEqual(["entry 0", "check 0", "build 1", "fix 2"]);
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["checks it out: the gate runs on it, and the squash records the move", () => SETUP, "code.txt\nlib\n"],
    [
      "puts its recorded commit back",
      (first: string) => `git update-index --cacheinfo 160000,${first},lib`,
      "code.txt\n",
    ],
  ])(
    "ends green once the fix turn %s",
    async (_how, fix, changed) => {
      const { repo, first, next } = withLib();
      const moves = `echo x > code.txt && git update-index --cacheinfo 160000,${next},lib`;
      const run = fixtureRun(repo, { task: TASK, agent: inTurns(repo, moves, fix(first)), cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
      expect(trace(state)).toEqual(["entry 0", "check 0", "build 1", "fix 2", "gate 2", "check 2"]);
      expect(repo.git("diff", "--name-only", state.base, state.squash ?? "")).toBe(changed);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "the gate runs on one the turn moved and checked out, and not on one it only checked out, which setup leaves out",
    async () => {
      const { repo, next } = withLib();
      // What each round's gate found in lib: the entry round's, then the one after the turn.
      const seen = join(dirname(repo.dir), "seen");
      const gates = [`cat lib/file >> '${seen}' 2> /dev/null || echo none >> '${seen}'`];
      const start = async (agent: string) => {
        const state = await startRun(fixtureRun(repo, { task: TASK, agent, gates, cap: 1 }), fixturePorts(repo));
        expect(state.stop?.stop).toBe("green");
      };
      await start(`echo x > code.txt && ${SETUP} && git -C lib checkout --quiet ${next}`);
      await start(`echo x > code.txt && ${SETUP}`);
      expect(readFileSync(seen, "utf8")).toBe("none\nlibrary, next\nnone\nnone\n");
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["leaves it as it is", undefined, () => "echo x > code.txt", "code.txt\n"],
    [
      "checks it out at another commit",
      undefined,
      (next: string) => `${SETUP} && git -C lib checkout --quiet ${next}`,
      "lib\n",
    ],
    ["removes it", undefined, () => "git rm --quiet lib", ".gitmodules\nlib\n"],
    [
      "leaves it at the commit setup moved it to",
      (next: string) => `git update-index --cacheinfo 160000,${next},lib`,
      () => "echo x > code.txt",
      "code.txt\nlib\n",
    ],
  ])(
    "is no reason for red in a project that does not check it out, when the turn %s",
    async (_how, setup, agent, changed) => {
      const { repo, next } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup: setup?.(next) ?? null, agent: agent(next), cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(state.steps.find((step) => step.kind === "build")?.notCheckedOut).toEqual([]);
      expect(repo.git("diff", "--name-only", state.base, state.squash ?? "")).toBe(changed);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "is named beside one that holds files no commit records, each with its own line, and the next prompt holds both",
    async () => {
      const { repo, next } = withLib();
      const both = `printf 'edited\\n' > lib/file && mkdir -p vendor/x && git update-index --add --cacheinfo 160000,${next},vendor/x`;
      const run = fixtureRun(repo, {
        task: TASK,
        setup: SETUP,
        agent: inTurns(repo, both, "echo x > code.txt"),
        cap: 2,
      });
      const ports = fixturePorts(repo);

      const state = await startRun(run, ports);

      const line = `${UNRECORDED}, and ${missing("vendor/x")}`;
      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `fix (iteration 2): ${line}` });
      expect(state.steps.at(-1)).toMatchObject({ unrecordedSubmodules: ["lib"], notCheckedOut: ["vendor/x"] });
      expect(promptFor({ ...state, phase: "fix" }, { outputTail: () => null, fixes: () => null })).toContain(
        `The gate is red after iteration 1: ${line}, so the gate commands did not run.\nA submodule that is not checked out stays red `,
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "is not counted when the turn only removes files setup left in its directory: nothing the squash lacks is there",
    async () => {
      const { repo } = withLib();
      const agent = "echo x > code.txt && rm lib/cache";
      const run = fixtureRun(repo, { task: TASK, setup: "echo cache > lib/cache", agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(Object.keys(state.submodulesBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "is judged from the state file after a resume: the fix turn that follows is red for what the first turn left",
    async () => {
      const { repo, first, next } = withLib();
      const agent = inTurns(repo, `git update-index --cacheinfo 160000,${next},lib`, "echo x > code.txt");
      const run = fixtureRun(repo, { task: TASK, agent, cap: 2 });
      const ports = fixturePorts(repo);
      // The driver dies as it writes the fix turn's prompt: the first turn is judged, and the second never started.
      const write = ports.store.writePrompt;
      let prompts = 0;
      ports.store = {
        ...ports.store,
        writePrompt: (...args) => {
          prompts += 1;
          if (prompts === 2) throw new Error("killed");
          return write(...args);
        },
      };
      await expect(startRun(run, ports)).rejects.toThrow("killed");
      const before = readRunState(repo, run.id);
      expect(before.notCheckedOutBeforeTurns).toEqual({ lib: first });
      expect(before.steps.at(-1)?.notCheckedOut).toEqual(["lib"]);

      const resumed = await resumeRun(run.id, { ...fixturePorts(repo), isAlive: () => false });

      if (resumed.kind !== "stopped") throw new Error("the run did not resume");
      expect(resumed.state.stop?.step).toBe(`fix (iteration 2): ${missing("lib")}`);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a setup command that leaves a file of a checked-out one off the disk, marked skip-worktree, makes the round red, naming it",
    async () => {
      const { repo } = withLib();
      const setup = `${SETUP} && git -C lib update-index --skip-worktree file && rm lib/file`;
      const run = fixtureRun(repo, { task: TASK, setup, agent: "echo x > code.txt", cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `setup ${JSON.stringify(setup)} (iteration 1): ${missing("lib")}`,
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1"]);
      // Before the first turn the check is not made: lib counted as checked out then.
      expect(state.notCheckedOutBeforeTurns).toEqual({});
      expect(state.steps.at(-1)).toMatchObject({ exitCode: 0, notCheckedOut: ["lib"], changedFiles: [] });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command checks out as the global configuration a turn changed says makes the round red, and the fix turn that undoes it ends green (CORE-1368)",
    async () => {
      const { repo } = withLib();
      const global = join(dirname(repo.dir), "gitconfig");
      writeFileSync(global, "");
      repo.env.GIT_CONFIG_GLOBAL = global;
      // The first turn sets the line ends; the fix turn, which finds them set, unsets them and checks the file out again.
      const agent =
        'if [ -n "$(git config --global core.autocrlf)" ]; then git config --global --unset core.autocrlf && rm lib/file && ' +
        "git -C lib checkout --quiet -- file; else git config --global core.autocrlf true && echo x > code.txt; fi";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
      expect(trace(state)).toEqual([
        "setup 0",
        "entry 0",
        "check 0",
        "build 1",
        "setup 1",
        "fix 2",
        "setup 2",
        "gate 2",
        "check 2",
      ]);
      expect(state.alteredSubmodulesBeforeTurns).toEqual({});
      const setups = state.steps.filter((step) => step.kind === "setup");
      expect(setups.map((step) => step.unrecordedSubmodules)).toEqual([null, ["lib"], []]);
      const fix = state.steps.find((step) => step.kind === "fix");
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8")).toContain(
        `These commands failed:\n- ${JSON.stringify(SETUP)}: ${UNRECORDED}\n`,
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "ones named assets/objects/pack and assets/textures, whose git directories are beside each other, end green (CORE-1375)",
    async () => {
      const lib = createFixtureRepo({ file: "library\n" });
      onTestFinished(lib.cleanup);
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      for (const path of ["assets/objects/pack", "assets/textures"])
        repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, path);
      repo.git("commit", "--quiet", "--message", "add two submodules");
      const agent = "echo x >> code.txt";
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, gates: [WRITES_COVERAGE], cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(state.notCheckedOutBeforeTurns).toEqual({});
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command makes sparse once, whose patterns a turn rewrites, makes no round red, nor does the fix turn that turns its sparse checkout off (CORE-1376, CORE-1375)",
    async () => {
      const repo = withSparseLib();
      const setup = `${SETUP} && { git -C lib sparse-checkout list >/dev/null 2>&1 || ${SPARSE_LIB}; }`;
      // The first turn leaves b.txt out too; the fix turn turns the sparse checkout off. Neither is there at the round, which
      // makes lib's git directory again, so setup sets its own both times.
      const agent =
        "if [ -e next.txt ]; then git -C lib sparse-checkout disable && echo y >> next.txt; else echo x > next.txt && " +
        'printf "/*\\n!/a.txt\\n!/b.txt\\n" > "$(git -C lib rev-parse --absolute-git-dir)/info/sparse-checkout"; fi';
      // Red after the first turn, for a reason of its own, so the setup command runs in two rounds.
      const once = '[ ! -e next.txt ] || [ "$(wc -l < next.txt)" -ne 1 ]';
      const gates = [WRITES_COVERAGE, "[ -e lib/b.txt ] && [ ! -e lib/a.txt ]", once];
      const run = fixtureRun(repo, { task: TASK, setup, agent, gates, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
      const setups = state.steps.filter((step) => step.kind === "setup");
      expect(setups.map((step) => step.notCheckedOut)).toEqual([null, [], []]);
      expect(setups.map((step) => step.unrecordedSubmodules)).toEqual([null, [], []]);
      const fix = state.steps.find((step) => step.kind === "fix");
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8")).toContain(
        `These commands failed:\n- ${JSON.stringify(once)}`,
      );
      const gate = state.steps.filter((step) => step.kind === "gate").map((step) => step.exitCode);
      expect(gate).toEqual([0, 0, 1, 0, 0, 0]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command makes sparse, and no longer checks out as a turn's configuration says, makes the round red, and the fix turn that undoes it ends green (CORE-1376)",
    async () => {
      const repo = withSparseLib();
      // The person's own configuration, which no run holds against a record. In the repository's it stops the run (below).
      repo.env.GIT_CONFIG_GLOBAL = join(dirname(repo.dir), "gitconfig");
      writeFileSync(repo.env.GIT_CONFIG_GLOBAL, "");
      const setup = `${SETUP} && git submodule --quiet foreach "git sparse-checkout set --no-cone '/*' '!/a.txt'"`;
      const agent =
        "if [ -e next.txt ]; then git config --global --unset submodule.lib.update; else echo x > next.txt && " +
        "git config --global submodule.lib.update none; fi";
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
      const setups = state.steps.filter((step) => step.kind === "setup");
      expect(setups.map((step) => step.notCheckedOut)).toEqual([null, ["lib"], []]);
      expect(setups.map((step) => step.unrecordedSubmodules)).toEqual([null, [], []]);
      const fix = state.steps.find((step) => step.kind === "fix");
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8")).toContain(
        `These commands failed:\n- ${JSON.stringify(setup)}: ${missing("lib")}\n`,
      );
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command makes sparse, and that a turn's configuration says not to check out, stops the run before the setup command (CORE-1376, CORE-1577)",
    async () => {
      const repo = withSparseLib();
      const setup = `${SETUP} && git submodule --quiet foreach "git sparse-checkout set --no-cone '/*' '!/a.txt'"`;
      const agent =
        "if [ -e next.txt ]; then git config --unset submodule.lib.update; else echo x > next.txt && " +
        "git config submodule.lib.update none; fi";
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      // The change of git's configuration stops the run before the setup command, and no fix turn runs (CORE-1577).
      expect(state.stop).toEqual({
        stop: "needs-person",
        cause: "gate-command-changed",
        step: 'build (iteration 1): git setting "submodule.lib.update" changed since the run recorded it',
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command makes sparse, and no longer checks out as a turn's .gitmodules says, makes the round red (CORE-1376)",
    async () => {
      const repo = withSparseLib();
      // Without `--init`, which would copy the turn's line into git's configuration.
      const setup = `${SETUP.replace(" --init", "")} && git submodule --quiet foreach "git sparse-checkout set --no-cone '/*' '!/a.txt'"`;
      const agent = "git config --file .gitmodules submodule.lib.update none";
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toMatchObject({ stop: "cap", step: expect.stringContaining(missing("lib")) });
      const setups = state.steps.filter((step) => step.kind === "setup");
      expect(setups.map((step) => step.notCheckedOut)).toEqual([null, ["lib"]]);
      expect(setups.map((step) => step.unrecordedSubmodules)).toEqual([null, []]);
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["sets a conversion after its checkout", `${SETUP} && git -C lib config core.autocrlf true`, "echo x >> code.txt"],
    [
      "sets a hook after its checkout",
      `${SETUP} && hooks="$(git -C lib rev-parse --absolute-git-dir)/hooks" && mkdir -p "$hooks" && printf '#!/bin/sh\\nrm file\\n' > "$hooks/post-checkout" && chmod +x "$hooks/post-checkout"`,
      "echo x >> code.txt",
    ],
  ])(
    "a setup command that %s in a submodule finds it as at entry in each round, and the run ends green (CORE-1375)",
    async (_how, setup, agent) => {
      const { repo } = withLib();
      const gates = [WRITES_COVERAGE, '[ "$(wc -l < code.txt)" -ne 2 ]', "[ -e lib/file ]"];
      const run = fixtureRun(repo, { task: TASK, setup, agent, gates, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one the setup command makes sparse the same way each round is no reason for a red round, also after a turn that changed its patterns for itself (CORE-1376)",
    async () => {
      const repo = withSparseLib();
      const agent = `git -C lib sparse-checkout set --no-cone '/*' '!/b.txt' && test -e lib/a.txt && echo x >> code.txt`;
      // The gate is red after the first turn, so the setup command runs in two rounds.
      const gates = [WRITES_COVERAGE, '[ "$(wc -l < code.txt)" -ne 2 ]'];
      const run = fixtureRun(repo, { task: TASK, setup: `${SETUP} && ${SPARSE_LIB}`, agent, gates, cap: 2 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: `gate (iteration 2)` });
      const setups = state.steps.filter((step) => step.kind === "setup");
      expect(setups.map((step) => step.notCheckedOut)).toEqual([null, [], []]);
      expect(existsSync(join(state.root, "lib", "a.txt"))).toBe(false);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one nobody checked out that a turn checks out sparse, and the setup command then makes sparse too, makes the round red (CORE-1376)",
    async () => {
      const repo = withSparseLib();
      // git's configuration names it, and the setup command checks it out only once the turn has changed code.txt.
      const update = `${SETUP} && git submodule --quiet foreach "git sparse-checkout set --no-cone '/*' '!/a.txt'"`;
      const setup = `! grep -q x code.txt || { ${update}; }`;
      const agent = `${SETUP} && ${SPARSE_LIB} && echo x > code.txt`;
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1"]);
      expect(Object.keys(state.notCheckedOutBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.steps.at(-2)).toMatchObject({ kind: "build", notCheckedOut: [] });
      expect(state.steps.at(-1)).toMatchObject({ kind: "setup", exitCode: 0, notCheckedOut: ["lib"] });
      expect(existsSync(join(state.root, "lib", "b.txt"))).toBe(true);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "one nobody checked out, and that git's configuration does not name until a turn checks it out, stops the run (CORE-1577)",
    async () => {
      const repo = withSparseLib();
      repo.git("submodule", "--quiet", "deinit", "--force", "lib");
      const agent = `${SETUP} && ${SPARSE_LIB} && echo x > code.txt`;
      const run = fixtureRun(repo, { task: TASK, setup: SETUP.replace(" --init", ""), agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual(DEINITIALISED("build (iteration 1)"));
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    // It takes the submodule out of git's configuration too, which stops the run first (CORE-1577).
    ["empties it", "git submodule --quiet deinit --force lib", DEINITIALISED("test turn")],
    ["empties it by hand", EMPTIES_LIB, NOT_TESTS],
  ])(
    "is a change that is not a test when the test turn %s: a test red for that alone stops the run (T2)",
    async (_how, empties, stop) => {
      const { repo } = withLib();
      const agent = `${empties} && echo t > a.test.mjs`;
      const gates = [`printf '<testsuites><testsuite><testcase name="t"/></testsuite></testsuites>' > junit.xml`];
      writeFileSync(join(repo.dir, ".gitignore"), `${readFileSync(join(repo.dir, ".gitignore"), "utf8")}junit.xml\n`);
      repo.git("commit", "--quiet", "--all", "--message", "ignore the JUnit report");
      const run = fixtureRun(repo, {
        task: TASK,
        setup: SETUP,
        agent,
        gates,
        junit: ["junit.xml"],
        testFirst: "always",
        cap: 1,
      });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual(stop);
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    // It takes the submodule out of git's configuration too, which stops the run first (CORE-1577).
    ["empties a sparse one", SPARSE_LIB, "git submodule --quiet deinit --force lib", DEINITIALISED("test turn")],
    ["empties a sparse one by hand", SPARSE_LIB, EMPTIES_LIB, NOT_TESTS],
    ["has a sparse one leave another file out", SPARSE_LIB, `${SPARSE_LIB} '!/b.txt'`, NOT_TESTS],
    [
      "marks a file of one skip-worktree and removes it",
      "true",
      "git -C lib update-index --skip-worktree b.txt && rm lib/b.txt",
      NOT_TESTS,
    ],
  ])(
    "is a change that is not a test when the test turn %s: a test red for that alone stops the run (T2, CORE-1376)",
    async (_how, sparse, turn, stop) => {
      const repo = withSparseLib();
      // The gate's one test passes only while lib/b.txt is there, as it is on the base.
      const failure = `$([ -e lib/b.txt ] || echo '<failure type="AssertionError"/>')`;
      const gates = [
        `echo "<testsuites><testsuite><testcase name='t'>${failure}</testcase></testsuite></testsuites>" > junit.xml && [ -e lib/b.txt ]`,
      ];
      writeFileSync(join(repo.dir, ".gitignore"), `${readFileSync(join(repo.dir, ".gitignore"), "utf8")}junit.xml\n`);
      repo.git("commit", "--quiet", "--all", "--message", "ignore the JUnit report");
      const run = fixtureRun(repo, {
        task: TASK,
        setup: `${SETUP} && ${sparse}`,
        agent: `if [ -e a.test.mjs ]; then echo x > code.txt; else echo t > a.test.mjs && ${turn}; fi`,
        gates,
        junit: ["junit.xml"],
        testFirst: "always",
        cap: 1,
      });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual(stop);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("a report the run names inside a checked-out submodule (CORE-1279)", () => {
  test(
    "a turn that commits code at its path there stops the run when the gate writes the report",
    async () => {
      const lib = createFixtureRepo({ file: "library\n", ".gitignore": "junit.xml\n" });
      onTestFinished(lib.cleanup);
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
      repo.git("commit", "--quiet", "--message", "add the submodule lib");
      // lib ignores the report, so the entry round may write it: the run starts. The turn commits code there all the same.
      const gate = `echo '<testsuites/>' > lib/junit.xml && ${WRITES_COVERAGE}`;
      const agent =
        "echo code > lib/junit.xml && git -C lib add --force junit.xml && " +
        "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --message code";
      const argv = [
        "run",
        TASK,
        "--setup",
        SETUP,
        "--agent-command",
        agent,
        "--gate",
        gate,
        "--junit",
        "lib/junit.xml",
      ];
      const ran = await runCli(argv, repo);

      expect(ran.code).toBe(EXIT_STOPPED);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expect(state.stop).toEqual({
        stop: "needs-person",
        cause: "gate-changed-files",
        step: `gate ${JSON.stringify(gate)} (iteration 1): "lib/" changed by the command`,
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1"]);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("what the setup command writes or checks out before the first agent turn", () => {
  test.each([
    ["changes another file", WRITES_FEATURE],
    ["commits inside the submodule", `printf 'mul\\n' > lib/file && ${COMMIT_IN_LIB} && echo x > code.txt`],
  ])(
    "the line ends a person's own configuration gives a submodule are not the agent's: a turn that %s ends green (CORE-1368)",
    async (_how, agent) => {
      const { repo } = withLib();
      const global = join(dirname(repo.dir), "gitconfig");
      repo.git("config", "--file", global, "core.autocrlf", "true");
      repo.env.GIT_CONFIG_GLOBAL = global;
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(Object.keys(state.alteredSubmodulesBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.steps.findLast((step) => step.kind === "setup")?.unrecordedSubmodules).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a tracked file of a submodule that setup changes the same way each time is not the agent's: the run ends green (CORE-1368)",
    async () => {
      const { repo } = withLib();
      // By a name that finds no file from the root: one the setup command names there is a gate file, and stops the run.
      const setup = `${SETUP} && cd lib && echo patched >> file`;
      const run = fixtureRun(repo, { task: TASK, setup, agent: WRITES_FEATURE, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(Object.keys(state.alteredSubmodulesBeforeTurns ?? {})).toEqual(["lib"]);
    },
    RUN_TIMEOUT_MS,
  );

  /** What the setup command does with the files git tracks in lib, the same each time. */
  const tracks = [
    ["stages a new file", `${SETUP} && echo generated > lib/generated && git -C lib add generated`],
    ["removes a file with git rm", `${SETUP} && git -C lib rm --quiet --force file`],
  ] as const;

  test.each(tracks)(
    "is not the agent's when setup %s in a submodule each time: the run ends green (CORE-1383)",
    async (_how, setup) => {
      const { repo } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup, agent: WRITES_FEATURE, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(Object.keys(state.alteredSubmodulesBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.steps.findLast((step) => step.kind === "setup")?.unrecordedSubmodules).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );

  // The record is of the commit from before the turn: docs/LIMITS.md says so.
  test(
    "is red after a turn that moves the submodule to a commit without the new file setup stages there each time (CORE-1383)",
    async () => {
      const { repo } = withLib();
      const agent = `printf 'mul\\n' > lib/file && git -C lib rm --quiet --force generated && ${COMMIT_IN_LIB}`;
      const run = fixtureRun(repo, { task: TASK, setup: tracks[0][1], agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1"]);
      expect(state.steps.at(-1)?.unrecordedSubmodules).toEqual(["lib"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "is red when the run's record does not name the submodule, as one an earlier build made: such a state is refused (CORE-1383)",
    async () => {
      const { repo } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup: tracks[0][1], agent: WRITES_FEATURE, cap: 1 });
      const ports = fixturePorts(repo);
      // An earlier build compared no file that only git's index names there. The record is made without a copy.
      const alteredSubmodules: typeof ports.alteredSubmodules = (request) =>
        request.objects === undefined ? {} : ports.alteredSubmodules(request);

      const state = await startRun(run, { ...ports, alteredSubmodules });

      expect(state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
      expect(state.steps.at(-1)).toMatchObject({ kind: "setup", unrecordedSubmodules: ["lib"] });
    },
    RUN_TIMEOUT_MS,
  );

  const setups = [
    ["writes a file git does not ignore", () => "echo generated > setup.txt"],
    ["moves the commit a submodule records", (next: string) => `${SETUP} && git -C lib checkout --quiet ${next}`],
  ] as const;

  test.each(setups)(
    "is not the agent's change: when setup %s, a turn that changes nothing stops at the cap of one, not green",
    async (_name, setup) => {
      const { repo, next } = withLib();
      const agent = noOpAgent();
      const run = fixtureRun(repo, { task: TASK, setup: setup(next), agent: agent.command, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${EMPTY}` });
      expect(state.squash).toBeNull();
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(agent.sessions()).toBe(1);
      // The turn's commit holds what setup left, so the branch is not the base: only the agent changed nothing.
      const build = state.steps.at(-1);
      const treeOf = (commit: string) => repo.git("rev-parse", `${commit}^{tree}`).trim();
      expect(treeOf(build?.commit ?? "")).not.toBe(treeOf(state.base));
      expect(build?.tree?.split("+")[0]).toBe(treeOf(build?.commit ?? ""));
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn that deletes setup's file leaves the base's tree: it is red before the gate, and at a cap of one the run stops at the cap",
    async () => {
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      const run = fixtureRun(repo, { task: TASK, setup: "echo generated > setup.txt", agent: "rm setup.txt", cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${EMPTY}` });
      expect(state.squash).toBeNull();
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      // The turn's commit holds the base's tree, not the one setup left: the branch holds no change from the base.
      const build = state.steps.at(-1);
      const treeOf = (commit: string) => repo.git("rev-parse", `${commit}^{tree}`).trim();
      expect(treeOf(build?.commit ?? "")).toBe(treeOf(state.base));
      const check = state.steps.find((step) => step.kind === "check");
      expect(check?.tree).not.toBe(build?.tree);
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn that changes a file after it ends green, and the squash holds setup's file and the agent's change",
    async () => {
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      const run = fixtureRun(repo, { task: TASK, setup: "echo generated > setup.txt", agent: WRITES_FEATURE, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1", "check 1"]);
      expect(state.squash).not.toBeNull();
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("feature.txt\nsetup.txt\n");
      expect(repo.git("show", `${squash}:setup.txt`)).toBe("generated\n");
      expect(repo.git("show", `${squash}:feature.txt`)).toBe("built\n");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a file setup leaves inside a submodule is not the agent's: a turn that changes another file ends green without it",
    async () => {
      const { repo, first } = withLib();
      const setup = `${SETUP} && echo built > lib/build.out`;
      const run = fixtureRun(repo, { task: TASK, setup, agent: WRITES_FEATURE, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(Object.keys(state.submodulesBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.steps.find((step) => step.kind === "build")?.unrecordedSubmodules).toEqual([]);
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("feature.txt\n");
      expect(repo.git("rev-parse", `${squash}:lib`).trim()).toBe(first);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn that commits inside a submodule setup left a file in, and leaves its files as they were, is red, naming it",
    async () => {
      const { repo, first } = withLib();
      const setup = `${SETUP} && echo built > lib/build.out`;
      // A commit inside lib with another tree, made from objects alone, and lib's HEAD moved to it with `reset --soft`:
      // lib's files are as setup left them, and the turn's commit records the new commit.
      const agent =
        "(cd lib && tree=$(printf '100644 blob %s\\tfile\\n' $(echo moved | git hash-object -w --stdin) | git mktree) && " +
        "commit=$(git -c user.name=agent -c user.email=agent@example.invalid commit-tree $tree -p HEAD -m moved) && " +
        "git reset --quiet --soft $commit) && echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      const build = state.steps.at(-1);
      expect(build?.unrecordedSubmodules).toEqual(["lib"]);
      const moved = repo.git("rev-parse", `${build?.commit}:lib`).trim();
      expect(moved).not.toBe(first);
      expect(state.submodulesBeforeTurns?.lib?.startsWith(`${first} `)).toBe(true);
      expect(readFileSync(join(state.root, "lib", "file"), "utf8")).toBe("library\n");
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a submodule setup moved to another commit and left a file in is exempt against that commit: the run ends green",
    async () => {
      const { repo, next } = withLib();
      const setup = `${SETUP} && git -C lib checkout --quiet ${next} && echo built > lib/build.out`;
      const run = fixtureRun(repo, { task: TASK, setup, agent: "echo x > code.txt", cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "setup 1", "gate 1", "check 1"]);
      // Read against the commit setup moved lib to, which the turn's commit records too.
      expect(state.submodulesBeforeTurns?.lib?.startsWith(`${next} `)).toBe(true);
      expect(state.steps.find((step) => step.kind === "build")?.unrecordedSubmodules).toEqual([]);
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("code.txt\nlib\n");
      expect(repo.git("rev-parse", `${squash}:lib`).trim()).toBe(next);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a file written into the directory of a submodule inside one setup left a file in is red, naming the inner one",
    async () => {
      const repo = withNestedLib();
      const setup = `${SETUP} && echo built > lib/build.out`;
      const agent = "printf 'mul\\n' > lib/vendor/mul.js && echo x > code.txt";
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `build (iteration 1): the submodule "lib/vendor" holds files the run's commits do not record`,
      });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(Object.keys(state.submodulesBeforeTurns ?? {})).toEqual(["lib"]);
      expect(state.steps.at(-1)?.unrecordedSubmodules).toEqual(["lib/vendor"]);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "a turn that also edits a submodule setup left a file in is red, naming the submodule",
    async () => {
      const { repo } = withLib();
      const setup = `${SETUP} && echo built > lib/build.out`;
      const agent = `${WRITES_FEATURE} && printf 'edited\\n' > lib/file`;
      const run = fixtureRun(repo, { task: TASK, setup, agent, cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${UNRECORDED}` });
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("clean after an agent's commit inside a submodule", () => {
  /** The agent's turn: it changes a file of `lib` and commits it there. */
  const COMMITS_IN_LIB =
    "printf 'library, agent\\n' > lib/file && " +
    "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --all --message agent";

  /** A run whose agent commits inside `lib`, ended green, with the commit it made there. */
  async function greenWithCommitInLib(): Promise<{ repo: FixtureRepo; state: RunState; commit: string }> {
    const { repo } = withLib();
    const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: COMMITS_IN_LIB, cap: 1 });
    const state = await startRun(run, fixturePorts(repo));
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    const commit = repo.git("-C", join(state.root, "lib"), "rev-parse", "HEAD").trim();
    expect(repo.git("rev-parse", `${state.squash}:lib`).trim()).toBe(commit);
    return { repo, state, commit };
  }

  /** True when the repository at `dir` holds `commit`. */
  function holds(repo: FixtureRepo, dir: string, commit: string): boolean {
    return repo.git("-C", dir, "cat-file", "-t", commit).trim() === "commit";
  }

  test(
    "keeps the run until the commit is on the submodule's remote, then removes it, and the branch checks out",
    async () => {
      const { repo, state, commit } = await greenWithCommitInLib();
      const origin = repo.git("config", "-f", ".gitmodules", "submodule.lib.url").trim();
      const lib = join(state.root, "lib");
      const push = `git -C ${lib} push -- origin ${commit}:refs/heads/${state.branch}`;
      const fetch = `git -C ${lib} fetch -- origin refs/heads/${state.branch}:refs/remotes/origin/${state.branch}`;
      const why =
        "its worktree holds the only copy of a submodule commit its branch records: " +
        `lib at ${commit} (${push} && ${fetch}); once a remote-tracking ref of its copy reaches it, clean removes the run`;
      const refused = { code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: cannot clean run ${state.id}: ${why}\n` };
      const unknown = () => repo.git("-C", origin, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`);

      expect(await runCli(["clean", state.id, "--dry-run"], repo)).toEqual(refused);
      expect(await runCli(["clean", state.id], repo)).toEqual(refused);
      expect(await runCli(["clean"], repo)).toEqual({
        code: EXIT_OK,
        stdout: `kept run ${state.id}: ${why}\nremoved 0 runs; kept 1\n`,
        stderr: "",
      });
      // Nothing of the run is removed, and the commit is still in the worktree's copy of `lib`, and only there.
      expect(holds(repo, lib, commit)).toBe(true);
      expect(existsSync(join(fixtureRunsDir(repo), state.id, "state.json"))).toBe(true);
      expect(repo.git("for-each-ref", "--format=%(refname)", runRefs(state.id))).toBe(`${iterationsRef(state.id)}\n`);
      expect(unknown).toThrow();

      // The two commands it names, as named.
      repo.git("-C", lib, "push", "--quiet", "--", "origin", `${commit}:refs/heads/${state.branch}`);
      repo.git(
        "-C",
        lib,
        "fetch",
        "--quiet",
        "--",
        "origin",
        `refs/heads/${state.branch}:refs/remotes/origin/${state.branch}`,
      );
      expect(await runCli(["clean", state.id], repo)).toEqual({
        code: EXIT_OK,
        stdout:
          `removed the worktree ${state.root}\n` +
          `removed 1 ref under ${runRefs(state.id)}\n` +
          `removed the state of run ${state.id}\n` +
          `kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`,
        stderr: "",
      });
      expect(existsSync(state.root)).toBe(false);
      expect(unknown().trim()).toBe(commit);
      // The branch is of use elsewhere: a clone of it checks `lib` out at the agent's commit.
      const fresh = join(repo.stateHome, "fresh");
      repo.git(
        "-c",
        "protocol.file.allow=always",
        "clone",
        "--quiet",
        "--branch",
        state.branch,
        "--recurse-submodules",
        repo.dir,
        fresh,
      );
      expect(repo.git("-C", join(fresh, "lib"), "rev-parse", "HEAD").trim()).toBe(commit);
      expect(readFileSync(join(fresh, "lib", "file"), "utf8")).toBe("library, agent\n");
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["nothing new is committed in the submodule", () => WRITES_FEATURE],
    ["the submodule moves to a commit its remote has", (next: string) => `git -C lib checkout --quiet ${next}`],
  ] as const)(
    "removes the run at once when %s",
    async (_name, agent) => {
      const { repo, next } = withLib();
      const state = await startRun(
        fixtureRun(repo, { task: TASK, setup: SETUP, agent: agent(next), cap: 1 }),
        fixturePorts(repo),
      );
      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });

      const cleaned = await runCli(["clean", state.id], repo);
      expect(cleaned.code).toBe(EXIT_OK);
      expect(cleaned.stdout.startsWith(`removed the worktree ${state.root}\n`)).toBe(true);
      expect(existsSync(state.root)).toBe(false);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "keeps the run, says why and exits 1 when git cannot tell whether its worktree holds the only copy",
    async () => {
      const { repo, state, commit } = await greenWithCommitInLib();
      const junk = join(repo.dir, ".git", "worktrees", state.id, "modules", "junk");
      mkdirSync(join(junk, "objects"), { recursive: true });
      writeFileSync(join(junk, "HEAD"), "not a ref\n");
      // With no checkout to read first, every repository under the worktree's own git directory is read.
      const moved = `${state.root}-moved`;
      renameSync(state.root, moved);

      const cleaned = await runCli(["clean", state.id], repo);
      expect(cleaned.code).toBe(EXIT_STOPPED);
      expect(cleaned.stdout).toBe("");
      // A literal prefix: a temporary directory's name may hold characters a regular expression reads as syntax.
      expect(
        cleaned.stderr.startsWith(
          `pharn-loop: cannot clean run ${state.id}: cannot tell whether its worktree holds the only copy of a ` +
            `submodule commit its branch records: cannot read ${JSON.stringify(junk)}: `,
        ),
      ).toBe(true);
      // The copy's core.worktree names the worktree's old path: git reads it by its git directory alone.
      const copy = join(repo.dir, ".git", "worktrees", state.id, "modules", "lib");
      expect(repo.git(`--git-dir=${copy}`, `--work-tree=${copy}`, "cat-file", "-t", commit).trim()).toBe("commit");
      expect(existsSync(join(moved, "lib", "file"))).toBe(true);
      expect(existsSync(join(fixtureRunsDir(repo), state.id, "state.json"))).toBe(true);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "keeps the run when the checkout's own repository of the submodule names an alternate in quotes",
    async () => {
      const { repo, state, commit } = await greenWithCommitInLib();
      const own = join(repo.dir, ".git", "modules", "lib");
      const copy = join(repo.dir, ".git", "worktrees", state.id, "modules", "lib", "objects");
      // git decodes the quoted entry and reads the run's copy through it; a ref of its own keeps the commit there.
      writeFileSync(join(own, "objects", "info", "alternates"), `"${copy}"\n`);
      repo.git("--git-dir", own, "update-ref", "refs/heads/kept", commit);
      expect(holds(repo, own, commit)).toBe(true);

      const cleaned = await runCli(["clean", state.id], repo);
      expect(cleaned).toEqual({
        code: EXIT_STOPPED,
        stdout: "",
        stderr:
          `pharn-loop: cannot clean run ${state.id}: cannot tell whether its worktree holds the only copy of a ` +
          `submodule commit its branch records: cannot read the alternates of ${JSON.stringify(own)}: ` +
          `${JSON.stringify(join(own, "objects", "info", "alternates"))} holds a quoted entry\n`,
      });
      expect(existsSync(state.root)).toBe(true);
      expect(holds(repo, join(state.root, "lib"), commit)).toBe(true);
      expect(existsSync(join(fixtureRunsDir(repo), state.id, "state.json"))).toBe(true);
    },
    RUN_TIMEOUT_MS,
  );
});

describe("the submodules port, when git cannot read them", () => {
  test(
    "before the first agent turn: the run stops terminal (git-error) at the build turn, which never starts, and says why",
    async () => {
      const { repo } = withLib();
      const agent = noOpAgent();
      const ports = fixturePorts(repo, {
        unrecordedSubmodules: () => {
          throw new Error("bad object");
        },
      });
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: agent.command, cap: 1 });

      const state = await startRun(run, ports);

      const why = "cannot read the submodules before this step: bad object";
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
      expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0"]);
      expect(agent.sessions()).toBe(0);
      expect(state.submodulesBeforeTurns).toBeNull();
      expect(state.squash).toBeNull();
      expect(ports.collected()).toContain(
        "pharn-loop: cannot read the submodules before build (iteration 1): bad object\n",
      );
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    ["before the first agent turn", 1, "cannot read the submodules before", ["setup 0", "entry 0", "check 0"]],
    [
      "after a build turn",
      2,
      "cannot compare the submodules with the commit of",
      ["setup 0", "entry 0", "check 0", "build 1"],
    ],
  ])(
    "for those not checked out, %s: the run stops terminal (git-error) and says why",
    async (_when, failing, said, steps) => {
      const { repo } = withLib();
      const ports = fixturePorts(repo);
      const read = ports.notCheckedOut;
      let calls = 0;
      ports.notCheckedOut = (request) => {
        calls += 1;
        if (calls === failing) throw new Error("bad object");
        return read(request);
      };
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: "echo x > code.txt", cap: 1 });

      const state = await startRun(run, ports);

      const why = `${said} this step: bad object`;
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
      expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
      expect(trace(state)).toEqual(steps);
      expect(state.squash).toBeNull();
      expect(ports.collected()).toContain(`pharn-loop: ${said} build (iteration 1): bad object\n`);
    },
    RUN_TIMEOUT_MS,
  );

  test(
    "after a build turn: the run stops terminal (git-error) at that turn, which records no submodules, and says why",
    async () => {
      const { repo } = withLib();
      let calls = 0;
      const ports = fixturePorts(repo);
      const read = ports.unrecordedSubmodules;
      ports.unrecordedSubmodules = (request) => {
        calls += 1;
        if (calls === 2) throw new Error("bad object");
        return read(request);
      };
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: "echo x > code.txt", cap: 1 });

      const state = await startRun(run, ports);

      const why = "cannot compare the submodules with the commit of this step: bad object";
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
      expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1"]);
      expect(calls).toBe(2);
      expect(state.submodulesBeforeTurns).toEqual({});
      expect(state.steps.at(-1)).toMatchObject({ kind: "build", unrecordedSubmodules: null });
      expect(state.squash).toBeNull();
      expect(ports.collected()).toContain(
        "pharn-loop: cannot compare the submodules with the commit of build (iteration 1): bad object\n",
      );
    },
    RUN_TIMEOUT_MS,
  );
});
