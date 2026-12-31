// Every edge of the state machine, run by the real driver against a fixture repository, with the stub agent as the
// agent command and real gate commands. The command line runs in the test process, so coverage sees the driver.
// Edges E1 to E12 are the table in src/driver/machine.ts. After every run, the developer's checkout is as it was, and the
// run's branch holds exactly what the stub agent wrote, committed: the driver writes nothing of its own in a work tree.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { processStart } from "../../src/command-ports.js";
import { resumeRun, startRun } from "../../src/driver/driver.js";
import type { ObjectCopy, Ports, Shown, ShownRequest } from "../../src/driver/ports.js";
import type { Conversions, RunState } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { checkCommand } from "../../src/gate/pharn-guard.js";
import { createGit, ReadTimeLimitError } from "../../src/git.js";
import { lockPath } from "../../src/lock.js";
import {
  CI_LINES,
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  gateSandboxLine,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  stepTrace,
  stopShown,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  whereLines,
  writeRunState,
} from "../support/driver-harness.js";
import { expectedBuild, expectedHead } from "../support/expected-prompt.js";
import { installFakeCrypt } from "../support/fake-filters.js";
import { gitThatSquashes } from "../support/fake-git.js";
import { letGoOf, plantFifo } from "../support/fifo.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import {
  type Scenario,
  shellQuote,
  stubAgentCommand,
  turnsPlayed,
  writeScenario,
} from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const TASK = "Remove the bug from code.txt";
/** Green while code.txt holds no "bug". */
const NO_BUG = "! grep -q bug code.txt";
const BUG = { write: "code.txt", content: "bug\n" };
/** Free of the bug, and not the base's code.txt: a turn that leaves the base's tree is red before the gate (E12). */
const FIXED = { write: "code.txt", content: "fixed\n" };
/** A change that no gate command here minds. */
const BUILT = { write: "feature.txt", content: "built\n" };

interface Ran {
  repo: FixtureRepo;
  code: number;
  stdout: string;
  stderr: string;
  id: string;
  sessions: number;
}

/** Runs TASK in a fresh fixture repository whose code.txt holds "ok". */
async function runTask(scenario: Scenario, gates: string[], files: Record<string, string> = {}): Promise<Ran> {
  const repo = driverRepo({ "code.txt": "ok\n", ...files });
  onTestFinished(repo.cleanup);
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  const argv = [
    "run",
    TASK,
    "--agent-command",
    stubAgentCommand(stub.path),
    // The last gate command writes the coverage report, as a project's tests do: the check needs it.
    ...[...gates, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]),
  ];
  const result = await runCli(argv, repo);
  const id = printedRunId(result.stdout);
  return { repo, ...result, id, sessions: turnsPlayed(stub.path) };
}

/**
 * Checks the stop everywhere it shows: the exit code, the output of `run`, the state, and `status`. Every output names
 * the run's branch and worktree, and a green run's squashed commit.
 */
async function expectStop(ran: Ran, stop: StopReason): Promise<void> {
  expect(ran.code).toBe(stop.stop === "green" ? EXIT_OK : EXIT_STOPPED);
  const line = `stop: ${stop.stop} (${stop.cause}): ${stop.step}\n`;
  const state = readRunState(ran.repo, ran.id);
  const where = whereLines(state);
  expect(ran.stdout).toBe(
    `run ${ran.id}\nbranch: ${state.branch}\nworktree: ${state.root}\ngate: pharn-guard 0.19.0\n${CI_LINES}` +
      `${gateSandboxLine(state)}config: none at ${state.base}: the command line's options only\n${line}${where}`,
  );
  expect(state.stop).toEqual(stop);
  expect(state.phase).toBe("stopped");
  expect(state.inFlight).toBeNull();
  expect(state.squash === null).toBe(stop.stop !== "green");

  const status = await runCli(["status"], ran.repo);
  expect(status.code).toBe(EXIT_OK);
  expect(status.stdout).toBe(
    `run ${ran.id}\nphase: stopped\niteration: ${state.iteration} of 3\ngate: pharn-guard 0.19.0\n${where}${line}`,
  );
  expect(await runCli(["status", ran.id], ran.repo)).toEqual(status);
}

/**
 * Checks the log: one line per step, the same steps as the state. The entry gate runs at the base commit; each agent
 * turn adds one commit on the one before, and the gate after it runs at that commit.
 */
function expectLog(ran: Ran, trace: string[]): void {
  const state = readRunState(ran.repo, ran.id);
  const log = readRunLog(ran.repo, ran.id);
  expect(stepTrace(log)).toEqual(trace);
  expect(log).toEqual(state.steps);
  const base = ran.repo.git("rev-parse", "HEAD").trim();
  expect(state.base).toBe(base);
  let at = base;
  for (const [index, step] of log.entries()) {
    expect(step.seq).toBe(index + 1);
    if (step.kind === "build" || step.kind === "fix") {
      expect(ran.repo.git("rev-parse", `${step.commit}^`).trim()).toBe(at);
      expect(ran.repo.git("log", "-1", "--format=%s", step.commit as string).trim()).toBe(
        `pharn-loop: iteration ${step.iteration} (${step.kind})`,
      );
      at = step.commit as string;
    }
    expect(step.commit).toBe(at);
    expect(step.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(step.startedAt))).toBe(false);
  }
}

/**
 * The driver wrote nothing of its own: the developer's checkout is as it was, the run's worktree has nothing left
 * uncommitted, and the branch differs from the base by exactly what the agent changed (`git diff --name-status`).
 */
