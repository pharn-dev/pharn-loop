import { CHECK_TIMEOUT_MS } from "./gate-timeout.js";
import {
  committedTree,
  currentStep,
  holdsBaseTree,
  newlyUnrecorded,
  next,
  startsRound,
  stepName,
  stopRun,
  swapLimits,
  treeBeforeTurns,
  withAnswers,
} from "./machine.js";
import {
  type AgentResult,
  type CheckResult,
  type CommandResult,
  candidateRef,
  type FileStats,
  type GateResult,
  iterationsRef,
  type LeftRef,
  type LeftRunning,
  type ObjectCopy,
  type Ports,
  type Shown,
  type SquashRequest,
  type SwapResult,
} from "./ports.js";
import { promptFor, RED_OUTPUT_BYTES, type RedFiles } from "./prompt.js";
import {
  type Checker,
  type Conversions,
  type GateSandbox,
  type GateWatch,
  type GitSetting,
  type InFlight,
  isAgentTurn,
  isGateCommand,
  type Place,
  placeProblem,
  type RunState,
  STATE_VERSION,
  type Step,
  type StepRecord,
  type TestCounts,
  type TestFirstMode,
} from "./state.js";
import { type StopReason, stopReason } from "./stops.js";
import { tailText } from "./tail.js";

// The driver: it runs the state machine until a stop, one step at a time. Every step goes through the same four
// writes, so a driver killed at any point leaves a state that `resumeRun` can read:
//   1. the state with the step in flight. For the first command of a round this names the tree with the coverage
//      report removed, and the report is then removed; when git cannot read that tree, the round does not start and the
//      run stops terminal (git-error), and when a report cannot be removed, the step does not start and the run stops
//      terminal (report-error), with nothing in flight. The state is written again with the process id once the process
//      has started: the command runs only after that write.
//   2. the step runs;
//   3. the state with the step recorded and the transition applied. The state is the source of truth;
//   4. the step appended to the log. A log behind the state is completed from the state on resume.
// After each agent turn, whatever its exit code, the driver commits the work tree, so the run's branch holds every turn
// and a gate that reads commits sees it. After every step but the check, and after an agent turn once it is committed,
// the `gateChanges` port says what the work tree's tree changed of the gate's definition from the base: the package
// scripts a gate command runs, the package.json keys of the gate's tools, the gate files, and from the first agent turn
// on the gate files git ignores, against the record taken just before that turn. A change stops the run before any
// later command reads it: blocked-at-entry (gate-changed-at-entry) after the setup or an entry command, needs-person
// (gate-command-changed) after an agent turn or a gate command; one that cannot be read stops it terminal (git-error).
// Each stop on something the driver could not read or compare says why in one line (`cannot`), for a person and `status`,
// a system error by its code alone, since its message holds a path that a turn can choose. The output holds the whole
// error: nothing reads either (CORE-1659).
// Once the entry's setup command has exited 0, the `watchAfterSetup` port adds to what is compared what that command
// reaches in the submodules it checked out, which the checkout `run` was started in may not hold (CORE-1603).
// The same holds for the repository's hooks and git settings, which no commit holds (CORE-1577): the `gitSettings` port
// records them once, just before the first agent turn, when the entry's setup and gate commands have run, and
// `gitSettingChanges` names what is not as that right after each agent turn, each later setup command, which installs what
// the turn's commit says, and each gate command. After an agent turn they are compared before its commit, which can start a
// filter, and again after it: a turn that changed one is not committed. A round makes the git directories of its submodules
// again, so those are recorded at its first gate command, and held against that by each gate command of the round.
// A turn of another run can have changed one by the time of the record. So the `changedBeside` port says then whether one is
// not as another run found it, and the driver returns with the run not stopped, before its first agent turn, for a resume to
// go on with (CORE-1626).
// The refs are recorded with them (`refs`), since a gate command that checks only what changed asks one what that is
// (CORE-1619). After each agent turn, once it is committed, each later setup command and each gate command, the
// `hidingRefs` port names those that then hold part of the run's change and did not before: they stop the run in the same
// way. A ref that only moved, as `git fetch` moves one, is not named. A turn of an earlier run can have moved one before the
// record: the `foundByRuns` port gives where that run found each, and the change is held against that too (CORE-1661).
// After each entry or gate command, and the test command after the test turn, the `changedFiles` port names the files
// the work tree then held changed from the tree the step before it left: a gate command judges the turn's commit, which
// a green run delivers, so one that changed a file git does not ignore stops the run before any later command reads it
// (E17), and no agent turn commits what it wrote. So does one that moved HEAD from the commit the step before it
// recorded, and one whose files changed their stat: just before each such command, the `fileStats` port took the stat
// of the files git does not ignore, and the `writtenFiles` port names those whose stat it changed, though their bytes
// may be back as they were, and the directories it moved away and back. The coverage and JUnit reports the run names
// are files like any other there: git must ignore them, and no commit may hold them.
// Each round after an agent turn starts from that turn's commit alone (`startsRound`): before its first step the
// `checkOutAlone` port removes every other file from the work tree, those git ignores included, and writes every file of
// the commit, whatever sparse checkout is set, so the gate judges what a green run delivers, and the setup command runs
// again, as it ran before the entry round. The checkout, and every tree id read from then on, runs no filter but
// Git LFS and git-crypt, as the command line recorded them before the first step (`RunState.conversions`, CORE-1369), which every port that reads or writes the work tree
// through git gets. A checkout that wrote a file of the commit otherwise than the commit holds
// it, converted by a filter, an attribute or a setting the commit's own `.gitattributes` do not hold, Git LFS and those filters aside,
// stops the run terminal (git-error) before the setup command; then the tree git would record there must be the
// commit's, or the run stops the same way: something besides git's checkout changed the work tree, such as a program
// git ran there (CORE-1345). Two things stay: the gate files git ignores, each held against the record by the
// comparison after the turn, which passes over a new `.gitignore` since it does not stay, and a submodule the run
// moved or added, which that turn had to check out. A setup command that then fails, leaves files the commit does not
// hold, leaves one it holds off the disk, marked skip-worktree (the `leftOutFiles` port), or no longer checks a
// submodule out, also one whose index so leaves a file out, makes the round red (CORE-1342). The first round of a
// resumed or answered run whose work tree may hold a person's file that git ignores moves what it would remove beside
// the work tree (`mayHoldOthersFiles`).
// The commit is checked out from a copy of its objects that git wrote from their content (`copyObjects`): an object an
// agent turn or a gate command stored under another object's id stops the run terminal (git-error) before the round.
// After a committed build or fix turn, the `unrecordedSubmodules` port names the submodules whose directory holds other
// files than the turn's commit records for them: an edit not committed inside a checked-out one, or a file in the
// directory of one that is not checked out. The gate would run on files the squash does not hold, so a turn that left
// one is red without the gate (E18). Those that held the same files against the same recorded commit just before the
// run's first agent turn, where the setup command left them, are not counted: the port's answer then, against the tree
// the work tree's commit would hold, is recorded with the ignored gate files. The `notCheckedOut` port names the
// submodules the turn's commit records that are not checked out, or whose repository sets a sparse checkout: no gate
// command would run on the commit recorded for them, or not on every file of it, so a turn that moved, added or emptied
// one, or set a sparse checkout in one, is red in the same way, judged against the port's answer from the same
// moment. Such a submodule after the test turn is a change that is not a test (T2). After a later round's setup command,
// one that was sparse at that moment also counts when it leaves out other files than it did then (CORE-1376). After that
// command the `alteredSubmodules` port names the checked-out submodules that hold a file otherwise than their recorded
// commit does, by the bytes on disk, which git does not show where a filter or an attribute a turn set in the submodule's own
// git directory converts it: the gate would run other files than the squash delivers, so the round is red. One that
// held the same just before the first agent turn is not counted (CORE-1368).
// After a committed test, build or fix turn, the `descends` port says whether the turn's commit descends from the commit
// the step before it left: one that does not moved HEAD off the run's history, so the run's commits would no longer
// hold every commit a step judged, and the run stops terminal (git-error) (E19), as it does when git cannot say.
// Once the last check has passed, and before the run is green, the `squashCommit` port makes the commit the run is to
// deliver, which only a ref of the run's leads to, and the `readAsShown` port says whether git in the repository shows a
// person that commit as it is recorded, and whether every copy stored there of an object of the two trees is that object.
// A turn can plant beside an honest change what has it show other code, and can know the commit's id beforehand: such a run
// stops terminal (git-error), which a resume of a driver killed meanwhile finds too, since the run's last step is still in flight
// (CORE-1534). The replace refs on the base's objects are recorded before the first agent turn: those count as the person's.
// After each step it records HEAD and the work tree's tree id, so a resume can
// tell whether the work tree is still the one the run left, and a turn after which that id is the base's left no
// change: it is red without the gate. An agent turn has a time limit; the port kills a turn past it and says so: the
// first such turn of a run goes to the gate, the second stops it terminal (agent-timeout). A gate command has one too,
// measured at entry, and the check a fixed one; each step records the limit it ran under and its duration. The check
// runs once at entry, after the gate commands passed on the base, and then after every green round; before each round
// the coverage report is removed, so the check reads only the one that round wrote, and a round whose report cannot be
// set aside does not start. The turn's usage, final message and
// transcript, and the check's report, are recorded as the ports return them, and never read. What a red step left for
// the next fix turn is stored before the step is recorded: the end of a red gate command's output, and the fix objects
// the check port took from a red report, and what the check only warned about, as data for the summary. The check port
// gets the run's policy file (`checker.policy`) and puts it in the worktree only while the check runs: a resume of a
// check that did not finish reads the work tree as if that file were not there. The output of a green command is
// dropped, so it can reach no prompt. A green
// run is then squashed: its branch moves to the commit that was looked at, on the base with the last iteration's tree, and
// the iterations are kept under a ref of the run. The squash is recorded after the green stop. A resume, or `clean`,
// finishes one that did not happen, and a resume goes on with a run the look stopped: `deliver` looks again first. A build turn that
// exited 0 with questions the agent port validated, and left HEAD and the work tree as the last step did, is not
// committed: the run stops needs-person (task-unclear), with the questions in the step's record. `answerRun` takes a
// person's answers to them into the run's state, once, and drives the build turn again. Before a run's first step the
// agent port says whether it starts the run's agent: when it does not, the run stops blocked-at-entry
// (agent-unsupported) with no step run. `resumeRun` and `answerRun` ask again before they go on, since they may run with
// another PATH, and so another agent: when it does not, they refuse and change nothing, so the run can go on once the
// agent is updated. Within one driver the port is not asked again before each turn.
// Test-first (CORE-795): while the entry round has not found the test command, the tests port counts the JUnit files the
// run names after each entry command; the machine takes the first command after which one is there. The test turn is
// an agent turn like the others, before the build turn. One that replied that the task has no behaviour to test and
// left HEAD and the work tree as they were is not committed; any other is, and the `nonTestFiles` port names the files
// its commit changed that are not tests: from the tree the step before it left, not from the base, so a file the setup
// command left in the work tree, such as a build output git does not ignore, is not the turn's. Before the test command
// runs after it, the reports are removed, as before a round, and the tests port counts what it wrote: the machine
// decides from the counts. After a green check, a run with a red test turn runs the check again with the test turn's
// commit as its base.
// The swap check (CORE-685): after the run's last green check, the swap port runs the tests the run added or changed on
// the base code, through pharn-guard, with the test command the entry round found. The entry round looks for that command
// whatever testFirst says, so a run with test-first off has it too. It is a gate command for all that is compared after
// it: it runs the tests the run wrote, and the run delivers the commit HEAD names once it has ended. It removes no
// report, since it reads the JUnit the round's test command wrote: the tests port keeps each once that command has
// passed, with its digest in the state, and the swap port puts them back (CORE-1944). They are kept at entry first: one
// that could not be kept there, such as one behind a symbolic link, is never kept in that run and is read as it is. One
// kept there that cannot be kept in a later round, or a copy that cannot be written, stops the run terminal
// (report-error), unless the step stops it for something else: pharn-guard would find no test in it. Nothing in a report
// is read to decide this. The swap check's own report is recorded as the port validated it; the machine decides from its
// result alone. The look at what git shows a person comes after it, just before the run is green: a run the look stopped
// keeps how its swap check ended, and a resume looks again without it.

