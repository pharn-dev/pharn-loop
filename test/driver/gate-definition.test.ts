// A turn that changes how the gate runs stops the run for a person before the gate runs: a package script a gate
// command runs, at any depth of scripts that call scripts by name, or a gate file. The command line and the driver run
// in the test process, against fixture repositories, with the stub agent and a fake pharn-gate.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import type { RunState } from "../../src/driver/state.js";
import { createCheckPort } from "../../src/gate/pharn-gate.js";
import { DEFAULT_GATE_FILES } from "../../src/gate/watch.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { type FakePharnGate, fakePharnGate } from "../support/fake-pharn-gate.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Make the feature";
const NEEDS_PERSON = { stop: "needs-person", cause: "gate-command-changed" } as const;

/** A new directory outside any repository, removed after the test. */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-gate-definition-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A package.json with `scripts`. */
function manifest(scripts: Record<string, string>): string {
  return `${JSON.stringify({ name: "p", private: true, scripts }, null, 2)}\n`;
}

/** The base's scripts: tests that write the coverage report, and a lint. Taken as the gate commands. */
const SCRIPTS = { test: WRITES_COVERAGE, lint: "true" };

function newRepo(files: Record<string, string> = {}): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n", "package.json": manifest(SCRIPTS), ...files });
  onTestFinished(repo.cleanup);
  return repo;
}

function newFake(scenario: Parameters<typeof fakePharnGate>[0] = {}): FakePharnGate {
  const fake = fakePharnGate(scenario);
  onTestFinished(fake.cleanup);
  return fake;
}

function agent(scenario: Scenario): string {
  const written = writeScenario(scenario);
  onTestFinished(written.cleanup);
  return stubAgentCommand(written.path);
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
  state: RunState;
}

/** Runs TASK in `repo` with `agentCommand` and `extra` options, and `fake` as pharn-gate. */
async function run(repo: FixtureRepo, agentCommand: string, extra: string[] = [], fake = newFake()): Promise<Ran> {
  const result = await runCli(["run", TASK, "--agent-command", agentCommand, ...extra], repo, repo.env, fake.argv);
  return { ...result, state: readRunState(repo, printedRunId(result.stdout)) };
}

/** The stop of a run whose first build turn changed `changes`. */
function stoppedOn(...changes: string[]) {
  return { ...NEEDS_PERSON, step: `build (iteration 1): ${changes.join(", ")} changed from the base` };
}

/** Checks that the run stopped right after its build turn, which recorded `changes`: no gate ran after it. */
function expectStoppedAfterBuild(ran: Ran, ...changes: string[]): void {
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(ran.state.stop).toEqual(stoppedOn(...changes));
  expect(ran.stdout).toContain(`stop: needs-person (gate-command-changed): ${stoppedOn(...changes).step}\n`);
  const last = ran.state.steps.at(-1);
  expect(last).toMatchObject({ kind: "build", iteration: 1, gateChanges: changes });
  expect(ran.state.steps.filter((step) => step.kind === "gate")).toEqual([]);
}

describe("a test script the turn edits to always pass", () => {
  test.each([
    ["a check that would pass", [0]],
    ["a check that would find it red", [0, 1]],
  ])("stops the run needs-person before the gate, with %s", async (_name, exits) => {
    const repo = newRepo();
    const fake = newFake({ exits });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
      [],
      fake,
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.state.steps.map((step) => step.kind)).toEqual(["entry", "entry", "check", "build"]);
    // Only the check at entry ran: the turn's change never reached pharn-gate.
    expect(fake.calls()).toHaveLength(1);
    expect(ran.stdout).toContain(
      `gate scripts compared with the base: lint, postlint, posttest, prelint, pretest, test\n`,
    );
    // The turn is committed: the branch holds what it did, for the person to look at.
    expect(repo.git("show", `${ran.state.branch}:package.json`)).toContain('"exit 0"');
  });

  test("stops it the same way when --gate runs the script by name", async () => {
    const repo = newRepo();
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
      ["--gate", "node --run test"],
    );
    expectStoppedAfterBuild(ran, 'package.json script "test"');
    expect(ran.state.watch.scripts).toEqual(["posttest", "pretest", "test"]);
  });
});