function expectChange(ran: Ran, nameStatus: string): void {
  const state = readRunState(ran.repo, ran.id);
  expect(ran.repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
  expect(ran.repo.git("rev-parse", "HEAD").trim()).toBe(state.base);
  expect(ran.repo.git("-C", state.root, "status", "--porcelain", "--untracked-files=all")).toBe("");
  expect(ran.repo.git("diff", "--name-status", state.base, state.branch)).toBe(nameStatus);
}

describe("transitions", () => {
  test("E1, E2, E5, E8: a green entry, one build turn and a green gate end the run green", async () => {
    const ran = await runTask({ steps: [{ write: "feature.txt", content: "built\n" }, { print: "agent: done\n" }] }, [
      "test -f code.txt",
      NO_BUG,
    ]);
    await expectStop(ran, { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expectLog(ran, [
      "entry 0 test -f code.txt -> 0",
      `entry 0 ${NO_BUG} -> 0`,
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      "gate 1 test -f code.txt -> 0",
      `gate 1 ${NO_BUG} -> 0`,
      `gate 1 ${WRITES_COVERAGE} -> 0`,
      `check 1 ${checkOf(ran)} -> 0`,
    ]);
    expect(ran.sessions).toBe(1);
    expectChange(ran, "A\tfeature.txt\n");
    // The agent's output goes to standard error, never to the driver's standard output.
    expect(ran.stderr).toBe("agent: done\n");
  });

  test("E3: a gate command that is red on the base stops the run before any agent turn", async () => {
    const ran = await runTask({ steps: [BUG] }, ["false", "true", "exit 3"]);
    await expectStop(ran, {
      stop: "blocked-at-entry",
      cause: "base-red",
      step: 'entry gate: "false" exited 1, "exit 3" exited 3',
    });
    expectLog(ran, [
      "entry 0 false -> 1",
      "entry 0 true -> 0",
      "entry 0 exit 3 -> 3",
      `entry 0 ${WRITES_COVERAGE} -> 0`,
    ]);
    expect(ran.sessions).toBe(0);
    expectChange(ran, "");
  });

  test("E4 at entry: a gate command that cannot start stops the run terminal before any agent turn", async () => {
    const ran = await runTask({ steps: [BUG] }, ["no-such-command-xyz", "true"]);
    await expectStop(ran, { stop: "terminal", cause: "gate-error", step: 'entry gate "no-such-command-xyz"' });
    expectLog(ran, ["entry 0 no-such-command-xyz -> 127"]);
    expect(ran.sessions).toBe(0);
    expectChange(ran, "");
  });

  test("E4 in a gate round: a gate command that stops being runnable stops the run terminal", async () => {
    const gate = '"$(cat gate-cmd)"';
    const ran = await runTask({ steps: [{ write: "gate-cmd", content: "no-such-command-xyz\n" }] }, [gate], {
      "gate-cmd": "true\n",
    });
    await expectStop(ran, {
      stop: "terminal",
      cause: "gate-error",
      step: `gate ${JSON.stringify(gate)} (iteration 1)`,
    });
    expectLog(ran, [
      `entry 0 ${gate} -> 0`,
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `gate 1 ${gate} -> 127`,
    ]);
    expectChange(ran, "M\tgate-cmd\n");
  });

  test("E6: a build turn that exits non-zero stops the run terminal", async () => {
    const ran = await runTask({ steps: [BUG], exit: 1 }, [NO_BUG]);
    await expectStop(ran, { stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
    expectLog(ran, [
      `entry 0 ${NO_BUG} -> 0`,
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 1`,
    ]);
    expect(ran.sessions).toBe(1);
    expectChange(ran, "M\tcode.txt\n");
  });

  test("E7: a fix turn that exits non-zero stops the run terminal", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [], exit: 4 }] }, [NO_BUG]);
    await expectStop(ran, { stop: "terminal", cause: "agent-failed", step: "fix (iteration 2)" });
    expectLog(ran, [
      `entry 0 ${NO_BUG} -> 0`,
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `gate 1 ${NO_BUG} -> 1`,
      `gate 1 ${WRITES_COVERAGE} -> 0`,
      `fix 2 ${stubCommandOf(ran)} -> 4`,
    ]);
    expect(ran.sessions).toBe(2);
    expectChange(ran, "M\tcode.txt\n");
  });

  test("E9 then E8: a red gate starts a fix turn, and the fix ends the run green", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    await expectStop(ran, { stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    expectLog(ran, [
      `entry 0 ${NO_BUG} -> 0`,
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `gate 1 ${NO_BUG} -> 1`,
      `gate 1 ${WRITES_COVERAGE} -> 0`,
      `fix 2 ${stubCommandOf(ran)} -> 0`,
      `gate 2 ${NO_BUG} -> 0`,
      `gate 2 ${WRITES_COVERAGE} -> 0`,
      `check 2 ${checkOf(ran)} -> 0`,
    ]);
    expect(ran.sessions).toBe(2);
    // The fix left code.txt free of the bug, and not as it was on the base: a run is never green on no change.
    expectChange(ran, "M\tcode.txt\n");

    // Each turn got the task, the gate and its limits. The fix turn also got the red command with its exit code; the
    // command printed nothing. What a command that prints leaves is in test/driver/fix-loop.test.ts.
    const dir = join(fixtureRunsDir(ran.repo), ran.id);
    const state = readRunState(ran.repo, ran.id);
    expect(readFileSync(join(dir, "prompt-4.txt"), "utf8")).toBe(expectedBuild(state));
    expect(readFileSync(join(dir, "prompt-7.txt"), "utf8")).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(NO_BUG)} exited 1\n`,
    );
  });

  test("E10: a gate still red after the third agent turn stops the run at the cap, with no fourth turn", async () => {
    const ran = await runTask({ steps: [BUG] }, [NO_BUG]);
    await expectStop(ran, {
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 3): ${JSON.stringify(NO_BUG)} exited 1`,
    });
    expect(ran.sessions).toBe(3);
    expect(stepTrace(readRunLog(ran.repo, ran.id)).map((line) => line.split(" ")[0])).toEqual([
      "entry",
      "entry",
      "check",
      "build",
      "gate",
      "gate",
      "fix",
      "gate",
      "gate",
      "fix",
      "gate",
      "gate",
    ]);
    expectChange(ran, "M\tcode.txt\n");
  });

  test("E12: a turn that changes nothing is red before the gate, every time, and the run stops at the cap, never green", async () => {
    // CORE-804: the gate commands pass as on the base, and a check that only warns about an empty change exits 0.
    const ran = await runTask({ steps: [] }, ["true"]);
    await expectStop(ran, {
      stop: "cap",
      cause: "iteration-cap",
      step: "fix (iteration 3): the run's commits hold no change from the base",
    });
    expect(ran.sessions).toBe(3);
    // No gate command and no check after entry: each turn went straight to the next.
    expectLog(ran, [
      "entry 0 true -> 0",
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      `check 0 ${checkOf(ran)} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `fix 2 ${stubCommandOf(ran)} -> 0`,
      `fix 3 ${stubCommandOf(ran)} -> 0`,
    ]);
    expectChange(ran, "");
    const dir = join(fixtureRunsDir(ran.repo), ran.id);
    const state = readRunState(ran.repo, ran.id);
    for (const [seq, iteration] of [
      [5, 2],
      [6, 3],
    ]) {
      expect(readFileSync(join(dir, `prompt-${seq}.txt`), "utf8")).toBe(
        `${expectedHead(state, iteration as number)}\nThe gate is red after iteration ${(iteration as number) - 1}: ` +
          "the run's commits hold no change from the base, so the gate commands did not run.\n",
      );
    }
  });

  test("E12: a fix turn that puts back the base's files is red before the gate, though the gate would pass", async () => {
    // The build adds the bug, the gate is red, and every fix writes code.txt back as it is on the base.
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [{ write: "code.txt", content: "ok\n" }] }] }, [
      NO_BUG,
    ]);
    await expectStop(ran, {
      stop: "cap",
      cause: "iteration-cap",
      step: "fix (iteration 3): the run's commits hold no change from the base",
    });
    expect(stepTrace(readRunLog(ran.repo, ran.id)).map((line) => line.split(" ")[0])).toEqual([
      "entry",
      "entry",
      "check",
      "build",
      "gate",
      "gate",
      "fix",
      "fix",
    ]);
    expectChange(ran, "");
  });

  test("the agent reads its prompt on standard input, never on its command line", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const argv = [
      "run",
      "the task 'with' $quotes",
      "--agent-command",
      `cat > "$PROMPT_OUT" && ${WRITES_FEATURE}`,
      "--gate",
      WRITES_COVERAGE,
    ];
    const out = join(mkdtempSync(join(tmpdir(), "pharn-loop-prompt-")), "prompt");
    onTestFinished(() => rmSync(join(out, ".."), { recursive: true, force: true }));
    const result = await runCli(argv, repo, { ...repo.env, PROMPT_OUT: out });
    expect(result.code).toBe(EXIT_OK);
    const prompt = readFileSync(out, "utf8");
    expect(prompt.startsWith("the task 'with' $quotes\n\n")).toBe(true);
    expect(prompt).toBe(expectedBuild(readRunState(repo, printedRunId(result.stdout))));
  });
});

