// Every edge of the state machine, run by the real driver against a fixture repository, with the stub agent as the
// agent command and real gate commands. The command line runs in the test process, so coverage sees the driver.
// Edges E1 to E10 are the table in src/driver/machine.ts. After every run, `git status` lists only what the stub agent
// wrote: the driver writes nothing in the work tree.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { processStart } from "../../src/command-ports.js";
import { startRun } from "../../src/driver/driver.js";
import { newRunId } from "../../src/driver/run-id.js";
import type { StopReason } from "../../src/driver/stops.js";
import { lockPath } from "../../src/lock.js";
import {
  fixturePorts,
  fixtureRunsDir,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  stepTrace,
} from "../support/driver-harness.js";
import { createFixtureRepo, type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Remove the bug from code.txt";
/** Green while code.txt holds no "bug". */
const NO_BUG = "! grep -q bug code.txt";
const BUG = { write: "code.txt", content: "bug\n" };
const FIXED = { write: "code.txt", content: "ok\n" };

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
  const repo = createFixtureRepo({ "code.txt": "ok\n", ...files });
  onTestFinished(repo.cleanup);
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  const argv = ["run", TASK, "--agent", stubAgentCommand(stub.path), ...gates.flatMap((gate) => ["--gate", gate])];
  const result = await runCli(argv, repo.dir);
  const id = printedRunId(result.stdout);
  return { repo, ...result, id, sessions: turnsPlayed(stub.path) };
}

/** Checks the stop everywhere it shows: the exit code, the last line of `run`, the state, and `status`. */
async function expectStop(ran: Ran, stop: StopReason): Promise<void> {
  expect(ran.code).toBe(stop.stop === "green" ? EXIT_OK : EXIT_STOPPED);
  const line = `stop: ${stop.stop} (${stop.cause}): ${stop.step}\n`;
  expect(ran.stdout).toBe(`run ${ran.id}\n${line}`);
  const state = readRunState(ran.repo, ran.id);
  expect(state.stop).toEqual(stop);
  expect(state.phase).toBe("stopped");
  expect(state.inFlight).toBeNull();

  const status = await runCli(["status"], ran.repo.dir);
  expect(status.code).toBe(EXIT_OK);
  expect(status.stdout).toBe(`run ${ran.id}\nphase: stopped\niteration: ${state.iteration} of 3\n${line}`);
  expect(await runCli(["status", ran.id], ran.repo.dir)).toEqual(status);
}

/** Checks the log: one line per step, the same steps as the state, every step at the base commit. */
function expectLog(ran: Ran, trace: string[]): void {
  const state = readRunState(ran.repo, ran.id);
  const log = readRunLog(ran.repo, ran.id);
  expect(stepTrace(log)).toEqual(trace);
  expect(log).toEqual(state.steps);
  const base = ran.repo.git("rev-parse", "HEAD").trim();
  expect(state.base).toBe(base);
  for (const [index, step] of log.entries()) {
    expect(step.seq).toBe(index + 1);
    expect(step.commit).toBe(base);
    expect(step.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(step.startedAt))).toBe(false);
  }
}

