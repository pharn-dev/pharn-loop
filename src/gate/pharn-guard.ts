import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { CheckPort, CheckRequest, CheckResult } from "../driver/ports.js";
import { FILE_MODE, readRegularFile } from "../driver/run-store.js";
import type { PersonFix } from "../driver/state.js";
import { createGit, judgeEnv, lstatIfPresent, realpathIfPresent } from "../git.js";
import { runStep } from "../process.js";
import { escapeControlCharacters, shown, shownInAscii } from "../text.js";
import { type GitDir, makeGitDir, readThroughCopy } from "./git-dir.js";
import { isAncestor } from "./git-read.js";
import { hiddenFiles } from "./hidden-text.js";
import { shellWord } from "./shell.js";
import { type StaleFile, staleCoverage, tooLargeToCompare } from "./stale-coverage.js";

// The check after a green round of gate commands: pharn-guard, called as its published command at the version this
// package pins as a dependency, never imported (its packages other than the command are private). It is started with
// node from the dependency's own `bin`, so no command on the PATH can stand in for it; of the three commands the
// package installs, `pharn-guard` and its old names `pharn-gate` and `pharn-ci`, the one named after the package is
// started. Its command is built from the
// run's base commit, coverage path and JUnit paths only: no task text and no agent output reaches it. It answers with
// its exit code, 0 pass or warn, 1 fail, 2 a usage or runtime error, and the driver decides from that and the fields the
// port sets.
// Its JSON report is kept in the run's directory, never read by the driver. The port reads two things in it. The first
// is the fix objects of what made the check fail (`redFixes`): each is checked against the shape pharn-guard documents,
// then handed on as a line of JSON for the next fix turn, the lines no test ran named in it, and one that only a person
// can do is reported as `needsPerson`, which ends the run. The second is whether there was a change at all. At entry the work tree is the
// base, so there is no change to measure, and pharn-guard says so with DIFF_UNAVAILABLE: an error, and exit 1, when the
// base sets a coverage threshold or test integrity in block mode. A failed check whose only errors are that one is
// `noChange`, which the driver accepts at entry only.
// pharn-guard only warns when the coverage report is missing or empty, so the port looks for it first and, without one,
// does not start pharn-guard and says so: no round is green without the coverage the gate commands must write. So that
// the report is one this round's commands wrote, not one an earlier round, the base commit or the agent left, the driver
// has the port remove it before the first command of every round (`clearCoverage`). Only a real file inside the
// worktree, its directories' symbolic links resolved, is removed or read: a symbolic link, or a path reached through a
// link out of the worktree, counts as missing.
// Test integrity runs in block mode in every check: the loop's own call says so, and `.pharn/ci.yml` at the base can only
// tighten it, so neither the base nor the run's commits lower it. On top of it, unless the base's loop configuration
// turns it off, the strict policy raises the signals that only warn in block mode to block (STRICT_POLICY). pharn-guard
// reads a policy only from a file inside the repository, so the port writes it into the worktree just before the check
// and removes it once the check ends: no agent turn, gate command or commit sees it. A path the base or the run's
// commits hold, one that is not a regular file, or a file whose name differs from it only in case, is never written
// over: the check does not start. Something at that path the port cannot remove after the check makes the check's end
// unread. The port also reads the findings of the report that only warn (`warnings`), as data for the run's summary.
// A new report is not enough: one a command copied from the base commit is new too. At entry the port keeps the base
// round's report in the run's directory; after a round it holds the report against it (`staleCoverage`), and when the
// report was not written for a changed source file, it does not start pharn-guard and names the file and its added lines
// as fixes, so the fix turn gets them. When git cannot say what the run changed, or cannot show a changed source file,
// the port cannot tell: it says why on the output and does not start pharn-guard, and the check is not judged.
// pharn-guard, and the port's own git calls about the change, read the run through a git directory made for the check
// (git-dir.ts): 0.17.0 passes git --no-textconv, but nothing against `core.fsmonitor`, a command git runs, and an agent
// turn can set it, and more, in the git directory its worktree shares with the repository. Its objects are the
// repository's own, as the command line found them: the run's worktree can name another git directory, through files a
// turn can write.
// They are read through a copy of the base's and HEAD's objects that git wrote from their content: an object an agent
// turn or a gate command stored under another object's id there leaves the check not judged, and pharn-guard does not
// start.
// Its `shallow` file is the repository's too, as the check starts, which a gate command can have written: so before
// anything else, at entry too, the port asks git there whether HEAD descends from the base it compares with. When it
// does not, the merge base pharn-guard compares from is older than the base, and what the base commit added could go
// unseen: the port does not start pharn-guard, and the check is not judged (CORE-1343).

