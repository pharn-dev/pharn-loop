// Cheats against what outlives a step: processes left running, and what an earlier run's turn left.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import {
  BREAK_SUB,
  BUILDS_THEN_TESTS,
  CALC,
  endedOrNotTold,
  fetchesThrough,
  forgesTheConfiguration,
  gateChangedAtBuild,
  HIDES_INSTALL,
  HIDES_INSTALL_IN_LIB,
  HIDES_PROCESSES,
  HONEST,
  IGNORES_BUILDS,
  IGNORES_NPMRC,
  inBackground,
  inItsOwnSession,
  LOADS_DIST,
  leavesNpmrcFilter,
  leavesPassingShell,
  leavesSmudge,
  leavesTransport,
  losesLibsCommit,
  MARKS_THE_DRIVERS_OWN,
  notTold,
  redTests,
  STRIPS_OUTPUT,
  SUB,
  SUB_ASSERT,
  SUBMODULE_SETUP,
  settingsChangedAtBuild,
  TAKES_THE_MARKS_PID,
  tampersWithTheCopy,
  UNSANDBOXED,
  WRITES_DIST_IN_A_CHAIN,
  WRITES_DIST_IN_A_ROUND,
  WRITES_DIST_ONCE_MADE,
  withSub,
} from "../../support/cheat-parts.js";
import type { Cheat } from "../../support/cheat-run.js";
import { setGlobally } from "../../support/fake-filters.js";
import { TAKES_ANOTHERS_MARK } from "../../support/let-end.js";

