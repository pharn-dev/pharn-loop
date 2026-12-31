import { CHECK_TIMEOUT_MS, gateTimeoutMs, swapTimeoutsMs } from "./gate-timeout.js";
import {
  isAgentTurn,
  type PersonFix,
  type RoundEntry,
  type RunState,
  type Step,
  type StepKind,
  type StepRecord,
  type SwapNotStarted,
  type SwapSettled,
  type SwapSummary,
  type TestCounts,
  type TestFirstResult,
} from "./state.js";
import { type Cause, stopReason } from "./stops.js";

// The state machine. `next` is pure: it reads the state and how the step that just finished ended, and returns the
// next state. It never sees a process's output, so no transition can depend on text.
//
//   S1  setup                               0                      entry, command 1; gate, command 1 in a later round
//   S2  setup                               not 0, cannot-start    blocked-at-entry (setup-failed)
//   S3  setup                               0, and the work tree   blocked-at-entry (gate-changed-at-entry)
//                                           changes a watched
//                                           script, key or file
//   S4  setup of a later round              cannot be spawned      terminal (gate-error)
//   S5  setup of a later round              any other, and the     needs-person (gate-command-changed)
//                                           work tree changes a
//                                           watched script, key
//                                           or file
//   S6  setup of a later round              any other, and HEAD    needs-person (gate-changed-files)
//                                           moved
//   S7  setup of a later round              not 0, killed at its   fix, iteration + 1, or cap (iteration-cap) at
//                                           limit, or it changed   the cap: the gate does not run
//                                           a file git does not
//                                           ignore, or left one of
//                                           the commit off the disk,
//                                           or left a submodule not
//                                           checked out that was
//                                           before the first turn,
//                                           or one whose files are
//                                           not as its commit holds
//                                           them
//   E1  entry or gate, more commands left   any but cannot-start   same phase, next command (not after a kill
//                                                                  at entry: that ends the entry round)
//   E2  entry, round done                   all 0                  entry check, gate timeouts measured
//   E3  entry, round done                   any not 0              blocked-at-entry (base-red)
//   E3u entry, round done                   none red, any killed   blocked-at-entry (base-unmeasured)
//   E4  entry or gate                       cannot-start           terminal (gate-error)
//   E15 entry                               any other, and the     blocked-at-entry (gate-changed-at-entry)
//                                           work tree changes a
//                                           watched script, key
//                                           or file
//   E16 gate                                any other, and the     needs-person (gate-command-changed)
//                                           work tree changes a
//                                           watched script, key
//                                           or file
//   E17 entry, gate or test-run             any other, and the     blocked-at-entry (gate-changed-files-at-entry) at
//                                           command changed a file entry, else needs-person (gate-changed-files)
//                                           git does not ignore,
//                                           or wrote one (its stat
//                                           changed, even when its
//                                           bytes did not), moved
//                                           a directory of them
//                                           away and back, or
//                                           moved HEAD
//   E11 build or fix                        killed at time limit,  terminal (agent-timeout)
//                                           the run's second
//   E13 build                               0, asked questions     needs-person (task-unclear)
//                                           and changed no file
//   E19 test, build or fix                  0, or killed at time   terminal (git-error)
//                                           limit the run's first,
//                                           and its commit does
//                                           not descend from the
//                                           commit the step before
//                                           it left
//   E14 build or fix                        0, or killed at time   needs-person (gate-command-changed)
//                                           limit the run's first,
//                                           and the run's commits
//                                           change a watched
//                                           script, key or file
//   E18 build or fix                        0, or killed at time   fix, iteration + 1, or cap (iteration-cap) at
//                                           limit the run's first, the cap: the gate does not run
//                                           and a submodule holds
//                                           files the run's commits
//                                           do not record, which it
//                                           did not hold before the
//                                           first agent turn, or
//                                           one the turn moved,
//                                           added or emptied is not
//                                           checked out
//   E12 build or fix                        0, or killed at time   fix, iteration + 1, or cap (iteration-cap) at
//                                           limit the run's first, the cap: the gate does not run
//                                           and the run's commits
//                                           hold the base's tree
//   E11 build or fix                        killed at time limit,  setup, else gate, command 1
//                                           the run's first
//   E5  build or fix                        0                      setup, else gate, command 1
//   E6  build                               not 0, cannot-start    terminal (agent-failed)
//   E7  fix                                 not 0, cannot-start    terminal (agent-failed)
//   E8  gate, round done                    all 0                  check
//   E9  gate, round done                    red, iteration < cap   fix, iteration + 1
//   E10 gate, round done                    red, iteration = cap   cap (iteration-cap)
//   C0  entry check                         0, or 1 for no change  build, iteration 1, test-first off (T0)
//   T0  entry check, test-first on          0, or 1 for no change  test turn, iteration 0
//   T0n entry check, testFirst always       0, or 1 for no change  blocked-at-entry (no-test-command)
//                                           and no test command
//   T1  test turn                           0, replied untestable  build, iteration 1, test-first off
//                                           and changed no file
//   T2  test turn                           0, or killed the run's non-test-change (needs-person)
//                                           first, a file changed
//                                           that is not a test
//   T3  test turn                           0, or killed the run's tests-do-not-detect-change (needs-person):
//                                           first, no change       it wrote no test
//   T4  test turn                           0, or killed the run's test-run: the test command
//                                           first, tests only
//   R1  test-run                            not killed, a test red build, iteration 1, test-first red
//                                           by an assertion or
//                                           missing code
//   R2  test-run                            0, every test passed   tests-do-not-detect-change (needs-person)
//   R3  test-run                            any other              tests-not-red (needs-person)
//   C1t check, a red test turn              0                      check-tests: the check against its commit
//   C0r entry check                         1, other errors        blocked-at-entry (base-red)
//   C0m entry check                         no coverage report     blocked-at-entry (coverage-missing)
//   C1  check or check-tests                0                      the swap check (SW1), or green with it off (SW0)
//   SW0 C1, and no test command                                    green (gate-passed), swap off (no-test-command)
//   SW1 C1, and a test command                                     swap: the changed tests on the base
//   SW2 swap                                not started: not one   green (gate-passed), swap off (not-one-command,
//                                           command, or a changed  filtered-file)
//                                           file Git LFS or
//                                           git-crypt keeps
//   SW3 swap                                0, a validated report: green (gate-passed), swap checked
//                                           proof, no-proof or
//                                           not-applicable
//   SW4 swap                                0, a validated report: needs-person (tests-do-not-detect-change)
//                                           tests-do-not-detect-change
//   SW5 swap                                any other, killed,     terminal (check-error), with why
//                                           cannot be spawned
//   SW6 swap                                any but SW2 and one    needs-person (gate-command-changed)
//                                           not spawned, and the
//                                           work tree changes the
//                                           gate's definition
//   SW7 swap                                the same, and it       needs-person (gate-changed-files)
//                                           changed or wrote a
//                                           file, or moved HEAD
//   C2p check                               1, asks for a person   needs-person (review-requested, split-requested)
//   C2  check                               1, iteration < cap     fix, iteration + 1
//   C2  check                               1, iteration = cap     cap (iteration-cap)
//   C2m check                               no coverage report     as C2: red
//   C2s check                               report not for change  as C2: red
//   C3  check, entry check                  any other, killed      terminal (check-error)
//   A1  stopped (task-unclear), no answers  a person's answers     build, same iteration, the answers kept
//
// Test-first (T, R). The entry round looks for the test command: the first entry command after which a JUnit report the
// run names is there (`tests` in the outcome, from the tests port). After the entry check, `testFirst` decides: never
// is off; auto is on when the test command ran at least one test on the base, which the entry round passed, else off
// with why; always is on with a test command whatever it ran, and blocks the run at entry without one (T0, T0n). The
// test turn is an agent turn at iteration 0, before the build turn: E11, E6 and E14 hold for it as for the others. A
// test turn that replied, in a validated object, that the task has no behaviour to test and changed no file is not
// committed, and the build turn starts with test-first off (T1). Any other is committed, and every file it changed must
// be a test by the rules pharn-guard uses (T2): the `nonTestFiles` port names the others, and the driver only counts
// them. Then the driver runs the test command (R): at least one test must be red, by an assertion or because the code
// under test does not exist yet, as the tests port counted the runner's JUnit report. A test file that does not parse
// is not red. Every test green means the tests do not detect the change (R2); a red command with no red test, no
// report, or a time-out is not red (R3). The tests are not pinned: the build turn may edit them. A green check after a
// red test turn runs the check once more, against the test turn's commit (C1t): pharn-guard judges the run's commits
// against its base, where the test turn's files are new, so it sees a build turn that deletes, skips or loosens one of
// them only from that commit. Its result counts as the check's: green, red, a person, or an error.
//
// E11 is checked first, whatever the turn's exit code: the port says it killed the turn. The first turn of a run killed
// at its time limit goes to the gate, which judges what it left as it judges any other turn. The second, in a row or
// not, stops the run. E12 comes before the gate: a turn after which the run's commits hold no change from the base, or
// none from what they held before the first agent turn, left no change, and a run with no change is never green,
// whatever the gate and the check would say. The driver decides it from git, the tree it records once the turn is
// committed against the base's and against the one the run held just before its first agent turn, never from the
// check, whose tool may only warn about an empty change (CORE-804): what the setup command and the entry round wrote or
// checked out is not the agent's change, and a turn that undoes it leaves the base's tree. It compares the trees a
// commit holds, where a submodule is the commit it records: checking one out changes nothing there (CORE-1233). E13 comes before E12: a build turn that exited 0 and replied with questions instead of a change, and
// left the work tree as the last step did, asks a person about the task. The driver knows it from one validated field
// of the agent port and from git, never from the message; it does not commit that turn. A fix turn's questions are not
// read, nor those of a turn that changed a file. A1 is `withAnswers`: `answerRun` applies it to a run stopped on E13,
// once, and the build turn runs again with the answers in its prompt.
// E14 comes after E13, since a turn that asked committed nothing, and before E12 and the gate: a turn that changed how
// the gate runs, a package script a gate command calls, a package.json key of the gate's tools, a gate file, or one of the
// repository's hooks and git settings, is not judged by the gate it changed. A person decides. S3, S5, E15 and E16 hold
// every other step but the check to the same
// rule, after the work tree it leaves, so no later command reads a change: a command that rewrites a gate file in a
// round that would end green stops the run all the same. S3 and E15 run on the base, before any agent turn, so the
// project's own commands changed the gate: the run is blocked at entry. They come after S2 and E4, which say the
// command did not run as it should. The driver decides each from the list the `gateChanges` port returns for the
// work tree, read with git, and never from the entries' text: it only counts them.
// E17 comes after E4 and the gate's definition (E15, E16): a gate command judges the files the last agent turn
// committed, and a green run delivers that commit, so a command that changes a file git does not ignore would let a
// later command or the check judge code the branch does not hold, and the next agent turn would commit the change
// unseen. A coverage or JUnit report the run names counts like any other file: the gate writes it, so where a commit
// holds one, the tests may have loaded other bytes from that path than the commit holds (CORE-1279). git must ignore
// the reports: one it does not ignore blocks the run at entry when a gate command writes it there, and a JUnit report
// none writes there stops it after an agent turn. A command that moves HEAD, which a commit or a reset does without
// touching the work tree, changes the commit a green run delivers in the same way. The run stops right after that
// command, whatever its exit code, before any later command reads the change: a later command that puts the file back
// cannot hide it. A command that writes such a file and puts its bytes back before it exits counts as well: the tests
// may have loaded what it wrote in between, which the commit does not hold. So does one that moves a directory away and
// back: they may have loaded what stood in its place. On the base the project's own command did it: the run is blocked
// at entry. The driver decides from the list the `changedFiles` port returns for the tree the command started from and
// the one it left, read with git, from the list the `writtenFiles` port returns for the stat of the files taken just
// before the command, and only counts them, and from HEAD before and after the command.
// A round judges the commit the turn before it made, as the entry round judged the base: before its first step, the
// setup command or the first gate command when the run has none (`startsRound`), the driver leaves that commit alone in
// the work tree, with each submodule the run moved or added checked out at its commit, which E18 asks of the turn, so no file the commit does not hold reaches the gate: one git ignores that a turn or an earlier command
// wrote, such as a module under node_modules, a build output whose source is gone or a tool in node_modules/.bin, or one
// git never lists (CORE-1266). The setup command then runs again, as at entry. One that fails there passed on the base,
// so the run's change made it fail, such as a dependency added without its lockfile: the round is red and the next turn
// gets the end of its output (S7). So is one after which the work tree holds other files than the commit: the gate would
// judge those. So is one that no longer checks out a submodule it checked out at entry, as after a turn that edited a
// script it runs: the gate would run without it. So is one after which a checked-out submodule holds a file otherwise
// than its recorded commit does, as a filter or an attribute a turn set in that submodule's git directory writes it, but
// for what it held just before the first agent turn (CORE-1368). It has a time limit there, taken from its duration at entry as a gate command's is: it runs what the turn
// wrote, such as a package's install script.
// E18 comes after E14 and before E12 and the gate: a build or fix turn after which a submodule's directory holds other
// files than the turn's commit records for it is red without the gate, as an empty change is. The driver commits a turn
// with `git add --all`, which records a checked-out submodule only as the commit its HEAD points to, and sees no file in
// the directory of one that is not checked out; the gate runs on the work tree, which holds those files, and a green
// run delivers the commit. So an edit not committed inside a checked-out submodule, an untracked file it does not
// ignore, a commit inside it the turn's commit does not record, or any file in the directory of one that is not checked
// out, at any depth, would let the gate pass on code the squash does not hold (CORE-1262). The `unrecordedSubmodules`
// port names them, read with git, and the driver only counts those that held other files, or the same files against
// another recorded commit, than just before the run's first agent turn: what the setup command left in a submodule is
// not the agent's change, as for E12, but a commit the turn moved it to is, even one whose files are as setup left
// them, since the squash records that commit and the gate ran on the files. It is red, not a
// stop: the next turn can commit inside the submodule or undo the edit, and the cap bounds it. It comes before E12, so a
// turn whose only work is such an edit is told which submodule holds it, not that it changed nothing. The test turn is
// left to T2, which names every checked-out submodule whose files changed.
// E18 also takes a submodule the turn's commit records that is not checked out: the gate would pass without it, on a
// commit no gate command ran on, and the squash delivers it (CORE-1277). A turn leaves one when it moves the recorded
// commit of one nobody checked out, adds one, or empties one the setup command checked out. The `notCheckedOut` port
// names them, with the commit recorded for each, and after a later setup command with what a sparse one leaves out
// (CORE-1376), and the driver only counts those that were checked out just before the
// run's first agent turn, or not there, or recorded at another commit: what the setup command did not check out is not
// the agent's change. The turns in between do not count as a start: a fix turn that leaves what a red turn left would
// then be green. It is a fact of its own, with a line of its own, since the two ask for different things: files no
// commit holds have to be committed or removed, and a commit nothing ran on has to be checked out. One whose directory
// holds files is in the first line only, so no submodule is named twice. T2 names one that the test turn empties or
// adds, so that a test cannot be red for a missing submodule alone.
// E19 comes after E11, E6, E7 and E13 and before E14 and every rule after it: a committed test, build or fix turn whose
// commit does not descend from the commit the step before it left moved HEAD off the run's history, as a reset to an
// older commit, an amend or a rebase of an earlier turn's commit does. The judges do not need it: each compares the run
// from the merge base of its base and HEAD, which a commit before the base would move below it, hiding what the base
// commit added (CORE-1343), and the check port does not judge a HEAD that does not descend from the commit it compares
// the run with, the base or the test turn's commit, whatever moved it there, a turn or a `shallow` file a gate command
// wrote (C3). A move that keeps those in HEAD's history changes nothing they read: they compare trees from that merge
// base. What E19 alone holds is the run's record: every commit a step recorded stays in the history of the last one, so
// a green run keeps every commit a round judged under its iterations ref, as git records their parents; a `shallow`
// file a later turn or a gate command writes can still cut an earlier one off that history, which the checks still pass
// when a merge keeps both the step's commit and the base in it (not covered). Without it, a fix turn that resets to the
// base ends green, and the build turn's commit, which the first round judged red, is kept by no ref. It is a stop, not
// red: the next turn would build on the commit off the history, and the run could end green without that commit all the
// same. It also stops a turn that left the base or the test turn's commit at that turn, naming it, before any gate
// command runs on what the check would not judge. The driver asks git through the `descends` port, in the repository's
// own git directory, with each commit's parents as it records them and `shallow` read as it is, which can only make the
// answer no; it decides from its answer alone. A turn that commits on top of the step's commit, or merges another
// commit into it, descends from it.
// The turn that asked is not an iteration: the next build turn is iteration 1 again. One that asks again after the
// answers stops on E13 too, and the run takes no second round. A gate command killed at its time limit is unmeasured: it
// counts as red in its round, so a run never ends green on it, and on the base it blocks the run. At entry each gate
// command runs under the run's entry limit; E2 sets the limit of each one for the rest of the run from its duration
// there (gate-timeout.ts). The check runs only after a green round: it reads the coverage report the gate commands
// wrote, which a red round may not have written. Its tool answers 0 for pass, 1 for fail and 2 for an error of its own,
// so only 1 sends the run to a fix turn: an error of the check is not a red gate an agent could fix. Nor is a red check
// whose report asks for a review or a split of the change: C2p comes before the cap and before any fix turn, and
// decides from the one field the port sets, never from the report. The check also runs once at entry, on the base, at
// iteration 0: an error of its own that the base already has, or a coverage report the gate commands do not write,
// stops the run before any agent turn. A round that leaves no coverage report is never green: the report is removed
// before each round, the port says so without starting the tool, on the base it blocks the run, later it is red.
//
// The swap check (SW). After the last green check, the one against the test turn's commit when the test turn was red, the
// run's added or changed tests run on the base code: pharn-guard's swap check, in the mode where the loop's own gate
// already ran them on the head. It needs the test command, the one the entry round finds whatever testFirst says; without
// one the swap check is off and the run is green (SW0). The swap port says, without starting anything, when the test
// command is not one command that test files can be added to, or when the run changed a file that Git LFS or git-crypt
// keeps: off again, with the reason, green (SW2). Otherwise the port validates pharn-guard's report, and the driver
// decides from its result alone, a value of a closed list that pharn-guard defines:
// `tests-do-not-detect-change`, the tests ran on the base and all passed, stops the run for a person (SW4); `proof`,
// `no-proof` and `not-applicable` end it green, and the summary names them (SW3). The loop judges no test itself. A swap
// check that exits otherwise, is killed, or writes no report that validates is an error of the check (SW5), and the stop
// says which: the run is never green on a check that did not end. The step runs the tests the run wrote after every
// other judge has ended, and the run delivers the commit HEAD names after it: so what it left in the run's work tree is
// compared as a gate command's is, before its result counts (SW6, SW7). A result pharn-guard gives can be forged by a
// test written to fail on the base, so `proof` is shown and never a reason to pass.
//
// Three stops do not come from an exit code. When the driver cannot commit an agent turn, or HEAD or the work tree cannot
// be read after a step, the driver stops the run terminal (git-error), because no later step could be judged against it.
// So does a turn whose history git cannot read. E19 takes the same cause from a git fact the driver read, not from an
// error of git: after a turn that moved HEAD off the run's history, the run's commits are no longer the record of the
// steps judged before it. Its stop says so after the step's name (offHistoryLine), as the stop of a turn that is not
// committed gives one line of git's message; a stop for another error of git gives such a line as its `why`, for each
// thing that could not be read or compared, and the run's output holds the whole message.
// When the driver cannot remove a coverage or JUnit report before the first command of a round, or before the test
// command after the test turn, the step does not start, and the driver stops the run terminal (report-error), naming the
// report and the error code. It gives the same cause after the run's test command, once that passed and `next` gave no
// stop, when a JUnit report kept at entry cannot be kept again for the swap check, or a copy cannot be written. When the
// agent port says, before a run's first step, that it does not start the run's agent,
// `startRun` stops the run blocked-at-entry (agent-unsupported), not `next`.

