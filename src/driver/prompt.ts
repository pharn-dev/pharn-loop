import type { RunState } from "./state.js";

// The prompt of an agent turn. Interim: the build turn gets the task as it is, and a fix turn adds which gate commands,
// or the check, were red, with their exit codes, that they timed out or that the coverage report was not written, never
// their output. The prompt templates of PL1.7 and the red result of PL1.6 replace this.

/**
 * The most gate commands a run takes. A fix prompt adds one line for each red one, and its budget of 512 bytes
 * (test/unit/prompt.test.ts) holds this many.
 */
export const MAX_GATES = 16;

/** The prompt for the agent turn that `state` is about to run. */
export function promptFor(state: RunState): string {
  if (state.phase !== "fix") return state.task;
  const lines = [state.task, "", `The gate is red after iteration ${state.iteration - 1}. These commands failed:`];
  for (const step of state.steps) {
    const judged = step.kind === "gate" || step.kind === "check";
    if (!judged || step.iteration !== state.iteration - 1) continue;
    if (step.coverageMissing) lines.push(`- the coverage report ${JSON.stringify(state.coverage)} was not written`);
    else if (step.timedOut) lines.push(`- ${JSON.stringify(step.command)} timed out`);
    else if (step.exitCode !== 0) lines.push(`- ${JSON.stringify(step.command)} exited ${step.exitCode}`);
  }
  return `${lines.join("\n")}\n`;
}
