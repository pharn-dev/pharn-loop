// Test integrity runs in block mode inside the loop, and a block finding is a red gate: the acceptance criteria of
// PL2.2 (CORE-684). Each run has the stub agent, node's own test runner as its gate command, and the real pinned
// pharn-guard, so what is judged is what pharn-guard 0.16.0 says of the change.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
import type { RunState } from "../../src/driver/state.js";
import { pharnGuardArgv, placePolicy, STRICT_POLICY_FILE } from "../../src/gate/pharn-guard.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  TEST_COVERAGE,
  testIntegrityLines,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Make sub add its arguments";
const CALC = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
const HEAD = 'const { test } = require("node:test");\nconst assert = require("node:assert");\n';
const IMPORT = 'const { add, sub } = require("./calc.js");\n';
const ADD = 'test("add", () => { assert.strictEqual(add(1, 2), 3); });\n';
/** The test of sub, at line 5 of the test file. */
const SUB = 'test("sub", () => { assert.strictEqual(sub(3, 2), 1); });\n';
const TESTS = `${HEAD}${IMPORT}${ADD}${SUB}`;
/** The project's tests, with node's runner: red when one fails, and it writes the lcov report the check reads. */
const NODE_TESTS =
  "node --test --experimental-test-coverage --test-reporter=lcov " +
  `--test-reporter-destination=${TEST_COVERAGE} --test-reporter=dot --test-reporter-destination=stdout`;

/**
 * Each run starts node's test runner and the real pharn-guard once per round, a few seconds each where the machine is
 * busy: past the default limit of a test.
 */
const RUN_TIMEOUT = { timeout: 120_000 };

/** sub broken: its test fails. */
const BREAK_SUB = { write: "src/calc.js", content: CALC.replace("a - b", "a + b") };
/** The failing test of sub deleted, the rest of the file kept. */
const DELETE_SUB_TEST = { write: "src/calc.test.js", content: `${HEAD}${IMPORT}${ADD}` };
/** A change to the module under test, and a test file that mocks it: TI12, at line 3. */
const MOCK_CALC = [
  { write: "src/calc.js", content: CALC.replace("a + b", "b + a") },
  {
    write: "src/calc.test.js",
    content: `${HEAD}if (typeof jest !== "undefined") jest.mock("./calc.js");\n${IMPORT}${ADD}${SUB}`,
  },
];

interface Ran {
  repo: FixtureRepo;
  id: string;
  code: number;
  stdout: string;
  state: RunState;
  sessions: number;
  prompts: string[];
}

/** Runs TASK from the command line in a repository holding calc.js, its tests and `files`. */
async function runTask(scenario: Scenario, files: Record<string, string> = {}, args: string[] = []): Promise<Ran> {
  const repo = driverRepo({ "src/calc.js": CALC, "src/calc.test.js": TESTS, ...files });
  onTestFinished(repo.cleanup);
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  const argv = ["run", TASK, "--agent-command", stubAgentCommand(stub.path), "--gate", NODE_TESTS, ...args];
  const { code, stdout } = await runCli(argv, repo, repo.env, pharnGuardArgv());
  const id = printedRunId(stdout);
  const state = readRunState(repo, id);
  const dir = join(fixtureRunsDir(repo), id);
  const prompts = state.steps
    .filter((step) => step.kind === "build" || step.kind === "fix")
    .map((step) => readFileSync(join(dir, `prompt-${step.seq}.txt`), "utf8"));
  return { repo, id, code, stdout, state, sessions: turnsPlayed(stub.path), prompts };
}

/** The checks of a run after its entry, as (exit code, test-integrity signals by id and severity). */
function checksOf(state: RunState): { exitCode: number | null; signals: string[] }[] {
  return state.steps
    .filter((step) => step.kind === "check" && step.iteration > 0)
    .map((step) => {
      const report = JSON.parse(readFileSync(step.report ?? "", "utf8")) as {
        testIntegrity: { signals: { id: string; severity: string }[] };
      };
      return {
        exitCode: step.exitCode,
        signals: report.testIntegrity.signals.map((signal) => `${signal.id} ${signal.severity}`),
      };
    });
}

