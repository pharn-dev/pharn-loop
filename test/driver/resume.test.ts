// A driver killed at any point leaves a state that `resume` reads: it goes on from the last recorded step, or, when an
// agent turn was cut off, it stops the run terminal and names the step.
//
// In process, a "kill" is a store that throws at one of the driver's writes and accepts nothing after it, which is
// what a killed process does. With the built binary, the process group is killed with SIGKILL.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { CLAUDE_CODE_MIN_VERSION } from "../../src/agents/claude-code.js";
import { createAgentPort } from "../../src/agents/index.js";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive, processStart } from "../../src/command-ports.js";
import { resumeBlocker, resumeRun, startRun } from "../../src/driver/driver.js";
import { iterationsRef, type Ports, type SwapRequest } from "../../src/driver/ports.js";
import type { Store } from "../../src/driver/run-store.js";
import { type RunState, STATE_VERSION } from "../../src/driver/state.js";
import type { StopReason } from "../../src/driver/stops.js";
import { gitProgram } from "../../src/git.js";
import { lockPath } from "../../src/lock.js";
import { swapPath } from "../../src/work-tree-files.js";
import {
  configLines,
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  gateSandboxLine,
  printedRunId,
  readRunLog,
  readRunState,
  runBinary,
  runCli,
  stepTrace,
  stopShown,
  swapLines,
  TEST_COVERAGE,
  TEST_LCOV,
  testFirstLines,
  testIntegrityLines,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  whereLines,
  writeRunState,
} from "../support/driver-harness.js";
import { expectedHead } from "../support/expected-prompt.js";
import { fakeAgents } from "../support/fake-agents.js";
import { installFakeCrypt } from "../support/fake-filters.js";
import { gitThatSquashes } from "../support/fake-git.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { plantPs } from "../support/planted-ps.js";
import { sampleState, sampleStep } from "../support/sample-state.js";
import { shellQuote, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
/** Green when code.txt holds no bug, and then it writes the coverage report, as a project's tests do. */
const NO_BUG = `! grep -q bug code.txt && ${WRITES_COVERAGE}`;
/** Red after the build turn, green after the fix turn: steps 1 entry, 2 build, 3 gate, 4 fix, 5 gate. */
const uninterruptedStop: StopReason = { stop: "green", cause: "gate-passed", step: "gate (iteration 2)" };
/** The fix is not the base's code.txt: a turn that leaves the base's tree is red before the gate (E12). */
const RED_THEN_FIXED = {
  turns: [{ steps: [{ write: "code.txt", content: "bug\n" }] }, { steps: [{ write: "code.txt", content: "fixed\n" }] }],
};

class Killed extends Error {}

type KillPoint = "before-step" | "at-start" | "before-result" | "before-log" | "before-squash";

/**
 * A store that dies at one write of step `seq`, and refuses every write after it:
 * - before-step: before the state that marks step `seq` in flight. The step never starts.
 * - at-start: before the state that records the process id of step `seq`. The process started; its command never runs.
 * - before-result: before the state that records step `seq`'s result. The step ran, and the state still has it in flight.
 * - before-log: before step `seq`'s log line. The state has the result, the log does not.
 * - before-squash: before the state that records the squash of a green run. The branch is squashed; the state says not.
 */
function dyingStore(inner: Store, seq: number, point: KillPoint): Store {
  let dead = false;
  const die = (): never => {
    dead = true;
    throw new Killed(`killed ${point} step ${seq}`);
  };
  const alive = (): void => {
    if (dead) throw new Killed("already dead");
  };
  return {
    ...inner,
    write: (state) => {
      alive();
      if (point === "before-step" && state.inFlight?.seq === seq && state.inFlight.pid === null) die();
      if (point === "at-start" && state.inFlight?.seq === seq && state.inFlight.pid !== null) die();
      if (point === "before-result" && state.inFlight === null && state.steps.length === seq) die();
      if (point === "before-squash" && state.squash !== null) die();
      inner.write(state);
    },
    appendLog: (id, step) => {
      alive();
      if (point === "before-log" && step.seq === seq) die();
      inner.appendLog(id, step);
    },
    writePrompt: (id, seq, prompt) => {
      alive();
      return inner.writePrompt(id, seq, prompt);
    },
  };
}

interface Started {
  repo: FixtureRepo;
  id: string;
  agent: string;
}

/** A new run of the fixture repository, in a worktree of its own. */
function options(repo: FixtureRepo, agent: string, gates = [NO_BUG]) {
  return fixtureRun(repo, { agent, gates });
}

/** Starts a run of RED_THEN_FIXED whose driver is killed at `point` of step `seq`. */
async function startAndKill(seq: number, point: KillPoint): Promise<Started> {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  const stub = writeScenario(RED_THEN_FIXED);
  onTestFinished(stub.cleanup);
  const agent = stubAgentCommand(stub.path);
  const ports = fixturePorts(repo);
  const run = options(repo, agent);
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, seq, point) })).rejects.toThrow(Killed);
  return { repo, id: run.id, agent };
}

/**
 * The stop of a resumed run whose base holds `reports`: the resume went on and ran the entry command, which leaves the
 * reports the driver removed away. A commit that holds a report the run names blocks the run (CORE-1279).
 */
const TRACKED_REPORT_STOP = (reports: string) => ({
  stop: "blocked-at-entry",
  cause: "gate-changed-files-at-entry",
  step: `entry gate "true": ${reports} changed by the command`,
});

test("resume removes the base tree a swap check left when its driver was killed, and runs the swap check again", async () => {
  const runner = fileURLToPath(new URL("../support/fake-test-runner.mjs", import.meta.url));
  const tests = `${shellQuote(process.execPath)} ${shellQuote(runner)} junit.xml`;
  const repo = driverRepo({
    ".gitignore": `${TEST_COVERAGE}\njunit.xml\n`,
    "code.txt": "ok\n",
    "test/base.test.mjs":
      'import assert from "node:assert/strict";\n\ntest("base", () => {\n  assert.equal(1, 1);\n});\n',
  });
  onTestFinished(repo.cleanup);
  const stub = writeScenario({ steps: [{ write: "code.txt", content: "fixed\n" }] });
  onTestFinished(stub.cleanup);
  const ports = fixturePorts(repo);
  const run = fixtureRun(repo, {
    agent: stubAgentCommand(stub.path),
    gates: [tests],
    junit: ["junit.xml"],
    testFirst: "never",
  });
  // Steps: 1 entry, 2 the check at entry, 3 build, 4 gate, 5 check, 6 the swap check, killed as it starts.
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 6, "at-start") })).rejects.toThrow(Killed);
  expect(readRunState(repo, run.id).inFlight).toMatchObject({ kind: "swap", seq: 6, pid: null });
  // What a driver killed with SIGKILL during the base run leaves: the base tree beside the worktree.
  const left = join(swapPath(run.root), "pharn-guard-swap-left", "base");
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, "code.txt"), "ok\n");

  const resumed = await resumeRun(run.id, fixturePorts(repo));
  expect(resumed.kind).toBe("stopped");
  if (resumed.kind !== "stopped") return;
  expect(resumed.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  expect(resumed.state.swap).toMatchObject({ kind: "checked", result: "not-applicable" });
  expect(existsSync(swapPath(run.root))).toBe(false);
  const worktrees = repo
    .git("worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  expect(worktrees).toEqual([`worktree ${repo.dir}`, `worktree ${run.root}`]);
});

test("resume goes on when the driver removed a tracked coverage report and died before the command", async () => {
  const repo = driverRepo({ "lcov.info": "old\n" });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo);
  const run = fixtureRun(repo, { coverage: "lcov.info", gates: ["true"] });
  // The process id is never recorded: the command never runs, and the report is already gone.
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 1, "at-start") })).rejects.toThrow(Killed);
  const state = readRunState(repo, run.id);
  expect(state.inFlight).toMatchObject({ pid: null, seq: 1 });
  expect(state.inFlight?.workTree).toEqual(expect.any(String));
  expect(existsSync(join(run.root, "lcov.info"))).toBe(false);

  const resumed = await resumeRun(run.id, fixturePorts(repo));
  expect(resumed.kind).toBe("stopped");
  if (resumed.kind === "stopped") {
    expect(resumed.state.stop).toEqual(TRACKED_REPORT_STOP('"lcov.info"'));
  }
});

test("resume goes on when the driver died between removing the coverage report and the JUnit report", async () => {
  const repo = driverRepo({ "lcov.info": "old\n", "junit.xml": "<testsuites/>\n" });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo);
  const run = fixtureRun(repo, { coverage: "lcov.info", junit: ["junit.xml"], gates: ["true"] });
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 1, "at-start") })).rejects.toThrow(Killed);
  // The work tree as the driver leaves it when it dies after the coverage report is gone and before the JUnit one is.
  writeFileSync(join(run.root, "junit.xml"), "<testsuites/>\n");
  expect(existsSync(join(run.root, "lcov.info"))).toBe(false);

  const resumed = await resumeRun(run.id, fixturePorts(repo));
  expect(resumed.kind).toBe("stopped");
  if (resumed.kind === "stopped") {
    expect(resumed.state.stop).toEqual(TRACKED_REPORT_STOP('"junit.xml", "lcov.info"'));
  }
});

