import type { Store } from "./run-store.js";
import type {
  Conversions,
  EarlierRef,
  GateSandbox,
  GateWatch,
  GitSetting,
  PersonFix,
  SwapNotStarted,
  SwapSummary,
  TestCounts,
  Usage,
} from "./state.js";
import type { LeftProcess } from "./stops.js";

// What the driver calls to act on the world. The driver core starts no process, names no agent and reads no
// environment: the command line builds these ports and hands them in, and tests can wrap them.

/** How a process ended: its exit code, or why it could not be spawned. */
export type ProcessResult = { exitCode: number } | { spawnError: string };

/** What a step may have left running, and why the run cannot go on beside it, in one line. */
export interface LeftRunning {
  why: string;
  processes: LeftProcess[];
}

export interface ProcessRequest {
  command: string;
  cwd: string;
  /** Receives the process's standard output and standard error. */
  output: (chunk: string) => void;
  /**
   * Called with the process id once the process has started, before the command runs: the command runs only after it
   * returns. When it throws, the command never runs, and the run rejects with that error.
   */
  onStart: (pid: number) => void;
}

/**
 * One agent turn. `adapter` and `command` come from the run's state and mean nothing to the driver: the port that the
 * command line builds knows the adapters. The prompt is in the file at `promptPath`; it reaches the agent as that file
 * or as its standard input, never as an argument.
 */
export interface AgentRequest extends ProcessRequest {
  adapter: string;
  /** The model the run asks for, or null for none. It comes from the run's state and means nothing to the driver. */
  model: string | null;
  promptPath: string;
  /** Where the turn's transcript goes: the agent's output, as it printed it. */
  transcriptPath: string;
  /** The turn's time limit. A turn past it is killed with every process it started. */
  timeoutMs: number;
}

/** How an agent turn ended, what it said last and what it used. */
export type AgentResult = ProcessResult & {
  /** True when the turn was killed at its time limit. */
  timedOut: boolean;
  /** The agent's final message, or null when its output did not hold one. */
  finalMessage: string | null;
  /**
   * The questions of a turn whose whole final message is a reply valid against `schema/pharn-loop-reply.v1.json`, as the
   * port validated them; null when it is not one. The driver decides from this field alone, with git, and never parses
   * the message.
   */
  questions: readonly string[] | null;
  /**
   * True when the turn's whole final message is a reply valid against `schema/pharn-loop-reply.v1.json` that says the
   * task has no behaviour to test. The driver reads it after a test turn only, and never parses the message.
   */
  untestable: boolean;
  usage: Usage;
  /** The transcript, or null when none was written. */
  transcriptPath: string | null;
  /** What the turn may have left running: the turn ended as this says, and the run does not go on. Left out for none. */
  left?: LeftRunning;
};

/** Starts one agent turn and returns its result. */
export interface AgentPort {
  run: (request: AgentRequest) => Promise<AgentResult>;
  /**
   * Why the agent `adapter` names cannot take a turn, or null when it can: the port knows what each adapter needs of its
   * agent, such as its oldest version. It starts no agent session. The driver asks before a run's first step, and before
   * a resume or an answer goes on.
   */
  unsupported: (request: Pick<AgentRequest, "adapter" | "cwd" | "output">) => Promise<string | null>;
}

export interface ShownRequest {
  /** The run's branch. */
  branch: string;
  base: string;
  /** The commit the last check judged. */
  tip: string;
  /** The commit the run delivers, on the base with the tree of `tip`, or `tip` when there is none to deliver. */
  commit: string;
  /** A copy that `copyTrees` made of the three commits. */
  objects: string;
  /** What `replacedObjects` gave before the first agent turn: these replace refs count as the person's. */
  replaced: Record<string, string>;
}

/**
 * A ref that a run left hiding part of its change: its name for people and what it was and is, and, for a later run to
 * find it again, the ref, as latin1, and the id it leads to.
 */
export interface LeftRef {
  ref: string;
  is: string;
  name: string;
  says: string;
  /** True when it hides nothing by the run's own record, but by where an earlier run found it (CORE-1661). */
  earlier?: true;
}

/** An object that a replace ref stands in for: its path in the base or the commit, "" for the root, null for a commit. */
export interface ReplacedObject {
  id: string;
  path: string | null;
}

/** What a person's git shows otherwise than it is recorded: nothing when all of them are empty. The first found is given. */
export interface Shown {
  /** The ids of the objects of the two trees that git there can find with other content, whichever copy it reads. */
  mismatched: string[];
  /** The objects of the two trees that a replace ref stands in for, but those a person's own did before the first turn. */
  replaced: ReplacedObject[];
  /** The parents git gives the commit, with a space between them, when they are not the ones it records; null when they are. */
  parents: string | null;
  /** The commit the branch's name leads to, when it does not lead to the branch; null when it does. */
  name: string | null;
  /** The refs that git takes the commit's id for, or a short form of it: a push of the id sends what they lead to. */
  taken: string[];
  /** The changed files whose mode, id or content is another. */
  files: string[];
}