export interface RunOptions {
  id: string;
  task: string;
  /** The task's acceptance criteria, in order; empty when it has none. */
  criteria: string[];
  base: string;
  /** The run's worktree, checked out on `branch` at `base`. */
  root: string;
  branch: string;
  setup: string | null;
  /** Which adapter starts the agent: passed to the agent port as it is. */
  adapter: string;
  /** The agent as the steps name it. */
  agent: string;
  /** The model the run asks for, or null: passed to the agent port as it is. */
  model: string | null;
  /** True when the agent port reads the agent's final message: only then does the build prompt say how to ask. */
  replies: boolean;
  agentTimeoutMs: number;
  /** Where the run executes, fixed at entry by the command line. */
  where: Place;
  /** True when no person who could answer the run is at hand: fixed at entry with `where`. */
  unattended: boolean;
  /** True when a person accepted that a run on a host executes there. */
  hostAccepted: boolean;
  /** When they accepted it for the repository, if that recorded acceptance starts the run. */
  hostAcceptedAt?: string;
  gates: string[];
  /** Directories, relative to the worktree, that go first on the PATH of each gate command. */
  gatePath: string[];
  /** The coverage report the gate commands write, relative to the worktree. */
  coverage: string;
  /** The JUnit XML files the gate commands write, relative to the worktree. */
  junit: string[];
  /** What the run compares with its base after each step but the check: passed to the `gateChanges` port as it is. */
  watch: GateWatch;
  /** What git converts in the base through the filters its own `.gitattributes` name. */
  conversions: Conversions;
  /**
   * The git that judges the run, as the state keeps it: `resume` and `answer` run it, and `clean`'s squash. The driver
   * never reads it.
   */
  git: string | null;
  /**
   * The sandbox the gate commands run in, as the state keeps it, or null when the base's configuration turned it off.
   * The driver passes each gate command the stats it took when this is not null, and never reads it otherwise.
   */
  gateSandbox: GateSandbox | null;
  checker: Checker;
  /** Whether the run writes and sees its tests red before the build turn, as the base's configuration says. */
  testFirst: TestFirstMode;
  /** The time limit of each gate command at entry. */
  entryTimeoutMs: number;
  /** The shortest time limit of a gate command after entry. */
  gateFloorMs: number;
  cap: number;
}

/**
 * Starts a new run and drives it to a stop. A place the run cannot have, a run on a host that nobody accepted above all,
 * is refused before anything is written or started: no state, no step, no agent session.
 */
export async function startRun(options: RunOptions, ports: Ports): Promise<RunState> {
  const misplaced = placeProblem(options.where, options.unattended, options.hostAccepted, options.hostAcceptedAt);
  if (misplaced !== null) throw new Error(`the run does not start: ${misplaced}`);
  const state: RunState = {
    version: STATE_VERSION,
    ...options,
    baseTree: ports.tree(options.root, options.conversions),
    criteria: [...options.criteria],
    gates: [...options.gates],
    gatePath: [...options.gatePath],
    junit: [...options.junit],
    watch: { scripts: [...options.watch.scripts], keys: [...options.watch.keys], files: [...options.watch.files] },
    ignoredGateFiles: null,
    replacedBeforeTurns: null,
    refsBeforeTurns: null,
    refsEarlier: [],
    refChanges: [],
    refsMoved: [],
    gitSettings: null,
    submoduleSettings: null,
    gitSettingChanges: [],
    baseCoverage: null,
    submodulesBeforeTurns: null,
    alteredSubmodulesBeforeTurns: null,
    notCheckedOutBeforeTurns: null,
    checker: { ...options.checker },
    testFirst: { mode: options.testFirst, command: null, entryTests: null, result: null },
    gateTimeoutsMs: null,
    phase: options.setup === null ? "entry" : "setup",
    iteration: 0,
    gateIndex: 0,
    round: [],
    driverPid: ports.selfPid,
    driverStart: ports.processStart(ports.selfPid),
    stepMark: await ports.stepMark(),
    inFlight: null,
    steps: [],
    stop: null,
    squash: null,
    answers: null,
    swap: null,
    startedAt: ports.now(),
  };
  ports.store.create(state);
  // Asked after the state is written, so that a driver killed meanwhile leaves a run that status, resume and clean find.
  const unsupported = await agentRefusal(state, ports);
  if (unsupported !== null) {
    const stopped = stopRun(state, "agent-unsupported", unsupported);
    ports.store.write(stopped);
    return stopped;
  }
  return drive(state, ports, false);
}

export type ResumeResult =
  /** The run went on and stopped, or had already stopped: `ran` says which. */
  | { kind: "stopped"; state: RunState; ran: boolean }
  /** The run cannot be resumed now, and `reason` says why. Nothing was changed. */
  | { kind: "refused"; reason: string };

/** Continues a run whose driver is gone, from the last step its state records. */
export async function resumeRun(id: string, ports: Ports): Promise<ResumeResult> {
  let state: RunState;
  try {
    state = ports.store.read(id);
  } catch (error) {
    return { kind: "refused", reason: `cannot read its state: ${message(error)}` };
  }
  if (state.stop?.goesOn !== undefined) return resumeAfterLeft(state, ports);
  if (state.stop !== null) {
    // A driver killed after recording the stop and before its last log line leaves the log one line short, and one
    // killed after recording a green stop may not have squashed it.
    completeLog(state, ports);
    const again = stoppedByLook(state);
    return { kind: "stopped", state: await deliver(state, ports), ran: again };
  }
  const { inFlight } = state;
  // Every step's process leads a group of its own, killed once the process exits; a driver killed with SIGKILL cannot do
  // that, so what the step in flight left running, such as a process the setup command started in the background, is
  // killed now, once neither the driver nor that process runs, before the work tree is read and anything starts again.
  if (
    inFlight !== null &&
    inFlight.pid !== null &&
    !ports.isAlive(state.driverPid, state.driverStart) &&
    !ports.isAlive(inFlight.pid, inFlight.pidStart)
  ) {
    ports.endGroup(inFlight.pid, inFlight.pidStart);
  }
  const blocked = resumeBlocker(state, ports);
  if (blocked !== null) return { kind: "refused", reason: blocked.reason };
  const changed = await settingsRefusal(state, ports);
  if (changed !== null) return { kind: "refused", reason: changed };
  const self = await driverOf(ports);

  // A step in flight with no process id never ran: its command waits until its id is recorded. It is run again.
  if (inFlight !== null && isInterruptedTurn(inFlight)) {
    // A turn that did not finish may have left any change in the work tree, so it cannot be run again or judged. It is
    // recorded as interrupted, so the log shows that it ran.
    completeLog(state, ports);
    // Its HEAD alone is recorded: reading its tree runs the recorded filters, and one that does not end may be what the
    // driver was stopped in (CORE-1546).
    const record = interruptedRecord(
      inFlight,
      readHead(ports, state),
      ports.store.writtenTranscript(state.id, inFlight.seq),
    );
    // Nothing runs after it, but the next run would start beside what it left, and take it for a person's.
    const left = await leftBy(state, inFlight, ports, true);
    // Not `stepMark`: no step runs any more, and the next `run` looks by the one that driver gave for what the turn left.
    const { driverPid, driverStart } = self;
    const steps = [...state.steps, record];
    // The summary names what moved here too. What hides the change is not kept: nothing was compared after the turn.
    const { moved } = await readRefsLeft(ports, { ...state, steps });
    state = {
      ...state,
      driverPid,
      driverStart,
      inFlight: null,
      phase: "stopped",
      steps,
      refsMoved: [...moved],
      stop: withLeft(stopReason("interrupted-agent-turn", stepName(inFlight)), left),
    };
    ports.store.write(state);
    ports.store.appendLog(state.id, record);
    return { kind: "stopped", state, ran: true };
  }

  // What the step's process started outside its group outlives the kill above, and would run beside the steps that follow
  // (CORE-1533).
  if (inFlight !== null && inFlight.pid !== null) {
    const left = await leftBy(state, inFlight, ports);
    if (left !== null) return { kind: "refused", reason: beforeResume(left) };
  }
  // Asked before anything is written: a refused resume leaves the run as it was, to go on once the agent is updated.
  const unsupported = await agentRefusal(state, ports);
  if (unsupported !== null) return { kind: "refused", reason: unsupported };
  const setAside = mayHoldOthersFiles(state, ports);
  completeLog(state, ports);
  // Keep `workTree` until `drive` writes the next step in flight: a report already removed before the previous crash
  // stays accounted for if this resumed driver dies before `drive` writes its own `inFlight`.
  const keptInFlight = inFlight?.workTree != null ? { ...inFlight, pid: null, pidStart: null } : null;
  state = { ...state, ...self, inFlight: keptInFlight };
  ports.store.write(state);
  return { kind: "stopped", state: await drive(state, ports, setAside), ran: true };
}

/** What `step`, of the driver of `state`, which is gone, may have left running, or null. `over`: the run stops for good. */
const leftBy = (
  state: RunState,
  step: InFlight | StepRecord,
  ports: Pick<Ports, "leftSince">,
  over = false,
): Promise<LeftRunning | null> =>
  ports.leftSince({ since: step.startedAt, step: `its step ${stepName(step)}`, mark: state.stepMark, over });

/** What a refused resume says of what still runs. */
const beforeResume = (left: LeftRunning): string => `${left.why}, then resume the run, or start a new one`;

/** `stop` with what may still run beside it, and, with `says`, why that stops the run too, after any why it has. */
function withLeft(stop: StopReason, left: LeftRunning | null, says = true): StopReason {
  if (left === null) return stop;
  const why = says ? whyOf([...(stop.why === undefined ? [] : [stop.why]), left.why]) : stop.why;
  return {
    ...stop,
    ...(why !== undefined && { why }),
    ...(left.processes.length > 0 && { left: left.processes }),
  };
}

/** What a turn and then the gits of its commit left, with why the commit says it cannot go on beside that. */
function bothLeft(turn: LeftRunning | null, commit: LeftRunning | null): LeftRunning | null {
  if (turn === null || commit === null) return commit ?? turn;
  const known = new Set(turn.processes.map(({ pid, start }) => `${pid} ${start}`));
  const others = commit.processes.filter(({ pid, start }) => !known.has(`${pid} ${start}`));
  return { why: commit.why, processes: [...turn.processes, ...others] };
}

/** What names this driver in the state: its process, and what tells its steps' processes. */
const driverOf = async (
  ports: Pick<Ports, "selfPid" | "processStart" | "stepMark">,
): Promise<Pick<RunState, "driverPid" | "driverStart" | "stepMark">> => ({
  driverPid: ports.selfPid,
  driverStart: ports.processStart(ports.selfPid),
  stepMark: await ports.stepMark(),
});

/**
 * Goes on with a run that stopped on what an agent turn may have left running, once none of that runs any more. The turn
 * is not run again: how it ended is recorded, its work is committed, and the next round starts from that commit alone.
 */
async function resumeAfterLeft(stopped: RunState, ports: Ports): Promise<ResumeResult> {
  const { stop } = stopped;
  const turn = stopped.steps.at(-1);
  if (stop?.goesOn === undefined || turn === undefined)
    throw new Error(`run ${stopped.id} did not stop on what a turn left`);
  const state: RunState = { ...stopped, stop: null, phase: stop.goesOn };
  const blocked = resumeBlocker(state, ports);
  if (blocked !== null) return { kind: "refused", reason: blocked.reason };
  const left = await leftBy(state, turn, ports);
  if (left !== null) return { kind: "refused", reason: beforeResume(left) };
  // After that one: what the turn left could have changed a hook until it ended.
  const changed = await settingsRefusal(state, ports);
  if (changed !== null) return { kind: "refused", reason: changed };
  const unsupported = await agentRefusal(state, ports);
  if (unsupported !== null) return { kind: "refused", reason: unsupported };
  const setAside = mayHoldOthersFiles(state, ports);
  completeLog(state, ports);
  const goesOn = { ...state, ...(await driverOf(ports)) };
  ports.store.write(goesOn);
  return { kind: "stopped", state: await drive(goesOn, ports, setAside), ran: true };
}

/**
 * Why run `state` takes no answers, or null when it does: it stopped needs-person (task-unclear) on the questions of its
 * last build turn, and has no answers yet. Read from the state alone, so the command line can refuse before it reads
 * the answers or checks anything else; `answerRun` asks again under the run's lock.
 */
export function answerBlocker(state: RunState): string | null {
  if (state.stop?.cause !== "task-unclear") {
    const how = state.stop === null ? "it has not stopped" : `it stopped ${state.stop.stop} (${state.stop.cause})`;
    return `${how}: only a run stopped needs-person (task-unclear) takes answers`;
  }
  if (state.answers !== null) {
    return "it asked again after its answers: one round of questions per run; start a new run with a clearer task";
  }
  if ((state.steps.at(-1)?.questions ?? null) === null) return "its last step asked no question";
  return null;
}