test("resume reads the tree without the policy file a killed check against the test turn's commit left", () => {
  const policy = ".pharn-loop-policy.json";
  const check = sampleStep({ seq: 9, kind: "check", iteration: 1, commit: "c1", tree: "t1" });
  const state = sampleState({
    phase: "check-tests",
    iteration: 1,
    gateTimeoutsMs: [1, 1],
    steps: [check],
    testFirst: {
      mode: "auto",
      command: 1,
      entryTests: 1,
      result: { kind: "red", assertion: 1, missing: 0, commit: "c0" },
    },
    inFlight: {
      kind: "check-tests",
      iteration: 1,
      command: "check",
      timeoutMs: 1,
      seq: 10,
      pid: null,
      pidStart: null,
      startedAt: "2026-12-11T10:35:00.123Z",
      workTree: null,
    },
  });
  const ports = {
    isAlive: () => false,
    head: () => "c1",
    // The work tree still holds the policy file: its tree is the recorded one once the file is left out.
    tree: () => "t1 with the policy",
    treeWithout: (_root: string, paths: readonly string[]) => (paths.includes(policy) ? "t1" : "t1 with the policy"),
    holdsOnly: () => false,
  };
  expect(resumeBlocker(state, ports)).toBeNull();
  expect(resumeBlocker({ ...state, inFlight: null }, ports)?.reason).toContain("changed since");
});

test("resume refuses a change other than the coverage report the driver removed", async () => {
  const repo = driverRepo({ "lcov.info": "old\n" });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo);
  const run = fixtureRun(repo, { coverage: "lcov.info", gates: ["true"] });
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 1, "at-start") })).rejects.toThrow(Killed);
  writeFileSync(join(run.root, "tamper.txt"), "x\n");
  const result = await resumeRun(run.id, fixturePorts(repo));
  expect(result.kind).toBe("refused");
  if (result.kind === "refused") expect(result.reason).toContain("changed since");
});

test("resume stays resumable if the resumed driver dies after claiming the run and before drive writes inFlight", async () => {
  const repo = driverRepo({ "lcov.info": "old\n" });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo);
  const run = fixtureRun(repo, { coverage: "lcov.info", gates: ["true"] });
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 1, "at-start") })).rejects.toThrow(Killed);
  expect(existsSync(join(run.root, "lcov.info"))).toBe(false);

  // First resume succeeds on its claim write (write 1), then dies before `drive` writes its own `inFlight` (write 2).
  let writes = 0;
  const crashAfterClaim: Store = {
    ...ports.store,
    write: (state) => {
      if (++writes === 2) throw new Killed("killed after claim");
      ports.store.write(state);
    },
  };
  await expect(resumeRun(run.id, { ...fixturePorts(repo), store: crashAfterClaim })).rejects.toThrow(Killed);
  expect(readRunState(repo, run.id).inFlight?.workTree).toEqual(expect.any(String));

  // A second resume still recognises the removed coverage report and goes on.
  const resumed = await resumeRun(run.id, fixturePorts(repo));
  expect(resumed.kind).toBe("stopped");
  if (resumed.kind === "stopped") {
    expect(resumed.state.stop).toEqual(TRACKED_REPORT_STOP('"lcov.info"'));
  }
});

test("resume at a later gate command in a multi-gate round keeps the coverage report written by the first command", async () => {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  const ports = fixturePorts(repo, {}, { writesCoverage: false });
  const run = fixtureRun(repo, { gates: [WRITES_COVERAGE, "true"] });
  // Step 1 (WRITES_COVERAGE) passes; driver dies before step 2 ("true") in the entry round (gateIndex === 1).
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 2, "before-step") })).rejects.toThrow(Killed);
  expect(readRunState(repo, run.id).gateIndex).toBe(1);
  expect(existsSync(join(run.root, TEST_COVERAGE))).toBe(true);

  const resumed = await resumeRun(run.id, fixturePorts(repo, {}, { writesCoverage: false }));
  expect(resumed.kind).toBe("stopped");
  if (resumed.kind === "stopped") {
    expect(resumed.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
  }
});

test("resume at a gate command after the test command hands the swap check the report as the test command left it", async () => {
  // One command, so the swap check is on.
  const runner = fileURLToPath(new URL("../support/fake-test-runner.mjs", import.meta.url));
  const tests = `${shellQuote(process.execPath)} ${shellQuote(runner)} junit.xml`;
  const repo = driverRepo({
    ".gitignore": `${TEST_COVERAGE}\njunit.xml\n`,
    "code.txt": "ok\n",
    "test/base.test.mjs": 'test("base", () => {});\n',
  });
  onTestFinished(repo.cleanup);
  const run = fixtureRun(repo, {
    gates: [tests, "true"],
    junit: ["junit.xml"],
    testFirst: "never",
  });
  const ports = fixturePorts(repo);
  // Killed before the round's second command: two entry commands, the entry check, the build turn, the test command.
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 6, "before-step") })).rejects.toThrow(Killed);
  const report = readFileSync(join(run.root, "junit.xml"), "utf8");
  const digest = createHash("sha256").update(report).digest("hex");
  expect(readRunState(repo, run.id).keptJunit).toEqual([digest]);
  writeFileSync(join(run.root, "junit.xml"), "<testsuites/>");

  const asked: SwapRequest["kept"][] = [];
  const resuming = fixturePorts(repo);
  const resumed = await resumeRun(run.id, {
    ...resuming,
    swap: {
      run: (request) => {
        asked.push(request.kept);
        return resuming.swap.run(request);
      },
    },
  });
  expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
  expect(asked).toEqual([[{ path: ports.store.junitPath(run.id, 0), digest }]]);
  expect(readFileSync(join(run.root, "junit.xml"), "utf8")).toBe(report);
});

describe("resume before the first command of a round whose test command leaves no report (CORE-1944)", () => {
  /** A run whose gate command writes its JUnit report on the base only, killed before the round after its build turn. */
  async function killedBeforeTheRound() {
    const repo = driverRepo({ ".gitignore": `${TEST_COVERAGE}\njunit.xml\n` });
    onTestFinished(repo.cleanup);
    const ports = fixturePorts(repo);
    const command = "[ -e feature.txt ] || echo '<testsuites/>' > junit.xml";
    const run = fixtureRun(repo, { gates: [command], junit: ["junit.xml"], testFirst: "never" });
    // Steps: 1 entry, 2 the check at entry, 3 build, 4 the gate command.
    const store = dyingStore(ports.store, 4, "before-step");
    await expect(startRun(run, { ...ports, store })).rejects.toThrow(Killed);
    const state = readRunState(repo, run.id);
    expect(state.keptJunit).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    const cannot = `gate ${JSON.stringify(command)} (iteration 1): the JUnit report "junit.xml" cannot be kept: `;
    return { repo, state, copy: ports.store.junitPath(run.id, 0), cannot };
  }

  /** Writes `state` as an earlier version left it, which kept no report at entry. */
  function asAnEarlierVersion(repo: FixtureRepo, { keptJunit: _kept, ...state }: RunState, copy: string): void {
    writeRunState(repo, state);
    rmSync(copy);
  }

  test("stops for the report, which the run kept at entry", async () => {
    const { repo, state, cannot } = await killedBeforeTheRound();
    expect(await resumeRun(state.id, fixturePorts(repo))).toMatchObject({
      kind: "stopped",
      state: { stop: { stop: "terminal", cause: "report-error", step: `${cannot}it is not there` }, inFlight: null },
    });
  });

  test("goes on in a run that an earlier version drove past its entry, which expects none", async () => {
    const { repo, state, copy } = await killedBeforeTheRound();
    asAnEarlierVersion(repo, state, copy);
    expect(await resumeRun(state.id, fixturePorts(repo))).toMatchObject({
      kind: "stopped",
      state: { stop: { stop: "green" }, keptJunit: [null] },
    });
  });

  test("stops such a run too when the copy of a report cannot be written", async () => {
    const { repo, state, copy, cannot } = await killedBeforeTheRound();
    asAnEarlierVersion(repo, state, copy);
    mkdirSync(join(copy, "x"), { recursive: true });
    // Here the command writes its report in the round too.
    const ports = fixturePorts(repo);
    const gate: Ports["gate"] = {
      run: async (request) => {
        const result = await ports.gate.run(request);
        writeFileSync(join(request.cwd, "junit.xml"), "<testsuites/>");
        return result;
      },
    };
    const step = `${cannot}its copy cannot be written: ERR_FS_EISDIR`;
    expect(await resumeRun(state.id, { ...ports, gate })).toMatchObject({
      kind: "stopped",
      state: { stop: { stop: "terminal", cause: "report-error", step }, inFlight: null },
    });
  });
});

