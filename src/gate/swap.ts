import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateCommandEnv } from "../command-ports.js";
import { filterKey } from "../conversions.js";
import type { SwapFailure, SwapPort, SwapRequest, SwapResult } from "../driver/ports.js";
import { readRegularFile } from "../driver/run-store.js";
import {
  SWAP_OUTCOMES,
  SWAP_REASONS,
  SWAP_RESULTS,
  SWAP_RESULTS_WITH_REASON,
  SWAP_RUNNERS,
  type SwapNotStarted,
  type SwapOutcome,
  type SwapReason,
  type SwapSummary,
} from "../driver/state.js";
import { judgeEnv } from "../git.js";
import { runStep } from "../process.js";
import { escapeControlCharacters } from "../text.js";
import { removeSwap, swapPath } from "../work-tree-files.js";
import { foldsLetterCase } from "../worktree-path.js";
import { type GitDir, makeGitDir, readThroughCopy } from "./git-dir.js";
import { nulFields, readGit } from "./git-read.js";
import { putBackJunit } from "./junit.js";
import { namedObjects } from "./pharn-guard.js";
import { type Sandboxed, sandboxed, sandboxName } from "./sandbox.js";
import { shellWord, simpleWords } from "./shell.js";

// The swap check (CORE-685): after the run's last green check, the tests the run added or changed run on the base code.
// The check is pharn-guard's (`pharn-guard test --swap-check`), the one definition of its four results; the loop calls it
// and maps its result to a stop. It is called in its base-only mode (`--swap-head-junit`): the loop's gate has just run
// the tests on the head and written their JUnit reports, which the port puts back as the test command left them
// (junit.ts). So pharn-guard reads the head's results from them and runs the test command once, in a temporary worktree
// at the run's base with the changed test and support files laid over it, with only those files appended. Its command
// is built from the run's base, JUnit paths, report path and the words of the test command only: no task text and no
// agent output reaches it.
// pharn-guard runs the test command without a shell and appends the files as words, and it finds the runner by the words'
// names. So the test command goes to it as the words sh would run, only when it is one simple command (`simpleWords`): a
// command that is not, such as `a && b`, is never handed on as `sh -c`, where pharn-guard could take a word for a runner
// and run the whole suite on the base. The port then starts nothing, and says so (`off`).
//
// pharn-guard reads the run as the check does, through a git directory of its own whose objects are a copy that git wrote
// from their content (git-dir.ts): nothing an agent turn wrote to the repository's shapes the change it plans from or the
// base it checks out. Its base tree is a worktree of that directory, so the repository never holds a record of it, and
// none of its own, one of a worktree the user moved away or whose disk is not mounted included, can go with it. That git
// has no filter set up: a base that keeps a file in one the run recorded, as Git LFS, cannot be checked out there, and
// pharn-guard says `no-proof (worktree-failed)`, where the tests would else have read a pointer. pharn-guard writes the
// run's own files there from their blobs, past any checkout, so when the run changed a file in such a filter the port
// starts nothing (`filtered-file`).
//
// The test command on the base runs as the gate ran it on the head: in the gate's sandbox, and with the gate's
// environment, not with the variables that point pharn-guard's git at the run. pharn-guard hands its own environment on, so
// a script that the port writes (BASE_RUN) puts the gate's back first. The values reach it in pharn-guard's own
// environment, under names no program reads, and it takes those away: the file holds none. A program the setup command
// made in the run's worktree, such as `.venv/bin/pytest`, is run from there (`baseRun`). It is not wrapped in a shell
// command line: the words stay words.
//
// pharn-guard makes its base tree under `RUNNER_TEMP` and removes it when it ends, but a process that is killed does not
// end. So `RUNNER_TEMP` is a directory beside the run's worktree (`swapPath`), which the port removes before pharn-guard
// starts and after it ends, also when a signal stops the driver meanwhile (`onStop`). A driver killed with SIGKILL leaves
// it to the next swap check of the run, or to `clean`.
//
// The report is read only when pharn-guard exited 0, which it does once the report is written; it is checked against the
// values pharn-guard defines, and only its validated fields are kept. That is a check of the report's shape, not a second
// judgement of the tests: the result is pharn-guard's, from the test runner's results per test case. The tests are the
// run's own, and can fail on the base on purpose or write their own report: `proof` is evidence, never a pass.