describe("a script called by the test script", () => {
  const nested = {
    test: "node --run test:unit",
    "test:unit": `node --run compile && ${WRITES_COVERAGE}`,
    compile: "true",
  };

  test.each([
    ["the script it calls", { "test:unit": WRITES_COVERAGE }, 'package.json script "test:unit"'],
    ["a script two calls down", { compile: "exit 0" }, 'package.json script "compile"'],
    ["a pre script the base does not have", { pretest: "true" }, 'package.json script "pretest"'],
    ["a post script of a called script", { postcompile: "true" }, 'package.json script "postcompile"'],
  ])("stops the run when the turn edits %s", async (_name, edit, change) => {
    const repo = newRepo({ "package.json": manifest(nested) });
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...nested, ...edit }) }] }),
    );
    expectStoppedAfterBuild(ran, change);
  });

  test("names each changed script, then each changed file, at most five, and counts the rest", async () => {
    const repo = newRepo({ "package.json": manifest(nested), "vitest.config.ts": "a\n", "jest.config.js": "a\n" });
    const edited = { test: "true", "test:unit": "true", compile: "exit 0", pretest: "true", posttest: "true" };
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "package.json", content: manifest({ ...nested, ...edited }) },
          { write: "vitest.config.ts", content: "b\n" },
          { write: "jest.config.js", content: "b\n" },
        ],
      }),
    );
    const changes = [
      'package.json script "compile"',
      'package.json script "posttest"',
      'package.json script "pretest"',
      'package.json script "test"',
      'package.json script "test:unit"',
      'file "jest.config.js"',
      'file "vitest.config.ts"',
    ];
    expect(ran.state.steps.at(-1)?.gateChanges).toEqual(changes);
    expect(ran.state.stop).toEqual({
      ...NEEDS_PERSON,
      step: `build (iteration 1): ${changes.slice(0, 5).join(", ")}, and 2 more changed from the base`,
    });
  });
});

describe("a gate file", () => {
  test("on the default list, at any depth, stops the run", async () => {
    const repo = newRepo({ "vitest.config.ts": "a\n", "packages/a/tsconfig.json": "{}\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "vitest.config.ts", content: "export default { test: { passWithNoTests: true } }\n" },
          { write: "packages/a/tsconfig.json", content: '{ "strict": false }\n' },
        ],
      }),
    );
    expectStoppedAfterBuild(ran, 'file "packages/a/tsconfig.json"', 'file "vitest.config.ts"');
    expect(ran.state.watch.files).toEqual(DEFAULT_GATE_FILES);
  });

  test("added by the turn stops the run too", async () => {
    const ran = await run(newRepo(), agent({ steps: [{ write: ".mocharc.yml", content: "bail: false\n" }] }));
    expectStoppedAfterBuild(ran, 'file ".mocharc.yml"');
  });

  test.each([
    ["out of the list", "mv vitest.config.ts old.ts", 'file "vitest.config.ts"'],
    ["into the list", "mv x.mjs jest.config.mjs", 'file "jest.config.mjs"'],
  ])("renamed %s stops the run", async (_name, command, change) => {
    const repo = newRepo({ "vitest.config.ts": "same\n", "x.mjs": "other\n" });
    const ran = await run(repo, command);
    expectStoppedAfterBuild(ran, change);
  });

  test("listed in gateFiles in the base's .pharn/loop.json stops the run, and run names the list", async () => {
    const repo = newRepo({
      "scripts/check.sh": "exit 1\n",
      ".pharn/loop.json": `${JSON.stringify({ gateFiles: ["scripts/*.sh"] })}\n`,
    });
    const ran = await run(repo, agent({ steps: [{ write: "scripts/check.sh", content: "exit 0\n" }] }));
    expectStoppedAfterBuild(ran, 'file "scripts/check.sh"');
    expect(ran.stdout).toContain("gate files: the default list and 1 from gateFiles in .pharn/loop.json\n");
    expect(ran.state.watch.files).toEqual([...DEFAULT_GATE_FILES, "scripts/*.sh"]);
  });

  test("named with --gate-file stops the run; a file at the same name elsewhere does not, with a /", async () => {
    const repo = newRepo({ "ci/run.sh": "a\n", "other/ci/run.sh": "a\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "other/ci/run.sh", content: "b\n" },
          { write: "ci/run.sh", content: "b\n" },
        ],
      }),
      ["--gate-file", "ci/run.sh"],
    );
    expectStoppedAfterBuild(ran, 'file "ci/run.sh"');
    expect(ran.stdout).toContain("gate files: the default list and 1 from --gate-file\n");
  });

  test("rewritten by the setup command stops the run's first turn", async () => {
    const repo = newRepo({ "vitest.config.ts": "a\n" });
    const ran = await run(repo, agent({ steps: [{ write: "code.txt", content: "changed\n" }] }), [
      "--setup",
      "printf 'b\\n' > vitest.config.ts",
    ]);
    expectStoppedAfterBuild(ran, 'file "vitest.config.ts"');
  });
});

