// CORE-1239: a repository whose index listings are longer than Node's default 1 MiB buffer runs like any other. On a
// large index the driver stopped with `spawnSync git ENOBUFS` before the first turn, as it took the base's tree.
// Each run has its own fixture, so neither nears the test time limit.
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { driverRepo, printedRunId, readRunState, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { type FixtureRepo, gitOutputBytes, largeIndexFiles } from "../support/fixture-repo.js";
import { stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const MIB = 1024 * 1024;
const TASK = "Fix code.txt";

/** A driver fixture with `code.txt` whose index listings are both longer than 1 MiB, checked. */
function largeRepo(): FixtureRepo {
  const repo = driverRepo({ ...largeIndexFiles(), "code.txt": "bug\n" });
  onTestFinished(repo.cleanup);
  expect(gitOutputBytes(repo, "ls-files", "-v", "-z")).toBeGreaterThan(MIB);
  expect(gitOutputBytes(repo, "ls-files", "--stage", "-z")).toBeGreaterThan(MIB);
  return repo;
}

describe("a repository whose index listings are longer than 1 MiB", () => {
  test("a turn that changes nothing reaches the no-change decision", async () => {
    const repo = largeRepo();

    const ran = await runCli(
      ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE, "--max-iter", "1"],
      repo,
    );

    expect(ran.stderr).not.toContain("ENOBUFS");
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(readRunState(repo, printedRunId(ran.stdout)).stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: "build (iteration 1): the run's commits hold no change from the base",
    });
  });

  test("an agent's edit is committed and checked", async () => {
    const repo = largeRepo();
    const stub = writeScenario({ steps: [{ write: "code.txt", content: "fixed\n" }] });
    onTestFinished(stub.cleanup);
    const guard = fakePharnGuard();
    onTestFinished(guard.cleanup);

    const ran = await runCli(
      ["run", TASK, "--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE, "--max-iter", "1"],
      repo,
      repo.env,
      guard.argv,
    );

    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    expect(repo.git("show", `${state.branch}:code.txt`)).toBe("fixed\n");
    expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("code.txt\n");
    // The base at entry, then the round after the turn.
    expect(guard.calls()).toHaveLength(2);
  });
});