/** The longest swap report read, in bytes: pharn-guard's own limit (`SWAP_REPORT_MAX_BYTES`). */
export const SWAP_REPORT_MAX_BYTES = 1_048_576;

/** The most cases a swap report holds: pharn-guard's own limit (`SWAP_CASES_CAP`). */
export const SWAP_CASES_CAP = 200;

/** The longest base run pharn-guard takes, in seconds: one day. */
export const MAX_SWAP_SECONDS = 86_400;

/** Why the port started nothing, for a test command that is not one simple command. */
export const NOT_ONE_COMMAND = "the test command is not one command the swap check can add test files to";

/** Why the port started nothing, for a run that changed a file in a filter it recorded. */
export const FILTERED_FILE =
  "the run changed a file in Git LFS or git-crypt, which the swap check cannot write as the tests read it";

/** A full object id, as pharn-guard writes `base`. */
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The base run's limit as pharn-guard takes it: whole seconds, rounded up, from 1 to a day. */
export function swapSeconds(baseTimeoutMs: number): number {
  return Math.min(MAX_SWAP_SECONDS, Math.max(1, Math.ceil(baseTimeoutMs / 1000)));
}

/**
 * The arguments of `pharn-guard test` for the swap check in its base-only mode: each JUnit file as the base run's report
 * and as the head's results, the run's base, the report's path and the base run's limit, then `--` and the test
 * command's words, to which pharn-guard appends the changed test files. The reports that were kept come first, for the
 * head and for the base run: pharn-guard reads only so many bytes in all, and a test or a gate command could fill them
 * with another report.
 */
export function swapArgs(
  request: Pick<SwapRequest, "base" | "junit" | "kept" | "reportPath" | "baseTimeoutMs">,
  words: readonly string[],
): string[] {
  const isKept = (index: number): boolean => (request.kept[index] ?? null) !== null;
  const ordered = [
    ...request.junit.filter((_, index) => isKept(index)),
    ...request.junit.filter((_, index) => !isKept(index)),
  ];
  return [
    "test",
    ...ordered.flatMap((path) => ["--junit", path]),
    "--swap-check",
    "--swap-base",
    request.base,
    "--swap-report",
    request.reportPath,
    ...ordered.flatMap((path) => ["--swap-head-junit", path]),
    "--swap-timeout",
    String(swapSeconds(request.baseTimeoutMs)),
    "--",
    ...words,
  ];
}

/** The script in the swap directory that runs the test command on the base as the gate runs it. */
const BASE_RUN = "base-run";

/**
 * Runs its other arguments in the directory its first names: bubblewrap starts a command in the run's worktree, so the base
 * tree is entered again inside it.
 */
const ENTERS: readonly [string, ...string[]] = ["/bin/sh", "-c", 'cd "$0" && exec "$@"'];

/** A name sh can set as a variable. A variable with another name is the same in both environments, or left as it is. */
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The start of the names under which the gate's values reach the script: no program reads one. */
const HANDED = "PHARN_LOOP_GATE_ENV_";

/**
 * The script that runs its arguments, the test command and the files pharn-guard appended, in the directory it is started
 * in and with the environment `to`, when it is started with `from` and `handed`: each variable `to` does not have is unset,
 * and each it has otherwise is set from its value in `handed`, whose name is then unset. So the file holds no value, which
 * can be a token. One that is in neither, as the PYTHONPATH pharn-guard adds for pytest, stays. A program named by a
 * relative path that the base tree does not hold, as `.venv/bin/pytest` that the setup command made, runs from the run's
 * worktree, `root`: only the first word, since an argument such as the JUnit report's path is one of the base tree. `argv`
 * starts them: ENTERS, in the sandbox when the run has one.
 */
