import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, normalize, posix, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { COMMAND_ADAPTER, createAgentPort, isAdapterName, NAMED_ADAPTERS, readsReplies } from "./agents/index.js";
import { namesPlaceholder } from "./agents/template.js";
import { branchName } from "./branch.js";
import { createCommandPorts, endGroup, isAlive, processStart } from "./command-ports.js";
import { CONFIG_KEYS, CONFIG_PATH, type FileOnlyValues, type RunFlag, type RunValues, readConfig } from "./config.js";
import {
  answerBlocker,
  answerRun,
  deliver,
  lackedBy,
  mayStillJudge,
  resumeBlocker,
  resumeRun,
  settingsRefusal,
  startRun,
  stoppedByLook,
} from "./driver/driver.js";
import { GATE_TIMEOUT_FLOOR_MS } from "./driver/gate-timeout.js";
import { stepName } from "./driver/machine.js";
import { candidateRef, iterationsRef, type LeftRef, type ObjectCopy, type Ports, runRefs } from "./driver/ports.js";
import { MAX_CRITERIA, MAX_GATES } from "./driver/prompt.js";
import { isRunId, newRunId } from "./driver/run-id.js";
import { createStore, makeDirDurably, type Store } from "./driver/run-store.js";
import {
  type Checker,
  type Conversions,
  type GateSandbox,
  isAgentTurn,
  MAX_AGENT_TIMEOUT_MS,
  MAX_QUESTIONS,
  type RunState,
  SWAP_OUTCOMES,
  type SwapOff,
  TEST_FIRST_MODES,
  type TestFirstMode,
  type TestFirstOff,
} from "./driver/state.js";
import { DISCOVERED_PATH, discoverGates } from "./gate/discover.js";
import { gitSettings, type SettingChange, settingChanges, worktreesIn } from "./gate/git-settings.js";
import { clearJunit, readJunit } from "./gate/junit.js";
import {
  checkCommand,
  clearCoverage,
  createCheckPort,
  installedVersion,
  PHARN_GUARD_CONFIG,
  PHARN_GUARD_PACKAGE,
  PHARN_GUARD_VERSION,
  pharnGuardArgv,
  STRICT_POLICY_FILE,
  STRICT_SIGNALS,
  TEST_INTEGRITY_MODE,
} from "./gate/pharn-guard.js";
import {
  acceptedAt,
  type FoundRefs,
  hidingRefs,
  movedByRuns,
  type Refs,
  refIds,
  refsLeft,
  refsOf,
  saysMoved,
  withoutHeads,
} from "./gate/refs.js";
import {
  directoriesAbove,
  directoryCountProblem,
  findSandbox,
  pinnedPaths,
  profileProblem,
  sandboxName,
  sandboxProblem,
  sandboxRefusal,
} from "./gate/sandbox.js";
import { shellWord } from "./gate/shell.js";
import {
  type FalseInBase,
  falseInBase,
  ledAway,
  otherGitDir,
  readAsShown,
  replacedObjects,
  writtenSince,
} from "./gate/shown.js";
import { createSwapPort, FILTERED_FILE, NOT_ONE_COMMAND } from "./gate/swap.js";
import {
  createGateChangesPort,
  createWatchAfterSetupPort,
  gateWatch,
  ignoredGateFiles,
  namesGitDirectory,
  namesLocalProgram,
  repeatsProblem,
  setupBaseOf,
  setupReach,
} from "./gate/watch.js";
import { fileStats, writtenFiles } from "./gate/writes.js";
import {
  createGit,
  GIT_MIN_VERSION,
  type Git,
  GitFailedError,
  gitVersionProblem,
  judgingGit,
  NotItsIdError,
  type OnlyCopy,
  passOverRepository,
  pathBytes,
  placeOf,
  putBackCommand,
  ReadTimeLimitError,
  recordedGitInRepository,
  recordedGitProblem,
  recordedGitVersionProblem,
  UnreadableObjectError,
  useRecordedGit,
  worktreeEnv,
} from "./git.js";
import {
  type AcceptanceRequest,
  acceptancePlace,
  accountHome,
  readAcceptance,
  recordAcceptance,
  revokeAcceptance,
} from "./host-acceptance.js";
import { FILL_IN } from "./init/config-file.js";
import {
  type Action,
  applyInit,
  checkInit,
  installedAgents,
  installedPaths,
  MANIFEST,
  planInit,
  readUnder,
  replacesConfig,
  unsafePath,
} from "./init/index.js";
import { PACKAGE } from "./init/pin.js";
import { codeIn, SKELETON_PATHS } from "./init/skeleton.js";
import { AGENT_SKILLS } from "./init/skill.js";
import { type LeftRefs, leftRefs } from "./left-refs.js";
import {
  cannotTell,
  closeMark,
  endLeft,
  fewOf,
  forget,
  leftSince,
  type Mark,
  markProblem,
  newMark,
  stepMark,
  stillThere,
} from "./left-running.js";
import { keptDir, type LeftSettings, leftSettings } from "./left-settings.js";
import { acquireLock, type LockResult, lockHolder, lockPath, removeLockDir } from "./lock.js";
import { baseRedStep, projectStep } from "./next-step.js";
import { copyRepositoryObjects } from "./objects.js";
import {
  ACTIONS_VARIABLE,
  type HostAcceptance,
  hostRefusal,
  placeLines,
  placementOf,
  RUNNER_VARIABLE,
} from "./place.js";
import {
  checkoutsAbove,
  findRepository,
  mainCheckout,
  misledProblem,
  placesOf,
  type Repository,
  writableRoot,
} from "./repository.js";
import { SEAL_HOME_ADVICE, sealPlace } from "./run-seal.js";
import { criteriaOf, MAX_TASK_BYTES, NEEDS_ANSWERS, NEEDS_TASK, readTask, type TaskSource } from "./task.js";
import { isTestFile } from "./test-files.js";
import { escapeControlCharacters, holdsControlCharacter, shown } from "./text.js";
import { testToolVersions, version } from "./version.js";
import { asidesOf, markIdle, removeStamp, removeSwap, touchedSince } from "./work-tree-files.js";
import {
  foldsLetterCase,
  placeRefusal,
  programsFoldLetterCase,
  type RepositoryPlaces,
  worktreePath,
} from "./worktree-path.js";

/** Where the command line writes. The binary passes process.stdout and process.stderr; tests pass collectors. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Where the command line runs: its working directory and the environment its child processes get. */
export interface Context {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * For tests only: the program that stands in for pharn-guard. The binary never sets it, and no environment variable
   * does: a run calls the pharn-guard this package pins.
   */
  pharnGuard?: readonly [string, ...string[]];
  /**
   * For tests only: the home directory that stands in for the account's, which holds the acceptances of this host. The
   * binary never sets it, and no environment variable does: the operating system names the account's.
   */
  home?: string;
  /** What `run -` reads the task from, and `answer -` the answers: by default the process's standard input. */
  stdin?: AsyncIterable<Uint8Array>;
}

/** Exit codes: 0 done (a run ended green), 1 a run stopped otherwise or could not go on, 2 the command line was not understood. */
export const EXIT_OK = 0;
export const EXIT_STOPPED = 1;
export const EXIT_USAGE = 2;

/** The iteration cap, at most this many agent turns per run, when --max-iter does not set it. */
export const DEFAULT_MAX_ITER = 3;

/** The highest --max-iter: a run that needs more turns than this is not converging. */
export const MAX_MAX_ITER = 100;

/** The most --junit files a run takes. */
export const MAX_JUNIT = 16;

/** The longest --junit path pharn-guard takes, in characters (its limit of a pattern, in pharn-guard 0.19.0). */
export const MAX_JUNIT_CHARS = 1024;

/** The most --allowed-path, and the most --protected-path, a run takes. */
export const MAX_PATHS = 64;

/** The time limit of one agent turn when --agent-timeout does not set it, in minutes. */
export const AGENT_TIMEOUT_MINUTES = 60;

/** The longest --agent-timeout, in minutes: a longer delay overflows Node's timer, which then fires at once. */
export const MAX_AGENT_TIMEOUT_MINUTES = Math.floor(MAX_AGENT_TIMEOUT_MS / 60_000);

/**
 * The time limit of each gate command at entry, before its duration is measured, when --gate-timeout does not set it,
 * in minutes: the upper bound of the pharn-oss gate runner (pharn/floor/gate-timeout-core.mjs, over 3 times a measured
 * 9-minute suite).
 */
export const GATE_TIMEOUT_MINUTES = 30;

/** The shortest limit of a gate command after entry when --gate-floor does not set it, in minutes. */
export const GATE_FLOOR_MINUTES = GATE_TIMEOUT_FLOOR_MS / 60_000;

// Lists only what is built. A command appears here in the pull request that adds its code and its test.
export const HELP = `pharn-loop: a task in, a green branch out, checked by a gate the agent cannot game.

Usage:
  pharn-loop run ("<task>" | --task-file <file> | -)
                 (--agent <agent> | --agent-command "<template>") --coverage <report>
                 [--gate "<command>" ...] [--junit <report> ...] [--setup "<command>"]
                 [--agent-timeout <minutes>] [--gate-timeout <minutes>] [--gate-floor <minutes>]
                 [--max-iter <n>] [--model <model>] [--gate-file <pattern> ...]
                 [--test-first auto|always|never]
                 [--allowed-path <path> ...] [--protected-path <path> ...]
                 [--accept-host-execution]
      Run the task in a new worktree on a new branch until the gate passes or the run stops.
      Prints the run id, the branch, the worktree and the pharn-guard version first, then the model
      when one is set, then where the run executes and whether it is unattended.
      Every option but --task-file and --accept-host-execution can be set in
      .pharn/loop.json instead.
  pharn-loop init [--agent <agent> ...] [--force | --check | --new]
      Set the loop up in this repository: the configuration file, the pinned version and a skill
      for each agent that starts a run. --new also writes a Node project to start from, where
      there is no code yet.
  pharn-loop host (accept | revoke | status)
      Accept that runs of this repository execute on this host, take that back, or show it.
  pharn-loop git-settings accept
      Take as yours each of the repository's hooks and git settings that is not as an earlier run
      found it, and each ref that run left holding part of its change: run names them, and refuses
      until you undo them or accept them.
  pharn-loop status [<id>]
      Show a run's state, where its branch and worktree are, and how it stopped. Without an id,
      the latest run.
  pharn-loop resume <id>
      Continue a run whose driver was killed, or look again at one whose check passed and that is
      not squashed.
  pharn-loop answer <id> ("<answers>" | --answer-file <file> | -)
      Answer the questions of a run stopped on them, and go on with it.
  pharn-loop clean [<id>] [--dry-run]
      Remove a stopped run's worktree, its refs and its state, squashing a green run first. Its
      branch is kept. Without an id, every run that has stopped; a run that has not stopped is
      kept and named. A run whose worktree holds the only copy of a submodule commit its branch
      records is kept until a remote-tracking ref of that copy reaches it: clean names the git
      push and git fetch that do so. Without an id, a run is also kept whose last turn was not
      committed since a hook or a git setting changed beside it: only its worktree holds that
      work, and clean <id> removes both. A run is kept too while something it left running may
      still change a hook or a git setting. So is one that clean does not squash, while its branch
      is at a squash that was not taken back: clean names the git update-ref that does so.
      --dry-run says what clean would remove and keep, and changes no ref, worktree, run state or
      lock.
  pharn-loop --help       Show this help.
  pharn-loop --version    Print the version.

A run starts from the commit HEAD points to and never touches this checkout: changes that are not
committed are not part of it. It works in its own worktree under $XDG_STATE_HOME/pharn-loop (or
~/.local/state/pharn-loop), which must be outside this repository's work tree and its git
directory: run refuses one inside them. It works on a branch pharn-loop/<slug>-<suffix>, the suffix
from the run id. Every agent turn is committed; a green run is squashed into one commit. Nothing is
pushed. Runs in one repository can go on side by side.

The task is the argument, the text of the file --task-file names (relative to this directory), or
with - what standard input holds until it ends. Each is read the same way: a byte order mark at its
start and the line breaks at its end are dropped, and it must be UTF-8 text with no NUL character,
at most ${MAX_TASK_BYTES} bytes once those are dropped. Its checklist items (- [ ] text, or [x], at any
depth, outside a fenced code block or an HTML comment) are its acceptance criteria, at most ${MAX_CRITERIA}, one
line each. The prompt holds the task as it is, then the criteria. The task is kept in the run's state
under the git directory, never in the work tree, a commit or a process's arguments; the branch name
holds a slug made from it. An argument that starts with - goes after --.

--agent starts claude-code (Claude Code) or codex (Codex CLI) headless, in the mode that asks no
question and limits the agent to the run's worktree as far as that agent can. --agent-command runs
any other headless agent with sh -c: {prompt_file} in it stands for the file that holds the prompt,
{cwd} for the worktree and {model} for the model, each as one word, quoted or not, and the prompt
is also its standard input. Nothing limits what such a command reaches. An agent turn past
--agent-timeout (default ${AGENT_TIMEOUT_MINUTES}, at most ${MAX_AGENT_TIMEOUT_MINUTES} minutes) is killed with every process it started; the
gate judges what the first such turn left, and the second ends the run terminal.

The gate reads the diff. It does not see what the agent's code and the gate commands do outside
git: files written elsewhere, the network, the credentials they can read. So run fixes where the
run executes, before anything is made for it, and prints it: ci on a GitHub-hosted runner
(${ACTIONS_VARIABLE}=true and ${RUNNER_VARIABLE}=github-hosted, as GitHub sets them), local everywhere
else, a self-hosted runner and a container you start included; CI alone is not read. A local run
executes on this host, as your user, and starts only once you accepted that: for this repository
with host accept, kept in your home directory and never in the repository, or for one run with
--accept-host-execution. Neither has a key in the configuration file. Without one, run makes
nothing and starts no agent. A run in a CI job is unattended: nobody answers it. status and the
run's summary print both.

The gate is the --gate commands, each run with sh -c, then pharn-guard check (pharn-guard
${PHARN_GUARD_VERSION}, pinned) on the run's commits against the commit it started from, once every
command passed. --coverage names the lcov or Cobertura report the commands write, a file relative
to the repository root; pharn-guard reads it, and a round that leaves it missing or empty is not
green. Without --gate, a Node project's commands are taken from package.json at that commit: the
first of test:coverage and test, then lint, typecheck and format:check, each run as that commit's
script text, with its pre and post scripts, and node_modules/.bin on the PATH. The gate runs once
on the starting commit before any agent turn, pharn-guard included: a command that fails there, or
does not finish within --gate-timeout (default ${GATE_TIMEOUT_MINUTES} minutes), or no coverage report, stops the run.
Each command's limit after that is 4 times the time it took there, and at least --gate-floor
(default ${GATE_FLOOR_MINUTES} minutes), which only lengthens it. A command killed at its limit is unmeasured, never
passed. pharn-guard exit 2 ends the run terminal.

A step that changes a gate command's script in package.json, a script it calls by name, a
package.json key of a test, coverage, lint or format tool, or a gate file stops the run before any
later command reads it: after each step but the check, the work tree is compared with the starting
commit. An agent turn or a gate command stops it needs-person (gate-command-changed); the setup
command or an entry command, which run on the starting commit, stop it blocked-at-entry
(gate-changed-at-entry). From the first agent turn on, a gate file git ignores counts too, and so do
the repository's hooks, git settings and replace refs, which the setup command may write
(docs/LIMITS.md), and a file of the commit that .git/info/exclude names, which a search or a linter
then passes over. After a run that stopped for one, or was killed, the next run does not start while
one is not as that run found it, until you undo it or git-settings accept takes it as yours. What a
run that still goes on found otherwise counts the same. A run asks once more just before its first
agent turn: when one differs then, it ends there without a stop, and pharn-loop resume goes on once
that is undone or accepted. A branch, tag or remote-tracking ref that a step leaves
holding part of the run's change stops the run too, since it hides that part from a gate
command that checks only what changed, and the next run does not start while the ref still
leads there; a git fetch stops nothing but when a file it brings is as the run changed it.
Where an earlier run found such a ref counts as well, so a run that merges what was fetched
during the run before it stops once, unless git-settings accept took that ref as yours first.
The summary names the branches and tags that moved, however the run ended. The
gate files are a default list of test runners', coverage tools', build tools', package managers',
linters', formatters' and type checkers' settings and ignore files (docs/LIMITS.md), every program
git holds in a node_modules/.bin, and each --gate-file pattern: one without / matches the file name
at any depth, one with / is relative to the repository root, and * matches within a name. One with a
.git part is refused: no commit holds a file there. A file the gate reads that is none of these is
not compared. pharn-guard reads .pharn/ci.yml from the starting commit; a
run that changes it, or ${CONFIG_PATH}, is not stopped, and its summary says so. A script or key of
those written twice in package.json counts as changed, and a starting commit that has one is
refused, or stops at the setup command when only what that command checks out leads to it: node
--run reads the first value, npm and pnpm the last.

A gate command that changes or writes a file git does not ignore, even when it puts the bytes back
before it exits, or moves HEAD, stops the run needs-person (gate-changed-files), or
blocked-at-entry (gate-changed-files-at-entry) on the starting commit: build outputs, caches and
the --coverage and --junit reports must be ignored, and no commit may hold them.

Each agent turn's prompt holds the task, its acceptance criteria, the gate commands, the iteration
and the time limit. After a red gate it also holds what was red: the commands that failed with the
end of their output, or pharn-guard's fix objects. A run makes at most --max-iter agent turns
(default ${DEFAULT_MAX_ITER}, at most ${MAX_MAX_ITER}), then stops cap with its branch as the last turn left it. A fix that only
a person can make, a review or a split of the change, stops the run needs-person.

When the task is too unclear to build, the build turn may change no file and make its whole final
message a JSON object of 1 to ${MAX_QUESTIONS} questions (schema/pharn-loop-reply.v1.json). The run then stops
needs-person (task-unclear), with no commit, and status shows the questions. answer reads the
answers as run reads a task, keeps them in the run's state, never in the work tree or a commit, and
runs the build turn again with the questions and the answers under the task. A run takes one round
of questions. The output of --agent-command is not read, so such an agent cannot ask.

--test-first (default auto) puts a test turn before the build turn: the agent writes the task's
tests and nothing else, every file it changes must be a test by pharn-guard's rules, and the driver
runs the test command and must see at least one test fail, on an assertion or because the code it
tests does not exist yet; a test file that does not load does not count. The test command is the
first gate command after which a --junit report is there on the starting commit. auto turns it on
when that command ran at least one test there, always whenever there is one, never not at all; the
summary says when it is off and why. A test turn that changes another file, or whose tests all pass,
stops the run needs-person. The build turn may edit the tests; after a green check pharn-guard
checks the build once more against the test turn's commit, so a test the build deleted, skipped or
left with no assertion is red.

After the last green check, pharn-guard's swap check runs the tests the run added or changed on
the starting commit's code, with the test command: vitest, jest or pytest, as one command, whose
--junit report says which file each test is in. Tests that all pass there do not detect the
change: the run stops needs-person. Its other results end the run green, and the summary names
each, or why the check did not run.

--setup runs in the run's worktree before the gate, to install what the gate needs: at entry, and
again before each round after an agent turn, which starts from the turn's commit alone, with every
other file removed, those git ignores included. So it must be a command that can run again. A
package script it runs and a file of the starting commit a word of it names, such as setup.sh in
"sh setup.sh", are compared with the starting commit as a gate command's are. What it leaves
running in the background is killed once it exits: start a service the gate needs before the run.
--junit names a JUnit XML file the commands write, relative to the repository root; pharn-guard
reports it in its flaky section, and only warns when it is missing. --allowed-path and
--protected-path are accepted and not used yet: they are planned.

--model names the model the agent uses: claude-code and codex get it as their own --model option,
and an --agent-command as {model}, which the command must then hold. Without --model the agent
picks its own, and an --agent-command must not hold {model}. A model in the configuration file is
not used when the file's agentCommand has no {model}, or when the command line names the agent:
run says so. pharn-loop does not check which model the agent used.

The configuration file ${CONFIG_PATH}, when the commit the run starts from has one, sets the same
values: each key is the option's name in camelCase (maxIter for --max-iter, gate for --gate,
allowedPaths for --allowed-path, protectedPaths for --protected-path). It is read from that
commit, never from the work tree, and checked against the schema schema/pharn-loop.v1.json: a key
the schema does not have is an error. An option on the command line wins over the file; a list
given on the command line replaces the file's. The file holds no secret: tokens and API keys come
from the environment.

init --new starts a project in a repository with no code: no file but a readme, a license, git's
and agents' own. It writes package.json with a test script that passes and writes both reports,
.gitignore, src/index.js, test/index.test.js and a configuration with nothing to fill in, and names
each. A configuration init wrote before is replaced while nothing in it is changed. Run npm install
and commit the files, then run. Where there is code it writes nothing and exits 1. The files are the
same each time: no model writes them.

init writes ${CONFIG_PATH} once, with each value only you know marked FILL IN, which run refuses
until it is filled in; without --new it never replaces that file. In a Node project it pins this version in
package.json's devDependencies; run your package manager's install after. For each --agent it
installs a skill: claude-code gets .claude/skills/pharn-loop/SKILL.md, typed as /pharn-loop <task>,
and codex .agents/skills/pharn-loop/SKILL.md, typed as $pharn-loop <task>. The skill starts run in
the background with the task as standard input, and reads status. Without --agent, init updates the
skills installed already. Unless --force, it keeps a skill changed by hand, a skill or a pin that a
newer pharn-loop wrote, and a .claude/commands/pharn-loop.md that is /pharn-loop already. init
writes only inside the repository, through no symbolic link, and makes no network or model request.
--check writes nothing and exits 1 when a file differs from what this version writes, or a value is
still to fill in. Commit the files: a run reads the configuration from the commit it starts from.

The run's state is kept under the git directory, never in the work tree.
Exit codes: 0 green, 1 any other stop or a run that could not start, 2 a usage error or a
configuration file that is not valid. init exits 1 when it kept a file that is not as this version
writes it, could not write one, or --check found a difference. clean exits 1 when it keeps the run
it was given; without an id, only when it cannot read or remove a run. host status exits 1 when no
acceptance counts.

https://github.com/pharn-dev/pharn-loop
`;