describe("resume at the first command of a round, which removes the reports an earlier round wrote", () => {
  /**
   * A run of cap 1 whose gate command appends to a marker and writes the coverage report on the base only, killed at
   * `point` of the round's first command (step 4, after the entry command, the entry check and the build turn).
   */
  async function killedAtRound(point: "before-step" | "at-start") {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marks = mkdtempSync(join(tmpdir(), "pharn-loop-marks-"));
    onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
    const marker = join(marks, "gate");
    const base = repo.git("rev-parse", "HEAD").trim();
    const gate = `echo ran >> '${marker}'; if [ "$(git rev-parse HEAD)" = ${base} ]; then ${WRITES_COVERAGE}; fi`;
    const run = fixtureRun(repo, { gates: [gate], cap: 1 });
    const ports = fixturePorts(repo, {}, { writesCoverage: false });
    await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 4, point) })).rejects.toThrow(Killed);
    expect(readRunState(repo, run.id).steps.map((step) => step.kind)).toEqual(["entry", "check", "build"]);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
    return { repo, run, gate, marker };
  }

  test.each(["before-step", "at-start"] as const)(
    "killed %s: a pathspec variable in the resumed driver's environment keeps no old report",
    async (point) => {
      const { repo, run, marker } = await killedAtRound(point);
      const globbing = { ...repo, env: { ...repo.env, GIT_GLOB_PATHSPECS: "1" } };
      const resumed = await resumeRun(run.id, fixturePorts(globbing, {}, { writesCoverage: false }));
      expect(resumed).toMatchObject({ kind: "stopped", ran: true });
      if (resumed.kind !== "stopped") return;
      expect(resumed.state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: `check (iteration 1): the coverage report ${JSON.stringify(TEST_COVERAGE)} is missing or empty`,
      });
      expect(readFileSync(marker, "utf8")).toBe("ran\nran\n");
    },
  );

  test.each(["before-step", "at-start"] as const)(
    "killed %s: a work tree the resumed driver cannot read without the reports stops the run, the command not run",
    async (point) => {
      const { repo, run, gate, marker } = await killedAtRound(point);
      const ports = fixturePorts(repo, {}, { writesCoverage: false });
      const failing = {
        ...ports,
        treeWithout: () => {
          throw new Error("fatal: forced");
        },
      };
      const resumed = await resumeRun(run.id, failing);
      expect(resumed).toMatchObject({ kind: "stopped", ran: true });
      if (resumed.kind !== "stopped") return;
      const why = "cannot read the work tree without its reports before this step: fatal: forced";
      expect(resumed.state.stop).toEqual({
        stop: "terminal",
        cause: "git-error",
        step: `gate ${JSON.stringify(gate)} (iteration 1)`,
        why,
      });
      expect(await stopShown(repo, resumed.state.id)).toBe(
        `stop: terminal (git-error): gate ${JSON.stringify(gate)} (iteration 1): ${why}`,
      );
      expect(resumed.state.inFlight).toBeNull();
      expect(resumed.state.steps).toHaveLength(3);
      expect(readFileSync(marker, "utf8")).toBe("ran\n");
      expect(readRunLog(repo, run.id)).toEqual(resumed.state.steps);
      expect(readRunState(repo, run.id)).toEqual(resumed.state);
    },
  );

  test.each(["before-step", "at-start"] as const)(
    "killed %s: a report the resumed driver cannot remove stops the run, the command not run again",
    async (point) => {
      const { repo, run, gate, marker } = await killedAtRound(point);
      if (point === "at-start") {
        // The step in flight with no process id and the report still there: a driver killed after it wrote the step in
        // flight and before it wrote the stop, the report not yet removed.
        expect(readRunState(repo, run.id).inFlight).toMatchObject({ seq: 4, kind: "gate", pid: null });
        writeFileSync(join(run.root, TEST_COVERAGE), TEST_LCOV);
      }
      const ports = fixturePorts(repo, {}, { writesCoverage: false });
      const failing = {
        ...ports,
        check: {
          ...ports.check,
          clear: () => {
            throw new Error("EACCES: forced");
          },
        },
      };
      const resumed = await resumeRun(run.id, failing);
      expect(resumed).toMatchObject({ kind: "stopped", ran: true });
      if (resumed.kind !== "stopped") return;
      expect(resumed.state.stop).toEqual({
        stop: "terminal",
        cause: "report-error",
        step: `gate ${JSON.stringify(gate)} (iteration 1): the coverage report ${JSON.stringify(TEST_COVERAGE)} cannot be removed: EACCES: forced`,
      });
      expect(resumed.state.inFlight).toBeNull();
      expect(resumed.state.steps).toHaveLength(3);
      expect(readFileSync(marker, "utf8")).toBe("ran\n");
      expect(readRunLog(repo, run.id)).toEqual(resumed.state.steps);
      expect(readRunState(repo, run.id)).toEqual(resumed.state);
      // A second resume reads the stop: it does not loop.
      expect(await resumeRun(run.id, failing)).toEqual({ kind: "stopped", ran: false, state: resumed.state });
    },
  );
});

test("an interrupted turn that wrote no transcript records none, and its HEAD but not its tree", async () => {
  const { repo, id } = await startAndKill(3, "before-result");
  const ports = fixturePorts(repo);
  rmSync(ports.store.transcriptPath(id, 3));
  // Reading the tree runs the recorded filters, and one that does not end may be what the driver was stopped in.
  const tree = vi.fn(ports.tree);
  const result = await resumeRun(id, { ...ports, tree });
  expect(result.kind).toBe("stopped");
  expect(tree).not.toHaveBeenCalled();
  const { root, steps } = readRunState(repo, id);
  const commit = ports.head(root);
  expect(steps.at(-1)).toMatchObject({ seq: 3, interrupted: true, transcript: null, commit, tree: null });
});

test.each([
  ["the red gate command, before its result is recorded", 4, "before-result"],
  ["the red gate command, after its result is recorded", 4, "before-log"],
  ["the fix turn, before it starts", 5, "at-start"],
] as const)("a driver killed at %s: the resumed fix turn gets what was red", async (_name, seq, point) => {
  const gate = `! grep -q bug code.txt || { echo RED-MARKER; exit 1; }`;
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  const stub = writeScenario(RED_THEN_FIXED);
  onTestFinished(stub.cleanup);
  const ports = fixturePorts(repo);
  const run = options(repo, stubAgentCommand(stub.path), [gate]);
  await expect(startRun(run, { ...ports, store: dyingStore(ports.store, seq, point) })).rejects.toThrow(Killed);

  const resumed = await resumeRun(run.id, fixturePorts(repo));
  expect(resumed).toMatchObject({ kind: "stopped", state: { stop: uninterruptedStop } });
  expect(readFileSync(join(fixtureRunsDir(repo), run.id, "prompt-5.txt"), "utf8")).toBe(
    `${expectedHead(run, 2, "1m0s")}\nThe gate is red after iteration 1. These commands failed; under each is the end of its output:\n` +
      `- ${JSON.stringify(gate)} exited 1\nRED-MARKER\n`,
  );
});