/** True when `answer` or `resume` may still have `state`, a run that has not ended for good, judge a change. */
export function mayStillJudge(state: RunState): boolean {
  const { stop, inFlight } = state;
  if (stop === null) return inFlight === null || !isInterruptedTurn(inFlight);
  return stop.goesOn !== undefined || answerBlocker(state) === null;
}

/**
 * Takes a person's answers to the questions of a run stopped on them, and drives the run on from its build turn. Refused,
 * with nothing changed, when the run did not stop on questions, already has its answers, or cannot go on as `resumeRun`
 * could not: its driver still runs, or its work tree is not the one its last step left.
 */
export async function answerRun(id: string, text: string, ports: Ports): Promise<ResumeResult> {
  let state: RunState;
  try {
    state = ports.store.read(id);
  } catch (error) {
    return { kind: "refused", reason: `cannot read its state: ${message(error)}` };
  }
  const refused = answerBlocker(state);
  if (refused !== null) return { kind: "refused", reason: refused };
  const blocked = resumeBlocker(state, ports);
  if (blocked !== null) return { kind: "refused", reason: blocked.reason };
  const changed = await settingsRefusal(state, ports);
  if (changed !== null) return { kind: "refused", reason: changed };
  // Asked before the answers are taken: a refused answer leaves the run stopped on its questions, to answer again.
  const unsupported = await agentRefusal(state, ports);
  if (unsupported !== null) return { kind: "refused", reason: unsupported };
  const setAside = mayHoldOthersFiles(state, ports);
  completeLog(state, ports);
  state = {
    ...withAnswers(state, text),
    ...(await driverOf(ports)),
  };
  ports.store.write(state);
  return { kind: "stopped", state: await drive(state, ports, setAside), ran: true };
}

/**
 * True when the work tree of `state`, which no driver runs, may hold a file that is not the run's and that git does not
 * show, such as a `.env` a person put there to run something by hand: the next round then sets aside what it would remove.
 * Between two steps nothing of the run writes there, so anything newer than the mark the driver made when it last left
 * the work tree with no step running (`markIdle`) is someone else's. While a step is in flight the run's own files are as
 * new as any other, and the two cannot be told apart.
 */
function mayHoldOthersFiles(state: RunState, ports: Ports): boolean {
  if (state.inFlight !== null) return true;
  try {
    return ports.touchedSince({ root: state.root });
  } catch {
    return true;
  }
}

/** The hooks, settings and refs a refusal names at most: the rest are counted. */
const SETTINGS_NAMED_AT_MOST = 5;

/**
 * Why the repository's hooks, git settings and refs keep `state`, a run no driver runs, from going on, or null when they do
 * not: the turn that asked, or someone since, changed them. Asked before a turn that would stop for it is paid for.
 */
export async function settingsRefusal(
  state: RunState,
  ports: Pick<Ports, "gitSettingChanges" | "hidingRefs">,
): Promise<string | null> {
  const { inFlight, gitSettings, submoduleSettings, root, base, refsBeforeTurns: before, refsEarlier: earlier } = state;
  const keep = keptByRound(state);
  // An agent turn that started is not run again. A setup command that did may be half done: it runs again, and is compared
  // once it ends.
  const half = inFlight !== null && inFlight.pid !== null && (inFlight.kind === "setup" || isAgentTurn(inFlight.kind));
  if (gitSettings === null || half) return null;
  // A round removes what git ignores in the work tree. A run that stopped has asked, in a build turn, which runs again.
  const due = inFlight ?? (state.stop === null ? currentStep(state) : null);
  const starts = due !== null && startsRound(state, due);
  const precedesRound = starts || due === null || due.kind === "build" || due.kind === "fix";
  const leaves = starts && inFlight !== null ? "all" : precedesRound ? "hooks" : "nothing";
  // A round that starts again makes the submodules' git directories again, and records them again.
  const inRound =
    (due?.kind === "gate" || due?.kind === "swap") && !starts && submoduleSettings?.iteration === due.iteration;
  const round = inRound ? submoduleSettings : null;
  try {
    const settings = [
      ...(await ports.gitSettingChanges({ root, of: "repository", keep, before: gitSettings, leaves })),
      ...(round === null
        ? []
        : await ports.gitSettingChanges({ root, of: "submodules", keep, before: round.settings, leaves: "nothing" })),
    ];
    // What the run's commits hold so far: a turn that asked made none.
    const commit = state.steps.at(-1)?.commit ?? base;
    const refs = before === null ? [] : await ports.hidingRefs({ root, before, earlier, base, commit });
    const changes = [...settings, ...refs];
    if (changes.length === 0) return null;
    const named = changes.slice(0, SETTINGS_NAMED_AT_MOST).map(({ says }) => says);
    if (changes.length > named.length) named.push(`${changes.length - named.length} more`);
    const what =
      settings.length === 0 ? "refs" : refs.length === 0 ? "hooks or git settings" : "hooks, git settings or refs";
    return (
      `the repository's ${what} changed since the run${refs.some((ref) => ref.earlier) ? " or an earlier one" : ""} recorded them: ${named.join("; ")}. ` +
      (settings.length === 0
        ? "A gate command that checks only what changed since such a ref passes over that part of the run's change. Put the " +
          "ref back, with git update-ref --no-deref <ref> <what it was>, or remove one that was not there or whose name does " +
          "not start with refs/, and try again or start a new run"
        : "They decide what git runs and says in the setup and gate commands. Undo the change and try again, or start a " +
          "new run, which asks first about what a turn changed") +
      `; pharn-loop clean ${state.id} removes this one`
    );
  } catch (error) {
    return `the repository's git settings or refs cannot be read: ${message(error).trim()}`;
  }
}

/** Why the agent port does not start the run's agent, as the run's stop or a refusal names it, or null when it does. */
async function agentRefusal(state: RunState, ports: Ports): Promise<string | null> {
  const why = await ports.agent.unsupported({ adapter: state.adapter, cwd: state.root, output: ports.output });
  return why === null ? null : `agent ${JSON.stringify(state.agent)}: ${why}`;
}

/**
 * Why `resumeRun` cannot go on with `state`, a run that has not stopped, or null when it can. `waits` is true when a
 * process of the run still runs, so a later resume may go on; false when the run's worktree is not the one its last
 * step left, so no resume ever will. Nothing is changed.
 */
export function resumeBlocker(
  state: RunState,
  ports: Pick<Ports, "isAlive" | "head" | "tree" | "treeWithout" | "holdsOnly">,
): { reason: string; waits: boolean } | null {
  if (ports.isAlive(state.driverPid, state.driverStart)) {
    return { reason: `it is still running: its driver is process ${state.driverPid}`, waits: true };
  }
  const { inFlight } = state;
  if (inFlight !== null && inFlight.pid !== null && ports.isAlive(inFlight.pid, inFlight.pidStart)) {
    return {
      reason: `the process of its step ${stepName(inFlight)} is still running: process ${inFlight.pid}`,
      waits: true,
    };
  }
  // A turn that did not finish is recorded as interrupted, whatever its work tree holds.
  if (inFlight !== null && isInterruptedTurn(inFlight)) return null;
  // The next step, or the gate command that did not finish and is run again, must find the work tree as the last
  // recorded step left it. The first command of a round may also find the tree with the coverage report removed: the
  // driver records that tree, then removes the report, before the command starts. A check that did not finish may have
  // left its policy file, which the check port writes again: the tree is read as if it were not there. Any other change
  // is not this run's.
  const policy = inFlight?.kind === "check" || inFlight?.kind === "check-tests" ? state.checker.policy : null;
  const read =
    policy === null
      ? ports
      : {
          head: ports.head,
          tree: (root: string, conversions: Conversions) => ports.treeWithout(root, [policy], conversions),
        };
  let now: { commit: string; tree: string };
  // The first step of a round starts by leaving the turn's commit alone in the work tree, and runs again from there: a
  // driver killed during that leaves files missing. Any other file there is not this run's, and is not removed.
  let commitOnly: boolean | null = null;
  try {
    now = { commit: read.head(state.root), tree: read.tree(state.root, state.conversions) };
    if (inFlight !== null && startsRound(state, inFlight)) {
      commitOnly = ports.holdsOnly({ root: state.root, commit: now.commit, conversions: state.conversions });
    }
  } catch (error) {
    // What git said: the command line shows it as text, its line breaks escaped, on the refusal's line.
    return { reason: `its work tree ${state.root} cannot be read: ${message(error).trim()}`, waits: false };
  }
  const last = state.steps.at(-1);
  const recorded = last === undefined ? { commit: state.base, tree: state.baseTree } : last;
  if (now.commit !== recorded.commit || !(commitOnly ?? treeLeftFor(state, recorded.tree, now.tree, ports))) {
    return {
      reason:
        `its work tree ${state.root} changed since the run's last step: HEAD ${now.commit} and tree ${now.tree}, ` +
        `the run recorded HEAD ${recorded.commit} and tree ${recorded.tree}`,
      waits: false,
    };
  }
  return null;
}

/**
 * Whether `now` is a tree the step in flight may resume from. `recorded` is the tree the previous step left. A step that
 * removes the coverage and JUnit reports names the tree that removal leaves (`workTree`): until its process starts, any
 * of the reports may still be there, since they are removed one at a time, so a tree that is `workTree` once the reports
 * are left out is one the driver left. Once the process has started, the reports are already gone.
 */
function treeLeftFor(
  state: RunState,
  recorded: string | null,
  now: string,
  ports: Pick<Ports, "treeWithout">,
): boolean {
  if (recorded === null) return false;
  const flight = state.inFlight;
  if (flight?.workTree == null) return now === recorded;
  if (flight.pid !== null) return now === flight.workTree;
  if (now === recorded || now === flight.workTree) return true;
  try {
    return ports.treeWithout(state.root, [state.coverage, ...state.junit], state.conversions) === flight.workTree;
  } catch {
    return false;
  }
}

/** True for an agent turn whose process started: it may have changed anything, so it is not run again. */
function isInterruptedTurn(step: InFlight): boolean {
  return step.pid !== null && isAgentTurn(step.kind);
}

/**
 * Runs the steps of `initial` to a stop. `setAside` is true when its work tree may hold a file that is not the run's: the
 * first round to start then moves what it would remove to a directory beside the work tree, and says where.
 */