export const PHARN_GUARD_PACKAGE = "pharn-guard";

/** The version of pharn-guard the run calls: the exact version of the dependency in package.json. */
export const PHARN_GUARD_VERSION = "0.19.0";

/**
 * The configuration file pharn-guard reads, relative to the repository root: the only one pharn-guard 0.17.0 names. It
 * reads it from the commit `--base` names, so a run's change to it is not read.
 */
export const PHARN_GUARD_CONFIG = ".pharn/ci.yml";

/**
 * The test-integrity mode of every check: block, so a deleted, skipped or emptied test fails it. pharn-guard merges it
 * with `test_integrity.mode` in `.pharn/ci.yml` to the stricter value, and block is the strictest.
 */
export const TEST_INTEGRITY_MODE = "block";

/**
 * Where the check port writes the strict policy, relative to the worktree: pharn-guard reads a policy file only inside
 * the repository. It is there only while the check runs.
 */
export const STRICT_POLICY_FILE = ".pharn-loop-policy.json";

/**
 * The strict policy: the test-integrity part of pharn-guard's `examples/policy-strict.json` at 0.17.0. It raises to block
 * a weakened matcher (TI06) and a mocked module under test (TI12), which only warn in block mode, and keeps an expected
 * value edited to match (TI07) and an assertion that always passes (TI17) at block. A policy file can only tighten.
 */
export const STRICT_POLICY = {
  version: 1,
  test_integrity: {
    mode: TEST_INTEGRITY_MODE,
    signals: { TI06: "block", TI07: "block", TI12: "block", TI17: "block" },
  },
} as const;

/** The signals the strict policy raises, as the run's summary names them. */
export const STRICT_SIGNALS = Object.keys(STRICT_POLICY.test_integrity.signals);