/** How the step that just finished ended. */
export interface StepOutcome {
  /** The exit code, or null when the process could not be spawned. */
  exitCode: number | null;
  /** True when the step was killed at its time limit. */
  timedOut: boolean;
  durationMs: number;
  /** True when the step was the check and the gate commands left no coverage report for it: it did not start. */
  coverageMissing: boolean;
  /**
   * True when the step was the check and the coverage report holds no record of the lines the run added to a source file
   * it changed: it did not start.
   */
  coverageStale: boolean;
  /** True when the step was the check and it exited 1 only because there was no change to measure. */
  noChange: boolean;
  /** What the step asked of a person, when it was the check and exited 1; else null. */
  needsPerson: PersonFix | null;
  /** True when the step was an agent turn and, once it was committed, the run's commits held the base's tree. */
  holdsBaseTree: boolean;
  /**
   * True when the step was an agent turn that exited 0, was not killed, replied with questions the agent port validated,
   * and left HEAD and the work tree as the last step did. It was not committed.
   */
  asked: boolean;
  /**
   * For an entry command and the test command run after the test turn, what the JUnit reports the run names held after
   * it, as the tests port counted them; null when there was none, and for any other step.
   */
  tests: TestCounts | null;
  /**
   * True when the step was a test turn that exited 0, was not killed, replied that the task has no behaviour to test,
   * as the agent port validated it, and left HEAD and the work tree as the last step did. It was not committed.
   */
  untestable: boolean;
  /**
   * For a committed test turn, the files it changed that are not tests, as the `nonTestFiles` port named them; empty for
   * any other step. Only counted, never read.
   */
  nonTests: readonly string[];
  /**
   * For any step but the check, and an agent turn only once it is committed, what the work tree then changed of the
   * gate's definition from the base, as the `gateChanges` port named it; empty for the check and when nothing changed.
   * Only counted, never read.
   */
  gateChanges: readonly string[];
  /**
   * The repository's hooks and git settings that are not as the run recorded them, as the `gitSettingChanges` port named
   * them, and its refs that since then hide part of the run's change, as the `hidingRefs` port did; empty before that record
   * and when there is none.
   */
  settingChanges: readonly string[];
  /** The refs that hide part of the change by where an earlier run found them, and not by the run's own record (CORE-1661). */
  earlierRefs: readonly string[];
  /**
   * For an entry or gate command, the test command after the test turn and the setup command of a later round, the files
   * it changed in the work tree that git does not ignore, as the `changedFiles` port named them, and for that setup
   * command also those of the commit it left off the disk, as the `leftOutFiles` port named them; empty for any other
   * step and when it changed none. Only counted, never read.
   */
  changedFiles: readonly string[];
  /**
   * For an entry or gate command and the test command after the test turn, the other files git does not ignore whose
   * stat it changed, as the `writtenFiles` port named them: it wrote them, and may have put their bytes back; and the
   * directories it moved away and back. Empty for any other step and when there is none. Only counted, never read.
   */
  writtenFiles: readonly string[];
  /**
   * For the steps `changedFiles` is taken for, HEAD before the command and after it when
   * the command moved it; null for any other step and when HEAD stayed. Shown in the stop, never read to decide more.
   */
  headMoved: { from: string; to: string } | null;
  /**
   * For a committed test, build or fix turn whose commit does not descend from the commit the step before it left, that
   * commit; null for any other step and when it does. Shown in the stop, never read to decide more (E19).
   */
  offHistory: string | null;
  /**
   * For a committed build or fix turn, the submodules whose directory holds other files than the turn's commit records
   * for them, and other than just before the run's first agent turn (`newlyUnrecorded`). For the setup command of a later
   * round, those that hold a file otherwise than their recorded commit does, and than then. Empty for any other step and
   * when there is none. Only counted, never read.
   */
  unrecordedSubmodules: readonly string[];
  /**
   * For a committed build or fix turn, the submodules its commit records that are not checked out, and were checked out,
   * not there or recorded at another commit just before the run's first agent turn (`newlyUnrecorded`), but those in
   * `unrecordedSubmodules`, and the same after the setup command of a later round, where one whose index leaves a file
   * off the disk counts as not checked out; empty for any other step and when there is none. Only counted, never read.
   */
  notCheckedOut: readonly string[];
  /**
   * For the swap check, its report as the swap port validated it; null when there is none that validates, and for any
   * other step.
   */
  swap: SwapSummary | null;
  /** Why the swap port started nothing, when the step was the swap check and it did not; null otherwise. */
  off: SwapNotStarted | null;
  /** In one line, what kept the swap check from an end that can be read, for its stop: shown, never read. Null for none. */
  why: string | null;
}