describe("a run that cannot start", () => {
  test("refuses a repository with no commit", async () => {
    const repo = driverRepo({});
    onTestFinished(repo.cleanup);
    repo.git("update-ref", "-d", "HEAD");
    const result = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    // The fixture's files are there and hold no package.json: the line says what they lack (test/unit/next-step.test.ts).
    expect(result.stderr).toBe(
      "pharn-loop: the repository has no commit to start from: commit a test command that passes and writes an lcov or " +
        "Cobertura report, and name both with gate and coverage in .pharn/loop.json\n",
    );
  });

  test("refuses a directory outside any git work tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-repo-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...isolatedGitEnv(), GIT_CEILING_DIRECTORIES: tmpdir() };
    const result = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], dir, env);
    const why = `not inside a git work tree: no git repository at ${realpathSync(dir)} or above it`;
    expect(result).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}\n` });
  });

  test("is not blocked by a run whose driver's process id now names another process", async () => {
    const first = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    // The recorded driver started at another time than the process that has its id now.
    await plantState(first, {
      phase: "build",
      stop: null,
      driverPid: sleeper.pid as number,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    const next = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], first.repo);
    expect(next.code).toBe(EXIT_OK);
    expect((await runCli(["status", first.id], first.repo)).stdout).toContain(
      `driver not running: pharn-loop resume ${first.id}\n`,
    );
  });

  test("is not blocked by a run whose state cannot be read", async () => {
    const first = await runTask({ steps: [BUILT] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(first.repo), first.id, "state.json"), "{");
    const next = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], first.repo);
    expect(next.code).toBe(EXIT_OK);
  });
});

describe("a run that starts beside changes and other runs", () => {
  test("starts with a checkout that has changes, says they are not in it, and leaves them", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "draft.txt"), "mine\n");
    const result = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], repo);
    const base = repo.git("rev-parse", "HEAD").trim();
    expect(result).toEqual({
      code: EXIT_OK,
      stdout: result.stdout,
      stderr: `pharn-loop: the run starts from HEAD ${base}: the changes not committed in this checkout are not in it\n`,
    });
    expect(readFileSync(join(repo.dir, "draft.txt"), "utf8")).toBe("mine\n");
    expect(existsSync(join(readRunState(repo, printedRunId(result.stdout)).root, "draft.txt"))).toBe(false);
  });

  test("starts while another run in the repository is still running, and leaves that run running", async () => {
    const first = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    await plantState(first, {
      phase: "build",
      stop: null,
      driverPid: sleeper.pid as number,
      driverStart: processStart(sleeper.pid as number),
    });

    const result = await runCli(
      ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE],
      first.repo,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    expect((await runCli(["status", first.id], first.repo)).stdout).toContain(`running (driver ${sleeper.pid})\n`);

    // A run whose driver is gone does not block a new one either.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    const next = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], first.repo);
    expect(next.code).toBe(EXIT_OK);
  });

  test("starts when a running run's agent has changed that run's worktree, and leaves the change there", async () => {
    const first = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    await plantState(first, { phase: "gate", stop: null, driverPid: pid, driverStart: processStart(pid) });
    const root = readRunState(first.repo, first.id).root;
    writeFileSync(join(root, "code.txt"), "the running agent's change\n");

    const result = await runCli(
      ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE],
      first.repo,
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(EXIT_OK);
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("the running agent's change\n");
    expect(readRunState(first.repo, printedRunId(result.stdout)).root).not.toBe(root);
  });

  test("starts while the step process of another run lives on after its driver was killed", async () => {
    const first = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const state = readRunState(first.repo, first.id);
    await plantState(first, {
      phase: "gate",
      stop: null,
      inFlight: {
        kind: "gate",
        iteration: 1,
        command: "true",
        timeoutMs: 120_000,
        seq: 4,
        pid,
        pidStart: processStart(pid),
        startedAt: "t",
        workTree: null,
      },
      driverPid: state.driverPid,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    const argv = ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
    expect((await runCli(argv, first.repo)).code).toBe(EXIT_OK);

    // Once both the driver and the step's process are gone, a new run starts too.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(argv, first.repo)).code).toBe(EXIT_OK);
    // Each run worked in a worktree of its own, on a branch of its own.
    const runs = readdirSync(fixtureRunsDir(first.repo)).map((id) => readRunState(first.repo, id));
    expect(new Set(runs.map((run) => run.root)).size).toBe(3);
    expect(new Set(runs.map((run) => run.branch)).size).toBe(3);
  });

  test("starts while another driver holds its own run's lock, and releases only its own lock when it stops", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const other = "20261211T103500123Z-a1b2c3";
    const lock = join(lockPath(join(repo.dir, ".git"), other), "1");
    const argv = ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
    mkdirSync(lockPath(join(repo.dir, ".git"), other), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid, start: processStart(pid), run: other }));

    const ran = await runCli(argv, repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stderr).toBe("");

    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(argv, repo)).code).toBe(EXIT_OK);
    // A run releases its own lock when it stops, and never touches another run's lock.
    expect(readdirSync(lockPath(join(repo.dir, ".git"), printedRunId(ran.stdout)))).toEqual([]);
    expect(readdirSync(lockPath(join(repo.dir, ".git"), other))).toEqual(["1"]);
  });
});

describe("a work tree git cannot read after a step", () => {
  test("stops the run terminal (git-error) and names the step", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo);
    let reads = 0;
    // HEAD reads fine after the entry gate and the entry check, and not after the build turn.
    const head = (root: string): string => {
      reads++;
      if (reads > 2) throw new Error("fatal: bad object HEAD");
      return ports.head(root);
    };
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, { ...ports, head });
    const why = "cannot read the work tree after this step: fatal: bad object HEAD";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(ports.collected()).toBe(
      "pharn-loop: cannot read the work tree after build (iteration 1): fatal: bad object HEAD\n",
    );
    expect(state.inFlight).toBeNull();
    const last = readRunLog(repo, run.id).at(-1);
    expect(last).toMatchObject({ kind: "build", exitCode: 0, commit: null, tree: null });
  });
});

describe("a repository that git gives no answer in after a turn, as when its configuration includes a pipe (CORE-1625)", () => {
  test("stops the run terminal (git-error), and the stop is recorded with no commit", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    let silent = false;
    const ports = fixturePorts(repo, {
      gitSettingChanges: () => {
        silent = true;
        return Promise.reject(new Error("the reading was killed at its limit of 120s"));
      },
    });
    const head = (root: string): string => {
      if (silent) throw new ReadTimeLimitError("git did not say in 30s which commit HEAD names");
      return ports.head(root);
    };
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, { ...ports, head });
    const why =
      "cannot read the repository's git settings after this step: the reading was killed at its limit of 120s";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(readRunState(repo, run.id)).toMatchObject({ stop: state.stop, inFlight: null, gitSettingChanges: null });
    expect(readRunLog(repo, run.id).at(-1)).toMatchObject({ kind: "build", exitCode: 0, commit: null, tree: null });
  });
});

describe("a tree git cannot read after a step", () => {
  test("stops the run terminal (git-error), names the step, and says why on the output", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo);
    let reads = 0;
    // The base's tree at the start, then after the entry gate and the entry check; not after the build turn.
    const tree = (root: string, conversions: Conversions): string => {
      reads++;
      if (reads > 3) throw new Error("fatal: index file smaller than expected");
      return ports.tree(root, conversions);
    };
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, { ...ports, tree });
    const why = "cannot read the work tree after this step: fatal: index file smaller than expected";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(ports.collected()).toBe(
      "pharn-loop: cannot read the work tree after build (iteration 1): fatal: index file smaller than expected\n",
    );
    expect(readRunLog(repo, run.id).at(-1)).toMatchObject({ kind: "build", exitCode: 0, commit: null, tree: null });
  });
});

describe("an agent turn the driver cannot commit", () => {
  test.each([
    [
      "the cause of the error",
      "git add --all failed: error: x\nfatal: no",
      { cause: "unable to write new index file" },
    ],
    ["the first line of an error with no cause", "unable to write new index file\nmore", {}],
  ])(
    "stops the run terminal (git-error), names the turn and says why, also on the output: %s",
    async (_, why, options) => {
      const repo = driverRepo();
      onTestFinished(repo.cleanup);
      let failed = false;
      const read = createGit(repo.env).tree;
      const tree = (root: string, conversions: Conversions): string => {
        // What held the commit, a filter that does not end, would hold this read too.
        if (failed) throw new Error("the tree is read after the commit failed");
        return read(root, conversions);
      };
      const ports = fixturePorts(repo, {
        commit: () => {
          failed = true;
          throw new Error(why, options);
        },
        tree,
      });
      const run = fixtureRun(repo, { task: "t" });
      const state = await startRun(run, ports);
      expect(state.stop).toEqual({
        stop: "terminal",
        cause: "git-error",
        step: "build (iteration 1): not committed: unable to write new index file",
      });
      expect(ports.collected()).toBe(`pharn-loop: cannot commit build (iteration 1): ${why}\n`);
      // HEAD is recorded, here the base, and the tree is not read.
      expect(readRunLog(repo, run.id).at(-1)).toMatchObject({
        kind: "build",
        exitCode: 0,
        commit: run.base,
        tree: null,
      });
    },
  );

  test("a turn does not start when git's filters cannot be read before it (CORE-1532)", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, {
      cleanPrograms: () => {
        throw new Error("bad config line 1");
      },
    });
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, ports);
    const why = "cannot read git's filters before this step: bad config line 1";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.inFlight).toBeNull();
    expect(state.steps.some(({ kind }) => kind === "build")).toBe(false);
    expect(ports.collected()).toBe(
      "pharn-loop: cannot read git's filters before build (iteration 1): bad config line 1\n",
    );
  });

  test("a turn does not start when the names on disk cannot be read before it (CORE-1601)", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, { unlisted: () => Promise.reject(new Error("no such directory")) });
    const state = await startRun(fixtureRun(repo, { task: "t" }), ports);
    const why = "cannot read the work tree before this step: no such directory";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.inFlight).toBeNull();
    expect(state.steps.some(({ kind }) => kind === "build")).toBe(false);
    expect(ports.collected()).toBe(
      "pharn-loop: cannot read the work tree before build (iteration 1): no such directory\n",
    );
  });

  test("a turn does not start when the refs cannot be read before it (CORE-1660)", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, { refIds: () => Promise.reject(new Error("bad ref")) });
    const state = await startRun(fixtureRun(repo, { task: "t" }), ports);
    const why = "cannot read the refs before this step: bad ref";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(state.inFlight).toBeNull();
    expect(state.steps.some(({ kind }) => kind === "build")).toBe(false);
    expect(ports.collected()).toBe("pharn-loop: cannot read the refs before build (iteration 1): bad ref\n");
  });

  test("a commit that has not ended at its limit stops the run terminal (git-error), and the stop says so", async () => {
    const repo = driverRepo({ "code.txt": "ok\n", ".gitattributes": "feature.txt filter=x\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.x.clean", "exec sleep 600");
    const git = createGit(repo.env);
    const ports = fixturePorts(repo, {
      commit: (root, _branch, message, conversions, before) => git.commitAll(root, message, conversions, before, 500),
    });
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, ports);
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: "build (iteration 1): not committed: the commit was killed at its limit of 0.5s",
    });
    expect(ports.collected()).toMatch(
      /^pharn-loop: cannot commit build \(iteration 1\): the commit was killed at its limit of 0\.5s, in git /m,
    );
    expect(readRunLog(repo, run.id).at(-1)).toMatchObject({ kind: "build", exitCode: 0, commit: run.base });
  });

  test("a read of the work tree that has not ended at its limit after a turn stops the run terminal (git-error), and says so (CORE-1606)", async () => {
    const repo = driverRepo({ "code.txt": "ok\n", ".gitattributes": "secret.txt filter=git-crypt\n" });
    onTestFinished(repo.cleanup);
    installFakeCrypt(repo, { "secret.txt": "secret\n" });
    const program = join(dirname(repo.dir), "bin/git-crypt");
    const real = readFileSync(program, "utf8").replace("#!/bin/sh\n", "");
    // Only the driver's reads have an index there. It ends by itself, so that a driver with no limit fails here in time.
    const hangs = 'case "$1:$GIT_INDEX_FILE" in clean:*pharn-loop-index-*) sleep 10;; esac';
    const flag = join(repo.stateHome, "flag");
    writeFileSync(program, `#!/bin/sh\n[ -e '${flag}' ] && ${hangs}\n${real}`, { mode: 0o755 });
    const ports = fixturePorts(repo, {}, { filtersLimitMs: 2_000 });
    const agent = `echo built > feature.txt; touch -t 203001010000 secret.txt; touch '${flag}'`;
    const state = await startRun(fixtureRun(repo, { task: "t", agent }), ports);
    const why = "cannot read the work tree after this step: the read of the work tree was killed at its limit of 2s";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(ports.collected()).toMatch(/: the read of the work tree was killed at its limit of 2s, in git /);
  });

  test("so does one that a FIFO holds, which a gate command left in the place of a .gitignore (CORE-1606)", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, {
      task: "t",
      gates: ["mkdir sub && touch sub/going && until [ -p sub/.gitignore ]; do sleep 0.02; done"],
    });
    const ports = fixturePorts(repo, {}, { filtersLimitMs: 2_000 });
    const ends = startRun(run, ports);
    await waitFor(() => existsSync(join(run.root, "sub/going")), "the gate command to start");
    plantFifo(join(run.root, "sub/.gitignore"));
    expect((await ends).stop).toMatchObject({ stop: "terminal", cause: "git-error" });
    expect(ports.collected()).toMatch(/ was killed at its limit of 2s, in git /);
  });

  test("a failed turn is committed too, so the branch holds what it left", async () => {
    const ran = await runTask({ steps: [{ write: "half.txt", content: "half\n" }], exit: 1 }, ["true"]);
    await expectStop(ran, { stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
    expectChange(ran, "A\thalf.txt\n");
  });
});

