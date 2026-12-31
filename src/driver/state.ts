import { isAbsolute } from "node:path";
import { isRunId } from "./run-id.js";
import { CAUSES, isCause, isStop, type StopReason } from "./stops.js";

// The state of one run: one JSON file under the git directory, the only record the driver keeps besides its log. The
// driver resumes from it, so it is validated field by field before anything is read from it.

export const STATE_VERSION = 37;

/**
 * The most questions a build turn's reply holds, and the most characters of each: `maxItems` and `maxLength` in
 * `schema/pharn-loop-reply.v1.json`, which a test holds equal to these.
 */
export const MAX_QUESTIONS = 5;
export const MAX_QUESTION_CHARS = 500;

/**
 * The longest time limit of one agent turn, in milliseconds: the longest delay a timer of the runtime waits. Past it
 * the timer fires at once, and the turn would be killed as it starts.
 */
export const MAX_AGENT_TIMEOUT_MS = 2_147_483_647;

/**
 * Where a run executes, one value fixed at entry and never read again: `local` on a machine a person uses, `ci` on a
 * runner a CI service gives one job and then discards, `hosted` on a runner Pharn hosts. The command line decides it
 * from its own environment before the run is made (src/place.ts says what it trusts); `hosted` comes only from the
 * hosted entry (CORE-810), which does not exist yet, so no run can have it today.
 */
export const PLACES = ["local", "ci", "hosted"] as const;
export type Place = (typeof PLACES)[number];

export const PHASES = [
  "setup",
  "entry",
  "test",
  "test-run",
  "build",
  "gate",
  "check",
  "check-tests",
  "swap",
  "fix",
  "stopped",
] as const;
export type Phase = (typeof PHASES)[number];

/**
 * The kinds of step. `test` is the test turn, an agent turn that writes the tests and nothing else; `test-run` is the
 * test command the driver runs after it; `check-tests` is the check run a second time after a green check, against the
 * test turn's commit, so that a build turn that weakens a test the test turn wrote is caught; `swap` is the swap check
 * after the last green check, which runs the tests the run added or changed on the base code.
 */