/** What a squash needs: the run's branch, its base, the last commit of its iterations and the ref that keeps them. */
export interface SquashRequest {
  /** The branch as a short name, `pharn-loop/<slug>-<suffix>`. */
  branch: string;
  /** The run's worktree, whose HEAD names that branch: anything else that leads there would move with it. */
  worktree: string;
  base: string;
  /** The last iteration commit: the branch's tip before the squash. */
  tip: string;
  /** The ref that keeps the iteration commits reachable after the squash. */
  ref: string;
  /** The ref that keeps the squash commit until the branch moves to it: a person's `git gc` could remove it meanwhile. */
  candidate: string;
  message: string;
}

/** The ref that keeps the iteration commits of run `id` reachable once its branch is squashed. */
export function iterationsRef(id: string): string {
  return `${runRefs(id)}iterations`;
}

/** The ref of the commit that run `id` is to deliver, while the driver looks at it, and after a look that stopped the run. */
export function candidateRef(id: string): string {
  return `${runRefs(id)}candidate`;
}

/** The prefix of every ref of run `id`. `clean` deletes the refs under it. */
export function runRefs(id: string): string {
  return `refs/pharn-loop/runs/${id}/`;
}

/** One gate command, or the setup command. */
export interface GateRequest extends ProcessRequest {
  /** The command's time limit. A command past it is killed with every process it started. Null for no limit. */
  timeoutMs: number | null;
  /** Directories, relative to `cwd`, put first on the command's PATH, in order. */
  path: readonly string[];
  /** The most bytes of the command's output the result holds. 0 for none. */
  tailBytes: number;
  /**
   * True for the setup command: the port turns off, in its environment alone, the programs that only the repository's own
   * configuration has `git submodule update` start (CORE-1375).
   */
  setup?: boolean;
  /**
   * For a gate command of a run whose sandbox is on: that sandbox, as the state keeps it, and the stats the `fileStats`
   * port took just before the command. The port runs the command in the sandbox, where it cannot rename, remove or mount
   * over the directories the stats name, the root, or any directory above the root (CORE-1352, CORE-1392). Null runs it
   * as it is: the setup command, and every command of a run whose base turned the sandbox off.
   */
  sandbox?: { sandbox: GateSandbox; pinned: FileStats } | null;
}

/** How a gate command, the setup command or the check ended. */
export type CommandResult = ProcessResult & {
  /** True when the command was killed at its time limit. */
  timedOut: boolean;
  /** What the command may have left running: it then ends as one that did not start. Left out for none. */
  left?: LeftRunning;
};

/**
 * How a gate command or the setup command ended, with `tail`: the end of its standard output and standard error, at most
 * `tailBytes` bytes. The port returns it whatever the exit code, and the driver keeps only that of a red command.
 */
export type GateResult = CommandResult & { tail: string };

/** Runs one gate command, or the setup command. */
export interface GatePort {
  run: (request: GateRequest) => Promise<GateResult>;
}

/**
 * The check that runs after a green round of gate commands. The port that the command line builds knows the tool and
 * builds its command from `base` and `coverage`: no other text of the run reaches it.
 */
export interface CheckRequest extends Omit<ProcessRequest, "command"> {
  /** The commit the run started from: the check judges the run's commits against it. */
  base: string;
  /** The coverage report the gate commands wrote, relative to `cwd`. */
  coverage: string;
  /** The JUnit XML files the gate commands write, relative to `cwd`: the check reports each one it finds. */
  junit: readonly string[];
  /**
   * Where the port puts the policy the check applies, relative to `cwd`, or null for none: it is there only while the
   * check runs. It comes from the run's state and means nothing to the driver.
   */
  policy: string | null;
  /** Where the check's report goes. */
  reportPath: string;
  /** True for the check at entry, on the base: the port keeps the round's coverage report at `baseCoverage`. */
  entry: boolean;
  /** Where the base round's coverage report is kept, which later checks hold the round's report against. */
  baseCoverage: string;
  /**
   * The digest of the report the check at entry kept at `baseCoverage`, as its result gave it, or null until it kept
   * one. A later check whose kept report is gone or has another digest is not judged: the driver never reads the file.
   */
  baseCoverageDigest: string | null;
  /** The check's time limit. A check past it is killed with every process it started. */
  timeoutMs: number;
}

/**
 * How the check ended, and its report: the file at `reportPath`, or null when none was written. The driver never reads
 * it.
 * `noChange` is true when the check exited 1 only because it found no change to measure: the run's commits hold none,
 * as at entry, where the work tree is the base.
 * `coverageMissing` is true when the round's commands left no coverage report, or an empty one: the check then did not
 * start, and the result holds no exit code.
 * `coverageStale` is true when the report was not written for a source file the run changed: it holds no record of the
 * lines the run added there. It is true too when the report names a file of the commit in another letter case or Unicode
 * form than the commit does. The check then did not start either, and `fixes` names each such file, and its lines.
 * `fixes` holds the fix objects of what made the check exit 1, each validated by the port and written as one line of
 * JSON: the driver hands them to a fix turn and never parses them. `needsPerson` says which of them only a person can do,
 * or null: the driver decides from this field alone.
 * `warnings` names the report's findings that only warned, each as its code and where it is: the driver records them
 * for the run's summary and never reads them.
 */
