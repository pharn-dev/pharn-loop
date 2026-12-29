// The agent prompt fits on one screen (CONSTITUTION.md, rule 5): it states the goal, its criteria and the real limits. The
// acceptance criteria of CORE-681, with the byte budget of the templates. Raising the budget needs a measurement
// (AGENTS.md, rule 5).
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  buildPrompt,
  fixPrompt,
  MAX_CRITERIA,
  MAX_GATES,
  type PromptFacts,
  promptFor,
  RED_FIXES_BYTES,
  RED_OUTPUT_BYTES,
  type RedFiles,
  redResult,
  testPrompt,
  UNTESTABLE_LINE,
} from "../../src/driver/prompt.js";
import { MAX_AGENT_TIMEOUT_MS, MAX_QUESTION_CHARS, MAX_QUESTIONS } from "../../src/driver/state.js";
import { tailText } from "../../src/driver/tail.js";
import { ASK_LINE, expectedBuild, expectedHead, SANDBOX_LINE } from "../support/expected-prompt.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

/**
 * The most bytes of its own a template may hold: everything in a prompt but the text given from outside (the task, its
 * criteria, the commands, the coverage report's path, the red output and the fix objects). The largest template measured
 * 952 bytes with as many criteria and gate commands as a run takes (measurements/prompt-size.md), and 1,024 holds it.
 */
const BUDGET_BYTES = 1024;

const TASK = "T";
const CHECK = sampleState().checker.command;

/** A run whose red steps left nothing. */
const NOTHING: RedFiles = { outputTail: () => null, fixes: () => null };

/** What red steps left, by step number, cut as the store cuts it. */
function left(outputs: Record<number, string>, fixes: Record<number, { text: string; cut: boolean }> = {}): RedFiles {
  return {
    outputTail: (seq, max) => {
      const text = outputs[seq];
      return text === undefined ? null : tailText(Buffer.from(text), max);
    },
    fixes: (seq) => fixes[seq] ?? null,
  };
}

/**
 * The bytes of `prompt` that are the driver's own: all but the task, each of `commands` at every place the prompt names
 * it, and each of `texts` once. A text that is not in the prompt fails the test, so nothing is subtracted for nothing.
 * The check is named as npx runs it, and in a red line as it is: its text is subtracted from both, and `npx` counts.
 */
function ownBytes(prompt: string, commands: readonly string[], texts: readonly string[] = []): number {
  let given = Buffer.byteLength(TASK);
  for (const command of new Set(commands)) {
    const quoted = JSON.stringify(command);
    const places = prompt.split(quoted).length - 1;
    expect(places, quoted).toBeGreaterThan(0);
    given += places * Buffer.byteLength(quoted);
  }
  const check = JSON.stringify(CHECK).slice(1, -1);
  const checks = prompt.split(check).length - 1;
  expect(prompt).toContain(JSON.stringify(`npx ${CHECK}`));
  given += checks * Buffer.byteLength(check);
  for (const text of texts) {
    expect(prompt).toContain(text);
    given += Buffer.byteLength(text);
  }
  return Buffer.byteLength(prompt) - given;
}

/** The setup command of a run, which a red line of a fix prompt names. */
const SETUP = "npm ci";

/** As many gate commands as a run takes. */
const MOST_GATES = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);

/** The state of a fix turn with the longest of everything the limits line prints. */
function longest(overrides: Parameters<typeof sampleState>[0]) {
  return sampleState({
    task: TASK,
    phase: "fix",
    iteration: 100,
    cap: 100,
    agentTimeoutMs: MAX_AGENT_TIMEOUT_MS,
    gatePath: ["node_modules/.bin"],
    ...overrides,
  });
}

const FACTS: PromptFacts = {
  task: "add a rate limit to the login route",
  replies: true,
  criteria: [],
  gates: ["pnpm lint", "pnpm test:coverage"],
  path: [],
  check: "pharn-guard@0.16.0 check --base 0123 --format json --coverage coverage/lcov.info",
  iteration: 1,
  cap: 3,
  timeoutMs: 3_600_000,
  answers: null,
};

const RED = `The gate is red after iteration 1. These commands failed:\n- "pnpm lint" exited 1\n`;