export const STEP_KINDS = [
  "setup",
  "entry",
  "test",
  "test-run",
  "build",
  "gate",
  "check",
  "check-tests",
  "swap",
  "fix",
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** The steps that are agent turns. */
export const AGENT_TURNS: ReadonlySet<StepKind> = new Set(["test", "build", "fix"]);

/** True when `kind` is an agent turn: the test turn, the build turn or a fix turn. */
export function isAgentTurn(kind: StepKind): boolean {
  return AGENT_TURNS.has(kind);
}

/** The values of the `testFirst` key: on where the project can run tests, always on, or off. */
export const TEST_FIRST_MODES = ["auto", "always", "never"] as const;
export type TestFirstMode = (typeof TEST_FIRST_MODES)[number];

/**
 * Why a run has no test turn: the key says never; no entry command wrote a JUnit report the run names; the test command
 * ran no test on the base; or the test turn answered that the task has no behaviour to test.
 */
export const TEST_FIRST_OFF = ["never", "no-test-command", "no-test-ran", "no-behaviour"] as const;
export type TestFirstOff = (typeof TEST_FIRST_OFF)[number];

/**
 * What the JUnit reports the run names held after a step, as the tests port counted them: the test cases, those that
 * failed, and of those, the ones red by an assertion and the ones red because the code under test does not exist yet.
 * A failure of any other kind, such as a test file that does not parse, is in `failed` and in neither of the two.
 */
export interface TestCounts {
  tests: number;
  failed: number;
  assertion: number;
  missing: number;
}

/**
 * How test-first ended for the run: off, and why; or red, with how many tests were red by an assertion and how many
 * because the code under test does not exist yet, and the test turn's commit, which the second check runs against.
 */
export type TestFirstResult =
  { kind: "off"; why: TestFirstOff } | { kind: "red"; assertion: number; missing: number; commit: string };

/**
 * Names that do not lead where an earlier run found them, since that run or what it left running can have moved a ref
 * (CORE-1661): the next run holds its change against where they led then, too. A ref can have several of these: a turn can put
 * back the ref that had a name, and have another one take the name.
 */
export interface EarlierRef {
  /** The ref that has the names now, or that had them when none does, or the name git finds it by, as latin1. */
  ref: string;
  /** The names, as latin1. */
  names: string[];
  /** Where they led then, null when they led nowhere. */
  was: string | null;
  /** Where the ref itself led then, null when it was not there. */
  led: string | null;
  /** True for a new tag, which `git describe` finds in the history of the run's branch alone. */
  inHistory?: true;
}

/** The run's test-first: its mode, read from the base, the test command the entry round found, and how it ended. */
export interface TestFirst {
  mode: TestFirstMode;
  /**
   * The index of the test command in `gates`: the first entry command after which a JUnit report the run names was
   * there. Null until one is found, and when none was.
   */
  command: number | null;
  /** How many test cases its report held on the base, null when no test command was found. */
  entryTests: number | null;
  /** Null until the run has a test turn that was red, or is known to have none. */
  result: TestFirstResult | null;
}

// The swap check's values. They are pharn-guard's, copied from the pinned bundle's `core/src/swap/types.ts`
// (`SWAP_RESULTS`, `SWAP_OUTCOMES`, `SWAP_REASONS`, `SWAP_RUNNERS`), and test/unit/swap.test.ts holds them equal to that
// bundle's: the swap check has one definition, in pharn-guard, and the loop defines none of its results. The loop maps
// a result to a stop and shows the rest.

/** The results of the swap check. Only `tests-do-not-detect-change` keeps a run from ending green. */
export const SWAP_RESULTS = ["proof", "tests-do-not-detect-change", "no-proof", "not-applicable"] as const;
export type SwapCheckResult = (typeof SWAP_RESULTS)[number];

/** How a changed test ran on the base code, one per test case of the swap report. */
export const SWAP_OUTCOMES = ["assertion-failed", "exception-failed", "passed", "cannot-run", "indeterminate"] as const;
export type SwapOutcome = (typeof SWAP_OUTCOMES)[number];

/** Why the result is `no-proof` or `not-applicable`. */
export const SWAP_REASONS = [
  "no-changed-test",
  "no-source-change",
  "runner-unknown",
  "no-head-case",
  "worktree-failed",
  "base-run-failed-to-start",
  "base-timeout",
  "cannot-run",
  "indeterminate",
  "no-comparable-case",
] as const;
export type SwapReason = (typeof SWAP_REASONS)[number];

/** The test runners the swap check knows. */
export const SWAP_RUNNERS = ["vitest", "jest", "pytest"] as const;
export type SwapRunner = (typeof SWAP_RUNNERS)[number];

/** The results that come with a reason: pharn-guard gives one for these two only. */
export const SWAP_RESULTS_WITH_REASON: ReadonlySet<SwapCheckResult> = new Set(["no-proof", "not-applicable"]);

/**
 * Why the loop did not call the swap check: its own words, never one of pharn-guard's results. No entry command wrote a
 * JUnit report the run names, so there is no test command; the test command is not one command that test files can be
 * added to; or the run changed a file that Git LFS or git-crypt keeps, which the base tree would hold as its pointer or
 * encrypted.
 */
export const SWAP_OFF = ["no-test-command", "not-one-command", "filtered-file"] as const;
export type SwapOff = (typeof SWAP_OFF)[number];
/** Those of them the swap port gives: the driver settles the first itself. */
export type SwapNotStarted = Exclude<SwapOff, "no-test-command">;

/**
 * The swap report as the swap port validated it: pharn-guard's result and reason, the runner it found, whether a
 * lockfile changed, and how many of the report's test cases had each outcome. Data the driver records; it decides from
 * `result` alone.
 */
export interface SwapSummary {
  result: SwapCheckResult;
  /** pharn-guard's reason, for `no-proof` and `not-applicable`; null for the other two. */
  reason: SwapReason | null;
  runner: SwapRunner | null;
  /** True when a lockfile changed: the base sources ran with the head's installed dependencies. */
  lockfileChanged: boolean;
  /** How many of the report's cases had each outcome. */
  outcomes: Record<SwapOutcome, number>;
  /** True when the report left cases out. */
  truncated: boolean;
}

/** How the swap check ended for a run: not called, and why; or checked, with its summary. */
export type SwapSettled = { kind: "off"; why: SwapOff } | ({ kind: "checked" } & SwapSummary);

/** What only a person can do about a red check, when the check asks for it: review the change, or split it. */
export const PERSON_FIXES = ["review", "split"] as const;
export type PersonFix = (typeof PERSON_FIXES)[number];

/**
 * What a run compares with its base after each step but the check: the package scripts the gate depends on, by name,
 * the keys of the root package.json that configure the gate's tools, and the patterns of the gate files. The command
 * line works it out from the base, and the `watchAfterSetup` port adds what the entry's setup command reaches in the
 * submodules it checked out; the driver passes it to the `gateChanges` port and never reads it.
 */
export interface GateWatch {
  scripts: string[];
  keys: string[];
  files: string[];
}

/** A step: one process the driver starts, the setup command, an agent turn, one gate command or the check. */
export interface Step {
  kind: StepKind;
  /**
   * The agent turn the step belongs to: 0 for the setup command and the gate at entry, then 1 for the build turn, the
   * setup command after it and its gate, and so on.
   */
  iteration: number;
  command: string;
  /** The step's time limit in milliseconds, or null for the setup command at entry, which has none. */
  timeoutMs: number | null;
}

/**
 * A step that has started and not finished. `pid` is set once its process has started, with its start time. Its command
 * runs only after that, so a step whose `pid` is null never ran.
 */
export interface InFlight extends Step {
  seq: number;
  pid: number | null;
  /** When the process `pid` started, so that a later process with the same id is not taken for it. */
  pidStart: string | null;
  startedAt: string;
  /**
   * The tree with the coverage report removed, recorded before the driver removes it, or null when this step does not
   * remove the report. Until the process starts, a resume accepts this tree or the one the previous step left. Once the
   * process has started, only this tree: the command runs after the report is gone.
   */
  workTree: string | null;
}

/**
 * What one agent turn used, as the agent reported it, or "unknown" when its output did not report it. A count the agent
 * did not report is never taken for 0. The cache and cost fields are null when the agent reports the tokens and not them.
 */
export type Usage =
  | {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      costUsd: number | null;
    }
  | "unknown";

/**
 * A finished step, as the log records it. `exitCode` is null when the process could not be spawned, or when the step was
 * interrupted: its driver was killed during it, so its end and its duration are not known.
 */
export interface StepRecord extends Step {
  seq: number;
  exitCode: number | null;
  spawnError: string | null;
  interrupted: boolean;
  durationMs: number | null;
  /** HEAD of the work tree after the step, null when it could not be read. */
  commit: string | null;
  /**
   * The tree the work tree held after the step (see `Git.tree`), null when it could not be read, and for an agent turn
   * that was interrupted or not committed: it is not read then.
   */
  tree: string | null;
  startedAt: string;
  /** True when the step was killed at its time limit. */
  timedOut: boolean;
  /** What an agent turn used. Null for a step that is not an agent turn, and for a turn that was interrupted. */
  usage: Usage | null;
  /** The agent's final message, null when its output held none or the step is not an agent turn. Data, never read. */
  finalMessage: string | null;
  /** Where the agent turn's transcript is, null when none was written or the step is not an agent turn. */
  transcript: string | null;
  /** Where the check's report is, null when none was written or the step is not the check. Data, never read. */
  report: string | null;
  /** True when the step was the check and it did not start, because the gate commands left no coverage report. */
  coverageMissing: boolean;
  /**
   * True when the step was the check and it did not start, because the coverage report holds no record of the lines the
   * run added to a source file it changed, or names a file of the commit in another letter case or Unicode form. Its fixes
   * name each file, and those lines.
   */
  coverageStale: boolean;
  /** True when the step was the check and it exited 1 only because there was no change to measure. */
  noChange: boolean;
  /**
   * Where the end of the command's output is, null when the step is not a gate or setup command after entry that was red,
   * or it printed nothing. Green output is never stored. Copied into the next fix prompt, never read otherwise.
   */
  output: string | null;
  /**
   * Where the fix objects of the check's report are, one JSON object per line, null when the step is not a check after
   * entry that was red, or its report held none. Copied into the next fix prompt, never read otherwise.
   */
  fixes: string | null;
  /** What the check asked of a person, null when it asked nothing only a person can do. */
  needsPerson: PersonFix | null;
  /**
   * The findings of the check's report that only warned, each as its code and where it is, as the check port gave them;
   * null for a step that is not the check, or whose report listed none. Data: shown in the run's summary, never read.
   */
  warnings: string[] | null;
  /**
   * The questions of a build turn that replied with them and changed no file, null for any other step. Data: shown by
   * `status` and copied into the run's answers, never read to decide.
   */
  questions: string[] | null;
  /**
   * For an entry command, before the test command is found, and for the test command run after the test turn, what the
   * JUnit reports the run names held after it, as the tests port counted them; null for any other step, and when there
   * was no report. Recorded and decided from as counts only.
   */
  tests: TestCounts | null;
  /**
   * True when the step was a test turn that exited 0, replied that the task has no behaviour to test, valid against
   * `schema/pharn-loop-reply.v1.json`, and changed no file. False for any other step.
   */
  untestable: boolean;
  /**
   * For a committed test turn, the files it changed that are not tests, by the rules pharn-guard uses for tests, as the
   * `nonTestFiles` port named them: empty when it changed tests only. Null for any other step. Data: shown in the stop,
   * only counted to decide.
   */
  nonTests: string[] | null;
  /**
   * For the setup command, an entry or gate command, or a committed agent turn, what the work tree then held changed of
   * the gate's definition from the base, each entry naming a package script or key, a file or an ignored file, as the
   * `gateChanges` port gave it: empty when nothing did. Null for the check, for a turn that asked questions, for an
   * interrupted turn and when it could not be read. Data: shown in the stop, never read to decide.
   */
  gateChanges: string[] | null;
  /**
   * For an entry or gate command, and the test command after the test turn, the files it changed in the work tree that
   * git does not ignore, a report the run names included, as the `changedFiles` port named them: empty when it changed
   * none. For the setup command of a later round, the same, with the files of the commit it left off the disk, as the
   * `leftOutFiles` port named them. Null for any other step, for a command that did not start, and when it could not be
   * read. Data: shown in the stop, only counted to decide.
   */
  changedFiles: string[] | null;
  /**
   * For a committed build or fix turn, the submodules whose directory then held other files than the turn's commit
   * records for them, and other than they held just before the run's first agent turn, as the `unrecordedSubmodules` port
   * named them: empty when none did. For the setup command of a later round, the checked-out submodules that then held a
   * file otherwise than their recorded commit does, and than just before that first turn, as the `alteredSubmodules` port
   * named them, but those in `notCheckedOut`. Null for any other step, a turn that asked questions or was not committed,
   * an interrupted turn, and when it could not be read. Data: shown in the stop and the next fix prompt, only counted to
   * decide.
   */
  unrecordedSubmodules: string[] | null;
  /**
   * For a committed build or fix turn, the submodules the turn's commit records that were then not checked out, and were
   * not so at the same recorded commit just before the run's first agent turn, as the `notCheckedOut` port named them:
   * empty when there was none. One that `unrecordedSubmodules` names, for the files in its directory, is left out. For
   * the setup command of a later round, the same: those it no longer checks out, whose index leaves a file off the
   * disk, or whose sparse checkout leaves out other files than it did then. Null for any other step, and where that is
   * null for a turn. Data: shown in the stop and the next fix prompt, only counted to decide.
   */
  notCheckedOut: string[] | null;
  /**
   * For an entry or gate command, and the test command after the test turn, the other files git does not ignore whose
   * stat it changed, as the `writtenFiles` port named them: it wrote them, and may have put their bytes back; and the
   * directories it moved away and back, each with a `/` at its end. Empty when there is none. Null for any other step,
   * for a command that did not start, and when it could not be read. Data: shown in the stop, only counted to decide.
   */
  writtenFiles: string[] | null;
  /**
   * For the swap check, its report as the swap port validated it; null for any other step, and when pharn-guard wrote
   * no report that validates. Recorded; the driver decides from its result alone.
   */
  swap: SwapSummary | null;
}

/** A person's answers to the questions a build turn asked, and those questions. */
export interface Answers {
  /** The questions, as the build turn that asked them recorded them. */
  questions: string[];
  /** The answers, as the person gave them. Data: written into every later prompt, never read. */
  text: string;
}

/** One finished command of the current entry or gate round. */
export interface RoundEntry {
  exitCode: number;
  /** True when the command was killed at its time limit: it is unmeasured, never green. */
  timedOut: boolean;
  durationMs: number;
}

/** The kinds of sandbox a gate command runs in: macOS's `sandbox-exec` and Linux's bubblewrap. */
export const SANDBOX_KINDS = ["sandbox-exec", "bwrap"] as const;
export type SandboxKind = (typeof SANDBOX_KINDS)[number];

/** The sandbox the gate commands run in, as `run` found it: its kind and the program, by its absolute path. */
export interface GateSandbox {
  kind: SandboxKind;
  program: string;
}

/** The check that runs after a green round of gate commands, as the command line set it up. */
export interface Checker {
  /** The version of the check's tool, pinned by the command line. */
  version: string;
  /**
   * The check as the steps name it. The driver passes the run's base, coverage and JUnit paths to the check port, never
   * this.
   */
  command: string;
  /**
   * Where the check port puts the strict test-integrity policy while the check runs, relative to the worktree, or null
   * when the base's configuration turned the strict policy off. The driver passes it to the check port, and a resume
   * does not count a policy file a killed check left as a change of the work tree.
   */
  policy: string | null;
}

/** A file of the base that git's checkout wrote as other bytes than its blob, through a filter. */
export interface ConvertedFile {
  /** The filter the base's own `.gitattributes` give the file. */
  filter: string;
  /** The id of the file's blob. */
  blob: string;
  /** The SHA-256, as hex, and the size of the bytes the checkout wrote. */
  sha256: string;
  size: number;
}

/**
 * What git converts in the base through the filters its own `.gitattributes` name, read before the run's first step
 * (CORE-1369). The command line reads it; the driver passes it to the ports and never reads it.
 */
export interface Conversions {
  /**
   * Each setting of those filters, and of those git's configuration outside the repository defines, that Git LFS and
   * git-crypt set up themselves, `filter.<name>.<key>`, with its value.
   */
  filters: Record<string, string>;
  /** Each such file by its path, but one that holds the content a Git LFS pointer names. */
  files: Record<string, ConvertedFile>;
  /** The SHA-256, as hex, of each git-crypt key file those filters read, by the key's name. */
  keys: Record<string, string>;
}

/** One of the repository's hooks, git settings or files they name, as a run records it (src/gate/git-settings.ts). */
export interface GitSetting {
  /** A hash of all that counts of it. */
  hash: string;
  /** What it is, as text for people: no value that may hold a secret. */
  shows: string;
  /**
   * Which change of it stops no run: that it is gone, or that it is new or gone, as what a setting names comes and goes with
   * the setting, which counts itself. null when each stops one.
   */
  passes: "added or removed" | "removed" | null;
  /**
   * What of it a round's start removes from the run's work tree: a hook that git ignores there, or a file of settings with
   * all it sets. null for what stays.
   */
  goes: "hook" | "file" | null;
  /**
   * The whole name of a file whose key holds only the start of its path (src/gate/git-settings.ts): one that was there, and
   * whose path nothing tells for a command with a secret argument. None for any other.
   */
  whole?: string;
}

export interface RunState {
  version: typeof STATE_VERSION;
  id: string;
  task: string;
  /**
   * The task's acceptance criteria, in order: the text of its checklist items, as the command line read them. Empty when
   * it has none. The prompt states them under the task.
   */
  criteria: string[];
  /** The commit the run started from. */
  base: string;
  /** The tree the work tree held when the run started. */
  baseTree: string;
  /** The run's own worktree, where the setup command, the agent and the gate run. */
  root: string;
  /** The run's branch, checked out in `root`, as a short name: `pharn-loop/<slug>-<suffix>`. */
  branch: string;
  /** The command run in the worktree before the entry gate and before each later round, or null when there is none. */
  setup: string | null;
  /** Which adapter starts the agent. The driver passes it to the agent port and never reads it. */
  adapter: string;
  /** The agent as the steps name it: the adapter's name, or the command of a command template. */
  agent: string;
  /** The model the run asks for, or null when the agent picks its own. The driver passes it to the agent port. */
  model: string | null;
  /**
   * True when the agent port reads the agent's final message, so a build turn may reply with questions and its prompt
   * says how. False for a command template, whose output is not read.
   */
  replies: boolean;
  /** The time limit of one agent turn. */
  agentTimeoutMs: number;
  /** Whether the run writes and sees its tests red before the build turn. */
  testFirst: TestFirst;
  /** Where the run executes, fixed at entry (`PLACES`). */
  where: Place;
  /**
   * True when no person who could answer the run is at hand while it goes on: in a CI job, or hosted, which is always
   * unattended. A run started on a host is attended: the person who started it answers its questions (`pharn-loop
   * answer`). Fixed at entry with `where`, and from the same facts: nothing the work tree or the agent writes.
   */
  unattended: boolean;
  /**
   * True when the run executes on a host because a person accepted that, for this run (`--accept-host-execution`) or
   * once for the repository (`hostAcceptedAt`): the only ways a `local` run starts. Never true for a run in a CI job or
   * hosted.
   */
  hostAccepted: boolean;
  /**
   * When the person accepted host execution for the repository, when that recorded acceptance started the run. Left out
   * when --accept-host-execution did, as in every state written before acceptances were recorded.
   */
  hostAcceptedAt?: string;
  gates: string[];
  /**
   * Directories, relative to the worktree, that go first on the PATH of each gate command, in order: none for `--gate`,
   * the project's `node_modules/.bin` for commands taken from package.json.
   */
  gatePath: string[];
  /** The coverage report the gate commands write, relative to the worktree. The check reads it. */
  coverage: string;
  /** What the run compares with its base after each step but the check. */
  watch: GateWatch;
  /** The filters of the base's own `.gitattributes`, and the files they convert, as they were before the first step. */
  conversions: Conversions;
  /**
   * The gate files git ignores in the work tree, each with a hash of its content, as they were before the run's first
   * agent turn; null until then. Each later comparison holds the work tree's against it.
   */
  ignoredGateFiles: Record<string, string> | null;
  /**
   * The repository's hooks and git settings, each by a key that `settingChanges` makes a name of, as the `gitSettings` port
   * gave them just before the run's first agent turn; null until then. Each agent turn, each later setup command and each
   * gate command is held against it (CORE-1577).
   */
  gitSettings: Record<string, GitSetting> | null;
  /**
   * The same for the submodules' git directories in the run's worktree, as they were just before the first gate command of
   * `iteration`, since a round makes them again: each gate command of that round is held against it. null until then.
   */
  submoduleSettings: { iteration: number; settings: Record<string, GitSetting> } | null;
  /**
   * What those that the last step changed were and are, a line for people each, as the `gitSettingChanges` port says it. Null
   * when that could not be read.
   */
  gitSettingChanges: string[] | null;
  /**
   * The objects of the base that a replace ref in the repository stood in for just before the run's first agent turn, each
   * with the one git showed, as the `replacedObjects` port gave them; null until then. They are the person's: the look at
   * the end finds only another (CORE-1534).
   */
  replacedBeforeTurns: Record<string, string> | null;
  /**
   * Where each ref of the repository led just before the run's first agent turn, as the `refs` port gave them; null until
   * then. A ref that then hides part of the run's change from a gate command that compares with it stops the run (CORE-1619).
   */
  refsBeforeTurns: Record<string, string> | null;
  /**
   * The names that then did not lead where a run before this one, or beside it, found them, as the `foundByRuns` port gave
   * them; empty until then. A ref that hides part of the change by where one of its names led stops the run too (CORE-1661).
   */
  refsEarlier: EarlierRef[];
  /** What those that the last step left hiding part of the change were and are, a line for people each. */
  refChanges: string[];
  /**
   * Each branch and tag that led elsewhere when the run ended than just before its first agent turn, and how many other refs
   * did, in words for people, as the `refsLeft` port gave them; empty until then. A turn, a command of the run, the person or
   * a tool of theirs moved them: the summary names them, and no run stops for them (CORE-1611).
   */
  refsMoved: string[];
  /**
   * The submodules whose directory held other files than the commit the work tree's commit would then record for them,
   * each with an id of that commit and what it held, as the `unrecordedSubmodules` port gave them just before the run's
   * first agent turn, against the tree that commit would hold; null until then. What the setup command left there is
   * not the agent's: a later turn counts only a submodule that holds other files than it held then, or the same files
   * while the turn's commit records another commit for it.
   */
  submodulesBeforeTurns: Record<string, string> | null;
  /**
   * The checked-out submodules that held a file otherwise than the commit the work tree's commit would then record for
   * them, by the bytes on disk, or where git tracked other files than that commit holds (CORE-1383), each with an id of that commit and what it held, as the `alteredSubmodules` port gave them
   * just before the run's first agent turn, against the tree that commit would hold; null until then. What the setup
   * command wrote there, such as the line ends a person's own configuration sets, is not the agent's: after a later
   * setup command only a submodule whose files are neither as committed nor as they were then counts.
   */
  alteredSubmodulesBeforeTurns: Record<string, string> | null;
  /**
   * The submodules that were not checked out, each with the commit the work tree's commit would then record for it, and
   * for one whose repository set a sparse checkout, a space and a hash of the paths of the files it left out, as the
   * `notCheckedOut` port gave them just before the run's first agent turn, against the tree that commit would hold;
   * null until then. What the setup command did not check out is not the agent's: a later turn counts only a submodule
   * that is not checked out and is not here, or is here with another commit than the turn's commit records for it, and a
   * later setup command also one that is here with another hash, with one and is no longer checked out, or with none and
   * is now sparse (CORE-1376).
   */
  notCheckedOutBeforeTurns: Record<string, string> | null;
  /**
   * The JUnit XML files the gate commands write, relative to the worktree: the check reads each one it finds for its
   * flaky section. None when the run names none.
   */
  junit: string[];
  /**
   * The git that judges the run, by the absolute path `run` found it at on its PATH: not where a link there leads, so a
   * git updated where it is goes on. Null when `run` had no PATH, so git was the system's own, by its name. `resume` and
   * `answer` run it too, and so does `clean`'s squash (CORE-1356); the driver never reads it.
   */
  git: string | null;
  /**
   * The sandbox each gate command runs in, which keeps it from moving the work tree's directories and those above it away
   * and back (CORE-1352), and from mounting over them (CORE-1392): the program `run` found and probed, by its absolute
   * path, which `resume` and `answer` probe again. Null when `gateSandbox` is false in the configuration at the base. The
   * driver reads only whether it is null: the gate port starts it.
   */
  gateSandbox: GateSandbox | null;
  /**
   * The SHA-256 digest, as hex, of the base round's coverage report the check at entry kept in the run's directory, which
   * later checks hold the round's report against; null until it kept one. The run's directory is under the git
   * directory, which an agent turn can write: a check whose kept report is gone or another is not judged (CORE-1367).
   */
  baseCoverage: string | null;
  /**
   * For each of `junit`, the SHA-256 digest, as hex, of the report as the test command last left it when it passed, at
   * entry first, which is kept in the run's directory for the swap check (CORE-1944); null for one that could not be kept
   * at entry, which the run never keeps. Absent until the entry round found that command, and in a run that an earlier
   * version drove that far.
   */
  keptJunit?: (string | null)[];
  checker: Checker;
  /** The time limit of each gate command at entry, before any duration is measured. */
  entryTimeoutMs: number;
  /** The shortest time limit of a gate command after entry: the limit taken from its entry duration is at least this. */
  gateFloorMs: number;
  /** The time limit of each gate command after entry, taken from its entry duration; null until entry is green. */
  gateTimeoutsMs: number[] | null;
  cap: number;
  phase: Phase;
  iteration: number;
  /**
   * What the driver of the last step marks its steps with (left-running.ts), or the first of it: a resume, and the next
   * `run`, look for what that step left by this, and not by what their own steps get (CORE-1533). The driver never reads it.
   */
  stepMark: number;
  /** The gate command the current entry or gate round runs next. */
  gateIndex: number;
  /** The current round's finished gate commands. */
  round: RoundEntry[];
  driverPid: number;
  /** When the driver's process started, null when that could not be read. */
  driverStart: string | null;
  inFlight: InFlight | null;
  steps: StepRecord[];
  stop: StopReason | null;
  /** The commit that squashes the run's iterations, once a green run has made it; null until then. */
  squash: string | null;
  /**
   * The answers a person gave to the run's questions, null until then. Kept here only, never in the work tree or a
   * commit: every later prompt shows them under the task. A run takes one round of questions.
   */
  answers: Answers | null;
  /**
   * How the swap check ended for the run: null until the run has passed its last check, then off and why, or checked with
   * pharn-guard's result. Kept when the look at what git shows stops the run after it: a resume that looks again does not
   * check again. Shown in the run's summary.
   */
  swap: SwapSettled | null;
  startedAt: string;
}

/** The stops on a changed gate, each with the kinds of step it follows and how the state error names them. */
const GATE_CHANGE_STOPS: readonly (readonly [string, ReadonlySet<string>, string])[] = [
  [
    "gate-command-changed",
    new Set(["test", "test-run", "build", "fix", "setup", "gate", "swap"]),
    "an agent turn or a gate command",
  ],
  ["gate-changed-at-entry", new Set(["setup", "entry"]), "the setup command or an entry command"],
];

/**
 * The steps that are gate commands: an entry or gate command, the test command after the test turn, and the swap check,
 * which runs the test command on the base code.
 */
const GATE_COMMANDS: ReadonlySet<StepKind> = new Set(["entry", "gate", "test-run", "swap"]);

/** True when `kind` is a gate command: what it changed or wrote in the run's work tree is compared once it has ended. */
export function isGateCommand(kind: StepKind): boolean {
  return GATE_COMMANDS.has(kind);
}

/**
 * The stops on a gate command that changed a file or moved HEAD, each with the kinds of step it follows and how the
 * error names them.
 */
const CHANGED_FILES_STOPS: readonly (readonly [string, ReadonlySet<string>, string])[] = [
  ["gate-changed-files", new Set(["setup", "gate", "test-run", "swap"]), "a gate command"],
  ["gate-changed-files-at-entry", new Set(["entry"]), "an entry command"],
];

/**
 * The kinds of step a run stopped report-error may have last recorded: the reports are removed before the first command
 * of a round, which comes after the setup command, a build or fix turn, or no step at all, and before the test command,
 * which comes after the test turn. The run's test command, once it passed, is the one other step: a JUnit report could not
 * be kept after it.
 */
const REPORT_CLEARED_AFTER: ReadonlySet<string> = new Set(["setup", "test", "build", "fix"]);

/** The phases that come after a green entry round, so the gate timeouts are measured. */
const MEASURED_PHASES: ReadonlySet<Phase> = new Set([
  "test",
  "test-run",
  "build",
  "gate",
  "check",
  "check-tests",
  "swap",
  "fix",
]);

/**
 * The stops that judge the run's tests, each with the kinds of step it follows: a test turn, the test command after it,
 * and the swap check, whose `tests-do-not-detect-change` is pharn-guard's result.
 */
const TEST_STOPS: readonly (readonly [string, ReadonlySet<string>])[] = [
  ["non-test-change", new Set(["test"])],
  ["tests-do-not-detect-change", new Set(["test", "test-run", "swap"])],
  ["tests-not-red", new Set(["test-run"])],
];

/**
 * Why a run cannot have this place, or null when it can: a run in a CI job or hosted is unattended, a run on a host
 * starts only when a person accepted that, and no other run records an acceptance, or the time of one.
 */
export function placeProblem(
  where: Place,
  unattended: boolean,
  hostAccepted: boolean,
  hostAcceptedAt?: string,
): string | null {
  if (where !== "local" && !unattended) return `where is ${where}, and the run is not unattended`;
  if (where === "local" && !hostAccepted) return "where is local, and host execution was not accepted";
  if (where !== "local" && hostAccepted) return `where is ${where}, and host execution is recorded as accepted`;
  if (!hostAccepted && hostAcceptedAt !== undefined)
    return "hostAcceptedAt is set, and host execution was not accepted";
  return null;
}

/** True for a time as `Date.prototype.toISOString` writes it. */
export function isTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

/** Thrown when a state file cannot be used. The message says which field is wrong. */
export class StateError extends Error {}

/** True when `value` is a SHA-256 digest as hex: 64 characters, each a digit or a lower-case letter a to f. */
export function isDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 64) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const digit = code >= 0x30 && code <= 0x39;
    const letter = code >= 0x61 && code <= 0x66;
    if (!digit && !letter) return false;
  }
  return true;
}