/** The driver wrote nothing in the work tree: git status lists exactly what the agent changed. */
function expectWorkTree(ran: Ran, porcelain: string): void {
  expect(ran.repo.git("status", "--porcelain", "--untracked-files=all")).toBe(porcelain);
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
      `build 1 ${stubCommandOf(ran)} -> 0`,
      "gate 1 test -f code.txt -> 0",
      `gate 1 ${NO_BUG} -> 0`,
    ]);
    expect(ran.sessions).toBe(1);
    expectWorkTree(ran, "?? feature.txt\n");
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
    expectLog(ran, ["entry 0 false -> 1", "entry 0 true -> 0", "entry 0 exit 3 -> 3"]);
    expect(ran.sessions).toBe(0);
    expectWorkTree(ran, "");
  });

  test("E4 at entry: a gate command that cannot start stops the run terminal before any agent turn", async () => {
    const ran = await runTask({ steps: [BUG] }, ["no-such-command-xyz", "true"]);
    await expectStop(ran, { stop: "terminal", cause: "gate-error", step: 'entry gate "no-such-command-xyz"' });
    expectLog(ran, ["entry 0 no-such-command-xyz -> 127"]);
    expect(ran.sessions).toBe(0);
    expectWorkTree(ran, "");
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
    expectLog(ran, [`entry 0 ${gate} -> 0`, `build 1 ${stubCommandOf(ran)} -> 0`, `gate 1 ${gate} -> 127`]);
    expectWorkTree(ran, " M gate-cmd\n");
  });

  test("E6: a build turn that exits non-zero stops the run terminal", async () => {
    const ran = await runTask({ steps: [BUG], exit: 1 }, [NO_BUG]);
    await expectStop(ran, { stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
    expectLog(ran, [`entry 0 ${NO_BUG} -> 0`, `build 1 ${stubCommandOf(ran)} -> 1`]);
    expect(ran.sessions).toBe(1);
    expectWorkTree(ran, " M code.txt\n");
  });

  test("E7: a fix turn that exits non-zero stops the run terminal", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [], exit: 4 }] }, [NO_BUG]);
    await expectStop(ran, { stop: "terminal", cause: "agent-failed", step: "fix (iteration 2)" });
    expectLog(ran, [
      `entry 0 ${NO_BUG} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `gate 1 ${NO_BUG} -> 1`,
      `fix 2 ${stubCommandOf(ran)} -> 4`,
    ]);
    expect(ran.sessions).toBe(2);
    expectWorkTree(ran, " M code.txt\n");
  });

  test("E9 then E8: a red gate starts a fix turn, and the fix ends the run green", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    await expectStop(ran, { stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    expectLog(ran, [
      `entry 0 ${NO_BUG} -> 0`,
      `build 1 ${stubCommandOf(ran)} -> 0`,
      `gate 1 ${NO_BUG} -> 1`,
      `fix 2 ${stubCommandOf(ran)} -> 0`,
      `gate 2 ${NO_BUG} -> 0`,
    ]);
    expect(ran.sessions).toBe(2);
    // The fix wrote code.txt back as it was on the base.
    expectWorkTree(ran, "");

    // The build turn got the task. The fix turn got the task and the red command with its exit code, not its output.
    const dir = join(fixtureRunsDir(ran.repo), ran.id);
    expect(readFileSync(join(dir, "prompt-2.txt"), "utf8")).toBe(TASK);
    expect(readFileSync(join(dir, "prompt-4.txt"), "utf8")).toBe(
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(NO_BUG)} exited 1\n`,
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
      "build",
      "gate",
      "fix",
      "gate",
      "fix",
      "gate",
    ]);
    expectWorkTree(ran, " M code.txt\n");
  });

  test("the agent reads its prompt on standard input, never on its command line", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const argv = ["run", "the task 'with' $quotes", "--agent", 'cat > "$PROMPT_OUT"', "--gate", "true"];
    const out = join(mkdtempSync(join(tmpdir(), "pharn-loop-prompt-")), "prompt");
    onTestFinished(() => rmSync(join(out, ".."), { recursive: true, force: true }));
    const result = await runCli(argv, repo.dir, { ...isolatedGitEnv(), PROMPT_OUT: out });
    expect(result.code).toBe(EXIT_OK);
    expect(readFileSync(out, "utf8")).toBe("the task 'with' $quotes");
  });
});