/**
 * The commands, each with the options it takes besides --help and --version. An option given to a command that does
 * not take it is a usage error that names the command that does: the first one listed here.
 */
const COMMAND_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  run: new Set(["task-file", "accept-host-execution", ...CONFIG_KEYS.map(({ flag }) => flag)]),
  init: new Set(["agent", "force", "check", "new"]),
  host: new Set(),
  "git-settings": new Set(),
  status: new Set(),
  resume: new Set(),
  answer: new Set(["answer-file"]),
  clean: new Set(["dry-run"]),
};

/** Runs the command line and returns the exit code. Writes only through io. */
export async function main(
  argv: readonly string[],
  io: Io,
  context: Context = { cwd: process.cwd(), env: process.env },
): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    // The parser's message quotes the argument as typed, so its control characters are escaped first.
    const message = error instanceof Error ? error.message : String(error);
    return usageError(io, escapeControlCharacters(message));
  }
  const [command, ...rest] = parsed.positionals;
  if (command !== undefined && !Object.hasOwn(COMMAND_OPTIONS, command)) {
    // An unknown command is an error even next to --help or --version.
    // Shown as a JSON string. JSON.stringify escapes only C0 controls, so DEL and C1 controls are escaped after it.
    return usageError(io, `unknown command ${escapeControlCharacters(JSON.stringify(command))}`);
  }
  if (parsed.values.version) {
    io.stdout(`${version}\n`);
    return EXIT_OK;
  }
  if (parsed.values.help) {
    io.stdout(HELP);
    return EXIT_OK;
  }
  if (command === undefined) return usageError(io, "no command given");
  const misplaced = misplacedOptions(command, parsed.values);
  if (misplaced !== null) return usageError(io, misplaced);
  const given = parsed.values as Record<string, unknown>;
  const agents = listOf(given.agent);
  const values = runValues(parsed.values);
  const taskFiles = listOf(given["task-file"]);
  try {
    if (command === "run") {
      if (agents.length > 1) return usageError(io, "run takes one --agent");
      return await run(rest, taskFiles, values, given["accept-host-execution"] === true, io, context);
    }
    if (command === "init") {
      const flags = { force: given.force === true, check: given.check === true, fresh: given.new === true };
      return init(rest, agents, flags, io, context);
    }
    if (command === "host") return host(rest, io, context);
    if (command === "git-settings") return await settingsCommand(rest, io, context);
    if (command === "status") return status(rest, io, context);
    if (command === "clean") return await clean(rest, given["dry-run"] === true, io, context);
    if (command === "answer") return await answer(rest, listOf(given["answer-file"]), io, context);
    return await resume(rest, io, context);
  } catch (error) {
    io.stderr(`pharn-loop: ${escapeControlCharacters(error instanceof Error ? error.message : String(error))}\n`);
    return EXIT_STOPPED;
  }
}

export { escapeControlCharacters } from "./text.js";

/**
 * The parser's options: --help, --version, --task-file, one option of `run` for each key of the configuration file,
 * init's --force, --check and --new, answer's --answer-file, a list for the same reason as --task-file, and clean's --dry-run. --task-file has no key: a task in the configuration would be a file of the repository
 * holding it. It is a list, so that giving it twice is an error rather than the last one winning. --agent is a list
 * too: init takes it once per agent, and run refuses a second one.
 */
export const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  "task-file": { type: "string", multiple: true },
  "accept-host-execution": { type: "boolean" },
  ...Object.fromEntries(CONFIG_KEYS.map(({ flag, multiple }) => [flag, { type: "string", multiple }])),
  agent: { type: "string", multiple: true },
  force: { type: "boolean" },
  check: { type: "boolean" },
  new: { type: "boolean" },
  "answer-file": { type: "string", multiple: true },
  "dry-run": { type: "boolean" },
} as const satisfies NonNullable<Parameters<typeof parseArgs>[0]>["options"];

function parse(argv: readonly string[]) {
  return parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
}

/**
 * The values of `run`'s options among those the parser gave: each a string, or a list for a `multiple` option. --agent,
 * which the parser takes as a list for init, is its first item: `run` refuses a second one before it reads this.
 */
function runValues(parsed: Record<string, unknown>): RunValues {
  const values: Record<string, string | string[]> = {};
  for (const { flag, multiple } of CONFIG_KEYS) {
    const value = parsed[flag];
    if (typeof value === "string") values[flag] = value;
    else if (Array.isArray(value)) {
      const items = value as string[];
      if (multiple) values[flag] = items;
      else if (items[0] !== undefined) values[flag] = items[0];
    }
  }
  return values as RunValues;
}

/**
 * Why the options given do not suit `command`, or null when they do: each option that belongs to another command is
 * named, with the command it belongs to.
 */
function misplacedOptions(command: string, given: Record<string, unknown>): string | null {
  const own = COMMAND_OPTIONS[command] ?? new Set<string>();
  const byOwner = new Map<string, string[]>();
  for (const option of Object.keys(OPTIONS)) {
    if (option === "help" || option === "version" || own.has(option) || given[option] === undefined) continue;
    const owner = Object.keys(COMMAND_OPTIONS).find((name) => COMMAND_OPTIONS[name]?.has(option)) ?? "run";
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), `--${option}`]);
  }
  if (byOwner.size === 0) return null;
  return [...byOwner]
    .map(([owner, options]) => {
      const named = options.length === 1 ? `${options[0]} is an option` : `${and(options)} are options`;
      return `${named} of ${owner}, not of ${command}`;
    })
    .join("; ");
}

/** The strings the parser gave for an option it takes as a list, none when it gave none. */
function listOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function run(
  rest: readonly string[],
  taskFiles: readonly string[],
  cli: RunValues,
  acceptHost: boolean,
  io: Io,
  context: Context,
): Promise<number> {
  const source = taskSource(rest, taskFiles);
  if ("error" in source) return usageError(io, source.error);
  // The values the command line gives are checked before git is asked anything; the file's after it is read.
  const given = valueProblem(cli, (flag) => `--${flag}`);
  if (given !== null) return usageError(io, given);
  // A command template on the command line takes its model from the command line alone: the file's is not read.
  const givenPairing = cli["agent-command"] === undefined ? null : templateModelProblem(cli, (flag) => `--${flag}`);
  if (givenPairing !== null) return usageError(io, givenPairing);
  // git is asked for the root below, as ever: this only settles which git that is.
  const repository = repositoryOf(io, context);

  // Before the first git: startAlone tells by it what a program of git's configuration left running.
  // Refused here, before any step, and so before any model is paid.
  const unmarked = await stepsProblem();
  if (unmarked !== null) return refuse(io, unmarked);
  const mark = await newMark();
  try {
    return await runMarked(repository, source.source, cli, acceptHost, io, context, mark);
  } finally {
    closeMark(mark);
  }
}

/** The rest of `run` once its options are read: its first gits, which start with `mark`, and what follows. */
async function runMarked(
  repository: Repository,
  source: TaskSource,
  cli: RunValues,
  acceptHost: boolean,
  io: Io,
  context: Context,
  mark: Mark,
): Promise<number> {
  // It may fetch: in a partial clone the base is read, and the worktree made, before any agent turn of this run. A
  // program that the repository's configuration names runs then, one of an earlier run's turn too that a person took as
  // theirs or that another run left meanwhile, and startAlone undoes what it did here. From then on `later`, the driver's own git (`ports`) and every other command's fetch nothing.
  const git = createGit(context.env, { fetches: true, mark });
  // git's version is read before git is asked anything else: no run starts on a git older than the driver needs.
  const oldGit = gitVersionProblem(context.env);
  if (oldGit !== null) return refuse(io, oldGit);
  // Before any git that could start a program an earlier run's turn left: those of this reading start none.
  const changed = await changedByRuns(repository, io, context);
  if (changed !== null) return refuse(io, changed);
  // The gits that follow have no limit of their own.
  const silent = noAnswer(git, context.cwd);
  if (silent !== null) return refuse(io, `cannot start: ${lookAt(silent)}`);
  let root: string;
  try {
    root = git.toplevel(context.cwd);
  } catch {
    return refuse(io, "not inside a git work tree");
  }
  if (!git.hasCommit(root)) return refuse(io, noCommit(git, root));
  if (!git.canCommit(root)) {
    return refuse(io, "git has no name and email to commit the run's work with: set user.name and user.email");
  }
  // The base, the configuration and the gate commands are settled before anything is made for the run: a run that
  // cannot start leaves nothing behind.
  const base = git.head(root);
  const commonDir = git.commonDir(root);
  const trees = await baseTrees(git, context.env, root, commonDir, base);
  if ("refusal" in trees) return refuse(io, trees.refusal);
  const from = { git, root, commonDir, base, trees, mark };
  try {
    return await runFrom(from, source, cli, acceptHost, io, context);
  } catch (error) {
    if (!(error instanceof NotItsIdError || error instanceof UnreadableObjectError)) throw error;
    return refuse(io, `cannot start from the base ${base}: ${escapeControlCharacters(baseProblem(error))}`);
  } finally {
    // The copy there is now: `runFrom` makes another once it has waited for the task.
    from.trees.remove();
  }
}

/** What a person does when an object of the base is not what its id names or is gone: nothing here repairs it (CORE-1535). */
const NEW_CLONE = "run in a new clone from the remote, and commit again there what the remote does not hold";

/** The same, after what says that an object is stored under another's id. */
const FORGED = `an agent turn of an earlier run can leave a repository so, and nothing here repairs it: ${NEW_CLONE}`;

/** The same, after what git said, which does not tell a damaged object from a fetch that failed. */
const UNREADABLE =
  "when an object of the base is lost or damaged, as an agent turn of an earlier run can leave it too, nothing here " +
  `repairs it: ${NEW_CLONE}`;

/** Why a run cannot start from the checkout at `root`, whose HEAD names no commit git can read. */
function noCommit(git: Git, root: string): string {
  let id: string;
  try {
    id = git.head(root);
  } catch {
    return `the repository has no commit to start from: ${projectStep(namesIn(root))}`;
  }
  return `git cannot read the commit ${id}, which HEAD names; ${UNREADABLE}`;
}

/** The names of the entries of the directory `root`, none when it cannot be read: only a message is made from them. */
function namesIn(root: string): string[] {
  try {
    return readdirSync(root);
  } catch {
    return [];
  }
}

/** What `error`, of a read of the base, says, and what to do when an object is not what its id names or cannot be read. */
function baseProblem(error: unknown): string {
  const said = messageOf(error);
  if (error instanceof NotItsIdError) return `${said}; ${FORGED}`;
  return error instanceof UnreadableObjectError ? `${said}; ${UNREADABLE}` : said;
}

/**
 * A copy of the commit and trees of `base` that git wrote from their content, without its files, or why the run cannot
 * start from it: what `run` reads of the base, it reads there (CORE-1535). git finds an object by the id it is stored
 * under and does not hash it, and a turn of an earlier run can store another tree under one of the base's.
 */
async function baseTrees(
  git: Git,
  env: NodeJS.ProcessEnv,
  root: string,
  commonDir: string,
  base: string,
): Promise<ObjectCopy | { refusal: string }> {
  const refused = (why: string) => ({ refusal: `cannot start from the base ${base}: ${why}` });
  try {
    // The copy fetches nothing. This lists every tree, so git fetches first those a clone made with --filter=tree:0 lacks.
    git.filesOf(root, base);
    const trees = await copyRepositoryObjects(env, commonDir, [base], [], undefined, false);
    const lacks = lackedBy(trees, "that the base names");
    if (lacks === null) return trees;
    trees.remove();
    return refused(`${lacks}; ${trees.mismatched.length > 0 ? FORGED : UNREADABLE}`);
  } catch (error) {
    const said = escapeControlCharacters(messageOf(error));
    // Neither a time limit nor an error of the system, such as a full disk, says anything of the objects.
    const isGits = !(error instanceof ReadTimeLimitError) && (error as NodeJS.ErrnoException).code === undefined;
    return refused(isGits ? `${said}; ${UNREADABLE}` : said);
  }
}

/**
 * Why no run can end green on `base`, whose commit and trees are in the copy `objects`: the repository stores another
 * content under the id of one of its objects, in any copy, or a commit-graph gives it another tree. Null when neither is so.
 */
async function poisonedBase(
  env: NodeJS.ProcessEnv,
  commonDir: string,
  base: string,
  objects: string,
): Promise<string | null> {
  let found: FalseInBase;
  try {
    found = await falseInBase(env, commonDir, { base, objects });
  } catch (error) {
    return messageOf(error);
  }
  const lacks = lackedBy({ mismatched: found.mismatched, missing: [] }, "");
  if (lacks !== null) return `${lacks}; ${FORGED}`;
  if (found.files.length === 0) return null;
  return (
    `git in this repository does not show what it holds, in ${fewOf(found.files.map((path) => JSON.stringify(path)))}: a ` +
    `commit-graph gives it another tree. Remove objects/info/commit-graph and objects/info/commit-graphs/ in ${commonDir}, ` +
    "and in each directory that objects/info/alternates there names: git makes them anew"
  );
}

/**
 * What `run` settled before it reads the base: the checkout at `root`, its git directory, the base and its copy, and what
 * tells the processes its first gits leave running.
 */
interface RunBase {
  git: Git;
  root: string;
  commonDir: string;
  base: string;
  trees: ObjectCopy;
  mark: Mark;
}

/** The rest of `run`: reads the base from its copy, makes the run and drives it. `run` removes the copy at the latest. */
async function runFrom(
  from: RunBase,
  source: TaskSource,
  cli: RunValues,
  acceptHost: boolean,
  io: Io,
  context: Context,
): Promise<number> {
  const { git, root, commonDir, base } = from;
  const { objects } = from.trees;
  // The configuration is read from the base commit, as the gate commands from package.json: a run cannot change it.
  const text = git.showFile(root, base, CONFIG_PATH, objects);
  let file: RunValues = {};
  let fileOnly: FileOnlyValues = {};
  if (text !== null) {
    const read = readConfig(text);
    if ("errors" in read) {
      return configError(
        io,
        read.errors.map((error) => `${CONFIG_PATH} at ${base}: ${escapeControlCharacters(error)}`),
      );
    }
    file = read.values;
    fileOnly = read.fileOnly;
  }
  const { values, fromFile, unread } = merged(cli, file);
  // The command line's values passed above, so a value that fails here is the file's.
  const label = (flag: RunFlag): string => (fromFile.has(flag) ? labelOf(flag) : `--${flag}`);
  const fileProblem = valueProblem(values, label);
  if (fileProblem !== null) return configError(io, [`${CONFIG_PATH} at ${base}: ${fileProblem}`]);
  const unusedModel = unusedFileModel(values, fromFile, unread);
  const model = unusedModel === null ? (values.model ?? null) : null;
  // A command template on the command line passed above, so a template that does not go with the model is the file's.
  const pairing = templateModelProblem({ ...values, model: model ?? undefined }, label, true);
  if (pairing !== null) return configError(io, [`${CONFIG_PATH} at ${base}: ${pairing}`]);
  const agent = agentOf(values);
  if (agent === null) {
    return usageError(io, `run needs --agent or --agent-command, or agent or agentCommand in ${CONFIG_PATH}`);
  }
  const [coverage] = values.coverage ?? [];
  if (coverage === undefined) {
    return usageError(
      io,
      `run needs --coverage <report>, or coverage in ${CONFIG_PATH}: the coverage report the gate commands write`,
    );
  }
  const minutes = values["agent-timeout"] ?? String(AGENT_TIMEOUT_MINUTES);
  const gateMinutes = values["gate-timeout"] ?? String(GATE_TIMEOUT_MINUTES);
  const floorMinutes = values["gate-floor"] ?? String(GATE_FLOOR_MINUTES);
  const maxIter = values["max-iter"] ?? String(DEFAULT_MAX_ITER);
  const [setup = null] = values.setup ?? [];
  // pharn-guard refuses a JUnit pattern with "//" in it, so each path is passed on as normalize writes it.
  const junit = (values.junit ?? []).map((path) => posix.normalize(path));
  let gates = values.gate ?? [];
  let discovered: string[] = [];
  // Read in both cases: the scripts a --gate command calls by name are compared with the base's too.
  const manifest = git.showFile(root, base, "package.json", objects);
  if (gates.length === 0) {
    const found =
      manifest === null ? { error: `there is none: ${projectStep(namesIn(root))}` } : discoverGates(manifest);
    if ("error" in found) {
      // Without the help: what is missing is in the repository, and the line says what to do about it.
      return configError(io, [
        `run needs --gate, or gate in ${CONFIG_PATH}: no gate command found in package.json at ${base}: ${found.error}`,
      ]);
    }
    gates = found.gates.map((gate) => gate.command);
    discovered = found.gates.map((gate) => gate.script);
  }
  // A worktree in a work tree of the repository would be a change in the developer's files (CORE-1241): refused before
  // the task is read and before the lock. The path is the run's own, not one like it: the run id is not made from the
  // task, and only the branch name is.
  const id = newRunId();
  const path = worktreePath(context.env, commonDir, id);
  const places = { checkout: root, gitDir: commonDir, worktrees: git.worktrees(root) };
  const misplaced = placeRefusal(context.env, path, places);
  if (misplaced !== null) return refuse(io, misplaced);
  const gateFiles = values["gate-file"] ?? [];
  // The setup command runs again before each round, on the turn's commit (CORE-1266): the scripts it runs and the files
  // of the base it reaches are compared as a gate command's are (CORE-1360).
  // A name finds a file, and a program, in any letter case where the file system that holds it does not tell case apart. The
  // worktree's is asked again once the worktree is there: before, no name may tell. A shell is in /bin, npm beside node.
  const guessed = foldsLetterCase(path);
  const programsFold = programsFoldLetterCase();
  const reachOf = (reads: Git, copy: string, hidden: readonly string[] = [], folds = guessed) => {
    if (setup === null) return { files: [], commands: [], unread: [] };
    const held = setupBaseOf(reads, root, base, copy, hidden, folds);
    return { ...setupReach(setup, manifest, held, programsFold), unread: held.unread() };
  };
  const reached = reachOf(git, objects);
  let { files: named, commands } = reached;
  const watchOf = () => gateWatch(manifest, discovered, [...gates, ...commands], [...gateFiles, ...named]);
  let watch = watchOf();
  // What the gate of a base that writes twice a script or key the run compares runs cannot be told, so the run is refused
  // before anything is made.
  const repeats = (): string | null => repeatsProblem(base, manifest, watch);
  const twice = repeats();
  if (twice !== null) return refuse(io, twice);
  // The task is read once nothing but it can refuse the run: standard input may wait for its end. It is data from here
  // on: stored in the run's state and written into prompts. No process gets it as an argument: git gets only the
  // branch name, whose slug is made from it.
  // No copy of the base is there meanwhile: Ctrl-C would leave it behind. What is left to read comes from another.
  const waits = source.kind === "stdin";
  // What the gits above left running does not outlive the wait either, so that what the person's own pipe starts meanwhile
  // does not count as theirs.
  if (waits) {
    from.trees.remove();
    try {
      await endLeftOf(io, commonDir, from.mark);
    } catch (error) {
      return refuse(io, `cannot start from the base ${base} alone: ${escapeControlCharacters(messageOf(error))}`);
    }
  }
  const read = await readTask(source, { cwd: context.cwd, stdin: context.stdin ?? process.stdin });
  if ("error" in read) return usageError(io, read.error);
  if (waits) {
    // Asked again: another run can have ended meanwhile, and left what it kept.
    const changed = await changedByRuns({ root, commonDir }, io, context);
    if (changed !== null) return refuse(io, changed);
    try {
      forget(from.mark);
    } catch (error) {
      return refuse(io, `cannot start from the base ${base} alone: ${escapeControlCharacters(messageOf(error))}`);
    }
    const trees = await baseTrees(git, context.env, root, commonDir, base);
    if ("refusal" in trees) return refuse(io, trees.refusal);
    from.trees = trees;
  }
  const task = read.text;
  const criteria = criteriaOf(task);
  if (criteria.length > MAX_CRITERIA) {
    return usageError(
      io,
      `the task has ${criteria.length} checklist items: a run takes at most ${MAX_CRITERIA} acceptance criteria; ` +
        "split the task",
    );
  }
  // Where the run executes is fixed here, from the environment this process was started with, and never read again. A
  // run on a host that nobody accepted is refused before anything is made for it: no worktree, no state, no setup
  // command, no gate command and no agent session.
  const placement = placementOf(context.env);
  const acceptance = hostAcceptance(acceptHost, placement.where === "local", acceptanceRequest(context, places));
  const refusal = hostRefusal(placement, acceptance);
  if (refusal !== null) return refuse(io, refusal);
  const accepted = {
    hostAccepted: placement.where === "local" && (acceptance.kind === "flag" || acceptance.kind === "recorded"),
    ...(acceptance.kind === "recorded" && { hostAcceptedAt: acceptance.at }),
  };
  const mismatch = pharnGuardMismatch(context);
  if (mismatch !== null) return refuse(io, mismatch);
  // The sandbox the gate commands run in (CORE-1352), unless the configuration at the base turned it off. One that
  // cannot start here refuses the run before anything is made for it, as a host nobody accepted does.
  const sandbox =
    fileOnly.gateSandbox === false ? null : gateSandboxOf(context.env, git, root, base, path, from.trees.objects);
  if (sandbox !== null && "refusal" in sandbox) return refuse(io, sandbox.refusal);
  // The run's state is sealed in the account's home, outside the repository (CORE-1367): no place for the seal, no run.
  const store = storeAt(places, context, true);
  if (typeof store === "string") return refuse(io, store);
  // Read before the lock and the worktree, the first things made for the run: a status git cannot give stops it here,
  // with nothing to undo.
  const clean = git.isClean(root);
  // git reads one copy of an object, and which one can change: another one of the base's stops a run at the look before it is
  // squashed, once its turns are paid (CORE-1611).
  const poisoned = await poisonedBase(context.env, commonDir, base, from.trees.objects);
  if (poisoned !== null) return refuse(io, `cannot start from the base ${base}: ${escapeControlCharacters(poisoned)}`);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") return refuse(io, `run ${id} is taken by process ${lock.holder.pid}`);
  // A run that did not start and has no state leaves no lock either: no later command could act on it.
  let stateless = false;
  try {
    const branch = branchName(task, id);
    let conversions: Conversions;
    // When addWorktree throws, nothing of the run is left but what its error says is kept: the branch, and a worktree
    // git still records on it.
    try {
      conversions = git.addWorktree(root, path, branch, base, undefined, from.trees.objects);
    } catch (error) {
      stateless = true;
      return refuse(
        io,
        `cannot create the run's worktree ${path} on the branch ${branch}: ${escapeControlCharacters(baseProblem(error))}`,
      );
    }
    from.trees.remove();
    // For what is left to do here, once the driver has run agent turns too: `git` is not used below.
    const later = createGit(context.env);
    try {
      await startAlone(context.env, io, from, { path, branch, conversions }, (copy) => {
        const read = (file: string): string | null => later.showFile(root, base, file, copy);
        if (read(CONFIG_PATH) !== text || read("package.json") !== manifest) {
          const changed = "the copy of the base that run read its configuration from was changed";
          throw new Error(`${changed}; ${startsPrograms(commonDir)}`);
        }
        // Read again: what `run` read before a program could have hidden. But for the submodules it could not read then,
        // which can have been checked out meanwhile, the answer has to be the same. What either answer names is compared.
        const again = reachOf(later, copy, reached.unread);
        const differs = [...onlyInOne(again.files, named), ...onlyInOne(again.commands, commands)];
        if (differs.length > 0) {
          throw new Error(
            "what the setup command reaches was not the same when run read it again, in " +
              `${fewOf(differs.map((one) => JSON.stringify(one)))}: a submodule of the checkout was taken away ` +
              `meanwhile, or a program hid it from run; ${startsPrograms(commonDir)}`,
          );
        }
        const folds = foldsLetterCase(path);
        if (folds !== guessed) ({ files: named, commands } = reachOf(later, copy, reached.unread, folds));
        if (reached.unread.length > 0) {
          const now = reachOf(later, copy, [], folds);
          named = [...new Set([...named, ...now.files])].sort();
          commands = [...new Set([...commands, ...now.commands])];
        }
        watch = watchOf();
        const twice = repeats();
        if (twice !== null) throw new Error(twice);
      });
    } catch (error) {
      stateless = undoStart(later, store, io, { root, path, branch, base, id });
      const kept = asidesOf(path).map((aside) => `; what the worktree held beside the base is in ${aside}`);
      return refuse(
        io,
        `cannot start from the base ${base} alone: ${escapeControlCharacters(`${baseProblem(error)}${kept.join("")}`)}`,
      );
    }
    io.stdout(`run ${id}\nbranch: ${branch}\nworktree: ${path}\ngate: ${PHARN_GUARD_PACKAGE} ${PHARN_GUARD_VERSION}\n`);
    io.stdout(modelLine(model));
    io.stdout(placeLines({ ...placement, ...accepted }));
    if (acceptHost && placement.where !== "local") {
      io.stderr(`pharn-loop: --accept-host-execution is not used: the run executes in ${placement.where}\n`);
    }
    io.stdout(gateSandboxLine(sandbox, base));
    io.stdout(configLine(text !== null, base));
    if (unusedModel !== null) io.stderr(`pharn-loop: model in ${CONFIG_PATH} is not used: ${unusedModel}\n`);
    for (const { flag } of CONFIG_KEYS.filter((key) => key.planned && values[key.flag] !== undefined)) {
      const name = fromFile.has(flag) ? `${labelOf(flag)} in ${CONFIG_PATH}` : `--${flag}`;
      io.stderr(`pharn-loop: ${name} is accepted and not used yet: it is planned\n`);
    }
    if (discovered.length > 0) {
      io.stdout(`gate commands from package.json at ${base}: the scripts ${discovered.join(", ")}\n`);
    }
    if (watch.scripts.length > 0) {
      io.stdout(`gate scripts compared with the base: ${escapeControlCharacters(watch.scripts.join(", "))}\n`);
    }
    if (gateFiles.length > 0) {
      const from = fromFile.has("gate-file") ? `gateFiles in ${CONFIG_PATH}` : "--gate-file";
      io.stdout(`gate files: the default list and ${gateFiles.length} from ${from}\n`);
    }
    if (named.length > 0) {
      io.stdout(`gate files the setup command names: ${escapeControlCharacters(named.join(", "))}\n`);
    }
    if (!clean) {
      io.stderr(
        `pharn-loop: the run starts from HEAD ${base}: the changes not committed in this checkout are not in it\n`,
      );
    }
    let state: RunState;
    try {
      state = await startRun(
        {
          id,
          task,
          criteria,
          base,
          root: path,
          branch,
          setup,
          ...agent,
          model,
          agentTimeoutMs: Number(minutes) * 60_000,
          ...placement,
          ...accepted,
          gates,
          gatePath: discovered.length > 0 ? [...DISCOVERED_PATH] : [],
          coverage,
          junit: [...junit],
          watch,
          conversions,
          git: judgingGit(context.env),
          gateSandbox: sandbox,
          checker: {
            version: PHARN_GUARD_VERSION,
            command: checkCommand(base, coverage, junit),
            // Only the configuration at the base turns the strict policy off: no option of the command line does.
            policy: fileOnly.strictTestIntegrity === false ? null : STRICT_POLICY_FILE,
          },
          testFirst: (values["test-first"] ?? "auto") as TestFirstMode,
          entryTimeoutMs: Number(gateMinutes) * 60_000,
          gateFloorMs: Number(floorMinutes) * 60_000,
          cap: Number(maxIter),
        },
        ports(store, io, context, commonDir),
      );
    } catch (error) {
      stateless = undoStart(later, store, io, { root, path, branch, base, id });
      throw error;
    }
    return report(io, state, later, root);
  } finally {
    lock.release();
    if (stateless) removeLockDir(lockPath(commonDir, id));
  }
}

