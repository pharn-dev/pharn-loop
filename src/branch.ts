import { isRunId } from "./driver/run-id.js";

// The branch of a run: `pharn-loop/<slug>-<suffix>`. The slug is made from the task, so a person can tell the branches
// apart; the suffix is the random part of the run id, so two runs of the same task get two branches. Only lowercase
// ASCII letters, digits and single dashes reach the name, checked by character code: the task is text from outside, and
// no character of it can make a name git refuses or one that means something else.

export const BRANCH_PREFIX = "pharn-loop/";

/** The longest slug. It is cut at a dash where it can be, so a word is not split. */
export const SLUG_MAX = 32;

/** The branch of run `id`, for `task`. */
export function branchName(task: string, id: string): string {
  if (!isRunId(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
  return `${BRANCH_PREFIX}${slug(task)}-${id.slice(id.length - 6)}`;
}

/** The task as lowercase ASCII words joined by single dashes, at most SLUG_MAX characters; `run` when none is left. */
export function slug(task: string): string {
  let out = "";
  let gap = false;
  for (const char of task.toLowerCase()) {
    const code = char.charCodeAt(0);
    const fits = char.length === 1 && ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39));
    if (!fits) {
      gap = true;
      continue;
    }
    if (gap && out !== "") out += "-";
    out += char;
    gap = false;
    // One character past the limit tells whether the limit falls between two words.
    if (out.length > SLUG_MAX) break;
  }
  if (out.length > SLUG_MAX) {
    const dash = out.lastIndexOf("-", SLUG_MAX);
    out = dash > 0 ? out.slice(0, dash) : out.slice(0, SLUG_MAX);
  }
  return out === "" ? "run" : out;
}
