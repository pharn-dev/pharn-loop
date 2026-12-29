import { CHANGED_BY_COMMAND, duration, EMPTY_CHANGE, holdsBaseTree, namedEntries, submodulesLine } from "./machine.js";
import { MAX_QUESTIONS, type RunState, type StepRecord } from "./state.js";

// The prompt of an agent turn: one template for the build turn, one for a fix turn, the same for every adapter. Each
// states the goal and the real limits: the task as it is, its acceptance criteria, the gate commands and the check the
// driver will run, written so the agent can run them too, and that a sandbox the agent runs them in may fail one that
// the driver's run passes, the iteration with how many are left, and the turn's time limit. The real runs of CORE-682 saw
// that: the agent's sandbox refused a local port, a pipe or a subprocess the test command needed, and the gate passed
// it (measurements/real-run-2026-12-14.md, CORE-853). The line names no agent: a command template may run in none. A
// fix prompt ends with the red result of the round before it: the gate commands that were red with the end of their
// output, or the check with the fix objects of its report, each with its exit code, that it timed out or that the
// coverage report was not written, or the setup command of that round, when it failed, left files the commit does not
// hold or no longer checked a submodule out; after a turn that left no change, which the gate does not run on, that
// the run's commits hold none; after a turn that left files in a submodule that no commit of the run records, or one
// they record not checked out, which the gate does not run on either, which submodules, and for the second what makes
// it green. Nothing a green command printed is in it, and nothing of an earlier round. The
// build prompt ends with the one other outcome a build turn has: when the task is too unclear to build, it changes no
// file and makes its final message only a JSON object of questions (schema/pharn-loop-reply.v1.json). That line is left
// out when the agent port reads no reply from the agent (a command template) and once a person answered the questions:
// then both templates hold the questions and the answers right under the task, and a run takes no second round. A third
// template is the test turn's, when test-first is on (CORE-795): the task and its criteria, and a request for its tests
// only, named by the rules pharn-guard uses for test files, with the test command the driver runs after it and what
// must happen there: at least one test fails, on an assertion or because the code it tests does not exist yet. Its last
// line, left out when the agent port reads no reply, says how to answer that the task has no behaviour to test. It asks
// for tests and lists no step. The templates name no step and no stage (CONSTITUTION.md, rules 4 and 5), and
// test/unit/prompt.test.ts holds their size.

/** What the templates state, read from the run's state. */
export interface PromptFacts {
  task: string;
  /** True when the agent port reads the agent's replies: only then does a build prompt say how to ask. */
  replies: boolean;
  /** The task's acceptance criteria, its checklist items; empty when it has none. */
  criteria: readonly string[];
  /** The gate commands, in the order the driver runs them. */
  gates: readonly string[];
  /** Directories, relative to the work tree, that the driver puts first on the gate commands' PATH. */
  path: readonly string[];
  /** The check the driver runs after the gate commands pass, as its steps name it: a command line npx runs as it is. */
  check: string;
  iteration: number;
  cap: number;
  timeoutMs: number;
  /** The questions a build turn asked and a person's answers to them, or null when there are none. */
  answers: { questions: readonly string[]; text: string } | null;
}

/**
 * The last line of the build prompt: what a build turn does instead of a change when the task is too unclear. It is
 * left out when the port reads no reply from the agent, and once the run has its answers: a run takes one round.
 */
export const ASK_LINE = `If the task is too unclear to build, change no file and make your final message only {"questions":["..."]}, with 1 to ${MAX_QUESTIONS} questions.`;

/**
 * The last line of the test prompt: what a test turn does instead of tests when the task has no behaviour to test. Left
 * out when the port reads no reply from the agent.
 */
export const UNTESTABLE_LINE =
  'If the task has no behaviour to test, such as a docs change or a rename, change no file and make your final message only {"untestable":true}.';