/**
 * Who accepted that the run executes here. The flag wins, and the record is then not read; nor is it for a run that
 * does not execute on a host.
 */
function hostAcceptance(flag: boolean, local: boolean, request: AcceptanceRequest): HostAcceptance {
  if (flag) return { kind: "flag" };
  if (!local) return { kind: "none", why: null };
  const found = readAcceptance(request);
  return found.kind === "recorded" || found.why === null
    ? found
    : { kind: found.kind, why: escapeControlCharacters(found.why) };
}

/**
 * The repository this directory is in, found from its files alone, with every git in it passed over on the PATH from here
 * on: an agent turn can put one there, which would judge the next run, or name itself in the state of a run that waits
 * (CORE-1536). A git in any checkout above this directory is passed over too: the files that say which repository this is
 * are ones a turn can write. Called before any `createGit`, which takes the PATH as it is then. `places` are the
 * directories a run's state may name no git in: not the linked worktrees, since a turn can write a record that names any
 * directory, `/usr` too, and the run could then not be answered.
 */
function repositoryOf(io: Io, context: Context): Repository & { places: RepositoryPlaces } {
  const repository = findRepository(context.cwd, context.env);
  const found = placesOf(repository);
  const above = checkoutsAbove(context.cwd, context.home ?? accountHome());
  const passedOver = passOverRepository(context.env, { ...found, above });
  if (passedOver !== null) io.stderr(`pharn-loop: ${escapeControlCharacters(passedOver)}\n`);
  // Before any git, and before what is kept outside the repository is looked up by this one's path (CORE-1608).
  const misled = misledProblem(context.cwd, context.env);
  if (misled !== null) throw new Error(misled);
  // The main worktree is the first.
  return { ...repository, places: { ...found, worktrees: found.worktrees.slice(0, 1), above } };
}

/** What the acceptance of this host is looked up by, for the repository at `places`. */
function acceptanceRequest(context: Context, places: RepositoryPlaces): AcceptanceRequest {
  return { env: context.env, home: context.home ?? accountHome(), repository: places };
}

/**
 * `host`: records the person's acceptance that runs of this repository execute on this host, takes it back, or shows
 * it. It writes in the account's home directory only, and asks nothing: typing the command is the yes.
 */
function host(rest: readonly string[], io: Io, context: Context): number {
  const [action, ...extra] = rest;
  if (extra.length > 0 || (action !== "accept" && action !== "revoke" && action !== "status")) {
    return usageError(io, "host takes one of accept, revoke, status");
  }
  // No git is started: one of the PATH that a turn planted could write to a run that waits (CORE-1536).
  const places = placesOf(findRepository(context.cwd, context.env));
  const request = acceptanceRequest(context, places);
  const print = (...lines: string[]): void => io.stdout(`${lines.map(escapeControlCharacters).join("\n")}\n`);
  if (action === "accept") {
    const made = recordAcceptance(request, new Date().toISOString());
    if ("why" in made) {
      return refuse(
        io,
        `cannot record the acceptance: ${escapeControlCharacters(made.why)}\n` +
          "To accept one run only: pharn-loop run with --accept-host-execution",
      );
    }
    print(
      made.kind === "already"
        ? `already accepted on ${made.at}`
        : "accepted: runs of this repository may execute on this host, as your user, with your files, your network " +
            "and your credentials",
      `repository: ${made.place.identity.repository}`,
      `record: ${made.place.path}`,
      "take it back: pharn-loop host revoke",
    );
    return EXIT_OK;
  }
  if (action === "revoke") {
    const taken = revokeAcceptance(request);
    if ("why" in taken) return refuse(io, `cannot take the acceptance back: ${escapeControlCharacters(taken.why)}`);
    if (!taken.removed) {
      print(
        `no acceptance is recorded for this repository at ${taken.place.identity.repository}: nothing to take back`,
      );
      return EXIT_OK;
    }
    print(
      "taken back: the next run on this host is refused until you accept again",
      `removed: ${taken.place.path}`,
      "runs already started go on",
    );
    return EXIT_OK;
  }
  const place = acceptancePlace(request);
  const found = readAcceptance(request);
  print(
    `repository: ${"why" in place ? places.gitDir : place.identity.repository}`,
    found.kind === "recorded"
      ? `host execution: accepted on ${found.at}`
      : `host execution: not accepted: ${found.why ?? "no acceptance is recorded for this repository"}`,
    ...("why" in place ? [] : [`record: ${place.path}`]),
  );
  return found.kind === "recorded" ? EXIT_OK : EXIT_STOPPED;
}

/**
 * What runs of the repository keep for the next one, of its hooks and git settings (src/left-settings.ts) and, as `foundRefs`, of
 * where they found its refs (src/left-refs.ts), or why they keep none: their seals, which it is beside, have no place either,
 * so no run starts there.
 */
function keptIn(
  { root, commonDir }: Repository,
  context: Context,
): (LeftSettings & { foundRefs: LeftRefs }) | { why: string } {
  const home = context.home ?? accountHome();
  const place = sealPlace(home, { checkout: root, gitDir: commonDir, worktrees: [] });
  if ("why" in place) return place;
  const dir = keptDir(home ?? "", commonDir);
  return { ...leftSettings(dir, commonDir, context.env), foundRefs: leftRefs(dir) };
}

/**
 * True while a driver works on run `id`: by its lock, and by its state too, which is sealed. A turn can write a lock that
 * names any process, and what its run changed would then be passed over.
 */
function isWorkedOn(id: string, commonDir: string, store: Store): boolean {
  // isAlive asks about another process, and one process can drive two runs at once, as the tests do.
  const works = (pid: number, start: string | null): boolean =>
    pid === process.pid ? start === processStart(pid) : isAlive(pid, start);
  try {
    if (lockHolder(lockPath(commonDir, id), works) === null) return false;
    const { stop, driverPid, driverStart } = store.read(id);
    return stop === null && works(driverPid, driverStart);
  } catch {
    return false;
  }
}

/**
 * What of run `state`, which no driver works on, may still run and so change a hook or a git setting later, or null: `sure`
 * when that is the process of its step itself, and not one that only may be what its last step left (CORE-1533). Such a one
 * gets a minute to end, and `io` is told.
 */
async function stillRunning(state: RunState, io: Io): Promise<{ sure: boolean; why: string } | null> {
  const { inFlight, stepMark } = state;
  // One with no process id never ran, and the step before it left nothing: the run would have stopped.
  if (inFlight !== null && inFlight.pid === null) return null;
  const step = inFlight ?? state.steps.at(-1);
  if (step === undefined) return null;
  const name = `its step ${stepName(step)}`;
  if (inFlight !== null && inFlight.pid !== null && isAlive(inFlight.pid, inFlight.pidStart)) {
    // With no start on record another process can have the id by now.
    const sure = inFlight.pidStart !== null;
    return { sure, why: `the process of ${name} is still running: process ${inFlight.pid}` };
  }
  const waits = (processes: readonly string[]): void => {
    const what = `run ${state.id}: waiting up to a minute for what ${name} may have left running: ${fewOf(processes)}`;
    io.stderr(`pharn-loop: ${escapeControlCharacters(what)}\n`);
  };
  const left = await leftSince({ since: step.startedAt, step: name, mark: stepMark, waits });
  if (left !== null) return { sure: false, why: left.why };
  // One that runs as another user is not looked for there.
  const there = stillThere((state.stop?.left ?? []).filter(({ pid }) => isAlive(pid)));
  return there.length === 0 ? null : { sure: false, why: cannotTell(name, there) };
}

/** The same for run `id` by its state. Null once `clean` removed that, which keeps a run while something of it may run. */
async function stillRunningOf(id: string, store: Store, io: Io): Promise<{ sure: boolean; why: string } | null> {
  if (!store.hasState(id)) return null;
  let state: RunState;
  try {
    state = store.read(id);
  } catch (error) {
    return { sure: false, why: `nothing says what it left running: cannot read its state: ${messageOf(error)}` };
  }
  return stillRunning(state, io);
}

/** Why what runs kept is held against nothing: git cannot read the repository, which a turn can bring about. */
const unreadable = (commonDir: string, error: unknown): string =>
  escapeControlCharacters(
    `cannot read the repository's hooks and git settings in ${commonDir}, which an earlier run's turn can have changed: ` +
      `${messageOf(error)}. Repair what that names and try again`,
  );

/** Why nothing says which refs run `id` left hiding part of its change. */
const unreadRefs = (id: string): string => `git could not read the refs when run ${id} ended`;

const ACCEPT = "a person, not an agent, may say so: pharn-loop git-settings accept";

/** True when what run `id` keeps in `kept` is as it was `found`. */
function holdsStill(kept: LeftSettings, id: string, found: ReturnType<LeftSettings["found"]>): boolean {
  try {
    return JSON.stringify(kept.found(id)) === JSON.stringify(found);
  } catch {
    return false;
  }
}

/** Each of `lines` as a line of a list, up to MAX_NAMED_FILES of them, and how many more. */
function fewLines(lines: readonly string[]): string[] {
  const few = lines.slice(0, MAX_NAMED_FILES).map((line) => `  ${line}`);
  return lines.length > few.length ? [...few, `  and ${lines.length - few.length} more`] : few;
}

/**
 * Why no run starts in `repository`, and run `own` does not start its first agent turn, or null: the hooks or git settings
 * that every worktree shares are not as another run, one that goes on too (CORE-1626), found them before its turns, a ref
 * still hides the change where that run left it (CORE-1611), something of that run may still change them, or nothing can say
 * (CORE-1608). What a run kept goes only when nothing of it runs and nothing differs: never while it goes on. `silent` gets
 * what a git that gave no answer in time was asked: nothing says then that the next one is as slow.
 */
async function changedByRuns(
  repository: Repository,
  io: Io,
  context: Context,
  own: string | null = null,
  silent: string[] = [],
): Promise<string | null> {
  const { root, commonDir } = repository;
  const misled = misledProblem(context.cwd, context.env);
  if (misled !== null) return escapeControlCharacters(misled);
  const kept = keptIn(repository, context);
  const store = storeOf(root, commonDir, context);
  // `run` says it later, before it makes anything.
  if ("why" in kept || typeof store === "string") return null;
  const changed: string[] = [];
  const hidden: string[] = [];
  const unread: string[] = [];
  const running: string[] = [];
  /** The runs that go on and found something otherwise: `accept` takes nothing of them until they have ended. */
  const going: string[] = [];
  let sure = false;
  const ids = kept.runs();
  for (const id of ids) {
    if (id === own) continue;
    const goesOn = isWorkedOn(id, commonDir, store);
    let found: ReturnType<LeftSettings["found"]>;
    try {
      found = kept.found(id);
    } catch (error) {
      // With no pager: git starts the one that core.pager names, which a turn can set.
      return escapeControlCharacters(
        `cannot read what run ${id} found of the repository's hooks and git settings: ${messageOf(error)}. pharn-loop ` +
          "git-settings accept shows what is there now and takes all of it at once, so a person looks first at the hooks " +
          `and at git --no-pager config --list --show-origin. When all of it is yours, ${ACCEPT}` +
          (goesOn ? `, once run ${id} has ended` : ""),
      );
    }
    if (found === null) continue;
    // Asked first: it waits for what ends by itself, and what that changed until then is read after it. A run that goes on
    // is not waited for: its steps run.
    const still = found.ended || goesOn ? null : await stillRunningOf(id, store, io);
    let changes: SettingChange[];
    let refs: LeftRef[];
    try {
      changes = await kept.changes(found.before);
      refs = found.refs === "unreadable" ? [] : withoutHeads(await kept.refsThere(found.refs));
    } catch (error) {
      if (error instanceof ReadTimeLimitError) silent.push(error.message);
      return unreadable(commonDir, error);
    }
    if (refs.length > 0) hidden.push(`left by run ${id}:`, ...fewLines(refs.map(({ says }) => says)));
    if (found.refs === "unreadable") unread.push(`  ${unreadRefs(id)}`);
    if (still !== null) running.push(`  run ${id}: ${still.why}`);
    sure ||= still?.sure === true;
    if (changes.length === 0) {
      if (!goesOn && still === null && refs.length === 0 && found.refs !== "unreadable") {
        // Looked at again: a run that just ended can have written meanwhile which refs it left, and a resume of one can have
        // begun, which writes the same file again. It is asked about anew then.
        if (!isWorkedOn(id, commonDir, store) && holdsStill(kept, id, found)) kept.drop(id);
        else ids.push(id);
      }
      continue;
    }
    if (goesOn) going.push(id);
    const which = goesOn ? `run ${id}, which goes on,` : `run ${id}`;
    changed.push(`since ${which} found them (some may be yours):`, ...fewLines(changes.map(({ says }) => says)));
  }
  // Where a run found the refs is no reason to refuse: the change is held against it (CORE-1661). One nobody can read is.
  for (const id of kept.foundRefs.runs()) {
    if (id === own) continue;
    try {
      kept.foundRefs.found(id);
    } catch (error) {
      unread.push(`  cannot read where run ${id} found the refs: ${messageOf(error)}`);
    }
  }
  if (changed.length + hidden.length + unread.length + running.length === 0) return null;
  const parts = [
    ...(changed.length === 0
      ? []
      : [
          "the repository's hooks or git settings are not as an earlier run found them, and git reads them in the setup " +
            "and gate commands:",
          ...changed,
          // The run asks for itself, before its first agent turn: its setup command ran, and runs again before each round.
          ...(own === null
            ? []
            : [
                "one that this run's own setup command makes comes back each round: that is not to undo, but to accept",
              ]),
        ]),
    ...(hidden.length === 0
      ? []
      : [
          "refs that hold part of an earlier run's change, and so hide it from a gate command that checks only what changed " +
            "since one, still lead where it left them:",
          ...hidden,
          "git update-ref --no-deref <ref> <what it was> puts one back, and git update-ref --no-deref -d <ref> removes one " +
            "that was not there. One whose name does not start with refs/ is a file of that name in the git directory, or a " +
            "ref in another letter case: remove that instead",
        ]),
    ...(unread.length === 0
      ? []
      : [
          "a ref may hide an earlier run's change from a gate command that checks only what changed since one:",
          ...unread,
          "look at the commit that main, origin/main and each tag lead to, and take them as yours when they are",
        ]),
    ...(running.length === 0
      ? []
      : ["what an earlier run left running may still change the repository's hooks or git settings:", ...running]),
    // `accept` takes nothing of a run whose step's own process runs.
    `undo or end what is not yours and try again${sure ? "" : `. When all that is left is yours, ${ACCEPT}`}` +
      (going.length === 0 || sure ? "" : `, once run ${going.join(", ")} has ended`),
  ];
  return parts.map(escapeControlCharacters).join("\n");
}

