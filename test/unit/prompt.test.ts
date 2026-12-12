// The agent prompt fits on one screen (CONSTITUTION.md, rule 5). This test holds its byte budget: the text the driver
// adds around the task and the red commands. Raising the budget needs a measurement (AGENTS.md, rule 5).
import { describe, expect, test } from "vitest";
import { MAX_GATES, promptFor, RED_FIXES_BYTES, RED_OUTPUT_BYTES, type RedFiles } from "../../src/driver/prompt.js";
import { tailText } from "../../src/driver/tail.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

/** Bytes the driver may add to a prompt, besides the task and the red commands' own text. */
const BUDGET_BYTES = 512;

const TASK = "T";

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

/** The bytes of `prompt` that are not the task or one of `commands`. */
function addedBytes(prompt: string, commands: readonly string[]): number {
  const given = [TASK, ...commands.map((command) => JSON.stringify(command))];
  return Buffer.byteLength(prompt) - given.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
}

describe("the agent prompt", () => {
  test("of a build turn is the task, with nothing added", () => {
    const prompt = promptFor(sampleState({ task: TASK, phase: "build", iteration: 1 }), NOTHING);
    expect(prompt).toBe(TASK);
  });

  test("of a fix turn adds at most the budget, with every gate command red at the cap", () => {
    const commands = ["lint", "typecheck", "test", "build", "e2e"];
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 2, command, exitCode: 255 }),
    );
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 3, gates: commands, steps }), NOTHING);
    for (const command of commands) expect(prompt).toContain(JSON.stringify(command));
    expect(addedBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with as many gate commands as a run takes, all red", () => {
    const commands = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
    // A command killed by a signal exits 128 and more; a command that could not start has no exit code.
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: index === 0 ? null : 255 }),
    );
    const prompt = promptFor(
      sampleState({ task: TASK, phase: "fix", iteration: 100, gates: commands, steps }),
      NOTHING,
    );
    expect(prompt.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(MAX_GATES);
    expect(addedBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with every gate command killed at its time limit", () => {
    const commands = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: 143, timedOut: true }),
    );
    const prompt = promptFor(
      sampleState({ task: TASK, phase: "fix", iteration: 100, gates: commands, steps }),
      NOTHING,
    );
    expect(prompt).toContain(`- ${JSON.stringify("gate 0")} timed out\n`);
    expect(prompt.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(MAX_GATES);
    expect(addedBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a round that left no coverage report names the report, within the budget", () => {
    const check = sampleState().checker.command;
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 4, kind: "check", iteration: 1, command: check, exitCode: null, coverageMissing: true }),
    ];
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }), NOTHING);
    expect(prompt).toBe(
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed:\n` +
        `- the coverage report "coverage/lcov.info" was not written\n`,
    );
    expect(addedBytes(prompt, ["coverage/lcov.info"])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn after a red check names the check, and no green gate command", () => {
    const check = sampleState().checker.command;
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 4, kind: "check", iteration: 1, command: check, exitCode: 1 }),
    ];
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }), NOTHING);
    expect(prompt).toBe(
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(check)} exited 1\n`,
    );
    expect(addedBytes(prompt, [check])).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn puts the end of each red command's output under it, and nothing under one that printed nothing", () => {
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "test", exitCode: 1, output: "/o-3" }),
      sampleStep({ seq: 4, kind: "gate", iteration: 1, command: "lint", exitCode: 2 }),
      sampleStep({ seq: 5, kind: "gate", iteration: 1, command: "e2e", exitCode: 143, timedOut: true, output: "/o-5" }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    expect(promptFor(state, left({ 3: "1 failed\n2 failed\n\n", 5: "waiting" }))).toBe(
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed; under each is the end of its output:\n` +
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
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 3, steps }), files);
    expect(prompt).toBe(
      `${TASK}\n\nThe gate is red after iteration 2. These commands failed; under each is the end of its output:\n` +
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
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }), left(outputs));
    const printed = prompt.split("\n").filter((line) => line.startsWith("x") || line.startsWith("last line of "));
    const bytes = Buffer.byteLength(printed.join("\n"));
    expect(bytes).toBeLessThanOrEqual(RED_OUTPUT_BYTES);
    // Close to the limit: each command loses at most one line to the cut.
    expect(bytes).toBeGreaterThan(RED_OUTPUT_BYTES - count * 70);
    for (const index of commands.keys()) expect(prompt).toContain(`last line of ${index}\n`);
    // The driver's own words stay within the budget next to them.
    expect(addedBytes(prompt, commands) - bytes).toBeLessThanOrEqual(BUDGET_BYTES);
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
    const check = sampleState().checker.command;
    const steps = [
      sampleStep({ seq: 3, kind: "gate", iteration: 1, command: "lint", exitCode: 0 }),
      sampleStep({ seq: 4, kind: "check", iteration: 1, command: check, exitCode: 1, fixes: "/f-4" }),
    ];
    const state = sampleState({ task: TASK, phase: "fix", iteration: 2, steps });
    const fixes = `{"kind":"add-test","hint":"Add tests."}\n{"kind":"restore-test","target":"a.js","hint":"Restore it."}\n`;
    const whole =
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(check)} exited 1\n` +
      `Its fixes, one JSON object per line:\n${fixes}`;
    expect(promptFor(state, left({}, { 4: { text: fixes, cut: false } }))).toBe(whole);
    const cut = promptFor(state, left({}, { 4: { text: fixes, cut: true } }));
    expect(cut).toBe(`${whole}The list is cut.\n`);
    expect(addedBytes(cut, [check]) - Buffer.byteLength(fixes)).toBeLessThanOrEqual(BUDGET_BYTES);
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