/** Starts the pinned pharn-guard: node, and the `bin` of the dependency. */
export function pharnGuardArgv(): [string, ...string[]] {
  const manifestPath = createRequire(import.meta.url).resolve(`${PHARN_GUARD_PACKAGE}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin?: unknown };
  const bins = manifest.bin;
  const bin =
    typeof bins === "string"
      ? bins
      : typeof bins === "object" && bins !== null
        ? (bins as Record<string, unknown>)[PHARN_GUARD_PACKAGE]
        : undefined;
  if (typeof bin !== "string")
    throw new Error(`the ${PHARN_GUARD_PACKAGE} package at ${manifestPath} names no command`);
  return [process.execPath, join(dirname(manifestPath), bin)];
}

/**
 * The arguments of the check: the run's base, a JSON report, the coverage report the gate commands wrote, each JUnit
 * file they write, test integrity in block mode, and the policy file when there is one. pharn-guard reports a JUnit file
 * in its flaky section, and only warns when none is found.
 */
export function checkArgs(
  base: string,
  coverage: string,
  junit: readonly string[],
  policy: string | null = null,
): string[] {
  return [
    "check",
    "--base",
    base,
    "--format",
    "json",
    "--coverage",
    coverage,
    ...junit.flatMap((path) => ["--junit", path]),
    "--test-integrity",
    TEST_INTEGRITY_MODE,
    ...(policy === null ? [] : ["--policy-file", policy]),
  ];
}

/**
 * The check as the run's steps name it, with its pinned version: a command line that `npx` runs as it stands. It names
 * no policy file: the file is there only while the driver's check runs, so an agent that ran the command with one would
 * get a usage error.
 */
export function checkCommand(base: string, coverage: string, junit: readonly string[]): string {
  return [`${PHARN_GUARD_PACKAGE}@${PHARN_GUARD_VERSION}`, ...checkArgs(base, coverage, junit)]
    .map(shellWord)
    .join(" ");
}

/** The version the pharn-guard that `argv` starts prints, or null when it does not answer. */
export function installedVersion(argv: readonly [string, ...string[]], env: NodeJS.ProcessEnv): string | null {
  const [program, ...args] = argv;
  const result = spawnSync(program, [...args, "--version"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 60_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * The check port: pharn-guard started by `argv`, in a process group of its own under its time limit, with no standard
 * input. Its standard output, the JSON report, goes to the report file only, which the step's record names; its
 * standard error goes to the output. `repository` is the absolute path of the repository's git directory, where the
 * squash reads the run's commits: the check reads their objects there.
 */
export function createCheckPort(
  inherited: NodeJS.ProcessEnv,
  argv: readonly [string, ...string[]],
  repository: string,
): CheckPort {
  const env = judgeEnv(inherited);
  /**
   * The check of a round whose coverage report is at `coverage`, every git of it but placePolicy's through `git`, whose
   * copy lacks the objects `missing` names, which the repository does not hold: pharn-guard does not start then. The
   * stale-coverage check, which reads the copy too, says so first when it reads one of them.
   */
  const check = async (
    request: CheckRequest,
    coverage: string,
    git: GitDir,
    missing: readonly string[],
  ): Promise<CheckResult> => {
    // Every judge compares the run from the merge base of its base and HEAD: one before the base would hide what the
    // base commit added from it (CORE-1343).
    const notHeld = whyNotHeld(git, request.cwd, request.base);
    if (notHeld !== null) {
      request.output(`pharn-loop: ${notHeld}\n`);
      return notJudged(notHeld);
    }
    // At entry, the digest of the report kept for later checks: every result from here on carries it to the driver.
    let kept: string | null = null;
    if (request.entry) {
      // No later round could be held against a report too large to compare, or one that cannot be read, such as one over
      // 2 GiB that is not lcov: the run ends here, before any agent turn.
      try {
        const large = tooLargeToCompare(coverage);
        if (large !== null) throw new Error(large);
        kept = keepBaseCoverage(coverage, request.baseCoverage);
      } catch (error) {
        const why = `cannot hold a later round's coverage report against the base round's, ${JSON.stringify(request.coverage)}: ${messageOf(error)}`;
        request.output(`pharn-loop: ${why}\n`);
        return notJudged(why);
      }
    }
    const done = (result: CheckResult): CheckResult => (kept === null ? result : { ...result, keptCoverage: kept });
    if (!request.entry) {
      // The kept report is under the git directory, which an agent turn can write: only the one the check at entry kept,
      // by the digest the run's state holds, is read, and only once (CORE-1367).
      const baseReport = keptReport(request);
      if (typeof baseReport === "string") {
        request.output(`pharn-loop: ${baseReport}\n`);
        return notJudged(baseReport);
      }
      let stale: StaleFile[];
      try {
        stale = staleCoverage({
          env: git.env,
          cwd: request.cwd,
          base: request.base,
          report: coverage,
          baseReport,
        });
      } catch (error) {
        // A report no rule could hold against the base round's is not handed to pharn-guard: it would pass a copy.
        const why = `cannot tell whether the coverage report ${JSON.stringify(request.coverage)} was written for the run's change: ${messageOf(error)}`;
        request.output(`pharn-loop: ${why}\n`);
        return notJudged(why);
      }
      if (stale.length > 0) {
        const why = whyStale(request.coverage, stale);
        request.output(`pharn-loop: ${escapeControlCharacters(why)}\n`);
        return {
          spawnError: why,
          timedOut: false,
          report: null,
          coverageMissing: false,
          coverageStale: true,
          noChange: false,
          fixes: stale.map(({ path, lines, as }) =>
            as === undefined
              ? fixLine({ kind: "add-test", target: `${path}:${rangesOf(lines)}`, hint: STALE_HINT })
              : misnamedFix(path, as),
          ),
          needsPerson: null,
          warnings: [],
        };
      }
    }
    if (missing.length > 0) {
      const named = namedObjects(missing);
      const why = `the repository does not hold git's objects ${named} that the check reads, and the check fetches nothing`;
      request.output(`pharn-loop: ${why}\n`);
      return done(notJudged(why));
    }
    const notPlaced = request.policy === null ? null : placePolicy(env, request.cwd, request.policy);
    if (notPlaced !== null) return done(notJudged(notPlaced));
    let outcome: Awaited<ReturnType<typeof runStep>>;
    let notRemoved: string | null = null;
    try {
      outcome = await runStep({
        who: "the check",
        say: request.output,
        argv: [...argv, ...checkArgs(request.base, request.coverage, request.junit, request.policy)],
        cwd: request.cwd,
        env: git.env,
        stdin: "ignore",
        output: request.output,
        echoStdout: false,
        onStart: request.onStart,
        transcript: request.reportPath,
        timeoutMs: request.timeoutMs,
      });
    } finally {
      // The policy goes as the check ends, whatever its end: the work tree is again the one the step before left.
      if (request.policy !== null) notRemoved = removePolicy(request.cwd, request.policy);
    }
    // Something at the policy's path that cannot be removed leaves a work tree no step left: the check is not judged.
    if (notRemoved !== null) return done(notJudged(notRemoved));
    const { left } = outcome;
    if (left !== undefined) return done({ ...notJudged(left.why), timedOut: outcome.timedOut, left });
    if (!("exitCode" in outcome)) return done(notJudged(outcome.spawnError));
    // A check that printed nothing wrote no report: the empty file is removed, and the step names none.
    let report = outcome.transcript;
    if (report !== null && !hasReport(report)) {
      rmSync(report, { force: true });
      report = null;
    }
    // Only exit 1 says that the change is red: a report next to any other exit, or cut short by a kill, is not read.
    const red = !outcome.timedOut && outcome.exitCode === 1 ? report : null;
    // A pass counts only when git showed pharn-guard the text of what the run changed. At entry nothing is changed.
    if (!request.entry && !outcome.timedOut && outcome.exitCode === 0) {
      const unread = whyNotRead({ git, cwd: request.cwd, base: request.base });
      if (unread !== null) {
        request.output(`pharn-loop: ${unread}\n`);
        return { ...notJudged(unread), report };
      }
    }
    // Exit 0 or 1 is a verdict, and its report lists what only warned.
    const judged = !outcome.timedOut && (outcome.exitCode === 0 || outcome.exitCode === 1) ? report : null;
    return done({
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      report,
      coverageMissing: false,
      coverageStale: false,
      noChange: red !== null && failsForNoChangeOnly(red),
      ...(red === null ? NO_FIXES : redFixes(red)),
      warnings: judged === null ? [] : warnFindings(judged),
    });
  };
  return {
    clear: clearCoverage,
    run: async (request) => {
      const coverage = readableReportInside(request.cwd, request.coverage);
      if (coverage === null || !hasReport(coverage)) {
        return {
          spawnError: `the coverage report ${JSON.stringify(request.coverage)} is missing or empty`,
          timedOut: false,
          report: null,
          coverageMissing: true,
          coverageStale: false,
          noChange: false,
          ...NO_FIXES,
          warnings: [],
        };
      }
      // Made for this check alone: what an agent turn or a gate command wrote to the repository's is not read.
      let made: GitDir;
      try {
        made = makeGitDir(env, request.cwd, repository);
      } catch (error) {
        const why = `cannot make the git directory the check reads the run through: ${messageOf(error)}`;
        request.output(`pharn-loop: ${why}\n`);
        return notJudged(why);
      }
      try {
        // Its objects are a copy that git wrote from their content: one stored under another object's id is not read.
        let copied: Awaited<ReturnType<typeof readThroughCopy>>;
        try {
          copied = await readThroughCopy(made, request.cwd, request.base);
        } catch (error) {
          const why = `cannot copy the objects the check reads: ${messageOf(error)}`;
          request.output(`pharn-loop: ${why}\n`);
          return notJudged(why);
        }
        if ("mismatched" in copied) {
          const why = `git's objects ${namedObjects(copied.mismatched)} do not hold what their ids name`;
          request.output(`pharn-loop: ${why}\n`);
          return notJudged(why);
        }
        return await check(request, coverage, copied.git, copied.missing);
      } finally {
        made.remove();
      }
    },
  };
}

