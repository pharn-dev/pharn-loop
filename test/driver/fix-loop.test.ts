// The fix loop: a fix turn gets only what was red in the round before it, and the loop stops green, at the cap, when only
// a person can go on, or at the second agent timeout. The acceptance criteria of PL1.6 (CORE-680), with the stub agent,
// real gate commands and a fake pharn-guard whose report each test writes.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import { iterationsRef } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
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
import { expectedBuild, expectedHead } from "../support/expected-prompt.js";
import { type FakePharnGuardScenario, fakePharnGuard } from "../support/fake-pharn-guard.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Remove the bug from code.txt";
const BUG = { write: "code.txt", content: "bug\n" };
/** Free of the bug, and not the base's code.txt: a turn that leaves the base's tree is red before the gate (E12). */
const FIXED = { write: "code.txt", content: "fixed\n" };
/** Red while code.txt holds a bug, and then it says so. */
const RED_GATE = "! grep -q bug code.txt || { echo RED-MARKER; echo RED-ERR >&2; exit 1; }";
const GREEN_GATE = "echo GREEN-MARKER";

interface Ran {
  repo: FixtureRepo;
  id: string;
  code: number;
  state: RunState;
  sessions: number;
  /** The prompts of the run's agent turns, in order. */
  prompts: string[];
}

function newRepo(): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

function newScenario(scenario: Scenario): string {
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  return stub.path;
}

function promptsOf(repo: FixtureRepo, state: RunState): string[] {
  const dir = join(fixtureRunsDir(repo), state.id);
  return state.steps
    .filter((step) => step.kind === "build" || step.kind === "fix")
    .map((step) => readFileSync(join(dir, `prompt-${step.seq}.txt`), "utf8"));
}

/** Runs TASK from the command line, with a gate command that writes the coverage report after `gates`. */
async function runTask(
  scenario: Scenario,
  {
    gates = [RED_GATE],
    args = [],
    check = {},
  }: { gates?: string[]; args?: string[]; check?: FakePharnGuardScenario } = {},
): Promise<Ran> {
  const repo = newRepo();
  const stub = newScenario(scenario);
  const fake = fakePharnGuard(check);
  onTestFinished(fake.cleanup);
  const commands = [...gates, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
  const argv = ["run", TASK, "--agent-command", stubAgentCommand(stub), ...commands, ...args];
  const { code, stdout } = await runCli(argv, repo, repo.env, fake.argv);
  const id = printedRunId(stdout);
  const state = readRunState(repo, id);
  return { repo, id, code, state, sessions: turnsPlayed(stub), prompts: promptsOf(repo, state) };
}

function commitsOn(ran: Ran): string[] {
  return ran.repo.git("log", "--format=%s", `${ran.state.base}..${ran.state.branch}`).trim().split("\n");
}

describe("the loop", () => {
  test("an agent that fixes on its second turn ends the run green after two iterations", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] });
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    expect(ran.state.iteration).toBe(2);
    expect(ran.sessions).toBe(2);
    expect(ran.state.squash).not.toBeNull();
  });

  test.each([
    ["--max-iter 1", ["--max-iter", "1"], 1],
    ["--max-iter 2", ["--max-iter", "2"], 2],
    ["the default", [], 3],
  ])("an agent that never fixes stops at the cap, %s, with its branch kept unsquashed", async (_name, args, cap) => {
    const ran = await runTask({ steps: [BUG] }, { args });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.state.stop).toMatchObject({ stop: "cap", cause: "iteration-cap" });
    expect(ran.state.stop?.step).toContain(`gate (iteration ${cap})`);
    // At the edge: the turn after the cap never starts.
    expect(ran.sessions).toBe(cap);
    expect(ran.state.squash).toBeNull();
    expect(commitsOn(ran)).toEqual(
      Array.from(
        { length: cap },
        (_, index) => `pharn-loop: iteration ${index + 1} (${index === 0 ? "build" : "fix"})`,
      ).reverse(),
    );
    expect(ran.repo.git("for-each-ref", iterationsRef(ran.id))).toBe("");
    const status = await runCli(["status"], ran.repo);
    expect(status.stdout).toContain(`iteration: ${cap} of ${cap}\n`);
    expect(status.stdout).toContain("stop: cap (iteration-cap): ");
  });
});