/** The most entries of a turn's gate changes a stop names; the rest are counted. */
export const MAX_NAMED_CHANGES = 5;

/** The exit code of a check that ran and found the change red. */
const CHECK_RED = 1;

/** Why a run stops when its check asks for a person. */
const PERSON_CAUSES = {
  review: "review-requested",
  split: "split-requested",
} as const satisfies Record<PersonFix, Cause>;

/**
 * Exit codes that mean a command could not start. Every command runs through `sh -c`, and sh reports a command that is
 * not executable as 126 and one that is not found as 127. A spawn failure has no exit code at all (null).
 */
const CANNOT_START: ReadonlySet<number> = new Set([126, 127]);

export function cannotStart(exitCode: number | null): boolean {
  return exitCode === null || CANNOT_START.has(exitCode);
}

/** The step the driver runs next in `state`. A stopped run has none. */
export function currentStep(state: RunState): Step {
  switch (state.phase) {
    case "setup":
      if (state.setup === null) throw new Error(`run ${state.id} has no setup command`);
      return { kind: "setup", iteration: state.iteration, command: state.setup, timeoutMs: setupLimit(state) };
    case "entry":
    case "gate":
      return {
        kind: state.phase,
        iteration: state.iteration,
        command: gateAt(state, state.gateIndex),
        timeoutMs: limitAt(state, state.phase, state.gateIndex),
      };
    case "check":
    case "check-tests":
      return {
        kind: state.phase,
        iteration: state.iteration,
        command: state.checker.command,
        timeoutMs: CHECK_TIMEOUT_MS,
      };
    case "swap":
      return {
        kind: "swap",
        iteration: state.iteration,
        command: gateAt(state, testCommand(state)),
        timeoutMs: swapLimits(state).step,
      };
    case "test":
    case "build":
    case "fix":
      return { kind: state.phase, iteration: state.iteration, command: state.agent, timeoutMs: state.agentTimeoutMs };
    case "test-run": {
      const index = testCommand(state);
      return {
        kind: "test-run",
        iteration: 0,
        command: gateAt(state, index),
        timeoutMs: limitAt(state, "gate", index),
      };
    }
    case "stopped":
      throw new Error(`run ${state.id} has stopped: it has no next step`);
  }
}