/**
 * `git-settings accept`: takes as the person's what is not as earlier runs found it of the repository's hooks and git
 * settings, the refs they left holding part of their change, and each other ref that one of them can have moved, once it has
 * named each. It removes what those runs kept, but for where they found the refs, which it writes anew.
 * It asks nothing: typing the command is the yes, to what it names. What it cannot name it does not take.
 */
async function settingsCommand(rest: readonly string[], io: Io, context: Context): Promise<number> {
  if (rest.length !== 1 || rest[0] !== "accept") return usageError(io, "git-settings takes accept");
  const repository = repositoryOf(io, context);
  const { root, commonDir } = repository;
  const oldGit = gitVersionProblem(context.env);
  if (oldGit !== null) return refuse(io, oldGit);
  const kept = keptIn(repository, context);
  if ("why" in kept) return refuse(io, escapeControlCharacters(`runs keep nothing here: ${kept.why}`));
  const store = storeOf(root, commonDir, context);
  if (typeof store === "string") return refuse(io, store);
  const print = (line: string): void => io.stdout(`${escapeControlCharacters(line)}\n`);
  let nothing = true;
  let code = EXIT_OK;
  const taken = new Set<string>();
  const seen: Refs = {};
  for (const id of [...new Set([...kept.runs(), ...kept.foundRefs.runs()])].sort()) {
    if (isWorkedOn(id, commonDir, store)) {
      print(`run ${id} still goes on: nothing of it is accepted`);
      nothing = false;
      continue;
    }
    // Until what it keeps is written: a person could have it go on, and even end, while git is asked here.
    const lock = holdRun(id, commonDir, store);
    if (lock.kind === "busy") {
      print(`nothing of run ${id} is accepted: process ${lock.holder.pid} is working on it`);
      nothing = false;
      continue;
    }
    try {
      let found: ReturnType<LeftSettings["found"]> = null;
      let lost: string | null = null;
      try {
        found = kept.found(id);
      } catch (error) {
        lost = messageOf(error);
      }
      // Neither when it is gone since it was listed: another accept took it, or a run found nothing. Its refs may be there.
      const settled = found === null && lost === null;
      const still = settled || found?.ended === true ? null : await stillRunningOf(id, store, io);
      if (still?.sure === true) {
        io.stderr(
          `pharn-loop: ${escapeControlCharacters(`nothing of run ${id} is accepted: ${still.why}. End it first`)}\n`,
        );
        nothing = false;
        code = EXIT_STOPPED;
        continue;
      }
      let lines: string[];
      let refs: TakenRefs | null;
      try {
        const there = found?.refs === "unreadable" ? "every" : await kept.refsThere(found?.refs ?? []);
        refs = await takesRefs(id, kept.foundRefs, there, still === null, commonDir, context);
        lines =
          lost === null
            ? [
                ...(found === null ? [] : await kept.changes(found.before, true)),
                ...(there === "every" ? [{ says: `every ref as it leads now: ${unreadRefs(id)}` }] : there),
              ].map(({ says }) => `yours now: ${says}`)
            : [
                `cannot read what run ${id} found: ${lost}. All that is there is yours now, and what is gone is not known:`,
                ...(await kept.all()).map((says) => `yours now: ${says}`),
                `yours now: every ref as it leads now: run ${id} may have left one that hides part of its change. Look at the ` +
                  "commit that main, origin/main and each tag lead to",
              ];
      } catch (error) {
        return refuse(io, `nothing${nothing ? "" : " more"} is accepted: ${unreadable(commonDir, error)}`);
      }
      lines.push(...(refs?.says ?? []).map((says) => `yours now: ${says}`));
      if (still !== null) lines.push(`yours now, with what it changes later: run ${id}: ${still.why}`);
      // Named first: what is not shown is not accepted.
      for (const line of lines) print(line);
      // Written also where no ref moved: what moves from now on is the person's.
      if (refs !== null) {
        kept.foundRefs.write(id, refs.keeps);
        for (const ref of refs.taken) taken.add(ref);
        Object.assign(seen, refs.now);
      }
      if (!settled) kept.drop(id);
      if (lines.length > 0) nothing = false;
    } finally {
      lock.release();
    }
  }
  if (taken.size > 0) {
    for (const id of store.list()) {
      if (!holdsAgainst(id, store, taken, seen)) continue;
      print(
        `run ${id} keeps its own record of the refs, and still stops when one of these holds part of its change: start a new run instead`,
      );
    }
  }
  if (nothing) print("nothing to accept");
  return code;
}

/** What `accept` takes of the refs that a run can have moved. */
interface TakenRefs {
  /** What it says of each that it has not said yet. */
  says: string[];
  /** The refs, as latin1. */
  taken: string[];
  /** Where each ref leads. */
  now: Refs;
  /** What is kept of the run after that. */
  keeps: FoundRefs;
}

/**
 * What `accept` takes of the refs that run `id` can have moved, or null when that kept none. `named` are those it says more of,
 * each where git still finds it, or "every" when it takes them all. `ended`: nothing of the run may move one now. Rejects when
 * git cannot read the refs.
 */
async function takesRefs(
  id: string,
  foundRefs: LeftRefs,
  named: readonly LeftRef[] | "every",
  ended: boolean,
  commonDir: string,
  context: Context,
): Promise<TakenRefs | null> {
  let found: FoundRefs | null = null;
  let lost: string | null = null;
  try {
    found = foundRefs.found(id);
    if (found === null) return null;
  } catch (error) {
    lost = messageOf(error);
  }
  const now = await refsOf(commonDir, worktreeEnv(context.env), undefined, found === null ? [] : [found]);
  const moved = found === null ? [] : movedByRuns([found], now);
  const there = moved.filter(({ ref }) => Object.hasOwn(now, ref));
  const saidAlready = (ref: string): boolean =>
    named === "every" || named.some((one) => one.ref === ref && one.is === now[ref]);
  return {
    says:
      lost === null
        ? there.filter(({ ref }) => !saidAlready(ref)).map((one) => saysMoved(one, now))
        : [`every ref as it leads now: cannot read where run ${id} found them: ${lost}`],
    // Nothing says which of them moved then, so each is one that a run can hold its change against.
    taken: lost === null ? there.map(({ ref }) => ref) : Object.keys(now),
    now,
    keeps: acceptedAt(moved, now, ended),
  };
}

/**
 * True when run `id` may go on, and by its own record one of `taken`, refs that a person took where they lead in `seen`, is not
 * where a run found it. That record is in the run's state, which only its driver writes. A state that cannot be read goes on
 * with nothing.
 */
function holdsAgainst(id: string, store: Store, taken: ReadonlySet<string>, seen: Refs): boolean {
  let state: RunState;
  try {
    state = store.read(id);
  } catch {
    return false;
  }
  const { refsBeforeTurns: before, refsEarlier: earlier } = state;
  if (before === null || !mayStillJudge(state)) return false;
  return movedByRuns([{ before, earlier, after: null }], seen).some(({ ref }) => taken.has(ref));
}

/**
 * Where the task comes from: the argument, `-` for standard input, or --task-file. An error when the command line gives
 * none, or more than one.
 */
function taskSource(rest: readonly string[], files: readonly string[]): { source: TaskSource } | { error: string } {
  if (rest.length > 1) return { error: 'run takes one task: put it in quotes, as in run "<task>"' };
  if (files.length > 1) return { error: "run takes one --task-file" };
  const [argument] = rest;
  const [file] = files;
  if (argument !== undefined && file !== undefined) {
    return { error: "run takes one task: an argument, --task-file <file> or - for standard input" };
  }
  if (file !== undefined) {
    return file.trim() === ""
      ? { error: "--task-file takes a file, not an empty one" }
      : { source: { kind: "file", path: file } };
  }
  if (argument === "-") return { source: { kind: "stdin" } };
  // A blank argument is no task, which the command line alone says: it is refused before git is asked anything.
  if (argument !== undefined && argument.trim() !== "") return { source: { kind: "argument", text: argument } };
  return { error: NEEDS_TASK };
}

/**
 * Why `report` cannot name a report the gate commands write, the coverage report or a JUnit file, or null when it can:
 * a file inside the repository, given relative to its root, that pharn-guard cannot read as an option.
 */
function reportProblem(report: string): string | null {
  if (isAbsolute(report)) return "takes a path relative to the repository root, not an absolute one";
  const path = normalize(report);
  if (path === ".." || path.startsWith(`..${sep}`)) return "takes a path inside the repository";
  if (path === "." || report.endsWith("/")) return "takes a file, not a directory";
  if (report.startsWith("-")) return "takes a path that does not start with -";
  if (/[*?[\]{}]/.test(report)) return "takes one file, not a glob";
  // The check port writes the strict policy at that path while the check runs and removes it after: over a report of
  // that name, or of a name a file system that folds case takes for it. Upper then lower case folds what lower case
  // alone does not, such as ſ, which APFS takes for s. The name is the loop's, whether or not the configuration turns
  // the policy off.
  if (path.normalize("NFC").toUpperCase().toLowerCase() === STRICT_POLICY_FILE) {
    return `takes another file: ${STRICT_POLICY_FILE} is where the loop writes its strict test-integrity policy for the check`;
  }
  return null;
}

/**
 * Why the pharn-guard this run would call is not the pinned one, or null when it is: the program is asked its version.
 */
function pharnGuardMismatch(context: Context): string | null {
  const installed = installedVersion(context.pharnGuard ?? pharnGuardArgv(), worktreeEnv(context.env));
  if (installed === PHARN_GUARD_VERSION) return null;
  const answer = installed === null ? "does not answer --version" : `is version ${shown(installed)}`;
  return `the gate's ${PHARN_GUARD_PACKAGE} ${answer}: this pharn-loop pins ${PHARN_GUARD_VERSION}`;
}

/**
 * Why pharn-guard 0.19.0 would refuse `path`, which passed `reportProblem`, as a JUnit pattern and end the run
 * terminal, or null when it takes it. It refuses a few more patterns than a coverage path: `normalize` is not enough.
 */
function junitProblem(path: string): string | null {
  if (path.includes("\\")) return "takes / as the separator, not \\";
  const normalized = posix.normalize(path);
  if (normalized.startsWith("!")) return "takes a path that does not start with !";
  if (normalized.length > MAX_JUNIT_CHARS) return `takes a path of at most ${MAX_JUNIT_CHARS} characters`;
  return null;
}

/**
 * Why `pattern` cannot name gate files, or null when it can: a path relative to the repository root, or a file name
 * with no `/`, where `*` matches within a name. Nothing else of git's pathspec language is taken, nor a path under a
 * `.git`, which no commit holds.
 */
function gateFileProblem(pattern: string): string | null {
  if (pattern.trim() === "") return "takes a pattern, not an empty one";
  if (isAbsolute(pattern) || pattern.startsWith("/")) return "takes a pattern relative to the repository root";
  if (pattern.includes("\\")) return "takes / as the separator, not \\";
  if (pattern.startsWith(":") || pattern.startsWith("!")) return "takes a pattern that does not start with : or !";
  // Before the parts are read: `.git/` and `.git/**` are refused for the reason that no other spelling mends.
  if (namesGitDirectory(pattern)) {
    return (
      "takes a pattern with no .git part: no commit holds a file there, so it would match nothing. " +
      "A run compares the files in .git/hooks: keep a program to watch there, " +
      "under a name that does not end in .sample"
    );
  }
  if (pattern.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return "takes a pattern with no empty, . or .. part";
  }
  if (pattern.includes("**")) return "takes * within a name, not **";
  if (/[?[\]{}]/.test(pattern)) return "takes * as its only wildcard";
  return null;
}

/** True for a whole number of minutes from 1 to the longest a timer waits. */
function isMinutes(text: string): boolean {
  return /^[1-9][0-9]{0,5}$/.test(text) && Number(text) <= MAX_AGENT_TIMEOUT_MINUTES;
}

/**
 * Why a value of `run`'s options cannot be used, or null when each one can. A value left out is not checked here: it
 * may come from the configuration file, or have a default. `label` names the option or the key that gave each value.
 */
function valueProblem(values: RunValues, label: (flag: RunFlag) => string): string | null {
  // A command line cannot hold a NUL character, but a JSON string can, and no process takes one as an argument: the
  // run would fail only once it had started.
  for (const { flag } of CONFIG_KEYS) {
    const value = values[flag];
    const items = typeof value === "string" ? [value] : (value ?? []);
    if (items.some((item) => item.includes("\0"))) return `${label(flag)} holds a NUL character`;
    if (items.some((item) => item.startsWith(FILL_IN))) {
      return `${label(flag)} still holds the mark pharn-loop init left: fill it in`;
    }
  }
  const { agent, "agent-command": command } = values;
  if (agent !== undefined && command !== undefined) return "run takes --agent or --agent-command, not both";
  if (command !== undefined && command.trim() === "") {
    return `${label("agent-command")} takes a command, not an empty one`;
  }
  if (agent !== undefined && !isAdapterName(agent)) {
    const names = Object.keys(NAMED_ADAPTERS).join(", ");
    return `${label("agent")} takes one of ${names}, not ${shown(agent)}: for another agent, use --agent-command`;
  }
  for (const flag of ["agent-timeout", "gate-timeout"] as const) {
    const minutes = values[flag];
    if (minutes !== undefined && !isMinutes(minutes)) {
      return `${label(flag)} takes a whole number of minutes, 1 to ${MAX_AGENT_TIMEOUT_MINUTES}: ${shown(minutes)}`;
    }
  }
  const floor = values["gate-floor"];
  // Below the built-in floor the value would be stored and then ignored: the limit is at least that floor.
  if (floor !== undefined && (!isMinutes(floor) || Number(floor) < GATE_FLOOR_MINUTES)) {
    return (
      `${label("gate-floor")} takes a whole number of minutes, ${GATE_FLOOR_MINUTES} to ${MAX_AGENT_TIMEOUT_MINUTES}: ` +
      shown(floor)
    );
  }
  const maxIter = values["max-iter"];
  if (maxIter !== undefined && (!/^[1-9][0-9]{0,2}$/.test(maxIter) || Number(maxIter) > MAX_MAX_ITER)) {
    return `${label("max-iter")} takes a whole number of agent turns, 1 to ${MAX_MAX_ITER}: ${shown(maxIter)}`;
  }
  const coverages = values.coverage ?? [];
  if (coverages.length > 1) return "run takes one --coverage";
  const [coverage] = coverages;
  if (coverage !== undefined) {
    if (coverage.trim() === "") return "run needs --coverage <report>: the coverage report the gate commands write";
    const problem = reportProblem(coverage);
    if (problem !== null) return `${label("coverage")} ${shown(coverage)}: ${problem}`;
  }
  const gates = values.gate ?? [];
  if (gates.some((gate) => gate.trim() === "")) return `${label("gate")} takes a command, not an empty one`;
  if (gates.length > MAX_GATES) return `run takes at most ${MAX_GATES} --gate`;
  const setups = values.setup ?? [];
  if (setups.length > 1) return "run takes at most one --setup";
  if (setups.some((setup) => setup.trim() === "")) return `${label("setup")} takes a command, not an empty one`;
  const junit = values.junit ?? [];
  if (junit.length > MAX_JUNIT) return `run takes at most ${MAX_JUNIT} --junit`;
  for (const path of junit) {
    if (path.trim() === "") return `${label("junit")} takes a file, not an empty one`;
    const problem = reportProblem(path) ?? junitProblem(path);
    if (problem !== null) return `${label("junit")} ${shown(path)}: ${problem}`;
  }
  const testFirst = values["test-first"];
  if (testFirst !== undefined && !(TEST_FIRST_MODES as readonly string[]).includes(testFirst)) {
    return `${label("test-first")} takes one of ${TEST_FIRST_MODES.join(", ")}, not ${shown(testFirst)}`;
  }
  const model = values.model;
  if (model !== undefined && model.trim() === "") return `${label("model")} takes a model, not an empty one`;
  // An agent's option parser would read such a model as an option of its own.
  if (model?.startsWith("-")) return `${label("model")} ${shown(model)}: takes a model that does not start with -`;
  const gateFiles = values["gate-file"] ?? [];
  if (gateFiles.length > MAX_PATHS) return `run takes at most ${MAX_PATHS} --gate-file`;
  for (const pattern of gateFiles) {
    const problem = gateFileProblem(pattern);
    if (problem !== null) return `${label("gate-file")} ${shown(pattern)}: ${problem}`;
  }
  for (const flag of ["allowed-path", "protected-path"] as const) {
    const paths = values[flag] ?? [];
    if (paths.length > MAX_PATHS) return `run takes at most ${MAX_PATHS} --${flag}`;
    if (paths.some((path) => path.trim() === "")) return `${label(flag)} takes a path, not an empty one`;
  }
  return null;
}

/**
 * Why the command template and the model cannot go together, or null when they can: a model that the template has no
 * `{model}` for would never reach the agent, and a `{model}` with no model would stand for nothing. `fileModel` says
 * whether the configuration file could give the model: it cannot for a template on the command line.
 */
function templateModelProblem(values: RunValues, label: (flag: RunFlag) => string, fileModel = false): string | null {
  const command = values["agent-command"];
  if (command === undefined) return null;
  const named = namesPlaceholder(command, "{model}");
  if (values.model !== undefined && !named) {
    return `${label("model")} is set, and ${label("agent-command")} has no {model}: put {model} where the agent takes its model`;
  }
  if (values.model === undefined && named) {
    const where = fileModel ? `--model, or model in ${CONFIG_PATH}` : "--model";
    return `${label("agent-command")} names {model}, and no model is set: give ${where}`;
  }
  return null;
}

/**
 * Why the file's model is not passed to the agent, or null when it is, or the file has none: the command line names the
 * agent, which the file's model was not chosen for, or the file's own command template has no `{model}` to take it. A
 * file that ran before the model reached the agent still runs, and says so.
 */
function unusedFileModel(
  values: RunValues,
  fromFile: ReadonlySet<RunFlag>,
  unread: ReadonlySet<RunFlag>,
): string | null {
  if (unread.has("model")) return "the command line names the agent: give --model for one";
  const command = fromFile.has("agent-command") ? values["agent-command"] : undefined;
  if (fromFile.has("model") && command !== undefined && !namesPlaceholder(command, "{model}")) {
    return "agentCommand has no {model}";
  }
  return null;
}

/** The line of `run` and `status` that names the model the run asks for, or none when the agent picks its own. */
function modelLine(model: string | null): string {
  return model === null ? "" : `model: ${escapeControlCharacters(model)}\n`;
}

/**
 * The values of `run`'s options: each from the command line when it gives one, else from the configuration file.
 * `fromFile` holds the options whose value is the file's. A list on the command line replaces the file's. --agent and
 * --agent-command set one thing, the agent, and the model goes with it: when the command line gives either, the file's
 * agent and model are not read, and `unread` holds those of them the file has.
 */
function merged(cli: RunValues, file: RunValues): { values: RunValues; fromFile: Set<RunFlag>; unread: Set<RunFlag> } {
  const values: Record<string, string | string[]> = {};
  const fromFile = new Set<RunFlag>();
  const unread = new Set<RunFlag>();
  const agentGiven = cli.agent !== undefined || cli["agent-command"] !== undefined;
  for (const { flag } of CONFIG_KEYS) {
    const own = cli[flag];
    if (own !== undefined) {
      values[flag] = own;
      continue;
    }
    const theirs = file[flag];
    if (theirs === undefined) continue;
    if (agentGiven && (flag === "agent" || flag === "agent-command" || flag === "model")) {
      unread.add(flag);
      continue;
    }
    values[flag] = theirs;
    fromFile.add(flag);
  }
  return { values: values as RunValues, fromFile, unread };
}

/** How an error names a value the configuration file gave: its key. */
function labelOf(flag: RunFlag): string {
  return CONFIG_KEYS.find((key) => key.flag === flag)?.key ?? flag;
}

/**
 * The run's adapter and agent from the values of --agent or --agent-command, checked already, and whether the port reads
 * the agent's replies; null when neither is given.
 */
function agentOf(values: RunValues): { adapter: string; agent: string; replies: boolean } | null {
  if (values["agent-command"] !== undefined) {
    return { adapter: COMMAND_ADAPTER, agent: values["agent-command"], replies: readsReplies(COMMAND_ADAPTER) };
  }
  if (values.agent !== undefined) {
    return { adapter: values.agent, agent: values.agent, replies: readsReplies(values.agent) };
  }
  return null;
}