describe("a run that cannot start", () => {
  test("refuses a work tree with changes, and starts nothing", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, "draft.txt"), "mine\n");
    const result = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], repo.dir);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: "pharn-loop: the work tree has changes: commit or stash them first. A run works in this checkout.\n",
    });
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  });

  test("refuses a repository with no commit", async () => {
    const repo = createFixtureRepo({});
    onTestFinished(repo.cleanup);
    repo.git("update-ref", "-d", "HEAD");
    const result = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], repo.dir);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toBe("pharn-loop: the repository has no commit to start from\n");
  });

  test("refuses a directory outside any git work tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-repo-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...isolatedGitEnv(), GIT_CEILING_DIRECTORIES: tmpdir() };
    const result = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], dir, env);
    expect(result).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: "pharn-loop: not inside a git work tree\n" });
  });

  test("refuses while another run in the repository is still running", async () => {
    const first = await runTask({ steps: [] }, ["true"]);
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

    const result = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], first.repo.dir);
    expect(result).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: run ${first.id} is still running in this repository: its driver is process ${sleeper.pid}\n`,
    });

    // A run whose driver is gone does not block a new one.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    const next = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], first.repo.dir);
    expect(next.code).toBe(EXIT_OK);
  });

  test("names the running run, not the work tree, when that run's agent has changed the work tree", async () => {
    const first = await runTask({ steps: [] }, ["true"]);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    await plantState(first, { phase: "gate", stop: null, driverPid: pid, driverStart: processStart(pid) });
    writeFileSync(join(first.repo.dir, "code.txt"), "the running agent's change\n");

    const result = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], first.repo.dir);
    expect(result.stderr).toBe(
      `pharn-loop: run ${first.id} is still running in this repository: its driver is process ${pid}\n`,
    );
  });

  test("refuses while the step process of another run lives on after its driver was killed", async () => {
    const first = await runTask({ steps: [] }, ["true"]);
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
        seq: 4,
        pid,
        pidStart: processStart(pid),
        startedAt: "t",
      },
      driverPid: state.driverPid,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    const argv = ["run", TASK, "--agent", "true", "--gate", "true"];
    expect((await runCli(argv, first.repo.dir)).stderr).toBe(
      `pharn-loop: run ${first.id} is still running in this repository: the process of its step is process ${pid}\n`,
    );

    // Once both the driver and the step's process are gone, a new run starts.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(argv, first.repo.dir)).code).toBe(EXIT_OK);
  });

  test("is not blocked by a run whose driver's process id now names another process", async () => {
    const first = await runTask({ steps: [] }, ["true"]);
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
    const next = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], first.repo.dir);
    expect(next.code).toBe(EXIT_OK);
    expect((await runCli(["status", first.id], first.repo.dir)).stdout).toContain(
      `driver not running: pharn-loop resume ${first.id}\n`,
    );
  });

  test("refuses while another driver holds the repository's lock, and takes a lock whose holder is gone", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const other = "20261211T103500123Z-a1b2c3";
    const lock = join(lockPath(join(repo.dir, ".git")), "1");
    const argv = ["run", TASK, "--agent", "true", "--gate", "true"];
    await runCli(argv, repo.dir);
    writeFileSync(lock, JSON.stringify({ pid, start: processStart(pid), run: other }));

    expect(await runCli(argv, repo.dir)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: run ${other} is still running in this repository: its driver is process ${pid}\n`,
    });

    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(argv, repo.dir)).code).toBe(EXIT_OK);
    // A run releases the lock when it stops: only the stale lock it took over is left.
    expect(readdirSync(lockPath(join(repo.dir, ".git")))).toEqual(["1"]);
  });

  test("is not blocked by a run whose state cannot be read", async () => {
    const first = await runTask({ steps: [] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(first.repo), first.id, "state.json"), "{");
    const next = await runCli(["run", TASK, "--agent", "true", "--gate", "true"], first.repo.dir);
    expect(next.code).toBe(EXIT_OK);
  });
});