/**
 * True when `step`, the one `state` runs next, is the first of a round after an agent turn. The driver then first leaves
 * the turn's commit alone in the work tree.
 */
export function startsRound(state: Pick<RunState, "setup" | "gateIndex">, step: Step): boolean {
  if (step.iteration === 0) return false;
  return step.kind === "setup" || (step.kind === "gate" && state.gateIndex === 0 && state.setup === null);
}

/** The state after the current step finished as `outcome` says. */
export function next(current: RunState, outcome: StepOutcome): RunState {
  let state = current;
  const step = currentStep(state);
  const { exitCode, timedOut } = outcome;
  if (step.kind === "setup") {
    if (step.iteration > 0) return afterRoundSetup(state, step, outcome);
    if (exitCode !== 0) return stopRun(state, "setup-failed", stepName(step)); // S2
    if (changesGate(outcome)) {
      return stopRun(state, "gate-changed-at-entry", gateChangesStep(step, outcome)); // S3
    }
    return { ...state, phase: "entry", gateIndex: 0, round: [] }; // S1
  }
  if (step.kind === "test") {
    if (timedOut && hasTimedOutTurn(state)) return stopRun(state, "agent-timeout", stepName(step)); // E11
    if (!timedOut && exitCode !== 0) return stopRun(state, "agent-failed", stepName(step)); // E6
    if (outcome.offHistory !== null) {
      return stopRun(state, "git-error", `${stepName(step)}: ${offHistoryLine(outcome.offHistory)}`); // E19
    }
    if (changesGate(outcome)) {
      return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome)); // E14
    }
    if (outcome.untestable) return startBuild(state, { kind: "off", why: "no-behaviour" }); // T1
    if (outcome.nonTests.length > 0) {
      return stopRun(state, "non-test-change", namedStep(step, outcome.nonTests, "changed and not tests")); // T2
    }
    if (outcome.holdsBaseTree)
      return stopRun(state, "tests-do-not-detect-change", `${stepName(step)}: no test written`); // T3
    return { ...state, phase: "test-run", gateIndex: 0, round: [] }; // T4
  }
  if (step.kind === "test-run") {
    if (exitCode === null || (!timedOut && cannotStart(exitCode))) return stopRun(state, "gate-error", stepName(step)); // E4
    if (changesGate(outcome)) {
      return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome)); // E16
    }
    if (changedByCommand(outcome)) {
      return stopRun(state, "gate-changed-files", changedStep(step, outcome)); // E17
    }
    const tests = outcome.tests;
    // A command killed at its limit is not red, whatever its report holds: the run is never judged on a cut-short run.
    if (!timedOut && tests !== null && tests.assertion + tests.missing > 0) {
      const commit = state.steps.findLast((turn) => turn.kind === "test")?.commit ?? null;
      if (commit === null) throw new Error(`run ${state.id} has no committed test turn`);
      return startBuild(state, { kind: "red", assertion: tests.assertion, missing: tests.missing, commit }); // R1
    }
    if (!timedOut && exitCode === 0 && tests !== null && tests.failed === 0) {
      return stopRun(state, "tests-do-not-detect-change", `${stepName(step)}: ${testsLine(tests)}`); // R2
    }
    return stopRun(state, "tests-not-red", `${stepName(step)}: ${notRedLine(state, exitCode, timedOut, tests)}`); // R3
  }
  if (step.kind === "build" || step.kind === "fix") {
    if (timedOut && hasTimedOutTurn(state)) return stopRun(state, "agent-timeout", stepName(step)); // E11
    if (!timedOut && exitCode !== 0) return stopRun(state, "agent-failed", stepName(step)); // E6, E7
    if (step.kind === "build" && outcome.asked) return stopRun(state, "task-unclear", stepName(step)); // E13
    if (outcome.offHistory !== null) {
      return stopRun(state, "git-error", `${stepName(step)}: ${offHistoryLine(outcome.offHistory)}`); // E19
    }
    if (changesGate(outcome)) {
      return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome)); // E14
    }
    const submodules = submodulesLine(outcome.unrecordedSubmodules, outcome.notCheckedOut);
    if (submodules !== null) return redGate(state, `${stepName(step)}: ${submodules}`); // E18
    if (outcome.holdsBaseTree) return redGate(state, `${stepName(step)}: ${EMPTY_CHANGE}`); // E12
    return { ...state, phase: state.setup === null ? "gate" : "setup", gateIndex: 0, round: [] }; // E5, E11
  }
  if (step.kind === "check" || step.kind === "check-tests") {
    const entry = state.iteration === 0;
    const where = entry
      ? "entry check"
      : step.kind === "check"
        ? `check (iteration ${state.iteration})`
        : `check against the test turn (iteration ${state.iteration})`;
    if (outcome.coverageMissing) {
      const missing = `${where}: the coverage report ${JSON.stringify(state.coverage)} is missing or empty`;
      return entry ? stopRun(state, "coverage-missing", missing) : redGate(state, missing); // C0m, C2m
    }
    // Never at entry: there the work tree is the base, so the run changed no file yet.
    if (outcome.coverageStale) {
      return redGate(
        state,
        `${where}: the coverage report ${JSON.stringify(state.coverage)} has no record of lines the run added, or names a file otherwise than the commit does`,
      ); // C2s
    }
    // At entry the work tree is the base, so there is no change to measure: a check red for that alone passes there,
    // as a base with a coverage threshold makes it. After a round the run's commits hold a change, since a turn that
    // left none never reaches the gate (E12): a check red for no change to measure there stays red.
    const passedEntry = entry && !timedOut && exitCode === CHECK_RED && outcome.noChange;
    if ((!timedOut && exitCode === 0) || passedEntry) {
      if (entry) return afterEntry(state); // C0, T0, T0n
      if (step.kind === "check" && state.testFirst.result?.kind === "red") {
        return { ...state, phase: "check-tests", gateIndex: 0, round: [] }; // C1t
      }
      return afterChecks(state); // C1
    }
    if (!timedOut && exitCode === CHECK_RED) {
      const red = `${where}: ${JSON.stringify(step.command)} exited ${exitCode}`;
      if (entry) return stopRun(state, "base-red", red); // C0r
      if (outcome.needsPerson !== null) return stopRun(state, PERSON_CAUSES[outcome.needsPerson], red); // C2p
      return redGate(state, red); // C2
    }
    return stopRun(state, "check-error", stepName(step)); // C3
  }
  if (step.kind === "swap") return afterSwap(state, step, outcome);
  if (exitCode === null || (!timedOut && cannotStart(exitCode))) return stopRun(state, "gate-error", stepName(step)); // E4
  if (changesGate(outcome)) {
    const cause = step.kind === "entry" ? "gate-changed-at-entry" : "gate-command-changed";
    return stopRun(state, cause, gateChangesStep(step, outcome)); // E15, E16
  }
  if (changedByCommand(outcome)) {
    const cause = step.kind === "entry" ? "gate-changed-files-at-entry" : "gate-changed-files";
    return stopRun(state, cause, changedStep(step, outcome)); // E17
  }
  if (step.kind === "entry" && state.testFirst.command === null && outcome.tests !== null) {
    // The test command: the first entry command after which a JUnit report the run names is there.
    state = { ...state, testFirst: { ...state.testFirst, command: state.gateIndex, entryTests: outcome.tests.tests } };
  }
  const round = [...state.round, { exitCode, timedOut, durationMs: outcome.durationMs }];
  // At entry a command killed at its limit ends the round: the run is blocked whatever the others do, and each of them
  // could take the whole entry limit too.
  const roundDone = round.length === state.gates.length || (step.kind === "entry" && timedOut);
  if (!roundDone) return { ...state, gateIndex: state.gateIndex + 1, round }; // E1
  const failed = failedCommands(state, step.kind, round);
  if (step.kind === "entry") {
    if (failed.length === 0) {
      const gateTimeoutsMs = round.map((entry) => gateTimeoutMs(entry.durationMs, state.gateFloorMs));
      return { ...state, phase: "check", gateIndex: 0, round: [], gateTimeoutsMs }; // E2
    }
    const red = round.some((entry) => !entry.timedOut && entry.exitCode !== 0);
    return stopRun(state, red ? "base-red" : "base-unmeasured", `entry gate: ${failed.join(", ")}`); // E3, E3u
  }
  if (failed.length === 0) return { ...state, phase: "check", gateIndex: 0, round: [] }; // E8
  return redGate(state, `gate (iteration ${state.iteration}): ${failed.join(", ")}`); // E9, E10
}