async function drive(initial: RunState, ports: Ports, setAside: boolean): Promise<RunState> {
  let state = initial;
  /** The commit the look read, once the last check passed: what the run delivers. */
  let seen: string | null = null;
  let othersFiles = setAside;
  /** Whether something of the last step may still run, and so change a hook or a git setting once the run has stopped. */
  let mayStillRun = false;
  const redFiles: RedFiles = {
    outputTail: (seq, maxBytes) => ports.store.outputTail(initial.id, seq, maxBytes),
    fixes: (seq, maxBytes) => ports.store.fixes(initial.id, seq, maxBytes),
  };
  while (state.stop === null) {
    // Before each step: the one before it can have removed what is kept, and a driver killed in this one leaves it.
    if (state.gitSettings !== null) await keepsForNext(state, ports);
    const step = currentStep(state);
    /** What the driver could not read or compare at this step, each as its stop says it (CORE-1659). */
    const failed: string[] = [];
    // Before the run's first agent turn, what the work tree holds that git ignores is recorded: from then on a gate file
    // the run adds and git ignores is a change too, though no commit or tree holds it. So are the submodules that then
    // hold files the work tree's commit does not record, those that hold a file otherwise than their recorded commit, and
    // those that are not checked out: what the setup command left there, or did not check out, is not a turn's. All are
    // written at once.
    if (isAgentTurn(step.kind) && (state.ignoredGateFiles === null || state.submodulesBeforeTurns === null)) {
      const ignored = state.ignoredGateFiles ?? readIgnoredGateFiles(ports, failed, state, step);
      const submodules = ignored === null ? null : readSubmodulesBeforeTurns(ports, failed, state, step);
      const settings =
        submodules === null
          ? null
          : (state.gitSettings ??
            (await readGitSettings(ports, failed, { ...state, ignoredGateFiles: ignored }, step, "repository")));
      const replaced =
        settings === null ? null : (state.replacedBeforeTurns ?? (await readReplaced(ports, failed, state, step)));
      const refs = replaced === null ? null : (state.refsBeforeTurns ?? (await readRefs(ports, failed, state, step)));
      // Read first, then asked, and only then kept: what a turn of another run set before the reading is in the record, and
      // is named here (CORE-1626); what one sets after it differs from the record. No turn is paid for yet, so the run does
      // not stop: nothing is written, and a resume asks again and records again.
      const { id, root } = state;
      const beside = refs === null || state.gitSettings !== null ? null : await ports.changedBeside({ id, root });
      if (beside !== null) {
        ports.output(`pharn-loop: run ${id} does not start its first agent turn: ${beside}\n`);
        // A program set there ran in this run's entry, which does not run again: what it wrote where git ignores it stays, and
        // a resume takes it for what the setup command left (CORE-1930).
        const files = Object.keys(ignored ?? {});
        if (files.length > 0) {
          const named = namedObjects(files.map((file) => JSON.stringify(file)));
          ports.output(
            `pharn-loop: a hook or a program set there can also have written these gate files, which git ignores, in ${root}: ` +
              `${named}. The gate reads them, and a resume keeps them: look at each first, or start a new run\n`,
          );
        }
        return state;
      }
      // Where a run before this one, or beside it, found a ref that a turn of its can have moved since (CORE-1661).
      const others =
        refs === null || state.gitSettings !== null ? null : await ports.foundByRuns({ id, now: { ...refs } });
      state =
        ignored === null || submodules === null || settings === null || replaced === null || refs === null
          ? stopRun(state, "git-error", stepName(step), whyOf(failed))
          : {
              ...state,
              ignoredGateFiles: ignored,
              gitSettings: settings,
              replacedBeforeTurns: replaced,
              refsBeforeTurns: refs,
              refsEarlier: others?.earlier ?? state.refsEarlier,
              ...submodules,
            };
      if (state.stop === null) await keepsForNext(state, ports);
      ports.store.write(state);
      if (state.stop !== null) break;
      // Only now: until then nothing else says where those runs found the refs.
      others?.handedOn();
    }
    const seq = state.steps.length + 1;
    const startedAt = ports.now();
    // The prompt is written before the turn is recorded in flight: a prompt that cannot be written stops the driver
    // with no turn in flight, and a resume runs the turn, which never started.
    const promptPath = isAgentTurn(step.kind)
      ? ports.store.writePrompt(state.id, seq, promptFor(state, redFiles))
      : null;
    // Which filters git cleans files with just before an agent turn: one the turn sets up converts what it covers, and one
    // that was there leaves a file the turn left alone as it was (CORE-1532). Held in memory only: the driver that starts a
    // turn is the one that commits it.
    let programs: ReadonlyMap<string, string> = new Map();
    // And the files on disk that git does not list by their name there: one that a setup command, a gate command or a person
    // renamed in letter case alone is no change of the turn's (CORE-1601).
    let unlisted: ReadonlySet<string> = new Set();
    // And where the refs lead: a commit that one leads to is not the turn's own (CORE-1660). Read last, just before it starts.
    let ledTo: readonly string[] = [];
    if (promptPath !== null) {
      let what = "git's filters";
      try {
        programs = ports.cleanPrograms(state.root);
        what = "the work tree";
        unlisted = await ports.unlisted(state.root);
        what = "the refs";
        ledTo = await ports.refIds({ root: state.root });
      } catch (error) {
        failed.push(cannot(ports, step, (at) => `cannot read ${what} before ${at}`, error));
        state = { ...stopRun(state, "git-error", stepName(step), whyOf(failed)), inFlight: null };
        ports.store.write(state);
        break;
      }
    }
    // Before the first step of a round after an agent turn, the work tree is left with the turn's commit alone. The step is
    // in flight before anything is removed: a resume finds it and does it again.
    const commitTree = startsRound(state, step) ? committedTree(state.steps.at(-1)?.tree ?? state.baseTree) : null;
    // The tree the step starts from, when the driver made it: the commit's, and what the submodules left there hold.
    let roundTree: string | null = null;
    if (commitTree !== null) {
      const starting = { ...step, seq, pid: null, pidStart: null, startedAt, workTree: commitTree };
      ports.store.write({ ...state, inFlight: starting });
      // The reports the run names are its own, and go before each round anyway: one that stays is set aside with the rest.
      if (othersFiles) clearReports(ports, state);
      // The commit is checked out from a copy of its objects that git wrote from their content: one an agent turn or a
      // gate command stored under another object's id stops the run before anything is removed.
      const copy = await copyRoundObjects(ports, state, step);
      if ("stop" in copy) {
        state = { ...stopRun(state, "git-error", copy.stop, copy.why), inFlight: null };
        ports.store.write(state);
        break;
      }
      try {
        roundTree = await leaveCommitAlone(ports, failed, state, step, othersFiles, copy.objects);
      } finally {
        copy.remove();
      }
      if (roundTree === null) {
        state = { ...stopRun(state, "git-error", stepName(step), whyOf(failed)), inFlight: null };
        ports.store.write(state);
        break;
      }
      othersFiles = false;
    }
    // The first command of a round, and the test command after the test turn, remove the coverage report and the JUnit
    // reports, so the check and the tests port read only what that command or round wrote. The tree that removal leaves
    // is recorded first: a resume can tell it from any other change. The reports are removed before the process starts,
    // and a resume that runs this command again removes them again. When git cannot read that tree, the step does not
    // start: the run stops terminal (git-error), and no check or tests port reads a report an earlier round left. When a
    // report cannot be removed, the step does not start either: the run stops terminal (report-error), with nothing in
    // flight, and the stop names the report and the error code.
    const clearsReport =
      ((step.kind === "entry" || step.kind === "gate") && state.gateIndex === 0) || step.kind === "test-run";
    let reportTree: string | null = null;
    if (clearsReport) {
      reportTree = readReportTree(ports, failed, state, step);
      if (reportTree === null) {
        // The step does not run. A resumed driver may carry the step in flight it kept (`keptInFlight`), whose command
        // the dead driver may have started: it is not run again, so none is in flight.
        state = { ...stopRun(state, "git-error", stepName(step), whyOf(failed)), inFlight: null };
        ports.store.write(state);
        break;
      }
    }
    // The setup command, or the round's start, has made the submodules' git directories again.
    if (
      step.kind === "gate" &&
      state.gateIndex === 0 &&
      (commitTree !== null || state.submoduleSettings?.iteration !== step.iteration)
    ) {
      const settings = await readGitSettings(ports, failed, state, step, "submodules");
      if (settings === null) {
        state = { ...stopRun(state, "git-error", stepName(step), whyOf(failed)), inFlight: null };
        ports.store.write(state);
        break;
      }
      state = { ...state, submoduleSettings: { iteration: step.iteration, settings } };
    }
    let inFlightState: RunState = {
      ...state,
      inFlight: { ...step, seq, pid: null, pidStart: null, startedAt, workTree: reportTree ?? commitTree },
    };
    ports.store.write(inFlightState);
    const gateCommand = isGateCommand(step.kind);
    const laterSetup = step.kind === "setup" && step.iteration > 0;
    // The stat of the files a gate command could write, taken before it starts and before the driver removes the
    // reports: git lists no untracked file that is gone, so a report git does not ignore, which the setup command left
    // and the command writes again with the same bytes, would be in neither the stats nor the two trees' difference. A
    // file hard-linked to a report is named as written: the removal sets its change time. The removal also sets the times
    // of the directory that held a report, so the directories' are taken again after it. Held in memory only: a resume
    // runs the command again, with stats of its own.
    let stats = gateCommand ? readFileStats(ports, failed, state, step) : null;
    if (reportTree !== null) {
      const kept = clearReports(ports, state);
      if (kept !== null) {
        // The step does not start: a report an earlier round left may still be there, and no check or tests port may
        // read it as this one's. The run stops with none in flight, so a resume reads the stop and runs nothing.
        state = { ...stopRun(state, "report-error", `${stepName(step)}: ${kept}`), inFlight: null };
        ports.store.write(state);
        break;
      }
      if (stats !== null && stats !== "unreadable") stats = readFileStats(ports, failed, state, step, stats);
    }

    const onStart = (pid: number): void => {
      inFlightState = {
        ...inFlightState,
        inFlight: {
          ...step,
          seq,
          pid,
          pidStart: ports.processStart(pid),
          startedAt,
          workTree: reportTree ?? commitTree,
        },
      };
      // The command runs only once this returns. A process id that cannot be recorded stops the driver before the
      // command runs, so a step in flight with no process id never ran.
      ports.store.write(inFlightState);
    };
    const request = { command: step.command, cwd: state.root, output: ports.output, onStart };
    const started = ports.monotonicMs();
    let result: CommandResult & Partial<AgentResult> & Partial<GateResult> & Partial<CheckResult> & Partial<SwapResult>;
    if (promptPath !== null) {
      result = await ports.agent.run({
        ...request,
        adapter: state.adapter,
        model: state.model,
        promptPath,
        transcriptPath: ports.store.transcriptPath(state.id, seq),
        timeoutMs: state.agentTimeoutMs,
      });
    } else if (step.kind === "check" || step.kind === "check-tests") {
      const red = state.testFirst.result;
      result = await ports.check.run({
        // The second check judges the build against the test turn's commit. pharn-guard reads its configuration from
        // there, and that commit holds the base's: the `nonTestFiles` port names another, which stops the test turn.
        base: step.kind === "check-tests" && red?.kind === "red" ? red.commit : state.base,
        coverage: state.coverage,
        junit: state.junit,
        policy: state.checker.policy,
        cwd: state.root,
        output: ports.output,
        onStart,
        reportPath: ports.store.reportPath(state.id, seq),
        entry: step.iteration === 0,
        baseCoverage: ports.store.baseCoveragePath(state.id),
        baseCoverageDigest: state.baseCoverage,
        timeoutMs: step.timeoutMs ?? CHECK_TIMEOUT_MS,
      });
    } else {
      // The setup command runs with the PATH as it is; the gate commands with the run's directories first on it.
      const path = step.kind === "setup" ? [] : state.gatePath;
      // Only a command after entry can send the run to a fix turn, so only its output is worth its end.
      const tailBytes = step.kind === "gate" || laterSetup ? RED_OUTPUT_BYTES : 0;
      const setup = step.kind === "setup";
      // A gate command runs in the run's sandbox, which keeps it from moving the directories the stats name, the root and
      // those above it (CORE-1352). Stats that could not be read pin the root and those above it: the run stops after the
      // command all the same. The setup command takes no stats, and runs as it is.
      const sandbox =
        state.gateSandbox === null || stats === null
          ? null
          : { sandbox: state.gateSandbox, pinned: stats === "unreadable" ? new Map<string, string>() : stats };
      const { base, junit, conversions } = state;
      result =
        step.kind === "swap"
          ? await ports.swap.run({
              ...request,
              base,
              junit,
              kept: junit.map((_, index) => {
                const digest = state.keptJunit?.[index] ?? null;
                return digest === null ? null : { path: ports.store.junitPath(state.id, index), digest };
              }),
              path,
              reportPath: ports.store.swapReportPath(state.id, seq),
              baseTimeoutMs: swapLimits(state).base,
              timeoutMs: step.timeoutMs ?? swapLimits(state).step,
              sandbox,
              conversions,
            })
          : await ports.gate.run({ ...request, timeoutMs: step.timeoutMs, path, tailBytes, setup, sandbox });
    }

    const exitCode = "exitCode" in result ? result.exitCode : null;
    const timedOut = result.timedOut;
    const coverageMissing = result.coverageMissing === true;
    const coverageStale = result.coverageStale === true;
    const noChange = result.noChange === true;
    const needsPerson = result.needsPerson ?? null;
    const swap = step.kind === "swap" ? (result.swap ?? null) : null;
    const off = step.kind === "swap" ? (result.off ?? null) : null;
    // What kept the swap check from an end that can be read: its stop says so, as one says what could not be compared.
    if (step.kind === "swap" && result.failed !== undefined) {
      const { what, error } = result.failed;
      failed.push(error === undefined ? what : `${what}: ${oneLine(error)}`);
    }
    const durationMs = Math.max(0, Math.round(ports.monotonicMs() - started));
    // A build turn that replied with questions and left HEAD and the work tree as the last step did asked instead of
    // building: it is not committed. Any other turn is, and its questions are dropped.
    const questions = result.questions ?? null;
    // While something may run that a turn left, nobody is asked: `answer` would go on beside it.
    let left = result.left ?? null;
    const alone = left === null && exitCode === 0 && !timedOut;
    const asked = step.kind === "build" && alone && questions !== null && leftAsWas(ports, state);
    // A test turn that answered that the task has no behaviour to test, and changed nothing, is not committed either.
    const untestable = step.kind === "test" && alone && result.untestable === true && leftAsWas(ports, state);
    // The hooks and git settings are compared before the turn is committed: the commit runs the filters they name, and one
    // that the turn set could put them back (CORE-1577). A turn that changed one is not committed. One that asked is not
    // stopped for it here: the summary names the change, and `answer` refuses.
    const leaves = step.kind === "test" ? "nothing" : "hooks";
    const altered = promptPath === null ? [] : await readSettingChanges(ports, failed, state, step, leaves);
    const held = altered === "unreadable" || (altered.length > 0 && !asked);
    const uncommitted =
      promptPath === null || asked || untestable || held
        ? null
        : await commitTurn(ports, state, step, programs, unlisted, ledTo);
    const notCommitted = uncommitted?.why ?? null;
    const committed = uncommitted === null && !held;
    left = bothLeft(left, uncommitted?.left ?? null);
    // The tree of a turn that was not committed is not read: no later step judges that turn, and what held its commit
    // to the limit, a filter that does not end, would hold this read too, which has no limit (CORE-1546).
    const workTree = committed ? readWorkTreeAfter(ports, failed, state, step) : null;
    // What the step left is compared with the base, but for a check, which reads only, a command that did not start,
    // which changed nothing, and an agent turn that asked or was not committed: what it changed of the gate's definition
    // stops the run (S3, E15, E16, E14). A test turn that answered untestable is compared all the same: it may have
    // changed a gate file git ignores, which neither HEAD nor the tree shows, and the build turn must not start on it.
    const ran = promptPath === null ? exitCode !== null : !asked && committed;
    const isCheck = step.kind === "check" || step.kind === "check-tests";
    // The tree the step started from, when what it changed is compared with that: a gate command and a later setup
    // command, from the one the driver made when it made one, and a test turn. Another agent turn may have pruned it.
    const startTree =
      gateCommand || laterSetup || step.kind === "test"
        ? ((laterSetup ? commitTree : roundTree) ??
          (state.steps.length === 0 ? state.baseTree : (state.steps.at(-1)?.tree ?? null)))
        : null;
    // What is compared is read from a copy of the commits and trees that git wrote from their content: git reads a tree by
    // the id it is stored under, and an agent turn or a gate command can store another under it (CORE-1384).
    const copy = !isCheck && workTree !== null && ran ? await copyTrees(ports, state, step, workTree, startTree) : null;
    const notCopied = copy !== null && "stop" in copy ? copy.stop : null;
    if (copy !== null && "stop" in copy && copy.why !== undefined) failed.push(copy.why);
    const objects = copy !== null && !("stop" in copy) ? copy.objects : undefined;
    const compared = objects !== undefined && workTree !== null;
    // What the entry's setup command reaches in a submodule it has just checked out counts too, from here on (CORE-1603).
    const widened =
      compared && step.kind === "setup" && step.iteration === 0 && exitCode === 0
        ? readWatchAfterSetup(ports, failed, state, step, workTree.tree, objects)
        : state.watch;
    const definition = !compared
      ? null
      : widened === "unreadable"
        ? widened
        : readGateChanges(ports, failed, { ...state, watch: widened }, step, workTree.tree, objects);
    // After the commit of a turn, which may have run a script of the turn's by a filter that was there, once more.
    const settingChanges =
      held || asked
        ? altered
        : ran && !isCheck
          ? await readSettingChanges(ports, failed, state, step, promptPath === null ? "nothing" : leaves)
          : [];
    // What a gate command compares with, once the turn's commit is there: a ref that moved can hide it (CORE-1619).
    const refChanges =
      ran && !isCheck && compared ? await readHidingRefs(ports, failed, state, step, workTree.commit) : [];
    const gateChanges =
      definition === "unreadable" || settingChanges === "unreadable" || refChanges === "unreadable"
        ? "unreadable"
        : definition;
    const settingNames =
      settingChanges === "unreadable" || refChanges === "unreadable" || asked
        ? []
        : [...settingChanges, ...refChanges.filter(({ earlier }) => earlier !== true)].map(({ name }) => name);
    const earlierRefs =
      settingChanges === "unreadable" || refChanges === "unreadable" || asked
        ? []
        : refChanges.filter(({ earlier }) => earlier === true).map(({ name }) => name);
    // A later setup command checks out submodules, which the commit records: only the trees a commit holds are compared.
    const treeAfter = workTree === null ? null : laterSetup ? committedTree(workTree.tree) : workTree.tree;
    const changed =
      (gateCommand || laterSetup) && compared && treeAfter !== null
        ? readChangedFiles(ports, failed, state, step, startTree, treeAfter, objects)
        : null;
    // A later setup command that leaves a file of the commit off the disk, marked skip-worktree, changed it too: the tree
    // still holds it, and a test could write it, load it and remove it unseen (CORE-1342).
    const leftOut = laterSetup && compared ? readLeftOutFiles(ports, failed, state, step) : null;
    // A list read without the files left out is not the list: unreadable, as the record's contract says.
    const changedFiles =
      changed === null || changed === "unreadable" || leftOut === null
        ? changed
        : leftOut === "unreadable"
          ? "unreadable"
          : withLeftOut(changed, leftOut);
    // The files the command wrote, but those it changed: compared only for a command that ran. Nothing the driver did
    // since the command exited writes the work tree.
    const writtenFiles =
      stats === null || changedFiles === null || changedFiles === "unreadable"
        ? null
        : stats === "unreadable"
          ? "unreadable"
          : readWrittenFiles(ports, failed, state, step, stats, changedFiles);
    // HEAD before the command: what the step before it recorded, the base before any step. A command that commits or
    // resets moves it without changing the work tree, and a green run would deliver that commit.
    const headBefore = state.steps.length === 0 ? state.base : (state.steps.at(-1)?.commit ?? null);
    const headMoved =
      (gateCommand || laterSetup) && compared && headBefore !== null && workTree.commit !== headBefore
        ? { from: headBefore, to: workTree.commit }
        : null;
    // A committed test, build or fix turn: the commit the step before it left, when the turn's commit does not descend
    // from it (E19).
    const offHistory =
      promptPath !== null && !untestable && compared && headBefore !== null
        ? readOffHistory(ports, failed, step, headBefore, workTree.commit)
        : null;
    // A committed test turn: the files its commit changed from the tree before it that are not tests.
    const nonTests =
      step.kind === "test" && !untestable && compared && workTree !== null
        ? readNonTests(ports, failed, state, step, workTree, objects)
        : null;
    // A committed build or fix turn: the submodules that hold files its commit does not record, and those it records that
    // are not checked out (E18). After a later setup command, the second, since one it checked out at entry and no longer
    // does would leave the gate to run without it, and those whose files are not as their recorded commit holds them (S7).
    const submodules =
      (step.kind === "build" || step.kind === "fix" || laterSetup) && compared && workTree !== null
        ? readUnrecorded(ports, failed, state, step, workTree.commit, objects)
        : null;
    if (copy !== null && !("stop" in copy)) copy.remove();
    // The JUnit reports are counted after an entry command until the test command is found, and after the test command.
    const countsTests = (step.kind === "entry" && state.testFirst.command === null) || step.kind === "test-run";
    const tests: TestCounts | null = countsTests ? ports.tests.read({ cwd: state.root, junit: state.junit }) : null;
    const red = timedOut || (exitCode !== null && exitCode !== 0);
    const tail =
      red && (step.kind === "gate" || laterSetup) ? tailText(Buffer.from(result.tail ?? ""), RED_OUTPUT_BYTES) : "";
    const fixes = (red || coverageStale) && isCheck && step.iteration > 0 ? (result.fixes ?? []) : [];
    const record: StepRecord = {
      ...step,
      seq,
      exitCode,
      spawnError: "spawnError" in result ? result.spawnError : null,
      interrupted: false,
      durationMs,
      commit: committed ? (workTree?.commit ?? null) : readHead(ports, state),
      tree: workTree?.tree ?? null,
      startedAt,
      timedOut,
      usage: result.usage ?? null,
      finalMessage: result.finalMessage ?? null,
      transcript: result.transcriptPath ?? null,
      report: result.report ?? null,
      coverageMissing,
      coverageStale,
      noChange,
      output: tail === "" ? null : ports.store.writeOutput(state.id, seq, tail),
      fixes: fixes.length === 0 ? null : ports.store.writeFixes(state.id, seq, fixes),
      needsPerson,
      warnings: isCheck && (result.warnings ?? []).length > 0 ? [...(result.warnings ?? [])] : null,
      questions: asked && questions !== null ? [...questions] : null,
      tests: tests === null ? null : { ...tests },
      untestable,
      nonTests: nonTests === "unreadable" ? null : nonTests,
      gateChanges:
        gateChanges === "unreadable" || (gateChanges === null && settingNames.length === 0)
          ? null
          : [...(gateChanges ?? []), ...settingNames, ...earlierRefs],
      changedFiles: changedFiles === "unreadable" ? null : changedFiles,
      unrecordedSubmodules: submodules === "unreadable" ? null : (submodules?.unrecorded ?? null),
      notCheckedOut: submodules === "unreadable" ? null : (submodules?.notCheckedOut ?? null),
      writtenFiles: writtenFiles === "unreadable" ? null : writtenFiles,
      swap: swap === null ? null : { ...swap, outcomes: { ...swap.outcomes } },
    };
    // A turn that cannot be committed, a work tree that cannot be read, or a step whose change of the gate cannot be read,
    // cannot be judged by any later step. A turn that changed a hook or a git setting has no tree to judge, and stops for
    // that.
    const after =
      (!held && (workTree === null || !committed)) ||
      notCopied !== null ||
      gateChanges === "unreadable" ||
      nonTests === "unreadable" ||
      changedFiles === "unreadable" ||
      leftOut === "unreadable" ||
      submodules === "unreadable" ||
      writtenFiles === "unreadable" ||
      offHistory === "unreadable"
        ? stopRun(
            state,
            "git-error",
            notCopied ?? (notCommitted === null ? stepName(step) : `${stepName(step)}: not committed: ${notCommitted}`),
            whyOf(failed),
          )
        : next(state, {
            exitCode,
            timedOut,
            durationMs,
            coverageMissing,
            coverageStale,
            noChange,
            needsPerson,
            holdsBaseTree: holdsBaseTree(state, record),
            asked,
            tests,
            untestable,
            nonTests: nonTests ?? [],
            gateChanges: gateChanges ?? [],
            settingChanges: settingNames,
            earlierRefs,
            changedFiles: changedFiles ?? [],
            writtenFiles: writtenFiles ?? [],
            headMoved,
            offHistory,
            unrecordedSubmodules: submodules?.unrecorded ?? [],
            notCheckedOut: submodules?.notCheckedOut ?? [],
            swap,
            off,
            why: whyOf(failed) ?? null,
          });
    // They are kept as the test command left them: a later gate command can change them before the swap check. Not in a
    // round that is red already, nor after a step that stops the run: no swap check reads them.
    const ranTests =
      step.kind === "entry"
        ? state.testFirst.command === null && after.testFirst.command !== null
        : step.kind === "gate" && state.gateIndex === state.testFirst.command;
    const green = [...state.round, { exitCode, timedOut }].every((one) => one.exitCode === 0 && !one.timedOut);
    const keptJunit = ranTests && green && after.stop === null ? keepReports(ports, state) : null;
    const settled: RunState =
      typeof keptJunit === "string"
        ? { ...stopRun(state, "report-error", `${stepName(step)}: ${keptJunit}`), testFirst: after.testFirst }
        : after;
    // What a step may have left would run beside the next one, and beside the delivery. After an agent turn that did not
    // stop the run otherwise, how the run goes on is kept with the stop: a resume does, once none of it runs any more.
    const beside: RunState =
      left === null || settled.stop !== null
        ? // The stop of a turn that could not be committed says why in its step already.
          { ...settled, stop: settled.stop === null ? null : withLeft(settled.stop, left, notCommitted === null) }
        : {
            ...settled,
            phase: "stopped",
            stop: { ...withLeft(stopReason("agent-failed", stepName(step)), left), goesOn: settled.phase },
          };
    const look =
      beside.stop?.stop === "green" && workTree !== null ? await deliverable(ports, state, step, workTree) : null;
    if (look !== null && "commit" in look) seen = look.commit;
    mayStillRun = left !== null;
    // The digest of the base round's coverage report the check at entry kept: later checks hold the kept file to it.
    const kept = typeof result.keptCoverage === "string" ? { baseCoverage: result.keptCoverage } : {};
    // How the swap check ended is kept: a resume that looks again does not run it again.
    const ended =
      look !== null && "stop" in look
        ? { ...stopRun(state, "git-error", look.stop, look.why), swap: beside.swap }
        : beside;
    state = {
      ...ended,
      ...kept,
      ...(keptJunit === null || typeof keptJunit === "string" ? {} : { keptJunit }),
      ...(widened === "unreadable" ? {} : { watch: widened }),
      gitSettingChanges: settingChanges === "unreadable" ? null : settingChanges.map(({ says }) => says),
      refChanges: refChanges === "unreadable" ? [] : refChanges.map(({ says }) => says),
      inFlight: null,
      steps: [...state.steps, record],
    };
    // Kept first: `status` says from here on that the next `run` is refused, also when this driver ends now.
    if (state.stop !== null && refChanges !== "unreadable" && refChanges.length > 0)
      await ports.settingsLeft.open(state.id, refChanges);
    ports.store.write(state);
    ports.store.appendLog(state.id, record);
    // No mark while what may be a person's file has not been set aside yet: a driver killed before the next round would
    // otherwise leave a mark newer than that file, and the next resume would remove it.
    if (!othersFiles) ports.markIdle({ root: state.root });
  }
  // Compared there once more, whatever the steps said: one that did not start by its exit code was compared with nothing.
  if (state.gitSettings !== null) {
    const { hiding, moved, now } = await readRefsLeft(ports, state);
    // Also when none did, where a run that went on after a question had noted one.
    if (moved.length + state.refsMoved.length > 0) {
      state = { ...state, refsMoved: [...moved] };
      ports.store.write(state);
    }
    const asFound = await ports.settingsLeft.close(state.id, mayStillRun, hiding);
    // A hook or a program that a setting names can move a ref when the person's own git starts it, so no later move of one
    // counts as theirs then.
    await ports.foundRefs.close(state.id, asFound ? now : null);
  }
  const done = state.stop?.stop === "green" ? squashTo(seen, state, ports) : state;
  if (!othersFiles) ports.markIdle({ root: state.root });
  return done;
}