export type CheckResult = CommandResult & {
  report: string | null;
  coverageMissing: boolean;
  coverageStale: boolean;
  noChange: boolean;
  fixes: readonly string[];
  needsPerson: PersonFix | null;
  warnings: readonly string[];
  /** At entry: the SHA-256 digest, as hex, of the base round's coverage report the port kept at `baseCoverage`. */
  keptCoverage?: string;
};

/** Runs the check and returns how it ended. */
export interface CheckPort {
  run: (request: CheckRequest) => Promise<CheckResult>;
  /**
   * Removes the coverage report at `coverage`, relative to `cwd`, before the first command of a round, so the check reads
   * only a report that round wrote. Throws when it cannot.
   */
  clear: (request: { cwd: string; coverage: string }) => void;
}

/**
 * What the tests port did with a JUnit report it was asked to keep: the SHA-256 digest of its copy, as hex, and the bytes
 * of the reports kept so far, this one included; or, in words that name no path, why it is not one to keep.
 */
export type JunitKeeping = { digest: string; bytes: number } | { not: string };

/** A JUnit report kept in the run's directory: where the copy is, and its SHA-256 digest, as hex, by the run's state. */
export interface KeptReport {
  path: string;
  digest: string;
}

/**
 * The swap check after the run's last green check: the tests the run added or changed, run on the base code. The port
 * that the command line builds knows the tool and builds its command from these fields: no other text of the run reaches
 * it. `command` is the test command, as the gate runs it.
 */
export interface SwapRequest extends ProcessRequest {
  /** The commit the run started from: its code is the base the tests run on. */
  base: string;
  /** The JUnit XML files the test command writes, relative to `cwd`: the head's results, and where the base run writes. */
  junit: readonly string[];
  /**
   * For each of `junit`, the copy of it that was kept once the round's test command had passed, which the check reads
   * in place of what a later gate command left there; null for one that could not be kept at entry, read as it is.
   */
  kept: readonly (KeptReport | null)[];
  /** Directories, relative to `cwd`, put first on the test command's PATH, as for the gate commands. */
  path: readonly string[];
  /** Where the check's report goes. */
  reportPath: string;
  /** The base run's time limit: the test command's, measured at entry. */
  baseTimeoutMs: number;
  /** The step's time limit. A check past it is killed with every process it started. */
  timeoutMs: number;
  /** The sandbox the test command runs in on the base, as `GateRequest.sandbox` says, or null for none. */
  sandbox: { sandbox: GateSandbox; pinned: FileStats } | null;
  /**
   * The filters the run recorded: a base that keeps a file in one of them cannot be checked out for this check, and a run
   * that changed a file in one is not checked.
   */
  conversions: Conversions;
}

/**
 * How the swap check ended. `swap` is its report as the port validated it against the values pharn-guard defines, or
 * null when it wrote none that validates; the driver decides from its result alone, and never reads the report.
 * `off` says why the port started nothing, and the result then holds no exit code; null when it started pharn-guard or
 * could not. `failed` says what it could not do, when it was to start the check and has no end of it to read: `what` for
 * the stop, so with no path or name that a turn can choose, and the error, where there is one. The output has it whole.
 */
export type SwapResult = CommandResult & {
  report: string | null;
  swap: SwapSummary | null;
  off: SwapNotStarted | null;
  failed?: SwapFailure;
};

/**
 * What the swap port could not do, as the stop says it, and the error that kept it from it: the stop shows that one's
 * cause or code, so an error whose message names a path has a cause that does not.
 */
export interface SwapFailure {
  what: string;
  error?: unknown;
}

/** Runs the swap check and returns how it ended. */
export interface SwapPort {
  run: (request: SwapRequest) => Promise<SwapResult>;
}

/**
 * The test runner's results, from the JUnit XML reports the run names. The port reads and counts them; the driver
 * decides from the counts alone.
 */
export interface TestsPort {
  /**
   * Removes the reports at `junit`, relative to `cwd`, before the first command of a round and before the test command
   * runs after the test turn, so only a report that command wrote is read. Throws when it cannot.
   */
  clear: (request: { cwd: string; junit: readonly string[] }) => void;
  /**
   * What the reports at `junit`, relative to `cwd`, hold, added up: the test cases, the failures, and how each failure
   * failed; null when none of them is there.
   */
  read: (request: { cwd: string; junit: readonly string[] }) => TestCounts | null;
  /**
   * Keeps the report at `path`, relative to `cwd`, at `to`, for the swap check, once the run's test command has passed.
   * `bytes` is what the reports kept before it hold: the swap check reads only so many in all. No result in it is read.
   * Throws when the copy cannot be written.
   */
  keep: (request: { cwd: string; path: string; to: string; bytes: number }) => JunitKeeping;
}