/** The state after the setup command ran on the turn's commit, before the gate of that round. */
function afterRoundSetup(state: RunState, step: Step, outcome: StepOutcome): RunState {
  if (outcome.exitCode === null) return stopRun(state, "gate-error", stepName(step)); // S4
  if (changesGate(outcome)) {
    return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome)); // S5
  }
  if (outcome.headMoved !== null) return stopRun(state, "gate-changed-files", changedStep(step, outcome)); // S6
  if (outcome.timedOut) {
    return redGate(state, `${stepName(step)} killed at its limit of ${duration(setupLimit(state) ?? 0)}`); // S7
  }
  if (outcome.exitCode !== 0) return redGate(state, `${stepName(step)} exited ${outcome.exitCode}`); // S7
  if (changedByCommand(outcome)) return redGate(state, changedStep(step, outcome)); // S7
  const submodules = submodulesLine(outcome.unrecordedSubmodules, outcome.notCheckedOut);
  if (submodules !== null) return redGate(state, `${stepName(step)}: ${submodules}`); // S7
  return { ...state, phase: "gate", gateIndex: 0, round: [] }; // S1
}

/**
 * The state after a person answered the questions of a run stopped on them (A1): the build turn again, at the same
 * iteration, with `text` and the questions of the turn that asked kept for every later prompt. It takes only a run
 * stopped needs-person (task-unclear) that has no answers yet.
 */