/**
 * Why the check does not judge the run: in the history it reads through `git`, the repository's `shallow` file read as
 * it is, HEAD does not descend from `base`. Null when it does, and when git cannot say, so that pharn-guard, which asks
 * the same git, fails on its own.
 */
function whyNotHeld(git: GitDir, cwd: string, base: string): string | null {
  if (isAncestor(cwd, git.env, base, "HEAD") !== false) return null;
  return (
    `HEAD does not descend from ${base}, the commit the check compares the run with, in the history the check reads, ` +
    "so pharn-guard would judge another change than the run's commits make on it"
  );
}

/** Why pharn-guard's pass does not count: git hid the text of files the run changed, or cannot say; null when it does. */
function whyNotRead(request: { git: GitDir; cwd: string; base: string }): string | null {
  let hidden: string[];
  try {
    hidden = hiddenFiles(request);
  } catch (error) {
    return `cannot tell whether git showed pharn-guard the text of the files this run changed: ${messageOf(error)}`;
  }
  if (hidden.length === 0) return null;
  const named = hidden.slice(0, MAX_HIDDEN).map(shown);
  if (hidden.length > MAX_HIDDEN) named.push(`and ${hidden.length - MAX_HIDDEN} more`);
  return (
    `git showed pharn-guard no text of ${named.join(", ")}, so its pass does not count: ` +
    "a .gitattributes mark the base commit does not hold, or a NUL byte, makes git take the file for binary"
  );
}