/**
 * The stat of the files of a work tree and the times of the directories above them, as the `fileStats` port took them,
 * by each path as text. A name that is not UTF-8 keeps its bytes in that text, so no two paths share one. Opaque: the
 * driver holds it in memory from just before a gate command until it has exited, hands it back to the `writtenFiles`
 * port, and never reads it.
 */
export type FileStats = ReadonlyMap<string, string>;

/**
 * A copy of the objects of commits, in an object directory of its own, that git wrote under the ids it computed from
 * their content (CORE-1344). The driver hands `objects` back to the `checkOutAlone` port, and never reads it.
 */
export interface ObjectCopy {
  /** The object directory that holds the copy. */
  objects: string;
  /** The ids the repository holds an object under whose content is not that id's, which the copy therefore lacks. */
  mismatched: readonly string[];
  /** The ids of objects the commits and trees name that the repository does not hold, as a partial clone may not: nothing
   * fetched them, and the copy lacks them. */
  missing: readonly string[];
  /** Removes the copy. Never throws. */
  remove: () => void;
}

export interface Ports {
  agent: AgentPort;
  tests: TestsPort;
  /**
   * What the test turn changed that is not a test, by the rules pharn-guard uses for tests, relative to the root of the
   * work tree at `root`: the paths that differ between `from`, the id the `tree` port gave before the turn, and
   * `commit`, the turn's commit; each checked-out submodule, wherever it is, when the submodules'
   * own work trees differ between `from` and `to`, the id the `tree` port gave after the turn (a commit holds no
   * submodule's files); and pharn-guard's configuration when `commit` holds another than `base`, since the second check
   * reads it from `commit`. Throws when git cannot compare them. The driver never reads the entries: it stops a test
   * turn that has one, and records them.
   */
  nonTestFiles: (request: {
    root: string;
    base: string;
    from: string;
    to: string;
    commit: string;
    objects?: string | undefined;
  }) => readonly string[];
  gate: GatePort;
  check: CheckPort;
  swap: SwapPort;
  store: Store;
  /**
   * Commits every change in the work tree at `root`, even when there is none, with the filters `conversions` recorded
   * before the run's first step. `before` is the commit the turn started from: a file the turn left as it was stays as
   * `before` holds it, though another filter would change it, unless the turn put it under that filter or set the filter
   * up, which `programs`, what the `cleanPrograms` port gave just before the turn, says. A filter that fails on a file the
   * turn changed since, or put under it, is a failure too. Rejects when it cannot, or when it has not ended at its limit: the
   * error's `cause`, when it is a text, is the one line that says why, which the stop shows. The commit goes to `branch`,
   * the run's, whatever branch HEAD names then, and to no other: rejects when it would show on another one too. A file that
   * the turn renamed on disk in letter case alone is committed by its new name, unless `unlisted`, what the port of that name
   * gave just before the turn, has it: a setup command or a person renamed it. With HEAD off `branch` and without `before`,
   * the turn is committed only where nothing of `before` is lost and HEAD holds no other commit that one of `ledTo`, what the
   * `refIds` port gave just before the turn, holds (CORE-1660).
   */
  commit: (
    root: string,
    branch: string,
    message: string,
    conversions: Conversions,
    before: string,
    programs: ReadonlyMap<string, string>,
    unlisted: ReadonlySet<string>,
    ledTo: readonly string[],
  ) => Promise<void>;
  /**
   * The program git's configuration cleans files with in the work tree at `root`, by the name of each filter that has one.
   * Throws when git cannot read it.
   */
  cleanPrograms: (root: string) => ReadonlyMap<string, string>;
  /** The files on disk in the work tree at `root` that git does not list by their name there. Rejects when git cannot say. */
  unlisted: (root: string) => Promise<ReadonlySet<string>>;
  /**
   * Leaves in the work tree at `root` its commit and nothing else, as a new checkout holds it: every other file, those
   * git ignores included, is removed, and every file of the commit is written, whatever sparse checkout is set. The
   * files `keep` names, relative to `root`, stay as they are, and a checked-out submodule stays checked out, at the
   * commit recorded for it, when `before`, a commit or a tree, records another for it or none. With `setAside` only the files of the commit are removed, and any other is moved to a new directory, whose
   * path is returned; null when there was none. With `objects`, an object directory the `copyObjects` port gave, the
   * commit is checked out from it, and every file is read back against it. Throws when it cannot, and before it removes anything when `root` is not the run's own worktree.
   * It throws too when git wrote a file of the commit otherwise than the commit holds it, as a filter, an attribute or a
   * setting outside the commit's own `.gitattributes` says, a file that the base's and the commit's `.gitattributes` both
   * keep in Git LFS that holds the content its pointer names
   * aside: the gate would run other files than a green run delivers (CORE-1345). The same holds for the files of a
   * submodule left checked out, against the commit recorded for it (CORE-1368). Last, it makes the git directory of each
   * submodule in the worktree again as git clones it, so that the setup command's git starts no program that an agent turn
   * named there (CORE-1375). No filter runs at the checkout but those
   * `conversions` recorded before the run's first step, whose files it takes as it says there (CORE-1369); it throws when
   * the run changed one it cannot judge.
   */
  checkOutAlone: (request: {
    root: string;
    keep: readonly string[];
    before: string;
    setAside: boolean;
    objects?: string;
    conversions: Conversions;
  }) => string | null;
  /**
   * A copy of the objects of `commits`, each commit and every tree and blob of its tree, and of `trees`, each tree of
   * `trees` and every tree and blob in it, that git wrote from their content, read from the repository's own git
   * directory. An object the repository lacks, as a partial clone does, is named in `missing`, and nothing is fetched
   * for it: none of the repository's configuration is read. Throws, with git's message, when git cannot make the copy,
   * or a commit or a tree is not in the repository.
   */
  copyObjects: (request: { commits: readonly string[]; trees?: readonly string[] }) => Promise<ObjectCopy>;
  /**
   * A copy like `copyObjects`' of `commits` and `trees` without their files' contents: what `gateChanges`,
   * `nonTestFiles`, `changedFiles`, `unrecordedSubmodules`, `alteredSubmodules` and `notCheckedOut` read as `objects`
   * after a step, and `changedFiles` once a round checked its commit out (CORE-1384). Throws as `copyObjects` does.
   */
  copyTrees: (request: { commits: readonly string[]; trees: readonly string[] }) => Promise<ObjectCopy>;
  /**
   * True when anything in the work tree at `root`, a file git ignores included, was made, changed or moved there after
   * the driver last left it with no step running (`markIdle`), or when that time cannot be read. Throws when the work
   * tree cannot be read.
   */
  touchedSince: (request: { root: string }) => boolean;
  /** Marks now as the time the driver left the work tree at `root` with no step running. Never throws. */
  markIdle: (request: { root: string }) => void;
  /**
   * True when every file of the work tree at `root` that git does not ignore is as `commit` holds it, though some may be
   * missing: what `checkOutAlone` leaves when the driver is killed during it. Throws when git cannot read it.
   */
  holdsOnly: (request: { root: string; commit: string; conversions: Conversions }) => boolean;
  /**
   * True when `ancestor` is `commit` or in its history, false when it is not, read from the repository's own git
   * directory, where the squash reads the run's commits, with each commit's parents as it records them and `shallow`
   * read as it is, which can only take parents away. Throws when git cannot read either commit.
   */
  descends: (request: { ancestor: string; commit: string }) => boolean;
  /**
   * The commit that `squash` is to put in the place of the branch's iterations: it holds the last iteration's tree, and
   * only `candidate` leads to it yet. The one the branch is at when it was squashed before, null when the branch is at neither. Throws
   * when it cannot be made.
   */
  squashCommit: (request: SquashRequest) => string | null;
  /**
   * Moves the branch from its last iteration to `commit`, which `squashCommit` gave and `readAsShown` read, and keeps the
   * iterations under `ref`. Done again after it was done, it changes nothing. Throws when it cannot, with the iterations
   * kept under `ref` all the same. It needs the repository only, not the run's worktree.
   */
  squash: (request: SquashRequest & { commit: string | null }) => void;
  /**
   * What git in the repository shows a person of the change `base..commit`, where it is not what `objects` records
   * (CORE-1534). Read once the last check has passed, and before each squash: a turn can write to the git directory beside
   * an honest change. It writes nothing there, runs no program the repository names and fetches nothing. Rejects when git
   * cannot read what a person's would.
   */
  readAsShown: (request: ShownRequest) => Promise<Shown>;
  /**
   * The git directory that git in the repository, or in a linked worktree of it, takes for the shared one in its place, as
   * a file `commondir` there names it, or null when it takes the repository's own. Throws when it cannot be read.
   */
  otherGitDir: () => string | null;
  /**
   * The objects of the commit `base` that a replace ref in the repository stands in for, each with the one git shows, or
   * the id of zeros when git shows none. Rejects when git cannot read them.
   */
  replacedObjects: (request: { base: string }) => Promise<Record<string, string>>;
  /** HEAD of the work tree at `root`. Throws when it cannot be read. */
  head: (root: string) => string;
  /**
   * The id of the tree the work tree at `root` holds, untracked files included. Throws when it cannot be read. It is the
   * git tree a commit of the work tree would hold, followed, when submodules are checked out or the directory of one that
   * is not holds files, by a "+" and a hash of what they hold: the empty-change check (E12) compares only the part before
   * the "+". No filter runs while it is read but those `conversions` recorded before the run's first step.
   */
  tree: (root: string, conversions: Conversions) => string;
  /**
   * The id `tree` would give if `paths`, relative to `root`, were absent. The files are not removed. An ignored file, or
   * one that is not there, leaves the id unchanged. Throws when it cannot be read.
   */
  treeWithout: (root: string, paths: readonly string[], conversions: Conversions) => string;
  /**
   * `watch` with what the setup command `setup` reaches in the submodules it has checked out in the work tree at `root`,
   * whose tree id is `tree`: `run` read it in the checkout it was started in, which can lack a submodule or the commit
   * `base` records for one (CORE-1603). Read at the commits `base` records, `base` from `objects`, a copy `copyTrees` made,
   * where each submodule's trees are copied too. Asked once, after the entry's setup command and before any agent turn. It
   * takes nothing out of `watch`, and the driver never reads what it adds. A file whose content a submodule's repository lacks
   * is named and not followed. Throws when git cannot read it otherwise, when an object does not hold what its id names, or
   * when `package.json` writes twice a script it adds.
   */
  watchAfterSetup: (request: {
    root: string;
    base: string;
    tree: string;
    setup: string;
    watch: GateWatch;
    objects: string;
  }) => GateWatch;
  /**
   * What the work tree at `root` changed of the gate's definition from `base`, read from `tree`, the id `tree` gave
   * after the step: each entry names a package script of `watch.scripts` or a key of `watch.keys` whose value differs, a
   * file that matches `watch.files`, or, when `ignored` is not null, a file git ignores that matches them and differs
   * from `ignored`. Empty when nothing did. A submodule is read with those filters of `conversions` that hold there, as
   * `tree` reads it. Throws when git cannot read it. The driver never reads the entries: it stops the run when there is
   * one, and records them.
   */
  gateChanges: (request: {
    root: string;
    base: string;
    tree: string;
    watch: GateWatch;
    ignored: Record<string, string> | null;
    /** True after an agent turn that a round follows, which removes each file git ignores that `ignored` does not hold. */
    roundFollows?: boolean;
    conversions: Conversions;
    objects?: string | undefined;
  }) => readonly string[];
  /**
   * The files that differ between `from` and `to`, ids the `tree` port gave for the work tree at `root`, or a commit for
   * `from`, relative to its root: added, removed or changed, a report the run names like any other file. When the
   * submodules' part of the ids differs, every submodule either tree records, by its path and a `/`. Empty when the two
   * ids are the same, or name the same files. Read from `objects`, a copy `copyTrees` made, which holds both. Throws when
   * git cannot compare them. The driver never reads the entries: it stops the run when there is one, and records them.
   */
  changedFiles: (request: { root: string; from: string; to: string; objects: string }) => readonly string[];
  /**
   * The stat of each file git does not ignore in the work tree at `root`, tracked or not, those of its checked-out
   * submodules included, and the times of each directory above one, the root and the one above it included: what
   * `writtenFiles` compares once a gate command has exited. With `taken`, what it returned just before the driver
   * removed the reports, the files keep those stats and only the directories' times are taken again, so that the
   * removal is not the command's. Throws when git cannot list the files, or one cannot be read.
   */
  fileStats: (request: { root: string; taken?: FileStats }) => FileStats;
  /**
   * The files of `before`, which `fileStats` took for the work tree at `root` just before a gate command, whose stat
   * changed since, relative to the root: the command wrote them, though their bytes may be back as they were, since it
   * cannot set a file's change time back. With them, the directories it moved away and back, each with a `/` at its
   * end, the root as `./`: the files in one keep their stat, though the tests may have loaded others from its path. A
   * file `named` names, or one under an entry of it that ends with `/`, is left out: `named` is what `changedFiles`
   * returned for the command. Throws when a file cannot be read. The driver never reads the entries: it stops the run
   * when there is one, and records them.
   */
  writtenFiles: (request: { root: string; before: FileStats; named: readonly string[] }) => readonly string[];
  /**
   * The gate files git ignores in the work tree at `root`, each with a hash of its content: what `gateChanges` holds
   * the work tree against from the run's first agent turn on. Throws when git cannot read it.
   */
  ignoredGateFiles: (request: { root: string; watch: GateWatch }) => Record<string, string>;
  /**
   * What the git of the setup and gate commands reads of the repository and no commit holds, its hooks and its settings, each
   * by a name for people (CORE-1577), or of the submodules' git directories in the run's worktree: `of` says which. `keep` are
   * the files git ignores that a round's start leaves, as `checkOutAlone` is given them. It writes
   * nothing and starts no program that either names. Rejects when git cannot read it, or when a change of a hook or a file
   * would not show, since nobody may read it.
   */
  gitSettings: (request: {
    root: string;
    of: "repository" | "submodules";
    keep: readonly string[];
  }) => Promise<Record<string, GitSetting>>;
  /**
   * Those that are not as `before`, what `gitSettings` gave, holds them, each by its name and with a line that says what it
   * was and is. `leaves` says what a round's start removes and is left out: "hooks" that git ignores, once an agent turn has
   * ended that a round follows, "all" where a round was started and may have removed them, or "nothing". The driver only
   * counts them, and shows the names in the stop and the lines in the summary. Rejects when git cannot read it.
   */
  gitSettingChanges: (request: {
    root: string;
    of: "repository" | "submodules";
    keep: readonly string[];
    before: Record<string, GitSetting>;
    leaves: "nothing" | "hooks" | "all";
  }) => Promise<readonly { name: string; says: string }[]>;
  /**
   * Where each ref of the repository leads, as a git in the work tree at `root` finds it, also by the names that `foundRefs`
   * kept for earlier runs: no ref has to have one any more (CORE-1661). Rejects when git cannot say.
   */
  refs: (request: { root: string }) => Promise<Record<string, string>>;
  /** The id each ref of the repository leads to, every run's own and the stash included. Rejects when git cannot say. */
  refIds: (request: { root: string }) => Promise<readonly string[]>;
  /**
   * The refs that hide part of the change `base..commit` from a command that compares with them, and did not as `before`,
   * what `refs` gave, holds them (CORE-1619). Rejects when git cannot say.
   */
  hidingRefs: (request: {
    root: string;
    before: Record<string, string>;
    /** Those that `foundByRuns` gave: one that hides the change by where another run found it alone is `earlier` (CORE-1661). */
    earlier: readonly EarlierRef[];
    base: string;
    commit: string;
  }) => Promise<readonly LeftRef[]>;
  /**
   * What the refs are once the run has ended, against `before` (CORE-1611): `hiding`, those that hide part of the change
   * `base..commit`, and `moved`, each that leads elsewhere, in words for people. The driver hands both on and reads neither.
   * `now` is where each leads, which `foundRefs` keeps. Rejects when git cannot say.
   */
  refsLeft: (request: {
    root: string;
    before: Record<string, string>;
    earlier: readonly EarlierRef[];
    base: string;
    commit: string;
  }) => Promise<{ hiding: readonly LeftRef[]; moved: readonly string[]; now: Record<string, string> }>;
  /**
   * The names that do not lead where a run before run `id`, or beside it, found them, for `id`, which found the refs as `now`
   * (CORE-1661): a turn of that one can have moved one, and `id` would take it for the person's. Asked once the record is
   * read, as `changedBeside` is. `handedOn` is called once `foundRefs` has kept them for `id`, and removes what the runs that
   * have ended kept. Rejects when nothing can say.
   */
  foundByRuns: (request: {
    id: string;
    now: Record<string, string>;
  }) => Promise<{ earlier: EarlierRef[]; handedOn: () => void }>;
  /**
   * Keeps for the next `run`, outside the repository, where run `id` found the refs. `open` as `settingsLeft` has it. `close`
   * is called once the run has stopped, with where each ref leads then, or null when something can still move one, a hook or
   * a setting is not as the run found it, or nobody can say: each move from then on of a ref that was there then is the
   * person's. It never rejects.
   */
  foundRefs: {
    open: (id: string, found: { before: Record<string, string>; earlier: readonly EarlierRef[] }) => Promise<void>;
    close: (id: string, after: Record<string, string> | null) => Promise<void>;
  };
  /**
   * Why run `id` may not start its first agent turn, in lines for people, or null when it may: a hook or a git setting is
   * not as another run, one that goes on too, found it, so what this run recorded can hold what a turn of that one left, and
   * would count as the person's (CORE-1626). Asked once the record is read: what changes later differs from it. The driver
   * shows the text and reads nothing of it. `root` is the run's worktree. Rejects when nothing can say which runs there are.
   */
  changedBeside: (request: { id: string; root: string }) => Promise<string | null>;
  /**
   * Keeps for the next `run`, outside the repository, what every worktree shares of the same hooks and settings, so that
   * what a turn leaves there does not count as a person's then (CORE-1608). `open` keeps them before the run's first agent
   * turn, writes the same again before each later step, and rejects when it cannot. It is called with `refs`, those that hide
   * part of the change, just before the stop for them is written. `close` is called once the run has
   * stopped, compares them, and removes what was kept when nothing differs, there is none of `refs`, those the run left
   * hiding part of its change, which it keeps too, and, as `mayStillRun` says, nothing of the run can change them later.
   * "unreadable" when git could not say which: the next `run` then asks a person. It gives whether every hook and setting is
   * as it was and nothing can change one later, and never rejects.
   */
  settingsLeft: {
    open: (id: string, refs?: readonly LeftRef[]) => Promise<void>;
    close: (id: string, mayStillRun: boolean, refs: readonly LeftRef[] | "unreadable") => Promise<boolean>;
  };
  /**
   * The submodules `treeish`, a commit or a tree, records, at any depth, whose directory in the work tree at `root` holds
   * other files than the commit recorded for it, each by its path relative to the root with an id of the recorded commit
   * and what it holds: an edit or an untracked file not committed inside a checked-out submodule, a commit inside it
   * that `treeish` does not record, or any file in the directory of one that is not checked out. The same files held
   * against another recorded commit get another id. Empty when every one holds what `treeish` records. Throws when git
   * cannot read it. The driver records it just before the run's first agent turn, against the tree the work tree's
   * commit would then hold, and after a build or fix turn, against the turn's commit, counts only the paths whose id
   * differs from that record; it never reads the paths or the ids.
   */
  unrecordedSubmodules: (request: {
    root: string;
    treeish: string;
    conversions: Conversions;
    objects?: string | undefined;
  }) => Record<string, string>;
  /**
   * The checked-out submodules `treeish`, a commit or a tree, records, at any depth, that hold a file otherwise than the
   * commit recorded for them does, by the bytes on disk, each by its path relative to the root with an id of the recorded
   * commit and what its files hold: git shows no change where a filter, an attribute or a setting in the submodule's own
   * git directory converts a file at its checkout (CORE-1368). Files that are not tracked, or not there, are not read. So
   * is one where git tracks a file that is there and that commit does not hold, or neither tracks nor has one it holds:
   * git shows no change after a checkout that read another tree under a tree's id (CORE-1383). Throws when git cannot read
   * it, or an object of a submodule that does not hold what its id names. The driver records the answer just before the run's first agent turn, against the
   * tree the work tree's commit would then hold, and after a later round's setup command, against the turn's commit,
   * counts only the paths whose id differs from that record; it never reads the paths or the ids.
   */
  alteredSubmodules: (request: {
    root: string;
    treeish: string;
    objects?: string | undefined;
  }) => Record<string, string>;
  /**
   * The submodules `treeish`, a commit or a tree, records, at any depth, that are not checked out in the work tree at
   * `root`, whether their directory holds files or none, or whose repository sets a sparse checkout, each by its path
   * relative to the root with the commit recorded for it: no gate command runs on that commit, or not on every file of
   * it. For one that sets a sparse checkout, a space and a hash of the paths of the files that are not there follow, and
   * its own submodules are named too. One whose git directory is not the run's is named too, with ` elsewhere` last: a
   * round makes only the run's own again before the setup command (CORE-1375). `before` is the record from just before the run's first agent turn, empty
   * when that record is what is read: one inside a submodule that was not checked out then, so that the record could not
   * name it, is left out while the same commit is recorded for it as was then. With `leftOut`, one whose index marks a
   * file skip-worktree that its work tree does not hold is named too, with that hash, and so are one `before` has with a
   * hash while any file is not there, and one with a hash inside a submodule that was not checked out then: the driver
   * asks so after the test turn, whose tests run in the work tree as it is, and after a later round's setup command,
   * which may check a submodule out again as configuration or a hook a turn left in its repository says (CORE-1342).
   * Throws when git cannot read it. The driver records the answer just before the run's first agent turn, against the
   * tree the work tree's commit would then hold, and after a build or fix turn, against the turn's commit, counts only
   * the paths whose commit differs from that record: the next round has the setup command check the submodule out
   * again. After that command, and after the test turn, it counts those whose whole id differs (CORE-1376). It never
   * reads the paths or the ids otherwise.
   */
  notCheckedOut: (request: {
    root: string;
    treeish: string;
    before: Readonly<Record<string, string>>;
    leftOut?: boolean;
    objects?: string | undefined;
  }) => Record<string, string>;
  /**
   * The files the index of the work tree at `root` marks skip-worktree that the work tree does not hold, each by its path
   * relative to the root; submodules are not named. No gate command runs on such a file, and a test could write it, load
   * it and remove it unseen. The driver reads it after a later round's setup command, which may leave a file of the
   * commit off the disk again, and counts each as changed by the command (CORE-1342). Throws when git cannot read it.
   */
  leftOutFiles: (request: { root: string }) => readonly string[];
  /** The current time as an ISO string. */
  now: () => string;
  /** A monotonic clock in milliseconds, for durations. */
  monotonicMs: () => number;
  /**
   * True when another process with this id, started at `start` when it is not null, is running. Never true for the
   * driver's own process.
   */
  isAlive: (pid: number, start: string | null) => boolean;
  /** When the process with this id started, or null when that cannot be read. Recorded with every process id. */
  processStart: (pid: number) => string | null;
  /**
   * Kills what is left in the process group that the process with this id, started at `start`, led, once that process
   * has ended: what the step a killed driver left in flight left running. Kills nothing while a process runs with the id,
   * nor while one that has ended and waits to be reaped has it and another start, or no start was recorded.
   */
  endGroup: (pid: number, start: string | null) => void;
  /**
   * What `step`, which started at `since` under a driver that is gone, may have left running, in whatever process group or
   * session: null when there is nothing. `mark` is the `stepMark` of that driver, and `over` says that the run goes on from
   * nothing, so that what is said names no way to. None of it gets a signal.
   */
  leftSince: (request: { since: string; step: string; mark: number; over: boolean }) => Promise<LeftRunning | null>;
  /** What this driver marks its steps with, for the run's state: the driver never reads it, and hands it to `leftSince`. */
  stepMark: () => Promise<number>;
  /** The driver's own process id, recorded so that a resume can tell whether the driver still runs. */
  selfPid: number;
  /** Where the output of agent turns, gate commands and the check goes. */
  output: (chunk: string) => void;
}