describe("turns that do nothing, when a clean filter writes a file at the driver's commit (CORE-1613)", () => {
  test.each([
    ["the same file each time", "cat; echo planted > planted.txt"],
    ["another line each time", "cat; echo line >> log.txt"],
  ])(
    "stop at the cap, and no commit holds it: %s",
    async (_name, clean) => {
      const repo = driverRepo({ "code.txt": "ok\n", "nb.t": "cell\n", ".gitattributes": "*.t filter=x\n" });
      onTestFinished(repo.cleanup);
      repo.git("config", "filter.x.clean", clean);
      // The turn gives the file another time, so that git reads it again whichever second it was checked out in.
      const agent = `${stubAgentCommand(newScenario({ steps: [] }))} && touch -t 202001010000 nb.t`;
      const argv = ["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE, "--max-iter", "3"];
      const { code, stdout } = await runCli(argv, repo);
      const state = readRunState(repo, printedRunId(stdout));

      expect(code).toBe(EXIT_STOPPED);
      expect(state.stop).toEqual({
        stop: "cap",
        cause: "iteration-cap",
        step: "fix (iteration 3): the run's commits hold no change from the base",
      });
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("");
      // Three turns, each with a commit that waits for the next second of the clock: about 11 s on a laptop.
    },
    60_000,
  );
});

describe("the input of a fix turn", () => {
  test("holds the red command and the end of its output, and nothing of a green one", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, { gates: [GREEN_GATE, RED_GATE] });
    expect(ran.state).toMatchObject({ task: TASK, gates: [GREEN_GATE, RED_GATE, WRITES_COVERAGE], cap: 3 });
    expect(ran.prompts[0]).toBe(expectedBuild(ran.state));
    expect(ran.prompts[1]).toBe(
      `${expectedHead(ran.state, 2)}\nThe gate is red after iteration 1. These commands failed; under each is the end of its output:\n` +
        `- ${JSON.stringify(RED_GATE)} exited 1\nRED-MARKER\nRED-ERR\n`,
    );
  });

  test("no file of the run holds what a green command printed, and what a red one printed is the user's alone", async () => {
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, { gates: [GREEN_GATE, RED_GATE] });
    const dir = join(fixtureRunsDir(ran.repo), ran.id);
    const red = ran.state.steps.find((step) => step.output !== null);
    expect(red).toMatchObject({ kind: "gate", iteration: 1, command: RED_GATE });
    expect(ran.state.steps.filter((step) => step.output !== null)).toHaveLength(1);
    expect(readFileSync(red?.output as string, "utf8")).toBe("RED-MARKER\nRED-ERR\n");
    expect(statSync(red?.output as string).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((name) => name.startsWith("output-"))).toHaveLength(1);
    // The state, the log and every prompt name the green command, so its marker is looked for as printed: a line of its
    // own.
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toMatch(/^GREEN-MARKER$/m);
  });

  test("bounds the output of a command that prints a lot, and keeps its end", async () => {
    const loud =
      "! grep -q bug code.txt || { i=0; while [ $i -lt 20000 ]; do echo row $i; i=$((i+1)); done; echo THE-END; exit 1; }";
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, { gates: [loud] });
    const [, output = ""] = (ran.prompts[1] ?? "").split(" exited 1\n");
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(output)).toBeGreaterThan(8000);
    expect(output.endsWith("row 19999\nTHE-END\n")).toBe(true);
    expect(output).toMatch(/^row \d+\n/);
  });

  test("shares the limit between two red commands, each with its own end", async () => {
    const loud = (name: string) =>
      `! grep -q bug code.txt || { i=0; while [ $i -lt 3000 ]; do echo ${name} $i; i=$((i+1)); done; exit 1; }`;
    const ran = await runTask({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, { gates: [loud("aa"), loud("bb")] });
    const lines = (ran.prompts[1] ?? "").split("\n");
    for (const name of ["aa", "bb"]) {
      const own = lines.filter((line) => line.startsWith(`${name} `));
      expect(own.at(-1)).toBe(`${name} 2999`);
      expect(Buffer.byteLength(own.join("\n"))).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(own.join("\n"))).toBeGreaterThan(4000);
    }
  });

  test("holds nothing of an earlier round", async () => {
    const gate = "! grep -q BUG code.txt || { cat code.txt; exit 1; }";
    const ran = await runTask(
      {
        turns: [
          { steps: [{ write: "code.txt", content: "FIRST-BUG\n" }] },
          { steps: [{ write: "code.txt", content: "SECOND-BUG\n" }] },
          { steps: [FIXED] },
        ],
      },
      { gates: [gate] },
    );
    expect(ran.state.stop?.stop).toBe("green");
    expect(ran.prompts[1]).toContain("FIRST-BUG");
    expect(ran.prompts[2]).toContain("SECOND-BUG");
    expect(ran.prompts[2]).not.toContain("FIRST-BUG");
  });

  test("after a red check holds the fixes of what made it fail, and not those of a warning", async () => {
    const add = { kind: "add-test", hint: "Add tests that run the changed lines." };
    const messages = [
      { level: "warn", code: "W", text: "w", fix: { kind: "request-review", hint: "Ask for a review." } },
      { level: "error", code: "E", text: "e", fix: add },
    ];
    const ran = await runTask({ steps: [FIXED] }, { check: { exits: [0, 1, 0], reports: [{}, { messages }, {}] } });
    expect(ran.state.stop?.stop).toBe("green");
    expect(ran.sessions).toBe(2);
    expect(ran.prompts[1]).toBe(
      `${expectedHead(ran.state, 2)}\nThe gate is red after iteration 1. These commands failed:\n` +
        `- ${JSON.stringify(ran.state.checker.command)} exited 1\n` +
        `Its fixes, one JSON object per line:\n${JSON.stringify(add)}\n`,
    );
  });

  test("after a change below the coverage threshold names the lines no test ran", async () => {
    const add = { kind: "add-test", hint: "Add tests that run the changed lines listed in the report." };
    const below = {
      messages: [{ level: "error", code: "DIFF_COVERAGE_BELOW_THRESHOLD", text: "e", fix: add }],
      diffCoverage: { files: [{ path: "src/a.js", uncoveredLines: [3, 7, 8, 9] }] },
    };
    const ran = await runTask({ steps: [FIXED] }, { check: { exits: [0, 1, 0], reports: [{}, below, {}] } });
    expect(ran.prompts[1]).toContain(
      `per line:\n{"kind":"add-test","target":"src/a.js:3,7-9","hint":${JSON.stringify(add.hint)}}\n`,
    );
  });

  test("says when the fixes of a red check do not all fit", async () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({
      level: "error",
      fix: { kind: "add-test", hint: `Add test ${index}. ${"x".repeat(80)}` },
    }));
    const ran = await runTask({ steps: [FIXED] }, { check: { exits: [0, 1, 0], reports: [{}, { messages }, {}] } });
    const [, listed = ""] = (ran.prompts[1] ?? "").split("per line:\n");
    expect(listed.endsWith("}\nThe list is cut.\n")).toBe(true);
    const fixes = listed.slice(0, -"The list is cut.\n".length);
    expect(Buffer.byteLength(fixes)).toBeLessThanOrEqual(4096);
    for (const line of fixes.trim().split("\n")) expect(JSON.parse(line)).toMatchObject({ kind: "add-test" });
  });
});