function baseRun(
  from: NodeJS.ProcessEnv,
  to: NodeJS.ProcessEnv,
  argv: readonly string[],
  root: string,
): { script: string; handed: NodeJS.ProcessEnv } {
  const lines = ["#!/bin/sh"];
  const handed: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(from).sort()) {
    if (SHELL_NAME.test(name) && from[name] !== undefined && to[name] === undefined) lines.push(`unset ${name}`);
  }
  for (const [name, value] of Object.entries(to).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!SHELL_NAME.test(name) || value === undefined || value === from[name]) continue;
    const as = `${HANDED}${Object.keys(handed).length}`;
    handed[as] = value;
    lines.push(`${name}="$${as}"; export ${name}; unset ${as}`);
  }
  const inRun = shellWord(`${root}/`);
  lines.push(
    'case "$1" in',
    "  /*) ;;",
    `  */*) if [ ! -e "$1" ] && [ ! -L "$1" ] && [ -e ${inRun}"$1" ]; then set -- ${inRun}"$@"; fi ;;`,
    "esac",
    `exec ${argv.map(shellWord).join(" ")} "$(pwd -P)" "$@"`,
  );
  return { script: `${lines.join("\n")}\n`, handed };
}

/**
 * Whether a file that differs from `base` at HEAD is in one of `filters`, by the `.gitattributes` HEAD's tree holds:
 * pharn-guard writes the run's files into the base tree from their blobs, past any checkout, so a test would read a
 * pointer, or encrypted bytes, and fail for that alone. A file the run deleted is left out: nothing writes it there.
 */
function changesFiltered({ env }: GitDir, cwd: string, base: string, filters: readonly string[]): boolean {
  if (filters.length === 0) return false;
  const listed = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=d", base, "HEAD"];
  const changed = readGit(cwd, env, listed);
  if (changed.length === 0) return false;
  // Three fields for each path: the path, `filter`, and its value.
  const said = nulFields(readGit(cwd, env, ["check-attr", "--cached", "-z", "--stdin", "filter"], changed));
  return said.some((value, at) => at % 3 === 2 && filters.includes(value.toString()));
}

/** The command line that runs the test command on the base, in the sandbox when the run has one. */
type Wrapped = Exclude<Sandboxed, { spawnError: string }>;

/** The results pharn-guard gives before it starts the test command on the base. */
const BEFORE_THE_BASE_RUN: ReadonlySet<SwapReason | null> = new Set([
  "no-changed-test",
  "no-source-change",
  "runner-unknown",
  "no-head-case",
  "worktree-failed",
]);

/**
 * The swap port: pharn-guard started by `argv`, in the run's worktree, in a process group of its own under the step's
 * time limit, with no standard input. `repository` is the absolute path of the repository's git directory, whose objects
 * the check reads, as `createCheckPort` takes it.
 */
