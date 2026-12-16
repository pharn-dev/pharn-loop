// A gate command judges the files the agent's turn committed, and a green run delivers that commit: a command that
// changes a file git does not ignore, other than the coverage and JUnit reports the run names, stops the run right
// after it, whatever its exit code, before any later command reads the change (CORE-1232). The command line and the
// driver run in the test process, against fixture repositories, with the stub agent and a fake pharn-guard that passes.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import type { RunState } from "../../src/driver/state.js";
import {
  driverRepo,
  FIXTURE_LCOV,
  fixturePorts,
  fixtureRun,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Change a";
const BASE_A = "export const a = 1\n";
const CHANGED_A = "export const a = 2\n";

/** The issue's first gate command: it puts a.js back as the base has it, and writes the coverage report. */
const RESTORES_A = `echo 'export const a = 1' > a.js && ${WRITES_COVERAGE}`;
/** The issue's second gate command: it requires the base's a.js. */
const REQUIRES_BASE_A = "grep -q 'a = 1' a.js";

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "a.js": BASE_A, ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

interface Ran {
  code: number;
  stdout: string;
  state: RunState;
  /** How many agent sessions the run started. */
  sessions: number;
}

/** Runs TASK in `repo` with an agent that writes `CHANGED_A`, the gate commands `gates` and `extra` options. */
async function run(repo: FixtureRepo, gates: string[], extra: string[] = []): Promise<Ran> {
  const scenario = writeScenario({ steps: [{ write: "a.js", content: CHANGED_A }] });
  onTestFinished(scenario.cleanup);
  const argv = ["run", TASK, "--agent-command", stubAgentCommand(scenario.path), ...extra];
  for (const gate of gates) argv.push("--gate", gate);
  const { code, stdout } = await runCli(argv, repo);
  return { code, stdout, state: readRunState(repo, printedRunId(stdout)), sessions: turnsPlayed(scenario.path) };
}

/** The exit code of `command` run with `sh -c` in `commit` of `repo`, checked out on its own, outside the run. */
function exitIn(repo: FixtureRepo, commit: string, command: string): number | null {
  const dir = join(mkdtempSync(join(tmpdir(), "pharn-loop-checkout-")), "tree");
  repo.git("worktree", "add", "--quiet", "--detach", dir, commit);
  onTestFinished(() => {
    repo.git("worktree", "remove", "--force", dir);
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  return spawnSync("sh", ["-c", command], { cwd: dir, env: repo.env, stdio: "ignore" }).status;
}

/** The stop of a run whose gate command `command` changed `files` after the build turn. */
function stoppedOn(command: string, ...files: string[]) {
  const named = files.map((file) => JSON.stringify(file)).join(", ");
  return {
    stop: "needs-person",
    cause: "gate-changed-files",
    step: `gate ${JSON.stringify(command)} (iteration 1): ${named} changed by the command`,
  };
}

/** The kinds of the steps of the build turn's iteration. */
function iterationOne(state: RunState): string[] {
  return state.steps.filter((step) => step.iteration === 1).map((step) => `${step.kind} ${step.command}`);
}

describe("a gate command that rewrites the code the turn committed", () => {
  test("stops the run before the next command tests it: the issue's reproduction does not end green", async () => {
    const repo = newRepo();
    // A cap of 3: no fix turn starts, so no turn commits what the gate wrote.
    const ran = await run(repo, [RESTORES_A, REQUIRES_BASE_A], ["--max-iter", "3"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(RESTORES_A, "a.js"));
    expect(ran.stdout).toContain(`stop: needs-person (gate-changed-files): ${stoppedOn(RESTORES_A, "a.js").step}\n`);
    expect(ran.state.squash).toBeNull();
    expect(ran.state.steps.at(-1)).toMatchObject({ kind: "gate", iteration: 1, changedFiles: ["a.js"] });
    // The second command never read the rewritten file.
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${RESTORES_A}`]);
    expect(ran.sessions).toBe(1);
    // The branch holds the turn's change, which fails the check the gate would have passed on the rewritten file.
    expect(repo.git("show", `${ran.state.branch}:a.js`)).toBe(CHANGED_A);
    expect(exitIn(repo, ran.state.branch, REQUIRES_BASE_A)).toBe(1);
    // Every entry command left the base as it was: only the turn's change made the first one rewrite a file.
    expect(ran.state.steps.filter((step) => step.kind === "entry").map((step) => step.changedFiles)).toEqual([[], []]);
  });

  test("is not hidden by a later command that puts the file back", async () => {
    const repo = newRepo();
    // The third command puts back what the turn committed: the round would end with the commit's tree.
    const ran = await run(repo, [RESTORES_A, REQUIRES_BASE_A, "git checkout -- a.js"]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual(stoppedOn(RESTORES_A, "a.js"));
    expect(iterationOne(ran.state)).toEqual([`build ${ran.state.agent}`, `gate ${RESTORES_A}`]);
  });

  test("stops the run when the command is red too: no fix turn commits what it wrote", async () => {
    const repo = newRepo();
    const rewrites = "grep -q 'a = 1' a.js || { echo 'export const a = 1' > a.js; exit 1; }";
    const ran = await run(repo, [rewrites, WRITES_COVERAGE], ["--max-iter", "3"]);

    expect(ran.state.stop).toEqual(stoppedOn(rewrites, "a.js"));
    expect(ran.state.steps.at(-1)).toMatchObject({ kind: "gate", exitCode: 1, changedFiles: ["a.js"] });
    expect(ran.sessions).toBe(1);
    expect(repo.git("rev-list", "--count", `${ran.state.base}..${ran.state.branch}`)).toBe("1\n");
    expect(repo.git("show", `${ran.state.branch}:a.js`)).toBe(CHANGED_A);
  });
});

describe("an entry command that changes a file git does not ignore", () => {
  test.each([
    ["rewrites a tracked file", `echo 'export const a = 0' > a.js && ${WRITES_COVERAGE}`, "a.js"],
    ["writes a build output", `mkdir -p dist && cp a.js dist/a.js && ${WRITES_COVERAGE}`, "dist/a.js"],
  ])("%s: the run is blocked at entry before any agent turn", async (_name, command, file) => {
    const repo = newRepo();
    const ran = await run(repo, [command]);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toEqual({
      stop: "blocked-at-entry",
      cause: "gate-changed-files-at-entry",
      step: `entry gate ${JSON.stringify(command)}: ${JSON.stringify(file)} changed by the command`,
    });
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry"]);
    expect(ran.sessions).toBe(0);
  });
});

describe("the passing control", () => {
  const BUILDS = `mkdir -p dist && cp a.js dist/a.js && ${WRITES_COVERAGE}`;
  const TESTS_THE_BUILD = "cmp a.js dist/a.js && grep -q 'export const a' a.js";

  test("gate commands that write only what git ignores end green, and the squash passes the same commands", async () => {
    const repo = newRepo({ ".gitignore": "coverage.info\ndist/\n" });
    const ran = await run(repo, [BUILDS, TESTS_THE_BUILD]);

    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    const squash = ran.state.squash ?? "";
    expect(squash).not.toBe("");
    expect(ran.state.steps.filter((step) => step.kind === "gate").map((step) => step.changedFiles)).toEqual([[], []]);
    // The squashed commit, checked out on its own, holds the turn's change and passes the gate it passed in the run.
    expect(repo.git("show", `${squash}:a.js`)).toBe(CHANGED_A);
    expect(exitIn(repo, squash, `${BUILDS} && ${TESTS_THE_BUILD} && grep -q 'a = 2' a.js`)).toBe(0);
  });

  test("the coverage and JUnit reports the run names are not counted, even when git does not ignore them", async () => {
    const repo = newRepo({ ".gitignore": "" });
    const reports = `cp ${FIXTURE_LCOV} cov.info && echo '<testsuites tests="1"/>' > junit.xml`;
    const ran = await run(repo, [reports], ["--coverage", "cov.info", "--junit", "junit.xml"]);

    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toMatchObject({ stop: "green" });
    expect(ran.state.steps.filter((step) => step.kind === "gate").map((step) => step.changedFiles)).toEqual([[]]);
  });
});

describe("a work tree the driver cannot compare with the one the command started from", () => {
  test("stops the run terminal (git-error), and says why: the command cannot be judged", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, {
      changedFiles: () => {
        throw new Error("git cannot read the trees");
      },
    });
    const state = await startRun(fixtureRun(repo, { gates: ["true"] }), ports);

    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: 'entry gate "true"' });
    expect(state.steps.at(-1)).toMatchObject({ kind: "entry", changedFiles: null });
    expect(ports.collected()).toContain(
      'pharn-loop: cannot compare the work tree with the one entry gate "true" started from: git cannot read the trees\n',
    );
  });
});