/** Keeps for the next `run` what `state`, a run that has its records, found of the hooks, the git settings and the refs. */
async function keepsForNext(state: RunState, ports: Pick<Ports, "settingsLeft" | "foundRefs">): Promise<void> {
  await ports.settingsLeft.open(state.id);
  const { id, refsBeforeTurns: before, refsEarlier: earlier } = state;
  if (before !== null) await ports.foundRefs.open(id, { before, earlier });
}

/**
 * What the run compares with its base from the entry's setup command on, `step`, which left the tree id `tree`, or
 * "unreadable" when the port could not say: why is written to the output.
 */
function readWatchAfterSetup(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  tree: string,
  objects: string,
): GateWatch | "unreadable" {
  try {
    const { root, base, watch } = state;
    return ports.watchAfterSetup({ root, base, tree, setup: step.command, watch, objects });
  } catch (error) {
    failed.push(cannot(ports, step, () => "cannot tell what the setup command reaches in the submodules", error));
    return "unreadable";
  }
}

/**
 * What the work tree, whose tree id is `tree`, changed of the gate's definition from the base after `step`, or
 * "unreadable" when the port could not say: why is written to the output.
 */
function readGateChanges(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  tree: string,
  objects: string,
): string[] | "unreadable" {
  try {
    const { root, base, watch, ignoredGateFiles: ignored, conversions } = state;
    const roundFollows = step.kind === "build" || step.kind === "fix";
    return [...ports.gateChanges({ root, base, tree, watch, ignored, roundFollows, conversions, objects })];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot compare the gate with the base after ${at}`, error));
    return "unreadable";
  }
}

/** The paths recordedOtherwise names at most: the rest are counted. */
const RECORDED_NAMED_AT_MOST = 10;

/** Why a round cannot start when git would record `paths` of the work tree otherwise than the turn's commit holds them. */
function recordedOtherwise(paths: readonly string[]): string {
  const named = paths.slice(0, RECORDED_NAMED_AT_MOST).map((path) => JSON.stringify(path));
  const more = paths.length - named.length;
  const list = more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
  const them = paths.length === 1 ? "it" : "them";
  return (
    `git would record ${list} otherwise than the commit holds ${them} once checked out: something besides git's ` +
    `checkout added, removed or changed ${them}, such as a program from git's global or system configuration or one ` +
    "left running"
  );
}