describe("a fix that only a person can make", () => {
  const asks = (...kinds: string[]) => ({
    messages: kinds.map((kind) => ({ level: "error", code: "E", text: "e", fix: { kind, hint: `${kind}.` } })),
  });

  test.each([
    ["request-review", ["request-review"], [], "review-requested"],
    ["request-review at the cap", ["request-review"], ["--max-iter", "1"], "review-requested"],
    ["split-pr", ["add-test", "split-pr"], [], "split-requested"],
    ["both", ["split-pr", "request-review"], [], "review-requested"],
  ])("%s ends the run needs-person, with no fix turn, and status shows it", async (_name, kinds, args, cause) => {
    const check = { exits: [0, 1], reports: [{}, asks(...kinds)] };
    const ran = await runTask({ steps: [FIXED] }, { args, check });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.sessions).toBe(1);
    const step = `check (iteration 1): ${JSON.stringify(ran.state.checker.command)} exited 1`;
    expect(ran.state.stop).toEqual({ stop: "needs-person", cause, step });
    expect(ran.state.squash).toBeNull();
    expect(commitsOn(ran)).toEqual(["pharn-loop: iteration 1 (build)"]);
    const status = await runCli(["status", ran.id], ran.repo);
    expect(status.stdout).toContain(`stop: needs-person (${cause}): ${step}\n`);
    expect(status.stdout).toContain(`check report: ${ran.state.steps.at(-1)?.report}\n`);
    // A resume does not try again.
    await runCli(["resume", ran.id], ran.repo);
    expect(readRunState(ran.repo, ran.id)).toEqual(ran.state);
  });

  test("on the base the check is red as before: no agent turn made it", async () => {
    const ran = await runTask({ steps: [FIXED] }, { check: { exits: [1], reports: [asks("request-review")] } });
    expect(ran.state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "base-red" });
    expect(ran.sessions).toBe(0);
  });
});