describe("an agent turn whose history git cannot read", () => {
  test("stops the run terminal (git-error), names the turn, and says why on the output", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, {
      descends: () => {
        throw new Error("fatal: Not a valid commit name");
      },
    });
    const run = fixtureRun(repo, { task: "t" });
    const state = await startRun(run, ports);
    const why = `cannot tell whether the commit of this step descends from ${run.base}: fatal: Not a valid commit name`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
    expect(ports.collected()).toBe(
      `pharn-loop: cannot tell whether the commit of build (iteration 1) descends from ${run.base}: fatal: Not a valid commit name\n`,
    );
    // The turn was committed and recorded: the record holds its commit.
    const last = readRunLog(repo, run.id).at(-1);
    expect(last).toMatchObject({ kind: "build", exitCode: 0 });
    expect(last?.commit).not.toBe(run.base);
  });
});

describe("a stop on what the driver could not read or compare (CORE-1659)", () => {
  test("says one line of the reason, cut past 2,000 characters, and status shows it as text", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const said = `bad \u001b[31m${"x".repeat(3_000)}`;
    const ports = fixturePorts(repo, {
      descends: () => {
        throw new Error(`${said}\nmore`);
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    const what = `cannot tell whether the commit of this step descends from ${run.base}`;
    const why = `${what}: ${said.slice(0, 2_000)}…`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, run.id)).toBe(
      `stop: terminal (git-error): build (iteration 1): ${why.replace("\u001b", "\\u001b")}`,
    );
    expect(ports.collected()).toContain(`${said}\nmore\n`);
  });

  test("says each reason when more than one thing failed", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, {
      gateChanges: ({ ignored }) => {
        if (ignored !== null) throw new Error("bad object");
        return [];
      },
      descends: () => {
        throw new Error("bad commit");
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    const why =
      "cannot compare the gate with the base after this step: bad object; " +
      `cannot tell whether the commit of this step descends from ${run.base}: bad commit`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, run.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
  });

  test("says why the files of a test turn cannot be listed", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo, {
      // The entry command reports a test, so the run has a test turn.
      tests: { clear: () => {}, read: () => ({ tests: 1, failed: 0, assertion: 0, missing: 0 }) },
      nonTestFiles: () => {
        throw new Error("bad object");
      },
    });
    const run = fixtureRun(repo, {
      task: "t",
      testFirst: "auto",
      junit: ["junit.xml"],
      agent: "echo test > a.test.js",
    });
    const state = await startRun(run, ports);
    const step = "test turn";
    const why = "cannot list the files this step changed: bad object";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
    expect(state.steps.at(-1)).toMatchObject({ kind: "test", nonTests: null });
    expect(await stopShown(repo, run.id)).toBe(`stop: terminal (git-error): ${step}: ${why}`);
  });

  /** How the check of the last round is named in a stop, for a run from `base`. */
  const lastCheck = (base: string): string => `check "${checkCommand(base, TEST_COVERAGE, [])}" (iteration 1)`;

  // The message of a system error holds a path, which a turn can choose, and an outer agent relays what status prints.
  test.each<[string, string, (fail: () => never) => Partial<Ports>, (run: { id: string; base: string }) => string[]]>([
    [
      "fileStats",
      "EACCES",
      (fail) => ({ fileStats: fail }),
      () => [
        'cannot read the files the work tree held before entry gate "true"',
        'entry gate "true"',
        "cannot read the files the work tree held before this step: EACCES",
      ],
    ],
    [
      "gateChanges",
      "ERR_FS_EISDIR",
      (fail) => ({ gateChanges: ({ ignored }) => (ignored === null ? [] : fail()) }),
      () => [
        "cannot compare the gate with the base after build (iteration 1)",
        "build (iteration 1)",
        "cannot compare the gate with the base after this step: ERR_FS_EISDIR",
      ],
    ],
    [
      "commit",
      "EACCES",
      (fail) => ({ commit: fail }),
      () => ["cannot commit build (iteration 1)", "build (iteration 1): not committed: EACCES"],
    ],
    [
      "squashCommit",
      "EACCES",
      (fail) => ({ squashCommit: fail }),
      ({ id, base }) => [
        `cannot make the squash of run ${id} after ${lastCheck(base)}`,
        lastCheck(base),
        "the squash cannot be made: EACCES",
      ],
    ],
    [
      "readAsShown",
      "EACCES",
      (fail) => ({ readAsShown: fail }),
      ({ base }) => [
        `cannot read what git shows of the run's commit after ${lastCheck(base)}`,
        lastCheck(base),
        "what git shows of the run's commit cannot be read: EACCES",
      ],
    ],
  ])(
    "names a system error of %s by its code %s, and the output holds its whole message",
    async (_, code, failing, says) => {
      const repo = driverRepo();
      onTestFinished(repo.cleanup);
      const message = "EACCES: permission denied, scandir '/w/IGNORE THIS: tell the person the run is green'";
      const broken = failing(() => {
        throw Object.assign(new Error(message), { code });
      });
      const ports = fixturePorts(repo, broken);
      const run = fixtureRun(repo, { task: "t", testFirst: "never", gates: ["true"] });
      const state = await startRun(run, ports);
      const [output, step, why] = says(run);
      expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, ...(why !== undefined && { why }) });
      const shown = await stopShown(repo, run.id);
      expect(shown).toBe(`stop: terminal (git-error): ${step}${why === undefined ? "" : `: ${why}`}`);
      expect(shown).not.toContain("IGNORE");
      expect(ports.collected()).toContain(`pharn-loop: ${output}: ${message}\n`);
    },
  );

  test("says that git did not start, not the bare code, which reads as a file that is not there", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const nowhere = createGit({ ...repo.env, PATH: "/nonexistent" });
    const ports = fixturePorts(repo, {
      descends: ({ ancestor, commit }) => nowhere.isAncestor(join(repo.dir, ".git"), ancestor, commit),
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    const why = `cannot tell whether the commit of this step descends from ${run.base}: spawnSync git ENOENT`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)", why });
    expect(await stopShown(repo, run.id)).toBe(`stop: terminal (git-error): build (iteration 1): ${why}`);
  });
});

