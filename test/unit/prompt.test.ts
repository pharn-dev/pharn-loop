// The agent prompt fits on one screen (CONSTITUTION.md, rule 5). This test holds its byte budget: the text the driver
// adds around the task and the red commands. Raising the budget needs a measurement (AGENTS.md, rule 5).
import { describe, expect, test } from "vitest";
import { MAX_GATES, promptFor } from "../../src/driver/prompt.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

/** Bytes the driver may add to a prompt, besides the task and the red commands' own text. */
const BUDGET_BYTES = 512;

const TASK = "T";

/** The bytes of `prompt` that are not the task or one of `commands`. */
function addedBytes(prompt: string, commands: readonly string[]): number {
  const given = [TASK, ...commands.map((command) => JSON.stringify(command))];
  return Buffer.byteLength(prompt) - given.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
}

describe("the agent prompt", () => {
  test("of a build turn is the task, with nothing added", () => {
    const prompt = promptFor(sampleState({ task: TASK, phase: "build", iteration: 1 }));
    expect(prompt).toBe(TASK);
  });

  test("of a fix turn adds at most the budget, with every gate command red at the cap", () => {
    const commands = ["lint", "typecheck", "test", "build", "e2e"];
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 2, command, exitCode: 255 }),
    );
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 3, gates: commands, steps }));
    for (const command of commands) expect(prompt).toContain(JSON.stringify(command));
    expect(addedBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with as many gate commands as a run takes, all red", () => {
    const commands = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
    // A command killed by a signal exits 128 and more; a command that could not start has no exit code.
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: index === 0 ? null : 255 }),
    );
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 100, gates: commands, steps }));
    expect(prompt.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(MAX_GATES);
    expect(addedBytes(prompt, commands)).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  test("of a fix turn stays within the budget with every gate command killed at its time limit", () => {
    const commands = Array.from({ length: MAX_GATES }, (_, index) => `gate ${index}`);
    const steps = commands.map((command, index) =>
      sampleStep({ seq: index + 3, kind: "gate", iteration: 99, command, exitCode: 143, timedOut: true }),
    );
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 100, gates: commands, steps }));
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
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }));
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
    const prompt = promptFor(sampleState({ task: TASK, phase: "fix", iteration: 2, steps }));
    expect(prompt).toBe(
      `${TASK}\n\nThe gate is red after iteration 1. These commands failed:\n- ${JSON.stringify(check)} exited 1\n`,
    );
    expect(addedBytes(prompt, [check])).toBeLessThanOrEqual(BUDGET_BYTES);
  });
});