describe("an agent turn killed at its time limit", () => {
  function marker(): string {
    const path = join(tmpdir(), `pharn-loop-fix-loop-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(path, { force: true }));
    return path;
  }

  async function runHanging(scenario: Scenario) {
    const repo = newRepo();
    const stub = newScenario(scenario);
    const run = fixtureRun(repo, {
      task: TASK,
      agent: stubAgentCommand(stub),
      agentTimeoutMs: 1_500,
      gates: [RED_GATE],
    });
    const state = await startRun(run, fixturePorts(repo));
    return { repo, state, sessions: turnsPlayed(stub), prompts: promptsOf(repo, state) };
  }

  test("the first is judged by the gate, and the next turn can fix what it left", async () => {
    const hang = marker();
    const ran = await runHanging({ turns: [{ steps: [BUG, { hang }] }, { steps: [FIXED] }] });
    expect(existsSync(hang)).toBe(true);
    expect(ran.state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 2)" });
    expect(ran.state.steps.filter((step) => step.timedOut)).toMatchObject([{ kind: "build", iteration: 1 }]);
    // The turn is committed as it was left, and the fix turn is told what is red, not that the turn was killed.
    // RED_GATE's text holds the marker too, and every prompt lists it: the red line and the output under it say red.
    expect(ran.prompts[1]).toContain(`- ${JSON.stringify(RED_GATE)} exited 1\nRED-MARKER\n`);
    expect(ran.prompts[1]).not.toContain("timed out");
  });

  test("the second stops the run terminal, and what it left is committed", async () => {
    const ran = await runHanging({ steps: [BUG, { hang: marker() }] });
    expect(ran.state.stop).toEqual({ stop: "terminal", cause: "agent-timeout", step: "fix (iteration 2)" });
    expect(ran.sessions).toBe(2);
    expect(ran.state.squash).toBeNull();
    expect(ran.repo.git("show", `${ran.state.branch}:code.txt`)).toBe("bug\n");
  });
});