describe("a work tree git cannot read after a step", () => {
  test("stops the run terminal (git-error) and names the step", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo);
    let reads = 0;
    // HEAD reads fine after the entry gate, and not after the build turn.
    const head = (root: string): string => {
      reads++;
      if (reads > 1) throw new Error("fatal: bad object HEAD");
      return ports.head(root);
    };
    const id = newRunId();
    const state = await startRun(
      {
        id,
        task: "t",
        base: repo.git("rev-parse", "HEAD").trim(),
        root: repo.dir,
        agent: "true",
        gates: ["true"],
        cap: 3,
      },
      { ...ports, head },
    );
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)" });
    expect(state.inFlight).toBeNull();
    const last = readRunLog(repo, id).at(-1);
    expect(last).toMatchObject({ kind: "build", exitCode: 0, commit: null, tree: null });
  });
});

describe("status", () => {
  test("without an id shows the latest run", async () => {
    const ran = await runTask({ steps: [] }, ["true"]);
    const later = await runCli(["run", TASK, "--agent", "true", "--gate", "false"], ran.repo.dir);
    const status = await runCli(["status"], ran.repo.dir);
    expect(status.stdout).toContain(`run ${printedRunId(later.stdout)}\n`);
    expect(status.stdout).toContain("stop: blocked-at-entry (base-red)");
    expect((await runCli(["status", ran.id], ran.repo.dir)).stdout).toContain("stop: green (gate-passed)");
  });

  test("says whether the driver of a run that has not stopped still runs", async () => {
    const ran = await runTask({ steps: [] }, ["true"]);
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
    expect((await runCli(["status"], ran.repo.dir)).stdout).toBe(
      `run ${ran.id}\nphase: build\niteration: 1 of 3\nrunning (driver ${sleeper.pid})\n`,
    );

    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(["status"], ran.repo.dir)).stdout).toBe(
      `run ${ran.id}\nphase: build\niteration: 1 of 3\ndriver not running: pharn-loop resume ${ran.id}\n`,
    );
  });

  test("names the process of a step that outlived its driver, instead of the resume a resume would refuse", async () => {
    const ran = await runTask({ steps: [] }, ["true"]);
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
        seq: 3,
        pid,
        pidStart: processStart(pid),
        startedAt: "t",
      },
      driverPid: state.driverPid,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    const status = await runCli(["status", ran.id], ran.repo.dir);
    expect(status).toEqual({
      code: EXIT_OK,
      stdout:
        `run ${ran.id}\nphase: gate\niteration: 1 of 3\n` +
        `driver not running; the process of its step gate "make\\ttest" (iteration 1) is still running: process ${pid}\n`,
      stderr: "",
    });

    // Once the step's process is gone, resume is what is left to do.
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    expect((await runCli(["status", ran.id], ran.repo.dir)).stdout).toBe(
      `run ${ran.id}\nphase: gate\niteration: 1 of 3\ndriver not running: pharn-loop resume ${ran.id}\n`,
    );
  });

  test("names what is missing: no run at all, an unknown id, a state it cannot read", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    expect(await runCli(["status"], repo.dir)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: "pharn-loop: no run in this repository\n",
    });
    const unknown = "20261211T103500123Z-a1b2c3";
    expect((await runCli(["status", unknown], repo.dir)).stderr).toBe(
      `pharn-loop: no run ${unknown} in this repository\n`,
    );

    const ran = await runTask({ steps: [] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(ran.repo), ran.id, "state.json"), "{");
    const broken = await runCli(["status"], ran.repo.dir);
    expect(broken.code).toBe(EXIT_STOPPED);
    expect(broken.stderr).toMatch(new RegExp(`^pharn-loop: run ${ran.id}: cannot read its state: not JSON: `));
  });

  test("shows a state it cannot read with its control characters escaped", async () => {
    const ran = await runTask({ steps: [] }, ["true"]);
    writeFileSync(join(fixtureRunsDir(ran.repo), ran.id, "state.json"), "\u001b[2J\u009b2J");
    const broken = await runCli(["status"], ran.repo.dir);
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

/** Rewrites a finished run's state, as a driver still running or killed would have left it. */
async function plantState(ran: Ran, fields: Record<string, unknown>): Promise<void> {
  const path = join(fixtureRunsDir(ran.repo), ran.id, "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...state, ...fields }));
}