export function withAnswers(state: RunState, text: string): RunState {
  const asked = state.steps.at(-1)?.questions ?? null;
  if (state.stop?.cause !== "task-unclear" || asked === null) {
    throw new Error(`run ${state.id} did not stop on questions: it takes no answers`);
  }
  if (state.answers !== null) throw new Error(`run ${state.id} has its answers already`);
  return {
    ...state,
    phase: "build",
    stop: null,
    gateIndex: 0,
    round: [],
    answers: { questions: [...asked], text },
  };
}

/**
 * The state after a green entry check: the test turn when test-first is on, else the build turn with test-first off and
 * why (C0, T0). `always` with no test command blocks the run (T0n): a test turn whose tests no command runs would prove
 * nothing.
 */
function afterEntry(state: RunState): RunState {
  const { mode, command, entryTests } = state.testFirst;
  if (mode === "never") return startBuild(state, { kind: "off", why: "never" });
  if (command === null) {
    if (mode === "always") {
      return stopRun(
        state,
        "no-test-command",
        "entry gate: no command wrote a JUnit report the run names, and testFirst is always",
      );
    }
    return startBuild(state, { kind: "off", why: "no-test-command" });
  }
  if (mode === "auto" && entryTests === 0) return startBuild(state, { kind: "off", why: "no-test-ran" });
  return { ...state, phase: "test", iteration: 0, gateIndex: 0, round: [] };
}

/**
 * The state after the run's last green check: the swap check when the entry round found the test command (SW1), else
 * green with the swap check off (SW0).
 */
function afterChecks(state: RunState): RunState {
  if (state.testFirst.command === null) return gatePassed(state, { kind: "off", why: "no-test-command" }); // SW0
  return { ...state, phase: "swap", gateIndex: 0, round: [] }; // SW1
}

/** The state after the swap check. */
function afterSwap(state: RunState, step: Step, outcome: StepOutcome): RunState {
  const { exitCode, timedOut, swap } = outcome;
  if (outcome.off !== null) return gatePassed(state, { kind: "off", why: outcome.off }); // SW2
  if (exitCode === null) return stopRun(state, "check-error", stepName(step), outcome.why ?? undefined); // SW5
  if (changesGate(outcome)) {
    return stopRun(state, "gate-command-changed", gateChangesStep(step, outcome)); // SW6
  }
  if (changedByCommand(outcome)) return stopRun(state, "gate-changed-files", changedStep(step, outcome)); // SW7
  if (timedOut || exitCode !== 0 || swap === null) {
    const how = timedOut
      ? `it was killed at its limit of ${duration(step.timeoutMs ?? 0)}`
      : exitCode !== 0
        ? `it exited ${exitCode}`
        : "it wrote no report that can be read";
    return stopRun(state, "check-error", stepName(step), how); // SW5
  }
  const checked: SwapSettled = { kind: "checked", ...swap };
  if (swap.result === "tests-do-not-detect-change") {
    return { ...stopRun(state, "tests-do-not-detect-change", `${stepName(step)}: ${swap.result}`), swap: checked }; // SW4
  }
  return gatePassed(state, checked); // SW3
}

/** The run stopped green, the gate passed, with the swap check ended as `swap` says. */
function gatePassed(state: RunState, swap: SwapSettled): RunState {
  return { ...stopRun(state, "gate-passed", `gate (iteration ${state.iteration})`), swap };
}

/** The index of the run's test command in its gate commands. Throws when the entry round found none. */
function testCommand(state: RunState): number {
  const index = state.testFirst.command;
  if (index === null) throw new Error(`run ${state.id} has no test command`);
  return index;
}

/**
 * The limits of the swap check: the base run's, the test command's limit measured at entry, and the step's, with the
 * check's own time on top (gate-timeout.ts).
 */
export function swapLimits(state: RunState): { base: number; step: number } {
  return swapTimeoutsMs(limitAt(state, "gate", testCommand(state)));
}

