import type { RunState } from "../../src/driver/state.js";

/**
 * The line that says the agent's own run of a gate command may not give the gate's result: in both real runs of PL1.8 the
 * agent's sandbox failed a test command that the driver's run passed (measurements/real-run-2026-12-14.md, CORE-853).
 */
export const SANDBOX_LINE =
  "Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.";

/**
 * What a prompt of the run holds before its red result: the task, its acceptance criteria when it has some, the gate
 * commands with their PATH, that a sandbox may fail one the driver's run passes, the check as npx runs it, and the limits. The words are written out here and never taken from src/driver/prompt.ts, so a test that
 * compares a prompt with them fails when a template changes. A build prompt is exactly this; a fix prompt goes on with a
 * blank line and the red result.
 * `iteration` is the turn's own, as a finished run's state holds its last one, and `limit` is the turn's time limit as
 * printed: an hour when the command line names none.
 */
export function expectedHead(
  state: Pick<RunState, "task" | "criteria" | "gates" | "gatePath" | "checker" | "cap">,
  iteration: number,
  limit = "1h0m0s",
): string {
  return [
    state.task,
    "",
    ...(state.criteria.length === 0
      ? []
      : ["Acceptance criteria:", ...state.criteria.map((criterion) => `- ${criterion}`), ""]),
    "The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:",
    ...state.gates.map((gate) => `- ${JSON.stringify(gate)}`),
    ...(state.gatePath.length === 0
      ? []
      : [`They run with ${state.gatePath.map((dir) => JSON.stringify(dir)).join(", ")} first on the PATH.`]),
    SANDBOX_LINE,
    `When they pass it runs its check on the run's commits: ${JSON.stringify(`npx ${state.checker.command}`)}`,
    "",
    `This is iteration ${iteration} of ${state.cap}: ${state.cap - iteration} left after it. The turn is killed after ${limit}.`,
    "",
  ].join("\n");
}
