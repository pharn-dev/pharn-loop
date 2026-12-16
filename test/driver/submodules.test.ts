// A submodule the setup command checks out, against the check for an empty change (E12, CORE-1233). The run's commits
// hold a submodule as the commit it records, never its files: checking it out changes no commit, so a turn that
// changes nothing after it is red before the gate, and only a turn that moves that commit changes the run. A resume
// still sees an edit inside the checked-out submodule, which no commit holds.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_STOPPED } from "../../src/cli.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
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
});
