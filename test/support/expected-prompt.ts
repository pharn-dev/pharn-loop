import type { RunState } from "../../src/driver/state.js";

/**
 * The line that says the agent's own run of a gate command may not give the gate's result: in the real runs of CORE-682 the
 * agent's sandbox failed a test command that the driver's run passed (measurements/real-run-2026-12-14.md, CORE-853).
 */
export const SANDBOX_LINE =
  "Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.";

/**
 * The last line of a build prompt: what a build turn does instead of a change when the task is too unclear (CORE-791,
 * CORE-791). Written out here, never imported.
 */
export const ASK_LINE =
  'If the task is too unclear to build, change no file and make your final message only {"questions":["..."]}, with 1 to 5 questions.';

/**
 * What a prompt of the run holds before its red result: the task, the questions it asked and their answers when a
 * person gave some, its acceptance criteria when it has some, the gate
 * commands with their PATH, that a sandbox may fail one the driver's run passes, the check as npx runs it, and the limits. The words are written out here and never taken from src/driver/prompt.ts, so a test that
 * compares a prompt with them fails when a template changes. A build prompt is exactly this; a fix prompt goes on with a
 * blank line and the red result.
 * `iteration` is the turn's own, as a finished run's state holds its last one, and `limit` is the turn's time limit as
 * printed: an hour when the command line names none.
 */
export function expectedHead(
  state: Pick<RunState, "task" | "criteria" | "gates" | "gatePath" | "checker" | "cap"> & {
    answers?: RunState["answers"];
  },
  iteration: number,
  limit = "1h0m0s",
): string {
  const answers = state.answers ?? null;
  return [
    state.task,
    "",
    ...(answers === null
      ? []
      : ["Questions:", ...answers.questions.map((question) => `- ${question}`), "Answers:", answers.text, ""]),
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

/**
 * A build prompt of the run: the head, then the line that says how to ask instead of building, when the port reads the
 * agent's replies (a state without `replies` is taken as one that does) and the run has no answers yet.
 */
export function expectedBuild(
  state: Parameters<typeof expectedHead>[0] & { replies?: boolean },
  limit = "1h0m0s",
): string {
  const asks = (state.replies ?? true) && (state.answers ?? null) === null;
  return `${expectedHead(state, 1, limit)}${asks ? `${ASK_LINE}\n` : ""}`;
}
