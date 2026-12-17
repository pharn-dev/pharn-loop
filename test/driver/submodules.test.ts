// A submodule the setup command checks out, against the check for an empty change (E12, CORE-1233). The run's commits
// hold a submodule as the commit it records, never its files: checking it out changes no commit, so a turn that
// changes nothing after it is red before the gate, and only a turn that moves that commit changes the run. A turn whose
// only work is an edit inside the checked-out submodule, which it did not commit there, changes nothing either. A
// resume still sees such an edit, which no commit holds. A turn is compared with what the run held just before the
// first agent turn, so what the setup command writes or checks out, a file git does not ignore or a submodule moved to
// another commit, is not the agent's change. A turn that undoes it, and leaves the base's tree, changes nothing either.
// A commit the agent makes inside the checked-out submodule exists only in the worktree's own copy of it: `clean` keeps
// the run until that commit is pushed (CORE-1263).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
import { iterationsRef, runRefs } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import { expectedHead } from "../support/expected-prompt.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Make the feature";

/** Checks out the submodules the base records, as a project's setup command does. */
const SETUP = "git -c protocol.file.allow=always submodule update --init --quiet";

/** The empty-change reason the next fix turn gets after a turn that left no change. */
const EMPTY = "the run's commits hold no change from the base";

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
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "gate 1", "check 1"]);
      expect(state.squash).not.toBeNull();
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("lib\n");
      expect(repo.git("rev-parse", `${squash}:lib`).trim()).toBe(next);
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
      writeFileSync(path, JSON.stringify(planted));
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
    "a turn whose only work is an edit inside it, not committed there, changes nothing: the run stops at the cap",
    async () => {
      const { repo } = withLib();
      const run = fixtureRun(repo, { task: TASK, setup: SETUP, agent: "printf 'edited\\n' > lib/file", cap: 1 });

      const state = await startRun(run, fixturePorts(repo));

      expect(state.stop).toEqual({ stop: "cap", cause: "iteration-cap", step: `build (iteration 1): ${EMPTY}` });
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

describe("what the setup command writes or checks out before the first agent turn", () => {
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
      expect(trace(state)).toEqual(["setup 0", "entry 0", "check 0", "build 1", "gate 1", "check 1"]);
      expect(state.squash).not.toBeNull();
      const squash = state.squash ?? "";
      expect(repo.git("diff", "--name-only", state.base, squash)).toBe("feature.txt\nsetup.txt\n");
      expect(repo.git("show", `${squash}:setup.txt`)).toBe("generated\n");
      expect(repo.git("show", `${squash}:feature.txt`)).toBe("built\n");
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
            `submodule commit its branch records: cannot read ${junk}: `,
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
          `submodule commit its branch records: cannot read the alternates of ${own}: ` +
          `${join(own, "objects", "info", "alternates")} holds a quoted entry\n`,
      });
      expect(existsSync(state.root)).toBe(true);
      expect(holds(repo, join(state.root, "lib"), commit)).toBe(true);
      expect(existsSync(join(fixtureRunsDir(repo), state.id, "state.json"))).toBe(true);
    },
    RUN_TIMEOUT_MS,
  );
});