/** `items` joined as a sentence lists them: `a, b and c`. */
function and(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * `init`: writes the configuration file, pins this version in a Node project's package.json, and installs each agent's
 * skill, in the work tree of the repository this directory is in. With --check, writes nothing and says what differs. With
 * --new (`fresh`), writes a new Node project too, and nothing at all where there is code.
 */
function init(
  rest: readonly string[],
  given: readonly string[],
  flags: { force: boolean; check: boolean; fresh: boolean },
  io: Io,
  context: Context,
): number {
  if (rest.length > 0) return usageError(io, "init takes no argument");
  if (flags.force && flags.check) return usageError(io, "init takes --force or --check, not both");
  if (flags.fresh && (flags.force || flags.check)) {
    return usageError(io, `init takes --new or ${flags.force ? "--force" : "--check"}, not both`);
  }
  const names = Object.keys(AGENT_SKILLS);
  const unknown = given.find((agent) => !Object.hasOwn(AGENT_SKILLS, agent));
  if (unknown !== undefined) return usageError(io, `--agent takes one of ${names.join(", ")}, not ${shown(unknown)}`);
  // No git is started, as in `host` (CORE-1536).
  const root = writableRoot(context.cwd, context.env);
  // Without --agent, the agents whose skill is installed already, found through no symbolic link.
  const agents = [...new Set(given)];
  // With --new too, after the ones given: their skills start pharn-loop otherwise once there is a package.json.
  if (agents.length === 0 || flags.fresh) agents.push(...installedAgents(root).filter((one) => !agents.includes(one)));
  if (agents.length === 0) return usageError(io, `init needs ${names.map((name) => `--agent ${name}`).join(" or ")}`);
  // Read before init writes a file. An error is not passed over, as in `namesIn`: what is there decides what is written.
  const code = codeIn(readdirSync(root));
  if (flags.fresh && code.length > 0) {
    const found = fewOf(code.map(shown));
    return refuse(
      io,
      `init --new writes a project only where there is no code, and found ${found}: run init without --new`,
    );
  }
  // Every file init reads or writes is checked before any is: no path of it may go through a symbolic link.
  const unsafe = unsafePath(root, [...installedPaths(agents, true), ...(flags.fresh ? SKELETON_PATHS : [])]);
  if (unsafe !== null) return refuse(io, unsafe);
  const request = {
    agents,
    version,
    read: (path: string) => readUnder(root, path),
    exists: (path: string) => existsSync(join(root, path)),
  };
  if (flags.check) {
    const differences = checkInit(request);
    for (const line of differences) io.stdout(`${line}\n`);
    if (differences.length > 0) return EXIT_STOPPED;
    io.stdout(`init --check: the files are as pharn-loop ${version} writes them\n`);
    return EXIT_OK;
  }
  const plan = planInit({ ...request, force: flags.force, ...(flags.fresh && { skeleton: testToolVersions() }) });
  if ("error" in plan) return refuse(io, plan.error);
  let conflict = false;
  // Each file is named as soon as it is written, so a write that fails leaves no file changed without a word.
  for (const action of plan.actions) {
    try {
      applyInit(root, [action]);
    } catch (error) {
      return refuse(io, `cannot write ${action.path}: ${escapeControlCharacters(messageOf(error))}`);
    }
    if (action.action === "kept") conflict ||= action.conflict;
    io.stdout(`${actionLine(action)}\n`);
  }
  if (plan.scripts.length > 0) {
    io.stdout(`gate: the scripts ${plan.scripts.join(", ")} of ${MANIFEST}, at the commit a run starts from\n`);
  }
  if (plan.fillIn.length > 0) io.stdout(`fill in: ${plan.fillIn.join(" and ")} in ${CONFIG_PATH}\n`);
  if (flags.fresh) {
    io.stdout('next: run npm install, commit the files with package-lock.json, then npx pharn-loop run "<task>"\n');
  } else if (plan.actions.some((action) => action.action !== "unchanged" && action.action !== "kept")) {
    io.stdout(`commit these files: a run reads ${CONFIG_PATH} from the commit it starts from\n`);
  }
  // Offered only while --new would take it: it replaces no configuration that a person changed.
  if (!flags.fresh && code.length === 0 && replacesConfig(readUnder(root, CONFIG_PATH))) {
    io.stdout(
      `no code here yet: pharn-loop init --new --agent ${agents[0]} writes a Node project with a passing test to start from\n`,
    );
  }
  for (const agent of agents) {
    io.stdout(`${agent}: type ${AGENT_SKILLS[agent]?.invoke} <task>\n`);
  }
  return conflict ? EXIT_STOPPED : EXIT_OK;
}

/** The line init prints for what it did with one file. */
function actionLine(action: Action): string {
  switch (action.action) {
    case "write":
      return `wrote ${action.path}`;
    case "update":
      return `updated ${action.path}`;
    case "replace":
      return `replaced ${action.path}`;
    case "pinned":
      return `pinned ${PACKAGE} ${version} in ${action.path}: run your package manager's install`;
    case "unchanged":
      return `unchanged ${action.path}`;
    case "kept":
      return `kept ${action.path}: ${action.note}`;
  }
}

function status(rest: readonly string[], io: Io, context: Context): number {
  if (rest.length > 1) return usageError(io, "status takes at most one run id");
  const [given] = rest;
  if (given !== undefined && !isRunId(given)) return usageError(io, `not a run id: ${shown(given)}`);
  const { root, commonDir, places } = repositoryOf(io, context);
  const store = storeOf(root, commonDir, context);
  if (typeof store === "string") return refuse(io, store);
  const ids = store.list();
  const id = given ?? ids.at(-1);
  if (id === undefined) return refuse(io, "no run in this repository");
  if (!ids.includes(id)) return refuse(io, `no run ${id} in this repository`);
  let state: RunState;
  try {
    state = store.read(id);
  } catch (error) {
    const reason = escapeControlCharacters(error instanceof Error ? error.message : String(error));
    return refuse(io, `run ${id}: cannot read its state: ${reason}`);
  }
  io.stdout(`run ${state.id}\nphase: ${state.phase}\niteration: ${state.iteration} of ${state.cap}\n`);
  io.stdout(`gate: ${gateOf(state.checker)}\n`);
  io.stdout(modelLine(state.model));
  // The git the run started with, as `answer` runs it: `status` shows a run's questions, so it often runs before
  // (CORE-1366). When that git cannot be run any more, or is in the repository, the one of the PATH, so the run is still shown.
  const own =
    recordedGitProblem(state.git, context.env) === null && recordedGitInRepository(state.git, places) === null;
  const restore = own ? useRecordedGit(context.env, state.git) : () => {};
  // A driver writes that a run is green before it squashes it, so the branch can be at a squash that it still looks at.
  const holder = lockHolder(lockPath(commonDir, id), isAlive);
  try {
    io.stdout(whereLines(state, createGit(context.env), root, holder?.pid ?? null));
  } finally {
    restore();
  }
  io.stdout(runningLine(state));
  io.stdout(questionLines(state));
  return EXIT_OK;
}

/**
 * The line of `status` that says how the run stopped, or what still runs. A step's process can outlive its driver, and a
 * resume waits for it to end, so it is named instead of the resume command.
 */
function runningLine(state: RunState): string {
  if (state.stop !== null) return stopLine(state);
  if (isAlive(state.driverPid, state.driverStart)) return `running (driver ${state.driverPid})\n`;
  const step = state.inFlight;
  if (step !== null && step.pid !== null && isAlive(step.pid, step.pidStart)) {
    const name = escapeControlCharacters(stepName(step));
    return `driver not running; the process of its step ${name} is still running: process ${step.pid}\n`;
  }
  return `driver not running: pharn-loop resume ${state.id}\n`;
}

async function resume(rest: readonly string[], io: Io, context: Context): Promise<number> {
  const [id, ...extra] = rest;
  if (id === undefined || extra.length > 0) return usageError(io, "resume takes one run id");
  if (!isRunId(id)) return usageError(io, `not a run id: ${shown(id)}`);
  const { root, commonDir, places } = repositoryOf(io, context);
  const store = storeOf(root, commonDir, context);
  if (typeof store === "string") return refuse(io, store);
  if (!store.list().includes(id)) return refuse(io, `no run ${id} in this repository`);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") {
    return refuse(io, `cannot resume run ${id}: it is still running: its driver is process ${lock.holder.pid}`);
  }
  try {
    const pinned = runningChecker(store, id);
    if (pinned !== null && pinned.version !== PHARN_GUARD_VERSION) {
      return refuse(
        io,
        `cannot resume run ${id}: it started with ${gateOf(pinned)}, and this pharn-loop calls ${PHARN_GUARD_VERSION}: ` +
          `a run is judged by one version; pharn-loop clean ${id} removes it`,
      );
    }
    // A run that goes on may run the check: the program it would call must answer the pinned version, as at `run`.
    if (pinned !== null) {
      const mismatch = pharnGuardMismatch(context);
      if (mismatch !== null) return refuse(io, `cannot resume run ${id}: ${mismatch}`);
    }
    const unmarked = await stepsProblem();
    if (unmarked !== null) return refuse(io, `cannot resume run ${id}: ${unmarked}`);
    const runsGit = theRunsGit(store, id, context, places);
    if (typeof runsGit === "string") return refuse(io, `cannot resume run ${id}: ${escapeControlCharacters(runsGit)}`);
    const unsandboxed = runsSandboxRefusal(store, id, root, false);
    if (unsandboxed !== null) {
      runsGit.restore();
      return refuse(io, `cannot resume run ${id}: ${unsandboxed}`);
    }
    try {
      // Before its first turn it has no record of its own to hold them against, as `run` has none (CORE-1608).
      const changed = beforeTurns(store, id) ? await changedByRuns({ root, commonDir }, io, context, id) : null;
      if (changed !== null) return refuse(io, `cannot resume run ${id}: ${changed}`);
      // The gits that squash a run have no limit of their own, but for the look once the branch moved. They run where this
      // one is asked.
      const silent = awaitsSquash(store, id) ? noAnswer(createGit(worktreeEnv(context.env)), commonDir) : null;
      if (silent !== null) return refuse(io, `cannot resume run ${id}: ${lookAt(silent)}`);
      const result = await resumeRun(id, ports(store, io, context, commonDir));
      if (result.kind === "refused") {
        return refuse(io, `cannot resume run ${id}: ${escapeControlCharacters(result.reason)}`);
      }
      if (!result.ran) io.stdout(`run ${id} had already stopped\n`);
      return report(io, result.state, createGit(context.env), root);
    } finally {
      runsGit.restore();
    }
  } finally {
    lock.release();
  }
}

/** True for a run that has not stopped and has not recorded the repository's hooks and git settings yet. */
function beforeTurns(store: Store, id: string): boolean {
  try {
    const { stop, gitSettings } = store.read(id);
    return stop === null && gitSettings === null;
  } catch {
    // resumeRun says why.
    return false;
  }
}

/** True for a run that has stopped, green or by the look, and that a resume looks at again and squashes. */
function awaitsSquash(store: Store, id: string): boolean {
  try {
    const state = store.read(id);
    return state.squash === null && (state.stop?.stop === "green" || stoppedByLook(state));
  } catch {
    // resumeRun says why.
    return false;
  }
}

/**
 * `answer`: takes a person's answers to the questions of a run stopped on them, and goes on with the run from its build
 * turn, as `resume` goes on with a run whose driver was killed.
 */
async function answer(rest: readonly string[], files: readonly string[], io: Io, context: Context): Promise<number> {
  const [id, ...sources] = rest;
  if (id === undefined) return usageError(io, "answer takes a run id, then the answers");
  if (!isRunId(id)) return usageError(io, `not a run id: ${shown(id)}`);
  const source = answerSource(sources, files);
  if ("error" in source) return usageError(io, source.error);
  const { root, commonDir, places } = repositoryOf(io, context);
  const store = storeOf(root, commonDir, context);
  if (typeof store === "string") return refuse(io, store);
  if (!store.list().includes(id)) return refuse(io, `no run ${id} in this repository`);
  // A run that takes no answers is refused first, before the answers are read (standard input may wait for its end)
  // and before the version checks, which only matter to a run that goes on. answerRun asks again under the lock.
  let stopped: RunState;
  try {
    stopped = store.read(id);
  } catch (error) {
    return refuse(io, `cannot answer run ${id}: cannot read its state: ${escapeControlCharacters(messageOf(error))}`);
  }
  const takesNone = answerBlocker(stopped);
  if (takesNone !== null) return refuse(io, `cannot answer run ${id}: ${escapeControlCharacters(takesNone)}`);
  const read = await readTask(source.source, { cwd: context.cwd, stdin: context.stdin ?? process.stdin }, "answers");
  if ("error" in read) return usageError(io, read.error);
  const lock = takeLock(commonDir, id);
  if (lock.kind === "busy") {
    return refuse(io, `cannot answer run ${id}: it is still running: its driver is process ${lock.holder.pid}`);
  }
  try {
    // The run goes on to its gate and its check: they must be the pharn-guard it started with, and the one this calls.
    const pinned = startedChecker(store, id);
    if (pinned !== null && pinned.version !== PHARN_GUARD_VERSION) {
      return refuse(
        io,
        `cannot answer run ${id}: it started with ${gateOf(pinned)}, and this pharn-loop calls ${PHARN_GUARD_VERSION}: ` +
          `a run is judged by one version; pharn-loop clean ${id} removes it`,
      );
    }
    const mismatch = pharnGuardMismatch(context);
    if (mismatch !== null) return refuse(io, `cannot answer run ${id}: ${mismatch}`);
    const unmarked = await stepsProblem();
    if (unmarked !== null) return refuse(io, `cannot answer run ${id}: ${unmarked}`);
    const runsGit = theRunsGit(store, id, context, places);
    if (typeof runsGit === "string") return refuse(io, `cannot answer run ${id}: ${escapeControlCharacters(runsGit)}`);
    const unsandboxed = runsSandboxRefusal(store, id, root, true);
    if (unsandboxed !== null) {
      runsGit.restore();
      return refuse(io, `cannot answer run ${id}: ${unsandboxed}`);
    }
    try {
      const result = await answerRun(id, read.text, ports(store, io, context, commonDir));
      if (result.kind === "refused") {
        return refuse(io, `cannot answer run ${id}: ${escapeControlCharacters(result.reason)}`);
      }
      return report(io, result.state, createGit(context.env), root);
    } finally {
      runsGit.restore();
    }
  } finally {
    lock.release();
  }
}

/**
 * Where the answers come from: the argument after the run id, `-` for standard input, or --answer-file. An error when the
 * command line gives none, or more than one.
 */
function answerSource(rest: readonly string[], files: readonly string[]): { source: TaskSource } | { error: string } {
  if (rest.length > 1)
    return { error: 'answer takes the answers as one argument: put them in quotes, as in answer <id> "<answers>"' };
  if (files.length > 1) return { error: "answer takes one --answer-file" };
  const [argument] = rest;
  const [file] = files;
  if (argument !== undefined && file !== undefined) {
    return { error: "answer takes the answers once: an argument, --answer-file <file> or - for standard input" };
  }
  if (file !== undefined) {
    return file.trim() === ""
      ? { error: "--answer-file takes a file, not an empty one" }
      : { source: { kind: "file", path: file } };
  }
  if (argument === "-") return { source: { kind: "stdin" } };
  if (argument !== undefined && argument.trim() !== "") return { source: { kind: "argument", text: argument } };
  return { error: NEEDS_ANSWERS };
}

/**
 * Why `git`, the git run `id`'s state names, cannot judge the run in `env`, and what puts that right, or null when it
 * can: `resume` and `answer` refuse the run then, and `clean` counts it as one no resume can go on with. It is gone, in a
 * run's worktree, in the repository at `places`, older than GIT_MIN_VERSION, or of a version that cannot be read: its
 * version is read by running it, and one in the repository is not run. `elsewhere` is true when only a checkout above
 * this directory holds it, so another worktree of the repository can go on with the run. A run started with no PATH names
 * no git, and goes on only in a process with no PATH, where the system's own git runs.
 */
function runsGitProblem(
  git: string | null,
  env: NodeJS.ProcessEnv,
  id: string,
  places: RepositoryPlaces,
): { why: string; fix: string; elsewhere?: boolean } | null {
  const removes = `pharn-loop clean ${id} removes it`;
  const problem = recordedGitProblem(git, env);
  if (problem !== null) {
    const goOn = git === null ? "start pharn-loop with no PATH" : "put a git back at that path";
    return { why: problem, fix: `${goOn} to go on with the run, or ${removes}` };
  }
  const inside = recordedGitInRepository(git, places);
  if (inside !== null && inside.above === null) return { why: inside.why, fix: removes };
  if (inside !== null) {
    // The checkouts above are this directory's, not the run's: `run` took this git where it was started. A git an agent
    // turn planted can have named itself too, so the person has to know it.
    const goOn = `go on with the run from a worktree of the repository outside ${inside.above}, such as the one it was started in`;
    return { why: inside.why, fix: `if you know that git, ${goOn}; ${removes}`, elsewhere: true };
  }
  const old = recordedGitVersionProblem(git, env);
  if (old === null) return null;
  if (git === null) return { why: `the system's git: ${old}`, fix: `install a newer git there, or ${removes}` };
  return {
    why: `the git it started with, ${JSON.stringify(git)}: ${old}`,
    fix: `put git ${GIT_MIN_VERSION} or later at that path, or ${removes}`,
  };
}

/**
 * The run store of the repository whose places are `places`, with the seals of its runs in the account's home, or why
 * there can be none there (src/run-seal.ts): the store refuses a state its seal does not match. With `make`, the
 * seals' directory is made now, so a run that could not seal its state is refused before anything of it is made.
 */
function storeAt(places: RepositoryPlaces, context: Context, make = false): Store | string {
  const place = sealPlace(context.home ?? accountHome(), places);
  const none = "no place for the seals of the runs' states";
  if ("why" in place) return escapeControlCharacters(`${none}: ${place.why}`);
  if (make) {
    try {
      makeDirDurably(place.dir);
    } catch (error) {
      return escapeControlCharacters(`${none}: cannot make ${place.dir}: ${messageOf(error)}; ${SEAL_HOME_ADVICE}`);
    }
  }
  return createStore(places.gitDir, place.dir);
}

/**
 * `storeAt` for the repository whose work tree is `root`. The repository's other worktrees are not listed: `run` made the
 * seals' place outside them, and no git is started before the state names the run's (CORE-1366).
 */
function storeOf(root: string, commonDir: string, context: Context): Store | string {
  return storeAt({ checkout: root, gitDir: commonDir, worktrees: [] }, context);
}

/**
 * Has the rest of this process run the git run `id` started with, which its state names, in place of the one on the
 * PATH (CORE-1356), with no PATH too: a git a turn put in an earlier directory of the PATH before it asked a question is
 * not the one that judges the run. Nothing has started a git before this: one of the PATH could have named itself in the
 * state (CORE-1366). Returns what puts the PATH's git back, or why the run cannot go on, changing nothing: its state
 * cannot be read, or its git cannot judge it any more, its version included.
 */
function theRunsGit(
  store: Store,
  id: string,
  context: Context,
  places: RepositoryPlaces,
): { restore: () => void } | string {
  let recorded: string | null;
  try {
    recorded = store.read(id).git;
  } catch (error) {
    return `cannot read its state: ${messageOf(error)}`;
  }
  const problem = runsGitProblem(recorded, context.env, id, places);
  if (problem !== null) return `${problem.why}: ${problem.fix}`;
  return { restore: useRecordedGit(context.env, recorded) };
}

/**
 * The sandbox the gate commands of a run from `base` in the checkout at `root`, whose worktree goes to `path`, run in,
 * or why it cannot start here: none on this system, a probe in it that fails, more directories than it pins, or, on
 * macOS, a profile of the base's directories that sandbox-exec cannot compile, which depends on their names too.
 */
function gateSandboxOf(
  env: NodeJS.ProcessEnv,
  git: Git,
  root: string,
  base: string,
  path: string,
  objects: string,
): GateSandbox | { refusal: string } {
  const found = findSandbox(env);
  if ("problem" in found) return { refusal: sandboxRefusal(found.problem) };
  const dirs = git.directories(root, base, objects);
  const problem = sandboxProblem(found, root) ?? directoryCountProblem(found.kind, dirs.length, directoriesAbove(path));
  if (problem !== null) return { refusal: sandboxRefusal(problem) };
  // The worktree is not made yet: its real path is where the directories above it lead.
  const unapplied = profileProblem(found, pinnedPaths(placeOf(path), dirs));
  return unapplied === null ? found : { refusal: sandboxRefusal(unapplied, process.platform, null) };
}

/**
 * Why the sandbox run `id` started with cannot start its gate commands now, or null when it can, when the run runs none
 * (`whenStopped` false and the run has stopped, or a run whose base turned the sandbox off), or when its state cannot be
 * read: the driver then says why. `root` is a directory the probe may bind onto itself.
 */
function runsSandboxRefusal(store: Store, id: string, root: string, whenStopped: boolean): string | null {
  let state: RunState;
  try {
    state = store.read(id);
  } catch {
    return null;
  }
  if (state.gateSandbox === null || (!mayGoOn(state) && !whenStopped)) return null;
  const problem = sandboxProblem(state.gateSandbox, root);
  return problem === null ? null : sandboxRefusal(problem);
}

/** True for a run that has not stopped, and for one that a resume goes on with once what a turn left has ended. */
const mayGoOn = ({ stop }: RunState): boolean => stop === null || stop.goesOn !== undefined;

/** Why no run can start or go on here, or null: nothing would tell what a step leaves running from a person's process. */
async function stepsProblem(): Promise<string | null> {
  const why = await markProblem();
  return why === null ? null : `what a step leaves running could not be told from your own processes here: ${why}`;
}

/** The check run `id` started with, or null when its state cannot be read: the driver then says why. */
function startedChecker(store: Store, id: string): Checker | null {
  try {
    return store.read(id).checker;
  } catch {
    return null;
  }
}

/**
 * The check run `id` started with, when the run has not stopped and so may still run a check. Null for a stopped run,
 * which runs no check on resume, and when its state cannot be read: the resume says why.
 */
function runningChecker(store: Store, id: string): Checker | null {
  try {
    const state = store.read(id);
    return mayGoOn(state) ? state.checker : null;
  } catch {
    return null;
  }
}

/**
 * The package a run's check calls: the one its command names, so a run that an earlier pharn-loop started with
 * pharn-gate says so, or the pinned package when the command names none.
 */
function gatePackageOf(checker: Checker): string {
  return /^([a-z][a-z0-9-]*)@/.exec(checker.command)?.[1] ?? PHARN_GUARD_PACKAGE;
}

/** The gate a run's check calls, as `package version`. */
function gateOf(checker: Checker): string {
  return `${gatePackageOf(checker)} ${escapeControlCharacters(checker.version)}`;
}