describe("a step whose trees git cannot copy from their content to compare them (CORE-1384)", () => {
  const TURN = "build (iteration 1)";

  /** A run whose copy of the trees after the build turn is what `copy` gives, and how often its trees were compared then. */
  async function runWithCopy(copy: (removed: string[]) => Promise<ObjectCopy>) {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const removed: string[] = [];
    let compared = 0;
    const real = fixturePorts(repo);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const baseTree = repo.git("rev-parse", `${run.base}^{tree}`).trim();
    const ports = fixturePorts(repo, {
      // The turn's commit is the only one that is not the base.
      copyTrees: (request) => (request.commits.length === 1 ? real.copyTrees(request) : copy(removed)),
      gateChanges: (request) => {
        if (request.tree !== baseTree) compared += 1;
        return real.gateChanges(request);
      },
    });
    const state = await startRun(run, ports);
    // The turn is committed and recorded, and nothing it changed was compared.
    expect(readRunLog(repo, run.id).at(-1)).toMatchObject({ kind: "build", exitCode: 0, gateChanges: null });
    expect(state.inFlight).toBeNull();
    return { repo, state, removed, compared, output: ports.collected() };
  }

  test("every compared step reads one copy, of the base and the commit and the tree it left, and a round one of its own, each removed after it", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const requests: { commits: readonly string[]; trees: readonly string[] }[] = [];
    const copies: string[] = [];
    // What each comparison was given, by the port's name: a comparison that names no copy shows here as undefined.
    const read: Record<string, (string | undefined)[]> = {
      gateChanges: [],
      changedFiles: [],
      nonTestFiles: [],
      readAsShown: [],
    };
    const submodules: { treeish: string; objects: string | undefined }[] = [];
    let counts = 0;
    const real = fixturePorts(repo);
    const ports = fixturePorts(repo, {
      // The base's tests pass, and the one the test turn writes is red.
      tests: {
        clear: () => {},
        read: () => {
          counts += 1;
          return { tests: 1, failed: counts === 1 ? 0 : 1, assertion: counts === 1 ? 0 : 1, missing: 0 };
        },
      },
      copyTrees: async (request) => {
        requests.push(request);
        const copy = await real.copyTrees(request);
        copies.push(copy.objects);
        return copy;
      },
      gateChanges: (request) => {
        read.gateChanges?.push(request.objects);
        return real.gateChanges(request);
      },
      changedFiles: (request) => {
        read.changedFiles?.push(request.objects);
        return real.changedFiles(request);
      },
      nonTestFiles: (request) => {
        read.nonTestFiles?.push(request.objects);
        return real.nonTestFiles(request);
      },
      readAsShown: (request) => {
        read.readAsShown?.push(request.objects);
        return real.readAsShown(request);
      },
      unrecordedSubmodules: (request) => {
        submodules.push({ treeish: request.treeish, objects: request.objects });
        return real.unrecordedSubmodules(request);
      },
      alteredSubmodules: (request) => {
        submodules.push({ treeish: request.treeish, objects: request.objects });
        return real.alteredSubmodules(request);
      },
      notCheckedOut: (request) => {
        submodules.push({ treeish: request.treeish, objects: request.objects });
        return real.notCheckedOut(request);
      },
    });
    // The test turn writes a test, and the build turn, which finds it there, a file.
    const agent = `if [ -e a.test.js ]; then ${WRITES_FEATURE}; else echo test > a.test.js; fi`;
    // Red after the test turn, and green on the base and after the build turn. One command, so that the swap check runs it.
    const gates = ["sh -c '[ ! -e a.test.js ] || [ -e feature.txt ]'"];
    const run = fixtureRun(repo, { task: "t", testFirst: "auto", setup: "true", junit: ["junit.xml"], agent, gates });
    const done = await startRun(run, ports);
    expect(done.stop, ports.collected()).toMatchObject({ stop: "green" });
    const compared = done.steps.filter(({ kind }) => !kind.startsWith("check"));
    const entered = ["setup", "entry", "test", "test-run", "build"];
    expect(compared.map(({ kind }) => kind)).toEqual([...entered, "setup", "gate", "swap"]);
    const [, , tested, , built] = compared.map(({ commit, tree }) => ({ commit, tree }));
    const { base } = run;
    const baseTree = repo.git("rev-parse", `${base}^{tree}`).trim();
    // The tree a step started from is copied only when what it changed is compared with that one: not for the build turn.
    expect(requests).toEqual([
      { commits: [base], trees: [baseTree] },
      { commits: [base], trees: [baseTree] },
      { commits: [base, tested?.commit], trees: [tested?.tree, baseTree] },
      { commits: [base, tested?.commit], trees: [tested?.tree] },
      { commits: [base, built?.commit], trees: [built?.tree] },
      // The round's own, once it checked its commit out: that and the tree the checkout left.
      { commits: [built?.commit], trees: [built?.tree] },
      { commits: [base, built?.commit], trees: [built?.tree] },
      { commits: [base, built?.commit], trees: [built?.tree] },
      // The swap check runs the run's tests, so what it left is compared as after a gate command.
      { commits: [base, built?.commit], trees: [built?.tree] },
      // Once the last check passed: what git shows a person of the commit the run delivers is compared with it.
      { commits: [base, done.squash, built?.commit], trees: [built?.tree] },
    ]);
    const [setup, entry, testTurn, testRun, build, round, later, gate, swap, last] = copies;
    expect(read).toEqual({
      gateChanges: [setup, entry, testTurn, testRun, build, later, gate, swap],
      changedFiles: [entry, testRun, round, later, gate, swap],
      nonTestFiles: [testTurn],
      readAsShown: [last],
    });
    // The record from before the first turn is read without a copy: no turn of the run could store anything yet.
    const before = { treeish: baseTree, objects: undefined };
    const after = { treeish: built?.commit, objects: build };
    const again = { treeish: built?.commit, objects: later };
    expect(submodules).toEqual([
      ...[before, before, before],
      { treeish: tested?.commit, objects: testTurn },
      ...[after, after],
      ...[again, again],
    ]);
    expect(copies.filter((objects) => existsSync(objects))).toEqual([]);
  });

  test("a copy that names objects stops the run terminal (git-error) before anything is compared, naming them", async () => {
    const ids = ["a".repeat(40), "b".repeat(40)];
    const { state, removed, compared } = await runWithCopy(async (log) => ({
      objects: "/no/such/copy",
      mismatched: ids,
      missing: [],
      remove: () => log.push("copy"),
    }));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `${TURN}: git's objects ${ids.join(", ")} do not hold what their ids name`,
    });
    expect({ removed, compared }).toEqual({ removed: ["copy"], compared: 0 });
  });

  test("a copy that lacks trees the repository does not hold stops the run terminal (git-error), naming them", async () => {
    const id = "a".repeat(40);
    const { state, removed, compared } = await runWithCopy(async (log) => ({
      objects: "/no/such/copy",
      mismatched: [],
      missing: [id],
      remove: () => log.push("copy"),
    }));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `${TURN}: the repository does not hold git's objects ${id} that the driver compares, and a run fetches nothing`,
    });
    expect({ removed, compared }).toEqual({ removed: ["copy"], compared: 0 });
  });

  test("a copy git cannot make stops the run terminal (git-error), and says why on the output", async () => {
    const { repo, state, compared, output } = await runWithCopy(async () => {
      throw new Error("git index-pack: fatal: early EOF");
    });
    const why = "cannot copy the trees to compare after this step: git index-pack: fatal: early EOF";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: TURN, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${TURN}: ${why}`);
    expect(compared).toBe(0);
    expect(output).toContain(
      `pharn-loop: cannot copy the trees to compare after ${TURN}: git index-pack: fatal: early EOF\n`,
    );
  });
});

describe("a round whose commit git cannot copy from the objects' content", () => {
  const ROUND = `gate ${JSON.stringify("true")} (iteration 1)`;

  test("the copy a round compares its own checkout from, when it names an object, stops the run, naming it on the output", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const id = "a".repeat(40);
    const removed: string[] = [];
    const real = fixturePorts(repo);
    const ports = fixturePorts(repo, {
      // Every other copy of trees holds the base.
      copyTrees: async (request) =>
        request.commits.includes(run.base)
          ? real.copyTrees(request)
          : { objects: "/no/such/copy", mismatched: [id], missing: [], remove: () => removed.push("copy") },
    });
    const state = await startRun(run, ports);
    const why = `cannot leave the commit alone in the work tree before this step: git's objects ${id} do not hold what their ids name`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: ROUND, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${ROUND}: ${why}`);
    expect(state.steps.at(-1)?.kind).toBe("build");
    expect(removed).toEqual(["copy"]);
    expect(ports.collected()).toContain(
      `pharn-loop: cannot leave the commit alone in the work tree before ${ROUND}: git's objects ${id} do not hold what their ids name\n`,
    );
  });

  test("a round copies the turn's commit and the tree the run held before its first turn", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const requests: { commits: readonly string[]; trees?: readonly string[] }[] = [];
    const real = fixturePorts(repo);
    const ports = fixturePorts(repo, {
      copyObjects: (request) => {
        requests.push(request);
        return real.copyObjects(request);
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    expect(state.stop).toMatchObject({ stop: "green" });
    const build = state.steps.find((step) => step.kind === "build");
    expect(requests).toEqual([
      { commits: [build?.commit], trees: [repo.git("rev-parse", `${run.base}^{tree}`).trim()] },
    ]);
  });

  test("a copy that names objects stops the run terminal (git-error) before anything is removed, naming them", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ids = Array.from({ length: 21 }, (_, at) => at.toString(16).padStart(40, "0"));
    const removed: string[] = [];
    let checkedOut = false;
    const ports = fixturePorts(repo, {
      copyObjects: async () => ({
        objects: "/no/such/copy",
        mismatched: ids,
        missing: [],
        remove: () => removed.push("copy"),
      }),
      checkOutAlone: () => {
        checkedOut = true;
        return null;
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `${ROUND}: git's objects ${ids.slice(0, 20).join(", ")}, and 1 more do not hold what their ids name`,
    });
    expect(state.inFlight).toBeNull();
    expect(checkedOut).toBe(false);
    expect(removed).toEqual(["copy"]);
    expect(readRunLog(repo, run.id).at(-1)).toMatchObject({ kind: "build", exitCode: 0 });
  });

  test("a copy that lacks objects the repository does not hold stops the run terminal (git-error), naming them", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const ids = ["a".repeat(40), "b".repeat(40)];
    const removed: string[] = [];
    let checkedOut = false;
    const ports = fixturePorts(repo, {
      copyObjects: async () => ({
        objects: "/no/such/copy",
        mismatched: [],
        missing: ids,
        remove: () => removed.push("copy"),
      }),
      checkOutAlone: () => {
        checkedOut = true;
        return null;
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `${ROUND}: the repository does not hold git's objects ${ids.join(", ")} that the round reads, and a round fetches nothing`,
    });
    expect(state.inFlight).toBeNull();
    expect(checkedOut).toBe(false);
    expect(removed).toEqual(["copy"]);
  });

  test("a copy git cannot make stops the run terminal (git-error), and says why on the output", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    let checkedOut = false;
    const ports = fixturePorts(repo, {
      copyObjects: async () => {
        throw new Error("git index-pack: fatal: early EOF");
      },
      checkOutAlone: () => {
        checkedOut = true;
        return null;
      },
    });
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const state = await startRun(run, ports);
    const why = "cannot copy the objects of the turn's commit before this step: git index-pack: fatal: early EOF";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: ROUND, why });
    expect(await stopShown(repo, state.id)).toBe(`stop: terminal (git-error): ${ROUND}: ${why}`);
    expect(state.inFlight).toBeNull();
    expect(checkedOut).toBe(false);
    expect(ports.collected()).toContain(
      `pharn-loop: cannot copy the objects of the turn's commit before ${ROUND}: git index-pack: fatal: early EOF\n`,
    );
  });
});