/** The most files a check names that git showed without their text; past it, one more entry counts the rest. */
const MAX_HIDDEN = 20;

/** The most ids of objects a check names; past it, one more entry counts the rest. */
const MAX_OBJECTS = 20;

/** `ids` as a check names them: the first MAX_OBJECTS, then how many more. */
export function namedObjects(ids: readonly string[]): string {
  const named = ids.slice(0, MAX_OBJECTS);
  if (ids.length > MAX_OBJECTS) named.push(`and ${ids.length - MAX_OBJECTS} more`);
  return named.join(", ");
}

/** The result of a check that did not run, or whose end is not read, for `spawnError`. */
function notJudged(spawnError: string): CheckResult {
  return {
    spawnError,
    timedOut: false,
    report: null,
    coverageMissing: false,
    coverageStale: false,
    noChange: false,
    ...NO_FIXES,
    warnings: [],
  };
}

/** How a message names the policy's path, `policy`, and what it is for. */
function policyTaken(policy: string): string {
  return `${JSON.stringify(policy)}, where the loop writes its strict test-integrity policy for the check`;
}

/**
 * Writes the strict policy at `policy`, relative to `cwd`, for the check to read, or says why it does not: the base or
 * the run's commits hold that path, or something there is not a regular file, or is a file whose name differs from it
 * only in case or Unicode normalization (on a file system that folds them, it may be a file the commits hold). A
 * regular file of that exact name the commits do not hold is one a check that was killed left there, or one git
 * ignores: it is replaced. The file is created, never written through a link.
 */
export function placePolicy(env: NodeJS.ProcessEnv, cwd: string, policy: string): string | null {
  const taken = policyTaken(policy);
  try {
    // At entry HEAD is the base: the run has no commit yet.
    if (createGit(env).showFile(cwd, "HEAD", policy) !== null) return `the base or the run's commits hold ${taken}`;
  } catch (error) {
    return `cannot tell whether the base or the run's commits hold ${taken}: ${messageOf(error)}`;
  }
  const path = join(cwd, policy);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) return `something that is not a regular file is at ${taken}`;
  // git looks the path up by its exact name, the file system may not: a file found under another name is not replaced.
  if (stat !== undefined && !readdirSync(dirname(path)).includes(basename(path))) {
    return `a file whose name differs only in case or normalization is at ${taken}`;
  }
  try {
    rmSync(path, { force: true });
    writeFileSync(path, `${JSON.stringify(STRICT_POLICY)}\n`, { flag: "wx", mode: 0o444 });
  } catch (error) {
    return `cannot write ${taken}: ${messageOf(error)}`;
  }
  return null;
}

/**
 * Removes the policy at `policy`, relative to `cwd`, after the check, or says why it cannot: something a process left
 * running put there in its place, such as a directory.
 */