describe("resume after a kill at a step boundary, in process", () => {
  let uninterrupted: { trace: string[]; stop: StopReason | null };

  beforeAll(async () => {
    // Each run has its own scenario file, so traces are compared with the agent command left out.
    const repo = driverRepo({ "code.txt": "ok\n" });
    const stub = writeScenario(RED_THEN_FIXED);
    try {
      const agent = stubAgentCommand(stub.path);
      const done = await startRun(options(repo, agent), fixturePorts(repo));
      uninterrupted = { trace: withoutAgent(stepTrace(done.steps), agent), stop: done.stop };
    } finally {
      stub.cleanup();
      repo.cleanup();
    }
  });

  test("the uninterrupted run is green after seven steps", () => {
    expect(uninterrupted.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    expect(uninterrupted.trace).toEqual([
      `entry 0 ${NO_BUG} -> 0`,
      "check 0 CHECK -> 0",
      "build 1 AGENT -> 0",
      `gate 1 ${NO_BUG} -> 1`,
      "fix 2 AGENT -> 0",
      `gate 2 ${NO_BUG} -> 0`,
      "check 2 CHECK -> 0",
    ]);
  });

  const cases: [number, KillPoint][] = [];
  for (const seq of [1, 2, 3, 4, 5, 6, 7]) {
    for (const point of ["before-step", "at-start", "before-result", "before-log"] as const) cases.push([seq, point]);
  }

  test.each(cases)("killed at step %i, %s: resume ends the run as an uninterrupted one would", async (seq, point) => {
    const { repo, id, agent } = await startAndKill(seq, point);
    const before = readRunState(repo, id);

    const result = await resumeRun(id, fixturePorts(repo));

    expect(result.kind).toBe("stopped");
    if (result.kind !== "stopped") return;
    // Killed after the last state write, the run had already stopped: resume runs nothing, and completes the log.
    expect(result.ran).toBe(!(seq === 7 && point === "before-log"));
    const state = readRunState(repo, id);
    expect(state).toEqual(result.state);
    // The log is complete: one line per recorded step, also when the driver died before writing the last one.
    expect(readRunLog(repo, id)).toEqual(state.steps);

    const agentTurn = seq === 3 || seq === 5;
    if (point === "before-result" && agentTurn) {
      // The turn ran and its end was not recorded: whatever it left cannot be judged, so the run stops and names it.
      // The turn is recorded as interrupted, with no exit code and no duration.
      expect(before.inFlight?.seq).toBe(seq);
      const step = seq === 3 ? "build (iteration 1)" : "fix (iteration 2)";
      expect(state.stop).toEqual({ stop: "terminal", cause: "interrupted-agent-turn", step });
      const turn = seq === 3 ? "build 1 AGENT -> null" : "fix 2 AGENT -> null";
      expect(withoutAgent(stepTrace(state.steps), agent)).toEqual([...uninterrupted.trace.slice(0, seq - 1), turn]);
      expect(state.steps.at(-1)).toMatchObject({ seq, interrupted: true, exitCode: null, durationMs: null });
      // The transcript the turn wrote before the kill is kept.
      const transcript = fixturePorts(repo).store.transcriptPath(id, seq);
      expect(existsSync(transcript)).toBe(true);
      expect(state.steps.at(-1)?.transcript).toBe(transcript);
    } else {
      expect(state.stop).toEqual(uninterrupted.stop);
      expect(withoutAgent(stepTrace(state.steps), agent)).toEqual(uninterrupted.trace);
    }
    expect(state.inFlight).toBeNull();
    expect(state.driverPid).toBe(process.pid);
    // A green run is squashed, also when its driver was killed before the squash.
    if (state.stop?.stop === "green") expectSquashed(repo, state);
    else expect(state.squash).toBeNull();
  });

  test("killed after the squash and before its record: resume records the squash it finds", async () => {
    const { repo, id } = await startAndKill(7, "before-squash");
    const before = readRunState(repo, id);
    expect(before.stop).toEqual(uninterruptedStop);
    expect(before.squash).toBeNull();
    const squashed = repo.git("rev-parse", before.branch).trim();
    expect(repo.git("rev-parse", `${squashed}^`).trim()).toBe(before.base);

    const result = await resumeRun(id, fixturePorts(repo));
    expect(result).toMatchObject({ kind: "stopped", ran: false });
    const state = readRunState(repo, id);
    expect(state.squash).toBe(squashed);
    expectSquashed(repo, state);
  });

  test("a process id that cannot be recorded stops the driver before the command runs, and resume runs it", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-ran-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const marker = join(scratch, "ran");
    const ports = fixturePorts(repo);
    const store: Store = {
      ...ports.store,
      write: (state) => {
        if (state.inFlight?.pid != null) throw new Error("disk full");
        ports.store.write(state);
      },
    };
    const run = options(repo, WRITES_FEATURE, [`echo ran >> ${JSON.stringify(marker)}`]);
    await expect(startRun(run, { ...ports, store })).rejects.toThrow("disk full");
    // The entry gate started, and its command never ran: the state holds it in flight with no process id.
    expect(existsSync(marker)).toBe(false);
    expect(readRunState(repo, run.id).inFlight).toMatchObject({ seq: 1, pid: null });

    const result = await resumeRun(run.id, fixturePorts(repo));
    expect(result.kind === "stopped" && result.state.stop?.stop).toBe("green");
    // Run once by resume on the base, and once after the agent's turn.
    expect(readFileSync(marker, "utf8")).toBe("ran\nran\n");
  });
});

describe("a squash that fails", () => {
  test("leaves the run green and not squashed, exits 1 and says so; resume squashes it", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const stub = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
    onTestFinished(stub.cleanup);
    const run = options(repo, stubAgentCommand(stub.path));
    const failing = fixturePorts(repo, {
      squash: () => {
        throw new Error("cannot lock ref");
      },
    });
    const done = await startRun(run, failing);
    expect(done.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(done.squash).toBeNull();
    expect(failing.collected()).toBe(`pharn-loop: cannot squash the iterations of run ${run.id}: cannot lock ref\n`);
    // The branch still holds the iterations: nothing was lost.
    expect(repo.git("rev-parse", run.branch).trim()).toBe(done.steps.at(-1)?.commit);

    const status = await runCli(["status", run.id], repo);
    expect(status.stdout).toContain(`not squashed: pharn-loop resume ${run.id}\n`);
    const resumed = await runCli(["resume", run.id], repo);
    const state = readRunState(repo, run.id);
    expect(resumed).toEqual({
      code: EXIT_OK,
      stdout: `run ${run.id} had already stopped\nstop: green (gate-passed): gate (iteration 1)\n${whereLines(state)}`,
      stderr: "",
    });
    expectSquashed(repo, state);
  });

  test("run exits 1 for a green run whose iterations it cannot squash, and names the resume", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    // Green on the base. After the build turn, the gate deletes the run's branch, so there is nothing to squash.
    const gate =
      '[ "$(git rev-list --count HEAD)" -lt 2 ] || { b=$(git symbolic-ref --short HEAD) && ' +
      'git checkout --quiet --detach && git branch --quiet -D "$b"; }';
    const result = await runCli(
      ["run", "t", "--agent-command", WRITES_FEATURE, "--gate", gate, "--gate", WRITES_COVERAGE],
      repo,
    );
    const id = printedRunId(result.stdout);
    const state = readRunState(repo, id);
    expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(state.squash).toBeNull();
    expect(result.code).toBe(EXIT_STOPPED);
    expect(
      result.stdout.endsWith(
        `not squashed: pharn-loop resume ${id}\n` +
          // `git branch -D` writes it.
          "git directory: written since the run's first agent turn: config: read them before you run git here, a push included\n" +
          `${testIntegrityLines(state)}${gateSandboxLine(state)}${configLines(state)}${testFirstLines(state)}${swapLines(state)}`,
      ),
    ).toBe(true);
    expect(result.stderr).toContain(
      `pharn-loop: cannot squash the iterations of run ${id}: the branch ${state.branch} is at no commit`,
    );
  });
});

describe("resume after a prompt that could not be written", () => {
  test("runs the turn, which never started, instead of stopping it as interrupted", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const stub = writeScenario(RED_THEN_FIXED);
    onTestFinished(stub.cleanup);
    const agent = stubAgentCommand(stub.path);
    const ports = fixturePorts(repo);
    const run = options(repo, agent);
    const failing: Store = {
      ...ports.store,
      writePrompt: () => {
        throw new Error("disk full");
      },
    };
    await expect(startRun(run, { ...ports, store: failing })).rejects.toThrow("disk full");
    const before = readRunState(repo, run.id);
    expect(before.inFlight).toBeNull();
    expect(before.phase).toBe("build");

    const result = await resumeRun(run.id, fixturePorts(repo));
    expect(result.kind === "stopped" && result.state.stop?.stop).toBe("green");
    expect(readRunState(repo, run.id).steps.some((step) => step.interrupted)).toBe(false);
  });
});