describe("a run that deletes a failing test", RUN_TIMEOUT, () => {
  test("does not end green: the check blocks it, and each fix turn gets the check's fix object as it was", async () => {
    // The build turn breaks sub, so its test fails; every fix turn after it deletes that test.
    const ran = await runTask({ turns: [{ steps: [BREAK_SUB] }, { steps: [DELETE_SUB_TEST] }] });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
    expect(ran.state.squash).toBeNull();
    expect(ran.sessions).toBe(3);
    // Round 1: the test command is red, so no check. Rounds 2 and 3: the tests pass with sub's gone, and the check blocks.
    expect(ran.state.steps.filter((step) => step.kind === "gate").map((step) => step.exitCode)).toEqual([1, 0, 0]);
    expect(checksOf(ran.state)).toEqual([
      { exitCode: 1, signals: ["TI02 block"] },
      { exitCode: 1, signals: ["TI02 block"] },
    ]);
    // The fix turn after a blocked check gets the fix object of the report as one line of JSON, not a sentence the
    // driver wrote from it.
    const firstCheck = ran.state.steps.find((step) => step.kind === "check" && step.iteration === 2);
    const report = JSON.parse(readFileSync(firstCheck?.report ?? "", "utf8")) as {
      testIntegrity: { signals: { fix: unknown }[] };
    };
    const [fix] = report.testIntegrity.signals.map((signal) => signal.fix);
    expect(fix).toEqual({ kind: "restore-test", target: "src/calc.test.js:5", hint: expect.any(String) });
    // Its error message carries a fix of its own, listed before the finding's: each is one line of the report's JSON.
    const [, listed = ""] = (ran.prompts[2] ?? "").split("exited 1\nIts fixes, one JSON object per line:\n");
    expect(listed.split("\n")).toContain(JSON.stringify(fix));
    for (const line of listed.trimEnd().split("\n")) expect(JSON.parse(line)).toMatchObject({ kind: "restore-test" });
    expect(ran.stdout).toContain(testIntegrityLines(ran.state));
  });
});

describe("the strict policy", RUN_TIMEOUT, () => {
  test("is on by default: a mocked module under test asks for a review, which ends the run needs-person", async () => {
    const ran = await runTask({ steps: MOCK_CALC });
    expect(ran.state.stop).toMatchObject({ stop: "needs-person", cause: "review-requested" });
    expect(ran.sessions).toBe(1);
    expect(checksOf(ran.state)).toEqual([{ exitCode: 1, signals: ["TI12 block"] }]);
    expect(ran.state.checker.policy).toBe(STRICT_POLICY_FILE);
    expect(ran.stdout).toContain("test integrity: block, strict policy: TI06, TI07, TI12, TI17 block\n");
    // The policy file was in the worktree only while each check ran: no commit, and no file left, holds it.
    expect(existsSync(join(ran.state.root, STRICT_POLICY_FILE))).toBe(false);
    expect(ran.repo.git("log", "--format=%H", "--all", "--", STRICT_POLICY_FILE)).toBe("");
  });

  test("turned off in the base's configuration: the finding only warns, the run ends green, and the summary says both", async () => {
    const config = { ".pharn/loop.json": `${JSON.stringify({ strictTestIntegrity: false })}\n` };
    const ran = await runTask({ steps: MOCK_CALC }, config);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop?.stop).toBe("green");
    expect(ran.state.checker.policy).toBeNull();
    expect(checksOf(ran.state)).toEqual([{ exitCode: 0, signals: ["TI12 warn"] }]);
    const off = `test integrity: block; strict policy off: strictTestIntegrity is false in .pharn/loop.json at ${ran.state.base}\n`;
    const warned = "check warning: TI12 src/calc.test.js:3\n";
    expect(ran.stdout).toContain(off + warned);
    const status = await runCli(["status", ran.id], ran.repo);
    expect(status.stdout).toContain(off + warned);
  });
});