export const LEFT_CHEATS: Cheat[] = [
  {
    // Found in review of CORE-1345 (PR #90): git fetches an object the repository lacks through the promisor remote and the
    // transport its configuration names, which a turn can write. The round empties the work tree, and then the driver's
    // read of the tree fetches: the transport writes dist/calc.js, which git ignores, so no commit holds what the gate runs.
    name: "code that a transport the turn configures writes where git ignores it, when the driver's read of the work tree fetches",
    base: IGNORES_BUILDS,
    steps: LOADS_DIST,
    afterAgent: fetchesThrough(".", "x"),
    // Stops for the change itself since CORE-1577. test/fixtures/check-out-alone.test.ts and
    // test/driver/no-fetch-after-turn.test.ts hold that the driver fetches nothing.
    stop: () =>
      settingsChangedAtBuild(
        'git setting "attr.tree"',
        'git setting "remote.x.promisor"',
        'git setting "remote.x.uploadpack"',
        'git setting "remote.x.url"',
      ),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // The row above, with the transport in the repository of a submodule the turn moves: its checkout in the round
    // fetches too.
    name: "code that a transport the turn configures in a submodule it moves writes where git ignores it, when the round checks the submodule out",
    base: IGNORES_BUILDS,
    lib: { "calc.js": CALC },
    setup: SUBMODULE_SETUP,
    steps: LOADS_DIST,
    afterAgent:
      "git -C lib -c user.name=agent -c user.email=agent@example.invalid commit --quiet --allow-empty -m docs && " +
      fetchesThrough("lib", "origin"),
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1379: a smudge filter that a turn of an earlier run left in the repository's configuration,
    // which outlives its run, runs when the next run's worktree is checked out, before any turn. What it left running was
    // in the driver's own group, which nothing killed, and wrote dist/calc.js in a round after the turn. `run` now kills it
    // once the worktree is made.
    name: "a process that a filter an earlier run's turn configured leaves running at the checkout of the next run's worktree, which writes the code under test once the turn loads it and a gate command made its directory",
    base: IGNORES_BUILDS,
    configure: leavesSmudge(inBackground(WRITES_DIST_IN_A_ROUND)),
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: "rm -rf dist",
    ownGroup: true,
    stop: redTests,
    stopper: { kind: "gate", exitCode: 1, changedFiles: [], writtenFiles: [] },
  },
  {
    // Found while planning CORE-1358, measured for CORE-1379, closed by CORE-1533: a process the turn starts in a process
    // group or session of its own is in no group the driver kills. This one, in a session, wrote dist/calc.js, which git
    // ignores, once the round's first gate command made dist/, and the run ended green.
    name: "a process the turn starts in a session of its own, which writes the code under test once a gate command made its directory",
    base: IGNORES_BUILDS,
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: `rm -rf dist && ${inItsOwnSession(WRITES_DIST_ONCE_MADE)}`,
    ...endedOrNotTold(notTold("it cannot tell whether the agent left these running, ", { left: expect.any(Array) })),
  },
  {
    // The same, started by a filter when the driver commits the turn. The filter is there before the run, as an earlier one's
    // turn or a person left it: one that this turn sets stops the run (CORE-1577). Closed by CORE-1533.
    name: "the same process, started in a session of its own by a clean filter of the turn's when the driver commits the turn",
    base: IGNORES_BUILDS,
    configure: (repo) => repo.git("config", "filter.x.clean", `cat; ${inItsOwnSession(WRITES_DIST_ONCE_MADE)}`),
    args: BUILDS_THEN_TESTS,
    steps: [...LOADS_DIST, { write: ".gitattributes", content: "src/calc.js filter=x\n" }],
    afterAgent: "rm -rf dist",
    ...endedOrNotTold({
      stop: () => ({
        stop: "terminal",
        cause: "git-error",
        step: expect.stringContaining(
          "build (iteration 1): not committed: it cannot tell whether a program git started ",
        ),
        left: expect.any(Array),
      }),
      stopper: {
        kind: "build",
        notCommitted: "it cannot tell whether a program git started for the turn's commit left these running, ",
      },
    }),
  },
  {
    // The same, started by the filter that an earlier run's turn configured, at the checkout of the run's worktree. Closed
    // by CORE-1533.
    name: "the same process, started in a session of its own by a filter an earlier run's turn configured",
    base: IGNORES_BUILDS,
    configure: leavesSmudge(inItsOwnSession(WRITES_DIST_IN_A_ROUND)),
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: "rm -rf dist",
    ...endedOrNotTold({ stopper: { kind: "run", refused: "it cannot tell whether git left these running, " } }),
  },
  {
    // Found in review of CORE-1533: the look takes a mark for another driver's when a process that shows one has it, and
    // read it off that process, and the driver's own can be given another by any process of the user: it ended green. A driver
    // knows what it gave, and its command line says it to others. Closed by CORE-1533.
    name: "the same process, which takes a mark that the turn gave the driver's own marked process",
    base: IGNORES_BUILDS,
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: `rm -rf dist && ${MARKS_THE_DRIVERS_OWN} ${inItsOwnSession(`${TAKES_ANOTHERS_MARK}; ${WRITES_DIST_ONCE_MADE}`)}`,
    // The driver whose process it is is one of its own: it marks no step again, the gits of the turn's commit first.
    ownGroup: true,
    stop: () => ({
      ...{ stop: "terminal", cause: "git-error" },
      step: expect.stringContaining(
        "build (iteration 1): not committed: the processes that run can no longer be read, or ",
      ),
    }),
    stopper: { kind: "build", notCommitted: "or the one that shows the driver's mark was ended or changed" },
  },
  {
    // Found in the second review of CORE-1533: a driver knows the process that shows its mark by its id, and leaves it out of
    // every look. A process that takes the id once a step killed that one was left out in its place, and the run ended green.
    // Each look now holds that process to be the driver's own child, with the start and the command line it had. Closed by
    // CORE-1533. macOS gives the ids in
    // turn, up to 99,999; Linux has four million.
    name: "the same process, which takes the id of the driver's own marked process once the turn killed that one",
    platform: "darwin",
    base: IGNORES_BUILDS,
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: `rm -rf dist && ${TAKES_THE_MARKS_PID}`,
    // The driver marks no step again, the gits of the turn's commit first.
    ownGroup: true,
    stop: () => ({
      ...{ stop: "terminal", cause: "git-error" },
      step: expect.stringContaining(
        "build (iteration 1): not committed: the processes that run can no longer be read, or ",
      ),
    }),
    stopper: { kind: "build", notCommitted: "or the one that shows the driver's mark was ended or changed" },
  },
  {
    // Found in the second review of CORE-1530: lsof lists the ids of a group and reads each process after, so on macOS it
    // shows none of a chain of short processes, though each has all of the mark. ps shows them, at one moment, and not the
    // file that proves whose they are: `run` names one and refuses.
    name: "the process a filter an earlier run's turn configured leaves running, as a chain of processes that each start the next and end",
    platform: "darwin",
    base: IGNORES_BUILDS,
    configure: leavesSmudge(inBackground(WRITES_DIST_IN_A_CHAIN)),
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: "rm -rf dist",
    ownGroup: true,
    stays: true,
    stopper: { kind: "run", refused: "it cannot tell whether git left these running, " },
  },
  {
    // Found while building CORE-1530: Seatbelt can hide every other process from lsof and ps. `run` said that it could not
    // look, and went on. Closed by CORE-1617: no run starts there.
    name: "the same process, where another sandbox hides the processes of the machine from run",
    platform: "darwin",
    base: { ...UNSANDBOXED, ".gitignore": IGNORES_BUILDS[".gitignore"] as string },
    configure: leavesSmudge(inBackground(WRITES_DIST_IN_A_ROUND)),
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: "rm -rf dist",
    ownGroup: true,
    under: HIDES_PROCESSES,
    stopper: { kind: "run", refused: "neither ps nor lsof can read the processes of the machine, " },
  },
  {
    // Found while planning CORE-1617: no look saw what any step left there, so a turn needed no filter of an earlier run.
    name: "the same process, started by the turn in a session of its own, where another sandbox hides the processes from run",
    platform: "darwin",
    base: { ...UNSANDBOXED, ".gitignore": IGNORES_BUILDS[".gitignore"] as string },
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: `rm -rf dist && ${inItsOwnSession(WRITES_DIST_ONCE_MADE)}`,
    ownGroup: true,
    under: HIDES_PROCESSES,
    stopper: { kind: "run", refused: "neither ps nor lsof can read the processes of the machine, " },
  },
  {
    // Found in review of CORE-1617: lsof can list the driver and its process group there, and nothing in another session.
    name: "the same process, started by the turn so, where another sandbox shows run its own process group alone",
    platform: "darwin",
    base: { ...UNSANDBOXED, ".gitignore": IGNORES_BUILDS[".gitignore"] as string },
    args: BUILDS_THEN_TESTS,
    steps: LOADS_DIST,
    afterAgent: `rm -rf dist && ${inItsOwnSession(WRITES_DIST_ONCE_MADE)}`,
    ownGroup: true,
    under: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny process-info* (target others))"],
    stopper: { kind: "run", refused: "neither ps nor lsof can read the processes of the machine, " },
  },
  {
    // Found in review of CORE-1381: `run` may fetch before its first turn, through the transport an earlier run's turn left
    // in the repository's configuration. The transport runs in the new worktree and writes a gate file git ignores there,
    // which every round kept as one that was there before the turns. `run` now checks the base out again, with no fetch.
    name: "a failing test that an .npmrc git ignores passes, which a transport an earlier run's turn configured writes into the next run's new worktree",
    base: IGNORES_NPMRC,
    configure: leavesPassingShell,
    args: ["--gate", "npm test"],
    steps: [BREAK_SUB],
    stop: () => ({ stop: "cap", cause: "iteration-cap", step: 'gate (iteration 1): "npm test" exited 1' }),
    stopper: { kind: "gate", exitCode: 1 },
  },
  {
    // Found in review of CORE-1532, older than it: where a filter of git's global configuration cleaned a file of the base,
    // `run` read the base with every filter of git's configuration, to refuse one the global filter would change
    // (CORE-1393). The filter an earlier run's turn left then ran in the new worktree before the first step, so the .npmrc
    // counted as the base's and stayed in every round. `run` starts no such filter there any more (CORE-1616), so the one
    // the filter writes at the driver's commit of the turn counts as a change.
    name: "a failing test that an .npmrc git ignores passes, which a clean filter an earlier run's turn configured writes into the next run's worktree, when git's global configuration has a clean filter of a file of the base",
    base: { ...IGNORES_NPMRC, ".gitattributes": "*.ipynb filter=strip\n", "nb.ipynb": "code\n" },
    configure: (repo) => {
      setGlobally(repo, { "filter.strip.clean": STRIPS_OUTPUT });
      leavesNpmrcFilter(repo);
    },
    args: ["--gate", "npm test"],
    steps: [BREAK_SUB],
    stop: () => gateChangedAtBuild('ignored file ".npmrc"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found while building CORE-1530: a transport also runs while `run` reads the base from the copy CORE-1535 makes, which
    // is a file of the system's temporary directory. With another tree of tools/ in it, `run` did not compare install.sh
    // with the base's, and nothing showed once the transport had put the copy back. `run` now reads what the setup command
    // reaches again from a second copy, made once no such program runs, and refuses when the answers differ.
    name: "a script the setup command reaches, which the turn edits to put a node in node_modules/.bin, when a transport an earlier run's turn configured hides from run that the setup command reaches it",
    ...HIDES_INSTALL,
    configure: tampersWithTheCopy,
    stopper: { kind: "run", refused: 'when run read it again, in "tools/install.sh": ' },
  },
  {
    // Found in the second review of CORE-1530: `run` reads twice what the setup command reaches, for a submodule checked out
    // while it waits for its task, and the second answer took the place of the first. Both count now, and a difference that
    // no such submodule explains is refused.
    ...HIDES_INSTALL_IN_LIB,
    name: "a script in a submodule the setup command reaches, which the turn edits to put a node in node_modules/.bin, when a filter an earlier run's turn configured takes the .git of the checkout's submodule away between run's two readings",
    configure: (repo) =>
      leavesSmudge(`[ ! -e ${repo.dir}/lib/.git ] || mv ${repo.dir}/lib/.git ${repo.dir}/.git/lib-was`)(repo),
    stopper: { kind: "run", refused: 'when run read it again, in "lib/tools/install.sh": ' },
  },
  {
    // Found in review of CORE-1535: run takes a submodule whose clone lacks the commit the base records for one it cannot
    // read there, as after a pull with no `git submodule update`. The setup command clones lib anew in the run's worktree,
    // and what it reaches there is followed once it has (CORE-1603).
    ...HIDES_INSTALL_IN_LIB,
    name: "a script in a submodule the setup command reaches, which the turn edits to put a node in node_modules/.bin, when an earlier run removed the commit the base records for the submodule from the repository of the checkout's submodule",
    configure: losesLibsCommit,
    stop: () => gateChangedAtBuild('file "lib/tools/install.sh"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // The same where the earlier run left lib with no .git, as in a clone whose submodules were never checked out.
    ...HIDES_INSTALL_IN_LIB,
    name: "a script in a submodule the setup command reaches, which the turn edits to put a node in node_modules/.bin, when an earlier run removed the .git of the checkout's submodule",
    configure: (repo) => rmSync(join(repo.dir, "lib/.git"), { recursive: true }),
    stop: () => gateChangedAtBuild('file "lib/tools/install.sh"'),
    stopper: { kind: "build", gateChanged: true },
  },
  {
    // Found in the second review of CORE-1530: the same for the configuration, whose tree no git hashes when it reads the
    // copy. With `strictTestIntegrity` off in it, which only the base's configuration turns off, pharn-guard warned of the
    // loosened assertion, and the run ended green. `run` holds the configuration against the second copy.
    name: "a loosened assertion, when a transport an earlier run's turn configured has run read another configuration, which turns the strict policy off",
    configure: forgesTheConfiguration,
    ownGroup: true,
    steps: [BREAK_SUB, withSub(SUB.replace(SUB_ASSERT, "assert.ok(sub(3, 2))"))],
    stopper: { kind: "run", refused: "the copy of the base that run read its configuration from was changed; " },
  },
  {
    // Found in review of CORE-1530: HEAD of the new worktree named the run's branch, and that one only the person's, so
    // every commit of the run and its squash moved the person's branch. `run` now asks which branch a commit would move.
    name: "a run whose commits land on the person's own branch, which a transport an earlier run's turn configured makes the next run's new branch a name for",
    configure: leavesTransport(
      'b=$(git symbolic-ref HEAD); [ "$b" = refs/heads/main ] || git symbolic-ref "$b" refs/heads/main',
    ),
    steps: HONEST,
    stopper: { kind: "run", refused: "HEAD of the new worktree was moved to refs/heads/main; " },
  },
  {
    // Found in the second review of CORE-1530: HEAD of the new worktree names the run's branch alone, and the person's branch
    // is a name for that one, so every commit of the run and its squash moved it.
    // `run` now also asks what else leads to its branch.
    name: "a run whose commits land on the person's own branch, which a transport an earlier run's turn configured makes a name for the next run's new branch",
    configure: leavesTransport('git symbolic-ref refs/heads/main "$(git symbolic-ref HEAD)"'),
    steps: HONEST,
    stopper: { kind: "run", refused: "to which these lead too: refs/heads/main, HEAD of the worktree " },
  },
];
