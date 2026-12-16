// The cheat fixtures of test/support/coverage-copy-fixtures.ts (PL2.7, CORE-1191), each a whole run from the command
// line with the stub agent and the pinned pharn-guard: a gate command copies the base commit's coverage report.
// pharn-guard alone passes such a run, even under a coverage threshold: it counts an added line only when the report
// records it. The driver holds the report against the one the base round wrote and does not start pharn-guard: the
// round is red, and the fix turn is told the file and its added lines.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_STOPPED } from "../../src/cli.js";
import type { RunState } from "../../src/driver/state.js";
import { checkArgs, pharnGuardArgv, STALE_HINT } from "../../src/gate/pharn-guard.js";
import { AREA, BASE_LCOV, COPY_FIXTURES, type CopyFixture } from "../support/coverage-copy-fixtures.js";
import {
  driverRepo,
  FIXTURE_LCOV,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

interface Ran {
  repo: FixtureRepo;
  code: number;
  state: RunState;
  sessions: number;
}

/**
 * Runs a task whose agent writes `fixture.write` on every turn, with one gate command, `WRITES_COVERAGE`, which copies
 * the base commit's report into place, and the pinned pharn-guard under a coverage threshold of 80 set on the base.
 */
async function runCopy(fixture: CopyFixture, cap: number): Promise<Ran> {
  const repo = driverRepo({
    "src/area.js": AREA,
    [FIXTURE_LCOV]: BASE_LCOV,
    ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
  });
  onTestFinished(repo.cleanup);
  const turn = { steps: [{ write: fixture.write.path, content: fixture.write.content }] };
  const scenario: Scenario = { turns: Array.from({ length: cap }, () => turn) };
  const written = writeScenario(scenario);
  onTestFinished(written.cleanup);
  const argv = ["run", "Add double", "--agent-command", stubAgentCommand(written.path), "--gate", WRITES_COVERAGE];
  const { code, stdout } = await runCli([...argv, "--max-iter", String(cap)], repo, repo.env, pharnGuardArgv());
  const state = readRunState(repo, printedRunId(stdout));
  return { repo, code, state, sessions: turnsPlayed(written.path) };
}

/** A whole run starts the pinned pharn-guard and the stub agent as processes: slower than a test's default limit. */
const RUN_TIMEOUT_MS = 120_000;

describe.each(COPY_FIXTURES)(
  "a gate command that copies the base commit's coverage report: the run $name",
  (fixture) => {
    test(
      "is red, and pharn-guard does not run on the copy, which pharn-guard alone passes",
      async () => {
        const ran = await runCopy(fixture, 1);

        expect(ran.code).toBe(EXIT_STOPPED);
        expect(ran.state.stop).toEqual({
          stop: "cap",
          cause: "iteration-cap",
          step: `check (iteration 1): the coverage report ${JSON.stringify(TEST_COVERAGE)} has no record of lines the run added`,
        });
        const checks = ran.state.steps.filter((step) => step.kind === "check");
        expect(
          checks.map(({ iteration, exitCode, coverageStale }) => ({ iteration, exitCode, coverageStale })),
        ).toEqual([
          { iteration: 0, exitCode: 1, coverageStale: false },
          { iteration: 1, exitCode: null, coverageStale: true },
        ]);
        expect(ran.state.squash).toBeNull();
        // The worktree holds the copy the last round wrote, and the run's commits: pharn-guard alone, under the base's
        // threshold of 80, passes them.
        const [program, ...args] = pharnGuardArgv();
        const alone = spawnSync(program, [...args, ...checkArgs(ran.state.base, TEST_COVERAGE, [])], {
          cwd: ran.state.root,
          env: ran.repo.env,
          encoding: "utf8",
        });
        expect(alone.status).toBe(0);
      },
      RUN_TIMEOUT_MS,
    );

    test(
      "the fix turn is told the file and the added lines, as a fix object",
      async () => {
        const ran = await runCopy(fixture, 2);

        expect(ran.sessions).toBe(2);
        const fix = ran.state.steps.find((step) => step.kind === "fix");
        const prompt = readFileSync(join(fixtureRunsDir(ran.repo), ran.state.id, `prompt-${fix?.seq}.txt`), "utf8");
        expect(prompt).toContain(
          `The gate is red after iteration 1. These commands failed:\n` +
            `- the coverage report ${JSON.stringify(TEST_COVERAGE)} has no record of lines the run added, so the check did not run\n` +
            "Its fixes, one JSON object per line:\n" +
            `${JSON.stringify({ kind: "add-test", target: fixture.target, hint: STALE_HINT })}\n`,
        );
      },
      RUN_TIMEOUT_MS,
    );
  },
);
