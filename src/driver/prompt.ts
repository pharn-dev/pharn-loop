import type { RunState, StepRecord } from "./state.js";

// The prompt of an agent turn. The build turn gets the task as it is. A fix turn gets the task and the red result of the
// round before it, nothing else: the gate commands that were red with the end of their output, or the check with the fix
// objects of its report, each with its exit code, that it timed out or that the coverage report was not written. Nothing
// a green command printed is in it, and nothing of an earlier round. The words around them are interim: the prompt
// templates of PL1.7 replace them.

/**
 * The most gate commands a run takes. A fix prompt adds one line for each red one, and its budget of 512 bytes
 * (test/unit/prompt.test.ts) holds this many.
 */
export const MAX_GATES = 16;

/**
 * The most output a fix prompt holds, in bytes, shared equally by the red commands that printed something. What it holds
 * is measured in measurements/fix-prompt-limits.md: five failures of each tool there, with two red commands.
 */
export const RED_OUTPUT_BYTES = 8192;

/**
 * The most fix objects a fix prompt holds, in bytes: whole lines, from the first. The same measurement: those of twenty
 * uncovered or deleted files.
 */
export const RED_FIXES_BYTES = 4096;

/** Reads what the red steps of the run left, by step number. Null when there is nothing stored for the step. */
export interface RedFiles {
  /** The end of the output of step `seq`, at most `maxBytes` bytes. */
  outputTail: (seq: number, maxBytes: number) => string | null;
  /** The fix objects of step `seq`, one per line, at most `maxBytes` bytes of whole lines. `cut` when some are left out. */
  fixes: (seq: number, maxBytes: number) => { text: string; cut: boolean } | null;
}

/** The prompt for the agent turn that `state` is about to run. */
export function promptFor(state: RunState, files: RedFiles): string {
  if (state.phase !== "fix") return state.task;
  const judged = state.iteration - 1;
  const red = state.steps.filter((step) => step.iteration === judged && isRed(step));
  const share = Math.floor(RED_OUTPUT_BYTES / Math.max(1, red.filter((step) => step.output !== null).length));
  const lines: string[] = [];
  let anyOutput = false;
  for (const step of red) {
    lines.push(redLine(state, step));
    const output = step.output === null ? "" : withoutLastNewlines(files.outputTail(step.seq, share) ?? "");
    if (output !== "") {
      lines.push(output);
      anyOutput = true;
    }
    const fixes = step.fixes === null ? null : files.fixes(step.seq, RED_FIXES_BYTES);
    if (fixes === null) continue;
    lines.push("Its fixes, one JSON object per line:");
    const listed = withoutLastNewlines(fixes.text);
    if (listed !== "") lines.push(listed);
    if (fixes.cut) lines.push("The list is cut.");
  }
  const under = anyOutput ? "; under each is the end of its output" : "";
  const intro = `The gate is red after iteration ${judged}. These commands failed${under}:`;
  return `${[state.task, "", intro, ...lines].join("\n")}\n`;
}

/** True for a gate command or a check that was not green. */
function isRed(step: StepRecord): boolean {
  if (step.kind !== "gate" && step.kind !== "check") return false;
  return step.coverageMissing || step.timedOut || step.exitCode !== 0;
}

function redLine(state: RunState, step: StepRecord): string {
  if (step.coverageMissing) return `- the coverage report ${JSON.stringify(state.coverage)} was not written`;
  const command = JSON.stringify(step.command);
  return step.timedOut ? `- ${command} timed out` : `- ${command} exited ${step.exitCode}`;
}

function withoutLastNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end--;
  return text.slice(0, end);
}
