import type { RunState } from "../../src/driver/state.js";

/**
 * What a prompt of the run holds before its red result: the task, the gate commands with their PATH, the check as npx
 * runs it, and the limits. The words are written out here and never taken from src/driver/prompt.ts, so a test that
 * compares a prompt with them fails when a template changes. A build prompt is exactly this; a fix prompt goes on with a
 * blank line and the red result.
 * `iteration` is the turn's own, as a finished run's state holds its last one, and `limit` is the turn's time limit as
 * printed: an hour when the command line names none.
 */
export function expectedHead(
  state: Pick<RunState, "task" | "gates" | "gatePath" | "checker" | "cap">,
  iteration: number,
  limit = "1h0m0s",
): string {
  return [
    state.task,
    "",
    "The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:",
    ...state.gates.map((gate) => `- ${JSON.stringify(gate)}`),
    ...(state.gatePath.length === 0
      ? []
      : [`They run with ${state.gatePath.map((dir) => JSON.stringify(dir)).join(", ")} first on the PATH.`]),
    `When they pass it runs its check on the run's commits: ${JSON.stringify(`npx ${state.checker.command}`)}`,
    "",
    `This is iteration ${iteration} of ${state.cap}: ${state.cap - iteration} left after it. The turn is killed after ${limit}.`,
    "",
  ].join("\n");
}