export function createSwapPort(
  inherited: NodeJS.ProcessEnv,
  argv: readonly [string, ...string[]],
  repository: string,
): SwapPort {
  /**
   * Makes what the check needs in `dir`, or says why it cannot, whole in `why` and for the stop in `failed`, or why the
   * check is off. `made` gets the git directory as soon as it is there.
   */
  const prepare = async (
    request: SwapRequest,
    dir: string,
    made: (git: GitDir) => void,
  ): Promise<
    | { env: NodeJS.ProcessEnv; script: string; wrapped: Wrapped }
    | { why: string; failed: SwapFailure }
    | { off: SwapNotStarted }
  > => {
    try {
      // A swap check that was killed may have left its base tree.
      removeSwap(request.cwd);
      mkdirSync(dir, { mode: 0o700 });
      const names = Object.keys(request.conversions.filters).flatMap((key) => filterKey(key)?.name ?? []);
      const filters = [...new Set(names)];
      const checkout = { ignoreCase: foldsLetterCase(dir), filters };
      const git = makeGitDir(judgeEnv(inherited), request.cwd, repository, checkout);
      made(git);
      const copied = await readThroughCopy(git, request.cwd, request.base);
      if ("mismatched" in copied) {
        const why = `git's objects ${namedObjects(copied.mismatched)} do not hold what their ids name`;
        return { why, failed: { what: why } };
      }
      if (copied.missing.length > 0) {
        const named = namedObjects(copied.missing);
        const why = `the repository does not hold git's objects ${named} that the swap check reads`;
        return { why, failed: { what: why } };
      }
      if (changesFiltered(copied.git, request.cwd, request.base, filters)) return { off: "filtered-file" };
      const notPutBack = putBackJunit(request);
      if (notPutBack !== null) return { why: notPutBack, failed: { what: notPutBack } };
      const env = { ...copied.git.env, RUNNER_TEMP: realpathSync.native(dir) };
      const script = join(env.RUNNER_TEMP, BASE_RUN);
      // The sandbox pins the run's worktree, as for the gate commands; pharn-guard itself makes and removes the base tree,
      // and runs outside it.
      const { sandbox } = request;
      const wrapped: Sandboxed =
        sandbox === null
          ? { argv: [...ENTERS], started: () => true, remove: () => {} }
          : sandboxed(sandbox.sandbox, { cwd: request.cwd, pinned: sandbox.pinned, argv: ENTERS });
      // Not in the stop: it can name a directory of the turn's.
      if ("spawnError" in wrapped) {
        return {
          why: wrapped.spawnError,
          failed: { what: "the gate's sandbox cannot be set up; the output says why" },
        };
      }
      try {
        const gateEnv = gateCommandEnv(inherited, request.cwd, request.path);
        const { script: text, handed } = baseRun(env, gateEnv, wrapped.argv, request.cwd);
        writeFileSync(script, text, { mode: 0o600, flag: "wx" });
        return { env: { ...env, ...handed }, script, wrapped };
      } catch (error) {
        wrapped.remove();
        throw error;
      }
    } catch (error) {
      const what = "the swap check cannot be set up";
      return { why: `${what}: ${messageOf(error)}`, failed: { what, error } };
    }
  };
  return {
    run: async (request) => {
      const words = simpleWords(request.command);
      if (words === null) return notRun(NOT_ONE_COMMAND, "not-one-command");
      const refused = (why: string, failed: SwapFailure): SwapResult => {
        request.output(`pharn-loop: ${escapeControlCharacters(why)}\n`);
        return { ...notRun(why), failed };
      };
      const dir = swapPath(request.cwd);
      let git: GitDir | null = null;
      let wrapped: Wrapped | null = null;
      /** Removes what the step made: after it, whatever its end, and before a signal stops the driver. */
      const remove = (): void => {
        /**
         * Runs `act`, which removes `what`. One that fails is named in the output and keeps no other from its turn: it says
         * nothing of the tests, and nothing of the run reads what is left. `clean` removes the base tree.
         */
        const removes = (what: string, act: () => void): void => {
          try {
            act();
          } catch (error) {
            const why = `cannot remove ${what}, which the swap check made: ${messageOf(error)}`;
            request.output(`pharn-loop: ${escapeControlCharacters(why)}\n`);
          }
        };
        removes("the files of the gate's sandbox", () => wrapped?.remove());
        const own = git;
        if (own !== null) {
          removes(own.dir, () => {
            own.remove();
            // It never throws, and says nothing of what it leaves.
            if (existsSync(own.dir)) throw new Error("some of it is still there");
          });
        }
        removes(dir, () => removeSwap(request.cwd));
      };
      try {
        const ready = await prepare(request, dir, (made) => {
          git = made;
        });
        if ("why" in ready) return refused(ready.why, ready.failed);
        if ("off" in ready) return notRun(FILTERED_FILE, ready.off);
        wrapped = ready.wrapped;
        // Not caught: a process id that cannot be recorded stops the driver.
        const outcome = await runStep({
          who: "the swap check",
          say: request.output,
          argv: [...argv, ...swapArgs(request, ["/bin/sh", ready.script, ...words])],
          cwd: request.cwd,
          env: ready.env,
          stdin: "ignore",
          output: request.output,
          onStart: request.onStart,
          timeoutMs: request.timeoutMs,
          // pharn-guard runs the tests in a process group of their own.
          signalsAll: true,
          onStop: remove,
        });
        const { left } = outcome;
        if (left !== undefined) return { ...notRun(left.why), timedOut: outcome.timedOut, left };
        if (!("exitCode" in outcome)) {
          const failed = { what: "the swap check did not start", error: new Error(outcome.spawnError) };
          return { ...notRun(outcome.spawnError), failed };
        }
        const written = isReportFile(request.reportPath) ? request.reportPath : null;
        // A report next to any other end, or cut short by a kill, is not read.
        const read = !outcome.timedOut && outcome.exitCode === 0 && written !== null;
        const swap = read ? readSwapReport(written, request.base) : null;
        // A sandbox that did not start the command leaves no results of the base run: that says nothing of the tests.
        if (request.sandbox !== null && swap !== null && !BEFORE_THE_BASE_RUN.has(swap.reason) && !wrapped.started()) {
          const name = sandboxName(request.sandbox.sandbox.kind);
          const why = `the gate's sandbox, ${name}, did not start the test command on the base; the output says why`;
          return refused(why, { what: why });
        }
        return { exitCode: outcome.exitCode, timedOut: outcome.timedOut, report: written, swap, off: null };
      } finally {
        // Whatever the end: a pharn-guard that was killed did not remove its base tree.
        remove();
      }
    },
  };
}