function removePolicy(cwd: string, policy: string): string | null {
  try {
    rmSync(join(cwd, policy), { force: true });
    return null;
  } catch (error) {
    return `the check ended, and ${policyTaken(policy)}, cannot be removed: ${messageOf(error)}`;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type RedFixes = Pick<CheckResult, "fixes" | "needsPerson">;

const NO_FIXES: RedFixes = { fixes: [], needsPerson: null };

/** The kinds of a fix object: `$defs.fix` of pharn-guard's schema/report.v2.json at 0.17.0. */
const FIX_KINDS: ReadonlySet<unknown> = new Set([
  "add-test",
  "restore-test",
  "restore-assertion",
  "revert-config",
  "remove-dependency",
  "request-review",
  "split-pr",
  "none",
]);

/** The longest hint of a fix object, in characters: the same schema's limit. */
const MAX_HINT_CHARS = 200;

/**
 * The longest line a fix object is handed on as, in bytes: half of what a fix prompt holds, so the first one always fits.
 * Only a path can make a line longer, a target or the name in misnamedHint, and is left out then: pharn-guard's hints have
 * a limit of their own.
 */
const MAX_FIX_BYTES = 2048;

/** pharn-guard's message for a change whose covered share is below the threshold. Its fix object names no file. */
const BELOW_THRESHOLD = "DIFF_COVERAGE_BELOW_THRESHOLD";

/** The most ranges of uncovered lines named for one file. */
const MAX_RANGES = 20;

/** The parts of the report that hold findings with a severity and a fix, and the list of findings in each. */
const FINDINGS = [
  ["testIntegrity", "signals"],
  ["policy", "violations"],
  ["injection", "signals"],
  ["dependencies", "signals"],
] as const;

/**
 * The fix objects of the JSON report at `path` that belong to what made the check fail: those of its messages of level
 * error, then those of its findings of severity block. A report also holds fixes for warnings and notes, which left the
 * check as it was: those are not red. Each fix is kept only in the shape pharn-guard documents, written as one line of
 * JSON, and once. The fix of a change below the coverage threshold points to "the report", which no agent gets: it is handed on
 * once for each file with uncovered lines, with those lines as its target, after the other fixes. `needsPerson` is what
 * only a person can do: a review before a split. It is decided from the kind alone, so a fix left out for its shape still
 * stops the run. A report that cannot be read, or that holds no such fix, gives none: the exit code alone makes the round
 * red.
 */
export function redFixes(path: string): RedFixes {
  let report: Record<string, unknown> | null;
  try {
    report = objectOf(JSON.parse(readRegularFile(path).toString("utf8")));
  } catch {
    return NO_FIXES;
  }
  if (report === null) return NO_FIXES;
  const red = entriesOf(report.messages).filter((message) => message.level === "error");
  for (const [part, list] of FINDINGS) {
    red.push(...entriesOf(objectOf(report[part])?.[list]).filter((finding) => finding.severity === "block"));
  }
  const lines = new Set<string>();
  const uncovered: string[] = [];
  const kinds = new Set<unknown>();
  for (const { code, fix } of red) {
    kinds.add(objectOf(fix)?.kind);
    const known = fixOf(fix);
    if (known === null) continue;
    const targets = code === BELOW_THRESHOLD && known.target === undefined ? uncoveredLines(report) : [];
    if (targets.length === 0) lines.add(fixLine(known));
    else uncovered.push(...targets.map((target) => fixLine({ ...known, target })));
  }
  for (const line of uncovered) lines.add(line);
  const needsPerson: PersonFix | null = kinds.has("request-review") ? "review" : kinds.has("split-pr") ? "split" : null;
  return { fixes: [...lines], needsPerson };
}

interface Fix {
  kind: string;
  target?: string;
  hint: string;
}

/** `fix` as one line of JSON, without its target when that makes the line longer than `MAX_FIX_BYTES`. */
function fixLine({ kind, target, hint }: Fix): string {
  const line = JSON.stringify({ kind, target, hint });
  return Buffer.byteLength(line) > MAX_FIX_BYTES ? JSON.stringify({ kind, hint }) : line;
}

/**
 * The added lines that no test ran, as the report lists them: `<path>:<ranges>` for each file that has some, such as
 * `src/a.js:3,7-9`. Past `MAX_RANGES` ranges the rest is `…`.
 */
function uncoveredLines(report: Record<string, unknown>): string[] {
  const targets: string[] = [];
  for (const { path, uncoveredLines: listed } of entriesOf(objectOf(report.diffCoverage)?.files)) {
    if (typeof path !== "string" || path === "" || !Array.isArray(listed)) continue;
    const lines = listed.filter((value) => Number.isSafeInteger(value)) as number[];
    if (lines.length === 0) continue;
    targets.push(`${path}:${rangesOf(lines)}`);
  }
  return targets;
}

/** `lines`, in order, as ranges such as `3,7-9`. Past `MAX_RANGES` ranges the rest is `…`. */
function rangesOf(lines: readonly number[]): string {
  const ranges: { from: number; to: number }[] = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last !== undefined && line === last.to + 1) last.to = line;
    else ranges.push({ from: line, to: line });
  }
  const named = ranges.slice(0, MAX_RANGES).map(({ from, to }) => (from === to ? `${from}` : `${from}-${to}`));
  if (ranges.length > MAX_RANGES) named.push("…");
  return named.join(",");
}

/** The hint of the fix for a changed source file the coverage report was not written for. */
export const STALE_HINT =
  "The coverage report has no record of these added lines: the gate commands must write it from this round's tests, not copy an old one. Run these lines from a test.";

/** `as`, which the coverage report calls the file at `path`: as escapes when the two differ in Unicode form alone. */
function calledName(path: string, as: string): string {
  return path.normalize() === as.normalize() ? shownInAscii(as) : shown(as);
}