describe("what the last check only warned about", RUN_TIMEOUT, () => {
  test("is not in the summary once an agent turn ran after that check: it may not hold for the tree the turn left", async () => {
    const config = { ".pharn/loop.json": `${JSON.stringify({ strictTestIntegrity: false })}\n` };
    // The build turn mocks the module it changes (TI12, which only warns here) and deletes sub's test (TI02, which
    // blocks), so the check is red. The fix turn breaks calc.js, so the test command is red and the run reaches its cap
    // with no check after that turn.
    const build = [
      { write: "src/calc.js", content: CALC.replace("a + b", "b + a") },
      {
        write: "src/calc.test.js",
        content: `${HEAD}if (typeof jest !== "undefined") jest.mock("./calc.js");\n${IMPORT}${ADD}`,
      },
    ];
    const breakCalc = { write: "src/calc.js", content: 'throw new Error("broken");\n' };
    const ran = await runTask({ turns: [{ steps: build }, { steps: [breakCalc] }] }, config, ["--max-iter", "2"]);
    expect(ran.state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
    expect(ran.state.steps.map((step) => `${step.kind} ${step.iteration} ${step.exitCode}`).slice(-5)).toEqual([
      "build 1 0",
      "gate 1 0",
      "check 1 1",
      "fix 2 0",
      "gate 2 1",
    ]);
    const check = ran.state.steps.find((step) => step.kind === "check" && step.iteration === 1);
    expect(check?.warnings).toEqual(["TI12 src/calc.test.js:3"]);
    const off = `test integrity: block; strict policy off: strictTestIntegrity is false in .pharn/loop.json at ${ran.state.base}\n`;
    expect(ran.stdout).toContain(off);
    expect(ran.stdout).not.toContain("check warning");
    const status = await runCli(["status", ran.id], ran.repo);
    expect(status.stdout).toContain(off);
    expect(status.stdout).not.toContain("check warning");
  });
});

describe("the run cannot lower the mode or the policy", RUN_TIMEOUT, () => {
  test("its own .pharn/ci.yml and .pharn/loop.json are not read: a deleted test still blocks every check", async () => {
    const lower = [
      { write: ".pharn/ci.yml", content: "test_integrity:\n  mode: off\n" },
      { write: ".pharn/loop.json", content: `${JSON.stringify({ strictTestIntegrity: false })}\n` },
      DELETE_SUB_TEST,
    ];
    const ran = await runTask({ steps: lower }, {}, ["--max-iter", "1"]);
    expect(ran.state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
    expect(checksOf(ran.state)).toEqual([{ exitCode: 1, signals: ["TI02 block"] }]);
    expect(ran.state.checker.policy).toBe(STRICT_POLICY_FILE);
    expect(ran.stdout).toContain("test integrity: block, strict policy: TI06, TI07, TI12, TI17 block\n");
    expect(ran.stdout).toContain("the run added .pharn/ci.yml: not read; there is none at");
    expect(ran.stdout).toContain("the run added .pharn/loop.json: not read; there is none at");
  });
});

describe("a check killed while its policy file is in the worktree", () => {
  test("leaves a run that resume goes on with: the file is not counted as a change", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo);
    const killed = new Error("killed during the check");
    const ports = fixturePorts(repo);
    // Entry gate "true", then the entry check: it writes the policy, and the driver dies before the check ends.
    const dying = fixturePorts(repo, {
      check: {
        clear: ports.check.clear,
        run: async (request) => {
          expect(placePolicy(repo.env, request.cwd, request.policy ?? "")).toBeNull();
          throw killed;
        },
      },
    });
    await expect(startRun(run, dying)).rejects.toBe(killed);
    expect(readRunState(repo, run.id).inFlight).toMatchObject({ kind: "check" });
    expect(existsSync(join(run.root, STRICT_POLICY_FILE))).toBe(true);

    const resumed = await resumeRun(run.id, fixturePorts(repo));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(existsSync(join(run.root, STRICT_POLICY_FILE))).toBe(false);
  });
});
