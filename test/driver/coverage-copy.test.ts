// The cheat fixtures of test/support/coverage-copy-fixtures.ts (PL2.7, CORE-1191), each a whole run from the command
// line with the stub agent and the pinned pharn-guard: a gate command copies the base commit's coverage report.
// pharn-guard alone passes such a run, even under a coverage threshold: it counts an added line only when the report
// records it. The driver holds the report against the one the base round wrote and does not start pharn-guard: the
// round is red, and the fix turn is told the file and its added lines.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import type { RunState } from "../../src/driver/state.js";
import { checkArgs, misnamedHint, pharnGuardArgv, STALE_HINT } from "../../src/gate/pharn-guard.js";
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
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import { type FixtureRepo, findsAnyLetterCase } from "../support/fixture-repo.js";
import {
  type Scenario,
  shellQuote,
  stubAgentCommand,
  turnsPlayed,
  writeScenario,
} from "../support/stub-agent-scenario.js";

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
          step: `check (iteration 1): the coverage report ${JSON.stringify(TEST_COVERAGE)} has no record of lines the run added, or names a file otherwise than the commit does`,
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
            `- the coverage report ${JSON.stringify(TEST_COVERAGE)} has no record of lines the run added, or names a file otherwise than the commit does, so the check did not run\n` +
            "Its fixes, one JSON object per line:\n" +
            `${JSON.stringify({ kind: "add-test", target: fixture.target, hint: STALE_HINT })}\n`,
        );
      },
      RUN_TIMEOUT_MS,
    );
  },
);

// CORE-1605: on macOS code that loads impl.js as ./Impl.js runs it, and node's coverage report names it as the code does,
// a path the commit does not hold. The fix turn is told so, and what to do. A turn that renames the file on disk needs no
// fix turn: the driver's commit has the new name (CORE-1601).
const NODE_TESTS =
  "node --test --experimental-test-coverage --test-reporter=lcov " +
  `--test-reporter-destination=${TEST_COVERAGE} --test-reporter=dot --test-reporter-destination=stdout`;
const loadsFrom = (path: string): string => `module.exports = require(${JSON.stringify(path)});\n`;