/**
 * Leaves in the work tree the commit of the turn before `step` and nothing else, and returns the id of the tree it then
 * holds. The gate files git ignores stay: the comparison after that turn held each of them against the record taken before
 * the first turn. So do the submodules the run moved or added, which that turn had to check out (E18): the gate runs on
 * them too. With `setAside`, what goes is moved and not removed, and the output says where. The tree git would then
 * record must be the commit's, submodules' own files aside: a file added, removed or changed after the checkout read
 * every file back is not the commit's (CORE-1345). Null when the port could not, or the tree is another: why is written
 * to the output. The commit is checked out from `objects`, the copy `copyRoundObjects` made.
 */
async function leaveCommitAlone(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  setAside: boolean,
  objects: string,
): Promise<string | null> {
  try {
    const keep = keptByRound(state);
    const before = committedTree(treeBeforeTurns(state));
    const aside = ports.checkOutAlone({
      root: state.root,
      keep,
      before,
      setAside,
      objects,
      conversions: state.conversions,
    });
    if (aside !== null) {
      ports.output(`pharn-loop: what the work tree held beside the commit may be yours, and is now in ${aside}\n`);
    }
    const tree = ports.tree(state.root, state.conversions);
    const commit = state.steps.at(-1)?.commit ?? ports.head(state.root);
    // Not from `objects`, which does not hold a tree that is not the commit's: from a copy of the trees alone. The two ids
    // alone do not say it: git keeps a tree an older git wrote, such as one with a mode of `040000`, under its id until a
    // file there is staged again, and then writes the same files under another.
    const trees = await ports.copyTrees({ commits: [commit], trees: [committedTree(tree)] });
    try {
      const lacks = lackedBy(trees, "that the driver compares, and a run fetches nothing");
      if (lacks !== null) throw new Error(lacks);
      const other = ports.changedFiles({
        root: state.root,
        from: commit,
        to: committedTree(tree),
        objects: trees.objects,
      });
      if (other.length > 0) throw new Error(recordedOtherwise(other));
    } finally {
      trees.remove();
    }
    return tree;
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot leave the commit alone in the work tree before ${at}`, error));
    return null;
  }
}

/** The files git ignores that a round's start leaves in the work tree: the gate files that were there before the turns. */
const keptByRound = (state: Pick<RunState, "ignoredGateFiles">): string[] => Object.keys(state.ignoredGateFiles ?? {});

/** The most ids of objects, or files git shows otherwise, that a stop names; past it, one more entry counts the rest. */
const MAX_NAMED_OBJECTS = 20;

/** `ids`, or files, as a stop names them: the first MAX_NAMED_OBJECTS, then how many more. */
function namedObjects(ids: readonly string[]): string {
  const named = ids.slice(0, MAX_NAMED_OBJECTS);
  if (ids.length > MAX_NAMED_OBJECTS) named.push(`and ${ids.length - MAX_NAMED_OBJECTS} more`);
  return named.join(", ");
}

/** Why the driver cannot go on at a step: the step its stop names, and in one line what the port said, when it failed. */
interface Unmet {
  stop: string;
  why?: string;
}

/**
 * A copy of the objects of the commit the round before `step` starts from, the last step's, and of the tree before the
 * first turn, that git wrote from their content, or the step a stop names when there is none: the ids of the objects
 * whose content is not their id's, else those the repository does not hold, which a round does not fetch, or the step
 * alone when the copy could not be made, with why, which is written to the output too.
 */
async function copyRoundObjects(ports: Ports, state: RunState, step: Step): Promise<ObjectCopy | Unmet> {
  const commit = state.steps.at(-1)?.commit ?? state.base;
  let copy: ObjectCopy;
  try {
    // And the tree before the first turn, whose `.gitattributes` the checkout's read-back reads for the files Git LFS
    // keeps: every file is read back against the copy.
    copy = await ports.copyObjects({ commits: [commit], trees: [committedTree(treeBeforeTurns(state))] });
  } catch (error) {
    const why = cannot(ports, step, (at) => `cannot copy the objects of the turn's commit before ${at}`, error);
    return { stop: stepName(step), why };
  }
  return wholeCopy(copy, step, "that the round reads, and a round fetches nothing");
}

/** `copy`, or, once it is removed, the stop that names the objects it lacks: those the repository lacks are `needed`. */
function wholeCopy(copy: ObjectCopy, step: Step, needed: string): ObjectCopy | Unmet {
  const lacks = lackedBy(copy, needed);
  if (lacks === null) return copy;
  copy.remove();
  return { stop: `${stepName(step)}: ${lacks}` };
}

/** The objects `copy` lacks, as a stop names them, those the repository lacks as `needed`; null when it lacks none. */
export function lackedBy(
  { mismatched, missing }: Pick<ObjectCopy, "mismatched" | "missing">,
  needed: string,
): string | null {
  if (mismatched.length > 0) return `git's objects ${namedObjects(mismatched)} do not hold what their ids name`;
  if (missing.length > 0) return `the repository does not hold git's objects ${namedObjects(missing)} ${needed}`;
  return null;
}

/**
 * A copy of the commits and the trees, without their files, that the driver compares after `step`, that git wrote from
 * their content: the base, the commit and the tree `step` left, and `from`, the tree it started from, null when nothing
 * is compared with that. Or the step a stop names when there is none, as `copyRoundObjects` says it.
 */
async function copyTrees(
  ports: Pick<Ports, "copyTrees" | "output">,
  state: RunState,
  step: Step,
  { commit, tree }: { commit: string; tree: string },
  from: string | null,
  ...more: string[]
): Promise<ObjectCopy | Unmet> {
  const trees = [...new Set([tree, ...(from === null ? [] : [from])].map(committedTree))];
  const commits = [...new Set([state.base, commit, ...more])];
  let copy: ObjectCopy;
  try {
    copy = await ports.copyTrees({ commits, trees });
  } catch (error) {
    const why = cannot(ports, step, (at) => `cannot copy the trees to compare after ${at}`, error);
    return { stop: stepName(step), why };
  }
  return wholeCopy(copy, step, "that the driver compares, and a run fetches nothing");
}

/**
 * Makes the commit a run is to deliver once its last check, `step`, passed on the commit `tip`, and looks at it before
 * anything but a ref of the run's leads to it. Gives that commit, null when the branch is not where it can be squashed, or
 * why the run is not green after all, as its stop names it: the run then keeps its iterations on its branch.
 */
async function deliverable(
  ports: Pick<Ports, "otherGitDir" | "squashCommit" | "copyTrees" | "readAsShown" | "output">,
  state: RunState,
  step: Step,
  { commit: tip, tree }: { commit: string; tree: string },
): Promise<{ commit: string | null } | Unmet> {
  const made = makeSquash(ports, state, step, tip);
  if ("stop" in made) return made;
  return (await lookAt(ports, state, step, { tip, commit: made.commit ?? tip, tree })) ?? made;
}

/**
 * Makes the squash commit of `tip`, under the run's `candidateRef`: the one write before the look, which itself writes
 * nothing. Null when the branch is at neither `tip` nor its squash. Not made where git takes another git directory for the
 * repository's, since git would write it there. When it cannot be made, why is written to the output.
 */
function makeSquash(
  ports: Pick<Ports, "otherGitDir" | "squashCommit" | "output">,
  state: RunState,
  step: Step,
  tip: string,
): { commit: string | null } | Unmet {
  try {
    const other = ports.otherGitDir();
    if (other !== null) {
      const where = `another git directory, ${JSON.stringify(other)}, which a file commondir names`;
      return { stop: `${stepName(step)}: git in this repository reads ${where}` };
    }
    return { commit: ports.squashCommit(squashRequest(state, tip)) };
  } catch (error) {
    ports.output(`pharn-loop: cannot make the squash of run ${state.id} after ${stepName(step)}: ${message(error)}\n`);
    return { stop: stepName(step), why: `the squash cannot be made: ${oneLine(error)}` };
  }
}

/**
 * Looks at what git in the repository shows a person of `commit`, which the run is to deliver, on the base with the tree of
 * `tip` (CORE-1534). Why the run is not green after all, as its stop names it, when git there shows other code than the
 * commit holds, or can find a false copy of an object it delivers; null when it does not. When that cannot be read, why is
 * written to the output. It changes nothing in the repository.
 */
async function lookAt(
  ports: Pick<Ports, "copyTrees" | "readAsShown" | "output">,
  state: RunState,
  step: Step,
  { tip, commit, tree }: { tip: string; commit: string; tree: string },
): Promise<Unmet | null> {
  const copy = await copyTrees(ports, state, step, { commit, tree }, null, tip);
  if ("stop" in copy) return copy;
  const { branch, base } = state;
  try {
    const replaced = state.replacedBeforeTurns ?? {};
    const shown = await ports.readAsShown({ branch, base, tip, commit, objects: copy.objects, replaced });
    const why = shownOtherwise(shown, state);
    return why === null ? null : { stop: `${stepName(step)}: ${why}` };
  } catch (error) {
    ports.output(
      `pharn-loop: cannot read what git shows of the run's commit after ${stepName(step)}: ${message(error)}\n`,
    );
    return { stop: stepName(step), why: `what git shows of the run's commit cannot be read: ${oneLine(error)}` };
  } finally {
    copy.remove();
  }
}