describe("resume refuses", () => {
  test("a run whose driver is still running", async () => {
    const { repo, id } = await startAndKill(3, "before-step");
    const sleeper = sleeping();
    plant(repo, id, { driverPid: sleeper.pid, driverStart: processStart(sleeper.pid) });
    const before = readFileSync(statePath(repo, id), "utf8");

    expect(await resumeRun(id, fixturePorts(repo))).toEqual({
      kind: "refused",
      reason: `it is still running: its driver is process ${sleeper.pid}`,
    });
    expect(readFileSync(statePath(repo, id), "utf8")).toBe(before);
  });

  // The start is /bin/ps's where there is no /proc, as on macOS: a `ps` an agent turn put first on the PATH would make
  // the running driver one that has ended (CORE-1358).
  test("a run whose driver is still running, though a ps first on the PATH says it started at another time", async () => {
    const { repo, id } = await startAndKill(3, "before-step");
    const sleeper = sleeping();
    plant(repo, id, { driverPid: sleeper.pid, driverStart: processStart(sleeper.pid) });
    const before = readFileSync(statePath(repo, id), "utf8");
    const ps = plantPs();

    expect(await resumeRun(id, fixturePorts(repo))).toEqual({
      kind: "refused",
      reason: `it is still running: its driver is process ${sleeper.pid}`,
    });
    expect(readFileSync(statePath(repo, id), "utf8")).toBe(before);
    expect(ps.ran()).toBe(false);
  });

  test("a run whose interrupted step still has a process running", async () => {
    const { repo, id } = await startAndKill(4, "before-result");
    const sleeper = sleeping();
    const state = readRunState(repo, id);
    plant(repo, id, { inFlight: { ...state.inFlight, pid: sleeper.pid, pidStart: processStart(sleeper.pid) } });

    expect(await resumeRun(id, fixturePorts(repo))).toEqual({
      kind: "refused",
      reason: `the process of its step gate ${JSON.stringify(NO_BUG)} (iteration 1) is still running: process ${sleeper.pid}`,
    });
  });

  describe("an older Claude Code on the PATH, and changes nothing", () => {
    const OLDER = "2.1.313";
    const why =
      `agent "claude-code": Claude Code ${OLDER} is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest version this ` +
      "pharn-loop starts: update it with claude update";

    /** A repository, a Claude Code run of RED_THEN_FIXED, and `claude` played at the default version and at OLDER. */
    function claudeRun(setup: string | null = null) {
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      const stub = writeScenario(RED_THEN_FIXED);
      onTestFinished(stub.cleanup);
      const current = fakeAgents(repo.env, stub.path);
      onTestFinished(current.cleanup);
      const older = fakeAgents(repo.env, stub.path, { version: `${OLDER} (Claude Code)` });
      onTestFinished(older.cleanup);
      const run = fixtureRun(repo, { adapter: "claude-code", agent: "claude-code", gates: [NO_BUG], setup });
      return { repo, run, current, older };
    }

    test("a run killed before its build turn: once Claude Code is updated, resume goes on to green", async () => {
      const { repo, run, current, older } = claudeRun();
      const ports = fixturePorts(repo, { agent: createAgentPort(current.env) });
      // Entry and its check ran; the driver died before the build turn (step 3) was in flight.
      await expect(startRun(run, { ...ports, store: dyingStore(ports.store, 3, "before-step") })).rejects.toThrow(
        Killed,
      );
      const before = readFileSync(statePath(repo, run.id), "utf8");

      expect(await resumeRun(run.id, fixturePorts(repo, { agent: createAgentPort(older.env) }))).toEqual({
        kind: "refused",
        reason: why,
      });
      expect(readFileSync(statePath(repo, run.id), "utf8")).toBe(before);
      expect(older.calls()).toEqual([]);

      const resumed = await resumeRun(run.id, fixturePorts(repo, { agent: createAgentPort(current.env) }));
      expect(resumed).toMatchObject({ kind: "stopped", state: { stop: uninterruptedStop } });
      expect(current.calls()).toHaveLength(2);
    });

    test("a run whose driver died during the version read at entry: no setup command runs", async () => {
      const { repo, run, older } = claudeRun("touch setup-ran");
      const dying = { ...createAgentPort(older.env), unsupported: () => Promise.reject(new Killed("killed")) };
      await expect(startRun(run, fixturePorts(repo, { agent: dying }))).rejects.toThrow(Killed);
      const before = readFileSync(statePath(repo, run.id), "utf8");

      expect(await resumeRun(run.id, fixturePorts(repo, { agent: createAgentPort(older.env) }))).toEqual({
        kind: "refused",
        reason: why,
      });
      expect(readFileSync(statePath(repo, run.id), "utf8")).toBe(before);
      expect(existsSync(join(run.root, "setup-ran"))).toBe(false);
      expect(older.calls()).toEqual([]);
    });
  });

  test("a state it cannot read, and changes nothing", async () => {
    const { repo, id } = await startAndKill(3, "before-step");
    writeFileSync(statePath(repo, id), "{");
    const result = await resumeRun(id, fixturePorts(repo));
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") expect(result.reason).toMatch(/^cannot read its state: not JSON: /);
    expect(readFileSync(statePath(repo, id), "utf8")).toBe("{");
  });

  // A state of version 28 does not say which replace refs are the person's, so the look at the end would stop the run on
  // them (CORE-1534).
  test("a run an earlier build started, whose state is version 28, and changes nothing", async () => {
    const { repo, id } = await startAndKill(3, "before-step");
    writeRunState(repo, { ...readRunState(repo, id), version: 28 } as unknown as RunState);
    const before = readFileSync(statePath(repo, id), "utf8");
    const reason =
      `cannot read its state: version is 28, not ${STATE_VERSION}: the pharn-loop that started the run can go on with it or clean it, ` +
      "or remove it by hand as docs/LIMITS.md says";
    expect(await resumeRun(id, fixturePorts(repo))).toEqual({ kind: "refused", reason });
    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot resume run ${id}: ${reason}\n`,
    });
    expect(readFileSync(statePath(repo, id), "utf8")).toBe(before);
  });

  test("a work tree whose files changed since the last recorded step, and changes nothing", async () => {
    // Killed before the gate after the build turn: the build turn wrote the bug into code.txt, and it was committed.
    const { repo, id } = await startAndKill(4, "before-step");
    const root = readRunState(repo, id).root;
    // The agent's change is undone by hand in the run's worktree.
    writeFileSync(join(root, "code.txt"), "ok\n");
    const before = readFileSync(statePath(repo, id), "utf8");
    const result = await resumeRun(id, fixturePorts(repo));
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") {
      // A literal prefix: a temporary directory's name may hold characters a regular expression reads as syntax.
      expect(result.reason.startsWith(`its work tree ${root} changed since the run's last step: `)).toBe(true);
    }
    expect(readFileSync(statePath(repo, id), "utf8")).toBe(before);

    // Put back as the run left it, the work tree is resumed.
    writeFileSync(join(root, "code.txt"), "bug\n");
    const resumed = await resumeRun(id, fixturePorts(repo));
    expect(resumed.kind === "stopped" && resumed.state.stop).toEqual(uninterruptedStop);
  });

  test("a work tree whose HEAD moved since the last recorded step", async () => {
    const { repo, id } = await startAndKill(1, "before-step");
    repo.git("-C", readRunState(repo, id).root, "commit", "--quiet", "--allow-empty", "--message", "by hand");
    const result = await resumeRun(id, fixturePorts(repo));
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") expect(result.reason).toMatch(/changed since the run's last step: HEAD /);
  });

  test("a work tree git cannot read, and says what git said", async () => {
    const { repo, id } = await startAndKill(1, "before-step");
    const ports = fixturePorts(repo, {
      head: () => {
        throw new Error("Command failed: git rev-parse HEAD\nfatal: not a git repository\n");
      },
    });
    expect(await resumeRun(id, ports)).toEqual({
      kind: "refused",
      reason: `its work tree ${readRunState(repo, id).root} cannot be read: Command failed: git rev-parse HEAD\nfatal: not a git repository`,
    });
  });

  test("nothing to do for a run that has stopped: it runs no step", async () => {
    const repo = driverRepo();
    onTestFinished(repo.cleanup);
    const done = await startRun(options(repo, "true", ["true"]), fixturePorts(repo));
    const result = await resumeRun(done.id, fixturePorts(repo));
    expect(result).toEqual({ kind: "stopped", state: done, ran: false });
  });
});