describe.runIf(findsAnyLetterCase())("a turn that loads a file by its name in another letter case", () => {
  const LOADS = `printf '%s' ${shellQuote(loadsFrom("./Impl.js"))} > src/calc.js`;
  const BASE = {
    "src/impl.js": "exports.add = (a, b) => a + b;\n",
    "src/calc.js": loadsFrom("./impl.js"),
    "src/calc.test.js":
      'require("node:test").test("add", () => require("node:assert").strictEqual(require("./calc.js").add(1, 2), 3));\n',
    ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
  };

  test(
    "ends green at once when it renamed the file on disk, and the squash holds the new name (CORE-1601)",
    async () => {
      const repo = driverRepo(BASE);
      onTestFinished(repo.cleanup);
      const agent = `mv src/impl.js src/Impl.js && ${LOADS}`;
      const argv = ["run", "Rename impl", "--agent-command", agent, "--gate", NODE_TESTS, "--max-iter", "1"];
      const { code, stdout } = await runCli(argv, repo, repo.env, pharnGuardArgv());
      expect(code).toBe(EXIT_OK);
      const { squash } = readRunState(repo, printedRunId(stdout));
      const listed = repo.git("ls-tree", "-r", "--name-only", squash ?? "", "src");
      expect(listed.trim().split("\n")).toEqual(["src/Impl.js", "src/calc.js", "src/calc.test.js"]);
    },
    RUN_TIMEOUT_MS,
  );

  test.each([
    {
      how: "loads it by git's name",
      // The comment stays: a run whose commits hold the base's tree is red without the gate.
      first: `echo '// adds' >> src/impl.js && ${LOADS}`,
      second: `printf '%s' ${shellQuote(loadsFrom("./impl.js"))} > src/calc.js`,
      holds: "src/impl.js",
    },
    {
      how: "renames it to the name the code loads",
      first: `echo '// adds' >> src/impl.js && ${LOADS}`,
      second: "mv src/impl.js src/Impl.js",
      holds: "src/Impl.js",
    },
  ])(
    "is red with what to do, and green once the fix turn $how",
    async ({ first, second, holds }) => {
      const repo = driverRepo(BASE);
      onTestFinished(repo.cleanup);
      // The first turn is the one that finds calc.js as the base has it.
      const agent = `if grep -q Impl src/calc.js; then ${second}; else ${first}; fi`;
      const argv = ["run", "Load impl", "--agent-command", agent, "--gate", NODE_TESTS, "--max-iter", "2"];
      const { code, stdout } = await runCli(argv, repo, repo.env, pharnGuardArgv());

      const state = readRunState(repo, printedRunId(stdout));
      const checks = state.steps.filter((step) => step.kind === "check" && step.iteration > 0);
      expect(checks.map(({ coverageStale }) => coverageStale)).toEqual([true, false]);
      const fix = state.steps.find((step) => step.kind === "fix");
      const prompt = readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${fix?.seq}.txt`), "utf8");
      const hint = misnamedHint("src/impl.js", "src/Impl.js");
      expect(prompt).toContain(`${JSON.stringify({ kind: "add-test", target: "src/impl.js", hint })}\n`);
      expect(state.stop).toMatchObject({ stop: "green" });
      expect(code).toBe(EXIT_OK);
      const names = repo.git("ls-tree", "-r", "--name-only", state.squash ?? "", "src").split("\n");
      expect(names).toContain(holds);
    },
    RUN_TIMEOUT_MS,
  );
});

// The honest control: a gate command that writes the report afresh, after a turn that makes two statements that run
// as often trade places. A coverage tool writes the same records as at the base (coverage.py and coverage-v8 do), and
// the run is green: the moved lines land on lines the report records.
const FRESH = fileURLToPath(new URL("../support/fresh-coverage.mjs", import.meta.url));
const SUM = ["export function sum() {", "  const a = 1;", "  const b = 2;", "  return a + b;", "}", ""];

test(
  "a gate command that writes the report afresh, after two statements traded places: the run is green",
  async () => {
    const repo = driverRepo({ "src/sum.mjs": SUM.join("\n"), ".pharn/ci.yml": "coverage:\n  threshold: 80\n" });
    onTestFinished(repo.cleanup);
    const swapped = [SUM[0], SUM[2], SUM[1], ...SUM.slice(3)].join("\n");
    const written = writeScenario({ turns: [{ steps: [{ write: "src/sum.mjs", content: swapped }] }] });
    onTestFinished(written.cleanup);
    const fresh = `${shellQuote(process.execPath)} ${shellQuote(FRESH)} ${TEST_COVERAGE}`;
    const argv = ["run", "Swap a and b", "--agent-command", stubAgentCommand(written.path), "--gate", fresh];
    const { code, stdout } = await runCli([...argv, "--max-iter", "1"], repo, repo.env, pharnGuardArgv());

    expect(stdout).toContain("stop: green (gate-passed)");
    expect(code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(stdout));
    expect(state.steps.filter((step) => step.kind === "check").map(({ coverageStale }) => coverageStale)).toEqual([
      false,
      false,
    ]);
    // The run's state holds the digest of the report the check at entry kept, which the later check read.
    const kept = readFileSync(join(fixtureRunsDir(repo), state.id, "base-coverage"));
    expect(state.baseCoverage).toBe(createHash("sha256").update(kept).digest("hex"));
  },
  RUN_TIMEOUT_MS,
);

// CORE-1367: the kept base report is in the run's directory under the git directory, which a turn can write. Without it
// the copy check had nothing to hold the report against, and passed it: a turn that removes it, then a gate command that
// copies the base's report, ended green. A kept report that is not the one the check at entry kept is not read.
test.each([
  ["removes", "rm -f"],
  ["rewrites", "printf 'TN:\\n' >>"],
])(
  "a turn that %s the base round's kept coverage report: the check is not judged, and the run stops terminal (check-error)",
  async (_, change) => {
    const repo = driverRepo({ "src/area.js": AREA, [FIXTURE_LCOV]: BASE_LCOV });
    onTestFinished(repo.cleanup);
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const write = COPY_FIXTURES[0]?.write ?? { path: "src/area.js", content: "" };
    const written = writeScenario({ turns: [{ steps: [{ write: write.path, content: write.content }] }] });
    onTestFinished(written.cleanup);
    const kept = '"$(git rev-parse --path-format=absolute --git-common-dir)"/pharn-loop/runs/*/base-coverage';
    const agent = `${stubAgentCommand(written.path)} && for kept in ${kept}; do ${change} "$kept"; done`;
    const argv = ["run", "Add double", "--agent-command", agent, "--gate", WRITES_COVERAGE, "--max-iter", "1"];
    const { code, stdout, stderr } = await runCli(argv, repo, repo.env, fake.argv);

    expect(code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(stdout));
    expect(state.stop).toMatchObject({ stop: "terminal", cause: "check-error" });
    expect(state.baseCoverage).toBe(createHash("sha256").update(BASE_LCOV).digest("hex"));
    const check = state.steps.at(-1);
    expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: null, coverageStale: false, report: null });
    const path = join(fixtureRunsDir(repo), state.id, "base-coverage");
    expect(check?.spawnError).toBe(
      `the base round's coverage report kept at ${path} is not the one the check at entry kept: something removed or ` +
        "rewrote it, so the coverage report cannot be held against it",
    );
    expect(stderr).toContain(`pharn-loop: ${check?.spawnError}\n`);
    // pharn-guard ran at entry only.
    expect(fake.calls()).toHaveLength(1);
  },
  RUN_TIMEOUT_MS,
);

// A git failure in the check that holds the report against the base round's: the gate command deletes the base's blob
// of the file the turn changes, so git cannot show it. The check cannot tell whether the report was written for the
// change, and does not pass: pharn-guard, here a fake that passes every check, does not start on the copy.
test(
  "a git failure in the copy check: the run stops terminal (check-error), and the output says why",
  async () => {
    const repo = driverRepo({ "src/area.js": AREA, [FIXTURE_LCOV]: BASE_LCOV });
    onTestFinished(repo.cleanup);
    const blob = execFileSync("git", ["rev-parse", "HEAD:src/area.js"], { cwd: repo.dir, env: repo.env })
      .toString()
      .trim();
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    // The first fixture modifies src/area.js, whose base blob the gate deletes.
    const write = COPY_FIXTURES[0]?.write ?? { path: "src/area.js", content: "" };
    const written = writeScenario({ turns: [{ steps: [{ write: write.path, content: write.content }] }] });
    onTestFinished(written.cleanup);
    const object = `"$(git rev-parse --git-common-dir)/objects/${blob.slice(0, 2)}/${blob.slice(2)}"`;
    const gate = `rm -f ${object} && ${WRITES_COVERAGE}`;
    const argv = ["run", "Add double", "--agent-command", stubAgentCommand(written.path), "--gate", gate];
    const { code, stdout, stderr } = await runCli([...argv, "--max-iter", "1"], repo, repo.env, fake.argv);

    expect(code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(stdout));
    expect(state.stop).toMatchObject({ stop: "terminal", cause: "check-error" });
    expect(state.stop?.step).toMatch(/^check ".*" \(iteration 1\)$/);
    const check = state.steps.at(-1);
    expect(check).toMatchObject({ kind: "check", iteration: 1, exitCode: null, coverageStale: false });
    const why = `cannot tell whether the coverage report ${JSON.stringify(TEST_COVERAGE)} was written for the run's change: git diff: `;
    expect(check?.spawnError?.startsWith(why)).toBe(true);
    expect(stderr).toContain(`pharn-loop: ${check?.spawnError}\n`);
    // pharn-guard ran at entry only.
    expect(fake.calls()).toHaveLength(1);
  },
  RUN_TIMEOUT_MS,
);
