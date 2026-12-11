// The agent prompt fits on one screen (CONSTITUTION.md, rule 5). This test holds its byte budget: the text the driver
// adds around the task and the red commands. Raising the budget needs a measurement (AGENTS.md, rule 5).
import { describe, expect, test } from "vitest";
import { promptFor } from "../../src/driver/prompt.js";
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
});