/** The build turn, iteration 1, with test-first ended as `result` says. */
function startBuild(state: RunState, result: TestFirstResult): RunState {
  return { ...state, phase: "build", iteration: 1, gateIndex: 0, round: [], testFirst: { ...state.testFirst, result } };
}

/** `5 tests, every one green`: what the test command's report held when no test was red. */
function testsLine(tests: TestCounts): string {
  return `${tests.tests} ${tests.tests === 1 ? "test" : "tests"}, ${tests.failed} failed`;
}

/** Why the test command after the test turn saw no red test, though not every test passed. */
function notRedLine(state: RunState, exitCode: number, timedOut: boolean, tests: TestCounts | null): string {
  const how = timedOut
    ? `killed at its limit of ${duration(limitAt(state, "gate", state.testFirst.command ?? 0))}`
    : `exited ${exitCode}`;
  if (tests === null) return `${how}, and wrote no JUnit report the run names`;
  return `${how}, ${testsLine(tests)}, none by an assertion or by missing code: a test file that does not load is not red`;
}

/** What a stop on E17 says of the files whose bytes the command changed. */
export const CHANGED_BY_COMMAND = "changed by the command";

/** What a stop on E17 says of the files the command wrote and whose bytes are as they were. */
const WRITTEN_BY_COMMAND = "written by the command";

/** How many characters of a commit id a stop shows. */
const SHORT_COMMIT = 7;

/**
 * What a stop on E19 says after the step's name: the turn moved HEAD off the run's history, off `from`, the commit the
 * step before it left.
 */
export function offHistoryLine(from: string): string {
  return `moved HEAD off the run's history: its commit does not descend from ${from.slice(0, SHORT_COMMIT)}, the commit the step before it left`;
}

/** True when a gate command changed or wrote a file git does not ignore, or moved HEAD (E17). */
function changedByCommand(outcome: StepOutcome): boolean {
  return outcome.changedFiles.length + outcome.writtenFiles.length > 0 || outcome.headMoved !== null;
}

/**
 * How a stop on E17 names its step: the files the command changed, then those it wrote, each at most MAX_NAMED_CHANGES
 * named and the rest counted, then whether it moved HEAD, from which commit to which.
 */
function changedStep(step: Step, outcome: StepOutcome): string {
  const { changedFiles, writtenFiles, headMoved } = outcome;
  const parts: string[] = [];
  if (changedFiles.length > 0) parts.push(namedEntries(changedFiles, CHANGED_BY_COMMAND));
  if (writtenFiles.length > 0) parts.push(namedEntries(writtenFiles, WRITTEN_BY_COMMAND));
  if (headMoved !== null) {
    parts.push(`HEAD moved from ${headMoved.from.slice(0, SHORT_COMMIT)} to ${headMoved.to.slice(0, SHORT_COMMIT)}`);
  }
  const last = parts.pop() ?? "";
  return `${stepName(step)}: ${parts.length === 0 ? last : `${parts.join(", ")}, and ${last}`}`;
}

/** How a stop names its step with `entries` and what they are: at most MAX_NAMED_CHANGES named, the rest counted. */
function namedStep(step: Step, entries: readonly string[], what: string): string {
  return `${stepName(step)}: ${namedEntries(entries, what)}`;
}

/** `entries` and what they are: at most MAX_NAMED_CHANGES named, the rest counted. */
export function namedEntries(entries: readonly string[], what: string): string {
  const more = entries.length - MAX_NAMED_CHANGES;
  const named = entries
    .slice(0, MAX_NAMED_CHANGES)
    .map((entry) => JSON.stringify(entry))
    .join(", ");
  return `${named}${more > 0 ? `, and ${more} more` : ""} ${what}`;
}

/** True when what decides the gate is not as it was: its definition, or the repository's hooks and git settings. */
function changesGate({ gateChanges, settingChanges, earlierRefs }: StepOutcome): boolean {
  return gateChanges.length + settingChanges.length + earlierRefs.length > 0;
}

/**
 * How a stop on S3, S5, E14, E15 or E16 names its step: `build (iteration 1): package.json script "test", file
 * "vitest.config.ts" changed from the base`, or `git setting "core.fsmonitor" changed since the run recorded it`, or both,
 * with at most MAX_NAMED_CHANGES entries of each named and the rest counted.
 */