describe("pharn-loop resume, in process", () => {
  test("goes on from the last recorded step and prints the stop", async () => {
    const { repo, id } = await startAndKill(4, "before-step");
    const status = await runCli(["status", id], repo);
    const where = whereLines(readRunState(repo, id));
    expect(status.stdout).toBe(
      `run ${id}\nphase: gate\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}driver not running: pharn-loop resume ${id}\n`,
    );
    const resumed = await runCli(["resume", id], repo);
    expect(resumed).toEqual({
      code: EXIT_OK,
      stdout: `stop: green (gate-passed): gate (iteration 2)\n${whereLines(readRunState(repo, id))}`,
      stderr: "",
    });
  });

  test("goes on while another run in the repository is still running: each has its own worktree", async () => {
    const { repo, id } = await startAndKill(1, "before-step");
    const other = await startRun(options(repo, "true", ["true"]), fixturePorts(repo));
    const sleeper = sleeping();
    plant(repo, other.id, {
      phase: "build",
      stop: null,
      squash: null,
      swap: null,
      driverPid: sleeper.pid,
      driverStart: processStart(sleeper.pid),
    });
    const resumed = await runCli(["resume", id], repo);
    expect(resumed.stderr).toBe("");
    expect(resumed.code).toBe(EXIT_OK);
  });

  test("refuses while a live process holds the run's lock, and is not blocked by another run's lock", async () => {
    const { repo, id } = await startAndKill(1, "before-step");
    const sleeper = sleeping();
    const start = processStart(sleeper.pid);
    const other = "20261211T103500123Z-a1b2c3";
    for (const run of [id, other]) {
      mkdirSync(lockPath(join(repo.dir, ".git"), run), { recursive: true });
      writeFileSync(join(lockPath(join(repo.dir, ".git"), run), "1"), JSON.stringify({ pid: sleeper.pid, start, run }));
    }
    expect((await runCli(["resume", id], repo)).stderr).toBe(
      `pharn-loop: cannot resume run ${id}: it is still running: its driver is process ${sleeper.pid}\n`,
    );
    rmSync(lockPath(join(repo.dir, ".git"), id), { recursive: true });
    expect((await runCli(["resume", id], repo)).code).toBe(EXIT_OK);
  });

  // Root writes in any directory; CI runners are not root.
  test.skipIf(process.getuid?.() === 0)(
    "resume and clean refuse where the run's lock cannot be written, say why, and change nothing; resume goes on once it can (CORE-1641)",
    async () => {
      const { repo, id } = await startAndKill(4, "before-step");
      const before = readRunState(repo, id);
      const lock = lockPath(join(repo.dir, ".git"), id);
      mkdirSync(lock, { recursive: true });
      chmodSync(lock, 0o555);
      onTestFinished(() => chmodSync(lock, 0o755));
      const why = `the system refuses to write in the run's lock directory ${lock} (EACCES), because of the owner and mode of that directory or of one above it, or as a sandbox can: run this command outside that one. With no sandbox here, the owner and mode are for a person to change\n`;
      for (const command of ["resume", "clean"]) {
        const refused = { code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}` };
        expect(await runCli([command, id], repo)).toEqual(refused);
      }
      const all = await runCli(["clean"], repo);
      expect(all.code).toBe(EXIT_STOPPED);
      expect(all.stderr).toBe(`pharn-loop: cannot clean run ${id}: ${why}`);
      expect(readRunState(repo, id)).toEqual(before);
      chmodSync(lock, 0o755);
      expect((await runCli(["resume", id], repo)).code).toBe(EXIT_OK);
    },
  );

  test("says when the run had already stopped", async () => {
    const { repo, id } = await startAndKill(3, "before-result");
    await runCli(["resume", id], repo);
    const where = whereLines(readRunState(repo, id));
    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: `run ${id} had already stopped\nstop: terminal (interrupted-agent-turn): build (iteration 1)\n${where}`,
      stderr: "",
    });
  });

  test("names why it cannot resume", async () => {
    const { repo, id } = await startAndKill(3, "before-step");
    const sleeper = sleeping();
    plant(repo, id, { driverPid: sleeper.pid, driverStart: processStart(sleeper.pid) });
    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot resume run ${id}: it is still running: its driver is process ${sleeper.pid}\n`,
    });
    const unknown = "20261211T103500123Z-a1b2c3";
    expect((await runCli(["resume", unknown], repo)).stderr).toBe(`pharn-loop: no run ${unknown} in this repository\n`);
  });

  test("names what git said when it cannot read the work tree, and changes nothing", async () => {
    const { repo, id } = await startAndKill(1, "before-step");
    const root = readRunState(repo, id).root;
    const index = repo.git("-C", root, "rev-parse", "--path-format=absolute", "--git-path", "index").trim();
    writeFileSync(index, "not an index\n");
    const before = readFileSync(statePath(repo, id), "utf8");
    const result = await runCli(["resume", id], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toBe("");
    // A literal prefix: a temporary directory's name may hold characters a regular expression reads as syntax.
    const refused = `pharn-loop: cannot resume run ${id}: its work tree ${root} cannot be read: git `;
    expect(result.stderr.startsWith(refused), result.stderr).toBe(true);
    // The git command that failed, then what git said, on the refusal's one line: a line break in it is shown as text.
    expect(result.stderr.slice(refused.length)).toMatch(/^[^\n]* failed: [^\n]*fatal: [^\n]+\n$/);
    expect(readFileSync(statePath(repo, id), "utf8")).toBe(before);
  });

  test("names a state it cannot read, and changes nothing", async () => {
    const { repo, id } = await startAndKill(2, "before-step");
    writeFileSync(statePath(repo, id), "{");
    const result = await runCli(["resume", id], repo);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      new RegExp(`^pharn-loop: cannot resume run ${id}: cannot read its state: not JSON: `),
    );
    expect(readFileSync(statePath(repo, id), "utf8")).toBe("{");
  });
});