/** What a stop says of `shown`, or null when git shows a person what the run's commit holds. */
export function shownOtherwise(
  { mismatched, replaced, parents, name, taken, files }: Shown,
  { branch, base }: Pick<RunState, "branch" | "base">,
): string | null {
  if (mismatched.length > 0) return lackedBy({ mismatched, missing: [] }, "");
  if (replaced.length > 0) {
    const named = replaced.map(({ id, path }) =>
      path === null
        ? `${id === base ? "the base" : "the run's"} commit ${id}`
        : `${JSON.stringify(path === "" ? "/" : path)} (${id})`,
    );
    return `replace refs in this repository show something else in the place of ${namedObjects(named)}`;
  }
  if (parents !== null) {
    return `git in this repository gives the run's commit ${parents === "" ? "no parent" : `the parents ${parents}`}, not the base`;
  }
  if (name !== null) {
    return `git in this repository takes the name ${JSON.stringify(branch)} for the commit ${name}, not for the run's branch`;
  }
  if (taken.length > 0) {
    return `refs in this repository have a name that git takes for the id of the run's commit: ${namedObjects(taken)}`;
  }
  if (files.length === 0) return null;
  const named = namedObjects(files.map((path) => JSON.stringify(path)));
  return `git in this repository does not show what the run's commit holds: ${named}`;
}

/**
 * The files git does not ignore that `step`, a gate command or a later setup command, changed in the work tree, whose
 * tree id is now `tree`, or "unreadable" when the port could not say: why is written to the output. They are compared with
 * `from`, the tree of the commit the driver left alone there before the step, else the tree the previous
 * step left, the base's before any step, also when the driver removed the reports before the command: a tree that then
 * holds a report is one whose commit holds it, or that the setup command left it in, and the tests may load code from
 * there that the command wrote, so the report is named whether the command wrote it again with other bytes or left it
 * removed (CORE-1279); with the same bytes, `writtenFiles` names it. A report git ignores is in neither tree.
 */
function readChangedFiles(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  from: string | null,
  tree: string,
  objects: string,
): string[] | "unreadable" {
  try {
    if (from === null) throw new Error("the step before it recorded no tree");
    return [...ports.changedFiles({ root: state.root, from, to: tree, objects })];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot compare the work tree with the one ${at} started from`, error));
    return "unreadable";
  }
}

/**
 * The files the index marks skip-worktree that the work tree does not hold after `step`, a later setup command, or
 * "unreadable" when the port could not say: why is written to the output.
 */
function readLeftOutFiles(ports: Ports, failed: string[], state: RunState, step: Step): string[] | "unreadable" {
  try {
    return [...ports.leftOutFiles({ root: state.root })];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the files the work tree leaves out after ${at}`, error));
    return "unreadable";
  }
}

/** `changed` with each of `leftOut` it does not name, in the order of their bytes; `changed` itself when there is none. */
function withLeftOut(changed: string[], leftOut: readonly string[]): string[] {
  const named = new Set(changed);
  const more = leftOut.filter((path) => !named.has(path));
  if (more.length === 0) return changed;
  return [...changed, ...more].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * The stat of the files of the work tree before gate command `step`, or "unreadable" when the port could not take it:
 * why is written to the output. With `taken`, the stats taken before the reports were removed, only the directories'
 * times are taken again.
 */
function readFileStats(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  taken?: FileStats,
): FileStats | "unreadable" {
  try {
    return ports.fileStats(taken === undefined ? { root: state.root } : { root: state.root, taken });
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the files the work tree held before ${at}`, error));
    return "unreadable";
  }
}

/**
 * The files gate command `step` wrote since `before` was taken, other than those `changedFiles` already names, and the
 * directories it moved away and back, or "unreadable" when the port could not say: why is written to the output.
 */
function readWrittenFiles(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  before: FileStats,
  changedFiles: readonly string[],
): string[] | "unreadable" {
  try {
    return [...ports.writtenFiles({ root: state.root, before, named: changedFiles })];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot tell which files ${at} wrote`, error));
    return "unreadable";
  }
}

/**
 * The files the test turn's commit changed from the tree the step before it left that are not tests, or
 * "unreadable" when the port could not say: why is written to the output. The setup command may leave files in the work
 * tree that git does not ignore, such as a build output: the turn's commit holds them, and they are not the turn's
 * change. An entry command that leaves one blocks the run before the turn (E17). A submodule the turn added or emptied,
 * so that it is not checked out, or in which it left other files out (CORE-1376), is named too, as the port names one
 * whose files changed: with a `/`.
 */
function readNonTests(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  { commit, tree }: { commit: string; tree: string },
  objects: string,
): string[] | "unreadable" {
  const from = state.steps.at(-1)?.tree ?? state.baseTree;
  try {
    const files = ports.nonTestFiles({ root: state.root, base: state.base, from, to: tree, commit, objects });
    const emptied = readNotCheckedOut(ports, state, commit, objects, true).map((path) => `${path}/`);
    return [...new Set([...files, ...emptied])];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot list the files ${at} changed`, error));
    return "unreadable";
  }
}

/**
 * The tree of the work tree with the coverage and JUnit reports left out, before `step` removes them, or null when git
 * cannot read it: why is written to the output.
 */
function readReportTree(ports: Ports, failed: string[], state: RunState, step: Step): string | null {
  try {
    return ports.treeWithout(state.root, [state.coverage, ...state.junit], state.conversions);
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the work tree without its reports before ${at}`, error));
    return null;
  }
}

/**
 * Removes the coverage report, then each JUnit report, before the first command of a round or the test command, or says
 * which one cannot be removed and why. The reports after it are left as they are.
 */
function clearReports(ports: Ports, state: RunState): string | null {
  const cwd = state.root;
  const reports: (readonly [string, () => void])[] = [
    [
      `the coverage report ${JSON.stringify(state.coverage)}`,
      () => ports.check.clear({ cwd, coverage: state.coverage }),
    ],
    ...state.junit.map(
      (path) => [`the JUnit report ${JSON.stringify(path)}`, () => ports.tests.clear({ cwd, junit: [path] })] as const,
    ),
  ];
  for (const [report, clear] of reports) {
    try {
      clear();
    } catch (error) {
      return `${report} cannot be removed: ${errorCode(error) ?? message(error)}`;
    }
  }
  return null;
}

/**
 * Keeps the JUnit reports for the swap check: the digest of each, or null for one that could not be kept at entry, which
 * the run then never keeps; or which report stops the run, and why. With no digests in the state, at entry and in a run
 * an earlier version drove past it, no report is expected, and only a copy that cannot be written stops the run.
 */
function keepReports(ports: Ports, state: RunState): (string | null)[] | string {
  const digests: (string | null)[] = [];
  let bytes = 0;
  for (const [index, path] of state.junit.entries()) {
    const due = state.keptJunit?.[index];
    if (due === null) {
      digests.push(null);
      continue;
    }
    const named = `the JUnit report ${JSON.stringify(path)} cannot be kept`;
    try {
      const to = ports.store.junitPath(state.id, index);
      const kept = ports.tests.keep({ cwd: state.root, path, to, bytes });
      if ("not" in kept) {
        if (due !== undefined) return `${named}: ${kept.not}`;
        digests.push(null);
      } else {
        digests.push(kept.digest);
        bytes = kept.bytes;
      }
    } catch (error) {
      return `${named}: its copy cannot be written: ${errorCode(error) ?? message(error)}`;
    }
  }
  return digests;
}

/**
 * The error's system error code, such as `EACCES`, or null when it has none. A stop names a system error by its code,
 * not its message: the message holds a path, which an agent turn can choose, as by a directory whose name reads as an
 * instruction, and status prints the stop for the outer agent to relay. Node's own codes have a `_`, such as
 * `ERR_FS_CP_EINVAL`, and their messages hold a path too. Read character by character: the core matches no text with a
 * pattern.
 */
function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || code.length < 2 || code[0] !== "E") return null;
  for (const char of code) {
    const upper = char >= "A" && char <= "Z";
    const digit = char >= "0" && char <= "9";
    if (!upper && !digit && char !== "_") return null;
  }
  return code;
}

/** The ignored gate files of the work tree before `step`, or null when they cannot be read: why is written out. */
function readIgnoredGateFiles(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
): Record<string, string> | null {
  try {
    return ports.ignoredGateFiles({ root: state.root, watch: state.watch });
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the ignored gate files before ${at}`, error));
    return null;
  }
}

/**
 * The repository's hooks and git settings just before the run's first agent turn, or those of its submodules just before the
 * first gate command of a round, `step`; null when they cannot be read: why is written to the output.
 */
async function readGitSettings(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  of: "repository" | "submodules",
): Promise<Record<string, GitSetting> | null> {
  try {
    return await ports.gitSettings({ root: state.root, of, keep: keptByRound(state) });
  } catch (error) {
    failed.push(
      cannot(
        ports,
        step,
        (at) => `cannot read the ${of === "repository" ? "repository's" : "submodules'"} git settings before ${at}`,
        error,
      ),
    );
    return null;
  }
}

/**
 * The objects of the base that replace refs stand in for before `step`, the run's first agent turn, or null when they cannot
 * be read: why is written to the output. Named there, since the run works on what the commits record. They count as the
 * person's: one that a turn of an earlier run left cannot be told from them.
 */
async function readReplaced(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
): Promise<Record<string, string> | null> {
  try {
    const replaced = await ports.replacedObjects({ base: state.base });
    const ids = Object.keys(replaced);
    if (ids.length > 0) {
      ports.output(
        `pharn-loop: replace refs stand in for ${namedObjects(ids)} of the base, yours or left by a turn of an earlier ` +
          "run: git here shows something else, and the run works on what the commits record\n",
      );
    }
    return replaced;
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the replace refs before ${at}`, error));
    return null;
  }
}

/** Where the refs lead just before `step`, the run's first agent turn, or null when git cannot say: why is written to the output. */
async function readRefs(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
): Promise<Record<string, string> | null> {
  try {
    return await ports.refs({ root: state.root });
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the refs before ${at}`, error));
    return null;
  }
}

/**
 * The refs that after `step` hide part of the run's change, whose last commit is `commit`, from a gate command that compares
 * with them: none before the record. "unreadable" when git cannot say: why is written to the output.
 */
async function readHidingRefs(
  ports: Ports,
  failed: string[],
  { root, base, refsBeforeTurns: before, refsEarlier: earlier }: RunState,
  step: Step,
  commit: string,
): Promise<readonly LeftRef[] | "unreadable"> {
  if (before === null) return [];
  try {
    return await ports.hidingRefs({ root, before, earlier, base, commit });
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the refs after ${at}`, error));
    return "unreadable";
  }
}

/**
 * What the refs are once the run has ended, against its record: those that hide part of its change, which the next `run`
 * asks about, and what the summary says of each that moved. When git cannot say, the summary says that, and the next `run`
 * asks too: a gate command can break packed-refs beside the ref it moved, and a turn can make so many tags that the reading
 * reaches its limit.
 */
async function readRefsLeft(
  ports: Pick<Ports, "refsLeft">,
  { root, base, refsBeforeTurns: before, refsEarlier: earlier, steps }: RunState,
): Promise<{
  hiding: readonly LeftRef[] | "unreadable";
  moved: readonly string[];
  now: Record<string, string> | null;
}> {
  if (before === null) return { hiding: [], moved: [], now: null };
  try {
    return await ports.refsLeft({ root, before, earlier, base, commit: steps.at(-1)?.commit ?? base });
  } catch (error) {
    return { hiding: "unreadable", moved: [`(the refs cannot be read: ${oneLine(error)})`], now: null };
  }
}

/**
 * What of the repository's hooks and git settings is not as the run recorded it after `step`, and after a gate command what
 * of its submodules': nothing before that record. `leaves` is as `gitSettingChanges` takes it. "unreadable" when the port
 * could not say: why is written to the output.
 */
async function readSettingChanges(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  leaves: "nothing" | "hooks",
): Promise<readonly { name: string; says: string }[] | "unreadable"> {
  const { root, gitSettings, submoduleSettings } = state;
  const keep = keptByRound(state);
  if (gitSettings === null) return [];
  try {
    const changes = await ports.gitSettingChanges({ root, of: "repository", keep, before: gitSettings, leaves });
    if ((step.kind !== "gate" && step.kind !== "swap") || submoduleSettings === null) return changes;
    const before = submoduleSettings.settings;
    return [...changes, ...(await ports.gitSettingChanges({ root, of: "submodules", keep, before, leaves }))];
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the repository's git settings after ${at}`, error));
    return "unreadable";
  }
}