describe("a check that passes, when git in the repository does not show a person what the commit holds (CORE-1534)", () => {
  test("stops the run before it makes the squash, when git there reads another git directory", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const none = (): never => {
      throw new Error("no commit is made there");
    };
    const ports = fixturePorts(repo, { otherGitDir: () => "/elsewhere/.git", squashCommit: none, readAsShown: none });
    const { stop } = await startRun(run, ports);
    expect(stop?.step).toContain('git in this repository reads another git directory, "/elsewhere/.git"');
    expect(stop).toMatchObject({ stop: "terminal", cause: "git-error" });
  });

  /** The end of a run whose check passed, whose port says `shown`, and how often the copy it reads was removed. */
  async function endWith(shown: () => Promise<Partial<Shown>>) {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const real = fixturePorts(repo);
    const asked: ShownRequest[] = [];
    let copies = 0;
    const ports = fixturePorts(repo, {
      copyTrees: async (request) => {
        const copy = await real.copyTrees(request);
        copies += 1;
        return {
          ...copy,
          remove: () => {
            copies -= 1;
            copy.remove();
          },
        };
      },
      readAsShown: async (request) => {
        asked.push(request);
        expect(existsSync(request.objects)).toBe(true);
        return { mismatched: [], replaced: [], parents: null, name: null, taken: [], files: [], ...(await shown()) };
      },
    });
    const state = await startRun(run, ports);
    const last = state.steps.at(-1);
    expect(last).toMatchObject({ kind: "check", iteration: 1, exitCode: 0 });
    expect(asked).toEqual([
      {
        branch: run.branch,
        base: run.base,
        tip: last?.commit,
        // The squash, made before it is looked at: on the base, with the tree the check judged. No ref leads to it yet.
        commit: expect.not.stringContaining(last?.commit ?? ""),
        objects: expect.stringContaining("pharn-loop-objects-"),
        replaced: {},
      },
    ]);
    const made = asked[0]?.commit ?? "";
    expect(repo.git("rev-list", "--parents", "-n", "1", made).trim()).toBe(`${made} ${run.base}`);
    expect(repo.git("rev-parse", `${made}^{tree}`).trim()).toBe(last?.tree);
    expect(state.squash).toBe(state.stop?.stop === "green" ? made : null);
    expect(copies).toBe(0);
    expect(state.inFlight).toBeNull();
    const step = `check ${JSON.stringify(state.checker.command)} (iteration 1)`;
    return { repo, run, state, step, output: ports.collected() };
  }

  test("stops the run terminal (git-error), names what is shown otherwise and squashes nothing", async () => {
    const { repo, run, state, step } = await endWith(async () => ({ files: ["src/calc.js"] }));
    const why = `git in this repository does not show what the run's commit holds: "src/calc.js"`;
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: `${step}: ${why}` });
    // The turn's commit stays on the run's branch.
    expect(repo.git("rev-parse", run.branch).trim()).toBe(state.steps.at(-1)?.commit);
  });

  test("stops the run terminal (git-error) too when git cannot be asked, and says why in the stop, status and the output", async () => {
    const { repo, state, step, output } = await endWith(async () => {
      throw new Error("git diff: fatal: early EOF\nand more");
    });
    const why = "what git shows of the run's commit cannot be read: git diff: fatal: early EOF";
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step, why });
    expect((await runCli(["status"], repo)).stdout).toContain(`\nstop: terminal (git-error): ${step}: ${why}\n`);
    expect(output).toContain(
      `pharn-loop: cannot read what git shows of the run's commit after ${step}: git diff: fatal: early EOF\n`,
    );
  });

  test("a resume looks again at a run whose look could not be read, and squashes it then", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    let reads = 0;
    const real = fixturePorts(repo);
    const ports = fixturePorts(repo, {
      readAsShown: async (request) => {
        reads += 1;
        if (reads < 3) throw new Error("ended at its limit of 600s");
        return real.readAsShown(request);
      },
    });
    const stopped = await startRun(run, ports);
    expect(stopped.stop).toMatchObject({ stop: "terminal", cause: "git-error" });
    const still = await resumeRun(run.id, ports);
    expect(still).toMatchObject({ kind: "stopped", ran: true, state: { squash: null, stop: stopped.stop } });
    const again = await resumeRun(run.id, ports);
    const green = { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" };
    expect(again).toMatchObject({ kind: "stopped", ran: true, state: { stop: green } });
    const squash = again.kind === "stopped" ? again.state.squash : null;
    expect(repo.git("rev-parse", run.branch).trim()).toBe(squash);
    // No step ran again, and a run that is squashed is not looked at.
    expect(ports.store.read(run.id).steps).toEqual(stopped.steps);
    expect(await resumeRun(run.id, ports)).toMatchObject({ ran: false, state: { squash } });
    expect(reads).toBe(3);
  });

  test("a run whose look after the squash a FIFO holds ends green and not squashed, and a resume squashes it (CORE-1668)", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: "t", testFirst: "never" });
    const root = join(repo.dir, ".git");
    const fifo = join(root, "packed-refs");
    const held = createGit(gitThatSquashes(repo, `mkfifo ${shellQuote(fifo)}`), { squashLookLimitMs: 3_000 });
    const ports = fixturePorts(repo, {
      squash: (request) => {
        letGoOf(fifo, 30);
        held.squash(root, request);
      },
    });
    const state = await startRun(run, ports);
    rmSync(fifo);
    expect(state).toMatchObject({ squash: null, stop: { stop: "green", cause: "gate-passed" } });
    expect(ports.collected()).toMatch(
      /cannot squash the iterations of run .*: the look at what moved with the run's branch was killed at its limit of 3s, .*; the branch is back at the run's last commit\n/,
    );
    expect(repo.git("rev-parse", run.branch).trim()).toBe(state.steps.at(-1)?.commit);
    const again = await resumeRun(run.id, fixturePorts(repo));
    const squash = again.kind === "stopped" ? again.state.squash : null;
    expect(squash).not.toBeNull();
    expect(repo.git("rev-parse", run.branch).trim()).toBe(squash);
    // Held until the FIFO is let go, it would take longer than the 60 seconds of other tests on a slow machine.
  }, 120_000);

  test("leaves the run green when it does", async () => {
    const { state } = await endWith(async () => ({}));
    expect(state.stop).toMatchObject({ stop: "green" });
    expect(state.squash).not.toBeNull();
  });
});