/**
 * What follows the red line of a turn that left a submodule not checked out: the two ways it can be green. Neither can be
 * read from the line, since the setup command may not check the project's submodules out either.
 */
export const CHECK_OUT_LINE =
  "A submodule that is not checked out stays red until it is, or the change to it is undone.";

/** The prompt of the test turn. `command` is the test command the driver runs after it. */
export function testPrompt(facts: PromptFacts, command: string): string {
  const first =
    facts.path.length === 0
      ? ""
      : `, with ${facts.path.map((dir) => JSON.stringify(dir)).join(", ")} first on the PATH`;
  return `${facts.task}

${criteriaText(facts)}Write the tests for this task, and nothing else: the code it asks for is written in the next turn. Change test files only: *.test.* or *.spec.* in JavaScript or TypeScript, test_*.py, *_test.py, *_test.go, or files under a directory named test, tests or __tests__.
After this turn the driver commits the work tree and runs ${JSON.stringify(command)}${first}. At least one of your tests must fail there, on an assertion or because the code it tests does not exist yet. A test file that does not load is not a failing test.
The turn is killed after ${duration(facts.timeoutMs)}.
${facts.replies ? `${UNTESTABLE_LINE}\n` : ""}`;
}

/** The prompt of a build turn. */
export function buildPrompt(facts: PromptFacts): string {
  return `${facts.task}

${answersText(facts)}${criteriaText(facts)}${gateText(facts)}

${limitsText(facts)}
${askText(facts)}`;
}

/** The prompt of a fix turn. `red` is the red result of the round before it (`redResult`). */
export function fixPrompt(facts: PromptFacts, red: string): string {
  return `${facts.task}

${answersText(facts)}${criteriaText(facts)}${gateText(facts)}

${limitsText(facts)}

${red}`;
}

function askText({ replies, answers }: PromptFacts): string {
  return replies && answers === null ? `${ASK_LINE}\n` : "";
}

function answersText({ answers }: PromptFacts): string {
  if (answers === null) return "";
  return `Questions:\n${answers.questions.map((question) => `- ${question}\n`).join("")}Answers:\n${answers.text}\n\n`;
}

function criteriaText({ criteria }: PromptFacts): string {
  if (criteria.length === 0) return "";
  return `Acceptance criteria:\n${criteria.map((criterion) => `- ${criterion}\n`).join("")}\n`;
}

function gateText({ gates, path, check }: PromptFacts): string {
  const first =
    path.length === 0 ? "" : `\nThey run with ${path.map((dir) => JSON.stringify(dir)).join(", ")} first on the PATH.`;
  return `The change is done when the gate passes. After this turn the driver commits the work tree and runs these commands in it, in this order; each must exit 0:
${gates.map((gate) => `- ${JSON.stringify(gate)}`).join("\n")}${first}
Where you run them, a sandbox may refuse what they need, such as a local port or a pipe, and fail a command that passes in the driver's run.
When they pass it runs its check on the run's commits: ${JSON.stringify(`npx ${check}`)}`;
}

function limitsText({ iteration, cap, timeoutMs }: PromptFacts): string {
  return `This is iteration ${iteration} of ${cap}: ${cap - iteration} left after it. The turn is killed after ${duration(timeoutMs)}.`;
}

/**
 * The most gate commands a run takes. A prompt has one line for each, and a fix prompt one more for each red one: the
 * byte budget of the templates (test/unit/prompt.test.ts) is checked with this many, all red.
 */
export const MAX_GATES = 16;

/**
 * The most acceptance criteria a run takes. A prompt has one line for each: the byte budget of the templates
 * (test/unit/prompt.test.ts) is checked with this many, next to as many gate commands as a run takes, all red.
 */