/** Parses and validates a state file's text. */
export function parseState(text: string): RunState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new StateError(`not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateState(value);
}

/** Returns `value` as a run state, or throws a StateError naming the first field that is wrong. */
export function validateState(value: unknown): RunState {
  const state = record(value, "the state");
  if (state.version !== STATE_VERSION) {
    throw new StateError(
      `version is ${JSON.stringify(state.version)}, not ${STATE_VERSION}: the pharn-loop that started the run can go on ` +
        "with it or clean it, or remove it by hand as docs/LIMITS.md says",
    );
  }
  if (!isRunId(state.id)) throw new StateError("id is not a run id");
  for (const field of [
    "task",
    "base",
    "baseTree",
    "root",
    "branch",
    "adapter",
    "agent",
    "coverage",
    "startedAt",
  ] as const) {
    text(state[field], field);
  }
  if (typeof state.replies !== "boolean") throw new StateError("replies is not a boolean");
  if (!oneOf(PLACES, state.where)) throw new StateError("where is not a known place");
  if (typeof state.unattended !== "boolean") throw new StateError("unattended is not a boolean");
  if (typeof state.hostAccepted !== "boolean") throw new StateError("hostAccepted is not a boolean");
  if (state.hostAcceptedAt !== undefined && !isTime(state.hostAcceptedAt)) {
    throw new StateError("hostAcceptedAt is not a time");
  }
  const misplaced = placeProblem(state.where as Place, state.unattended, state.hostAccepted, state.hostAcceptedAt);
  if (misplaced !== null) throw new StateError(misplaced);
  if (isAbsolute(state.coverage as string)) throw new StateError("coverage is not a relative path");
  if (!Array.isArray(state.junit)) throw new StateError("junit is not a list");
  for (const [index, path] of state.junit.entries()) {
    text(path, `junit[${index}]`);
    if (isAbsolute(path)) throw new StateError(`junit[${index}] is not a relative path`);
  }
  if (!Array.isArray(state.criteria)) throw new StateError("criteria is not a list");
  for (const [index, criterion] of state.criteria.entries()) text(criterion, `criteria[${index}]`);
  textOrNull(state.setup, "setup");
  textOrNull(state.model, "model");
  // The driver does not read the model's text: the agent port refuses one an agent would take for an option.
  if (state.model === "") throw new StateError("model is empty");
  if (!Array.isArray(state.gates) || state.gates.length === 0) throw new StateError("gates is not a non-empty list");
  for (const [index, gate] of state.gates.entries()) text(gate, `gates[${index}]`);
  if (state.baseCoverage !== null && !isDigest(state.baseCoverage)) {
    throw new StateError("baseCoverage is not null or a SHA-256 digest");
  }
  if (state.keptJunit !== undefined) {
    if (!Array.isArray(state.keptJunit) || state.keptJunit.length !== state.junit.length) {
      throw new StateError("keptJunit is not a list as long as junit");
    }
    for (const [index, digest] of state.keptJunit.entries()) {
      if (digest !== null && !isDigest(digest)) {
        throw new StateError(`keptJunit[${index}] is not null or a SHA-256 digest`);
      }
    }
  }
  if (!Array.isArray(state.gatePath)) throw new StateError("gatePath is not a list");
  for (const [index, dir] of state.gatePath.entries()) text(dir, `gatePath[${index}]`);
  const watch = record(state.watch, "watch");
  for (const field of ["scripts", "keys", "files"] as const) {
    const list = watch[field];
    if (!Array.isArray(list)) throw new StateError(`watch.${field} is not a list`);
    for (const [index, item] of list.entries()) {
      if (typeof item !== "string" || item === "" || [...item].some((char) => char === "\0")) {
        throw new StateError(`watch.${field}[${index}] is not a non-empty string with no NUL`);
      }
    }
  }
  conversions(state.conversions);
  if (state.ignoredGateFiles !== null) {
    const ignored = record(state.ignoredGateFiles, "ignoredGateFiles");
    for (const [path, hash] of Object.entries(ignored)) {
      if (path === "" || [...path].some((char) => char === "\0") || typeof hash !== "string" || hash === "") {
        throw new StateError(`ignoredGateFiles has an entry that is not a path and a hash: ${JSON.stringify(path)}`);
      }
    }
  }
  if (state.gitSettings !== null) checkSettings(state.gitSettings, "gitSettings");
  if (state.submoduleSettings !== null) {
    const round = record(state.submoduleSettings, "submoduleSettings");
    count(round.iteration, "submoduleSettings.iteration", 1);
    checkSettings(round.settings, "submoduleSettings.settings");
  }
  if (state.gitSettingChanges !== null) {
    if (!Array.isArray(state.gitSettingChanges)) throw new StateError("gitSettingChanges is not a list");
    for (const [index, line] of state.gitSettingChanges.entries()) text(line, `gitSettingChanges[${index}]`);
  }
  if (state.replacedBeforeTurns !== null) {
    for (const [id, to] of Object.entries(record(state.replacedBeforeTurns, "replacedBeforeTurns"))) {
      if (id === "" || typeof to !== "string" || to === "") {
        throw new StateError(`replacedBeforeTurns has an entry that is not two ids: ${JSON.stringify(id)}`);
      }
    }
  }
  if (state.refsBeforeTurns !== null) checkRefs(state.refsBeforeTurns, "refsBeforeTurns");
  checkEarlierRefs(state.refsEarlier, "refsEarlier");
  for (const field of ["refChanges", "refsMoved"] as const) {
    if (!Array.isArray(state[field])) throw new StateError(`${field} is not a list`);
    for (const [index, line] of state[field].entries()) text(line, `${field}[${index}]`);
  }
  for (const field of ["submodulesBeforeTurns", "alteredSubmodulesBeforeTurns"] as const) {
    if (state[field] === null) continue;
    for (const [path, id] of Object.entries(record(state[field], field))) {
      if (path === "" || [...path].some((char) => char === "\0") || typeof id !== "string" || id === "") {
        throw new StateError(`${field} has an entry that is not a path and an id: ${JSON.stringify(path)}`);
      }
    }
  }
  if (state.notCheckedOutBeforeTurns !== null) {
    const submodules = record(state.notCheckedOutBeforeTurns, "notCheckedOutBeforeTurns");
    for (const [path, id] of Object.entries(submodules)) {
      if (path === "" || [...path].some((char) => char === "\0") || typeof id !== "string" || id === "") {
        throw new StateError(
          `notCheckedOutBeforeTurns has an entry that is not a path and an id: ${JSON.stringify(path)}`,
        );
      }
    }
  }
  timeout(state.agentTimeoutMs, "agentTimeoutMs");
  testFirst(state.testFirst, (state.gates as unknown[]).length);
  const checker = record(state.checker, "checker");
  text(checker.version, "checker.version");
  text(checker.command, "checker.command");
  textOrNull(checker.policy, "checker.policy");
  if (state.git !== null && !absoluteWithoutNul(state.git)) throw new StateError("git is not null or an absolute path");
  if (state.gateSandbox !== null) {
    const sandbox = record(state.gateSandbox, "gateSandbox");
    if (!oneOf(SANDBOX_KINDS, sandbox.kind)) throw new StateError("gateSandbox.kind is not a known sandbox");
    if (!absoluteWithoutNul(sandbox.program)) throw new StateError("gateSandbox.program is not an absolute path");
  }
  if (typeof checker.policy === "string" && !relativeInside(checker.policy)) {
    throw new StateError("checker.policy is not a path inside the worktree");
  }
  timeout(state.entryTimeoutMs, "entryTimeoutMs");
  timeout(state.gateFloorMs, "gateFloorMs");
  if (state.gateTimeoutsMs !== null) {
    if (!Array.isArray(state.gateTimeoutsMs) || state.gateTimeoutsMs.length !== state.gates.length) {
      throw new StateError("gateTimeoutsMs is not null or a list with one limit per gate command");
    }
    for (const [index, limit] of state.gateTimeoutsMs.entries()) timeout(limit, `gateTimeoutsMs[${index}]`);
  }
  count(state.cap, "cap", 1);
  if (!oneOf(PHASES, state.phase)) throw new StateError("phase is not a known phase");
  count(state.iteration, "iteration", 0);
  count(state.gateIndex, "gateIndex", 0);
  if (typeof state.stepMark !== "number" || !Number.isSafeInteger(state.stepMark)) {
    throw new StateError("stepMark is not a whole number");
  }
  if (!Array.isArray(state.round)) throw new StateError("round is not a list");
  for (const [index, entry] of state.round.entries()) roundEntry(entry, `round[${index}]`);
  count(state.driverPid, "driverPid", 1);
  textOrNull(state.driverStart, "driverStart");
  if (state.inFlight !== null) inFlight(state.inFlight);
  if (!Array.isArray(state.steps)) throw new StateError("steps is not a list");
  for (const [index, step] of state.steps.entries()) stepRecord(step, `steps[${index}]`);
  if (state.stop !== null) stop(state.stop);
  if ((state.phase === "stopped") !== (state.stop !== null)) {
    throw new StateError("phase and stop disagree: a run is stopped exactly when it has a stop");
  }
  if (state.phase === "setup" && state.setup === null) throw new StateError("phase is setup, and the run has no setup");
  if (state.phase === "setup" && (state.iteration as number) > 0 && state.gateTimeoutsMs === null) {
    throw new StateError("phase is setup after a turn, and the run has no gate timeouts measured at entry");
  }
  if (MEASURED_PHASES.has(state.phase as Phase) && state.gateTimeoutsMs === null) {
    throw new StateError(`phase is ${state.phase as string}, and the run has no gate timeouts measured at entry`);
  }
  const tests = state.testFirst as TestFirst;
  if (state.phase === "test-run" && tests.command === null) {
    throw new StateError("phase is test-run, and the run found no test command");
  }
  if (state.phase === "check-tests" && tests.result?.kind !== "red") {
    throw new StateError("phase is check-tests, and the run has no red test turn");
  }
  for (const [cause, kinds] of TEST_STOPS) {
    if ((state.stop as StopReason | null)?.cause !== cause) continue;
    const last = (state.steps as Record<string, unknown>[]).at(-1);
    if (!kinds.has(last?.kind as string)) throw new StateError(`the run stopped ${cause} after no test turn`);
    if (cause === "non-test-change" && (!Array.isArray(last?.nonTests) || last.nonTests.length === 0)) {
      throw new StateError("the run stopped non-test-change, and its test turn changed no file that is not a test");
    }
  }
  if (state.phase === "swap" && tests.command === null) {
    throw new StateError("phase is swap, and the run found no test command");
  }
  checkSwap(state);
  textOrNull(state.squash, "squash");
  if (state.squash !== null && (state.stop as StopReason | null)?.stop !== "green") {
    throw new StateError("squash is set, and the run did not stop green");
  }
  if ((state.stop as StopReason | null)?.cause === "task-unclear") {
    const last = (state.steps as Record<string, unknown>[]).at(-1);
    if (last?.kind !== "build" || last.questions === null) {
      throw new StateError("the run stopped task-unclear, and its last step is not a build turn that asked questions");
    }
  }
  for (const [cause, kinds, what] of GATE_CHANGE_STOPS) {
    if ((state.stop as StopReason | null)?.cause !== cause) continue;
    const last = (state.steps as Record<string, unknown>[]).at(-1);
    const changes = last?.gateChanges;
    if (!kinds.has(last?.kind as string) || !Array.isArray(changes) || changes.length === 0) {
      throw new StateError(`the run stopped ${cause}, and its last step is not ${what} that changed the gate`);
    }
  }
  if ((state.stop as StopReason | null)?.goesOn !== undefined) {
    const last = (state.steps as Record<string, unknown>[]).at(-1);
    if (!isAgentTurn(last?.kind as StepKind) || last?.tree === null || state.inFlight !== null) {
      throw new StateError("stop.goesOn is set, and the last step is not an agent turn whose work was committed");
    }
  }
  for (const [cause, kinds, what] of CHANGED_FILES_STOPS) {
    if ((state.stop as StopReason | null)?.cause !== cause) continue;
    const steps = state.steps as Record<string, unknown>[];
    const last = steps.at(-1);
    const changed = last?.changedFiles;
    const written = Array.isArray(last?.writtenFiles) ? last.writtenFiles.length : 0;
    // HEAD before the command: what the step before it recorded, the base before any step.
    const before = steps.length > 1 ? steps.at(-2)?.commit : state.base;
    const moved = typeof last?.commit === "string" && last.commit !== before;
    if (!kinds.has(last?.kind as string) || !Array.isArray(changed) || (changed.length + written === 0 && !moved)) {
      throw new StateError(
        `the run stopped ${cause}, and its last step is not ${what} that changed or wrote a file or moved HEAD`,
      );
    }
  }
  if ((state.stop as StopReason | null)?.cause === "report-error") {
    const last = (state.steps as Record<string, unknown>[]).at(-1);
    // Only the steps the driver removes the reports after: no step when the entry round's first command is a gate
    // command, not the setup command; a test turn that runs the test command, not one that said it cannot test; a turn
    // that did not ask questions, which stops the run task-unclear instead.
    const cleared =
      last === undefined
        ? state.setup === null
        : REPORT_CLEARED_AFTER.has(last.kind as string) && last.untestable !== true && last.questions === null;
    // Or the test command itself, at entry or in a round, whose report the driver then keeps when it passed.
    const kept =
      tests.command !== null &&
      (last?.kind === "entry" || last?.kind === "gate") &&
      last.command === (state.gates as string[])[tests.command] &&
      last.exitCode === 0 &&
      last.timedOut === false;
    if (!cleared && !kept) {
      throw new StateError(
        "the run stopped report-error, and its last step is not one the first command of a round or the test command follows, nor the run's test command itself, passed",
      );
    }
    if (state.inFlight !== null) throw new StateError("the run stopped report-error, and a step is in flight");
  }
  if (state.answers !== null) {
    const answers = record(state.answers, "answers");
    questions(answers.questions, "answers.questions");
    text(answers.text, "answers.text");
    if (!(state.steps as Record<string, unknown>[]).some((step) => step.questions !== null)) {
      throw new StateError("answers is set, and no step of the run asked a question");
    }
  }
  return state as unknown as RunState;
}

function inFlight(value: unknown): void {
  const step = record(value, "inFlight");
  stepFields(step, "inFlight");
  if (step.pid !== null) count(step.pid, "inFlight.pid", 1);
  textOrNull(step.pidStart, "inFlight.pidStart");
  textOrNull(step.workTree, "inFlight.workTree");
}

function stepRecord(value: unknown, name: string): void {
  const step = record(value, name);
  stepFields(step, name);
  if (step.exitCode !== null) count(step.exitCode, `${name}.exitCode`, 0);
  textOrNull(step.spawnError, `${name}.spawnError`);
  if (typeof step.interrupted !== "boolean") throw new StateError(`${name}.interrupted is not a boolean`);
  if (step.durationMs !== null && (typeof step.durationMs !== "number" || !(step.durationMs >= 0))) {
    throw new StateError(`${name}.durationMs is not a duration`);
  }
  textOrNull(step.commit, `${name}.commit`);
  textOrNull(step.tree, `${name}.tree`);
  if (typeof step.timedOut !== "boolean") throw new StateError(`${name}.timedOut is not a boolean`);
  if (step.usage !== null) usage(step.usage, `${name}.usage`);
  textOrNull(step.finalMessage, `${name}.finalMessage`);
  textOrNull(step.transcript, `${name}.transcript`);
  textOrNull(step.report, `${name}.report`);
  if (typeof step.coverageMissing !== "boolean") throw new StateError(`${name}.coverageMissing is not a boolean`);
  if (typeof step.coverageStale !== "boolean") throw new StateError(`${name}.coverageStale is not a boolean`);
  if (typeof step.noChange !== "boolean") throw new StateError(`${name}.noChange is not a boolean`);
  textOrNull(step.output, `${name}.output`);
  textOrNull(step.fixes, `${name}.fixes`);
  if (step.needsPerson !== null && !oneOf(PERSON_FIXES, step.needsPerson)) {
    throw new StateError(`${name}.needsPerson is not a known request`);
  }
  if (step.warnings !== null) {
    if (!Array.isArray(step.warnings)) throw new StateError(`${name}.warnings is not null or a list`);
    for (const [index, warning] of step.warnings.entries()) text(warning, `${name}.warnings[${index}]`);
    if (step.kind !== "check" && step.kind !== "check-tests") {
      throw new StateError(`${name}.warnings is set, and the step is not a check`);
    }
  }
  if (step.questions !== null) {
    questions(step.questions, `${name}.questions`);
    if (step.kind !== "build") throw new StateError(`${name}.questions is set, and the step is not a build turn`);
  }
  if (step.tests !== null) testCounts(step.tests, `${name}.tests`);
  if (typeof step.untestable !== "boolean") throw new StateError(`${name}.untestable is not a boolean`);
  if (step.untestable && step.kind !== "test")
    throw new StateError(`${name}.untestable is set, and the step is not a test turn`);
  if (step.nonTests !== null) {
    if (!Array.isArray(step.nonTests)) throw new StateError(`${name}.nonTests is not null or a list`);
    for (const [index, path] of step.nonTests.entries()) text(path, `${name}.nonTests[${index}]`);
    if (step.kind !== "test") throw new StateError(`${name}.nonTests is set, and the step is not a test turn`);
  }
  if (step.gateChanges !== null) {
    if (!Array.isArray(step.gateChanges)) throw new StateError(`${name}.gateChanges is not null or a list`);
    for (const [index, change] of step.gateChanges.entries()) text(change, `${name}.gateChanges[${index}]`);
    if (step.kind === "check" || step.kind === "check-tests") {
      throw new StateError(`${name}.gateChanges is set, and the step is a check`);
    }
  }
  if (step.changedFiles !== null) {
    if (!Array.isArray(step.changedFiles)) throw new StateError(`${name}.changedFiles is not null or a list`);
    for (const [index, path] of step.changedFiles.entries()) text(path, `${name}.changedFiles[${index}]`);
    const laterSetup = step.kind === "setup" && (step.iteration as number) > 0;
    if (!GATE_COMMANDS.has(step.kind as StepKind) && !laterSetup) {
      throw new StateError(`${name}.changedFiles is set, and the step is not a gate command or a later setup command`);
    }
  }
  if (step.unrecordedSubmodules !== null) {
    if (!Array.isArray(step.unrecordedSubmodules)) {
      throw new StateError(`${name}.unrecordedSubmodules is not null or a list`);
    }
    for (const [index, path] of step.unrecordedSubmodules.entries()) {
      text(path, `${name}.unrecordedSubmodules[${index}]`);
    }
    const laterSetup = step.kind === "setup" && (step.iteration as number) > 0;
    if (step.kind !== "build" && step.kind !== "fix" && !laterSetup) {
      throw new StateError(
        `${name}.unrecordedSubmodules is set, and the step is not a build or fix turn or a later setup command`,
      );
    }
  }
  if (step.notCheckedOut !== null) {
    if (!Array.isArray(step.notCheckedOut)) throw new StateError(`${name}.notCheckedOut is not null or a list`);
    for (const [index, path] of step.notCheckedOut.entries()) text(path, `${name}.notCheckedOut[${index}]`);
    const laterSetup = step.kind === "setup" && (step.iteration as number) > 0;
    if (step.kind !== "build" && step.kind !== "fix" && !laterSetup) {
      throw new StateError(
        `${name}.notCheckedOut is set, and the step is not a build or fix turn or a later setup command`,
      );
    }
  }
  if (step.writtenFiles !== null) {
    if (!Array.isArray(step.writtenFiles)) throw new StateError(`${name}.writtenFiles is not null or a list`);
    for (const [index, path] of step.writtenFiles.entries()) text(path, `${name}.writtenFiles[${index}]`);
    if (!GATE_COMMANDS.has(step.kind as StepKind)) {
      throw new StateError(`${name}.writtenFiles is set, and the step is not a gate command`);
    }
  }
  if (step.swap !== null) {
    swapSummary(step.swap, `${name}.swap`);
    if (step.kind !== "swap") throw new StateError(`${name}.swap is set, and the step is not the swap check`);
  }
}

/**
 * Throws unless how the swap check ended goes with the run's stop: a green run has settled it, and so has one the look at
 * what git shows stopped after it; pharn-guard's `tests-do-not-detect-change` ends the run on its own cause, and that cause
 * after a swap check is it.
 */
function checkSwap(state: Record<string, unknown>): void {
  if (state.swap !== null) swapSettled(state.swap, "swap");
  const settled = state.swap as SwapSettled | null;
  const stopped = state.stop as StopReason | null;
  const last = (state.steps as Record<string, unknown>[]).at(-1);
  if (stopped?.stop === "green" && settled === null) {
    throw new StateError("the run stopped green, and its swap check is not settled");
  }
  const blocked = settled?.kind === "checked" && settled.result === "tests-do-not-detect-change";
  if (blocked !== (stopped?.cause === "tests-do-not-detect-change" && last?.kind === "swap")) {
    throw new StateError(
      "the swap check's result tests-do-not-detect-change and a stop on it after the swap check do not go together",
    );
  }
  if (settled !== null && !blocked && stopped?.stop !== "green" && stopped?.cause !== "git-error") {
    throw new StateError("swap is set, and the run has not passed its last check");
  }
}

/** How the swap check ended for the run: off, with a reason of the loop's own, or checked, with its summary. */
function swapSettled(value: unknown, name: string): void {
  const settled = record(value, name);
  if (settled.kind === "off") {
    if (!oneOf(SWAP_OFF, settled.why)) throw new StateError(`${name}.why is not a known reason`);
    return;
  }
  if (settled.kind !== "checked") throw new StateError(`${name}.kind is not off or checked`);
  swapSummary(settled, name);
}

/** A swap summary: pharn-guard's values, each from its closed list, and the cases counted by outcome. */
function swapSummary(value: unknown, name: string): void {
  const summary = record(value, name);
  if (!oneOf(SWAP_RESULTS, summary.result)) throw new StateError(`${name}.result is not a swap check result`);
  if (SWAP_RESULTS_WITH_REASON.has(summary.result)) {
    if (!oneOf(SWAP_REASONS, summary.reason)) throw new StateError(`${name}.reason is not a swap check reason`);
  } else if (summary.reason !== null) {
    throw new StateError(`${name}.reason is set, and the result ${summary.result} has none`);
  }
  if (summary.runner !== null && !oneOf(SWAP_RUNNERS, summary.runner)) {
    throw new StateError(`${name}.runner is not null or a known runner`);
  }
  if (typeof summary.lockfileChanged !== "boolean") throw new StateError(`${name}.lockfileChanged is not a boolean`);
  if (typeof summary.truncated !== "boolean") throw new StateError(`${name}.truncated is not a boolean`);
  const outcomes = record(summary.outcomes, `${name}.outcomes`);
  for (const outcome of SWAP_OUTCOMES) count(outcomes[outcome], `${name}.outcomes.${outcome}`, 0);
  const extra = Object.keys(outcomes).filter((key) => !oneOf(SWAP_OUTCOMES, key));
  if (extra.length > 0) throw new StateError(`${name}.outcomes has an unknown outcome ${JSON.stringify(extra[0])}`);
}

/** Checks `value`, what the `gitSettings` port gave. */
export function checkSettings(value: unknown, field: string): void {
  for (const [name, entry] of Object.entries(record(value, field))) {
    const { hash, shows, passes, goes, whole } = record(entry, `${field}[${JSON.stringify(name)}]`);
    const known =
      [null, "removed", "added or removed"].some((one) => one === passes) &&
      [null, "hook", "file"].some((one) => one === goes) &&
      (whole === undefined || (typeof whole === "string" && whole !== ""));
    if (name === "" || typeof hash !== "string" || hash === "" || typeof shows !== "string" || !known) {
      throw new StateError(`${field} has an entry that is not a setting: ${JSON.stringify(name)}`);
    }
  }
}

/** Throws unless `value` holds refs, each with the id it leads to. */
export function checkRefs(value: unknown, field: string): void {
  for (const [name, id] of Object.entries(record(value, field))) {
    if (name === "" || !isRefId(id)) {
      throw new StateError(`${field} has an entry that is not a ref and an id: ${JSON.stringify(name)}`);
    }
  }
}

/** Throws unless `value` is a list of refs that an earlier run found elsewhere. */
export function checkEarlierRefs(value: unknown, field: string): void {
  if (!Array.isArray(value)) throw new StateError(`${field} is not a list`);
  for (const [index, entry] of value.entries()) {
    const { ref, names, was, led, inHistory } = record(entry, `${field}[${index}]`);
    const ids = [was, led].every((id) => id === null || isRefId(id));
    // A name with a line break would be two to git.
    const named = [ref, ...(Array.isArray(names) && names.length > 0 ? names : [null])].every(
      (name) => typeof name === "string" && name !== "" && [...name].every((char) => char !== "\n" && char !== "\0"),
    );
    if (!named || !ids || (inHistory !== undefined && inHistory !== true)) {
      throw new StateError(`${field}[${index}] is not a ref and where it led`);
    }
  }
}

const isRefId = (value: unknown): boolean => isHex(value, 40) || isDigest(value);

/** Throws unless `value` is the record of what git converts in the base. */
function conversions(value: unknown): void {
  const found = record(value, "conversions");
  const plain = (key: string): boolean => key !== "" && [...key].every((char) => char !== "\0");
  for (const [key, setting] of Object.entries(record(found.filters, "conversions.filters"))) {
    if (!plain(key) || typeof setting !== "string" || [...setting].some((char) => char === "\0")) {
      throw new StateError(`conversions.filters has an entry that is not a setting: ${JSON.stringify(key)}`);
    }
  }
  for (const [path, entry] of Object.entries(record(found.files, "conversions.files"))) {
    const name = `conversions.files[${JSON.stringify(path)}]`;
    const file = record(entry, name);
    if (!plain(path))
      throw new StateError(`conversions.files has an entry that is not a path: ${JSON.stringify(path)}`);
    text(file.filter, `${name}.filter`);
    if (!isHex(file.blob, 40) && !isDigest(file.blob)) {
      throw new StateError(`${name}.blob is not an object id`);
    }
    if (!isDigest(file.sha256)) throw new StateError(`${name}.sha256 is not a SHA-256`);
    count(file.size, `${name}.size`, 0);
  }
  for (const [key, digest] of Object.entries(record(found.keys, "conversions.keys"))) {
    if (!plain(key) || !isDigest(digest)) {
      throw new StateError(`conversions.keys has an entry that is not a key and a SHA-256: ${JSON.stringify(key)}`);
    }
  }
}

/** True for `length` characters, each a digit or a lower-case letter a to f. */
function isHex(value: unknown, length: number): boolean {
  return typeof value === "string" && value.length === length && [...value].every((char) => HEX.has(char));
}

const HEX: ReadonlySet<string> = new Set("0123456789abcdef");

/** The run's test-first, with a test command that is one of its `gates` gate commands. */
function testFirst(value: unknown, gates: number): void {
  const first = record(value, "testFirst");
  if (!oneOf(TEST_FIRST_MODES, first.mode)) throw new StateError("testFirst.mode is not auto, always or never");
  if (first.command !== null) {
    count(first.command, "testFirst.command", 0);
    if ((first.command as number) >= gates) throw new StateError("testFirst.command is not a gate command");
    count(first.entryTests, "testFirst.entryTests", 0);
  } else if (first.entryTests !== null) {
    throw new StateError("testFirst.entryTests is set, and the run found no test command");
  }
  if (first.result === null) return;
  const result = record(first.result, "testFirst.result");
  if (result.kind === "off") {
    if (!oneOf(TEST_FIRST_OFF, result.why)) throw new StateError("testFirst.result.why is not a known reason");
    return;
  }
  if (result.kind !== "red") throw new StateError("testFirst.result.kind is not off or red");
  count(result.assertion, "testFirst.result.assertion", 0);
  count(result.missing, "testFirst.result.missing", 0);
  if ((result.assertion as number) + (result.missing as number) === 0) {
    throw new StateError("testFirst.result is red, with no test red");
  }
  text(result.commit, "testFirst.result.commit");
}

/** What the JUnit reports held: counts, each failure kind within the failures, the failures within the test cases. */
function testCounts(value: unknown, name: string): void {
  const counts = record(value, name);
  for (const field of ["tests", "failed", "assertion", "missing"] as const) count(counts[field], `${name}.${field}`, 0);
  const { tests, failed, assertion, missing } = counts as unknown as TestCounts;
  if (assertion + missing > failed || failed > tests) {
    throw new StateError(`${name} counts more failures than test cases, or more red tests than failures`);
  }
}

/** A list of 1 to MAX_QUESTIONS strings. */
function questions(value: unknown, name: string): void {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_QUESTIONS) {
    throw new StateError(`${name} is not a list of 1 to ${MAX_QUESTIONS} questions`);
  }
  for (const [index, question] of value.entries()) {
    text(question, `${name}[${index}]`);
    // A question is one line of the next prompt: a line break in it could pass for the prompt's own lines.
    if ([...(question as string)].some((char) => char === "\n" || char === "\r")) {
      throw new StateError(`${name}[${index}] is not one line`);
    }
  }
}

function roundEntry(value: unknown, name: string): void {
  const entry = record(value, name);
  count(entry.exitCode, `${name}.exitCode`, 0);
  if (typeof entry.timedOut !== "boolean") throw new StateError(`${name}.timedOut is not a boolean`);
  if (typeof entry.durationMs !== "number" || !(entry.durationMs >= 0)) {
    throw new StateError(`${name}.durationMs is not a duration`);
  }
}

/** A time limit: an integer of milliseconds from 1 to the longest delay a timer waits. */
function timeout(value: unknown, name: string): void {
  count(value, name, 1);
  if ((value as number) > MAX_AGENT_TIMEOUT_MS)
    throw new StateError(`${name} is not an integer <= ${MAX_AGENT_TIMEOUT_MS}`);
}

/** A usage is "unknown" or the counts the agent reported. A count it did not report is not there, never 0. */
function usage(value: unknown, name: string): void {
  if (value === "unknown") return;
  const fields = record(value, name);
  count(fields.inputTokens, `${name}.inputTokens`, 0);
  count(fields.outputTokens, `${name}.outputTokens`, 0);
  if (fields.cacheReadTokens !== null) count(fields.cacheReadTokens, `${name}.cacheReadTokens`, 0);
  if (fields.cacheWriteTokens !== null) count(fields.cacheWriteTokens, `${name}.cacheWriteTokens`, 0);
  const cost = fields.costUsd;
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) {
    throw new StateError(`${name}.costUsd is not an amount`);
  }
}

function stepFields(step: Record<string, unknown>, name: string): void {
  count(step.seq, `${name}.seq`, 1);
  if (!oneOf(STEP_KINDS, step.kind)) throw new StateError(`${name}.kind is not a known step kind`);
  count(step.iteration, `${name}.iteration`, 0);
  text(step.command, `${name}.command`);
  text(step.startedAt, `${name}.startedAt`);
  if (step.timeoutMs !== null) timeout(step.timeoutMs, `${name}.timeoutMs`);
}

function stop(value: unknown): void {
  const reason = record(value, "stop");
  if (!isStop(reason.stop)) throw new StateError(`stop.stop ${JSON.stringify(reason.stop)} is not in the stop list`);
  if (!isCause(reason.cause)) {
    throw new StateError(`stop.cause ${JSON.stringify(reason.cause)} is not in the cause list`);
  }
  if (CAUSES[reason.cause] !== reason.stop) {
    throw new StateError(`stop.cause ${reason.cause} belongs to the stop ${CAUSES[reason.cause]}, not ${reason.stop}`);
  }
  text(reason.step, "stop.step");
  if (reason.why !== undefined) text(reason.why, "stop.why");
  if (reason.left !== undefined) {
    if (!Array.isArray(reason.left) || reason.left.length === 0)
      throw new StateError("stop.left is not a list of processes");
    for (const [index, value] of reason.left.entries()) {
      const process = record(value, `stop.left[${index}]`);
      count(process.pid, `stop.left[${index}].pid`, 1);
      for (const field of ["start", "command"]) {
        if (typeof process[field] !== "string") throw new StateError(`stop.left[${index}].${field} is not a text`);
      }
    }
  }
  if (reason.goesOn !== undefined) {
    if (reason.cause !== "agent-failed" || !oneOf(AFTER_A_TURN, reason.goesOn)) {
      throw new StateError("stop.goesOn is not a phase that an agent turn a run stopped after leads to");
    }
  }
}

/** The phases that can follow an agent turn. */
const AFTER_A_TURN = ["test-run", "build", "setup", "gate", "fix"] as const satisfies readonly Phase[];

/** True for an absolute path with no NUL: a file a process can be started from. */
function absoluteWithoutNul(value: unknown): boolean {
  return typeof value === "string" && isAbsolute(value) && [...value].every((char) => char !== "\0");
}

/** True for a relative path with no empty, `.` or `..` part: one that stays inside the directory it is relative to. */
function relativeInside(path: string): boolean {
  if (isAbsolute(path) || [...path].some((char) => char === "\\" || char === "\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StateError(`${name} is not an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): void {
  if (typeof value !== "string") throw new StateError(`${name} is not a string`);
}

function textOrNull(value: unknown, name: string): void {
  if (value !== null) text(value, name);
}

function count(value: unknown, name: string, min: number): void {
  if (!Number.isInteger(value) || (value as number) < min) throw new StateError(`${name} is not an integer >= ${min}`);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && new Set<string>(list).has(value);
}