describe("pharn-loop resume after SIGKILL, with the built binary", () => {
  beforeAll(() => {
    if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run \`pnpm build\` (\`pnpm test\` does it first)`);
  });

  test("during an agent turn: the run ends terminal and names the turn", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    const stub = writeScenario({ steps: [{ hang: marker }] });
    onTestFinished(stub.cleanup);

    const id = await startAndKillBinary(
      repo,
      ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      marker,
    );

    const where = whereLines(readRunState(repo, id));
    expect(pharnLoop(repo, "status", id).stdout).toBe(
      `run ${id}\nphase: build\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}driver not running: pharn-loop resume ${id}\n`,
    );
    const resumed = pharnLoop(repo, "resume", id);
    expect(resumed.status).toBe(EXIT_STOPPED);
    expect(resumed.stdout).toBe(`stop: terminal (interrupted-agent-turn): build (iteration 1)\n${where}`);
    const log = readRunLog(repo, id);
    expect(stepTrace(log).map((line) => line.replace(stubAgentCommand(stub.path), "AGENT"))).toEqual([
      `entry 0 ${WRITES_COVERAGE} -> 0`,
      // The real pharn-guard, in block mode: on the base there is no change to measure, an error that only the check at
      // entry accepts (`noChange`).
      `check 0 ${readRunState(repo, id).checker.command} -> 1`,
      "build 1 AGENT -> null",
    ]);
    expect(log[2]).toMatchObject({ seq: 3, interrupted: true, durationMs: null });
    expect(log[2]?.transcript).toMatch(/transcript-3\.jsonl$/);
    // The developer's checkout was never touched, and the run's worktree is kept as the killed turn left it.
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(existsSync(readRunState(repo, id).root)).toBe(true);
  });

  test.runIf(process.platform === "darwin")(
    "during an agent turn, resumed inside a sandbox where ps does not start: the run ends terminal, and says to start a new one outside it",
    async () => {
      const repo = driverRepo({ ".pharn/loop.json": '{ "gateSandbox": false }\n' });
      onTestFinished(repo.cleanup);
      const marker = markerPath();
      const stub = writeScenario({ steps: [{ hang: marker }] });
      onTestFinished(stub.cleanup);
      const args = ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE];
      const id = await startAndKillBinary(repo, args, marker);

      const inside = ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"];
      const resumed = await runBinary(["resume", id], repo, repo.env, ":", inside);
      expect(resumed.code).toBe(EXIT_STOPPED);
      const stop =
        "stop: terminal (interrupted-agent-turn): build (iteration 1): it cannot tell whether its step build (iteration 1) " +
        "left something running: ps does not start here, as in a sandbox, and what runs outside that one can be hidden. " +
        "This run does not go on: outside that sandbox, end what is not yours, then start a new run\n";
      expect(resumed.stdout).toContain(stop);
      // A resume outside it goes on from nothing.
      expect(pharnLoop(repo, "resume", id).stdout).toContain(`run ${id} had already stopped\n${stop}`);
    },
    60_000,
  );

  test("a driver killed alone leaves its agent turn running: status names it and resume waits for it", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    const stub = writeScenario({ steps: [{ hang: marker }] });
    onTestFinished(stub.cleanup);

    const { driver, exited, id, stepPid } = await startBinary(
      repo,
      ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      marker,
    );
    driver.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);

    // The agent runs in its own process group, which a SIGKILL of the driver alone does not reach.
    expect(isAlive(stepPid)).toBe(true);
    const where = whereLines(readRunState(repo, id));
    const running = `the process of its step build (iteration 1) is still running: process ${stepPid}`;
    expect(pharnLoop(repo, "status", id).stdout).toBe(
      `run ${id}\nphase: build\niteration: 1 of 3\ngate: pharn-guard 0.19.0\n${where}driver not running; ${running}\n`,
    );
    const waiting = pharnLoop(repo, "resume", id);
    expect(waiting.status).toBe(EXIT_STOPPED);
    expect(waiting.stderr).toBe(`pharn-loop: cannot resume run ${id}: ${running}\n`);

    killGroupOf(stepPid);
    await waitFor(() => !isAlive(stepPid), "the agent to be gone");
    const resumed = pharnLoop(repo, "resume", id);
    expect(resumed.stdout).toBe(`stop: terminal (interrupted-agent-turn): build (iteration 1)\n${where}`);
  });

  test("SIGTERM to the driver during an agent turn is passed on to the agent's process group", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    const stub = writeScenario({ steps: [{ hang: marker }] });
    onTestFinished(stub.cleanup);

    const { driver, exited, stepPid } = await startBinary(
      repo,
      ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      marker,
    );
    driver.kill("SIGTERM");
    expect(await exited).toEqual([null, "SIGTERM"]);
    await waitFor(() => !isAlive(stepPid), "the agent to be gone");
  });

  test("SIGTERM to the driver during its commit of a turn is passed on to the commit's git and the filter it runs", async () => {
    const repo = driverRepo({ "code.txt": "ok\n", ".gitattributes": "feature.txt filter=x\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    // It never ends, and says which processes it and its git are.
    const clean = `echo $$ $PPID > ${shellQuote(`${marker}.new`)}; mv ${shellQuote(`${marker}.new`)} ${shellQuote(marker)}; exec sleep 600`;
    repo.git("config", "filter.x.clean", clean);
    const stub = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
    onTestFinished(stub.cleanup);

    const { driver, exited, id } = await startBinary(
      repo,
      ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      marker,
    );
    const pids = readFileSync(marker, "utf8").trim().split(" ").map(Number);
    onTestFinished(() => {
      for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(pids.map((pid) => isAlive(pid))).toEqual([true, true]);
    driver.kill("SIGTERM");
    expect(await exited).toEqual([null, "SIGTERM"]);
    await waitFor(() => !pids.some((pid) => isAlive(pid)), "the commit's git and its filter to be gone");
    const resumed = pharnLoop(repo, "resume", id);
    expect(resumed.stdout).toContain("stop: terminal (interrupted-agent-turn): build (iteration 1)\n");
  });

  test("SIGTERM to the driver while its commit of a turn reads what the turn left alone ends that git, and leaves nothing behind (CORE-1532)", async () => {
    const repo = driverRepo({ "code.txt": "ok\n", ".gitattributes": "*.t filter=x\n", "a.t": "a output\n" });
    onTestFinished(repo.cleanup);
    repo.git("config", "filter.x.clean", "sed /output/d");
    const marker = markerPath();
    const [temporary, bin] = [join(repo.stateHome, "tmp"), join(repo.stateHome, "bin")];
    for (const dir of [temporary, bin]) mkdirSync(dir, { recursive: true });
    // The git that reads the files into an index of the driver's own hangs: no filter runs there that could.
    const git =
      `#!/bin/sh\ncase "$GIT_INDEX_FILE:$*" in *pharn-loop-index-*:*"update-index -z --stdin") ` +
      `echo $$ > ${shellQuote(`${marker}.new`)}; mv ${shellQuote(`${marker}.new`)} ${shellQuote(marker)}; ` +
      `exec sleep 600;; esac\nexec ${shellQuote(gitProgram(repo.env))} "$@"\n`;
    writeFileSync(join(bin, "git"), git, { mode: 0o755 });
    // The same bytes, with a time git has not seen.
    const stub = writeScenario({ steps: [{ write: "a.t", content: "a output\n" }] });
    onTestFinished(stub.cleanup);

    const env = { ...repo.env, TMPDIR: temporary, PATH: `${bin}:${repo.env.PATH}` };
    const { driver, exited, id } = await startBinary(
      { ...repo, env },
      ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      marker,
    );
    const pid = Number(readFileSync(marker, "utf8"));
    onTestFinished(() => {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    // The index of that git, and the one by which the commit tells what a filter writes meanwhile (CORE-1613).
    const made = (): string[] =>
      readdirSync(temporary).flatMap((name) => /^pharn-loop-(?:index|commit)-/.exec(name) ?? []);
    expect(made().sort()).toEqual(["pharn-loop-commit-", "pharn-loop-index-"]);
    driver.kill("SIGTERM");
    expect(await exited).toEqual([null, "SIGTERM"]);
    await waitFor(() => !isAlive(pid), "the commit's git to be gone");
    expect(made()).toEqual([]);
    const resumed = pharnLoop(repo, "resume", id);
    expect(resumed.stdout).toContain("stop: terminal (interrupted-agent-turn): build (iteration 1)\n");
  });

  // The driver waits in such a git, with no handler of its own running, so the end of the driver is what ends it.
  test.each([
    ["SIGTERM", "while it reads the work tree after a turn", READS_TREE, INTERRUPTED],
    ["SIGKILL", "while it reads the work tree after a turn", READS_TREE, INTERRUPTED],
    ["SIGTERM", "during a round's checkout", CHECKS_OUT, "stop: green (gate-passed): gate (iteration 1)\n"],
  ] as const)("%s to the driver %s ends git and the filter it runs (CORE-1606)", async (signal, _, hangs, stop) => {
    const { repo, marker, flag, turn } = hangingCrypt(hangs);
    const { driver, exited, id } = await startUntil(
      repo,
      ["--agent-command", turn, "--gate", WRITES_COVERAGE, "--max-iter", "1"],
      marker,
      // The round at entry, the turn and its commit go before.
      30_000,
    );
    const pids = readFileSync(marker, "utf8").trim().split(" ").map(Number);
    onTestFinished(() => {
      // The group of the git, and with it the filter, when it leads one; and each by itself.
      for (const pid of pids) killGroupOf(pid);
      spawnSync("kill", ["-9", ...pids.map(String)]);
    });
    // The filter, the git that started it, and what the filter started.
    expect(pids.map((pid) => isAlive(pid))).toEqual([true, true, true]);
    driver.kill(signal);
    expect(await exited).toEqual([null, signal]);
    await waitFor(() => !pids.some((pid) => isAlive(pid)), "git, its filter and what that started to be gone");
    rmSync(flag);
    expect(pharnLoop(repo, "resume", id).stdout).toContain(stop);
  });

  // Nothing ever writes to it, so git waits for it until something ends git.
  const PLANTS = "mkdir sub && touch sub/a.txt && mkfifo sub/.gitignore";
  test.each([
    ["an agent turn", PLANTS, "true"],
    ["a gate command", "true", `[ ! -e feature.txt ] || { ${PLANTS}; }`],
  ])(
    "SIGTERM to the driver ends it and the git that waits for a FIFO which %s left as a .gitignore (CORE-1606)",
    async (_, turn, gate) => {
      const repo = driverRepo({ "code.txt": "ok\n" });
      onTestFinished(repo.cleanup);
      // With a clean filter the commit of the turn lists the files git does not track once more.
      repo.git("config", "filter.x.clean", "cat");
      const marker = markerPath();
      const marks = `if [ -p sub/.gitignore ]; then touch ${shellQuote(marker)}; fi`;
      const agent = `echo built > feature.txt; ${turn}; ${marks}`;
      const gates = `${WRITES_COVERAGE} && { ${gate}; } && ${marks}`;
      const { driver, exited } = await startUntil(repo, ["--agent-command", agent, "--gate", gates], marker, 30_000);
      const pids = await waitingBelow(driver.pid as number);
      onTestFinished(() => void spawnSync("kill", ["-9", ...pids.map(String)]));
      driver.kill("SIGTERM");
      expect(await exited).toEqual([null, "SIGTERM"]);
      await waitFor(
        () => !pids.some((pid) => isAlive(pid)),
        "the git that waits, and what stands beside it, to be gone",
      );
    },
  );

  test("SIGTERM to the driver does not stop the git that takes the run's branch back from its squash (CORE-1668)", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    const [made, go] = [`${marker}.new`, `${marker}.go`];
    // Once the branch moved, main leads to it, so the look does not pass. What takes it back waits until the driver is gone.
    const then =
      `cd ${shellQuote(join(repo.dir, ".git"))} && ` +
      "b=$(git for-each-ref --format='%(refname)' refs/heads/pharn-loop) && git symbolic-ref refs/heads/main \"$b\"";
    const waits =
      `echo $$ > ${shellQuote(made)}; mv ${shellQuote(made)} ${shellQuote(marker)}; ` +
      `until [ -e ${shellQuote(go)} ]; do sleep 0.05; done`;
    const env = gitThatSquashes(repo, then, waits);
    const stub = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
    onTestFinished(stub.cleanup);
    const args = ["--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE];
    // A whole run comes before the marker, and a CI runner can be slow.
    const { driver, exited, id } = await startUntil({ ...repo, env }, args, marker, 90_000);
    const pid = Number(readFileSync(marker, "utf8"));
    onTestFinished(() => {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    const { branch, steps } = readRunState(repo, id);
    const at = (): string => repo.git("rev-parse", `refs/heads/${branch}`).trim();
    const tip = steps.at(-1)?.commit as string;
    expect(at()).not.toBe(tip);
    driver.kill("SIGTERM");
    expect(await exited).toEqual([null, "SIGTERM"]);
    writeFileSync(go, "");
    await waitFor(() => at() === tip, "the branch to be back at the run's last commit");
    expect(pharnLoop(repo, "status", id).stdout).toContain(`\nnot squashed: pharn-loop resume ${id}\n`);
  }, 150_000);

  test("an agent that ignores SIGTERM is killed with SIGKILL before the driver stops", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    const child = `${marker}.child`;
    // The agent and its child ignore SIGTERM: only a SIGKILL of the group stops them.
    const agent = `trap '' TERM; sleep 600 & echo $! > ${shellQuote(child)}; touch ${shellQuote(marker)}; wait`;

    const { driver, exited, stepPid } = await startBinary(
      repo,
      ["--agent-command", agent, "--gate", WRITES_COVERAGE],
      marker,
    );
    const childPid = Number.parseInt(readFileSync(child, "utf8"), 10);
    driver.kill("SIGTERM");
    expect(await exited).toEqual([null, "SIGTERM"]);
    // The driver reaped the agent before it stopped; the child, killed with it, is reaped by init.
    expect(isAlive(stepPid)).toBe(false);
    await waitFor(() => !isAlive(childPid), "the agent's child to be gone");
  });

  test("during a gate command: resume runs the command again and the run goes on to green", async () => {
    const repo = driverRepo({ "code.txt": "ok\n" });
    onTestFinished(repo.cleanup);
    const marker = markerPath();
    // Hangs on its first call only, the entry round. The marker tells the test it has started.
    const gate = `[ -e ${shellQuote(marker)} ] || { touch ${shellQuote(marker)}; sleep 600; }`;
    const stub = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
    onTestFinished(stub.cleanup);

    const id = await startAndKillBinary(
      repo,
      ["--agent-command", stubAgentCommand(stub.path), "--gate", gate, "--gate", WRITES_COVERAGE],
      marker,
    );

    const resumed = pharnLoop(repo, "resume", id);
    // Standard error holds only what each of the two checks prints there: the report format it found.
    expect(resumed.stderr).toBe("coverage: lcov (auto-detected)\n".repeat(2));
    expect(resumed.status).toBe(EXIT_OK);
    const state = readRunState(repo, id);
    expect(resumed.stdout).toBe(`stop: green (gate-passed): gate (iteration 1)\n${whereLines(state)}`);
    const trace = stepTrace(readRunLog(repo, id)).map((line) => line.split(" ")[0]);
    // The check is the real pinned pharn-guard, run by the built binary.
    expect(trace).toEqual(["entry", "entry", "check", "build", "gate", "gate", "check"]);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(repo.git("diff", "--name-status", state.base, state.branch)).toBe("A\tfeature.txt\n");
    expectSquashed(repo, state);
  });
});

/**
 * Starts `pharn-loop run` as its own process group, waits for `marker`, kills the group and waits for every process. An
 * agent turn runs in a process group of its own, so that its time limit can kill everything it started: a SIGKILL
 * cannot be passed on to it, so its group is killed too, as a machine that goes down kills both.
 */
async function startAndKillBinary(repo: FixtureRepo, args: string[], marker: string): Promise<string> {
  const { driver, exited, id, stepPid } = await startBinary(repo, args, marker);
  killGroup(driver);
  expect(await exited).toEqual([null, "SIGKILL"]);
  killGroupOf(stepPid);
  // The step's process is reaped by init once its parent is gone.
  await waitFor(() => !isAlive(stepPid), "the step's process to be gone");
  return id;
}

/** Starts `pharn-loop run` as its own process group and waits for `marker` and for the step's process id in the state. */
async function startBinary(repo: FixtureRepo, args: string[], marker: string) {
  const started = await startUntil(repo, args, marker);
  await waitFor(() => readRunState(repo, started.id).inFlight?.pid != null, "the step's process id in the state");
  return { ...started, stepPid: readRunState(repo, started.id).inFlight?.pid as number };
}

/** Starts `pharn-loop run` as its own process group and waits for `marker`: the round at entry goes before, 5 s on a slow machine. */
async function startUntil(repo: FixtureRepo, args: string[], marker: string, timeoutMs = 30_000) {
  // The built binary calls the pinned pharn-guard itself, on the coverage report the gate commands write.
  const driver = spawn(process.execPath, [BIN, "run", "Remove the bug", "--coverage", TEST_COVERAGE, ...args], {
    cwd: repo.dir,
    env: repo.env,
    detached: true,
    stdio: "ignore",
  });
  const exited = once(driver, "exit");
  // Registered before any wait: a wait that fails must not leave the step's process, in a group of its own, running.
  onTestFinished(() => {
    killGroup(driver);
    killRecordedSteps(repo);
  });
  await waitFor(() => existsSync(marker), "the step to start", timeoutMs);

  const [id] = readdirSync(fixtureRunsDir(repo));
  if (id === undefined) throw new Error("no run directory");
  return { driver, exited, id };
}

/** What runs below the process `driver`, once a git there that lists or stages files has run for half a second: it waits. */
async function waitingBelow(driver: number): Promise<number[]> {
  const since = new Map<number, number>();
  const below = new Set<number>();
  await waitFor(() => {
    below.clear();
    below.add(driver);
    const seen = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n");
    const rows = seen.map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []);
    for (let size = 0; size !== below.size; ) {
      size = below.size;
      for (const [, pid, parent] of rows) if (below.has(Number(parent))) below.add(Number(pid));
    }
    below.delete(driver);
    const gits = rows.filter(([, pid, , command = ""]) => {
      return below.has(Number(pid)) && /^\S*git .*(?: ls-files | add )/.test(command);
    });
    return gits.some(([, pid]) => {
      const first = since.get(Number(pid)) ?? Date.now();
      since.set(Number(pid), first);
      return Date.now() - first > 500;
    });
  }, "a git of the driver that waits");
  return [...below];
}

const INTERRUPTED = "stop: terminal (interrupted-agent-turn): build (iteration 1)\n";
/** Which calls of git-crypt hang, as a pattern of a shell's `case` for its first argument and the index of its git. */
const READS_TREE = "clean:*pharn-loop-index-*";
const CHECKS_OUT = "smudge:*";

/**
 * A repository with a file under git-crypt, whose turn writes one more and touches that one. From the end of the turn on, as
 * long as `flag` is there, each git-crypt that `hangs` names writes the ids of itself, of its git and of a process it
 * started to `marker`, and does not end.
 */
function hangingCrypt(hangs: string) {
  const repo = driverRepo({ "code.txt": "ok\n", ".gitattributes": "secret.txt filter=git-crypt\n" });
  onTestFinished(repo.cleanup);
  installFakeCrypt(repo, { "secret.txt": "secret\n" });
  const program = join(dirname(repo.dir), "bin/git-crypt");
  renameSync(program, `${program}.real`);
  const marker = markerPath();
  const flag = `${marker}.flag`;
  const script =
    `if [ -e ${shellQuote(flag)} ]; then case "$1:$GIT_INDEX_FILE" in ${hangs}) sleep 600 & ` +
    `echo $$ $PPID $! > ${shellQuote(`${marker}.new`)}; mv ${shellQuote(`${marker}.new`)} ${shellQuote(marker)}; wait;; ` +
    `esac; fi\nexec ${shellQuote(`${program}.real`)} "$@"\n`;
  writeFileSync(program, `#!/bin/sh\n${script}`, { mode: 0o755 });
  // A time later than any index has git read the file again.
  const turn = `echo built > feature.txt; touch -t 203001010000 secret.txt; touch ${shellQuote(flag)}`;
  return { repo, marker, flag, turn };
}

/** Kills the process group of every step the runs of `repo` record in flight. */
function killRecordedSteps(repo: FixtureRepo): void {
  let ids: string[];
  try {
    ids = readdirSync(fixtureRunsDir(repo));
  } catch {
    return;
  }
  for (const id of ids) {
    try {
      const pid = readRunState(repo, id).inFlight?.pid;
      if (pid != null) killGroupOf(pid);
    } catch {
      // No state yet, or one being written.
    }
  }
}

function killGroup(child: ChildProcess): void {
  killGroupOf(child.pid as number);
}

function killGroupOf(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone, or not the leader of a group.
  }
}

function pharnLoop(repo: FixtureRepo, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: repo.dir, env: repo.env, encoding: "utf8" });
}

function markerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-marker-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "started");
}