export const MAX_CRITERIA = 16;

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
  const facts: PromptFacts = {
    task: state.task,
    replies: state.replies,
    criteria: state.criteria,
    gates: state.gates,
    path: state.gatePath,
    check: state.checker.command,
    iteration: state.iteration,
    cap: state.cap,
    timeoutMs: state.agentTimeoutMs,
    answers: state.answers,
  };
  if (state.phase === "test") {
    const command = state.testFirst.command === null ? null : state.gates[state.testFirst.command];
    if (command === undefined || command === null) throw new Error(`run ${state.id} has no test command`);
    return testPrompt(facts, command);
  }
  return state.phase === "fix" ? fixPrompt(facts, redResult(state, files)) : buildPrompt(facts);
}

/**
 * What was red in the round before the fix turn that `state` is about to run, one line or more for each red step.
 * Exported so the byte budget is checked with the most criteria next to the largest red result.
 */
export function redResult(state: RunState, files: RedFiles): string {
  const judged = state.iteration - 1;
  const judgedSteps = state.steps.filter((step) => step.iteration === judged);
  // A turn that left no change is red before the gate (E12): no gate command and no check of its iteration ran.
  const gated = judgedSteps.some(
    (step) => step.kind === "setup" || step.kind === "gate" || step.kind === "check" || step.kind === "check-tests",
  );
  // A turn that left files in a submodule the run's commits do not record, or one they record not checked out, is red
  // before the gate too (E18), and before E12, as the machine judges it.
  for (const step of gated ? [] : judgedSteps) {
    const notCheckedOut = step.notCheckedOut ?? [];
    const line = submodulesLine(step.unrecordedSubmodules ?? [], notCheckedOut);
    if (line === null) continue;
    const until = notCheckedOut.length > 0 ? `${CHECK_OUT_LINE}\n` : "";
    return `The gate is red after iteration ${judged}: ${line}, so the gate commands did not run.\n${until}`;
  }
  if (!gated && judgedSteps.some((step) => holdsBaseTree(state, step))) {
    return `The gate is red after iteration ${judged}: ${EMPTY_CHANGE}, so the gate commands did not run.\n`;
  }
  const red = judgedSteps.filter(isRed);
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
  return `${[intro, ...lines].join("\n")}\n`;
}

/**
 * True for a gate command or a check that was not green, and for a setup command before the gate that failed, left files
 * the turn's commit does not hold, no longer checks a submodule out or leaves one with other files than its commit's.
 */
function isRed(step: StepRecord): boolean {
  if (step.kind === "setup") {
    const left = [...(step.changedFiles ?? []), ...(step.unrecordedSubmodules ?? []), ...(step.notCheckedOut ?? [])];
    return step.timedOut || step.exitCode !== 0 || left.length > 0;
  }
  if (step.kind !== "gate" && step.kind !== "check" && step.kind !== "check-tests") return false;
  return step.coverageMissing || step.coverageStale || step.timedOut || step.exitCode !== 0;
}

function redLine(state: RunState, step: StepRecord): string {
  if (step.coverageMissing) return `- the coverage report ${JSON.stringify(state.coverage)} was not written`;
  if (step.coverageStale) {
    return `- the coverage report ${JSON.stringify(state.coverage)} has no record of lines the run added, or names a file otherwise than the commit does, so the check did not run`;
  }
  const command =
    step.kind === "check-tests"
      ? `${JSON.stringify(step.command)}, run against the test turn's commit,`
      : JSON.stringify(step.command);
  if (step.timedOut) return `- ${command} timed out`;
  const changed = step.kind === "setup" && step.exitCode === 0 ? (step.changedFiles ?? []) : [];
  if (changed.length > 0) return `- ${command}: ${namedEntries(changed, CHANGED_BY_COMMAND)}, so not in the commit`;
  const setup = step.kind === "setup" && step.exitCode === 0;
  const submodules = setup ? submodulesLine(step.unrecordedSubmodules ?? [], step.notCheckedOut ?? []) : null;
  if (submodules !== null) return `- ${command}: ${submodules}`;
  return `- ${command} exited ${step.exitCode}`;
}

function withoutLastNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end--;
  return text.slice(0, end);
}