/** The result of a swap check that did not start, or whose end is not read, for `spawnError`; `off` when it is off. */
function notRun(spawnError: string, off: SwapNotStarted | null = null): SwapResult {
  return { spawnError, timedOut: false, report: null, swap: null, off };
}

/** True when `path` is a regular file, not a symbolic link. */
function isReportFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The swap report at `path` as a summary, or null when it cannot be used: not a regular file of at most
 * SWAP_REPORT_MAX_BYTES, not a JSON object, or not a swap check of the base-only mode against `base` with every field
 * pharn-guard defines of its type and from its closed list. A reason goes with `no-proof` and `not-applicable` only, and
 * a `proof` names a case that passed on the head and failed on the base, as pharn-guard's own reader requires. Fields
 * pharn-guard may add later are not read. Never throws.
 */
export function readSwapReport(path: string, base: string): SwapSummary | null {
  let text: string;
  try {
    if (lstatSync(path).size > SWAP_REPORT_MAX_BYTES) return null;
    text = readRegularFile(path).toString("utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { result, mode, reason, runner, lockfileChanged, cases, truncated } = value;
  if (!oneOf(SWAP_RESULTS, result) || mode !== "base-only") return null;
  if (typeof value.base !== "string" || !OBJECT_ID.test(value.base) || value.base !== base) return null;
  if (SWAP_RESULTS_WITH_REASON.has(result) ? !oneOf(SWAP_REASONS, reason) : reason !== undefined) return null;
  if (runner !== undefined && !oneOf(SWAP_RUNNERS, runner)) return null;
  if (typeof lockfileChanged !== "boolean" || typeof truncated !== "boolean") return null;
  if (!Array.isArray(cases) || cases.length > SWAP_CASES_CAP) return null;
  const outcomes = Object.fromEntries(SWAP_OUTCOMES.map((outcome) => [outcome, 0])) as Record<SwapOutcome, number>;
  let proving = false;
  for (const item of cases) {
    if (!isRecord(item)) return null;
    const { path: file, id, outcome, headPassed } = item;
    if (typeof file !== "string" || file === "" || typeof id !== "string" || id === "") return null;
    if (!oneOf(SWAP_OUTCOMES, outcome) || typeof headPassed !== "boolean") return null;
    outcomes[outcome] += 1;
    if (headPassed && (outcome === "assertion-failed" || outcome === "exception-failed")) proving = true;
  }
  if (result === "proof" && !proving) return null;
  return {
    result,
    reason: SWAP_RESULTS_WITH_REASON.has(result) ? (reason as SwapSummary["reason"]) : null,
    runner: runner === undefined ? null : runner,
    lockfileChanged,
    outcomes,
    truncated,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