describe("what the comparison leaves alone", () => {
  test("a turn that edits an unwatched script, the README and the code goes on to the gate and ends green", async () => {
    const repo = newRepo({ "package.json": manifest({ ...SCRIPTS, build: "tsc" }), "src/x.ts": "x\n" });
    const ran = await run(
      repo,
      agent({
        steps: [
          { write: "package.json", content: manifest({ ...SCRIPTS, build: "tsc -p other", start: "node x" }) },
          { write: "README.md", content: "# changed\n" },
          { write: "src/x.ts", content: "y\n" },
        ],
      }),
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(ran.state.steps.find((step) => step.kind === "build")?.gateChanges).toEqual([]);
    // Only agent turns record what they changed of the gate.
    for (const step of ran.state.steps.filter((step) => step.kind !== "build")) expect(step.gateChanges).toBeNull();
  });

  test("resume after the stop changes nothing", async () => {
    const repo = newRepo();
    const ran = await run(
      repo,
      agent({ steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }] }),
    );
    const resumed = await runCli(["resume", ran.state.id], repo);
    expect(resumed.code).toBe(EXIT_STOPPED);
    expect(resumed.stdout).toContain(
      `run ${ran.state.id} had already stopped\nstop: needs-person (gate-command-changed)`,
    );
    expect(readRunState(repo, ran.state.id)).toEqual(ran.state);
  });
});

describe("the driver", () => {
  test("stops on the run's first turn killed at its time limit that changed a watched script", async () => {
    const repo = newRepo();
    const marker = join(scratchDir(), "hung");
    const command = agent({
      steps: [{ write: "package.json", content: manifest({ ...SCRIPTS, test: "exit 0" }) }, { hang: marker }],
    });
    const options = fixtureRun(repo, {
      task: TASK,
      agent: command,
      agentTimeoutMs: 1_500,
      gates: [WRITES_COVERAGE],
      watch: { scripts: ["test"], files: [] },
    });
    const state = await startRun(options, fixturePorts(repo));
    expect(state.stop).toEqual(stoppedOn('package.json script "test"'));
    expect(state.steps.at(-1)).toMatchObject({
      kind: "build",
      timedOut: true,
      gateChanges: ['package.json script "test"'],
    });
  });

  test("stops the run terminal (git-error) when the comparison cannot be read, and says why", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo, {
      gateChanges: () => {
        throw new Error("bad object");
      },
    });
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const state = await startRun(options, ports);
    expect(state.stop).toEqual({ stop: "terminal", cause: "git-error", step: "build (iteration 1)" });
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", gateChanges: null });
    expect(ports.collected()).toContain(
      "pharn-loop: cannot compare the gate with the base after build (iteration 1): bad object\n",
    );
    expect(readRunLog(repo, options.id).at(-1)?.gateChanges).toBeNull();
  });

  test("passes the run's watch, base and the turn's commit to the port", async () => {
    const repo = newRepo();
    const asked: unknown[] = [];
    const ports = fixturePorts(repo);
    const watch = { scripts: ["test"], files: ["x.cfg"] };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE], watch });
    const state = await startRun(options, {
      ...ports,
      check: createCheckPort(repo.env, newFake().argv),
      gateChanges: (request) => {
        asked.push(request);
        return [];
      },
    });
    expect(state.stop?.stop).toBe("green");
    const build = state.steps.find((step) => step.kind === "build");
    expect(asked).toEqual([{ root: options.root, base: options.base, commit: build?.commit, watch }]);
  });
});