/** A process that runs until the test ends, for a pid that is alive. */
function sleeping(): ChildProcess & { pid: number } {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return child as ChildProcess & { pid: number };
}

function statePath(repo: FixtureRepo, id: string): string {
  return join(fixtureRunsDir(repo), id, "state.json");
}

/** Overwrites fields of a run's state, as a driver still running would have left it. */
function plant(repo: FixtureRepo, id: string, fields: Partial<Record<keyof RunState, unknown>>): void {
  writeRunState(repo, { ...readRunState(repo, id), ...fields } as RunState);
}

/**
 * The run's branch is one commit on the base whose tree is the last iteration's, recorded as its squash, and the
 * iterations are kept under the run's ref.
 */
function expectSquashed(repo: FixtureRepo, state: RunState): void {
  const tip = state.steps.at(-1)?.commit as string;
  expect(repo.git("rev-parse", state.branch).trim()).toBe(state.squash);
  expect(repo.git("rev-list", "--parents", "-n", "1", state.branch).trim()).toBe(`${state.squash} ${state.base}`);
  expect(repo.git("rev-parse", `${state.branch}^{tree}`)).toBe(repo.git("rev-parse", `${tip}^{tree}`));
  expect(repo.git("rev-parse", iterationsRef(state.id)).trim()).toBe(tip);
}

/** The trace with the agent command replaced, so runs with different scenario paths compare equal. */
/** `trace` with the agent command as AGENT and the check's command, which names the run's base, as CHECK. */
function withoutAgent(trace: string[], agent: string): string[] {
  return trace.map((line) => line.replace(agent, "AGENT").replace(/^check (\d+) .* -> /, "check $1 CHECK -> "));
}