async function clean(rest: readonly string[], dryRun: boolean, io: Io, context: Context): Promise<number> {
  const [id, ...extra] = rest;
  if (extra.length > 0) return usageError(io, "clean takes at most one run id");
  if (id !== undefined && !isRunId(id)) return usageError(io, `not a run id: ${shown(id)}`);
  const { root, commonDir, places } = repositoryOf(io, context);
  const store = storeOf(root, commonDir, context);
  if (typeof store === "string") return refuse(io, store);
  const where = { git: createGit(context.env), root, commonDir, store, places };
  if (id === undefined) return cleanAll(where, dryRun, io, context);
  if (!store.list().includes(id)) return refuse(io, `no run ${id} in this repository`);
  const outcome = await cleanOne(id, where, { dryRun, removeUnfinished: true }, io, context);
  if (outcome.kind === "would-remove") {
    io.stdout(`${outcome.line}\n`);
    return EXIT_OK;
  }
  if (outcome.kind === "kept" || outcome.kind === "failed" || outcome.kind === "silent") {
    return refuse(io, `cannot clean run ${id}: ${outcome.why}`);
  }
  return EXIT_OK;
}

/** The repository `clean` works in: its git, its root, its git common directory and its run store. */
interface CleanWhere {
  git: Git;
  root: string;
  commonDir: string;
  store: Store;
  places: RepositoryPlaces;
}

/** What `cleanOne` did with a run. A removed run's lines went to the output as it worked. */
type CleanOutcome =
  | { kind: "removed" }
  | { kind: "would-remove"; line: string }
  | { kind: "kept"; why: string }
  | { kind: "unfinished"; unresumable: string }
  /** git gives no answer in the repository (noAnswer), as it would not for any other run. */
  | { kind: "silent"; why: string }
  | { kind: "failed"; why: string };

/**
 * Cleans run `id`, under its lock: keeps it when a process of it runs or a resume can go on with it, or when its
 * worktree holds the only copy of a submodule commit its branch records, and otherwise squashes a green run that is not
 * squashed, or keeps its iterations when the git it started with cannot judge it, then removes its worktree, its refs,
 * its state and its lock. Also keeps a run that is not squashed and whose branch a driver left at its squash, this one
 * included (stillAtSquash), and one whose squash was not made when git then gives no answer (noAnswer). All of it runs the
 * git the run started with; when that one cannot judge the run, the git of the PATH, whose version is read first. With
 * `removeUnfinished` false, a run that has not stopped is kept even when no resume can go on with it. With `dryRun`, reads
 * the lock instead of taking it and changes no ref, worktree, state or lock. What the removal throws reaches the caller.
 */
async function cleanOne(
  id: string,
  { git, root, commonDir, store, places }: CleanWhere,
  options: { dryRun: boolean; removeUnfinished: boolean },
  io: Io,
  context: Context,
): Promise<CleanOutcome> {
  let release = () => {};
  if (options.dryRun) {
    const holder = lockHolder(lockPath(commonDir, id), isAlive);
    if (holder !== null) return { kind: "kept", why: `process ${holder.pid} is working on it` };
  } else {
    const lock = takeLock(commonDir, id);
    if (lock.kind === "busy") return { kind: "kept", why: `process ${lock.holder.pid} is working on it` };
    release = lock.release;
  }
  let cleaned = false;
  let restore = () => {};
  try {
    let state: RunState;
    try {
      state = store.read(id);
    } catch (error) {
      return { kind: "failed", why: `cannot read its state: ${escapeControlCharacters(messageOf(error))}` };
    }
    const problem = runsGitProblem(state.git, context.env, id, places);
    if (problem === null) {
      restore = useRecordedGit(context.env, state.git);
    } else {
      const oldGit = gitVersionProblem(context.env);
      if (oldGit !== null) return { kind: "failed", why: `${escapeControlCharacters(problem.why)}, and ${oldGit}` };
    }
    const silent = noAnswer(git, root);
    if (silent !== null) return { kind: "silent", why: lookAt(silent) };
    const beside = (silent: string[]) => changedByRuns({ root, commonDir }, io, context, id, silent);
    const unfinished = await whyUnfinished(state, worktreeEnv(context.env), problem, beside);
    if (unfinished.keep !== null) return { kind: "kept", why: unfinished.keep };
    if (unfinished.unresumable !== null && !options.removeUnfinished) {
      return { kind: "unfinished", unresumable: unfinished.unresumable };
    }
    if (isInside(context.cwd, state.root)) {
      return { kind: "failed", why: "this directory is in its worktree; run clean from another checkout" };
    }
    // Once its state is gone, nothing says what of it may still change a hook or a git setting (CORE-1608).
    const kept = keptIn({ root, commonDir }, context);
    const holds = !("why" in kept) && kept.runs().includes(id);
    const still = holds && !hasEnded(kept, id) ? await stillRunning(state, io) : null;
    if (still !== null) {
      return { kind: "kept", why: escapeControlCharacters(`${still.why}. When all of it is yours, ${ACCEPT}`) };
    }
    // The work of a turn that a change of the repository's hooks or git settings kept from being committed is a person's to
    // take, and only they say that it may go (CORE-1577).
    const uncommitted = existsSync(state.root) ? uncommittedWork(state, git, root) : null;
    if (uncommitted !== null && !options.removeUnfinished) {
      return {
        kind: "kept",
        why:
          `it stopped, and ${uncommitted.only} its worktree ${state.root}: copy it out, or commit it there once you have ` +
          `looked at what the stop names; pharn-loop clean ${id} removes the run with it`,
      };
    }
    // A submodule commit its branch records and only its worktree holds is not deleted with it (CORE-1263).
    let copies: OnlyCopy[];
    try {
      const last = state.steps.findLast((step) => step.commit !== null)?.commit ?? null;
      const tips = [state.squash, last, `refs/heads/${state.branch}`].filter((tip) => tip !== null);
      copies = git.onlyCopies(root, { worktree: state.root, base: state.base, tips });
    } catch (error) {
      // The run's git can be too old for a repository a newer one changed since: it is named, as the PATH's may read it.
      const named = error instanceof GitFailedError && problem === null && state.git !== null;
      const asked = named ? `, asked ${JSON.stringify(state.git)}` : "";
      const why = `${messageOf(error)}${asked}`;
      return { kind: "failed", why: `cannot tell whether ${ONLY_COPY}: ${escapeControlCharacters(why)}` };
    }
    if (copies.length > 0) return { kind: "kept", why: onlyCopiesWhy(copies, state.branch, state.root) };
    // A green run that is not squashed is squashed with the git it started with, as a resume would, and only with it: when
    // that git cannot judge the run any more, its iterations are kept, not squashed (CORE-1356).
    const green = state.stop?.stop === "green" && state.squash === null;
    const notSquashing = green ? problem : null;
    const squashes = green && notSquashing === null;
    // One whose branch a driver left at its squash is kept: all that says so would go with the run (CORE-1668). Asked here where
    // clean squashes nothing, for a dry run too, and after the squash where it does.
    const before = squashes ? null : stillAtSquash(state, git, root);
    if (before !== null) return { kind: "kept", why: `${before}, then clean removes the run` };
    if (options.dryRun) {
      const squashing =
        notSquashing === null
          ? "; clean squashes its iterations first"
          : `; clean keeps its iterations, not squashed: ${escapeControlCharacters(notSquashing.why)}`;
      const why =
        state.stop === null
          ? `it has not stopped and ${unfinished.unresumable}`
          : `it stopped ${state.stop.stop} (${state.stop.cause})${green ? squashing : ""}` +
            (uncommitted === null ? "" : `; ${uncommitted.only} the worktree, and goes with it`);
      return { kind: "would-remove", line: `would remove run ${id}, on the branch ${state.branch}: ${why}` };
    }
    if (unfinished.unresumable !== null) io.stdout(`run ${id} had not stopped and ${unfinished.unresumable}\n`);
    // A green run is squashed first, as a resume would. One whose squash cannot be done, or whose git cannot judge it,
    // keeps its iterations under its ref, so its last commit stays reachable once its worktree is gone.
    if (squashes) {
      state = await deliver(state, ports(store, io, context, commonDir));
    } else if (notSquashing !== null) {
      io.stderr(
        `pharn-loop: cannot squash the iterations of run ${id}: ${escapeControlCharacters(notSquashing.why)}\n`,
      );
    }
    if (stoppedByLook(state))
      io.stderr(`pharn-loop: the iterations of run ${id} are not squashed: ${stopText(state)}\n`);
    if (squashes && state.squash === null) {
      // What held the look at the squash can still be there, such as a FIFO in the place of packed-refs, and would hold the
      // gits below for good: they have no limit (CORE-1668).
      const held = noAnswer(git, root);
      if (held !== null) return { kind: "silent", why: lookAt(held) };
      const after = stillAtSquash(state, git, root);
      if (after !== null) return { kind: "kept", why: `${after}, then clean removes the run` };
    }
    // Also a run the look stopped, now or before: the gate passed its last commit, and a turn may have left the branch.
    const unsquashed = state.squash === null && (green || stoppedByLook(state));
    const tip = state.steps.at(-1)?.commit ?? null;
    if (unsquashed) {
      // The iterations alone: a squash that was not delivered goes, as nothing says any more that it was not. So does any
      // other ref with the run's name, first: git writes no ref where one is above or below it.
      git.deleteRefs(root, runRefs(id), iterationsRef(id));
      if (tip !== null) git.keepIterations(commonDir, iterationsRef(id), tip);
    }
    if (state.squash !== null && unfinished.squashed !== state.squash) {
      io.stdout(`squashed the iterations of run ${id}: ${state.squash}\n`);
    }
    // A swap check that was killed may have left its base tree beside the worktree.
    removeSwap(state.root);
    git.removeWorktree(root, state.root);
    removeStamp(state.root);
    io.stdout(`removed the worktree ${state.root}\n`);
    if (unsquashed) {
      const how = state.stop?.stop === "green" ? "the run is green and" : "the run passed its last check and is";
      io.stdout(`kept the refs under ${runRefs(id)}: ${how} not squashed; its last commit is ${tip ?? "none"}\n`);
    } else {
      const refs = git.deleteRefs(root, runRefs(id));
      io.stdout(`removed ${refs.length} ${refs.length === 1 ? "ref" : "refs"} under ${runRefs(id)}\n`);
    }
    store.remove(id);
    cleaned = true;
    io.stdout(`removed the state of run ${id}\n`);
    if (holds) {
      io.stdout(
        `kept what run ${id} found of the repository's hooks and git settings before its turns: the next run names what ` +
          "is not so any more, and each ref the run left holding part of its change\n",
      );
    }
    if (uncommitted !== null) {
      io.stdout(`${uncommitted.gone} removed with the worktree: the branch ${uncommitted.branch}\n`);
    }
    io.stdout(`kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`);
    for (const aside of asidesOf(state.root)) {
      io.stdout(`kept ${aside}, what run ${id} set aside: remove it yourself\n`);
    }
    return { kind: "removed" };
  } finally {
    restore();
    release();
    if (cleaned) rmSync(lockPath(commonDir, id), { recursive: true, force: true });
  }
}

/** True when what run `id` keeps in `kept` says that nothing of it could still change them once it had ended. */
function hasEnded(kept: LeftSettings, id: string): boolean {
  try {
    return kept.found(id)?.ended ?? true;
  } catch {
    return false;
  }
}

/** Why `clean` keeps a run whose worktree holds the only copy of a submodule commit, up to the commits it names. */
const ONLY_COPY = "its worktree holds the only copy of a submodule commit its branch records";

/**
 * Why `clean` keeps a run whose worktree holds `copies`: each submodule, its commit and the commands that put it on the
 * submodule's remote, as a branch named like the run's, and fetch it back, so a remote-tracking ref of the copy reaches
 * it even when the copy tracks one branch only, as a shallow clone does. With several copies, each branch also carries
 * the start of its commit, so two submodules of one remote do not push to the same branch. A copy whose checkout is
 * gone is named by its git directory, which git reads alone. The remote is `origin` when the copy has one, else the first
 * `git remote` lists, and the others are named after the commands; `--` comes before it, so a remote named like an
 * option is read as a remote. A copy with no remote can only be dropped, with the run's worktree at `root`. Every
 * argument is quoted for sh. A command one of whose arguments holds a control character is not given whole, since its
 * escape would name another directory: the directory is shown with its escapes, and the git arguments to run inside it.
 */
export function onlyCopiesWhy(copies: readonly OnlyCopy[], branch: string, root: string): string {
  const each = copies.map(({ path, commit, repository, checkout, remotes }) => {
    const remote = remotes.includes("origin") ? "origin" : remotes[0];
    if (remote === undefined) {
      const drop = holdsControlCharacter(root)
        ? `removing the run's worktree with git worktree remove --force drops it; its path, ${root}, holds a control character`
        : `git worktree remove --force ${shellWord(root)} drops it`;
      return `${path} at ${commit} (its repository has no remote: ${drop})`;
    }
    const others = remotes.filter((name) => name !== remote);
    const or = others.length === 0 ? "" : ` (or another of its remotes: ${others.map(shellWord).join(", ")})`;
    const name = copies.length === 1 ? branch : `${branch}-${commit.slice(0, 12)}`;
    const push = `push -- ${shellWord(remote)} ${shellWord(`${commit}:refs/heads/${name}`)}`;
    const fetch = `fetch -- ${shellWord(remote)} ${shellWord(`refs/heads/${name}:refs/remotes/${remote}/${name}`)}`;
    const dir = checkout ?? repository;
    const held = holdsControlCharacter(dir)
      ? "its path"
      : holdsControlCharacter(remote)
        ? "its remote's name"
        : holdsControlCharacter(name)
          ? "the branch's name"
          : null;
    if (held !== null) {
      // A git directory whose checkout is gone is read by itself only: its core.worktree names a directory that is gone.
      const git = checkout === null ? "git --git-dir=. --work-tree=." : "git";
      return (
        `${path} at ${commit} (${dir}: ${held} holds a control character: run \`${git} ${push}\` and ` +
        `\`${git} ${fetch}\` inside that repository)${or}`
      );
    }
    const at =
      checkout === null
        ? `git ${shellWord(`--git-dir=${repository}`)} ${shellWord(`--work-tree=${repository}`)}`
        : `git -C ${shellWord(checkout)}`;
    return `${path} at ${commit} (${at} ${push} && ${at} ${fetch})${or}`;
  });
  const why =
    copies.length === 1
      ? `${ONLY_COPY}: ${each.join("")}; once a remote-tracking ref of its copy reaches it, clean removes the run`
      : `its worktree holds the only copy of ${copies.length} submodule commits its branch records: ${each.join(", ")}; ` +
        "once a remote-tracking ref of each one's copy reaches its commit, clean removes the run";
  // Only the text a command is not given for holds control characters, and it is shown, never run.
  return escapeControlCharacters(why);
}

/**
 * `clean` without an id: every run of the repository, oldest first, one at a time. Removes the runs that have stopped and
 * keeps and names every other. A run it cannot read or remove is named on the error output, and it goes on with the
 * next, but not where git gives no answer: each would wait as long. Exits 1 when there was such a run.
 */
async function cleanAll(where: CleanWhere, dryRun: boolean, io: Io, context: Context): Promise<number> {
  const keep = dryRun ? "would keep" : "kept";
  let removed = 0;
  let kept = 0;
  let failed = false;
  const ids = where.store.list();
  for (const [at, id] of ids.entries()) {
    let outcome: CleanOutcome;
    try {
      outcome = await cleanOne(id, where, { dryRun, removeUnfinished: false }, io, context);
    } catch (error) {
      outcome = { kind: "failed", why: escapeControlCharacters(messageOf(error)) };
    }
    if (outcome.kind === "removed" || outcome.kind === "would-remove") {
      removed++;
      if (outcome.kind === "would-remove") io.stdout(`${outcome.line}\n`);
      continue;
    }
    kept++;
    if (outcome.kind === "kept") io.stdout(`${keep} run ${id}: ${outcome.why}\n`);
    if (outcome.kind === "unfinished") {
      io.stdout(
        `${keep} run ${id}: it has not stopped and ${outcome.unresumable}; pharn-loop clean ${id} removes it\n`,
      );
    }
    if (outcome.kind === "failed" || outcome.kind === "silent") {
      failed = true;
      io.stderr(`pharn-loop: cannot clean run ${id}: ${outcome.why}\n`);
    }
    if (outcome.kind === "silent") {
      // One answer that did not come is enough: each further run would wait as long for the same git.
      for (const next of ids.slice(at + 1)) {
        kept++;
        io.stdout(`${keep} run ${next}: not looked at, since git gave no answer for run ${id}\n`);
      }
      break;
    }
  }
  const runs = `${removed} ${removed === 1 ? "run" : "runs"}`;
  io.stdout(dryRun ? `would remove ${runs}; would keep ${kept}\n` : `removed ${runs}; kept ${kept}\n`);
  return failed ? EXIT_STOPPED : EXIT_OK;
}

/**
 * Whether `clean` may remove a run. `keep` says why it must keep it: a process of the run still runs, or a resume can go
 * on with it. For a run that has not stopped and that no resume in `clean`'s environment can go on with, because its
 * worktree is not the one its last step left, the repository's hooks or git settings changed since it recorded them, or,
 * when it had no agent turn yet, since another run found them, it started with another pharn-guard, or the git it started
 * with cannot judge it there (runsGitProblem), `unresumable` says why, as what follows "it has not stopped and".
 * `squashed` is the squash the state recorded before `clean`.
 */
async function whyUnfinished(
  state: RunState,
  /** The environment of the run's worktree. */
  env: NodeJS.ProcessEnv,
  /** Why the git the run started with cannot judge it where `clean` runs, or null when it can (runsGitProblem). */
  gitProblem: { why: string; elsewhere?: boolean } | null,
  /** Why `resume` refuses the run before its first agent turn, or null, and what git did not say in time (changedByRuns). */
  changedBeside: (silent: string[]) => Promise<string | null>,
): Promise<{ keep: string | null; unresumable: string | null; squashed: string | null }> {
  const git = createGit(env);
  const result = { keep: null, unresumable: null, squashed: state.squash };
  if (state.stop !== null) return result;
  if (isAlive(state.driverPid, state.driverStart)) {
    return { ...result, keep: `it is still running: its driver is process ${state.driverPid}` };
  }
  const step = state.inFlight;
  if (step !== null && step.pid !== null && isAlive(step.pid, step.pidStart)) {
    return { ...result, keep: `the process of its step is still running: process ${step.pid}` };
  }
  // A run that started with another pharn-guard is one this pharn-loop never resumes.
  if (state.checker.version !== PHARN_GUARD_VERSION) {
    return {
      ...result,
      unresumable:
        `cannot be resumed by this pharn-loop: it started with ${gateOf(state.checker)}, ` +
        `and this pharn-loop calls ${PHARN_GUARD_VERSION}`,
    };
  }
  // A run whose git cannot judge it is one resume refuses until that is put right (CORE-1356). One started with no PATH
  // goes on only in a process with none.
  if (gitProblem !== null) {
    // With no git named and no PATH, the problem is the system's own git, which `clean` has then refused itself.
    const here = gitProblem.elsewhere === true ? " from this directory" : state.git === null ? " with a PATH" : "";
    return { ...result, unresumable: `cannot be resumed${here}: ${escapeControlCharacters(gitProblem.why)}` };
  }
  // Where git gives no answer in time, nothing says that no resume can go on with it: it can be slow once. Kept at each of
  // the reads that have such a limit, since the look before this one says nothing of the next.
  const silent: string[] = [];
  const noting = (error: unknown): never => {
    if (error instanceof ReadTimeLimitError) silent.push(error.message);
    throw error;
  };
  const blocked = resumeBlocker(state, {
    isAlive,
    head: (root) => {
      try {
        return git.head(root);
      } catch (error) {
        return noting(error);
      }
    },
    tree: git.tree,
    treeWithout: git.treeWithout,
    holdsOnly: ({ root, commit, conversions }) => git.holdsOnly(root, commit, conversions),
  });
  // One whose hooks, git settings or refs changed is one resume refuses until that is undone (CORE-1577, CORE-1619).
  const why =
    blocked?.reason ??
    (await settingsRefusal(state, {
      gitSettingChanges: (request) => gitSettingChangesPort(env)(request).catch(noting),
      hidingRefs: ({ root, ...change }) => hidingRefs(root, env, change).catch(noting),
    }));
  // With no record of its own it had no agent turn: resume asks what other runs found, as it does (CORE-1626).
  const beside = why === null && state.gitSettings === null ? await changedBeside(silent) : null;
  if (silent[0] !== undefined) {
    return {
      ...result,
      keep:
        `nothing says whether a resume can go on with it: ${escapeControlCharacters(silent[0])}. Look for a pipe or a very ` +
        "long value in what git reads there, such as .git/config and the files it includes, then try again",
    };
  }
  if (why !== null) return { ...result, unresumable: `cannot be resumed: ${escapeControlCharacters(why)}` };
  if (beside !== null) {
    return {
      ...result,
      unresumable:
        "cannot be resumed now: it has had no agent turn, and resume refuses it, as run does a new one, for what another " +
        "run found or left of the repository's hooks, git settings and refs",
    };
  }
  return { ...result, keep: `it has not stopped: pharn-loop resume ${state.id} goes on with it` };
}