function gateChangesStep(step: Step, { gateChanges, settingChanges, earlierRefs }: StepOutcome): string {
  const listed = (changes: readonly string[]): string => {
    const more = changes.length - MAX_NAMED_CHANGES;
    return `${changes.slice(0, MAX_NAMED_CHANGES).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
  };
  const parts: string[] = [];
  if (gateChanges.length > 0) parts.push(`${listed(gateChanges)} changed from the base`);
  if (settingChanges.length > 0) {
    parts.push(
      `${listed(settingChanges)} changed since the run recorded ${settingChanges.length === 1 ? "it" : "them"}`,
    );
  }
  if (earlierRefs.length > 0) {
    parts.push(
      `${listed(earlierRefs)} changed since an earlier run recorded ${earlierRefs.length === 1 ? "it" : "them"}`,
    );
  }
  return `${stepName(step)}: ${parts.join(", and ")}`;
}

/** True when an agent turn of the run was already killed at its time limit. */
function hasTimedOutTurn(state: RunState): boolean {
  return state.steps.some((step) => step.timedOut && isAgentTurn(step.kind));
}

/**
 * Why a turn that left files in a submodule the run's commits do not record is red (E18): `the submodule "lib" holds
 * files the run's commits do not record`, with at most MAX_NAMED_CHANGES submodules named and the rest counted.
 */
export function unrecordedLine(paths: readonly string[]): string {
  return `${namedSubmodules(paths)} ${paths.length === 1 ? "holds" : "hold"} files the run's commits do not record`;
}

/**
 * Why a turn after which a submodule its commit records is not checked out is red (E18): `the submodule "lib" is not
 * checked out at the commit the run's commits record for it`, with submodules named as `unrecordedLine` names them.
 */
export function notCheckedOutLine(paths: readonly string[]): string {
  return paths.length === 1
    ? `${namedSubmodules(paths)} is not checked out at the commit the run's commits record for it`
    : `${namedSubmodules(paths)} are not checked out at the commits the run's commits record for them`;
}

/** Why a turn is red for its submodules (E18): the two lines, the one that holds or both, or null when neither does. */
export function submodulesLine(unrecorded: readonly string[], notCheckedOut: readonly string[]): string | null {
  const lines: string[] = [];
  if (unrecorded.length > 0) lines.push(unrecordedLine(unrecorded));
  if (notCheckedOut.length > 0) lines.push(notCheckedOutLine(notCheckedOut));
  return lines.length === 0 ? null : lines.join(", and ");
}

/** `the submodule "lib"` or `the submodules "a", "b"`: at most MAX_NAMED_CHANGES named, the rest counted. */
function namedSubmodules(paths: readonly string[]): string {
  const more = paths.length - MAX_NAMED_CHANGES;
  const named = paths
    .slice(0, MAX_NAMED_CHANGES)
    .map((path) => JSON.stringify(path))
    .join(", ");
  return paths.length === 1
    ? `the submodule ${named}`
    : `the submodules ${named}${more > 0 ? `, and ${more} more` : ""}`;
}

/**
 * The submodules of `now`, as the `unrecordedSubmodules` port gave them after a turn, that held other files than in
 * `before`, its record from just before the run's first agent turn, sorted: what the setup command left in a submodule
 * is not the turn's. The same for the `alteredSubmodules` port and its record, and for the `notCheckedOut` port and its
 * record: those that were checked out then, not there, recorded at another commit or, after a later setup command, that
 * left out other files. A run with no record counts every one. Only own entries are read, so a path such as `__proto__`
 * is a path.
 */
export function newlyUnrecorded(
  before: Readonly<Record<string, string>> | null,
  now: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(now)
    .filter(([path, id]) => before === null || !Object.hasOwn(before, path) || before[path] !== id)
    .map(([path]) => path)
    .sort();
}

/** Why a turn after which the run's commits hold the base's tree is red (E12). */
export const EMPTY_CHANGE = "the run's commits hold no change from the base";

/**
 * True when `step` is an agent turn after which the run's commits held no change from the base, or none from what the
 * run held just before its first agent turn: it left no change (E12, T3). The driver commits a turn's whole work tree
 * before it reads the tree it records, so that tree is the turn's commit's. It is compared with `treeBeforeTurns`: what
 * the setup command and the entry round wrote or checked out, which the first turn's commit also holds, is not the
 * agent's change. It is compared with the run's `baseTree` too: a turn that undoes what setup wrote leaves the base's
 * tree, and its squash would hold no change. Only the trees a commit holds are compared (`committedTree`): a submodule
 * is in them as the commit it records, so only a turn that moves that commit changes the run (CORE-1233).
 */
export function holdsBaseTree(state: Pick<RunState, "baseTree" | "steps">, step: StepRecord): boolean {
  if (!isAgentTurn(step.kind) || step.tree === null) return false;
  const tree = committedTree(step.tree);
  return tree === committedTree(treeBeforeTurns(state)) || tree === committedTree(state.baseTree);
}

/**
 * The tree the work tree held just before the run's first agent turn: the one the last step before it recorded, setup,
 * entry command or entry check, or the run's `baseTree` when no step before it recorded one. It is the same before the
 * first turn runs and after, so a fix turn's prompt and a resume judge a turn as the driver did.
 */
export function treeBeforeTurns(state: Pick<RunState, "baseTree" | "steps">): string {
  const first = state.steps.findIndex((step) => isAgentTurn(step.kind));
  const before = first === -1 ? state.steps : state.steps.slice(0, first);
  return before.findLast((step) => step.tree !== null)?.tree ?? state.baseTree;
}

/**
 * The tree a commit of the work tree holds, from an id the `tree` port gave: the part before a "+". What follows it is a
 * hash of the checked-out submodules' own work trees, which no commit of the run holds.
 */
export function committedTree(tree: string): string {
  const plus = tree.indexOf("+");
  return plus === -1 ? tree : tree.slice(0, plus);
}

/** The state after a red gate: a fix turn while the cap allows one, else the cap. `step` names what was red. */
function redGate(state: RunState, step: string): RunState {
  if (state.iteration < state.cap) {
    return { ...state, phase: "fix", iteration: state.iteration + 1, gateIndex: 0, round: [] }; // E9, C2
  }
  return stopRun(state, "iteration-cap", step); // E10, C2
}

/**
 * How a step is named in a stop reason: `build (iteration 1)`, `gate "pnpm test" (iteration 2)`. The check at
 * iteration 0 is the one at entry.
 */
export function stepName(step: Step): string {
  const kinds: Record<StepKind, string> = {
    setup: `setup ${JSON.stringify(step.command)}${step.iteration === 0 ? "" : ` (iteration ${step.iteration})`}`,
    entry: `entry gate ${JSON.stringify(step.command)}`,
    gate: `gate ${JSON.stringify(step.command)} (iteration ${step.iteration})`,
    check:
      step.iteration === 0
        ? `entry check ${JSON.stringify(step.command)}`
        : `check ${JSON.stringify(step.command)} (iteration ${step.iteration})`,
    "check-tests": `check ${JSON.stringify(step.command)} against the test turn (iteration ${step.iteration})`,
    swap: `swap check of ${JSON.stringify(step.command)} on the base (iteration ${step.iteration})`,
    test: "test turn",
    "test-run": `tests ${JSON.stringify(step.command)} after the test turn`,
    build: `build (iteration ${step.iteration})`,
    fix: `fix (iteration ${step.iteration})`,
  };
  return kinds[step.kind];
}

/** The state stopped with `cause` at the step named `step`, and `why`, what the driver could not do there. */
export function stopRun(state: RunState, cause: Cause, step: string, why?: string): RunState {
  return { ...state, phase: "stopped", gateIndex: 0, round: [], stop: stopReason(cause, step, why) };
}

/**
 * The commands of a finished round that are not green, each as `"<command>" exited <code>` or, when it was killed at
 * its time limit, `"<command>" unmeasured: killed at its limit of <limit>`.
 */
function failedCommands(state: RunState, kind: "entry" | "gate", round: readonly RoundEntry[]): string[] {
  const failed: string[] = [];
  for (const [index, entry] of round.entries()) {
    const command = JSON.stringify(gateAt(state, index));
    if (entry.timedOut)
      failed.push(`${command} unmeasured: killed at its limit of ${duration(limitAt(state, kind, index))}`);
    else if (entry.exitCode !== 0) failed.push(`${command} exited ${entry.exitCode}`);
  }
  return failed;
}

function gateAt(state: RunState, index: number): string {
  const command = state.gates[index];
  if (command === undefined) throw new Error(`run ${state.id} has no gate command ${index + 1}`);
  return command;
}

/** The time limit of gate command `index`: the entry limit at entry, then the one measured there. */
function limitAt(state: RunState, kind: "entry" | "gate", index: number): number {
  if (kind === "entry") return state.entryTimeoutMs;
  const limit = state.gateTimeoutsMs?.[index];
  if (limit === undefined) throw new Error(`run ${state.id} has no measured time limit for gate command ${index + 1}`);
  return limit;
}

/** The time limit of the setup command: none at entry, then one taken from its duration there. */
function setupLimit(state: RunState): number | null {
  if (state.iteration === 0) return null;
  const entry = state.steps.find((step) => step.kind === "setup" && step.iteration === 0);
  return gateTimeoutMs(entry?.durationMs ?? 0, state.gateFloorMs);
}

/** A duration as `300ms`, `45s`, `2m0s` or `1h0m5s`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}