describe("the templates", () => {
  test("the build template, whole", () => {
    expect(
      buildPrompt({
        ...FACTS,
        criteria: ["429 after five failed logins in a minute", "a log line for each"],
        path: ["node_modules/.bin"],
      }),
    ).toBe(`add a rate limit to the login route

Acceptance criteria:
- 429 after five failed logins in a minute
- a log line for each

The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:
- "pnpm lint"
- "pnpm test:coverage"
They run with "node_modules/.bin" first on the PATH.
Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.
When they pass it runs its check on the run's commits: "npx pharn-guard@0.16.0 check --base 0123 --format json --coverage coverage/lcov.info"

This is iteration 1 of 3: 2 left after it. The turn is killed after 1h0m0s.
If the task is too unclear to build, change no file and make your final message only {"questions":["..."]}, with 1 to 5 questions.
`);
  });

  test("the build template with a person's answers to the questions it asked, whole", () => {
    expect(
      buildPrompt({
        ...FACTS,
        criteria: ["a log line for each"],
        answers: { questions: ["Which route?", "Per user or per IP?"], text: "Only /login, per IP" },
      }),
    ).toBe(`add a rate limit to the login route

Questions:
- Which route?
- Per user or per IP?
Answers:
Only /login, per IP

Acceptance criteria:
- a log line for each

The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:
- "pnpm lint"
- "pnpm test:coverage"
Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.
When they pass it runs its check on the run's commits: "npx pharn-guard@0.16.0 check --base 0123 --format json --coverage coverage/lcov.info"

This is iteration 1 of 3: 2 left after it. The turn is killed after 1h0m0s.
`);
  });

  test("the build template of an agent whose replies the port does not read never says how to ask", () => {
    expect(buildPrompt({ ...FACTS, replies: false })).toBe(buildPrompt(FACTS).replace(`${ASK_LINE}\n`, ""));
    expect(buildPrompt({ ...FACTS, replies: false })).not.toContain("questions");
  });

  test("the fix template with the answers, whole: it never says how to ask", () => {
    expect(
      fixPrompt({ ...FACTS, iteration: 2, answers: { questions: ["Which route?"], text: "Only /login\nper IP" } }, RED),
    ).toBe(`add a rate limit to the login route

Questions:
- Which route?
Answers:
Only /login
per IP

The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:
- "pnpm lint"
- "pnpm test:coverage"
Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.
When they pass it runs its check on the run's commits: "npx pharn-guard@0.16.0 check --base 0123 --format json --coverage coverage/lcov.info"

This is iteration 2 of 3: 1 left after it. The turn is killed after 1h0m0s.

The gate is red after iteration 1. These commands failed:
- "pnpm lint" exited 1
`);
    expect(fixPrompt(FACTS, RED)).not.toContain("questions");
  });

  test("the fix template, whole", () => {
    expect(
      fixPrompt({ ...FACTS, criteria: ["429 after five failed logins in a minute"], iteration: 2 }, RED),
    ).toBe(`add a rate limit to the login route

Acceptance criteria:
- 429 after five failed logins in a minute

The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:
- "pnpm lint"
- "pnpm test:coverage"
Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.
When they pass it runs its check on the run's commits: "npx pharn-guard@0.16.0 check --base 0123 --format json --coverage coverage/lcov.info"

This is iteration 2 of 3: 1 left after it. The turn is killed after 1h0m0s.

The gate is red after iteration 1. These commands failed:
- "pnpm lint" exited 1
`);
  });

  test("a task without criteria has no criteria block, in either template", () => {
    for (const prompt of [buildPrompt(FACTS), fixPrompt(FACTS, RED)]) {
      expect(prompt).not.toContain("Acceptance criteria");
      expect(prompt.startsWith(`${FACTS.task}\n\nThe change is done when the gate passes.`)).toBe(true);
    }
  });

  // Only what a test can see: a numbered line, a word in capitals. That a template states a goal and not a hidden list of
  // steps is for its reader to judge.
  test("number no line and put no word in capitals", () => {
    const check = fixesState();
    const prompts = [
      buildPrompt({ ...FACTS, criteria: ["a log line for each"], path: ["node_modules/.bin"] }),
      fixPrompt(FACTS, RED),
      promptFor({ ...check, task: FACTS.task }, left({}, { 4: { text: `{"kind":"add-test"}\n`, cut: true } })),
    ];
    for (const prompt of prompts) {
      // JSON and PATH are names, not emphasis.
      const capitals = prompt.match(/\b[A-Z]{2,}\b/g) ?? [];
      expect(capitals.filter((word) => word !== "JSON" && word !== "PATH")).toEqual([]);
      expect(prompt).not.toMatch(/^\s*\d+[.)]/m);
    }
  });
});