/**
 * The submodules that hold files the work tree's commit would not record, those that hold a file otherwise than their
 * recorded commit does, and those that are not checked out, just before the run's first agent turn, or null when they
 * cannot be read: why is written out. They are read against the tree
 * that commit would hold (`treeBeforeTurns`), so a submodule the setup command moved to another commit is read against
 * that commit, as the first turn's commit records it.
 */
function readSubmodulesBeforeTurns(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
): Pick<RunState, "submodulesBeforeTurns" | "alteredSubmodulesBeforeTurns" | "notCheckedOutBeforeTurns"> | null {
  const { root } = state;
  const treeish = committedTree(treeBeforeTurns(state));
  try {
    return {
      submodulesBeforeTurns: ports.unrecordedSubmodules({ root, treeish, conversions: state.conversions }),
      alteredSubmodulesBeforeTurns: ports.alteredSubmodules({ root, treeish }),
      notCheckedOutBeforeTurns: ports.notCheckedOut({ root, treeish, before: {} }),
    };
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the submodules before ${at}`, error));
    return null;
  }
}

/**
 * The submodules `commit`, a turn's commit, records that are not checked out, and were checked out, not there or recorded
 * at another commit just before the run's first agent turn. With `leftOut`, one whose index leaves a file off the disk
 * counts as not checked out, and so does one that was sparse then and now leaves out other files, or is not checked out
 * at all, and one that was not checked out then and now leaves files out (CORE-1376). Without it only the recorded commit
 * counts there: what a build or fix turn left out for itself is gone once the next round has the setup command check the
 * submodule out again. After the test turn it is not: the tests run in the work tree as that turn left it. Throws when the
 * port does.
 */
function readNotCheckedOut(ports: Ports, state: RunState, commit: string, objects: string, leftOut = false): string[] {
  const before = state.notCheckedOutBeforeTurns ?? {};
  const now = ports.notCheckedOut({ root: state.root, treeish: commit, before, leftOut, objects });
  return leftOut ? newlyUnrecorded(before, now) : newlyUnrecorded(recordedCommits(before), recordedCommits(now));
}

/** `ids`, an answer of the `notCheckedOut` port, with the recorded commit of each submodule alone. */
function recordedCommits(ids: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(ids).map(([path, id]) => [path, id.split(" ", 1)[0] ?? id]));
}

/**
 * The submodules whose directory holds other files than `commit`, the turn's commit, records for them, and other than
 * they held just before the run's first agent turn, and those it records that are not checked out (`readNotCheckedOut`),
 * but the ones the first list names; or "unreadable" when a port could not say: why is written out. For `step` a later
 * setup command, the first list is of the submodules that hold a file otherwise than their recorded commit does, but the
 * ones the second names.
 */
function readUnrecorded(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
  commit: string,
  objects: string,
): { unrecorded: string[]; notCheckedOut: string[] } | "unreadable" {
  try {
    // The setup command may add what files it likes in a submodule, as at entry. A file of the recorded commit it leaves
    // off the disk makes the submodule count as not checked out (CORE-1342), and one it writes otherwise than that commit
    // holds it, and than before the first turn, is not what the squash delivers (CORE-1368).
    if (step.kind === "setup") {
      const notCheckedOut = readNotCheckedOut(ports, state, commit, objects, true);
      const altered = ports.alteredSubmodules({ root: state.root, treeish: commit, objects });
      const unrecorded = newlyUnrecorded(state.alteredSubmodulesBeforeTurns, altered);
      const missing = new Set(notCheckedOut);
      return { unrecorded: unrecorded.filter((path) => !missing.has(path)), notCheckedOut };
    }
    const unrecorded = newlyUnrecorded(
      state.submodulesBeforeTurns,
      ports.unrecordedSubmodules({ root: state.root, treeish: commit, conversions: state.conversions, objects }),
    );
    const named = new Set(unrecorded);
    const absent = readNotCheckedOut(ports, state, commit, objects);
    return { unrecorded, notCheckedOut: absent.filter((path) => !named.has(path)) };
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot compare the submodules with the commit of ${at}`, error));
    return "unreadable";
  }
}

/**
 * `from`, the commit the step before `step` left, when `commit`, the turn's, does not descend from it; null when it does;
 * "unreadable" when the port could not say: why is written to the output.
 */
function readOffHistory(
  ports: Ports,
  failed: string[],
  step: Step,
  from: string,
  commit: string,
): string | null | "unreadable" {
  try {
    return ports.descends({ ancestor: from, commit }) ? null : from;
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot tell whether the commit of ${at} descends from ${from}`, error));
    return "unreadable";
  }
}

/**
 * Commits the work tree after an agent turn, before which git cleaned files with `programs`. Gives null, or, when the
 * commit failed, the line of the error that a stop shows (oneLine). The whole error goes to the output.
 */
async function commitTurn(
  ports: Ports,
  state: RunState,
  step: Step,
  programs: ReadonlyMap<string, string>,
  unlisted: ReadonlySet<string>,
  ledTo: readonly string[],
): Promise<{ why: string; left?: LeftRunning } | null> {
  try {
    await ports.commit(
      state.root,
      state.branch,
      `pharn-loop: iteration ${step.iteration} (${step.kind})\n\nPharn-Loop-Run: ${state.id}\n`,
      state.conversions,
      state.steps.at(-1)?.commit ?? state.base,
      programs,
      unlisted,
      ledTo,
    );
    return null;
  } catch (error) {
    ports.output(`pharn-loop: cannot commit ${stepName(step)}: ${message(error)}\n`);
    // The port gives what still runs with the error, when that is why.
    const left = error instanceof Error && "left" in error ? (error.left as LeftRunning) : undefined;
    return { why: oneLine(error), ...(left !== undefined && { left }) };
  }
}

/**
 * True when the look after the run's last step stopped `state`: how its swap check ended is settled, which only the end of
 * a run that passed its last check does, and such a run ends in no other git-error. One that stopped git-error in the swap
 * check, or after a check that a further step was to follow, has not settled it.
 */
export function stoppedByLook({ stop, steps, swap }: RunState): boolean {
  return stop?.cause === "git-error" && swap !== null && steps.at(-1)?.tree != null;
}

/**
 * Delivers a run whose last check passed and that is not squashed: a green one, or one the look stopped, once a person put
 * right what it named, or when it could not read. Looks again first, and squashes the run only when git in the repository
 * shows the person what it delivers; else the run stops terminal (git-error). A run that stopped otherwise, or is squashed,
 * is returned as it is.
 */
export async function deliver(
  state: RunState,
  ports: Pick<Ports, "otherGitDir" | "squashCommit" | "squash" | "copyTrees" | "readAsShown" | "store" | "output">,
): Promise<RunState> {
  const last = state.steps.at(-1);
  if (state.squash !== null || (state.stop?.stop !== "green" && !stoppedByLook(state))) return state;
  if (last === undefined || last.commit === null || last.tree === null) return state;
  const look = await deliverable(ports, state, last, { commit: last.commit, tree: last.tree });
  const stopped = { ...state, stop: null };
  const next =
    "stop" in look
      ? stopRun(stopped, "git-error", look.stop, look.why)
      : stopRun(stopped, "gate-passed", `gate (iteration ${last.iteration})`);
  ports.store.write(next);
  return "stop" in look ? next : squashTo(look.commit, next, ports);
}

/** What the squash of `state`, whose last iteration is the commit `tip`, is made with. */
function squashRequest(state: RunState, tip: string): SquashRequest {
  return {
    branch: state.branch,
    worktree: state.root,
    base: state.base,
    tip,
    ref: iterationsRef(state.id),
    candidate: candidateRef(state.id),
    message: `pharn-loop: the change of run ${state.id}\n\nPharn-Loop-Run: ${state.id}\n`,
  };
}

/**
 * Moves the branch of the green run `state` to `commit`, which the look read, and records the squash. A squash that fails
 * leaves the run green and not squashed, and says why on the output: a resume looks and squashes again.
 */
function squashTo(commit: string | null, state: RunState, ports: Pick<Ports, "squash" | "store" | "output">): RunState {
  const tip = state.steps.at(-1)?.commit ?? null;
  try {
    if (tip === null) throw new Error("the run recorded no commit");
    ports.squash({ ...squashRequest(state, tip), commit });
  } catch (error) {
    ports.output(`pharn-loop: cannot squash the iterations of run ${state.id}: ${message(error)}\n`);
    return state;
  }
  // Outside the catch: a state that cannot be written stops the driver, as at every other write, and a resume records
  // the squash it finds.
  const squashed = { ...state, squash: commit };
  ports.store.write(squashed);
  return squashed;
}

/** The most characters of one error that a stop shows: the output holds all of it. */
const MAX_LINE_CHARS = 2_000;

/**
 * The one line of `error` that a stop shows, cut: the `cause` the port gives with it, else its code alone (errorCode),
 * else its first line.
 */
function oneLine(error: unknown): string {
  const cause = error instanceof Error && typeof error.cause === "string" ? error.cause : undefined;
  const line = cause ?? errorCode(error) ?? message(error).split("\n", 1)[0] ?? "";
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}

/**
 * Writes to the output `what` the driver could not read or compare at `step`, with the whole error, and gives it as the
 * `why` of a stop says it, which names the step itself: in one line, with that of the error (oneLine), shown and never
 * read (CORE-1659).
 */
function cannot(ports: Pick<Ports, "output">, step: Step, what: (at: string) => string, error: unknown): string {
  ports.output(`pharn-loop: ${what(stepName(step))}: ${message(error)}\n`);
  return `${what("this step")}: ${oneLine(error)}`;
}

/** The `why` of a stop for all that `failed` at its step, in the order it did; none for nothing. */
const whyOf = (failed: readonly string[]): string | undefined => (failed.length === 0 ? undefined : failed.join("; "));

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True when the work tree holds the HEAD and the tree the last recorded step left, or the base's before any step: the
 * agent turn that just ran changed nothing. False when they cannot be read.
 */
function leftAsWas(ports: Pick<Ports, "head" | "tree">, state: RunState): boolean {
  const now = readWorkTree(ports, state);
  const last = state.steps.at(-1);
  const recorded = last === undefined ? { commit: state.base, tree: state.baseTree } : last;
  return now !== null && now.commit === recorded.commit && now.tree === recorded.tree;
}

/** HEAD and the tree id of the work tree at `root`, or null when git cannot read them. */
function readWorkTree(ports: Pick<Ports, "head" | "tree">, state: RunState): { commit: string; tree: string } | null {
  try {
    return { commit: ports.head(state.root), tree: ports.tree(state.root, state.conversions) };
  } catch {
    return null;
  }
}

/** HEAD of the work tree, or null when git cannot read it. */
function readHead(ports: Pick<Ports, "head">, state: RunState): string | null {
  try {
    return ports.head(state.root);
  } catch {
    return null;
  }
}

/** HEAD and the tree id of the work tree after `step`, or null when git cannot read them: why is written to the output. */
function readWorkTreeAfter(
  ports: Ports,
  failed: string[],
  state: RunState,
  step: Step,
): { commit: string; tree: string } | null {
  try {
    return { commit: ports.head(state.root), tree: ports.tree(state.root, state.conversions) };
  } catch (error) {
    failed.push(cannot(ports, step, (at) => `cannot read the work tree after ${at}`, error));
    return null;
  }
}

/**
 * The record of a step whose driver was killed during it: no exit code and no duration are known. The transcript the
 * turn wrote before then is kept.
 */
function interruptedRecord(step: InFlight, commit: string | null, transcript: string | null): StepRecord {
  return {
    kind: step.kind,
    iteration: step.iteration,
    command: step.command,
    timeoutMs: step.timeoutMs,
    seq: step.seq,
    exitCode: null,
    spawnError: null,
    interrupted: true,
    durationMs: null,
    commit,
    tree: null,
    startedAt: step.startedAt,
    timedOut: false,
    usage: null,
    finalMessage: null,
    transcript,
    report: null,
    coverageMissing: false,
    coverageStale: false,
    noChange: false,
    output: null,
    fixes: null,
    needsPerson: null,
    warnings: null,
    questions: null,
    tests: null,
    untestable: false,
    nonTests: null,
    gateChanges: null,
    changedFiles: null,
    unrecordedSubmodules: null,
    notCheckedOut: null,
    writtenFiles: null,
    swap: null,
  };
}

/**
 * Appends the steps the state records and the log does not: a driver killed between its last two writes. An incomplete
 * last line, from a write that failed partway, is dropped first, so every line stays one record.
 */
function completeLog(state: RunState, ports: Ports): void {
  for (const step of state.steps.slice(ports.store.repairLog(state.id))) ports.store.appendLog(state.id, step);
}