/** True when `path` is `dir` or inside it, symbolic links resolved. */
function isInside(path: string, dir: string): boolean {
  const inside = relative(realPathOf(dir), realPathOf(path));
  // Outside only when the first component is `..`: a child named `..cache` is inside.
  return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The driver's ports. `commonDir` is the repository's git common directory, where the squash runs and whose objects the
 * check reads; `run` reads it before any agent turn. Everything they run runs in the run's worktree, with no variable
 * that points git elsewhere.
 */
function ports(store: Store, io: Io, context: Context, commonDir: string): Ports {
  const env = worktreeEnv(context.env);
  const git = createGit(env, { say: io.stderr });
  // The store's seals have a place, so the account has a home.
  const kept = keptDir(context.home ?? accountHome() ?? "", commonDir);
  const foundRefs = leftRefs(kept, io.stderr);
  return {
    agent: createAgentPort(env, mainCheckout(commonDir)),
    tests: { clear: clearJunit, read: readJunit },
    nonTestFiles: (request) => nonTestFiles(git, request),
    changedFiles: (request) => changedFiles(git, request),
    fileStats: (request) => fileStats(git, request),
    writtenFiles: (request) => writtenFiles(request),
    gate: createCommandPorts(env).gate,
    // The pinned pharn-guard is looked up when the check runs, so `clean` works without it.
    check: {
      run: (request) => createCheckPort(env, context.pharnGuard ?? pharnGuardArgv(), commonDir).run(request),
      clear: clearCoverage,
    },
    swap: {
      run: (request) => createSwapPort(env, context.pharnGuard ?? pharnGuardArgv(), commonDir).run(request),
    },
    store,
    commit: (root, branch, message, conversions, before, programs, unlisted, ledTo) => {
      const place = { root: commonDir, branch };
      return git.commitAll(root, message, conversions, before, undefined, programs, place, unlisted, ledTo);
    },
    cleanPrograms: (root) => git.cleanPrograms(root),
    unlisted: (root) => git.unlisted(root),
    checkOutAlone: ({ root, ...request }) => git.checkOutAlone(commonDir, root, request),
    copyObjects: ({ commits, trees }) => copyRepositoryObjects(env, commonDir, commits, trees),
    copyTrees: ({ commits, trees }) => copyRepositoryObjects(env, commonDir, commits, trees, undefined, false),
    touchedSince: ({ root }) => touchedSince(root),
    markIdle: ({ root }) => markIdle(root),
    holdsOnly: ({ root, commit, conversions }) => git.holdsOnly(root, commit, conversions),
    descends: ({ ancestor, commit }) => git.isAncestor(commonDir, ancestor, commit),
    squashCommit: (request) => git.squashCommit(commonDir, request),
    squash: (request) => git.squash(commonDir, request),
    readAsShown: (request) => readAsShown(env, commonDir, request),
    otherGitDir: () => otherGitDir(commonDir),
    replacedObjects: ({ base }) => replacedObjects(env, commonDir, base),
    head: (root) => git.head(root),
    tree: (root, conversions) => git.tree(root, conversions),
    treeWithout: (root, paths, conversions) => git.treeWithout(root, paths, conversions),
    watchAfterSetup: (request) => {
      const watch = createWatchAfterSetupPort(git)(request);
      const added = (of: "scripts" | "files"): string =>
        escapeControlCharacters(watch[of].filter((name) => !request.watch[of].includes(name)).join(", "));
      const [scripts, files] = [added("scripts"), added("files")];
      if (scripts !== "") io.stdout(`gate scripts compared with the base too: ${scripts}\n`);
      if (files !== "") {
        io.stdout(`gate files the setup command reaches through a submodule it checked out: ${files}\n`);
      }
      return watch;
    },
    gateChanges: createGateChangesPort(git),
    ignoredGateFiles: ({ root, watch }) => ignoredGateFiles(git, root, watch),
    gitSettings: ({ root, of, keep }) => gitSettings(root, env, { of, keep, record: true }),
    gitSettingChanges: gitSettingChangesPort(env),
    refs: ({ root }) => refsOf(root, env, undefined, foundRefs.known()),
    refIds: ({ root }) => refIds(root, env),
    hidingRefs: ({ root, ...change }) => hidingRefs(root, env, change),
    refsLeft: ({ root, ...change }) => refsLeft(root, env, change),
    // From the run's own worktree: the directory `run` was started from can be gone by then, and git reads there.
    changedBeside: ({ id, root }) => changedByRuns({ root, commonDir }, io, { ...context, cwd: root }, id),
    settingsLeft: leftSettings(kept, commonDir, env, io.stderr),
    foundRefs,
    foundByRuns: ({ id, now }) =>
      foundRefs.takeOver(id, now, (one, does) => {
        if (isWorkedOn(one, commonDir, store)) return;
        const lock = holdRun(one, commonDir, store);
        if (lock.kind === "busy") return;
        try {
          does();
        } finally {
          lock.release();
        }
      }),
    unrecordedSubmodules: ({ root, treeish, conversions, objects }) =>
      git.unrecordedSubmodules(root, treeish, conversions, objects),
    alteredSubmodules: ({ root, treeish, objects }) => git.alteredSubmodules(root, treeish, objects),
    notCheckedOut: ({ root, treeish, before, leftOut, objects }) =>
      git.notCheckedOut(root, treeish, before, leftOut, objects),
    leftOutFiles: ({ root, beforeSetup }) => git.leftOut(root, beforeSetup),
    now: () => new Date().toISOString(),
    monotonicMs: () => performance.now(),
    isAlive,
    processStart,
    endGroup,
    leftSince,
    stepMark,
    selfPid: process.pid,
    output: io.stderr,
  };
}

/** The driver's `gitSettingChanges` port, for commands in `env`. */
const gitSettingChangesPort =
  (env: NodeJS.ProcessEnv): Ports["gitSettingChanges"] =>
  async ({ root, of, keep, before, leaves }) =>
    settingChanges(before, await gitSettings(root, env, { of, keep, before }), leaves);

/** Takes run `id`'s lock for this process. */
function takeLock(commonDir: string, id: string) {
  return acquireLock(lockPath(commonDir, id), { pid: process.pid, start: processStart(process.pid), run: id }, isAlive);
}

/**
 * Keeps run `id` from going on while another process acts on what it keeps for the next one: `resume` and `answer` take its lock
 * first. One that goes on no more has none taken: a turn can write a lock there that names any process, or a file in its place.
 */
function holdRun(id: string, commonDir: string, store: Store): LockResult {
  try {
    if (mayStillJudge(store.read(id))) return takeLock(commonDir, id);
  } catch {
    // No state, one that nobody can read, or no way to make its lock: no `resume` goes on with it then either.
  }
  return { kind: "held", release: () => {} };
}

function report(io: Io, state: RunState, git: Git, root: string): number {
  io.stdout(stopLine(state));
  io.stdout(whereLines(state, git, root));
  io.stdout(questionLines(state));
  // A green run whose iterations are not squashed is not done: its branch is not the one change yet.
  return state.stop?.stop === "green" && state.squash !== null ? EXIT_OK : EXIT_STOPPED;
}

/**
 * Where the run's work is: its branch and worktree, for a green run its squashed commit, and for a run stopped on the
 * check the report that says why. For a run stopped on a report the gate commands write, how to go on (`reportLines`),
 * for one stopped on a directory a gate command moved, what its name in the stop means (`directoryLine`), for one stopped
 * on a program in node_modules/.bin, how to go on (`localProgramLine`), and for one
 * stopped on the repository's hooks or git settings, what each was and is (`settingLines`), or on a ref that hides part of
 * the run's change, what it holds (`refLines`).
 * For a run whose base is red, what to do about it (`baseRedLine`).
 * Then how the check judged test integrity and what it only warned about (`testIntegrityLines`), where the
 * configuration came from, and whether its commits changed it (`configLines`). Where git gives no answer (`noAnswer`), only
 * where the work is and why git says nothing. The git that says whether a driver left the branch at the squash
 * (`notSquashedLine`) has a limit of its own. `holder` is the process that works on the run, for `status`, which can be
 * asked meanwhile: the other commands hold the run's lock themselves when they say this.
 */
export function whereLines(state: RunState, git: Git, root: string, holder: number | null = null): string {
  const silent = noAnswer(git, root);
  if (silent !== null) {
    return (
      `branch: ${state.branch}\nworktree: ${state.root}\n${placeLines(state)}` +
      `git: ${escapeControlCharacters(silent)}. Look at that file, then pharn-loop status ${state.id} says the rest\n`
    );
  }
  let lines = `branch: ${state.branch}\nworktree: ${state.root}\n${uncommittedLine(state, git, root)}${placeLines(state)}`;
  if (state.stop?.stop === "green") {
    lines += state.squash === null ? notSquashedLine(state, git, root, holder) : `squash: ${state.squash}\n`;
    lines += replacedLine(state) + refsLine(state) + gitDirLine(state, git, root);
  } else if (state.stop !== null) {
    if (stoppedByLook(state)) {
      lines += notSquashedLine(state, git, root, holder);
      lines += notDeliveredLine(state, git, root);
      lines += replacedLine(state) + refsLine(state) + gitDirLine(state, git, root);
    } else {
      // A run that was red moved them too: the person's own `main` can be one.
      lines += refsLine(state);
    }
    const last = state.steps.at(-1);
    if ((last?.kind === "check" || last?.kind === "check-tests") && last.report !== null) {
      lines += `check report: ${last.report}\n`;
    }
  }
  return (
    lines +
    baseRedLine(state, git, root) +
    reportLines(state) +
    directoryLine(state) +
    localProgramLine(state) +
    settingLines(state) +
    refLines(state) +
    testIntegrityLines(state) +
    gateSandboxLine(state.gateSandbox, state.base) +
    configLines(state, git, root) +
    testFirstLines(state, git, root) +
    swapLines(state)
  );
}

/** What a person does about a run whose base is red, in one line, or nothing for another run. */
function baseRedLine(state: RunState, git: Git, root: string): string {
  if (state.stop?.cause !== "base-red") return "";
  let files: ReadonlySet<string> | null = null;
  try {
    files = git.filesOf(root, state.base).paths;
  } catch {
    // Only the hint for a new project needs them: the line that suits any base says the rest.
  }
  return `next: ${baseRedStep(files, namesIn(root), state.setup !== null)}\n`;
}

/** What a command that cannot go on without git's answer says of `silent`, which noAnswer gave. */
const lookAt = (silent: string): string => `${escapeControlCharacters(silent)}. Look at that file, then try again`;

/**
 * Why git says nothing in the work tree at `root`, or null when it answers. Asked before the gits of a summary, of a clean
 * and of a new run, which have no limit of their own, but for the one of stillAtSquash: each would wait for good. Of a run it
 * is asked whatever its state says: the stop can name the pipe, which only the git of another work tree reads, or come before
 * any record, and a run whose driver was killed has none.
 */
function noAnswer(git: Git, root: string): string | null {
  try {
    git.head(root);
    return null;
  } catch (error) {
    return error instanceof ReadTimeLimitError ? error.message : null;
  }
}

/**
 * Where a driver left the branch of a run that passed its last check and is not squashed, and the command that puts it back, or
 * null when it is at no squash the run's `candidate` ref names. The driver could not put it back, or ended before the look at
 * what moved with it did. A resume or a clean that finds the branch there does not look again. Throws a ReadTimeLimitError
 * when git does not say.
 */
function stillAtSquash(state: RunState, git: Git, root: string): string | null {
  if (state.squash !== null || (state.stop?.stop !== "green" && !stoppedByLook(state))) return null;
  const { branch } = state;
  const tip = state.steps.at(-1)?.commit ?? null;
  if (tip === null) return null;
  const commit = git.leftAtSquash(root, { branch, candidate: candidateRef(state.id), tip });
  if (commit === null) return null;
  return (
    `the run's branch is at the squash ${commit}, and something else may have moved with it: ` +
    `put it back with \`${putBackCommand({ branch, tip, commit })}\``
  );
}

/**
 * The line of a run that passed its last check and is not squashed: how to go on, once its branch is back (stillAtSquash). While
 * the process `holder` works on it, that alone: who put the branch back then would do it under a driver that squashes the run.
 */
function notSquashedLine(state: RunState, git: Git, root: string, holder: number | null): string {
  if (holder !== null) return `not squashed yet: process ${holder} is working on it\n`;
  let left: string | null;
  try {
    left = stillAtSquash(state, git, root);
  } catch (error) {
    const why = escapeControlCharacters(messageOf(error));
    return `not squashed: ${why}. Look at that file, then pharn-loop status ${state.id} says how to go on\n`;
  }
  if (stoppedByLook(state)) {
    const first = left === null ? "" : `${left}, `;
    return `not squashed: ${first}put right what the stop names, then pharn-loop resume ${state.id} looks again\n`;
  }
  return `not squashed: ${left === null ? "" : `${left}, then `}pharn-loop resume ${state.id}\n`;
}

/**
 * The line that names the ref of the squash the look stopped, when there is one: it was made to be looked at, and the look
 * did not pass it, so it is not the run's result.
 */
function notDeliveredLine(state: RunState, git: Git, root: string): string {
  const ref = candidateRef(state.id);
  if (!git.holdsCommit(root, ref)) return "";
  return (
    `not delivered: ${ref} is the squash that look did not pass: do not push or merge it; ` +
    `a resume makes it anew, and pharn-loop clean ${state.id} removes it\n`
  );
}

/** The most files of the git directory, and the most replaced objects, a summary names; past it, how many more. */
const MAX_NAMED_FILES = 20;

/** `names` as a summary lists them, as text, up to MAX_NAMED_FILES of them. */
function fewNamed(names: readonly string[]): string {
  const named = names.slice(0, MAX_NAMED_FILES).map((name) => escapeControlCharacters(name));
  if (names.length > MAX_NAMED_FILES) named.push(`and ${names.length - MAX_NAMED_FILES} more`);
  return named.join(", ");
}

/**
 * The line that names the objects of the base that a replace ref stood in for before the run's first agent turn. They count
 * as the person's and stop no run. `run` asks about one that a turn of an earlier run left, but nothing tells one apart that
 * no run recorded, as from an older pharn-loop (CORE-1611). None when there are none.
 */
function replacedLine(state: RunState): string {
  const ids = Object.keys(state.replacedBeforeTurns ?? {});
  if (ids.length === 0) return "";
  return (
    `replace refs: there before the run's first agent turn, on ${fewNamed(ids)} of the base: git here shows something ` +
    "else for these than the gate judged; git replace -d removes one that is not yours\n"
  );
}

/**
 * The line of a run's summary that names the branches and tags that moved between the run's first agent turn and its end, and
 * counts the other refs, however the run ended. One that hid the change from a gate command stopped the run, and `refLines`
 * says so; a person moves them too (CORE-1611). None when none did.
 */
function refsLine(state: RunState): string {
  if (state.refsMoved.length === 0) return "";
  // Each branch and tag starts with its name in quotation marks. What does not counts the other refs, or says why nothing can.
  const isNamed = (moved: string): boolean => moved.startsWith('"');
  const named = state.refsMoved.filter(isNamed);
  const rest = state.refsMoved.filter((moved) => !isNamed(moved)).map(escapeControlCharacters);
  const all = [...(named.length === 0 ? [] : [fewNamed(named)]), ...rest].join(", ");
  return (
    `moved refs: while the run went on, by a turn, a command of the run, you or a tool of yours: ${all}: ` +
    "look at what one you did not move leads to before you use it\n"
  );
}

/**
 * The line of a run's summary that names the settings, attributes and hooks of the repository's git directory written since
 * the run's first agent turn started. One that a turn or a command changed has stopped the run (CORE-1577), so for a green one
 * they are what a person wrote since, what was written again as it was, and what no comparison holds; git a person runs
 * there reads them, a push included, and the gate judged none (CORE-1534). It also names the `.git` of a linked worktree
 * that the run found and that now leads to another repository, whose configuration names what the next git there starts
 * (CORE-1611). None when there are none. Never throws: the lines after it say what the run delivers.
 */
function gitDirLine(state: RunState, git: Git, root: string): string {
  const first = state.steps.find((step) => isAgentTurn(step.kind));
  if (first === undefined) return "";
  let written: string[];
  try {
    const commonDir = git.commonDir(root);
    // By the record, and not by git's list, from which a turn can take one.
    const away = ledAway(commonDir, worktreesIn(state.gitSettings ?? {}));
    written = [
      ...writtenSince(commonDir, Date.parse(first.startedAt), state.id),
      ...away.map((path) => `${path} (leads to another repository)`),
    ];
  } catch (error) {
    written = [`(cannot be read: ${messageOf(error)})`];
  }
  if (written.length === 0) return "";
  return (
    `git directory: written since the run's first agent turn: ${fewNamed(written)}: ` +
    "read them before you run git here, a push included\n"
  );
}

/**
 * The line of a run's summary that says how to go on when a gate command stopped it on a coverage or JUnit report the
 * run names: git does not ignore that report, or a commit holds it. The stop names the file, not that it is a report.
 * None when the command changed no report, or when a symbolic link or another letter case hides it under another name.
 */
function reportLines(state: RunState): string {
  const cause = state.stop?.cause;
  if (cause !== "gate-changed-files" && cause !== "gate-changed-files-at-entry") return "";
  const last = state.steps.at(-1);
  const named = new Set([...(last?.changedFiles ?? []), ...(last?.writtenFiles ?? [])]);
  const reports = new Set([state.coverage, ...state.junit].map((path) => posix.normalize(path)));
  const held = [...reports].filter((path) => named.has(path)).map(shown);
  if (held.length === 0) return "";
  const which = held.length === 1 ? `${held[0]} is a report` : `${held.join(", ")} are reports`;
  // After an agent turn, the starting commit may be as it should: then the turn's own commit holds the report.
  const turn =
    cause === "gate-changed-files"
      ? "; if the starting commit ignores it and does not hold it, an agent turn committed it: see what the run's branch holds there"
      : "";
  return (
    `report: ${which} the gate commands write, and git does not ignore it or a commit holds it: ` +
    `add it to .gitignore in the starting commit, and untrack it with git rm --cached if git tracks it${turn}\n`
  );
}

/**
 * The line of a run's summary that says what a directory the stop names means, and how to go on: a gate command moved it
 * away and back, or set its attributes or times, as some copy commands do (CORE-1271). The stop names it, with a `/` at
 * its end, as written by the command: one it names as changed is a submodule. None when the command wrote no directory.
 */
function directoryLine(state: RunState): string {
  const cause = state.stop?.cause;
  if (cause !== "gate-changed-files" && cause !== "gate-changed-files-at-entry") return "";
  if (!(state.steps.at(-1)?.writtenFiles ?? []).some((path) => path.endsWith("/"))) return "";
  return (
    'directory: a name that ends with "/", in what the command wrote, is a directory it moved away and back, so the ' +
    "tests may have loaded other code from its path than the commit holds, or one whose mode, owner, attributes or " +
    "times it set, as install -d, rsync -a, cp -a and, on macOS, cp -R do: then have it leave them as they are, or " +
    "write to a directory that holds no file git tracks\n"
  );
}

/**
 * The line of a run's summary that says how to go on when a step stopped it on a program git holds in a node_modules/.bin,
 * or on a link in place of that directory or of node_modules (CORE-1599): the stop names the path, which the person's
 * `node_modules/` seems to ignore, and does not for a link. None when it changed none.
 */
function localProgramLine(state: RunState): string {
  const cause = state.stop?.cause;
  if (cause !== "gate-changed-at-entry" && cause !== "gate-command-changed") return "";
  if (!(state.steps.at(-1)?.gateChanges ?? []).some(namesLocalProgram)) return "";
  return (
    "node_modules: a program that git does not ignore there, or a link in its place, can stand in for one the gate names: " +
    'add node_modules, with no "/" at its end, to .gitignore in the starting commit, and untrack what git holds there ' +
    "with git rm -r --cached, or commit the change yourself, then start a new run\n"
  );
}

/** True when the driver did not commit the last turn, since a hook or a git setting changed beside it or was not read. */
function leftUncommitted(state: RunState): boolean {
  const last = state.steps.at(-1);
  const compared = state.gitSettingChanges === null || state.gitSettingChanges.length > 0;
  return state.stop !== null && last !== undefined && isAgentTurn(last.kind) && last.tree === null && compared;
}

/**
 * What a run says of the work of such a turn (CORE-1577), or null when there is none: that it is `only` in a place, that it
 * is `gone`, and what the `branch` holds. A person can have committed it in the worktree since: the branch then has a
 * commit that the turn did not leave, and only what no commit holds is meant. `git` reads the repository at `root`.
 */
function uncommittedWork(
  state: RunState,
  git: Git,
  root: string,
): { only: string; gone: string; branch: string } | null {
  if (!leftUncommitted(state)) return null;
  const left = state.steps.at(-1)?.commit ?? state.base;
  let moved = false;
  try {
    moved = !git.isAncestor(root, `refs/heads/${state.branch}`, left);
  } catch {
    // The branch is gone, or git cannot read it: nothing says that a commit holds the work.
  }
  if (moved) {
    const rest = "what no commit holds of the last turn's work";
    return { only: `${rest} is only in`, gone: `${rest} was`, branch: "has commits since the run stopped" };
  }
  const own = left !== (state.steps.at(-2)?.commit ?? state.base) ? ", but for what it committed itself," : "";
  return {
    only: `the work of the last turn${own} is not committed and only in`,
    gone: `the work of the last turn${own} was not committed, and was`,
    branch: left === state.base ? "holds the base alone" : `ends at ${left}, without that work`,
  };
}

/** The line of a run's summary that says so first, with where that work is. */
function uncommittedLine(state: RunState, git: Git, root: string): string {
  const uncommitted = uncommittedWork(state, git, root);
  if (uncommitted === null) return "";
  return (
    `not committed: ${uncommitted.only} the worktree ${state.root}, and the branch ${uncommitted.branch}. ` +
    `pharn-loop clean ${state.id} removes that worktree and the work\n`
  );
}

/**
 * The lines of a run's summary that say what each hook and git setting was and is that the last step changed, and how to go
 * on (CORE-1577). None when it changed none. A turn that failed, or that asked, can have changed one too.
 */
function settingLines(state: RunState): string {
  if (state.stop === null || state.gitSettingChanges === null || state.gitSettingChanges.length === 0) return "";
  const work = leftUncommitted(state)
    ? "The driver did not commit the turn's work"
    : "The branch above holds the turn's work";
  const asked = state.stop.cause === "task-unclear";
  return (
    "git settings: the repository's hooks and git settings, which decide what git runs and says in the setup and gate " +
    "commands, changed since the run recorded them, by the run, by you or by a tool of yours:\n" +
    `${fewLines(state.gitSettingChanges).join("\n")}\n` +
    (asked
      ? "to go on: undo that before you answer, which is refused otherwise\n"
      : "to go on: undo what you do not want, with git config, git replace -d, in .git/info/exclude or by removing the hook, " +
        "and start a new run. It is refused while any of that is still there outside this run's worktree, until pharn-loop " +
        `git-settings accept takes it as yours. ${work}\n`)
  );
}

/** The refs a summary says more of: a fetch can move hundreds at once, and most often one is the reason of all. */
const REFS_SHOWN_AT_MOST = 5;

/**
 * The lines of a run's summary that say which refs the last step left holding part of the run's change, what each holds, and
 * how to go on (CORE-1619). None when it left none. They do not say who moved one: a turn that merged what it fetched leaves
 * the same as one that moved the ref to its own commit.
 */
function refLines(state: RunState): string {
  if (state.stop === null || state.refChanges.length === 0) return "";
  const more = state.refChanges.length - REFS_SHOWN_AT_MOST;
  const named = state.refChanges.slice(0, REFS_SHOWN_AT_MOST).map((line) => `  ${line}\n`);
  const earlier = state.refChanges.some((line) => line.includes(" when an earlier run recorded it; "));
  return (
    "git refs: these now hold part of the run's change, and did not before the first agent turn" +
    `${earlier ? ", of this run or of an earlier one" : ""}. A gate command that checks ` +
    `only what changed since one passes over that part:\n${named.join("")}${more > 0 ? `  and ${more} more\n` : ""}` +
    "to go on: look at the commit each leads to. A turn that fetched a new commit and merged it or rebased onto it, a " +
    "commit of anyone's with a file as the run changed it, or you when you merged the run's branch, leave the same as a turn " +
    "that moved the ref to its own commit. git update-ref --no-deref <ref> <what it was> puts one back, git fetch then brings " +
    "a remote-tracking ref up to date, and git update-ref --no-deref -d <ref> removes a new one. One whose name does not start " +
    "with refs/ is a file of that name in the git directory, or a ref in another letter case: remove that instead, or git " +
    "goes on taking it for the name. Then start a new run. When a setup or gate command of yours moved it, change that " +
    "command first, or the next run stops too. The branch above holds the turn's work\n" +
    "the next run is refused while git still finds one of these there, until pharn-loop git-settings accept takes it as yours\n"
  );
}

/**
 * What a test turn changed that is not a test, as the `nonTestFiles` port says. `from` and `to` are ids the `tree` port
 * gave: a tree, then, when submodules are checked out, a `+` and the id of their own work trees. A commit holds no
 * submodule's files, so a change inside one shows only there; it is named by the submodule's path, with a `/`, even under
 * a test directory: a test there that the test command runs is in no commit, and the second check would not see it.
 */
export function nonTestFiles(
  git: Git,
  request: { root: string; base: string; from: string; to: string; commit: string; objects?: string | undefined },
): string[] {
  const { root, base, from, to, commit, objects } = request;
  const [fromTree = from, fromSubmodules = ""] = from.split("+");
  const toSubmodules = to.split("+")[1] ?? "";
  const changed = new Set(
    git.changedPaths(root, fromTree, commit, [ALL_PATHS], objects).filter((path) => !isTestFile(path)),
  );
  if (fromSubmodules !== toSubmodules) {
    for (const { path } of git.gitlinks(root, commit, objects)) {
      if (existsSync(pathBytes(join(root, path, ".git")))) changed.add(`${path}/`);
    }
  }
  for (const path of git.changedPaths(root, base, commit, [`:(top,literal)${PHARN_GUARD_CONFIG}`], objects))
    changed.add(path);
  return [...changed];
}

/**
 * What a gate command changed in the work tree, as the `changedFiles` port says. `from` and `to` are ids the `tree` port
 * gave: a tree, then, when submodules are checked out, a `+` and the id of their own work trees. No file is left out, a
 * report the run names neither: git must ignore it. When the submodule part differs, every submodule either tree records
 * is named by its path with a `/`: the port cannot tell which one changed, or whether one was checked out or removed. So
 * the result is empty only when the ids are the same, or are two of the same files: git reads a tree an older git wrote
 * with a mode as `040000` or `100664`, and writes the same files under another id.
 */
export function changedFiles(
  git: Git,
  request: { root: string; from: string; to: string; objects?: string | undefined },
): string[] {
  const { root, from, to, objects } = request;
  if (from === to) return [];
  const [fromTree = from, fromSubmodules = ""] = from.split("+");
  const [toTree = to, toSubmodules = ""] = to.split("+");
  const changed = new Set(git.changedPaths(root, fromTree, toTree, [ALL_PATHS], objects));
  if (fromSubmodules !== toSubmodules) {
    for (const tree of [fromTree, toTree]) {
      for (const { path } of git.gitlinks(root, tree, objects)) changed.add(`${path}/`);
    }
  }
  return [...changed];
}

/** The pathspec of every path of the repository, wherever git runs in it. */
const ALL_PATHS = ":(top)";

/** How a run's summary says why it has no test turn. */
const TEST_FIRST_OFF_LINES: Readonly<Record<TestFirstOff, string>> = {
  never: "testFirst is never",
  "no-test-command": "no test command",
  "no-test-ran": "the test command ran no test",
  "no-behaviour": "no behaviour to test, as the test turn answered",
};

/**
 * The lines of a run's summary about test-first, once it is settled: off and why, or red and how, with the test files
 * the run changed after the test turn, read up to the squash or the last commit a step recorded. Nothing before then.
 * A red test turn is reported under its own name and never as a swap proof: the swap check's result has its own line
 * (`swapLines`).
 */
function testFirstLines(state: RunState, git: Git, root: string): string {
  const result = state.testFirst.result;
  if (result === null) return "";
  if (result.kind === "off") return `testFirst: off, ${TEST_FIRST_OFF_LINES[result.why]}\n`;
  const how: string[] = [];
  if (result.assertion > 0) how.push(`${result.assertion} by an assertion`);
  if (result.missing > 0) how.push(`${result.missing} because the code under test does not exist yet`);
  const line = `testFirst: red, ${how.join(", ")}\n`;
  const tip = state.squash ?? state.steps.findLast((step) => step.commit !== null)?.commit ?? null;
  try {
    const changed = tip === null ? [] : git.changedPaths(root, result.commit, tip, [ALL_PATHS]).filter(isTestFile);
    const listed = changed.length === 0 ? "none" : changed.map(escapeControlCharacters).join(", ");
    return `${line}tests changed after the test turn: ${listed}\n`;
  } catch (error) {
    return `${line}tests changed after the test turn: cannot be read: ${escapeControlCharacters(messageOf(error))}\n`;
  }
}

/** How a run's summary says why the swap check did not run. */
const SWAP_OFF_LINES: Readonly<Record<SwapOff, string>> = {
  "no-test-command": "no test command",
  "not-one-command": NOT_ONE_COMMAND,
  "filtered-file": FILTERED_FILE,
};

/** Said when a lockfile changed and the tests ran on the base: the driver decides nothing from it. */
const SWAP_DEPENDENCIES =
  "swap dependencies: a lockfile changed, and the old code ran with the run's installed packages\n";

/**
 * The lines of a run's summary about the swap check, once the run settled it: off and why, or pharn-guard's result,
 * its reason, and how many of its test cases had each outcome on the base, in pharn-guard's words; then that a lockfile
 * changed, when tests ran there; then where its report is. Nothing before then.
 */
function swapLines(state: RunState): string {
  const swap = state.swap;
  if (swap === null) return "";
  if (swap.kind === "off") return `swap: off, ${SWAP_OFF_LINES[swap.why]}\n`;
  const counted = SWAP_OUTCOMES.filter((outcome) => swap.outcomes[outcome] > 0).map(
    (outcome) => `${swap.outcomes[outcome]} ${outcome}`,
  );
  const cases =
    counted.length === 0 ? "" : `; on the base: ${counted.join(", ")}${swap.truncated ? ", and more not listed" : ""}`;
  let lines = `swap: ${swap.result}${swap.reason === null ? "" : ` (${swap.reason})`}${cases}\n`;
  if (counted.length > 0 && swap.lockfileChanged) lines += SWAP_DEPENDENCIES;
  const report = state.steps.findLast((step) => step.kind === "swap")?.report ?? null;
  if (report !== null) lines += `swap report: ${escapeControlCharacters(report)}\n`;
  return lines;
}

/**
 * The lines of a run's summary about test integrity: its mode and whether the strict policy applies, and when it does
 * not, that the configuration at the base turned it off. Then each finding the run's last check after entry only warned
 * about, with its code, unless an agent turn ran after that check (`lastWarnings`).
 */
function testIntegrityLines(state: RunState): string {
  let lines =
    state.checker.policy === null
      ? `test integrity: ${TEST_INTEGRITY_MODE}; strict policy off: strictTestIntegrity is false in ${CONFIG_PATH} at ${state.base}\n`
      : `test integrity: ${TEST_INTEGRITY_MODE}, strict policy: ${STRICT_SIGNALS.join(", ")} ${TEST_INTEGRITY_MODE}\n`;
  for (const warning of lastWarnings(state)) lines += `check warning: ${escapeControlCharacters(warning)}\n`;
  return lines;
}

/**
 * What the run's last check after entry only warned about, or none when an agent turn ran after it: its findings may
 * not hold for the tree that turn left. After a red test turn, what the check against the test turn's commit that
 * followed it warned about too: pharn-guard sees a test the test turn wrote changed only from there.
 */
function lastWarnings(state: RunState): readonly string[] {
  const at = state.steps.findLastIndex((step) => step.kind === "check" && step.iteration > 0);
  if (at === -1) return [];
  const after = state.steps.slice(at + 1);
  if (after.some((step) => isAgentTurn(step.kind))) return [];
  const againstTests = after.find((step) => step.kind === "check-tests")?.warnings ?? [];
  return [...new Set([...(state.steps[at]?.warnings ?? []), ...againstTests])];
}

/**
 * The line of `run` and of a run's summary that says which sandbox the gate commands run in (CORE-1352), or that the
 * configuration at the base turned it off.
 */
function gateSandboxLine(sandbox: GateSandbox | null, base: string): string {
  return sandbox === null
    ? `gate sandbox: off: gateSandbox is false in ${CONFIG_PATH} at ${base}\n`
    : `gate sandbox: ${sandboxName(sandbox.kind)}\n`;
}

/** The line of `run` and of a run's summary that says where its configuration came from. */
function configLine(found: boolean, base: string): string {
  return found ? `config: ${CONFIG_PATH} at ${base}\n` : `config: none at ${base}: the command line's options only\n`;
}

/**
 * The configuration files the run reads from its base and the tool that reads each. `<gate>` is the package the run's
 * check calls (`gatePackageOf`), so the line of a run an earlier pharn-loop started names the gate that read it.
 */
const BASE_CONFIGS = [
  {
    path: CONFIG_PATH,
    reader: "the copy at <base> configured the run",
    absent: "there is none at <base>: the command line's options configured the run",
  },
  {
    path: PHARN_GUARD_CONFIG,
    reader: "<gate> read the copy at <base>",
    absent: "there is none at <base>: <gate> read none",
  },
] as const;

/**
 * The lines of a run's summary about its configuration: where it came from, and each configuration file the run's
 * commits changed, which was not read: the base's copy was, or none when the base has none. The commits are read up to
 * the squash or the last commit a step recorded; when the last step recorded none, a line says the edits were read
 * only that far. Git runs in the repository at `root`, since the run's worktree may be gone. When git cannot say
 * either, a line says so in its place: one never hides the other.
 */
function configLines(state: RunState, git: Git, root: string): string {
  let lines: string;
  try {
    lines = configLine(git.showFile(root, state.base, CONFIG_PATH) !== null, state.base);
  } catch (error) {
    lines = `config: cannot be read at ${state.base}: ${escapeControlCharacters(messageOf(error))}\n`;
  }
  try {
    const tip = state.squash ?? state.steps.findLast((step) => step.commit !== null)?.commit ?? null;
    const partial = state.squash === null && state.steps.length > 0 && state.steps.at(-1)?.commit === null;
    if (tip !== null) {
      const paths = BASE_CONFIGS.map(({ path }) => path);
      const changed = new Set(git.changedPaths(root, state.base, tip, paths));
      for (const { path, reader, absent } of BASE_CONFIGS) {
        if (!changed.has(path)) continue;
        const atBase = git.showFile(root, state.base, path) !== null;
        const why = (atBase ? reader : absent)
          .replace("<base>", state.base)
          .replace("<gate>", gatePackageOf(state.checker));
        lines += `the run ${atBase ? "changed" : "added"} ${path}: not read; ${why}\n`;
      }
    }
    if (partial) {
      lines += `config edits: read ${tip === null ? "from no commit" : `up to ${tip}`}: the last step recorded none\n`;
    }
    return lines;
  } catch (error) {
    return `${lines}config edits: cannot be read: ${escapeControlCharacters(messageOf(error))}\n`;
  }
}

/**
 * Removes what `run` made before the driver failed, when it failed before the run's state was written: the worktree,
 * the branch and the run's directory. Only the run's own worktree record is removed, and only a branch still at the base
 * that nothing else leads to: a program of git's configuration can have made a person's branch a name for it. With no
 * state, no `clean` could find them. A run whose state was written keeps everything, for `resume` and `clean`, and so
 * does one whose state is there but cannot be read, as a state something else rewrote, or one whose seal cannot be read
 * (CORE-1367): what the run made stays for a person to look at. Returns true when the run has no state.
 */
function undoStart(
  git: Git,
  store: Store,
  io: Io,
  made: { root: string; path: string; branch: string; base: string; id: string },
): boolean {
  // A state file that is there was written, whatever a read of it, or of its seal, says now. Only with none is there
  // nothing to resume or clean the run from: what it made is removed below.
  if (store.hasState(made.id)) return false;
  try {
    git.removeWorktree(made.root, made.path);
    git.deleteBranch(made.root, made.branch, made.base);
    store.remove(made.id);
  } catch (error) {
    io.stderr(
      `pharn-loop: cannot remove the worktree ${made.path} and the branch ${made.branch} of run ${made.id}, which did ` +
        `not start: ${escapeControlCharacters(messageOf(error))}\n`,
    );
  }
  return true;
}

/** What one of the two lists holds and the other does not. */
function onlyInOne(one: readonly string[], other: readonly string[]): string[] {
  const [inOne, inOther] = [new Set(one), new Set(other)];
  return [...one.filter((item) => !inOther.has(item)), ...other.filter((item) => !inOne.has(item))];
}

/** What every message about a program that git's configuration names ends with. */
const startsPrograms = (commonDir: string): string =>
  `git starts programs that its configuration names: read ${join(commonDir, "config")}`;

/** Says `what` such a program did. */
const sayOfPrograms = (io: Io, commonDir: string, what: string): void =>
  io.stderr(`pharn-loop: ${escapeControlCharacters(`${what}; ${startsPrograms(commonDir)}`)}\n`);

/**
 * Ends what the gits of `mark` left running and names it. Throws when something else started meanwhile that the mark does
 * not tell from it: that is named, and stays.
 */
async function endLeftOf(io: Io, commonDir: string, mark: Mark): Promise<void> {
  const say = (what: string): void => sayOfPrograms(io, commonDir, what);
  const left = await endLeft(mark);
  if (left.ended.length > 0) say(`ended what git left running: ${fewOf(left.ended)}`);
  if (left.denied !== undefined) {
    throw new Error(
      `the system does not let it end what git left running: ${fewOf(left.denied)}; ${startsPrograms(commonDir)}`,
    );
  }
  if (left.notTold.length === 0) return;
  throw new Error(`${cannotTell("git", left.notTold)}, then start the run again; ${startsPrograms(commonDir)}`);
}

/**
 * Leaves the run's new worktree with the base alone and nothing of git's running, as every later round starts, before any
 * step (CORE-1530). `run` read the base and made the worktree with the repository's own configuration, which outlives the
 * run whose turn wrote it: a transport or a filter it names could write there a gate file git ignores, which every round
 * would keep, leave a process running that writes in a later round, or change the copy of the base `run` read. What it
 * left running is ended first, as far as the mark tells it from a person's (left-running.ts). Then the base is copied
 * again, and `readAgain` reads from this copy what `run` goes by. A git that fetches nothing checks that copy out and runs
 * no filter but those `conversions` records. What the worktree held beside the base is moved beside it. addWorktree has
 * held git's checkout against the base's trees already: that says when git reads another tree under an id of the base's,
 * and not what another program wrote.
 */
async function startAlone(
  env: NodeJS.ProcessEnv,
  io: Io,
  { commonDir, base, mark }: RunBase,
  { path, branch, conversions }: { path: string; branch: string; conversions: Conversions },
  readAgain: (copy: string) => void,
): Promise<void> {
  const named = startsPrograms(commonDir);
  await endLeftOf(io, commonDir, mark);
  // As the driver's own: a GIT_DIR of `env` names the checkout, and would have the HEAD of that read here.
  const git = createGit(worktreeEnv(env));
  const head = git.head(path);
  if (head !== base) throw new Error(`HEAD of the new worktree was moved to ${head}; ${named}`);
  // A commit there moves the branch HEAD names, also through a branch that only names another.
  const ref = git.headRef(path);
  if (ref !== `refs/heads/${branch}`) {
    throw new Error(`HEAD of the new worktree was moved to ${ref ?? "no branch"}; ${named}`);
  }
  // The other way round: a branch of a person's that names the run's moves with each of its commits, as HEAD of another
  // worktree does.
  const others = git.leadTo(commonDir, branch, path);
  if (others.length > 0) {
    throw new Error(
      `a commit of the run would move more than its branch ${branch}, to which these lead too: ${fewOf(others)}; ${named}`,
    );
  }
  const copy = await copyRepositoryObjects(env, commonDir, [base]);
  try {
    const lacks = lackedBy(copy, "that the base names");
    if (lacks !== null) throw new (copy.mismatched.length > 0 ? NotItsIdError : UnreadableObjectError)(lacks);
    readAgain(copy.objects);
    const { objects } = copy;
    const aside = git.checkOutAlone(commonDir, path, { keep: [], before: base, setAside: true, objects, conversions });
    if (aside !== null) sayOfPrograms(io, commonDir, `the new worktree held files beside the base, now in ${aside}`);
  } finally {
    copy.remove();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The questions of a run stopped on them, one line each, and what a person can do about them: answer them, or, when the
 * run asked again after its answers, start a new run. Nothing for any other run.
 */
function questionLines(state: RunState): string {
  if (state.stop?.cause !== "task-unclear") return "";
  const asked = state.steps.at(-1)?.questions ?? [];
  let lines = `questions:\n${asked.map((question) => `- ${escapeControlCharacters(question)}\n`).join("")}`;
  if (state.answers === null) {
    // answer runs the rest of the run, as run does: it is started the same way, in the background.
    lines +=
      `answer, in the background as run: pharn-loop answer ${state.id} "<answers>" ` +
      "(or --answer-file <file>, or - for standard input)\n";
  } else {
    lines +=
      "it asked again after its answers: a run takes one round of questions; start a new run with a clearer task\n";
  }
  return lines;
}

/** How the run stopped, or that it did not: only one held before its first agent turn is reported without a stop (CORE-1626). */
function stopLine(state: RunState): string {
  const stop = state.stop;
  if (stop === null) return `stop: none: before the first agent turn, where pharn-loop resume ${state.id} goes on\n`;
  return `stop: ${stop.stop} (${stop.cause}): ${stopText(state)}\n${leftLines(state)}`;
}

/** Each process that the stop names as one a step may have left, and what a person does about them. Nothing for none. */
function leftLines({ id, stop }: RunState): string {
  if (stop?.left === undefined && stop?.goesOn === undefined) return "";
  const named = (stop.left ?? []).map(({ pid, start, command }) => {
    const said = [command === "" ? "no command line" : command, ...(start === "" ? [] : [`started ${start}`])];
    return `still running when it stopped: ${pid} (${escapeControlCharacters(said.join(", "))})\n`;
  });
  const then =
    stop.goesOn === undefined
      ? "start the run again. If a command starts it each time, turn it off, have the command end it, or start it before " +
        "the run: docs/LIMITS.md names the switch of some build tools"
      : `run pharn-loop resume ${id}, which goes on from the turn: its commit is on the run's branch`;
  const ends = stop.left === undefined ? "what the turn left running" : "each of these that is not yours";
  return `${named.join("")}go on: end ${ends}, then ${then}\n`;
}

/** Where the run stopped, and why the driver could not go on there when it recorded that, as text. */
function stopText({ stop }: RunState): string {
  if (stop === null) return "";
  return escapeControlCharacters(stop.why === undefined ? stop.step : `${stop.step}: ${stop.why}`);
}

function refuse(io: Io, message: string): number {
  io.stderr(`pharn-loop: ${message}\n`);
  return EXIT_STOPPED;
}

function usageError(io: Io, message: string): number {
  io.stderr(`pharn-loop: ${message}\n\n${HELP}`);
  return EXIT_USAGE;
}

/** A configuration file that is not valid, or no gate command: one line for each reason, without the help, which is about the command line. */
function configError(io: Io, lines: readonly string[]): number {
  for (const line of lines) io.stderr(`pharn-loop: ${line}\n`);
  return EXIT_USAGE;
}