/** The state of a fix turn after a red check that left fix objects. */
function fixesState() {
  const steps = [
    sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
    sampleStep({ seq: 4, kind: "check", iteration: 1, command: CHECK, exitCode: 1, fixes: "/f-4" }),
  ];
  return sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
}

describe("the byte budget of a template", () => {
  const criteria = Array.from({ length: MAX_CRITERIA }, (_, index) => `criterion ${index} holds`);
  const facts: PromptFacts = {
    task: TASK,
    replies: true,
    criteria,
    gates: MOST_GATES,
    path: ["node_modules/.bin"],
    check: CHECK,
    iteration: 100,
    cap: 100,
    timeoutMs: MAX_AGENT_TIMEOUT_MS,
    answers: null,
  };

  test("holds for the build template with as many gate commands as a run takes, and criteria", () => {
    const prompt = buildPrompt(facts);
    expect(prompt.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(MAX_GATES + criteria.length);
    expect(ownBytes(prompt, MOST_GATES, criteria)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  /** As many questions as a reply holds, each as long as it may be, and a person's answers to them. */
  const questions = Array.from({ length: MAX_QUESTIONS }, (_, index) => `${index}`.padEnd(MAX_QUESTION_CHARS, "q"));
  const answers = { questions, text: "the answers" };

  test("holds for the build template with the most questions and their answers next to the rest", () => {
    const prompt = buildPrompt({ ...facts, answers });
    expect(ownBytes(prompt, MOST_GATES, [...criteria, ...questions, answers.text])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("holds for the fix template with the same, and no red result", () => {
    expect(ownBytes(fixPrompt(facts, ""), MOST_GATES, criteria)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  // The largest prompt measured (measurements/prompt-size.md): criteria, and every gate command red with output under
  // it, so the red result's intro says so and each output ends its own line.
  test("holds for the fix template with criteria and every gate command red with output", () => {
    const steps = MOST_GATES.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: 255, output: `/o-${index + 3}` }),
    );
    const outputs = Object.fromEntries(steps.map((step) => [step.seq, "x\n"]));
    const red = redResult(longest({ gates: MOST_GATES, steps }), left(outputs));
    expect(red).toContain("; under each is the end of its output:\n");
    expect(red.split("\n").filter((line) => line === "x")).toHaveLength(MAX_GATES);
    const lines = MOST_GATES.map(() => "x");
    expect(ownBytes(fixPrompt(facts, red), MOST_GATES, [...criteria, ...lines])).toBeLessThanOrEqual(BUDGET_BYTES);
    // The same with the most questions a run takes, and their answers: the largest prompt of all.
    const given = [...criteria, ...lines, ...questions, answers.text];
    expect(ownBytes(fixPrompt({ ...facts, answers }, red), MOST_GATES, given)).toBeLessThanOrEqual(BUDGET_BYTES);
  });
});

describe("the agent prompt", () => {
  test("of a build turn names the gate commands the driver will run, in its order, and its check", () => {
    const state = sampleState({
      task: TASK,
      phase: "build",
      iteration: 1,
      gates: ["lint", `test "a b"`, "e2e\nsmoke"],
    });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(expectedBuild(state));
    expect(prompt).toContain(`\n- "lint"\n- "test \\"a b\\""\n- "e2e\\nsmoke"\n`);
    expect(prompt).toContain(`: ${JSON.stringify(`npx ${CHECK}`)}\n`);
    expect(prompt).not.toContain("PATH");
  });

  test("of a build turn states the run's acceptance criteria under the task as it is", () => {
    // The checklist stays in the task: the criteria under it are what the command line read from it (CORE-699).
    const task = "fix the login\n\n- [ ] 429 after five failures\n  - [x] a log line";
    const criteria = ["429 after five failures", "a log line"];
    const state = sampleState({ task, criteria, phase: "build", iteration: 1 });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(expectedBuild(state));
    expect(prompt.startsWith(`${task}\n\nAcceptance criteria:\n- 429 after five failures\n- a log line\n\n`)).toBe(
      true,
    );
  });

  test("of a fix turn states the run's acceptance criteria too", () => {
    const steps = [sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 1 })];
    const state = sampleState({ criteria: ["it holds"], phase: "fix", iteration: 2, steps });
    expect(promptFor(state, NOTHING)).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- "lint" exited 1\n`,
    );
  });

  test("of a build turn starts with the task, with nothing added to it", () => {
    const prompt = promptFor(sampleState({ task: TASK, phase: "build", iteration: 1 }), NOTHING);
    expect(prompt.slice(0, TASK.length)).toBe(TASK);
  });

  test("of a build turn starts with any task as it is, then a blank line", () => {
    // Text from outside is passed on as data (CONSTITUTION.md, rule 8): not quoted, escaped or cut.
    const task = `fix "the bug" in $HOME/a.ts\n\n- [ ] it holds\n{prompt_file}`;
    const prompt = promptFor(sampleState({ task, phase: "build", iteration: 1 }), NOTHING);
    expect(prompt.slice(0, task.length)).toBe(task);
    expect(prompt.slice(task.length, task.length + 2)).toBe("\n\n");
  });

  test("of a turn whose gate commands came from package.json names the directory the driver puts first on their PATH", () => {
    const state = sampleState({ phase: "build", iteration: 1, gatePath: ["node_modules/.bin"] });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(expectedBuild(state));
    expect(prompt).toContain(`\n- "test"\nThey run with "node_modules/.bin" first on the PATH.\n${SANDBOX_LINE}\n`);
  });

  // In the real runs of CORE-682 the agent ran the test command in its own sandbox, where it failed, and the driver's run
  // passed it (measurements/real-run-2026-12-14.md, CORE-853). The prompt does not let the agent take its own result for
  // the gate's: it says so, under the gate commands and their PATH, before the check.
  test.each([
    ["build", [], `- "test"`],
    ["build", ["node_modules/.bin"], `They run with "node_modules/.bin" first on the PATH.`],
    ["fix", [], `- "test"`],
    ["fix", ["node_modules/.bin"], `They run with "node_modules/.bin" first on the PATH.`],
  ])(
    "of a %s turn with PATH directories %j says a sandbox may fail a gate command the driver's run passes",
    (phase, gatePath, before) => {
      const steps = [sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "test", exitCode: 1 })];
      const state = sampleState({
        phase: phase as "build" | "fix",
        iteration: phase === "build" ? 1 : 2,
        gatePath,
        steps,
      });
      const lines = promptFor(state, NOTHING).split("\n");
      expect(lines.filter((line) => line === SANDBOX_LINE)).toHaveLength(1);
      const sandbox = lines.indexOf(SANDBOX_LINE);
      expect(lines[sandbox - 1]).toBe(before);
      expect(lines[sandbox + 1]).toBe(
        `When they pass it runs its check on the run's commits: ${JSON.stringify(`npx ${CHECK}`)}`,
      );
    },
  );

  test.each([
    [2, 3, "This is iteration 2 of 3: 1 left after it."],
    [3, 3, "This is iteration 3 of 3: 0 left after it."],
    [2, 10, "This is iteration 2 of 10: 8 left after it."],
  ])("of a fix turn shows the iteration and how many are left: %i of %i", (iteration, cap, line) => {
    const steps = [sampleStep({ seq: 3, kind: "gate", iteration: iteration - 1, exitCode: 1 })];
    expect(promptFor(sampleState({ phase: "fix", iteration, cap, steps }), NOTHING)).toContain(`\n${line} `);
  });

  test("states the time limit of the run's turns", () => {
    const state = sampleState({ phase: "build", iteration: 1, agentTimeoutMs: 90_000 });
    expect(promptFor(state, NOTHING)).toContain("The turn is killed after 1m30s.\n");
  });

  test("of a fix turn stays within the budget, with every gate command red at the cap", () => {
    const commands = ["lint", "typecheck", "test", "build", "e2e"];
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 2, command, exitCode: 255 }),
    );
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 3, gates: commands, steps }), NOTHING);
    for (const command of commands) expect(prompt).toContain(`- ${JSON.stringify(command)} exited 255\n`);
    expect(ownBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with as many gate commands as a run takes, all red", () => {
    // A command killed by a signal exits 128 and more; a command that could not start has no exit code.
    const steps = MOST_GATES.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: index === 0 ? null : 255 }),
    );
    const prompt = promptFor(longest({ gates: MOST_GATES, steps }), NOTHING);
    expect(prompt.split("\n").filter((line) => line.startsWith("- ") && line.includes(" exited "))).toHaveLength(
      MAX_GATES,
    );
    expect(ownBytes(prompt, MOST_GATES)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with every gate command killed at its time limit", () => {
    const steps = MOST_GATES.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: 143, timedOut: true }),
    );
    const prompt = promptFor(longest({ gates: MOST_GATES, steps }), NOTHING);
    expect(prompt).toContain(`- ${JSON.stringify("gate 0")} timed out\n`);
    expect(prompt.split("\n").filter((line) => line.startsWith("- ") && line.endsWith(" timed out"))).toHaveLength(
      MAX_GATES,
    );
    expect(ownBytes(prompt, MOST_GATES)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a round that left no coverage report names the report, within the budget", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 4, kind: "check", iteration: 1, command: CHECK, exitCode: null, coverageMissing: true }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n` +
        `- the coverage report "coverage/lcov.info" was not written\n`,
    );
    expect(ownBytes(prompt, state.gates, [`"coverage/lcov.info"`])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a report not written for the change names the report and lists the files, within the budget", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({
        seq: 4,
        kind: "check",
        iteration: 1,
        command: CHECK,
        exitCode: null,
        coverageStale: true,
        fixes: "/f-4",
      }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const fixes = `{"kind":"add-test","target":"src/a.ts:3-4","hint":"Run these lines from a test."}\n`;
    const prompt = promptFor(state, left({}, { 4: { text: fixes, cut: false } }));
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n` +
        `- the coverage report "coverage/lcov.info" has no record of lines the run added, or names a file otherwise than the commit does, so the check did not run\n` +
        `Its fixes, one JSON object per line:\n${fixes}`,
    );
    expect(ownBytes(prompt, state.gates, [`"coverage/lcov.info"`, fixes])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a red check names the check, and no green gate command", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 4, kind: "check", iteration: 1, command: CHECK, exitCode: 1 }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(CHECK)} exited 1\n`,
    );
    expect(ownBytes(prompt, state.gates)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn that left no change says so, and that the gate commands did not run", () => {
    const steps = [
      sampleStep({ seq: 1, kind: "entry", iteration: 0, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 2, kind: "check", iteration: 0, command: CHECK, exitCode: 0 }),
      sampleStep({ seq: 3, kind: "build", iteration: 1, command: "agent", exitCode: 0, tree: sampleState().baseTree }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1: the run's commits hold no change from the base, ` +
        "so the gate commands did not run.\n",
    );
    expect(ownBytes(prompt, state.gates)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn that left no change stays within the budget with as many gate commands as a run takes", () => {
    const empty = sampleStep({ seq: 40, kind: "fix", iteration: 99, command: "agent", tree: sampleState().baseTree });
    const prompt = promptFor(longest({ gates: MOST_GATES, steps: [empty] }), NOTHING);
    expect(prompt).toContain("so the gate commands did not run.\n");
    expect(ownBytes(prompt, MOST_GATES)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn that left files in a submodule names it, and says the gate commands did not run", () => {
    const steps = [
      sampleStep({ seq: 1, kind: "entry", iteration: 0, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 2, kind: "check", iteration: 0, command: CHECK, exitCode: 0 }),
      sampleStep({ seq: 3, kind: "build", iteration: 1, command: "agent", unrecordedSubmodules: ["lib"] }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1: the submodule "lib" holds files the run's commits ` +
        "do not record, so the gate commands did not run.\n",
    );
    expect(ownBytes(prompt, state.gates, ['"lib"'])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn whose only work is in submodules names them, not that the run's commits hold no change", () => {
    const paths = ["a", "b", "c", "d", "e", "f", "g"];
    const turn = sampleStep({
      seq: 40,
      kind: "fix",
      iteration: 99,
      command: "agent",
      tree: sampleState().baseTree,
      unrecordedSubmodules: paths,
    });
    const prompt = promptFor(longest({ gates: MOST_GATES, steps: [turn] }), NOTHING);
    expect(prompt).toContain(
      'The gate is red after iteration 99: the submodules "a", "b", "c", "d", "e", and 2 more hold files the run\'s ' +
        "commits do not record, so the gate commands did not run.\n",
    );
    expect(prompt).not.toContain("hold no change from the base");
    const named = paths.slice(0, 5).map((path) => JSON.stringify(path));
    expect(ownBytes(prompt, MOST_GATES, named)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn that left a submodule not checked out names it, and says what makes it green", () => {
    const steps = [
      sampleStep({
        seq: 3,
        kind: "build",
        iteration: 1,
        command: "agent",
        unrecordedSubmodules: [],
        notCheckedOut: ["lib"],
      }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1: the submodule "lib" is not checked out at the commit ` +
        "the run's commits record for it, so the gate commands did not run.\nA submodule that is not checked out stays red " +
        "until it is, or the change to it is undone.\n",
    );
    expect(ownBytes(prompt, state.gates, ['"lib"'])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a turn that left both kinds of submodule stays within the budget, with the most of everything", () => {
    const held = ["a", "b", "c", "d", "e", "f", "g"];
    const missing = ["m", "n", "o", "p", "q", "r", "s"];
    const turn = sampleStep({
      seq: 40,
      kind: "fix",
      iteration: 99,
      command: "agent",
      tree: sampleState().baseTree,
      unrecordedSubmodules: held,
      notCheckedOut: missing,
    });
    const criteria = Array.from({ length: MAX_CRITERIA }, (_, index) => `criterion ${index}`);
    const questions = Array.from({ length: MAX_QUESTIONS }, (_, index) => `question ${index}?`);
    const answers = { questions, text: "ANSWER" };
    const prompt = promptFor(longest({ gates: MOST_GATES, criteria, answers, steps: [turn] }), NOTHING);
    expect(prompt).toContain(
      'The gate is red after iteration 99: the submodules "a", "b", "c", "d", "e", and 2 more hold files the run\'s ' +
        'commits do not record, and the submodules "m", "n", "o", "p", "q", and 2 more are not checked out at the commits ' +
        "the run's commits record for them, so the gate commands did not run.\n",
    );
    const named = [...held.slice(0, 5), ...missing.slice(0, 5)].map((path) => JSON.stringify(path));
    const own = ownBytes(prompt, MOST_GATES, [...criteria, ...questions, answers.text, ...named]);
    expect(own).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a setup command that left the round red says what it left, and nothing of a green one", () => {
    const line = (result: Parameters<typeof sampleStep>[0]): string =>
      redResult(
        sampleState({
          phase: "fix",
          iteration: 2,
          setup: SETUP,
          steps: [sampleStep({ kind: "setup", iteration: 1, command: SETUP, ...result })],
        }),
        left({}),
      );
    const red = "The gate is red after iteration 1. These commands failed:\n";
    expect(line({ timedOut: true, exitCode: 143 })).toBe(`${red}- "npm ci" timed out\n`);
    expect(line({ exitCode: 1, changedFiles: ["a"] })).toBe(`${red}- "npm ci" exited 1\n`);
    expect(line({ changedFiles: ["a", "b"] })).toBe(
      `${red}- "npm ci": "a", "b" changed by the command, so not in the commit\n`,
    );
    expect(line({ changedFiles: [], notCheckedOut: ["lib"] })).toBe(
      `${red}- "npm ci": the submodule "lib" is not checked out at the commit the run's commits record for it\n`,
    );
    expect(line({ changedFiles: [], unrecordedSubmodules: ["a", "b"], notCheckedOut: ["lib"] })).toBe(
      `${red}- "npm ci": the submodules "a", "b" hold files the run's commits do not record, and the submodule "lib" is not checked out at the commit the run's commits record for it\n`,
    );
    expect(line({ changedFiles: [], unrecordedSubmodules: [], notCheckedOut: [] })).toBe(red);
  });

  test("of a fix turn names the red commands of a gate that ran after a turn with no submodule left unrecorded", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "build", iteration: 1, command: "agent", unrecordedSubmodules: [] }),
      sampleStep({ seq: 4, kind: "gate", iteration: 1, command: "lint", exitCode: 1 }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    expect(promptFor(state, NOTHING)).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- "lint" exited 1\n`,
    );
  });

  test("of a fix turn names the red commands of a round that ran, whatever tree the turn before it left", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "build", iteration: 1, command: "agent", exitCode: 0, tree: sampleState().baseTree }),
      sampleStep({ seq: 4, kind: "gate", iteration: 1, command: "lint", exitCode: 1 }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    expect(promptFor(state, NOTHING)).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- "lint" exited 1\n`,
    );
  });

  test("of a fix turn puts the end of each red command's output under it, and nothing under one that printed nothing", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "test", exitCode: 1, output: "/o-3" }),
      sampleStep({ seq: 4, kind: "gate", iteration: 1, command: "lint", exitCode: 2 }),
      sampleStep({ seq: 5, kind: "gate", iteration: 1, command: "e2e", exitCode: 143, timedOut: true, output: "/o-5" }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    expect(promptFor(state, left({ 3: "1 failed\n2 failed\n\n", 5: "waiting" }))).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed; under each is the end of its output:\n` +
        `- "test" exited 1\n1 failed\n2 failed\n- "lint" exited 2\n- "e2e" timed out\nwaiting\n`,
    );
  });

  test("of a fix turn holds red steps of the last round only: no green command, no earlier round, no entry step", () => {
    const steps = [
      sampleStep({ seq: 1, kind: "entry", iteration: 0, command: "entry-red", exitCode: 1, output: "/o-1" }),
      sampleStep({ seq: 2, kind: "build", iteration: 1, command: "agent", exitCode: 143, timedOut: true }),
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "round-1", exitCode: 1, output: "/o-3" }),
      sampleStep({ seq: 4, kind: "fix", iteration: 2, command: "agent", exitCode: 0 }),
      sampleStep({ seq: 5, kind: "gate", iteration: 2, command: "green", exitCode: 0 }),
      sampleStep({ seq: 6, kind: "gate", iteration: 2, command: "round-2", exitCode: 1, output: "/o-6" }),
    ];
    const files = left({ 1: "ENTRY", 3: "FIRST", 5: "GREEN", 6: "SECOND" });
    const state = sampleState({ task: TASK, phase: "fix", iteration: 3, steps });
    const prompt = promptFor(state, files);
    expect(prompt).toBe(
      `${expectedHead(state, 3)}\nThe gate is red after iteration 2. These commands failed; under each is the end of its output:\n` +
        `- "round-2" exited 1\nSECOND\n`,
    );
  });

  test.each([[1], [2], [MAX_GATES]])("shares the output limit equally between %i red commands", (count) => {
    const commands = Array.from({ length: count }, (_, index) => `gate ${index}`);
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 1, command, exitCode: 1, output: `/o-${index}` }),
    );
    // Each printed more than the whole limit, and ends with a line that names it.
    const outputs = Object.fromEntries(
      commands.map((_, index) => [index + 3, `${"x".repeat(60)}\n`.repeat(400) + `last line of ${index}\n`]),
    );
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, gates: commands, steps });
    const prompt = promptFor(state, left(outputs));
    const printed = prompt.split("\n").filter((line) => line.startsWith("x") || line.startsWith("last line of "));
    const bytes = Buffer.byteLength(printed.join("\n"));
    expect(bytes).toBeLessThanOrEqual(RED_OUTPUT_BYTES);
    // Close to the limit: each command loses at most one line to the cut.
    expect(bytes).toBeGreaterThan(RED_OUTPUT_BYTES - count * 70);
    for (const index of commands.keys()) expect(prompt).toContain(`last line of ${index}\n`);
    // The driver's own words stay within the budget next to them.
    expect(ownBytes(prompt, commands) - bytes).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("a command that printed nothing takes no share of the output limit", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "quiet", exitCode: 1 }),
      sampleStep({ seq: 4, kind: "gate", iteration: 1, command: "loud", exitCode: 1, output: "/o-4" }),
    ];
    const shares: number[] = [];
    const files: RedFiles = {
      ...NOTHING,
      outputTail: (_seq, max) => {
        shares.push(max);
        return "x";
      },
    };
    promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }), files);
    expect(shares).toEqual([RED_OUTPUT_BYTES]);
  });

  test("of a fix turn after a red check lists its fix objects, and says when the list is cut, within the budget", () => {
    const state = fixesState();
    const fixes = `{"kind":"add-test","hint":"Add tests."}\n{"kind":"restore-test","target":"a.js","hint":"Restore it."}\n`;
    const whole =
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(CHECK)} exited 1\n` +
      `Its fixes, one JSON object per line:\n${fixes}`;
    expect(promptFor(state, left({}, { 4: { text: fixes, cut: false } }))).toBe(whole);
    const cut = promptFor(state, left({}, { 4: { text: fixes, cut: true } }));
    expect(cut).toBe(`${whole}The list is cut.\n`);
    expect(ownBytes(cut, state.gates, [fixes])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn asks for at most the limit of fix objects", () => {
    const steps = [sampleStep({ seq: 4, kind: "check", iteration: 1, exitCode: 1, fixes: "/f-4" })];
    const asked: number[] = [];
    const files: RedFiles = {
      ...NOTHING,
      fixes: (seq, max) => {
        asked.push(seq, max);
        return null;
      },
    };
    promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }), files);
    expect(asked).toEqual([4, RED_FIXES_BYTES]);
  });
});