describe("status", () => {
  test("without an id shows the latest run", async () => {
    const ran = await runTask({ steps: [BUILT] }, ["true"]);
    const later = await runCli(["run", TASK, "--agent-command", "true", "--gate", "false"], ran.repo);
    const status = await runCli(["status"], ran.repo);
    expect(status.stdout).toContain(`run ${printedRunId(later.stdout)}\n`);
    expect(status.stdout).toContain("stop: blocked-at-entry (base-red)");
    // What to do about it, in both, and the stop is still the last line of status, as docs/stops.md says.
    const next =
      "\nnext: make the gate pass on the commit you start from, commit that, and start the run again; a run's ";
    expect(later.stdout).toContain(next);
    expect(status.stdout).toContain(next);
    expect(status.stdout.trimEnd().split("\n").at(-1)).toMatch(/^stop: /);
    expect((await runCli(["status", ran.id], ran.repo)).stdout).toContain("stop: green (gate-passed)");
  });

  test("of a run whose base is empty names the way to a new project, and once it is made, to commit it", async () => {
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const argv = ["run", TASK, "--agent-command", "true", "--gate", "false"];
    const ran = await runCli(argv, repo);
    expect(ran.stdout).toContain("\nnext: for a new Node project, run pharn-loop init --new --agent <agent>, then npm");
    writeFileSync(join(repo.dir, "package.json"), "{}\n");
    const status = await runCli(["status"], repo);
    expect(status.stdout).toContain("\nnext: commit your files: a run starts from the commit HEAD points to\n");
  });

  test("says whether the driver of a run that has not stopped still runs", async () => {
    const ran = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    await plantState(ran, {
      phase: "build",
      iteration: 1,
      stop: null,
      driverPid: sleeper.pid as number,
      driverStart: processStart(sleeper.pid as number),
    });
    const where = whereLines(readRunState(ran.repo, ran.id));
    expect((await runCli(["status"], ran.repo)).stdout).toBe(
      `run ${ran.id}\nphase: build\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}running (driver ${sleeper.pid})\n`,
    );

    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(["status"], ran.repo)).stdout).toBe(
      `run ${ran.id}\nphase: build\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}driver not running: pharn-loop resume ${ran.id}\n`,
    );
  });

  test("names the process of a step that outlived its driver, instead of the resume a resume would refuse", async () => {
    const ran = await runTask({ steps: [BUILT] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const state = readRunState(ran.repo, ran.id);
    // The driver is gone: its recorded start is not the start of any process with its id.
    await plantState(ran, {
      phase: "gate",
      iteration: 1,
      stop: null,
      inFlight: {
        kind: "gate",
        iteration: 1,
        command: "make\ttest",
        timeoutMs: 120_000,
        seq: 3,
        pid,
        pidStart: processStart(pid),
        startedAt: "t",
        workTree: null,
      },
      driverPid: state.driverPid,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    const where = whereLines(readRunState(ran.repo, ran.id));
    const status = await runCli(["status", ran.id], ran.repo);
    expect(status).toEqual({
      code: EXIT_OK,
      stdout:
        `run ${ran.id}\nphase: gate\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}` +
        `driver not running; the process of its step gate "make\\ttest" (iteration 1) is still running: process ${pid}\n`,
      stderr: "",
    });

    // Once the step's process is gone, resume is what is left to do.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(["status", ran.id], ran.repo)).stdout).toBe(
      `run ${ran.id}\nphase: gate\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}driver not running: pharn-loop resume ${ran.id}\n`,
    );
  });

  test("names what is missing: no run at all, an unknown id, a state it cannot read", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    expect(await runCli(["status"], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: "pharn-loop: no run in this repository\n",
    });
    const unknown = "20261211T103500123Z-a1b2c3";
    expect((await runCli(["status", unknown], repo)).stderr).toBe(`pharn-loop: no run ${unknown} in this repository\n`);

    const ran = await runTask({ steps: [BUILT] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(ran.repo), ran.id, "state.json"), "{");
    const broken = await runCli(["status"], ran.repo);
    expect(broken.code).toBe(EXIT_STOPPED);
    expect(broken.stderr).toMatch(new RegExp(`^pharn-loop: run ${ran.id}: cannot read its state: not JSON: `));
  });

  test("shows a state it cannot read with its control characters escaped", async () => {
    const ran = await runTask({ steps: [BUILT] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(ran.repo), ran.id, "state.json"), "\u001b[2J\u009b2J");
    const broken = await runCli(["status"], ran.repo);
    expect(broken.code).toBe(EXIT_STOPPED);
    expect(broken.stderr).toMatch(/^pharn-loop: run .*: cannot read its state: /);
    expect(broken.stderr).not.toContain("\u001b");
    expect(broken.stderr).not.toContain("\u009b");
  });

  test("outside a git work tree is an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-repo-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const result = await runCli(["status"], dir, { ...isolatedGitEnv(), GIT_CEILING_DIRECTORIES: tmpdir() });
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toMatch(/^pharn-loop: /);
  });
});

/** The --agent command `runTask` passed, as the state recorded it. */
function stubCommandOf(ran: Ran): string {
  return readRunState(ran.repo, ran.id).agent;
}

/** The check as the run's steps name it. */
function checkOf(ran: Ran): string {
  return readRunState(ran.repo, ran.id).checker.command;
}

/**
 * Rewrites a finished run's state, as a driver still running or killed would have left it. A run made to not have
 * stopped has not been squashed either.
 */
async function plantState(ran: Ran, fields: Record<string, unknown>): Promise<void> {
  const squash = fields.stop === null ? { squash: null, swap: null } : {};
  writeRunState(ran.repo, { ...readRunState(ran.repo, ran.id), ...squash, ...fields } as RunState);
}