/** The hint of the fix for a file of the commit that the coverage report names `as`. */
export function misnamedHint(path: string, as: string): string {
  return hintNaming(calledName(path, as));
}

/** The hint of misnamedHint, with `called` for the name the coverage report gives the file. */
function hintNaming(called: string): string {
  return (
    `The coverage report names this file ${called}, and git does not. Load it by git's name, the only one a ` +
    "case-sensitive file system finds. To rename it, or a directory git holds in two letter cases, use git mv."
  );
}

/**
 * The fix for the file of the commit at `path` that the coverage report names `as`, as one line. A name that makes the line
 * longer than `MAX_FIX_BYTES` goes before git's path does: the fix is to load the file by that path.
 */
function misnamedFix(path: string, as: string): string {
  const fix = { kind: "add-test", target: path, hint: misnamedHint(path, as) };
  if (Buffer.byteLength(JSON.stringify(fix)) <= MAX_FIX_BYTES) return fixLine(fix);
  return fixLine({ ...fix, hint: hintNaming("by a name too long to show here") });
}

/** The most files a check names that the coverage report names otherwise; past it, one more entry counts the rest. */
const MAX_MISNAMED = 20;

/** Why the coverage report `coverage` is not handed to pharn-guard: what each of `stale` says of it. */
function whyStale(coverage: string, stale: readonly StaleFile[]): string {
  const unrecorded = stale.filter(({ as }) => as === undefined).map(({ path }) => path);
  const all = stale.flatMap(({ path, as }) => (as === undefined ? [] : [`${shown(path)} as ${calledName(path, as)}`]));
  const misnamed = all.slice(0, MAX_MISNAMED);
  if (all.length > MAX_MISNAMED) misnamed.push(`and ${all.length - MAX_MISNAMED} more`);
  const parts = [
    ...(unrecorded.length > 0 ? [`has no record for the lines this run added to ${unrecorded.join(", ")}`] : []),
    ...(misnamed.length > 0 ? [`names ${misnamed.join(", ")}, which the run's commits do not hold`] : []),
  ];
  return `the coverage report ${JSON.stringify(coverage)} ${parts.join(", and ")}`;
}

/** `value` as a fix object in the documented shape, or null: a known kind, a hint, maybe a target, and nothing else. */
function fixOf(value: unknown): Fix | null {
  const fix = objectOf(value);
  if (fix === null) return null;
  const { kind, target, hint, ...rest } = fix;
  if (Object.keys(rest).length > 0 || typeof kind !== "string" || !FIX_KINDS.has(kind)) return null;
  if (typeof hint !== "string" || hint === "" || [...hint].length > MAX_HINT_CHARS) return null;
  if (target === undefined) return { kind, hint };
  return typeof target === "string" ? { kind, target, hint } : null;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The objects in `value` when it is a list; none when it is not. */
function entriesOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(objectOf).filter((entry) => entry !== null);
}

/** The most findings that only warned a run's summary lists for one check; past it, one more entry counts the rest. */
export const MAX_WARNINGS = 20;

/** The id of a finding as pharn-guard's report schema writes them: TI02, P07, PI03, D04. */
const FINDING_ID = /^[A-Z]{1,4}[0-9]{1,4}$/;

/**
 * The findings of the JSON report at `path` that only warned, each as its id and where it is: `TI12 src/a.test.ts:3`,
 * or the id alone when the finding names no path. At most MAX_WARNINGS, then `and <n> more`. A finding with an id that
 * does not have the schema's shape is left out. None when the report cannot be read. Data for the run's summary: the
 * driver never reads them.
 */
export function warnFindings(path: string): string[] {
  let report: Record<string, unknown> | null;
  try {
    report = objectOf(JSON.parse(readRegularFile(path).toString("utf8")));
  } catch {
    return [];
  }
  if (report === null) return [];
  const found: string[] = [];
  for (const [part, list] of FINDINGS) {
    for (const finding of entriesOf(objectOf(report[part])?.[list])) {
      const { id, severity, path: where, line } = finding;
      if (severity !== "warn" || typeof id !== "string" || !FINDING_ID.test(id)) continue;
      if (typeof where !== "string" || where === "") found.push(id);
      else found.push(Number.isSafeInteger(line) ? `${id} ${where}:${line as number}` : `${id} ${where}`);
    }
  }
  if (found.length <= MAX_WARNINGS) return found;
  return [...found.slice(0, MAX_WARNINGS), `and ${found.length - MAX_WARNINGS} more`];
}