describe("the questions of an unclear task (CORE-791)", () => {
  const answers = { questions: ["Which route?", "Per user or per IP?"], text: "Only /login, per IP" };

  test("a build turn after the answers states them under the task, and no longer says how to ask: one round per run", () => {
    const state = sampleState({ task: TASK, phase: "build", iteration: 1, answers, criteria: ["a log line"] });
    expect(promptFor(state, NOTHING)).toBe(expectedBuild(state));
    expect(promptFor(state, NOTHING)).not.toContain(ASK_LINE);
  });

  test("a build turn of a run whose agent the port reads no reply from is not told how to ask", () => {
    const state = sampleState({ task: TASK, phase: "build", iteration: 1, replies: false });
    expect(promptFor(state, NOTHING)).toBe(expectedBuild(state));
    expect(promptFor(state, NOTHING)).not.toContain(ASK_LINE);
  });

  test("every fix turn after them states them too", () => {
    const steps = [sampleStep({ seq: 5, kind: "gate", iteration: 1, command: "lint", exitCode: 1 })];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, answers, steps });
    expect(promptFor(state, NOTHING)).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- "lint" exited 1\n`,
    );
  });

  test("the limits of a reply are the schema's: the prompt's 1 to 5 is the one the agent port takes", () => {
    const schema = JSON.parse(readFileSync(new URL("../../schema/pharn-loop-reply.v1.json", import.meta.url), "utf8"));
    expect(schema.properties.questions.minItems).toBe(1);
    expect(schema.properties.questions.maxItems).toBe(MAX_QUESTIONS);
    expect(schema.properties.questions.items.maxLength).toBe(MAX_QUESTION_CHARS);
    expect(buildPrompt(FACTS)).toContain(`with 1 to ${MAX_QUESTIONS} questions.\n`);
  });
});

describe("the test turn's template (CORE-795)", () => {
  const criteria = Array.from({ length: MAX_CRITERIA }, (_, index) => `criterion ${index} holds`);
  const facts: PromptFacts = {
    task: TASK,
    replies: true,
    criteria,
    gates: MOST_GATES,
    path: ["node_modules/.bin"],
    check: CHECK,
    iteration: 0,
    cap: 100,
    timeoutMs: MAX_AGENT_TIMEOUT_MS,
    answers: null,
  };
  const command = "pnpm test:coverage";

  test("holds the task, its criteria and the test command, within the budget", () => {
    const prompt = testPrompt(facts, command);
    const given = [TASK, JSON.stringify(command), ...criteria].reduce((sum, text) => {
      expect(prompt).toContain(text);
      return sum + Buffer.byteLength(text);
    }, 0);
    expect(Buffer.byteLength(prompt) - given).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("asks for the tests and nothing else, and says what must fail; it lists no step", () => {
    const prompt = testPrompt({ ...facts, criteria: ["slug lower-cases"], path: [] }, command);
    expect(prompt).toBe(
      `${TASK}\n\nAcceptance criteria:\n- slug lower-cases\n\n` +
        "Write the tests for this task, and nothing else: the code it asks for is written in the next turn. " +
        "Change test files only: *.test.* or *.spec.* in JavaScript or TypeScript, test_*.py, *_test.py, *_test.go, or files under a directory named test, tests or __tests__.\n" +
        `After this turn the driver commits the work tree and runs ${JSON.stringify(command)}. ` +
        "At least one of your tests must fail there, on an assertion or because the code it tests does not exist yet. " +
        "A test file that does not load is not a failing test.\n" +
        "The turn is killed after 596h31m24s.\n" +
        `${UNTESTABLE_LINE}\n`,
    );
    // No numbered or bulleted steps beyond the criteria.
    expect(prompt.split("\n").filter((line) => /^(\d+\.|- |\* )/.test(line))).toEqual(["- slug lower-cases"]);
  });

  test("says how to answer untestable only to an agent whose reply the port reads", () => {
    expect(testPrompt({ ...facts, replies: false }, command)).not.toContain("untestable");
  });

  test("is the prompt of a run in its test phase, with the PATH of the gate commands", () => {
    const state = sampleState({
      task: TASK,
      phase: "test",
      iteration: 0,
      gates: ["lint", "test"],
      gatePath: ["node_modules/.bin"],
      testFirst: { mode: "auto", command: 1, entryTests: 3, result: null },
    });
    const prompt = promptFor(state, NOTHING);
    expect(prompt).toContain('runs "test", with "node_modules/.bin" first on the PATH.');
    expect(prompt).not.toContain('"lint"');
  });
});