/** pharn-guard's message for a diff it could not compute, such as one from the base to itself. */
const DIFF_UNAVAILABLE = "DIFF_UNAVAILABLE";

/**
 * True when the JSON report at `path` fails the check for no reason but a diff that could not be computed: its verdict is
 * fail, and every message of level error, one at least, is DIFF_UNAVAILABLE. A report that cannot be read, or that has
 * another error, is false.
 */
export function failsForNoChangeOnly(path: string): boolean {
  let report: unknown;
  try {
    report = JSON.parse(readRegularFile(path).toString("utf8"));
  } catch {
    return false;
  }
  if (typeof report !== "object" || report === null) return false;
  const { verdict, messages } = report as { verdict?: unknown; messages?: unknown };
  if (verdict !== "fail" || !Array.isArray(messages)) return false;
  const errors = messages.filter(
    (message) => typeof message !== "object" || message === null || (message as { level?: unknown }).level === "error",
  );
  return errors.length > 0 && errors.every((message) => (message as { code?: unknown }).code === DIFF_UNAVAILABLE);
}

/**
 * Keeps a copy of the base round's coverage report, at `coverage`, in `kept`, readable by the run's user only: what
 * `staleCoverage` holds a later round's report against. Returns the SHA-256 digest of the bytes it wrote, as hex.
 */
function keepBaseCoverage(coverage: string, kept: string): string {
  const bytes = readFileSync(coverage);
  writeFileSync(kept, bytes, { mode: FILE_MODE });
  chmodSync(kept, FILE_MODE);
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The bytes of the base round's coverage report a later check holds its own against: those the check at entry kept,
 * read once, or null when the run's state names none. Why the check is not judged, when the kept file is gone, is not a
 * regular file (a FIFO or a symbolic link put in its place included), cannot be read, or holds other bytes than the
 * digest says.
 */
function keptReport(request: { baseCoverage: string; baseCoverageDigest: string | null }): Buffer | null | string {
  if (request.baseCoverageDigest === null) return null;
  let bytes: Buffer | null;
  try {
    // A FIFO or a link put in its place is not read: it would hold the driver, or lead elsewhere.
    bytes = readRegularFile(request.baseCoverage);
  } catch {
    bytes = null;
  }
  if (bytes !== null && createHash("sha256").update(bytes).digest("hex") === request.baseCoverageDigest) return bytes;
  return (
    `the base round's coverage report kept at ${request.baseCoverage} is not the one the check at entry kept: ` +
    "something removed or rewrote it, so the coverage report cannot be held against it"
  );
}

/**
 * Removes the coverage report at `coverage`, relative to `cwd`, when it is a file inside `cwd`: before a round, so the
 * check reads only a report the round's commands wrote. A directory there, or a report outside `cwd`, is left as it is.
 */
export function clearCoverage(request: { cwd: string; coverage: string }): void {
  const path = reportInside(request.cwd, request.coverage);
  if (path === null) return;
  // lstat: a symbolic link is removed itself, never what it points to. A file where the report's directory should be
  // means there is no report; a directory that cannot be searched throws.
  const stat = lstatIfPresent(path);
  if (stat !== undefined && !stat.isDirectory()) rmSync(path, { force: true });
}

/**
 * The path of the coverage report at `coverage`, relative to `cwd`, with its directory's symbolic links resolved, when
 * that directory is inside `cwd`; null when it is not, or does not exist, so there is no report there. A directory above
 * the report that cannot be searched throws: whether a report is there cannot be told.
 */
export function reportInside(cwd: string, coverage: string): string | null {
  if (isAbsolute(coverage)) return null;
  const path = join(cwd, coverage);
  const root = realpathIfPresent(cwd);
  const dir = realpathIfPresent(dirname(path));
  if (root === undefined || dir === undefined) return null;
  const inside = relative(root, dir);
  // Outside only when the first component is `..`: a directory named `..cache` is inside.
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  return join(dir, basename(path));
}

/**
 * The report at `coverage`, as `reportInside` says, or null when a directory above it cannot be searched: a report that
 * cannot be read counts as one that is not there, as `hasReport` counts it.
 */
function readableReportInside(cwd: string, coverage: string): string | null {
  try {
    return reportInside(cwd, coverage);
  } catch {
    return null;
  }
}

/**
 * True when `path` is a file that is not empty and not a symbolic link. A link is not the report: `stat` would follow
 * it to a file outside the worktree, or to one an earlier round left.
 */
function hasReport(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
