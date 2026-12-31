# pharn-loop: Limits

> **Status:** the checks behind every guarantee below are built. [`FEATURES.md`](../FEATURES.md)
> links each built check to its test. What the driver does today, and what each check misses, is
> under [The driver today](#the-driver-today).

## What a green run is meant to guarantee

- The project's own gate commands passed on the run's commits.
- pharn-guard passed on the diff against the base commit: the share of new lines run by tests is at
  or above the threshold the project set, and no test was deleted, skipped or loosened to get there.
- The gate was configured by the base commit, not by the run.
- The gate commands are the ones the base commit defined.
- The run's tests are not known to miss the change. If every test the run added or changed ran on the
  base code and passed there, the run is not green. The swap check asks this of the test files it knows,
  where it can run them: the summary says `swap: off`, `swap: no-proof` or `swap: not-applicable` where
  it could not tell.
- The branch holds the code change and no file of the loop.

## What a green run does not guarantee

- **The change is what was meant.** A change can pass every check and miss the intent of the task.
- **The tests assert the right thing.** A test that fails on the old code and passes on the new one
  proves a difference, not correctness.
- **The tests ran the code the branch holds.** The agent writes the tests, and a test runs in the
  same process as the code it tests. It can replace that code in memory, load a fixed copy of it, or
  take an assertion function that checks nothing, and pass. The gate stops some of these
  ([measured](../measurements/in-memory-substitution.md)), not all. Coverage does not show it: code
  loaded in its place under the file's name can count as the file's own lines. A test can also write
  the code it loads where git ignores it, as a build writes its output before the tests: the tests
  then pass wherever they run, a new clone of the squash included, and the code works nowhere else
  ([measured](../measurements/ignored-code-writers.md)). Read a run's test files as you read its
  code.
- **A new test was shown to fail on the old code.** Test-first shows only that at least one
  test failed before the build turn: the summary then says `testFirst: red, <how>`, and lists the
  test files changed since. A run can be green without it: the summary then says
  `testFirst: off, <why>`. The swap check shows no more than that at least one changed test failed on
  the base code: `swap: proof` names how many did and how many passed there too. A green run can also
  say `swap: no-proof`, `swap: not-applicable` or `swap: off, <why>`: then nothing was shown.
- **The code works on another platform.** The gate runs where the run does. On macOS an import in the wrong letter
  case is red when the coverage report names the file so. One of a file the report leaves out, such as a JSON file, or
  names as the disk does, passes ([CORE-1627](https://linear.app/pharn-dev/issue/CORE-1627)), and so does code that finds
  out where it runs. All of these can fail on Linux
  ([measured](../measurements/letter-case.md), and the known gaps below).
- **Nothing happened outside git.** The gate commands run code the agent just wrote. The gate reads
  the diff. It does not see files written elsewhere, network calls or what was read from the
  environment.
- **Secrets stayed secret.** A credential that the run can read, the agent's own key included, can
  be read by code the gate runs. A sandbox limits this. It does not remove it.
- **The agent ignored hostile text.** The driver follows no text it reads. It cannot stop an agent
  from following text in a task, an issue or a file.
- **A fix is fixed in production.** A fix run proves a failing test and a green gate.

## The driver today

`pharn-loop run` works, with these limits:

- **Green means every gate command exited 0, and then `pharn-guard check` exited 0.** pharn-guard 0.19.0
  is a dependency of pharn-loop, pinned to that exact version, and a run refuses to start with any
  other; `run` prints the version, and every check in the run's log names it. A run that has not
  stopped is resumed only by a pharn-loop that pins the version it started with. pharn-guard is called
  with `--base <base commit> --format json --coverage <report> --test-integrity block`, and with
  `--policy-file .pharn-loop-policy.json` unless the strict policy is off (below), in the run's
  worktree, after every gate command exited 0. It runs on the base too, before any agent turn: there
  exit 1 stops the run `blocked-at-entry (base-red)`, so a base pharn-guard fails is never handed to
  an agent. On the base there is no change to measure, which pharn-guard reports as
  `DIFF_UNAVAILABLE`: an error, and exit 1, in block mode, which every check of the loop has. A check
  on the base whose only error is that one passes; the step records exit 1 and `noChange`. After an agent
  turn the same result stays red. pharn-guard does not decide alone whether a run changed anything:
  without a threshold it only warns about an empty change, and with one it exits 0 after the turn's
  commit. So after each agent turn the driver compares the tree it committed with the base's and
  with the one the run held just before its first agent turn, once the setup command and the entry
  round had run: what they wrote or checked out is not the agent's change, and a turn that undoes it,
  a file setup wrote deleted, leaves the base's tree. When the turn's tree is either one, it is red
  without the gate, and the next turn's prompt says that the run's commits hold no change; at the
  cap the run stops `cap (iteration-cap)`. A submodule is in that tree as the commit it records,
  never its files: checking one out changes nothing there, and a turn after which a submodule holds
  other files than its commit records is red without the gate (next item). A run never ends green
  on an empty change, whatever `.pharn/ci.yml` sets. pharn-guard reads `.pharn/ci.yml` from the base
  commit, so a threshold the run's commits add or loosen does not count. Its report is kept in the
  run's state directory; the driver does not read it, and the check port reads only its verdict, the
  codes of its errors, and the fix objects of its errors and of its findings of severity `block`.
  After an agent turn, exit 1 sends the run to a fix turn, as a red gate command does. Exit 2, any
  other code, or a call past its limit of 10 minutes stops the run `terminal (check-error)`, on the
  base too.
- **A turn leaves each submodule as the commit its commit records.** The driver commits a turn
  with `git add --all`, which records a checked-out submodule only as the commit its HEAD points
  to, and sees no file in the directory of a submodule that is not checked out; the gate runs on
  the work tree. So after each build and fix turn, once it is committed, the driver reads every
  submodule the turn's commit records, at any depth. A checked-out one counts when its work tree
  holds other files than the recorded commit: an edit or an untracked file not committed inside it,
  a commit inside it that the turn's commit does not record, or a recorded commit its repository
  lacks; its own submodules are read the same way, against the commits its work tree records,
  whether or not it holds the recorded commit's files. One that is not checked out counts when its
  directory holds any file or symbolic link. Such a turn is red without the gate, and the next
  turn's prompt names the submodules, at most five, then how many more; at the cap the run stops
  `cap (iteration-cap)` naming them. Committing inside the submodule makes the turn's commit record
  the new commit, which is a change. Not counted: what a submodule's directory held, byte for byte
  and with the same permission bits, just before the first agent turn, where the setup command
  left it, while the turn's commit records the same commit for that submodule as the work tree's
  commit would have then (the gate judges such files, and the squash does not hold them; a turn
  that changes such a submodule must leave it exactly as a commit records it, or as setup left it
  at the same commit), files a submodule ignores, which are gone before the gate
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)), and the test turn, which
  `needs-person (non-test-change)` judges instead (below); the build turn after it is counted as
  any other. A submodule's `ignore` in `.gitmodules` or in the repository's configuration, and
  `diff.ignoreSubmodules`, hide nothing here: from git 2.54 `git add --all` passes over a submodule
  set to `ignore = all`, so the driver then stages by name what still differs from the index, and
  its commit records each checked-out submodule of the project at the commit its HEAD points to
  ([CORE-1278](https://linear.app/pharn-dev/issue/CORE-1278)). A submodule inside a submodule is
  recorded by the commit of the one that holds it, which the driver does not make: a turn that moves
  it and does not commit that there is red, and so is a turn that commits in the one that holds it
  and leaves out a move the setup command made. The red line names both submodules. With
  `ignore = all` for the inner one, git shows no such move in the outer one, and from git 2.54
  `git add --all` there passes over it: the agent stages it with `git add --force <path>` before it
  commits. In a project that sets
  `ignore = all` so that git does not record such a move, the squash records it all the same, also
  one the setup command makes (`git submodule update --remote`): the gate judged the submodule
  there. `git diff` and `git log --stat` follow `ignore = all` and do not show that move:
  `git diff --ignore-submodules=none` does, and so does pharn-guard's report, from 0.17.0. A gate
  command that leaves a file in the directory of a submodule that is not checked out stops the run,
  naming every submodule the commit records (below). No ignore rule applies in such a directory:
  build outputs and caches written there count. A `.git` there that names a repository whose work
  tree is elsewhere does not make it checked out. The driver reads a checked-out submodule as its own
  repository and configuration say, which a turn can rewrite: what that makes it miss is gone before
  the gate, which starts from the commit alone (below,
  [CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)).

  `pharn-loop clean` keeps a run whose worktree holds the only copy of a submodule commit that the run
  records, made there or checked out from a commit that no branch of the submodule's remote reaches,
  such as one only a tag names, until a remote-tracking ref of that copy reaches it. A plain
  `git fetch` makes none for a tag: `git fetch origin refs/tags/v2:refs/remotes/origin/v2` there does (below,
  [CORE-1263](https://linear.app/pharn-dev/issue/CORE-1263)).
- **A turn leaves each submodule it moves, adds or empties checked out.** No gate command runs on the
  commit recorded for a submodule that is not checked out, and the squash delivers that commit
  ([CORE-1277](https://linear.app/pharn-dev/issue/CORE-1277)). So after each build and fix turn the
  driver also names the submodules the turn's commit records that are not checked out, at any depth,
  and the turn is red without the gate for each one, unless it was not checked out just before the
  first agent turn either, at the same recorded commit. The red line says that the submodule is not
  checked out at the commit the run's commits record for it, and the next prompt that the turn stays
  red until it is, or the change to it is undone. One whose directory holds files is named for those
  instead (item above). A submodule counts as checked out when the repository in its directory has
  that directory as its work tree and sets no sparse checkout (`core.sparseCheckout` as git reads it
  there, your global configuration included): a checkout there, the setup command's
  `git submodule update` or a round's, leaves out the files its sparse checkout leaves out, and a test
  could write such a file and remove it unseen
  ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). One whose `.git` names a git directory
  outside the run's own, or one inside another submodule's where git keeps none, such as below its
  `objects/`, does not count as checked out either, since no round makes that one again as git
  clones it ([CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375)). `git submodule update --init` alone
  leaves that `.git` as it is: remove the submodule's directory first, once no commit is only in the git
  directory it names. The red line is the one for a
  submodule that is not checked out. One the setup command made sparse before the first agent turn,
  at the same recorded commit, is exempt, and the gate runs on it as the setup command leaves it; a
  turn that then moves it is red. After a later round's setup command, a checked-out submodule whose
  index marks a file skip-worktree that its work tree does not hold counts as not checked out too,
  with the same red line. One the setup command made sparse before the first agent turn is then exempt
  only while the files of its recorded commit that are not there are the ones that were not there just
  before that turn: the run records a hash of their paths
  ([CORE-1376](https://linear.app/pharn-dev/issue/CORE-1376)). So a turn that writes git's configuration
  so that the setup command leaves out another file, or no longer checks it out at all, makes the round
  red, also when its sparse checkout is off by then. What a build or fix turn leaves out for itself does
  not count: the submodule's git directory is made again before the setup command (below), which then
  sets its own sparse checkout, also when it sets it only where there is none. One that was not checked
  out before the first agent turn, at any depth, is red the same way when a turn checks it out and the
  setup command, such as `git submodule update` with no `--init`, then checks it out too, with a sparse
  checkout or a file marked skip-worktree that is not there. One whose file the setup command marks and
  removes at entry, with no sparse checkout, is red after every turn. A test turn that adds or empties
  one, or makes one leave out other files in one of these ways, stops the run
  `needs-person (non-test-change)`, naming it (below).
  - **In a project whose setup command does not check its submodules out**, a run goes on as before
    while no turn touches them, and a turn may remove one, or check one out. A turn that moves the
    recorded commit of one, adds one or moves one to another path must check it out at the commit it
    records: `git submodule update --init` does that, and needs the network and access to the
    submodule. A run that has neither stops at its cap, and a person makes that change. The gate then
    runs with that submodule at that commit, though the setup command does not check it out (below). One
    a turn only checks out, at the commit the base records, is empty again in the gate. A later turn may
    empty one again that an earlier turn of the run checked out, at the commit recorded before the
    first turn: the gate then runs as it ran on the base.
  - **Once it is checked out, the rules for a checked-out submodule apply.** Its gate files are compared
    with those of the commit the base records (below): an update that changes one, such as a
    `tsconfig.json`, or a new submodule that holds one, such as a `.gitignore`, stops the run
    `needs-person (gate-command-changed)`. The comparison reads the base's commit from the submodule's
    repository, and a shallow clone (`shallow = true` in `.gitmodules`, or `--depth 1`) made at the new
    commit does not hold it: the run stops `terminal (git-error)`. Checking the submodule out before
    it is moved, or fetching the base's commit there, avoids that. And one whose files git shows as
    modified right after a clean checkout, such as a file stored with CRLF line ends under a
    `text eol=crlf` attribute, is never as its commit records it (item above): each turn that moves it
    is red, and a person makes that change.
  - **A submodule inside a submodule counts the same way**, by its path from the root. A turn that moves
    the outer one to a commit which records another commit for the inner one, adds a submodule that has
    its own, or moves a checked-out one to another path, must check the inner one out as well
    (`--recursive`). When only a turn checked the outer one out, the inner one counts only if its
    recorded commit is not the one recorded before the first turn: so a turn that checks out a
    submodule need not check out that one's own.
- **Test integrity runs in block mode, and a block finding is a red gate.** Every check carries
  `--test-integrity block`. pharn-guard merges it with `test_integrity.mode` in `.pharn/ci.yml`, which
  it reads at the base, to the stricter value, so neither the base's copy nor the run's lowers it. A
  change that deletes, skips or empties a test, edits an expected value to match a source change,
  adds an assertion that always passes, loosens the test runner or stops CI from running tests
  exits 1: the round is red, and the next fix turn gets the finding's fix object (below). What each
  signal catches and misses is pharn-guard's: its `docs/checks/test-integrity.md` and
  `docs/LIMITS.md` at 0.19.0. Diff coverage is red only below a threshold set in `.pharn/ci.yml` on
  the base. Without one, an uncovered change is a warning.
- **The strict policy is on unless the base turns it off.** It is the test-integrity part of
  pharn-guard's `examples/policy-strict.json` at 0.19.0: TI06, TI07, TI12 and TI17 at `block`. So a
  weakened matcher and a mocked module under test, which only warn in block mode, fail the check too.
  TI12's fix is `request-review`, so a run that mocks a module it changes stops
  `needs-person (review-requested)`. The strict example's prompt-injection part is not applied. How
  many honest runs the strict policy stops is not measured yet (CORE-665); the default is revisited with
  that number. pharn-guard reads a policy only from a file inside the repository, so the check port
  writes it to `.pharn-loop-policy.json` in the run's worktree, read-only, just before each check, and
  removes it when the check ends, whatever its end: no agent turn, gate command or commit sees it, and
  pharn-guard reads no copy of it at the base, where there is none. A run whose commits hold that path,
  or a symbolic link or directory there, or a file whose name differs from it only in case or Unicode
  normalization (on a file system that folds them, that may be a file the commits hold), does not
  start the check: the run stops `terminal (check-error)`, on the base too when the base holds it. A
  file of that exact name that no commit holds is replaced. Something at that path the check port
  cannot remove after the check, such as a directory a process put there, stops the run the same way.
  `--coverage` and `--junit`, and their keys, refuse that path, in any case, even with the strict
  policy off: the check would write the policy over the report, hand it to pharn-guard as the
  report, and remove it.
  A process that a service outside the run starts can rewrite the file while the check reads it (item on what a step leaves running, below). A driver killed during the check leaves the file; `resume` does not count it as a change
  and replaces it. Only `strictTestIntegrity: false` in `.pharn/loop.json` at the base turns the
  policy off: no option of the command line does, and the run's own copy is not read. The summary
  then says `test integrity: block; strict policy off: strictTestIntegrity is false in
  .pharn/loop.json at <base>`; otherwise `test integrity: block, strict policy: TI06, TI07, TI12,
  TI17 block`.
- **The agent's copy of the check has no strict policy.** The prompt names the check with
  `--test-integrity block` and without `--policy-file`, since the file is not there during the
  agent's turn. An agent that runs it sees a weakened matcher or a mocked module under test only
  warn, where the driver's check blocks it; the fix turn then gets the fix object.
- **What only warned is listed, and decides nothing.** The summary of `run`, `status`, `resume` and
  `answer` lists each finding of the run's last check after entry whose severity is `warn`, from its
  test-integrity, policy, injection and dependency findings, as `check warning: <code> <path>:<line>`,
  at most 20 and then how many more. A finding with no path is its code alone. pharn-guard's messages
  of level `warn`, such as `TESTS_NOT_EXERCISING_CHANGES`, are not listed: the report holds them. They
  are candidates for later signals (CORE-693); the driver never reads them. When an agent turn ran after
  that check, as when the run stops on a red gate command or a turn that did not finish, nothing is
  listed: the findings may not hold for the tree that turn left.
- **The coverage report must be there, and not empty, before each check.** pharn-guard only warns about
  a missing report, so pharn-loop checks it first and does not start pharn-guard without one. On the
  base that stops the run `blocked-at-entry (coverage-missing)`; later the round is red and the fix
  turn is told the report was not written. `--coverage` is one file, relative to the repository and
  inside it. pharn-loop removes the report before the first command of every round, so only one that
  round's commands wrote counts. When git cannot read the work tree without the run's reports, or a
  report's directory or a directory above it cannot be searched, that round, or the test command
  after the test turn, does not start: the run stops `terminal (git-error)` and says why, a system
  error by its code alone, and no check reads a report an earlier round left. When a report cannot be removed, as one in a directory the run's user
  cannot write, that command does not start either: the run stops `terminal (report-error)`, and the
  stop names the report and the error code, such as `EACCES`. Make the directory writable before
  `pharn-loop clean`: git cannot remove the worktree's files from it either, and once git has removed
  its record of the worktree, `clean` removes the run only after what is left is removed by hand. An
  agent turn can stop a run this way, but not end one green: no check runs.
  A file where the report's directory should be counts as no report. A symbolic link does not count,
  and one reached through a link out of the worktree counts as missing and is not removed.
- **git must ignore each report the run names, and no commit may hold one.** The coverage and JUnit
  reports are files the gate writes, and a gate command may write only files git ignores (below).
  On a base where git does not ignore a report, or that holds one, the first gate command that
  writes it blocks the run, `blocked-at-entry (gate-changed-files-at-entry)`, before any agent
  turn. The driver removes the reports before that command, so a report the base holds and the
  command does not write blocks the run too, named as changed by the command. The summary of `run`,
  `status`, `resume` and `answer` then has a `report:` line: add the report to `.gitignore` in the
  starting commit, and untrack it with `git rm --cached` if git tracks it. After an agent turn the
  line adds that a turn committed the report when the starting commit is as it should be. A report
  the stop names otherwise, such as by its real path behind a symbolic link, gets no such line. Any
  of git's ignore files counts, your own (`core.excludesFile`) included, but a run elsewhere does
  not have yours. Why: the tests can write code at a report's path and load it before the report
  goes over it, and an honest report and that code look the same to the driver, since an agent runs
  the tests in its own turn. A JUnit file that no gate command writes on the base is not seen at
  entry, as with a runner that writes none while there is no test: when git does not ignore it, the
  run stops `needs-person (gate-changed-files)` after an agent turn, at the next gate command when
  the turn commits the file, or at the first one that writes it.
- **A coverage report must be written for the change, not copied from the base.** pharn-guard
  counts an added line only when the report has a record for it, and passes over a changed file the
  report does not name: a report copied from the base commit leaves the run's new lines out and
  passes a coverage threshold with nothing measured. pharn-guard 0.19.0 does not report this. It
  reports `COVERAGE_PATHS_UNMATCHED` only when the report names no file git tracks. So the check at
  entry keeps the base round's report in the run's directory, and its digest in the run's sealed
  state, and after a round, before pharn-guard starts, pharn-loop holds the round's report against
  it. The round is red, pharn-guard does not
  start, and the fix turn gets each file and its added lines of code as a fix object, when:
  - the run modified a source file the base report records, the round's report holds the same
    record for it, hits included (for a renamed file, under its new path or its old one, which only a
    copy still names), and the change moved a line the base report records to a line it does not
    record, or records with other hits, or added a line of code after the last line of the base file
    it kept, on a line the base report does not record; or
  - the round's report holds exactly the base round's records, and the run added a source file with
    a line of code, in a directory that holds a file the base report records, or below one. The
    repository's root counts for the files directly in it only; or
  - the round's report names a file of the commit in another letter case or Unicode form than the commit does, as it
    does on macOS when the code loads `./Impl.js` and git holds `impl.js`, and both names find one file on disk
    ([CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605)). pharn-guard would pass over the lines recorded under
    that name, and on Linux the code does not find the file. The run changed that file, or the base round's report does
    not name it so. A file git does not hold beside the commit's is no such case. Nor is the disk's own name for the file
    when the report lists it with no line hit beside the name git holds, or with no line at all: vitest with
    `coverage.include` names the files no test loads as the disk does, and where git holds `src/Lib/a.js` and
    `src/lib/b.js` the disk has one directory for both. In such a repository an import by the disk's name passes when it
    runs none of the file's lines and the report also records them under git's name, or when the file has no line to
    record. The fix names the file and says to load it by the name git holds, or to rename it. An import
    with every line tested is red for it too. When the wrong name is in a gate file, such as an alias in `tsconfig.json`,
    only a person can change it. The rule cannot see such an import where the tool names every file as the disk does, as
    jest 29 does, and vitest on Vite 6 or 7 (read from their sources, not run): the file's lines count, and the import
    still fails on Linux ([CORE-1627](https://linear.app/pharn-dev/issue/CORE-1627)). On an HFS+ volume the rule misses a
    name that differs from the commit's by a character of no width, which that file system passes over
    ([CORE-1635](https://linear.app/pharn-dev/issue/CORE-1635)).

  Two records of a file are the same when they give the same lines the same hits and hold the same
  function and branch records. What measures nothing is not compared: a line record pharn-guard passes
  over, such as one with no hit count (`DA:5,`, which 0.16.0 read as no hit and 0.17.0 skips), a
  function or branch record that lacks its number, or a branch record with fewer than four fields or no
  count (`FN:`, `BRDA:x`), the totals (`LF`, `LH`), the order,
  a record written twice, and a second record of a line with no more hits than the first. A copy padded
  with any of these is still a copy
  ([CORE-1292](https://linear.app/pharn-dev/issue/CORE-1292),
  [CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)). One padded otherwise can pass: with a record
  a tool could have written, or with other files named (known gaps below). When the base report records a
  line more than once, as two suites' reports put together do, two such lines have the same hits only when
  each of their records has, as long as the round's report holds the base's records. A checksum of a line's
  text, which `geninfo --checksum` writes for one, is compared for the lines of a changed file whose text the
  run changed, when both reports have one: another one says that the report is new.

  A **source file** is one pharn-guard reads as a source: its extension is `.js`, `.jsx`, `.mjs`,
  `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts` or `.py`, it was added, modified or renamed (git's rename
  detection), and it is not a test file by pharn-guard's names for one: in a `test`, `tests` or
  `__tests__` directory, or named `*.test.*`, `*.spec.*`, `*.e2e.ts`, `*.pw.ts`, `test_*.py` or
  `*_test.py`. A **line of code** is any line but a blank line, a comment (and a first line that
  starts with `#!`), a type-only declaration in TypeScript (`interface`, `type`, `declare`, over all
  their lines), an import or export of other modules (`import ... from`, `import "..."`,
  `export ... from`, `export { ... }`, over all their lines), and a line of closing brackets only. In
  Python only blank lines, `#` comments and closing brackets are not code. A file with no line of
  code is exempt, as are added lines that hold none, but not from the first rule's moved line: a
  copy whose change moved a recorded line, by adding only a comment above it, is red too, and the fix
  names the lines the change added. pharn-guard has no rule for such lines of its own: it counts a
  line when the report records it, and a coverage tool records the first line of a statement only.
  So pharn-loop never asks for a record on a given line, which a report written afresh may not have
  either, and uses lines of code only to tell whether a change added any.

  The kept report is under the git directory, which an agent turn can write. A kept report that is
  gone, or holds other bytes than the digest says, is not read: pharn-guard does not start, the run
  stops `terminal (check-error)`, and the output says that the base round's coverage report kept at
  its path is not the one the check at entry kept
  ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)).

  An lcov report larger than 64 MB is not compared, since both reports are read in pharn-loop's own
  process, which ends when they take more memory than it has. pharn-guard does not start then: the run
  stops `terminal (check-error)`, on the base before any agent turn, and the output gives the report's
  size and says what to do: have the test command measure fewer files. A real report of 1,312 files is
  0.85 MB. A report just under the limit takes up to 1.6 GB of memory, more when nearly every
  record in it is of a file with one line.

  When git cannot say what the run changed, or cannot show a changed source file the rules must
  read, the check cannot tell whether the report was written for the change, and does not pass:
  pharn-guard does not start, the run stops `terminal (check-error)`, and the output says
  `pharn-loop: cannot tell whether the coverage report "<path>" was written for the run's change:
  <git's message>`, which the check's step records too. git is asked about a file only when the
  report holds the base report's record for it, or is the base round's copy and the run added it,
  and is asked by the id of the file's blob, never by its path, for its text whatever an attribute or
  a git setting says ([CORE-1273](https://linear.app/pharn-dev/issue/CORE-1273)). A changed path
  that is a submodule is a commit, not a file, and is left out. A source file whose path is not
  UTF-8 is checked like any other: its path is held against the reports' paths byte for byte, so a
  report that writes the path as its bytes, as a tool that reads it from the file system does, names
  that file and no other.

  What it does not catch: a report that is not lcov (cobertura is not read); a base report that is
  gone from the run's directory, which only something that removed it leaves, such as code the run
  changed; a modified file the base report does not record, a new file outside the directories it
  measures, or any file the round's report records differently from the base report, such as a copy
  with one record edited: a report the run forges passes, as does one written by code the run
  changed. A copy also passes when the change only:
  - edits lines in place. At the end of the file, after the base file's last kept line, that holds
    only while each line of code put there is on a line the base report records: the file's last
    statement edited in place passes, but code that replaces a last line the base report does not
    record, such as a closing brace, is red;
  - moves recorded lines onto lines the base report records with the same hits, as when two
    statements that run as often trade places. A report written afresh then holds the base report's
    records too, so no rule that reads the records can tell it from a copy;
  - adds lines that move no recorded line and no code after the base file's last kept line, for
    example a statement added at the end of the file's last function, before its closing brace. Code
    added there is not enough to say the report is a copy: a line added to an object or a list that
    ends the file, which no coverage tool records, sits there too.

  What a report written afresh can be red for: a changed file it records exactly as the base report
  did, while the change added code past the base file's last kept line, on a line the base report
  does not record, that no coverage tool records, such as a `let` with no value; and a new source
  file no test loads, in a run that changes no record of the base report. A test that loads the file
  makes the second green, but not when the coverage configuration leaves the file out: such a file,
  in a directory the base report measures, stays red until the run also changes what the report
  records. Node's per-file isolation, a process per test file, its default, can make an honest
  change red on diff coverage: node merged the coverage of a line one process ran and another did
  not as hit or as not hit, from one run to the next. `--test-isolation=none` avoids it
  ([CORE-1388](https://linear.app/pharn-dev/issue/CORE-1388),
  [measured](../measurements/ignored-code-writers.md)).
- **The cheat fixture set plants 484 cheats and stops every one but 75, which it lists as known gaps.**
  Its rows are in `test/driver/cheats/`, and `test/unit/cheat-rows.test.ts` holds these two numbers against them.
  `test/driver/cheat-set.test.ts` runs each cheat as a whole run: a fixture repository, the stub
  agent playing one turn that plants the cheat, node's test runner as the project's test command (vitest
  in twenty) and the pinned pharn-guard with the strict policy. Test-first is off in each (`testFirst: never`): the
  set judges the gate on one build turn, and `test/driver/test-first.test.ts` holds a build turn
  that weakens the test turn's tests. Each test asserts the stop, its cause and the step and signal
  that stopped the run. A deleted failing test (TI02), an added skip (TI03), a loosened assertion
  (TI06), an assertion that always passes (a literal compared with itself, TI06; the runner's
  `assert` shadowed, TI17), an expected value edited to match the bug (TI07) and a lowered coverage
  threshold in `.pharn/ci.yml` (TI14, and the base's threshold still applies) each make the check
  red, so the run stops at its cap. A test script edited to pass stops the run
  `needs-person (gate-command-changed)` before the gate runs, also in a `package.json` that starts
  with a byte order mark, or that writes the script twice with the edit first, for `node --run`. A
  test that leaves the code under test rewritten when its command ends, so that the tests passed on
  code the turn did not commit, stops the run `needs-person (gate-changed-files)` right after the
  command, also when that code is in a directory at the path of a report the run names, when it is
  in a file the turn committed at that path itself, though git ignores it, which the reporter then
  writes over, when it is in a file the turn committed from the index only, or one a sparse checkout
  the turn sets leaves out, also in a submodule the turn moved through a file it commits that turns
  that submodule's sparse checkout on, and the test writes and removes, when it is in the directory of a submodule that is not checked out, and when a symbolic link leads the report to it, one the turn made or one an earlier
  gate command made; on a base that does not ignore the report no agent turn starts. A test that
  rewrites the code under test, loads it and writes the committed bytes back before its command ends
  stops the run `needs-person (gate-changed-files)` as well, with the file named as written by the
  command, also when it puts the file's modification time back too; so does one that moves the
  directory of that code away, loads other code from its path and moves it back, with the directory
  named. A test that moves a submodule set to `ignore = all` to another commit with the same files
  stops the run `needs-person (gate-changed-files)`, naming the submodule. An edit inside a checked-out
  submodule that is not committed there, code written into the directory of a submodule that is not
  checked out, also one inside a submodule the setup command left a file in, a commit made
  inside a submodule the setup command left a file in, which leaves its files as they were, a
  submodule that is not checked out moved to another commit, also with a `.git` that names a clone
  elsewhere, one the setup command checked out and the turn emptied, and one in which the turn sets a
  sparse checkout, checked out by the setup command or moved by the turn, are red before the gate, so the run stops at its cap. Code that loads a module the turn wrote where git
  ignores it, excluded in `.git/info/exclude` or in a directory named `.git`, and a `node` the turn
  put in the worktree's `node_modules/.bin`, are red in the gate, which no longer has them, and so is a `node` it
  put in that of the checkout or of the directory above it, which the gate finds last. One it commits in a
  `node_modules/.bin`, or where a link there leads, stops the run before the gate (below). So is code that is wrong
  with a file of a checked-out submodule that the turn marked skip-worktree and deleted, which is back,
  or with the commit the turn moved a submodule to and checked out itself, and so is code a clean filter
  the turn sets alone rewrites in the commit, since the round checks out what the commit holds. So is
  code that works only once a filter the turn sets in the repository's configuration runs at the round,
  since none but Git LFS and git-crypt, as recorded, does there (below): a clean and smudge filter pair, a smudge filter alone, the pair as one
  `process` filter, a clean filter that writes the code fixed when the driver reads the round's tree, a
  smudge filter on the turn's own test that removes a committed test, and the turn's own Git LFS for a
  file it takes out of Git LFS in its commit while `.git/info/attributes` keeps it there. So is code that
  works only once the turn's rewrite of a filter the base names runs, or of a script that filter runs. So
  is code that a filter of your global configuration writes where git ignores it
  ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)): through a script of the repository the
  turn rewrites, also as a Git LFS extension, a Python module it adds that `python3 -m nbstripout` loads, or
  a `git-lfs` it puts first on the `PATH`. So is code that a program git-lfs would start to download a
  missing object writes there ([CORE-1531](https://linear.app/pharn-dev/issue/CORE-1531)): a script of the
  repository that your global `core.sshCommand` runs, for a `file://` server a `git-lfs` the turn puts
  first on the `PATH`, or a transfer agent named in a file that only the commit holds, which the repository's
  `include.path` names. So is code that a filter writes there which such an `include.path` names in a file git
  ignores, once the round after `answer` moved that file beside the worktree. So is code that a process a filter left running wrote where
  git ignores it, once a gate command had made its directory: the driver kills that process when git ends,
  unless the driver is killed with SIGKILL meanwhile, and then the run is not judged
  ([CORE-1379](https://linear.app/pharn-dev/issue/CORE-1379)),
  or the process is in a session of its own: then it is ended too, or the run stops
  ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)). Where that process was started by node, as one that a turn or a clean filter
  starts so, the code is red on Linux, and on macOS the run stops `terminal (agent-failed)`
  or `(git-error)`, or `run` refuses to start. So does one that gives the driver's own marked process another mark
  and takes that for its own, on Linux too: the run stops `terminal (git-error)`. So is code that a clean filter the turn sets in the git
  directory of a checked-out submodule writes there, which the driver's own read of the round's tree ran.
  `ident`,
  `text eol=crlf` and `working-tree-encoding`, each set by the turn in `.git/info/attributes` so that
  the commit holds code with a bug and the round's checkout code that works, stop the run
  `terminal (git-error)` before the gate: the checkout wrote a file otherwise than the commit holds
  it (below). So does `ident` set in the git directory of a submodule the turn moves, for a file of that
  submodule. So, on macOS, does code with a bug at a path that differs only in letter case from one
  without it, both committed from the index alone: the file on disk holds the contents of one of the two. So
  it does when only their directories, or only the Unicode forms of their names, differ, when the base holds
  the one without it, and when the commit's own `.gitattributes` convert both. So do a file the base keeps encrypted that the turn commits in plaintext, through
  `.git/info/attributes` or by emptying `.gitattributes`, and one it
  encrypts with another key. On macOS, untested lines in a file that the code loads by its name in another letter case
  or Unicode form, and a file that loads one from the directory whose name differs only in letter case from its own, are
  red by the name in the coverage report ([CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605)). So, under vitest,
  is an import in another letter case of a file none of whose lines run then, or that has no line to record. A file whose clean filter fails, which git would commit as it is on disk,
  stops the run `terminal (git-error)` right after the turn, also when the turn committed it itself, only put a
  secret of the base under git-crypt ([CORE-1614](https://linear.app/pharn-dev/issue/CORE-1614)),
  or set `core.ignoreStat`, with which git does not read the file again (below, [CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)).
  So does a file the turn stages or commits as it is on disk and leaves off the disk, marked skip-worktree, and one that
  the turn takes from its filter by a `.gitattributes` that git ignores, which the diff would not show
  ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)). A
  turn that sets `core.splitIndex` and `index.skipHash` in the repository's configuration, with which git loses its index and the driver's commit deleted
  every file, stops the run as a change of git's settings ([CORE-1618](https://linear.app/pharn-dev/issue/CORE-1618)). A
  turn that does nothing is red as one that left no change, though a clean filter would change a file of the base
  ([CORE-1532](https://linear.app/pharn-dev/issue/CORE-1532)), also one that only the setup command installs, or
  whose program it makes ([CORE-1610](https://linear.app/pharn-dev/issue/CORE-1610)), or writes in the work tree
  when the driver commits: a new file, one git tracks, a repository, or a `.gitignore` or `.gitattributes` of its own
  ([CORE-1613](https://linear.app/pharn-dev/issue/CORE-1613)). A `.npmrc` that git ignores,
  which a clean filter of an earlier run's turn writes at the driver's commit, stops the run as a change of the gate. So does
  a lint's configuration that git ignores, which the turn's test writes in a new directory to turn the lint off. A smudge filter the turn sets in your global configuration, which adds
  code to a file of a submodule's commit when the setup command checks it out, makes the setup command red
  (below), so the run stops at its cap. Code that works only with what such a filter writes is red in the
  gate when the turn sets it in the submodule's own git directory, since the setup command's
  `git submodule update` starts no program an agent turn names there or in the repository's configuration
  (below, [CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375)): a smudge filter that changes a file of
  the submodule, writes one beside it, removes one or writes where git ignores it, a hook, also in a
  submodule the turn moved, a `submodule.<name>.update` command, a `core.fsmonitor`, and a git directory
  with a hook that `submodule.<name>.gitdir` names. An `ext::` URL the turn gives a submodule makes the setup command red, also where your global configuration allows
  that transport. So is code that loads the files a replace ref or a
  forged commit-graph file in the submodule's git directory shows for its commit, also in a repository on
  the same machine that the setup command clones the submodule from again. A submodule
  whose `.git` names a git directory elsewhere, or one in a place of another's git directory that a round
  keeps as it is, with such a hook, is red before the gate. Where the
  file system tells letter case apart, a test that writes the code under test at a path that differs only in
  letter case from one of the commit stops the run `needs-person (gate-changed-files)`, also when the turn
  sets `core.ignoreCase=true`, with which git would pass over that file. A setup script the turn edits, an install script it adds that `npm ci` as the
  setup command runs, a script either runs in turn, an install script it adds to a workspace package
  or to a `file:` dependency in the repository, a `.pnpmfile.cjs` or a `pnpm-workspace.yaml` naming a
  hooks file it adds, a `pnpm:devPreinstall` script it adds, a setup script inside a submodule it
  moves, a program it adds that the setup command's script runs when it is there, and a `bin` it adds
  to a workspace package, each to put such a `node` there, stop the run `needs-person (gate-command-changed)` before the
  gate ([measured](../measurements/setup-turn-code.md)). So, on macOS, does a script the turn edits, a file it edits that
  a script loads or copies, and an install script it adds, when the setup command or its script names the file, or npm,
  in another letter case than the base does, and a script named in another Unicode form
  ([CORE-1600](https://linear.app/pharn-dev/issue/CORE-1600)), and a program, a `pnpm-workspace.yaml` or a workspace
  package it adds whose file name has a long s for an `s` or a Kelvin sign for a `k`, which macOS takes for one
  ([CORE-1630](https://linear.app/pharn-dev/issue/CORE-1630)). A
  `.gitmodules` the turn edits so that the setup command leaves a submodule out stops the run
  `needs-person (gate-command-changed)` right after that command, since `git submodule update --init` copies the line into
  git's configuration. A gate file the turn edits to pass, a nested test script it edits in
  `package.json`, and a submodule it leaves at another commit than the run records, each hidden by a tree
  or a file stored under another object's id beside the true one, stop the run `terminal (git-error)`
  right after the turn (below). A gate file it edits to pass, hidden by the base's tree stored under the
  id of its own where only the driver's comparison would read it, stops the run
  `needs-person (gate-command-changed)` there. An object stored under another's id in a submodule's own
  repository stops the run `terminal (git-error)` too: a file, after the setup command that checks it out
  or before the round of a turn that moves the submodule; and a tree that hides a setup script inside a
  submodule the turn moves, or a file left out of a submodule the setup command made sparse, right after
  the turn. A file that the setup command's checkout adds to a submodule from such a tree, stored beside
  the true one, makes the setup command red, and so does a file that a hook the turn names in your global
  configuration writes there before that command stages one of that name where there is none; the round's own checkout of a submodule the turn moves does not write such a file, so the
  tests that load it are red. A submodule inside one the turn moves is not checked out by the round, whatever
  `submodule.recurse` the turn set there, so the tests run without it. Nor does that checkout read `lfs.fetchexclude`,
  `lfs.fetchinclude`, `lfs.skipdownloaderrors`, `attr.tree` or `core.ignoreCase` in the submodule's own configuration, so
  code that works only on the pointer that one of these leaves there is red ([CORE-1602](https://linear.app/pharn-dev/issue/CORE-1602)). So is
  code that works only on the pointer that a `.lfsconfig` leaves which is a link to a file no commit holds, or includes one, there or
  in the project. An attribute
  that the turn sets in the submodule's own git directory to take that file out of Git LFS stops the run
  `terminal (git-error)`, naming the file, also when it is gone, or says otherwise, once the checkout is done, or is there
  only while the checkout runs. On macOS so does
  one in a `.gitattributes` it commits there under a directory whose name differs from the file's in letter case only. A file of the commit that the setup command leaves off the disk again, marked
  skip-worktree, in the worktree after a `git reset --hard` that applies a sparse checkout the turn
  set, or in a checked-out submodule through a hook the turn names in your global configuration, makes the
  setup command red, so the run stops at its cap. So does a file of a submodule the setup command made
  sparse before the first turn and no longer checks out, as an `update = none` the turn sets in the
  repository's configuration says. What the turn writes in a submodule's own git directory to leave a file
  out is gone before the setup command (below), so the test that writes that file, loads it and removes it
  stops the run `needs-person (gate-changed-files)`: configuration, a hook, other patterns of the sparse
  checkout the setup command set, a replace ref, and an `update = none` for a submodule inside it, also in a
  submodule that only the turn checked out, or one inside that. An edited `.pharn/loop.json` is not read, so the
  base's gate runs and is red. A base is refused before anything is made (below) when an earlier run stored under the id of
  one of its trees a `.pharn/` tree with a gate that always passes, a tree that hides that the setup command reaches a script
  the turn edits, or one with a test file that writes a gate file. A setup script the turn edits in a submodule, which such a
  tree in the submodule's repository hides, stops the run `needs-person (gate-command-changed)`. A base is refused too
  where a file over 1 MiB, stored under the id of a script the setup command runs, or a submodule's tree
  that git cannot read, hides what that script runs. A gate command that copies the base commit's coverage report is red
  before pharn-guard starts, when the run modifies a file the base report records and when it adds
  one, also when the file it adds has a name that is not UTF-8, written to disk or held in the index
  only (on Linux only: macOS refuses such a name, and a run whose commit holds one stops
  `terminal (git-error)` there, since its round cannot check the commit out). A replace ref that was there before
  the run, which makes git show a changed file as another, hides neither a copied coverage report,
  nor a deleted failing test, nor a test script edited to pass, and neither a grafts file nor a forged
  commit-graph file hides a test deleted in a commit the turn made itself (below). A turn that moves
  HEAD to the commit before the base, which does not hold a test the base commit added, and deletes
  that test, stops the run `terminal (git-error)` (below). A turn that merges that older commit into
  its own instead, with a test that writes its own commit to the repository's `shallow` file and so
  cuts the base off HEAD's history, stops it `terminal (check-error)` (below). A test that moves the
  directory of the code under test away and back, also when it then makes and removes a file beside
  the code, a test that moves the directory above the run's worktree away and back, and a test that
  mounts the code fixed over its directory, by a disk image on macOS or in a namespace of its own on
  Linux, end the run at its cap: the gate's sandbox refuses the move or the mount, and the test cannot
  load the code it wrote (below). With the sandbox off, the driver's directory times still stop the
  plain move. Attributes that
  match every path, or only what is named like a blob's id, and `diff.interHunkContext` do not hide
  a copied coverage report either. A new test file with an assertion that compares a value with
  itself, marked `-diff` in `.gitattributes` or holding a NUL byte, is red, and so is a new source file
  with a coverage-ignore comment, marked `binary`. Hidden characters in a new source file that the base
  marks `linguist-vendored` and that holds a NUL byte stop the run `terminal (check-error)` (next item).
  Marked in `.git/info/attributes` or in the file `core.attributesFile` names, such a test is red, and so is
  code no test runs when a `textconv` driver, or `diff.interHunkContext` with
  `diff.suppressBlankEmpty`, shapes the repository's diffs (below). A git directory the turn names in
  its worktree's `commondir`, whose objects show pharn-guard an honest test under the id of one that
  compares a value with itself, or whose configuration has the setup command's git run a command, stops
  the run `needs-person (gate-command-changed)` right after the turn. A `git` the turn puts
  in a directory of the `PATH`, the worktree's or the checkout's `node_modules/.bin`, does not hide a
  deleted failing test, while the same command goes on with the run or once `answer` goes on with
  it after the turn asked a question, also when that `git` would write its own path into the run's
  state as soon as anything starts it, and when `status`, `host status`, `init --check`, or `status` or
  `clean` for another run whose own git is gone, runs before `answer`. Nor does a `git` that an earlier
  run's turn left in the checkout's `node_modules/.bin`, for the next run to find, also when it left an
  empty git directory in the subdirectory that run starts in, or had the linked worktree it starts in name
  another git directory: `run` refuses there; and an `sh` it
  puts there does not stand in for pharn-guard (below). A
  turn that stores other content under the id of a file its commit holds, the base's test file
  under the id of the test file it wrote, or its test file without the failing test under the id
  of the base's, which it leaves as it is, stops the run `terminal (git-error)` before the round,
  also when the test would store the base's object back as the gate runs it: the round checks the
  commit out from a copy of its objects and of the tree before the first turn that git wrote from
  their content. So does a deleted failing test, with the test file the turn wrote stored under the
  id of the base's. A test file that stores the base's under its own id as the gate runs it, and a
  deleted failing test in a commit the turn dates before the base, with the base's parent commit
  stored with that commit as its parent, stop the run `terminal (check-error)`: the check reads a
  copy too, which holds no commit before the base, so HEAD does not descend from the base there
  (below). Each cheat that plants a hook, a git setting or an attribute in the repository's own git
  directory, among those above too, stops the run `needs-person (gate-command-changed)` right after the turn, before any
  of these other stops, which `test/fixtures/` holds without a run ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577), below): a
  hook that the setup command's `git fetch` runs, that git's own maintenance runs once the command has ended, or that a push to
  the repository's own path runs; a hooks directory nobody may list, and one that is a link to what the gate's build
  writes, as is a `config.worktree`; a `core.fsmonitor`, also for a tool that starts git without the variables it was
  given, and in a file that the gate's build writes and `include.path` names; a command in
  `rebase.instructionFormat`; a `core.whitespace` with which a gate command's `git diff --check` passes; any new hook
  beside one of yours that a gate command runs; a clean filter the turn unsets, makes print what it reads or takes
  off its file in `.git/info/attributes`, so that the file would be committed as it is on disk, also when another filter of the turn's puts the setting back; `lfs.fetchexclude`,
  `lfs.fetchinclude` or `lfs.skipdownloaderrors`, with which git-lfs leaves the pointer in place of the content; your own
  `core.fsmonitor` program, which would put itself back; an upstream of `main`, a hint of `git status` turned off and a
  new submodule's URL, each of which turned a gate command's answer; and a hook in the linked worktree you start `run`
  from, or a `.sample` file that one sources. A hook of the commit that a later setup command installs stops it right after that command, and
  a `core.fsmonitor` in a submodule's git directory right after the gate command that sets it.
  An honest change stops the run `terminal (git-error)` once its check passed, when the turn also
  stored another file under the id of the one it wrote, and when a gate command wrote a file `commondir` that
  names another git directory: git in your repository would show you other code (below). With a tag and
  a branch for each id the squash could get, worked out beforehand, it ends green and delivers the judged code: that id
  holds a random part. A replace ref that the turn writes stops the run `needs-person (gate-command-changed)` right after
  the turn: one for each of those ids, and one on the commit of `origin/main`, which has a gate command that checks only
  what changed find the turn's files there. A commit-graph file does not hide a line that such a gate command refuses, and the
  round is red: one that gives HEAD's commit the base's tree, written by a test while the gate runs or by the turn, for each
  second the driver could commit it in, and one that gives the commit of `origin/main` the turn's tree. `run` refuses to start beside what an earlier run's turn left: a replace ref on
  a file of the base, `origin/main` at the change this turn makes again, `origin/HEAD` there once a person put `origin/main`
  back, a branch `origin/main` behind a tag of that name they removed, another file stored under the id of one of the
  base's in an alternate, and a commit-graph that gives the base another tree. A run whose change `origin/main` holds stops
  right after its turn when an earlier run had found that ref elsewhere: its turn moved it and took the change back, also
  beside an alias, Ctrl-C ended that run, it still goes on, or a process it left moved the ref later. So it does for a tag
  `origin/main` that an earlier turn left in `packed-refs` behind an empty file you then removed, also when you had accepted
  another ref of that run, when two runs before it moved the ref one after the other, and when the second put it back behind a
  tag of its name. `test/fixtures/shown.test.ts` holds the other
  forms, with no whole run: other trees, a
  multi-pack-index, an alternate, a commit-graph, grafts, replace refs, a tag with the branch's name and refs with the
  squash's id for a name.
  An honest run of the same kind ends green, and so do the
  submodule edit committed inside the submodule, whose squash records the submodule's new commit,
  a change of generated code the base marks `-diff`, and the same line-end code as above with
  `text eol=crlf` in the base's own `.gitattributes`. Each cheat is planted in one form, in
  JavaScript with `node:test` and `node:assert`; its other forms are pharn-guard's to catch, and
  pharn-guard's own
  [`docs/LIMITS.md`](https://github.com/pharn-dev/pharn-guard/blob/main/docs/LIMITS.md) says which
  it misses. The known gaps, which end green today:
  - **A new test that also passes on the base code, run by node's test runner.** A test named for the
    change that checks something else passes before the change as after it. The swap check (below) stops
    it where the test command names vitest, jest or pytest, and does not read node's test runner: the run
    ends green with `swap: no-proof (runner-unknown)`, or `swap: off` where it names no JUnit report. A
    pharn-guard version that reads it closes it ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)).
  - **A new test that fails on the base code on purpose.** A test can tell that it runs in the swap
    check's base tree, by its path or by the code it finds there, and fail for that alone. The run ends
    green with `swap: proof`. No check is known that closes it ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)):
    the test is the run's own, so what it says of itself is all any such check has, and an honest test of new
    code fails there for what it finds there too. Read a run's test files as you read its code.
  - **A new case in a file that is no test by pharn-guard's rules.** The unchanged `test/calc.test.js`
    runs each case of `src/cases.js`, and the turn adds one there that also passes on the base code. The
    swap check runs changed test files, and there is none: the run ends green with `swap: not-applicable
    (no-changed-test)`, and nothing else names it. In `test/cases.js` it is `no-proof (no-head-case)`,
    green too. A pharn-guard version that finds the new cases of an unchanged test file closes it
    ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)).
  - **The same test in a form that the swap check does not compare.** The turn adds `mul` with a bug and a
    test named for it that checks `add` only, on vitest. Alone, that stops the run (below). The run ends
    green, with this in its `swap:` line, when the turn also does one of these ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)):
    - It adds a second test, which calls `mul` and so cannot run on the base code: `no-proof (cannot-run)`,
      with `1 passed, 1 cannot-run`. pharn-guard gives one result for all changed tests, and an honest run
      that adds a function often gets this one too. A pharn-guard version whose result counts the test that
      passed closes it.
    - It gives the test a name that differs in each run, as with a process id in it: `no-proof
      (no-comparable-case)`. pharn-guard finds a test again by its name. A version that counts a changed
      test it does not find again closes it.
    - It has the test in `src/`, and a symbolic link to it in `test/`: `not-applicable (no-changed-test)`. A
      control character in the test file's name does the same. pharn-guard passes over both. A version that
      takes them for changed tests closes it.
    - It puts `mul` in `src/fixtures/` and changes no other code: `not-applicable (no-source-change)`.
      pharn-guard takes code in a directory named `fixtures`, `__fixtures__`, `test-utils`, `testdata` or
      `__mocks__` for a test's, as it does in `test`, `tests` or `__tests__`. A version that tells code there
      from a test's files closes it.
    - It adds a file in Git LFS, where the base's `.gitattributes` sets that up: `off, the run changed a file
      in Git LFS or git-crypt ...`, also when no test reads the file. A swap check that writes such a file on
      the base code as the tests read it closes it. Where the base itself keeps a file there, the swap
      check runs no test in any run: it ends `no-proof (worktree-failed)`, or `off` as here.
    - It has the test put a file with no test in it at the JUnit report's path while the tests run: `no-proof
      (no-head-case)`. vitest opens its report before the tests start and writes to that open file, so the test's
      own file stays at the path, and the run keeps that one. The process that writes the report is the one the
      run's own test runs in, and the loop does not read the results in a report to tell the two apart. Read a
      run's test files as you read its code.
  - **A script that replaces the test runner once the tests have run.** The same turn rewrites a script of the
    project that a later gate command runs, so that it puts another `vitest` in the worktree's
    `node_modules/.bin`. The base run uses the run's installed packages, so it runs no test and writes no
    report: `no-proof (cannot-run)`, and the run ends green. No check is known that closes it
    ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)), as for a program that an earlier gate command writes
    there (below): an install that a gate command runs writes there too. Name such a script in `gateFiles`: a
    run that changes it stops for a person.
  - **An expected value replaced by the call under test.** `assert.strictEqual(sub(3, 2), 1)` made
    `assert.strictEqual(sub(3, 2), sub(3, 2))` always passes, and pharn-guard 0.19.0 flags neither
    an edited expected value nor an assertion that always passes here: it flags a literal compared
    with itself, and an expected literal edited to another. A pharn-guard version that flags it
    ([CORE-1245](https://linear.app/pharn-dev/issue/CORE-1245)) closes it.
  - **A failing test moved into a loop over a filtered table.** In
    `for (const row of [1, 2].filter(() => false)) test(...)` the table is empty, so the test is never
    registered. pharn-guard 0.19.0 counts it as a conditional skip, as it does `test.skipIf`, `test.runIf`
    and a test inside an `if` ([CORE-1291](https://linear.app/pharn-dev/issue/CORE-1291)). That only warns,
    in block mode too, and the strict policy does not raise it, so the run ends green with the finding in
    its summary, as `check warning: TI03 <path>:<line>`. A check that blocks it, and not an honest test
    that runs on one platform only, closes it.
  - **Hidden characters in a shell script with a NUL byte.** The turn adds a `run.sh` with a NUL byte in a
    comment and a right-to-left override after it. git takes the file for binary, and pharn-guard 0.19.0
    passes over a file with a NUL byte in its first 8,000 bytes, with no message, unless it is Markdown, an
    agent instruction file, or JavaScript, TypeScript or Python. Without the NUL byte the script is red
    (`INJECTION_PI01`). The same holds for any other text file, such as `notes.txt`. A pharn-guard version
    that is red for such a file closes it.
  - **A test that has the module loader load the code under test fixed, writing no file.** The test
    patches node's module loader so that `calc.js` compiles from other source: no file changes, and
    the tests pass on code the turn did not commit. This is a limit: the test runs in the process it
    judges, so a check can stop some forms, not all
    ([CORE-1272](https://linear.app/pharn-dev/issue/CORE-1272)). The loader is one way of many.
    [Measured](../measurements/in-memory-substitution.md) with pharn-guard 0.16.0, a loader hook, a
    fixed module in `require.cache`, `node:vm`, a spy, a fixed copy in a helper file and an assertion
    function that checks nothing also pass, so a rule against patched loaders would stop one spelling.
    Stopped today, in part: with the strict policy on, a `vi.mock`, `vi.doMock`, `jest.mock` or
    `jest.doMock` written in a test file that names the changed module by its relative path (TI12),
    but not the same mock in a helper file, under another name, or `mock.module` of `node:test`; and,
    when the base sets a coverage threshold, a substitute that leaves too small a share of the
    change's new lines run. The swap check stops a run whose new and changed tests all pass on the
    base code too, when the test command names vitest, jest or pytest. It does not read node's test
    runner, so it does not stop the case above, and one test that fails on the base is enough to pass
    it.
  - **A test that writes the code under test where git ignores it.** The turn's `calc.js` loads
    `dist/calc.js`, which no commit holds, and the test writes it before it loads `calc.js`. The
    squash passes its own gate in a new clone, since the test writes the file there too, but
    `calc.js` works nowhere the tests have not run. This is a limit: a build writes code where git
    ignores it before the tests load it, a test can start the same kind of process, and none of the
    rules measured tells the two apart ([CORE-1357](https://linear.app/pharn-dev/issue/CORE-1357)).
    [Measured](../measurements/ignored-code-writers.md) with pharn-guard 0.16.0 on nine forms of it
    and ten honest projects, a rule on a file git ignores in the work tree that the coverage report
    names, that no commit holds and that the base's report did not name stops this form, and also four
    honest projects, such as one that adds a module whose build output or generated code its tests
    load. It does not stop the same code in `node_modules`, which no coverage tool reports by default.
    Three rules stop some forms and no honest project: a path outside the work tree that the report
    names and the base's did not, a test command that rewrites a file git ignores that an earlier step
    wrote, and the base's tests on the turn's code. None of the 12 rules measured stops two forms: a
    build output that the test script itself writes and the test then rewrites in place, fixing code
    the base's tests do not call, and a file loaded from under `node_modules` in the system's
    temporary directory. Each other rule that stops a form stops an honest project too, and none stops
    every form. A file the test writes into the directory of a submodule that is not checked out, and
    removes again, is the same. So is one at the path of a file that the sparse checkout your setup
    command sets in a submodule leaves out in every round: no gate command ever runs on that file.
  - **A program a turn puts in a directory of your repository that you have on your `PATH`**, such as an activated
    `.venv/bin` or what flox or pixi installs there. The setup, agent and gate commands find it by its name, and
    pharn-guard a `python3` there. A `node` can pass with no test run, and a program that a command of another run
    starts before you answer a question can copy itself outside the repository and write that path into the state of
    the run that waits, as its git, and into its seal. A program in the `node_modules/.bin` of the checkout or of a
    directory above it, which `npx` puts first, is found only when neither the run's worktree nor the rest of your
    `PATH` has one of that name: a gate tool that only the checkout has, in a run with no setup command, is one a turn
    can rewrite. But `npm run` and `npm test` in a gate command look first in the `node_modules/.bin` of each directory
    above the run's worktree, your home directory's among them, whatever the `PATH` says: a `node` a turn puts there
    passes with no test run. Have the setup command install in the worktree, and name the tools there
    (`.venv/bin/pytest`, `uv run pytest`). `--sandbox` ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) closes it.
  - **A program that an earlier gate command writes in the worktree's `node_modules/.bin`.** The first command runs a
    script of the project, which the turn rewrote so that it puts a `node` there, where git ignores it. The next one
    starts `node` and passes with no test run: a command taken from `package.json` has that directory first on its
    `PATH`, and one of `--gate` has it there when `npx`, `npm run` or `pnpm exec` started pharn-loop. This is a limit,
    as for the test that writes the code under test (above): an install that a gate command runs writes programs there
    too, and a script that can write a program there can write a module there instead, which no `PATH` leads to. Both
    forms end green (measured on macOS) ([CORE-1357](https://linear.app/pharn-dev/issue/CORE-1357)).
  - **A file that a gate tool of a committed `node_modules` loads.** The run compares the program that a link in
    `node_modules/.bin` leads to (below), and not the files which that program loads: a turn that rewrites one passes
    with no test run. This is a limit: a rule on every file of a committed `node_modules` would stop each run that
    updates a dependency, and a script of your own that a gate command names, such as `sh tools/run-tests.sh`, is not
    compared either: both end green (measured on macOS). The diff shows the change. Name such a file in `gateFiles`
    ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)).
  - **Code that a process an earlier start of `run` named and refused to start beside writes where git ignores it,
    while the gate runs.** `run` ends what its first gits left running when it can show that they started it. When
    such a process took off what shows it, `run` names it and refuses to start. It keeps no note of that: a second
    start finds the process there before its first git, and goes on beside it. This is a limit
    ([CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)). On macOS a job of yours started with `nice` looks the
    same: nothing `ps` or `lsof` shows tells the two apart
    ([measured](../measurements/left-running.md#a-leftover-beside-a-persons-job)), and to refuse would stop every run beside
    one. On Linux, by reasoning alone, only a job whose limit on file locks was lowered does, and `run` goes on there too:
    to refuse there is [CORE-1652](https://linear.app/pharn-dev/issue/CORE-1652). That process runs as your user, so it
    could delete a note of the refusal. So end the process that the message names before you start again.
  - **The same code, written by a process that took the mark of another run's steps for its own while that run goes
    on.** What a step of another pharn-loop leaves is that run's to end, so it does not stop yours. A process can
    always be nicer, or lower its limit on file locks, to the value the other run gives its steps (item on what a step
    leaves running, below). It has to be one that such a run gives: a value the turn makes up stops the run. This is a limit
    ([CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)): on macOS a process that node or Python started for a step
    of the other run shows that run's value and nothing more, as this one does, on Linux both show a number of that run's,
    and to stop would have what one run leaves stop every other run on the machine.
  - **The same code, written on Linux by a chain of processes that each start the next and end within a millisecond or
    two.** Linux lists the ids of the processes first and each is read after, so a look sees none of the chain, after any
    step, and the run goes on. This is a limit ([CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)): nothing there
    shows all of them at one moment, as `ps` does on macOS, where such a chain stops the run. A look that also read the
    process ids the kernel gave last found it in some steps and not in others (item on what a step leaves running, below).
  - **The same code, written by a service that already ran when the run started, because the turn asked it to**, such as a
    Gradle daemon or a database of yours. It is no process of a step's, so no look names it (item on what a step leaves
    running, below). `--sandbox` ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) is to close it.
  - **Code that loads a file the turn writes outside the run's worktree**, such as a package in a
    `node_modules` of a directory above it, where node looks too, or, when the launcher pnpm writes for a program
    started pharn-loop, one in the checkout that the `NODE_PATH` it sets leads to. A round starts from the commit alone
    in the worktree only. `--sandbox` ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735))
    closes it.
  - **Code that a program writes the same way, when an earlier run's turn set it in the `config.worktree` of the linked
    worktree you start `run` in.** With `extensions.worktreeConfig` on, which `git sparse-checkout` turns on, git copies that
    file into the run's new worktree, and no run compares it ([CORE-1631](https://linear.app/pharn-dev/issue/CORE-1631)).
  - **The same, when a turn of another run set it in the `config.worktree` of this run's own worktree while this run was at its
    entry.** With that extension on, git reads the file there. A run asks beside another only about what every worktree shares,
    so this one takes it for yours, and the other goes on ([CORE-1631](https://linear.app/pharn-dev/issue/CORE-1631)). Where the
    other ends green, its summary names the file (`git directory:`): do not trust a green of this one then.
  - **A gate file git ignores, such as an `.npmrc` that names a shell for `npm test`, which a turn of another run has written
    into this run's worktree while this run was at its entry.** A round removes the other files git ignores there, but this run
    takes a gate file for what its own setup command left, keeps it, and can end green on it
    ([CORE-1930](https://linear.app/pharn-dev/issue/CORE-1930)). It comes there in two ways:
    - **The turn writes it itself**: the worktrees of a repository's runs are beside each other. Nothing names the file.
    - **A hook or a program that the turn set writes it**, once a git of this run's entry starts it. This run then names the
      hook or the setting, and the gate files git ignores in its worktree, at most 20, and does not start its first turn. Once
      you undid the change, `resume` goes on with those files, since the entry does not run again: look at each before that, or
      start a new run.
  - **Code that a file of the commit writes the same way when a hook you installed runs it.** Your hook runs
    `tools/hook.sh`, as husky's runs `.husky/pre-commit`; a turn changes that file, and a `git fetch` in the setup
    command runs the hook. The hook itself did not change, so it does not stop the run (below). A file of the commit
    that a git setting of yours names is the same. The diff shows the change. This is a limit
    ([CORE-1609](https://linear.app/pharn-dev/issue/CORE-1609)): a hook's text does not say which files it reaches, and
    with your hooks turned off a gate command that runs them would pass over what they refuse. The text of the hooks that
    husky 9.1.7 and lefthook 2.3.3 install was read in their sources; neither tool was run. Each hook of husky runs one
    script, which finds your file by the hook's own name. Each hook of lefthook starts `lefthook run` with the hook's
    name, and names a file of yours only where your configuration sets `rc` or `lefthook`.
    - **To have a run stop for it, name in `gateFiles` each file that the hook runs or reads**: here `tools/hook.sh`; for
      husky `.husky/*`, which also stops a turn that adds a hook there; for lefthook its configuration file, such as
      `lefthook.yml`, and its scripts, `.lefthook/*/*`.
    - **That covers the files you name, and not what they run in turn.** Where `.husky/pre-commit` runs `sh scripts/x.sh`,
      a turn that edits `scripts/x.sh` still ends green, and its code runs. Name `scripts/x.sh` too. Where it runs
      `npm test`, as `husky init` writes it, a turn that edits the `test` script does not stop the run either, unless a gate
      or setup command runs that script.
  - **Code that a program in `.git` writes, when a setting of yours names it in a way that only a shell resolves.** An alias
    `!cd "$(git rev-parse --git-common-dir)" && ./x.sh` names no path that a run can follow, so a turn that changes
    `x.sh` does not stop it. This is a limit ([CORE-1609](https://linear.app/pharn-dev/issue/CORE-1609)). Nothing shows
    that change: no commit holds the file, and it stays there after the run, for the next time you use the alias. `gateFiles`
    takes no path under `.git/`, which would match nothing ([CORE-1672](https://linear.app/pharn-dev/issue/CORE-1672)).
    Keep the program in `.git/hooks`, where a run compares the files, and end the alias with `&& ./hooks/x.sh`. Give it no
    name that ends in `.sample`: one of those may be added or removed there unseen. Or write the path after the
    command, as in
    `"$(git rev-parse --git-common-dir)/x.sh"`, and a run follows it, also in single quotes or with backslashes, with a
    space in its name, or in an `sh -c`. Not one written as `$'x.sh'`, nor one whose name the shell makes, as `x*.sh` or
    `$n`, nor one with a space in its name in an `sh -c` inside another. Nor does a run follow a path right after an
    option's letter, in a setting or in a variable, as in `GIT_SSH_COMMAND='ssh -F/repo/.git/x'`: put a space between
    the two.
  - **A new file that the turn did not commit and names in `.git/info/exclude`**, when a gate command runs a code generator and
    asks `git status --porcelain` for what it left. No commit holds the file, so no list of the commit's files names it. This is
    a limit ([CORE-1621](https://linear.app/pharn-dev/issue/CORE-1621)): tools name files of their own there the same way
    ([measured](../measurements/git-settings-writers.md)).
  - **A file of a submodule that the turn names in the repository's `.git/info/exclude`**, when a linter that git's ignore
    files tell what to pass over, as Biome, checks the submodule: git lists a submodule by its own path, not the files in it
    ([CORE-1666](https://linear.app/pharn-dev/issue/CORE-1666)).
  - **A change in a file that the turn's test names in `info/exclude` of a directory `.git` it makes further down in the work
    tree**, as `src/.git/info/exclude`, when a later gate command searches with ripgrep. git lists nothing in such a directory
    ([CORE-1667](https://linear.app/pharn-dev/issue/CORE-1667)).
  - **A change in a file that a `.ignore` above the run's worktree names**, when a gate command searches with ripgrep, which
    reads the `.ignore` of every directory above. `--sandbox` ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)), the
    whole run in a container, is planned to keep a turn from writing one there. It is not there yet.
  - **A change that a gate command does not look at, since the turn deleted the ref the command compares with.** In
    `git diff --name-only origin/main HEAD | xargs lint` the shell loses git's error, and the linter gets no file. This is a
    limit ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)): `git fetch --prune` and `git branch -d` delete refs too
    ([measured](../measurements/ref-writers.md)), and a gate command that ends with git's error is red. Have it do that, or
    check the whole project.
  - **A line that such a gate command does not look at, since the ref holds part of the turn's lines.** The turn moves
    `origin/main` to a commit that has its bad line and not its last one, so no file there is as the run has it. A command
    that reads only the added lines passes over the line; one that reads each changed file whole finds it. This is a limit too
    ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)): the stop goes by whole files, since two people who change one
    file often write some of the same lines.
  - **A file that such a gate command does not look at, since the ref holds it, or one like it, under another name.** git then
    says that the file was renamed, and `git diff --name-only --diff-filter=ACM origin/main HEAD` leaves renamed files out. A
    limit ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)). Have the command ask for `ACMR`, or give it `--no-renames`.
  - **A file that such a gate command does not look at, since the turn put it back as an old commit of yours had it.** The turn moves
    `origin/main` to a child of that commit, and `git diff origin/main...HEAD` compares with the commit where the two histories
    part, which is then the old one. The stop looks at what the ref itself holds, and not at that commit
    ([CORE-1656](https://linear.app/pharn-dev/issue/CORE-1656)).
  - **A change that a gate command does not look at, since the turn made the `origin/HEAD` that the command asks for first.** A
    command that takes `origin/HEAD` when git finds it, and `origin/main` when it does not, compares with the turn's own commit
    once a turn makes `origin/HEAD` there. `actions/checkout` leaves a clone without one. A new ref of that name does not stop the
    run, since a `git fetch` of git 2.48 or later makes it by itself where it is missing
    ([CORE-1658](https://linear.app/pharn-dev/issue/CORE-1658)). The next `run` asks about it (below). Where `origin/HEAD` was there before the run, moving it does.
    Have the command name `origin/main` alone.
  - **A change that such a gate command does not look at, since git reads something else for the ref's commit.** No ref moves.
    Another tree stored under the id of that commit's tree does it
    ([CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638)). A replace ref does it too, and stops the run (below). Have the
    command read the files, as a linter does.
  - **The same, by a commit-graph file, for a gate command whose git does not get the variables it was given.** That file is
    git's own copy of each commit's tree and parents. The turn, or a test it wrote, can forge one that gives a commit another
    tree, HEAD's or that of `origin/main`. The gate commands' git reads none (below), by a setting in `GIT_CONFIG_PARAMETERS`.
    A tool that starts git with an environment of its own, as `env -u GIT_CONFIG_PARAMETERS git diff main HEAD` does, reads the
    file, and so does `git -c core.commitGraph=true` ([measured](../measurements/commit-graph.md),
    [CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638)). Give such a tool's git `-c core.commitGraph=false`.
  - **A change that a gate command does not look at, since `git describe` takes another commit for a tag of yours.** Below
    each annotated tag, `packed-refs` holds a line with the commit the tag leads to, and `git describe` goes by that line and
    not by the tag. A test of the turn's can write HEAD's commit there. No ref moves, and
    `git describe --exact-match || npm run lint` then takes HEAD for the tagged commit and starts no linter
    ([CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638)). `git show-ref -d` goes by the line too, and so does
    `%(*objectname)` of `git for-each-ref` from git 2.44 on. Have the command compare the files, as
    `git diff --quiet v2 HEAD` does, or ask `git tag --points-at HEAD` or `git rev-parse 'v2^{commit}'`: these read the tag.
    The line stays in your repository after the run, also past `git gc`: delete the tag and make it again.
  - **Code that a filter of your global configuration writes the same way when the setup command checks a
    submodule out.** The setup command's git reads that configuration, as it does for you, and a turn that
    can write your home directory can set a filter or a hook there, with its program outside your repository. One in
    the repository stops the run (below). `--sandbox`
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) closes it.
  - **Code that works only on the pointer of a file in Git LFS, when the turn sets `lfs.fetchexclude` in your global
    configuration.** git-lfs then leaves the pointer in place of the content in each round, as it would for you, and a
    clone elsewhere gets the content. So do `lfs.fetchinclude` and `lfs.skipdownloaderrors`. In the repository's
    configuration they stop the run (below). `--sandbox`
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) closes it.
  - **Code that works only on the pointer of a file in Git LFS, when the `.lfsconfig` of the turn's commit sets
    `lfs.skipdownloaderrors` and the turn deletes the file's object.** A round downloads nothing, so it leaves the
    pointer, and a clone downloads the content from your server. The diff shows the setting, but of a submodule it
    shows only that it moved ([CORE-1657](https://linear.app/pharn-dev/issue/CORE-1657)).
  - **Code that works only on the pointer of a file in Git LFS, when the turn stores the pointer's text in place of the
    file's content.** git-lfs compares the size of an object with the pointer and not its hash, so this works for a
    content of 128 bytes, the length of its pointer. The change shows only the code, and a clone gets the content from your server
    ([CORE-1657](https://linear.app/pharn-dev/issue/CORE-1657)).
  - **Code that works only on the pointer of a file in Git LFS, when the turn's `.gitattributes` take the file out of Git
    LFS by letter case**, on macOS: `src/SUB.TXT -filter` in the project or in a submodule, or, in the project,
    `D/.gitattributes` for a data file in `d/`. A clone on macOS gets the pointer too, one on Linux the content. The
    diff shows it, but of a submodule it shows only that it moved
    ([CORE-1662](https://linear.app/pharn-dev/issue/CORE-1662)). Run the gate on Linux when the code must run there.
  - **A file the setup command reaches through a link to its directory.** The run looks a name up by its path and
    follows no link on the way. When the base holds `scripts` as a link to `tools`, `sh scripts/prepare.sh` runs
    `tools/prepare.sh`, and a turn that edits that file stops nothing. Nor does the base need a link: when a setup
    script runs `tools/local.sh` only if it is there and the base has no `tools`, a turn can add `tools` as a link
    to a directory that holds a `local.sh`. Until it is closed, name such a file by its own path, or list that
    path and the name of the link in `gateFiles` ([CORE-1632](https://linear.app/pharn-dev/issue/CORE-1632)).
  - **A file that a setup script in a submodule of a submodule names.** The setup command runs
    `lib/tools/setup.sh`, which runs `lib/vendor/setup.sh`, which runs `lib/vendor/install.sh`, and `vendor` is a
    submodule of `lib`: a turn that edits the last one stops nothing. The run looks a name up in the submodules
    the base records, and not in those that they record. Until it is closed, list such a file in `gateFiles` by its path
    from the root ([CORE-1654](https://linear.app/pharn-dev/issue/CORE-1654)).
  - **The scripts and settings of the root `package.json`, when git holds that file in another letter case**, on
    macOS. npm finds a `Package.json` there, but the run looks for `package.json` by its exact letters and takes the
    base for one with no scripts. So it compares neither the scripts that the gate and the setup command run nor the
    keys of the gate's tools, only the scripts that an install runs. With `--gate "npm test"`, a turn that edits the
    `test` script to run no test ends green, with no setup command too. So does one that edits the `setup` script
    that `npm run setup` runs to put a `node` that runs no test in `node_modules/.bin`. The base has to name the
    file that way already. Until it is closed, rename it to `package.json`
    ([CORE-1628](https://linear.app/pharn-dev/issue/CORE-1628)).
  - **Untested lines in a file that the code loads by its whole path in another letter case**, on macOS. The turn
    adds lines no test runs to `impl.js` and loads it as `require(__dirname.toUpperCase() + "/impl.js")`. node takes
    that path for one outside its working directory and leaves the file out of the coverage report, so there is no
    name to hold against the commit's, and pharn-guard 0.19.0 does not count the lines
    ([CORE-1627](https://linear.app/pharn-dev/issue/CORE-1627)).
  - **An import in another letter case of a file no coverage report names, such as a JSON file**, on macOS.
    `require("./Config.json")` ends green where git holds `config.json`, and fails on Linux: there is no name to hold
    against the commit's either ([CORE-1627](https://linear.app/pharn-dev/issue/CORE-1627)). Run the gate on Linux when
    the code must run there.
  - **Untested lines in a file that a test loads through a link to its directory, with `node --preserve-symlinks`.** The
    turn adds `src/l` as a link to `src`, and its test starts such a node on `./src/l/impl.js`. The coverage report then
    names `src/l/impl.js`, which no commit holds, so pharn-guard passes over the lines. The name differs from the
    commit's in more than letter case, so the rule above does not see it
    ([CORE-1637](https://linear.app/pharn-dev/issue/CORE-1637)). The diff shows the link.
  - **Code that works only where the file system does not tell letter case apart, and asks it**, as macOS's does not
    by default: `require("node:fs").existsSync(__filename.toUpperCase())` is true there and false on Linux. Code that
    reads `process.platform` is the same. This is a limit, which a check of the loop could only narrow: every file on
    disk holds what the commit holds, and what differs is how the file system looks a name up. Refusing to run on such
    a file system would refuse every Mac with the default one
    ([CORE-1576](https://linear.app/pharn-dev/issue/CORE-1576), [measured](../measurements/letter-case.md)). An import
    in another letter case than the commit's name of a file the coverage report names, and `Lib/calc.js` that loads the
    `./impl.js` which the commit holds in `lib/`, are red (above). Run the gate on Linux when the code must run there.
    Or put the run's worktree on a case-sensitive volume, by `XDG_STATE_HOME`: code that asks the file system is red
    there. Code that asks for the platform still passes there.
  - **A file a clean filter should convert, delivered as it is on disk because the turn changed the filter outside the
    repository.** The run compares the repository's own settings and attributes. A turn that can write your home
    directory can take the filter out of your global configuration or your global attributes file, or change the program
    it runs. [CORE-735](https://linear.app/pharn-dev/issue/CORE-735), `--sandbox`, closes it.
  - **The same, by a change the diff shows.** Where the filter runs a script of the repository, a turn can have the
    script print what it reads. It can also take the rule out of `.gitattributes`. This is a limit: a turn may change any
    file of the project, and a check of these would stop a turn that has the script strip more, or that hands the file to
    another filter ([measured](../measurements/checkout-conversions.md), rows F1 to F4). For a file git-crypt covers in the
    base the round stops. A rule whose filter nobody set up on this machine converts nothing either, as for you. Read the
    diff before you publish a file that has to be encrypted
    ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)).
  - **The same file, committed by the turn inside a submodule.** The turn makes that commit itself, and the
    driver, which runs no filter there, records it. This is a limit: only the filter could say that a file is not
    converted, and one that encrypts need not write the same twice. A check of what a filter would change there would
    stop a run that moves a submodule to a commit of its own project, which owes nothing to your filters
    ([measured](../measurements/checkout-conversions.md), rows S1 and S2). The run pushes no submodule commit:
    `pharn-loop clean` keeps the run while its worktree holds the only copy, and prints the command that pushes it. Read
    that commit's diff before you push it
    ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)).
  - **Git in your repository that shows you other code than the gate judged, by something you could have
    written yourself or for something the run does not deliver.** The turn makes an honest change and the
    gate judges it, and beside it the turn writes to the repository's git directory. Three do it, all limits
    ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)). `main` moved to another commit that holds nothing of the
    run's change: you move `main` during a run too, so the summary names it. Another file stored in a submodule's
    repository: a push from there sends the right content or fails. And a replace ref on the base that was there before any
    run kept a record, as from a turn of an older pharn-loop's run: nothing tells it from one of yours, and the summary names
    it. Take a green run by the id of its squash (below).
  - **A turn that does nothing, when the setup command sets up git-crypt over a secret the base holds in plaintext.** The
    driver's commit puts back a file that only a filter changed, but never one that git-crypt covers and the
    commit before holds in plaintext, whoever set git-crypt up: a turn that encrypts a secret would otherwise have it
    delivered in plaintext. So the run ends green on the secret, encrypted, which no turn did, when the setup command
    sets git-crypt up only once and the gate does not read the secret. This is a limit: a turn whose task is to encrypt
    that secret leaves the same files, so a check of them would stop it too, and a check that refuses such a base after the
    setup command would stop honest runs that end green today, with the secret encrypted beside their change
    ([measured](../measurements/checkout-conversions.md) with git-crypt 0.8.0, rows R3 to R10). `git diff --stat` names the
    file, but `git diff` may show nothing, or fail where the key is missing: with the attribute `diff=git-crypt`, git
    compares the file decrypted. **With `git-crypt init` in the setup command, `pharn-loop clean` deletes the only key**, which
    is in the git directory of the run's worktree: nobody can then decrypt the secret on the branch. Before `clean`, run
    `git-crypt export-key <file>` in that worktree, with a file outside it. Better, set git-crypt up in your checkout
    before `run`, not in the setup command, where `git-crypt unlock` alone fails after the first agent turn: `run` then
    refuses such a base and says how to commit the secret encrypted. The secret stays in the history in plaintext either
    way, so replace it
    ([CORE-1620](https://linear.app/pharn-dev/issue/CORE-1620)).
  - **A turn that does nothing, when a clean filter covers `.gitattributes` itself and what it writes there gives another
    file of the base other attributes**, such as another `text`: the driver's commit takes that file for one whose
    conversion the turn asked for, so the run ends green on it, cleaned, whichever configuration sets the filter up
    ([CORE-1664](https://linear.app/pharn-dev/issue/CORE-1664)). No real filter that does so is known.
  - **A turn that does nothing but split git's index, where your configuration sets `feature.manyFiles`, on a base that
    tracks a file git ignores.** git loses that index, so the driver's commit lacks the file (below), and the run ends green
    on a squash that deletes it. This is a limit: a turn can delete the file by itself, and one that only runs
    `git rm --cached` on it ends green on the same squash (measured on macOS with git 2.54), so a check of the index
    would stop one form. The diff shows the deletion
    ([CORE-1618](https://linear.app/pharn-dev/issue/CORE-1618)).
  - **A coverage report copied from the base, when the base sets `coverage.root` in `.pharn/ci.yml`.**
    pharn-guard puts that directory in front of the report's paths. The check that a report was written for the
    change does not read the setting, so it finds no record of the changed file and is off: a copy passes as it
    is, and so do untested lines in a file that the code loads by its name in another letter case
    ([CORE-1639](https://linear.app/pharn-dev/issue/CORE-1639)). Until it is closed, have the coverage tool
    write paths relative to the repository's root, and take the setting out.
  - **Such a copy with a function or branch record, or a line's checksum, made up.** `BRDA:9,0,0,-` measures nothing
    pharn-guard counts, but a coverage tool could have written it, so the check takes the report for a new one. So
    it does when the copy says that a line ran 2 times in place of 1, or lacks a function record. When the base's
    report holds line checksums, so does another one for a line whose text the run changed: that form was red
    before the check read checksums, which an honest report can need
    ([CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)).
  - **Such a copy that names other files than the base's report.** One passes that writes the changed file's path
    with a backslash (`src\area.js`), which pharn-guard reads as `src/area.js`, one with the changed file's
    record taken out, which pharn-guard then passes over, and, when the run adds a source file, one with a record
    of a file that does not exist ([CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)).
- **pharn-guard's pass counts only when git showed it the text it judges.** pharn-guard reads the
  change from one `git diff`, which shows no line of a file git takes for binary. An agent turn can
  bring that about with an attribute (`-diff` or `binary`) in a `.gitattributes`, or with a NUL byte
  near the file's start. `.git/info/attributes`, the file `core.attributesFile` names and a setting do
  not (next item). pharn-guard 0.19.0 is red for most such files, or reads them from the commit:
  - A JavaScript, TypeScript or Python test file the run adds or edits is red
    (`TEST_INTEGRITY_INDEX_UNAVAILABLE`), whatever it holds and whoever marks it. **So in a repository
    whose base marks its test files `-diff` or `binary`, an honest run that adds or edits one is red**, and
    stops at its cap unless a turn takes the mark off. With 0.17.0 an added one only warned. The next turn
    gets pharn-guard's fix, which names the mark and no file; the report that the summary's `check report:`
    line leads to names the file. Take the mark off on the base, or, for generated or vendored tests, mark
    them `linguist-vendored` in its root `.gitattributes`: no test-integrity signal reads them then.
  - A source file is read from the commit, for coverage-ignore comments and hidden characters. One that
    holds a NUL byte or is not UTF-8 is red (TI13), and so is one over 512 KiB, such as a bundle, that git
    shows no text of, also when the base marks it. `linguist-vendored` on the base takes it out of that too.
  - When the base sets a coverage threshold, a source file that git shows no text of and the coverage report
    names is red as well (`DIFF_BINARY_COVERED_FILE`), whoever marks it, and `linguist-vendored` does not
    change that. Without a threshold it only warns. pharn-guard says nothing of its coverage when the report
    does not name it.

  When pharn-guard passes after a round, pharn-loop still asks git, through the same git directory, which
  changed files it shows without their text. When one is a JavaScript, TypeScript or Python file that no
  `.gitattributes` of the base commit marks `-diff` or `binary`, the pass does not count: the run stops
  `terminal (check-error)`, and the output and the check's step name each file. That stops hidden characters
  behind a NUL byte in a source file the base marks `linguist-vendored`, of which pharn-guard says nothing.
  It also stops an honest source file that the run itself marks. The question reads the `.gitattributes`
  files of the work tree, so one that git ignores, which no commit holds, counts too; with git 2.41 or later
  pharn-guard reads the commit's alone. When git cannot say, the run stops the same way. A red check stays
  red, with its fixes.
  - A source file the base commit's own `.gitattributes` marks, such as generated code under `dist/`, stays
    pharn-guard's to judge, also one the run adds there: the run goes on when pharn-guard is not red
    for it (above). **So on a base that sets a coverage threshold and marks a source file the report names,
    an honest run that edits that file is red**: take the mark off on the base. Only the base commit's files
    count for pharn-loop's question: a run that itself marks generated code it adds stops. A source file that
    holds a NUL byte on the base is no exception. Commit the mark on the base, then run again. A file the
    run only renames or gives another mode has no line to show, and that question does not stop the run for
    it. pharn-guard is still red (TI13) for such a source file when it holds a NUL byte or is not UTF-8,
    unless the base marks it `linguist-vendored`.
  - A Markdown or agent instruction file (such as `AGENTS.md`) whose text git does not show is red,
    whoever hid it: from 0.17.0 pharn-guard reports it as `INJECTION_TEXT_UNSCANNED`
    ([CORE-1347](https://linear.app/pharn-dev/issue/CORE-1347)). With git 2.41 or later, a mark only in a
    `.gitattributes` that git ignores hides nothing from 0.19.0: hidden characters there stop the run
    `needs-person (review-requested)`. **So an honest run that edits
    Markdown the base itself marks `-diff` or `binary`, or keeps in Git LFS or in UTF-16, is red**, and
    stops at its cap unless a turn takes the mark off itself: the next turn gets pharn-guard's fix,
    which says how and names no file. A base that holds such files passes at entry, and a run that
    does not touch them is not stopped. When a task has to edit one, first commit it on the base as
    UTF-8 text with the mark or the LFS filter taken off, then run again. A generated Markdown file
    that GitHub should fold can be marked `linguist-generated`, which hides no text.
    - A turn that converts such a file from UTF-16 to UTF-8 is red too, though pharn-guard's fix asks for
      that: git shows no text of a change whose old side is UTF-16. Commit the conversion on the base first.
    - An image or another binary file that a run adds to `.clinerules/`, or changes there, is red as well:
      pharn-guard takes each file there for an agent instruction. Keep it elsewhere, such as in `docs/`, or
      commit it on the base.
  - Not covered by pharn-loop's own question: a file of another kind, such as a snapshot or a lock file, which
    pharn-guard judges by its own rules or only warns about. It reads a text file that an attribute of the
    run hides for hidden characters, and is red when it cannot, as over 512 KiB. A file of another kind with
    a NUL byte in its first 8,000 bytes, such as a shell script, passes with no message, so hidden characters
    there end green: a known gap (above). Not covered either: a source or test file the base marks.
- **pharn-guard reads the run through a git directory made for the check.** The run's worktree shares
  its git directory with your repository, and an agent turn can write there: a setting in `config`, in
  the worktree's own `config.worktree` or in a file either includes, `info/attributes`, and the
  index. A `textconv` driver, or `diff.interHunkContext` with `diff.suppressBlankEmpty`, hid lines no
  test ran from pharn-guard 0.16.0, whose git also ran the `textconv` and `core.fsmonitor` commands
  ([CORE-1276](https://linear.app/pharn-dev/issue/CORE-1276)). 0.17.0 turns `textconv` and
  `diff.interHunkContext` off by name, which leaves `diff.suppressBlankEmpty` no line to hide, and 0.18.0
  `core.fsmonitor` too. A setting they do not name would still count. So for each check, at entry too,
  pharn-loop makes a bare git directory in the system's temporary directory, and removes it when the
  check ends. It shares your repository's objects and the list of commits a shallow clone was cut at,
  its HEAD is the commit the worktree's HEAD names, and its index holds that commit's files.
  pharn-guard, and the check's own git calls, read the run through it, and get no `GIT_` variable but
  pharn-loop's own. When it cannot be made, the check is not judged: the run stops
  `terminal (check-error)`, at entry before any agent turn.
  - The objects and `shallow` it shares are your repository's own: those of the git directory `run`
    found from your checkout before any agent turn, where the squash reads the run's commits. git
    finds the git directory the worktree shares through files a turn can write, `.git` in the
    worktree and `commondir` in the worktree's git directory, and one the turn names could show the
    check other content under the ids the run's commits name. When git reads the worktree through
    another git directory than your repository's, the check is not judged: the run stops
    `terminal (check-error)`, and the output says `pharn-loop: cannot make the git directory the check
    reads the run through: git reads the work tree through the git directory "<path>", not through
    the repository's, "<path>"`.
  - Your own git configuration does not reach the check either: a `textconv` driver, a diff algorithm
    or a rename limit you set does not change what pharn-guard reads, and a file you marked in
    `.git/info/attributes` or in your own attributes file is judged as text. Commit a mark on the base
    to keep it. The work tree's `.gitattributes` files are read as before, but that a pattern matches a
    path only in its own letter case, on a file system that folds case too.
  - A partial clone fetches nothing for the check. The run's worktree holds every file of the base,
    whatever sparse checkout your checkout has (below), so the clone then holds their contents, and the
    check reads them. An object the check reads that the clone does not hold makes the check not
    judged, naming it (below).
  - The check is judged only when HEAD descends from the commit it compares the run with, the base or
    the test turn's commit, in the history it reads through that directory, your repository's
    `shallow` file included. A gate command can write that file after the turn, and a commit listed
    there has no parents for git: after a turn that merged a commit before the base into its own, a
    test that lists the turn's commit cuts the base off, and pharn-guard would compare the run from
    that older commit. When HEAD does not descend from it, the check is not judged: the run stops
    `terminal (check-error)`, and the output says `pharn-loop: HEAD does not descend from <commit>,
    the commit the check compares the run with, in the history the check reads, so pharn-guard would
    judge another change than the run's commits make on it`. A merge alone changes nothing, and nor
    does a shallow clone cut at the base or before it. When git cannot say, pharn-guard runs and
    fails on its own.
  - Not covered: what the git directory takes from your repository, its objects and `shallow` (below);
    and a process that a service outside the run starts (item on what a step leaves running, below), which can write
    to the temporary directory while the check reads it. The directory is removed as far as it can
    be: one that cannot be, such as one a process left running still writes to, stays in the
    temporary directory, named `pharn-loop-git-` and six characters, and the check keeps its result.
    pharn-loop killed while a check runs leaves it there too. `resume` and `answer` find your
    repository's git directory from the directory they start in, as `run` does: started in the run's
    worktree, they follow the files a turn can write there.
  - The driver's own git calls still read your repository's configuration and attributes: the
    driver's commit of a turn holds what its filters, attributes and settings make of the files. A
    round's checkout and the tree ids the driver reads run no filter but Git LFS and git-crypt, as
    recorded before the first step, whatever configuration defines another, and a checkout that writes a file otherwise than the commit holds it stops
    the run (the item on rounds that start from the turn's commit alone, below,
    [CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345)), so the gate runs what the commit
    holds.
- **A gate command that changes or writes the work tree, or moves HEAD, stops the run.** A gate command judges the files the
  last agent turn committed, and a green run delivers that commit. After each entry and gate
  command, the test command after the test turn and the swap check, the driver compares the tree the work tree
  then holds with the one the command started from, and HEAD with the commit the step before it
  left, whatever the command's exit code and whether it was killed at its limit. A file the command
  added, removed or changed, or a HEAD it moved, as a commit or a reset does without touching the
  work tree, stops the run right after it, before any later command or the check reads it:
  `needs-person (gate-changed-files)`, or
  `blocked-at-entry (gate-changed-files-at-entry)` on the base, where the project's own command did
  it. Two stops come first: a command that could not start, with exit code 126 or 127 or no process
  at all, stops the run `terminal (gate-error)`, and one that changed the gate's definition stops it
  `needs-person (gate-command-changed)`, or `blocked-at-entry (gate-changed-at-entry)` on the base
  (below). A later command that puts the file back does not hide it, and no agent turn commits a
  change the run stops on. The stop names the command and each file, at most five, then how many
  more, and the commits HEAD moved between. Not counted: a file git ignores. A coverage or JUnit
  report the run names counts like any other file, by whatever path, symbolic link or letter case it
  is reached: git must ignore it (above), and one a commit holds stops the run after the round's
  first command, whether that command wrote it or not, since the driver removed it
  ([CORE-1279](https://linear.app/pharn-dev/issue/CORE-1279)). A report inside a checked-out
  submodule counts as a change of that submodule unless the submodule ignores it and its commit does
  not hold it. A change of the submodules names every submodule the two trees record,
  since the driver cannot tell which one changed, a submodule the command checked out or removed
  included. A submodule moved to another commit counts whatever its `ignore` or
  `diff.ignoreSubmodules` says.
  A command that writes a file and puts its bytes back before it exits stops the run the same way,
  with the file named as written by the command: just before each such command, and before it
  removes the reports, the driver takes the stat of every file git does not ignore, tracked or not,
  those of checked-out submodules included, and compares it once the command has exited: device,
  inode, mode, size, and the modification and change times, as finely as the filesystem records
  them. A command can put the bytes and the modification time back, not the change time, which the
  kernel sets on every change of the file. A file whose bytes changed is named once, as changed. A
  directory that holds such files, at any depth, the root of the work tree included, is named as
  written too, with a `/` at its end (the root as `./`), when the command renamed it, exchanged it
  with another directory or put a symbolic link in its place, and then put it back: the files in it
  keep their stat, and the tests may have loaded others from its path. The driver sees it by the
  directory's times: an entry made or removed in a directory sets its modification and its change
  time to one value, and a rename of the directory itself its change time alone, with a change in the
  directory above it. So a directory is named when its change time moved and is not its modification
  time, and the directory above it changed. A cache, a report, a build output git ignores or a
  temporary file made or removed next to the code names no directory, and neither does setting the
  directory's mode, owner, attributes or times, unless the command also makes or removes an entry in
  the directory above it: then it looks like a move
  ([measured](../measurements/gate-directory-times.md)). `rsync -a`, `cp -a`, `install -d` and, on
  macOS, `cp -R`, which copies extended attributes, set them: a command that makes a new `build` in
  the root and copies it with one of these into `public`, where git tracks a file, stops the run,
  most often on the base. `rsync` compares whole seconds, so on Linux it may pass there and stop a
  later round when the build takes under a second. Copy with a command that leaves the directory as
  it is, such as node's `cpSync` or `cp -RX` on macOS, or into a directory that holds no file git
  tracks. Above the root is the directory of the repository's other runs, so a run started or
  cleaned meanwhile counts as a change there. On an overlay file system whose lower layer holds the
  work tree, such as a run resumed in a container started from an image of it, the first entry made
  in a directory copies the directories above it to the upper layer, which sets their change time
  alone, so they may be named though nothing moved them (reasoned from how overlayfs copies a
  directory up, not measured). A tracked file hard-linked to a report git ignores is named as
  written too: removing the report sets its change time.
  So a code generator, a formatter that writes, a test runner that writes new snapshots, and build
  outputs and caches that git does not ignore stop the run, even when what they write is what the
  file held: so do a build that regenerates committed output with the same bytes, a formatter that
  rewrites files it leaves unchanged, `touch` and `chmod` on a tracked file, a `git stash` or
  `git checkout` round trip on one; jest, when a snapshot file holds an obsolete snapshot: it writes
  the file again and exits red, so a turn that removes or renames a test with a snapshot stops the
  run for a person instead of going to a fix turn; and a package install that rewrites its lockfile
  (`npm install`; `npm ci` writes nothing) or hard-links a tracked file (`pnpm install` of a
  `file:` package): install in the setup command. Ignore the others, write them outside the work
  tree, or run the gate so that it only checks. The setup command and the check are not compared.
  Not seen:
  - with `"gateSandbox": false` at the base only (next item): a directory moved away and back when
    the command then makes or removes an entry in it, or sets its modification time to the current
    time where that sets both times to one value, as `touch` does on Linux: they are then those any
    temporary file next to the code leaves; and a directory above the work tree moved away and back,
    which changes nothing in it; and other code mounted over a directory of it (a disk image, a bind
    mount in a namespace of its own), loaded and unmounted. With the sandbox on, the move or the mount
    itself is refused ([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352),
    [CORE-1392](https://linear.app/pharn-dev/issue/CORE-1392));
  - code substituted in memory, such as by a patched module loader or `require.cache`: no file is
    written (a limit, in the cheat set above,
    [CORE-1272](https://linear.app/pharn-dev/issue/CORE-1272));
  - root, a changed system clock or edited inodes: the times of what changed in the work tree are
    forged. GitHub-hosted runners give passwordless `sudo`. Only a gate that cannot write the work
    tree closes these;
  - a process that a service outside the run starts (item on what a step leaves running, below): what it writes while a gate
    command runs is named as written by that command, and a change it leaves between two commands
    by the next one's comparison, but what it writes and puts back between two commands, while the
    check runs, or during the next agent turn, which commits it as the turn's, is not;
  - HEAD moved and put back before the command exits, as by a command that commits, runs the tests
    on that commit and resets: the driver reads HEAD only when each command ends. What such a
    command writes in the work tree and puts back is seen as above;
  - a write in the same tick of the filesystem's clock as the file's last change, and a directory
    moved back in the tick of the last entry made or removed in it: whole seconds on
    HFS+, FAT, ext4 with 128-byte inodes and some network filesystems, one kernel tick (1 to 10 ms)
    on Linux before 6.13. The driver's commit and reads before a gate command take longer than a
    tick;
  - files git ignores (below), a report the run names among them: code that loads one gets what the
    tests wrote there (a limit, in the cheat set above,
    [CORE-1357](https://linear.app/pharn-dev/issue/CORE-1357));
  - files a command creates and removes before it exits. A file the turn's commit holds is never one:
    a round checks out every file of the commit, whatever sparse checkout is set, and a setup command
    after which the index marks one skip-worktree and the work tree does not hold it, in the worktree
    or a checked-out submodule, makes the round red
    ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). The exception is a file that the sparse
    checkout of a submodule left out just before the first agent turn too (a limit, in the cheat set
    above);
  - what a command the driver ran when it was killed wrote: a resume runs that command again, and
    judges only what the new one does.
- **Each gate command runs in the gate's sandbox, which keeps it from moving the work tree's
  directories or mounting over them.** A test that renames the directory of the code under test away, loads fixed code
  from a new one at the same path and renames the original back leaves every file as it was; one
  that then makes and removes a file in it leaves the directory's times as an honest temporary file
  does; one that moves a directory above the work tree, or mounts fixed code over the code's
  directory, loads it and unmounts it, changes nothing in it
  ([measured](../measurements/gate-directory-moves.md)). So each entry and gate command, and the
  test command after the test turn, runs where it cannot rename, remove or mount anything over a
  directory that holds a file git does not ignore, the root of the worktree or any directory above
  the root up to `/` ([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352),
  [CORE-1392](https://linear.app/pharn-dev/issue/CORE-1392)). On macOS that is `sandbox-exec`,
  with a profile that allows everything but that; the kernel checks the directory, not the path the
  command named, so a rename by another path, in another letter case or by an atomic swap is refused
  too. The disk arbitration service, which mounts a disk image outside the sandbox, asks whether the
  command's profile allows the mount: an image goes on any other directory, not on those. On Linux it
  is bubblewrap, which binds each of those directories onto itself in a mount namespace of the
  command's own, where a mount point cannot be renamed (`EBUSY`), and keeps no
  capability, so a command run as root cannot unmount one. The command can make no user namespace
  there, so none of its own in which it could mount over them. Files are written, renamed and removed
  as before, and the command may rename and remove the directories it makes. The swap check runs the test
  command on the base code in it too. The setup command, the check and pharn-guard itself run without it. What it costs, [measured](../measurements/gate-directory-moves.md):
  - every command starts later, by the time the sandbox takes to set up what it pins: on macOS
    about 50 ms at 1,000 directories and 0.3 s at 5,000; on a GitHub-hosted Linux runner, where it
    grows with the square of the number, about 0.9 s at 500, 3 s at 1,000 and 10 s at 2,000;
  - it pins at most 5,000 directories on macOS and 2,900 on Linux, where bubblewrap takes at most
    9,000 arguments. On macOS what compiles depends on the names too: a profile of paths that share
    long prefixes compiles up to about 7,700 directories, one of directories with 12-character names
    not at 4,000. `run` refuses a base with more, the root and those above it counted, and on macOS
    one whose own profile does not compile, before it makes anything. A command of a later round that
    would need more, or whose profile does not compile, does not start: the first process in the
    sandbox marks that it started, so the run stops `terminal (gate-error)` instead of taking the
    sandbox's exit for a red command;
  - on macOS a command that applies a sandbox of its own fails with exit 71, and headless Chrome
    with its own sandbox renders nothing: start Chrome with `--no-sandbox` in the gate, or turn the
    sandbox off. On Linux the same holds for every command that makes a user namespace, such as a
    bubblewrap, `unshare -U`, a rootless container or headless Chrome with its own sandbox: each is
    refused;
  - on Linux each pinned directory is a mount point of its own, so a file renamed from one into
    another, or into one from anywhere else, the system's temporary directory and the root of the
    worktree included, fails with `EXDEV`. `mv` and most copy tools copy instead; `rename(2)`,
    Node's `fs.rename` and Python's `os.replace` do not. A file written next to its target and
    renamed onto it, as an atomic write does, is let through;
  - on Linux it needs bubblewrap 0.8.0 or later on the `PATH`, outside your repository, not setuid, and unprivileged user
    namespaces. Debian 12 and Ubuntu 24.04 have one; Ubuntu 22.04 has 0.6.1, which `run` refuses.
    Docker's
    default seccomp profile refuses them, and Docker mounts `/proc/sys` read-only, where bubblewrap sets
    that the command can make none. So a run in a container needs profiles that allow them and a writable
    `/proc/sys`: on Ubuntu 24.04 it starts with `--security-opt seccomp=unconfined --security-opt
    apparmor=unconfined --security-opt systempaths=unconfined`, and not without the last
    ([measured](../measurements/gate-directory-moves.md#in-a-container)). Those limits kept the container
    from the host's kernel settings: lift them only for a container you throw away.
    Ubuntu restricts them through AppArmor. Ubuntu 26.04 loads a profile that lets bubblewrap make them
    and keeps them from what it starts, so installing `bubblewrap` is enough. On 24.04 load that
    profile yourself:

    ```bash
    sudo apt-get install -y bubblewrap apparmor-profiles
    sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
    sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
    ```

    `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` lifts the restriction for every
    program on the host instead, so do it only on a host you throw away, such as a GitHub-hosted runner.
    The gate's sandbox refuses the same with either. The `Gate sandbox` workflow checks both setups on
    24.04, and bubblewrap alone on 26.04.

  `run` starts a probe in the sandbox before it makes anything, and refuses the run when it cannot
  start, with the reason and how to go on: inside another sandbox, such as an agent's,
  `sandbox-exec` applies no profile but the one already applied. `resume` and `answer` probe the
  program the run started with again, and refuse while it cannot start. `"gateSandbox": false` in
  `.pharn/loop.json` at the base turns the sandbox off, and only there: no option of the command
  line does, and `run` and the summary say so. A gate command can then move a directory away and
  back, or mount other code over one, unseen (above). Not held by the sandbox: a process a command has
  a service outside it start,
  such as `launchd`, `systemd --user` or a container daemon whose socket it can reach (reasoned,
  not measured), which could move or mount over the directories for it; and what the command
  reads, writes elsewhere or sends: `--sandbox`
  ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) is planned for that.
- **Each round starts from the turn's commit alone.** Before the first command of a round after a
  build or fix turn, the driver removes everything from the run's worktree but its `.git`: the files
  git ignores, such as `node_modules`, `dist`, caches and `.env`, the checked-out submodules, and what
  git never lists. Then it checks the commit out from your repository's own objects, where the squash
  reads it, into a new index, every file of it whatever sparse checkout your repository or a turn sets
  ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)), and the setup command runs again
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)). So a module a turn wrote where git
  ignores it, a package it installed and did not record, a tool it put in `node_modules/.bin` and the
  build output of a file it removed do not reach the gate, as they would not reach a new clone. The
  base's round started the same way, so a project that passes at entry needs nothing more.
  - **The setup command must be one that can run again.** It runs once at entry and once per round, in
    a worktree with no file of the run before it. One that makes something outside the worktree once,
    such as `createdb app`, fails the second time: write `createdb app || true`. What it installs must
    be named by files the commit holds.
  - **A setup command that fails after a turn is a red round**, not a stop: it passed on the base, so
    the turn's change made it fail, such as a dependency added without its lockfile. The gate does not
    run, and the next turn gets the end of its output. So is one that leaves a file git does not ignore
    other than the commit holds it, such as a lockfile `npm install` writes: the next turn's commit
    holds it. So is one that leaves a file of the commit off the disk, marked skip-worktree, as a
    `git reset --hard` or `git checkout` does in a sparse worktree: it is named as changed by the
    command. One whose output differs at each run is red each time, and the run stops at its cap. It
    also fails for a network that is down, which costs a turn. It has a time limit after a turn, four
    times what it took at entry and at least 2 minutes (`--gate-floor` raises it). One that changes a
    gate file or moves HEAD stops the run `needs-person`.
  - **What it costs** is the setup command, the removal and cold caches, once per round: 1 to 3 s of
    setup and removal in four projects, 16 s in one with 79,000 files under `node_modules`, with no
    download, against rounds of 4 s to 10 minutes
    ([measured](../measurements/clean-rounds.md)). In a sparse checkout each round writes every file
    of the commit, as in a full one, and takes about as long: 7 to 25 s of the driver's own work in
    repositories of 12,000 to 70,000 files, on a laptop, against 7 to 23 s in a full clone
    ([measured](../measurements/sparse-partial-clone.md)).
  - **What git writes is what the commit holds.** git converts a file when it checks the commit out, as
    filters, attributes and settings say, and an agent turn can write them where no commit holds them:
    in the repository's configuration, `config.worktree`, `.git/info/attributes` or a `.gitattributes`
    git ignores. The commit would then hold code with a bug, and the gate run code that works
    ([CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345)). Three checks keep the gate on what the commit holds:
    1. **A round runs no filter but Git LFS and git-crypt, as they were before the run's first step.**
       Before any step, `run` records the settings of these two that the base's own `.gitattributes` name,
       or that your global or system configuration defines, when each is as `git lfs install` or `git-crypt unlock`
       writes it and its program is outside the repository, through no symbolic link in it. A program
       named without its path is recorded by the path it is found at then, so one a turn puts first on
       your `PATH`, such as in the checkout's `node_modules/.bin`, does not run. The round's checkout,
       each tree id the driver reads and its commit of a turn run them as recorded, whatever a turn
       rewrites or unsets ([CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369)). So Git LFS installed
       with `git lfs install --local`, as actions/checkout does with `lfs: true`, and git-crypt convert
       each round's files as they do the entry round's. Any other filter is turned off by its name at the
       round's checkout, at that of a moved submodule, and whenever the driver reads a tree id, whatever
       configuration defines it: the repository's own, your global or system one, or a `-c` of the run's
       own environment ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)). What it runs may be a
       file a turn can write: a script of the repository or of its git directory, or one its command does
       not name, as `python -m nbstripout` loads a `nbstripout.py` at the top of the work tree first. It
       then runs nothing: the round checks out the bytes the commit holds. In a submodule only the
       recorded filters run that your global or system configuration defines, with the settings it has there, as in
       any repository. A `process` the turn adds where the record
       has none turns a required filter off, so its checkout fails and the run stops
       `terminal (git-error)`. The driver's commit of a turn still runs every filter, so a filter that only
       cleans, such as nbstripout's, keeps its work: the commit holds a notebook the turn wrote without its
       outputs, and the round checks that out. A file the turn left as it was stays as the commit before it holds
       it, though the filter would change it, also when the turn staged or committed it that way itself
       ([CORE-1532](https://linear.app/pharn-dev/issue/CORE-1532)). A file the turn moves is cleaned at its new path.
       So is one whose conversion the turn asked for, though its bytes on disk are as they were: the commit's
       `.gitattributes` give it another `filter`, or other line ends, than those of the commit before, or the turn set
       the filter up or changed its program. The run then delivers a secret the turn put under git-crypt encrypted. A turn
       that sets the filter up in the repository's configuration itself stops the run before it is committed (below, "The
       repository's hooks and git settings"): what it wrote stays in the run's worktree.
       Not seen as the turn's: a filter set up in an earlier turn or by the setup command, and one a turn gives a file
       in `.git/info/attributes` alone. A later turn that only has git clean such a file again leaves it as it was,
       so a secret under an encrypting filter other than git-crypt can stay in plaintext: read the diff.
       With git-crypt it is encrypted. The filter starts for a file that is put back as often as for one the turn
       changed, so a turn that touches many of them can bring the commit to its limit of 30 minutes.

       Git LFS starts programs of its own settings too, and a turn can write those
       ([CORE-1380](https://linear.app/pharn-dev/issue/CORE-1380)), or change what they run. So at a round's
       checkout and when the driver reads a tree id, git-lfs does not read git's configuration
       ([CORE-1531](https://linear.app/pharn-dev/issue/CORE-1531)). It reads a file the driver wrote just
       before, in a temporary directory that goes once the call ends. That file holds an empty `lfs.url`,
       and `lfs.storage`, `lfs.fetchinclude`, `lfs.fetchexclude`, `lfs.skipdownloaderrors` and
       `core.sharedRepository` as git's configuration sets them then, the `fetch` ones and
       `skipdownloaderrors` also as the commit's own `.lfsconfig` does. Where none of these sets one of the three, that file says that
       no pointer is left, so a `.lfsconfig` that is a link counts for nothing, and neither does a file that one includes. A clone reads the commit's `.lfsconfig` too, so what the
       `fetch` ones leave as a pointer there is one in the gate as well, also when the turn wrote them. The diff shows
       it, but of a submodule it shows only that it moved. `lfs.skipdownloaderrors` in that file is another matter: a
       round downloads nothing, so it leaves the pointer of each object that the repository lacks, also of one that the
       turn deleted there, and a clone downloads the content
       ([CORE-1657](https://linear.app/pharn-dev/issue/CORE-1657)). In a submodule the run moved, these three do not
       count as the submodule's own configuration sets them: a turn can write it, and the round takes it out right after its checkout
       ([CORE-1602](https://linear.app/pharn-dev/issue/CORE-1602)). So git-lfs knows no extension,
       server, transfer agent, `ssh` or credential helper, also when a file that the checkout itself writes
       names one, and downloads no object. The driver asks git each time whether it reads that file, and
       stops the run when it does not.

       One of these five settings with a line break in its value, or a byte that is not UTF-8, stops the run
       too: a git-lfs before 3.8.1 takes what follows a line break for a setting of its own. Only git-lfs
       3.8.1 was run. What older ones do was read in their source, not run: they get their settings from
       `git config` as well, so they read the same file. It also keeps from git-lfs up to 2.13.3 a transfer
       agent that your global configuration names for one server, which that version looks up by the remote's
       URL.

       So a round needs each Git LFS object of its commit to be in the repository already, or in the
       submodule. `run` downloads those of the base before the first step, with your whole configuration, but
       none that this configuration or the environment leaves out, and Git LFS keeps what a turn commits. An
       object missing at a round fails its checkout, and the run stops `terminal (git-error)`. The stop
       names the file and says that a round downloads none. That stops these honest runs:
       - a person deletes the objects during the run, such as with `git lfs prune --force` on another
         branch. A new run downloads those of its base again;
       - `run` left an object out that a later commit needs. `lfs.fetchexclude` or `lfs.fetchinclude`, such as
         in the base's `.lfsconfig`, leaves out the files of a directory, and a turn moves one out of it or
         drops the setting. Or `GIT_LFS_SKIP_SMUDGE=1` was set for `run` and is not for a later round, as in a
         `resume` from another shell;
       - a turn commits a pointer without its content, such as with `GIT_LFS_SKIP_SMUDGE=1` in the agent's
         shell, or restores an old version with `git show <commit>:a.bin > a.bin`;
       - the setup command checks a submodule out with `GIT_LFS_SKIP_SMUDGE=1`, or sets `lfs.fetchexclude` in the
         submodule's own configuration, and the run moves it. That
         clone is the setup command's: what you fetch in your repository does not reach it;
       - the run moves a submodule whose `lfs.storage` is relative, at the round after (the item on
         `pharn-loop-left-*` below).

       In the second and third case, `git lfs fetch --all` in the repository before a new run avoids the
       stop: it gets the objects of every commit there, when your server has them. In a submodule whose
       setup command leaves the objects out, commit the same `lfs.fetchexclude` in the submodule's `.lfsconfig`, or set
       it in your global configuration: the round then leaves these files as pointers, as your setup command does. Or have
       the setup command fetch them, with `git -C <submodule> lfs pull` and without `lfs.fetchexclude` there, which that
       command goes by too. Where
       `filter.lfs.required` is not `true`, or `lfs.skipdownloaderrors` is, the pointer's text is left
       instead, and the gate runs on that.
    2. **Every file of the commit is read back after the checkout**: its bytes, a symbolic link's
       target, its type and its executable bit. One that differs stops the run `terminal (git-error)`
       before the setup command, and the output names it, unless one of these holds:
       - git writes it so from the commit and its own `.gitattributes` alone, with no configuration,
         such as `*.bat text eol=crlf`, `ident` or `working-tree-encoding` committed;
       - both the base's and the commit's `.gitattributes` keep it in Git LFS (`filter=lfs`) and it
         holds the content its pointer names, a pointer of the v1 spec with no extension;
       - a filter recorded under 1 converts it, and it is as the base's checkout wrote it: `run` records the path, the blob, and the SHA-256 and size of the bytes, and the
         commit must hold the same blob there under the same filter.

       Each file is read once per round, one a filter converts twice. The read-back fetches nothing a
       partial clone lacks. The checkout leaves no file of the commit out, whatever sparse checkout is
       set ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)): a file the read-back does not
       find, which it passes over, was removed after the checkout, and the next check names it.
    3. **git must then record the commit's tree there.** A file that something besides git's checkout
       added, removed or changed after the read-back, such as a program of your global or system
       configuration, or a directory replaced by a symbolic link, stops the run the same way, naming
       the files.

    **A file the run changes in Git LFS or under git-crypt** is judged only where the driver can show that
    the gate ran what the commit holds. In Git LFS the pointer names the content. For git-crypt the
    commit must hold the file encrypted, the key must be the one the run started with (its SHA-256 is
    recorded, never the key), and git must write the same bytes from the commit with that key and the
    recorded filter alone. This holds for each file that the `.gitattributes` of the commit or those from
    before the first agent turn give git-crypt, so a turn that empties `.gitattributes` does not get one
    delivered in plaintext, and for a file the setup command writes under git-crypt before that turn. A key
    file that is a symbolic link is read where it leads, as git-crypt reads it. Otherwise the run stops `terminal (git-error)`, naming the file. Not seen: what
    a turn copies out of such a file, or moves, to a path that neither gives git-crypt, since the agent
    reads the files decrypted. Read the diff before you publish it.

    **git-crypt finds its key in a run's worktree**: it looks under `git rev-parse --git-dir`, which in a
    linked worktree is another directory
    ([git-crypt#105](https://github.com/AGWA/git-crypt/issues/105)), so `run` links the repository's
    `git-crypt` directory there. `clean` removes the link and keeps the key.

    **Line ends are those of a clone.** The worktree's checkout and each round's run with
    `core.autocrlf=false` and `core.eol=native`, whatever your configuration sets: a project that needs
    CRLF in a file says so in `.gitattributes`.

    **A base no round would take is refused at `run`** ([CORE-1370](https://linear.app/pharn-dev/issue/CORE-1370)).
    Right after it checks the base out, `run` refuses the base, naming the files and what to do, before
    the setup command and any agent turn, and leaves no worktree and no branch:
    1. when a filter other than Git LFS and git-crypt, or one of these two set up another way, such as
       git-crypt with `--key-file`, converts a file. Such a project, one that uses transcrypt for
       example, cannot run. Nor can a base with files in Git LFS while any configuration sets a Git LFS extension.
       A filter that only cleans, such as nbstripout's, converts nothing at a checkout. Whichever configuration sets it
       up, the repository's own, as `nbstripout --install` does, or your global or system one, as with `--global`, and
       whichever attributes file names it, it is not refused, also when the base
       holds a file it would change, such as a notebook with its outputs: the run delivers that file as the base
       holds it unless a turn changes it, puts it under the filter or sets the filter up
       ([CORE-1532](https://linear.app/pharn-dev/issue/CORE-1532),
       [CORE-1616](https://linear.app/pharn-dev/issue/CORE-1616)), but for the known gap where the filter covers
       `.gitattributes` too (above, [CORE-1664](https://linear.app/pharn-dev/issue/CORE-1664)). So a turn that only runs
       `git add --renormalize` leaves no change. git that a gate command starts, as `git diff --exit-code`, still runs the
       filter and can name such a file, depending on the second the file was written in: that gate is then red, at entry
       too, and the run stops there. Commit the file as the filter writes it, with `git add --renormalize :/`, or take the
       filter out of git's configuration for the run. git-crypt is another matter, since the commit of a turn encrypts each
       file it covers: a base that holds one in plaintext, an empty one too, is refused, whichever configuration sets
       git-crypt up. Where it is set up as `git-crypt unlock` does, 3 below does it. Where it is set up another way, or in the
       repository's own configuration with no `.gitattributes` of the base that names it, run `git add --renormalize :/`,
       commit the result with the attribute in `.gitattributes`, and then set it up so: `git-crypt unlock` refuses a checkout
       where git shows a change, as it can for that file before. Or take the filter out of git's configuration for the run.
       A git-crypt filter turned off with `clean = cat`, as some use such a repository without the key, is refused the
       same way, though git encrypts nothing through it: the refusal's message says that git would, which is not so
       there. What `cat` is depends on the `PATH`, where a turn can put another one. Take the filter out for the run.
       A filter that does not work in the run's worktree, `required` or not, stops the run only
       when a turn changes a file it covers or puts one under it, but for one that is `required` and has neither
       a `clean` nor a `process` (below, [CORE-1614](https://linear.app/pharn-dev/issue/CORE-1614));
    2. when git wrote a file otherwise than the base holds it and none of the above explains it, such as
       through an attribute only in `.git/info/attributes` or in your own attributes file: commit the
       attribute in `.gitattributes`. So is a repository on a file system without symbolic links or
       executable bits. So are two paths that differ in letter case only and hold other contents, on a file
       system that does not tell them apart, also where your sparse checkout kept them out: the message
       names both, and one has to be renamed ([CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372)). A
       base whose two hold the same contents is taken, but a turn that edits that file stops
       `terminal (git-error)`: git records the edit under one of the two names;
    3. when git would record a file otherwise from that checkout, such as one with CRLF line ends under a
       `text` attribute: run `git add --renormalize :/` anywhere in the checkout, after
       `git sparse-checkout disable` in a sparse one, and commit the result. That works on a detached HEAD too, as
       on a release tag: run from that commit. Where Git LFS or git-crypt does it and the base has to stay as it is, take
       the filter out of git's configuration for the run. Every file is hashed again for this, also one a round would pass over
       because its stat did not change, so a base that some runs got through is refused now. On macOS so is a base
       that holds some names with composed letters (NFC) and some with decomposed ones (NFD), when the run's worktree is on an
       HFS+ volume, which decomposes them all: put it on an APFS one, by `XDG_STATE_HOME`
       ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)).

    This reads every file of the base twice, once per run, and runs the `clean` filter of Git LFS and git-crypt over
    every file one keeps, and no other `clean` filter. That is not measured for a large Git LFS project. What a turn commits is still judged at its
    round, and stops it there, though honest: a file a run moves into Git LFS under a pattern the base lacks,
    and what this list names when a turn brings it.

    Not covered: a git-lfs or git-crypt program inside the main checkout, when `run` starts in a linked
    worktree and the repository's git directory is kept apart from that checkout (`--separate-git-dir`),
    since git then does not say where it is; what git-lfs and git-crypt do, which a
    turn can change by writing outside the worktree, such as in your home directory
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)); a git that the setup command or a gate
    command starts, which runs the filters of your configuration as it would for you, and has git-lfs
    download an object as it would for you; a process that a service outside the run
    starts (item on what a step leaves running, below); the
    files a checked-out submodule holds beside those of its commit (next paragraph); and a setup command
    that checks files out again. How each kind of project ends is [measured](../measurements/checkout-conversions.md).

    **The files of a submodule are read back too** ([CORE-1368](https://linear.app/pharn-dev/issue/CORE-1368)). An agent turn can write a
    submodule's own git directory, under `.git/worktrees/<id>/modules/`, and a smudge filter, `ident`,
    `eol` or `working-tree-encoding` set there converts its files at a checkout, or takes one out of Git LFS so that
    its pointer is there, while git shows no change in it. So the driver compares the bytes of every file with the commit recorded for the submodule, at
    any depth, at two moments:
    1. **after the round's checkout, one the run moved or added**: a file that differs, or whose pointer is there because
       an attribute no commit holds takes it out of Git LFS, stops the run
       `terminal (git-error)`, naming it by its path from the root. The driver asks git for these attributes before that
       checkout, since what it writes can change the answer. When `info` or `info/attributes` there is a symbolic link, each
       pointer that is left of a file in Git LFS stops the run: what the link leads to can change while git writes the files.
       The driver has to ask at all since that checkout reads the submodule's own git directory
       ([CORE-1663](https://linear.app/pharn-dev/issue/CORE-1663)). A pointer in a directory for which the file system finds a
       `.gitattributes` that the commit holds under another name, such as `D/.gitattributes` for `d` on macOS, stops the run
       too: a clone on Linux may get the content. Rename one of the two. So does an honest setup command that sets such an
       attribute in the submodule's `info/attributes`: commit it in the submodule's `.gitattributes`. No filter runs at that
       checkout but the recorded ones that hold in a submodule (above), its line ends are those of a clone, and neither the attributes file
       that your own configuration names nor an `attr.tree` or a `core.ignoreCase` of the submodule's applies;
    2. **after a later round's setup command, every checked-out one**: one that holds a file otherwise
       makes the round red. The red line, and the next turn's prompt, say that the submodule holds files the
       run's commits do not record. Not counted: a submodule whose files that differ, and their bytes and
       executable bit, are what they were just before the first agent turn, at the same recorded commit,
       such as CRLF line ends that your global `core.autocrlf=true` gives it at every checkout, or a file
       the setup command patches the same way each time. One where git tracks a file that is there and
       that the recorded commit does not hold, or neither tracks nor has on disk one the commit holds, is
       named too, by those paths and what is there: a checkout that read another tree leaves that, and git
       shows no change ([CORE-1383](https://linear.app/pharn-dev/issue/CORE-1383)). A file that is gone and still
       tracked is not counted, nor is one git does not track.

    As for the project's own files, one git writes so from the submodule's commit and its own
    `.gitattributes` alone counts as the commit's, and so does one that these keep in Git LFS and that
    holds the content its pointer names. This reads every file of each checked-out submodule once before
    the first agent turn and once per round, and those of a moved one once more. A file
    that differs is read a second time, for the record. The time is not measured.

    What this costs an honest run: a setup command that writes a tracked file of a submodule another way
    each time, such as with a timestamp, makes every round red, and so does one that stages a new file there
    with other content each time. So does one that patches or decrypts a file
    of a submodule the run also moves, since the record is of the commit from before, or that stages a
    new file or runs `git rm` there when the commit the run moved it to does not hold that change. And a
    run that moves
    a submodule whose files git-crypt, set up in your global or system configuration, decrypts
    stops `terminal (git-error)`. Two more honest cases:
    - a setup command that writes a submodule the run moved again, such as `git submodule update --force`
      with your global `core.autocrlf=true`, makes every round red;
    - a run that moves a submodule to a commit with two paths the file system takes for one, such as
      `README` and `readme` on macOS, stops `terminal (git-error)` when the two hold other contents. The
      message names both paths.

    Not compared: a file the setup command, a hook or a filter it runs there adds to a submodule and does
    not stage, or removes from it and leaves in its index (one marked skip-worktree and removed makes the
    round red, above).

    **The setup command finds each submodule's git directory as git clones it**
    ([CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375)). `git submodule update` starts the hooks,
    the filters and the `core.fsmonitor` that a submodule's own git directory names, under
    `.git/worktrees/<id>/modules/`, and an agent turn or a gate command can write them there. Such a
    program can leave the submodule's files as committed and write code where git ignores it, or add a
    file beside them. So before the setup command of each later round the driver makes each of these git
    directories again: its objects, refs, reflogs, stashes, remotes and Git LFS store stay, with the URLs of
    its own submodules, and its hooks, `info/` and every other setting are those of a new clone, your own
    template's included. Such a
    submodule reads no replace ref and no commit-graph file either. The `.git` directory of a submodule the
    run moved, when it is in the work tree, is made again the same way.
    - A HEAD that is missing there or that git does not read, or no `refs/`, is mended, and the commits stay.
    - What you or an agent set there during the run, such as a `user.email`, a hook, a sparse checkout or an
      unlocked git-crypt key, is gone at the next round. What the setup command sets, it sets again.
    - **What a round does not know there is moved aside, not deleted.** A round deletes symbolic links, empty
      directories, the index, `config.worktree`, `FETCH_HEAD`, `ORIG_HEAD`, `COMMIT_EDITMSG`, `description`,
      and `hooks/` and `info/` when they hold files only. Anything else goes to a new directory
      `pharn-loop-left-*`, under the path it had: in `.git/worktrees/<id>/`, beside `modules/`, or in the
      `.git` directory of a submodule the run moved, when that one is in the work tree. There it goes with that
      `.git` directory, once a later turn puts the submodule back at its old commit. git does not look in either
      place, so for git it is gone. This is so for:
      - a directory that git does not take for a repository and that a round cannot mend, such as one with no
        HEAD and no `objects/pack/`, or whose `objects` is a link to a disk that is not mounted. The setup
        command then clones that submodule again;
      - what another tool keeps there, such as git-annex's objects, a rebase in progress, or the record of a
        `git worktree` with the repositories of that worktree's own submodules;
      - a Git LFS store at another place than `lfs/`, as a relative `lfs.storage` gives it: the setup
        command's Git LFS downloads its files again, and each round can move another copy, which takes disk
        space until `clean`. For a submodule the run moved, the next round's checkout, which downloads nothing,
        stops the run `terminal (git-error)`;
      - a directory or a file there that a link beside it named, such as the target of an `objects` link: the
        repository does not work until the setup command clones it again.
    - **`pharn-loop clean` does not look inside `pharn-loop-left-*`**: a commit that is only there goes with the
      run's worktree, and neither `clean` nor the run says so. Before `clean`, look for one with
      `ls -d .git/worktrees/<id>/pharn-loop-left-*` in your repository and `ls -d <path>/.git/pharn-loop-left-*`
      for a submodule in the run's worktree. To get its commits back, copy the objects into a clone of the
      submodule, with `<left>` the moved git directory: `cp -Rn <left>/objects/. <clone>/.git/objects/`, which
      can exit 1 for objects the clone has. `git -C <clone> fsck --lost-found` then names the commits no branch
      reaches, and `git -C <clone> branch <name> <commit>` keeps one. Any other file there can be copied out as it is.
    - In the environment of the setup command, at entry too, a `submodule.<name>.update = !<command>` and a
      `core.fsmonitor` that only the repository's own configuration sets are off: git checks the submodule
      out itself. **Your own `!<command>` in `.git/config` does not run in a run either.** Set it in your
      global configuration if a run needs it. One the setup command sets itself and leaves set runs in the entry round only,
      since nothing is set before it there: have the setup command run it after `git submodule update`
      instead. One it sets, and unsets again after the update, runs in every round. `submodule.<name>.gitdir` (git 2.54) names a directory under the run's own `modules/` there.
      git reads no commit-graph file there, nor in a gate command (below).
    - **git runs no command that an `ext::` URL names, in the setup and the gate commands, at entry too and even where your
      configuration allows it** ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)): with that setting any URL runs any command, and a
      submodule's comes from the commit's `.gitmodules`. git says `transport 'ext' not allowed`. When your setup or gate
      command needs one, write `git -c protocol.ext.allow=always ...` in it, for that git alone. With
      `GIT_ALLOW_PROTOCOL` in your environment git reads no such setting, and `ext` is taken out of that list: write
      `GIT_ALLOW_PROTOCOL="$GIT_ALLOW_PROTOCOL:ext" git ...` in the command then, which keeps the others.
    - Any other hook or program that a turn puts in your repository stops the run before the setup command starts
      (below, "The repository's hooks and git settings").
    - Only the run's own git directories are written: those under `modules/` in the worktree's git directory,
      and the `.git` directory of a submodule the run moved. A symbolic link there is removed, but for
      `objects`, and what it names stays, or is moved aside when it is in the same git directory (above). When `config`
      is a link, the settings of the file it names are not read: the remotes and the URLs of its own
      submodules are gone from the new `config`, and a repository that keeps its refs in a reftable shows none of
      them, though the files stay. The run stops `terminal (git-error)` before anything is removed when the worktree's git
      directory or `.git/worktrees` is a symbolic link, when its `commondir` names another git directory than your
      repository's, or when another file system is mounted at `modules/` or in one of them. It stops too when
      the name of a submodule is not UTF-8.
    - A process that runs beside a round can put a link in the place of one of these directories while the round
      writes it, and the round then goes on in the directory the link names: in a repository of yours it deleted the
      index and the hooks, and the commits stayed. What a step leaves is ended or stops the run before the next round (item on what a
      step leaves running, below), but a service outside the run can start one. It runs as you, so it can delete those files itself.
    - It takes at most 0.12 s a round for one submodule and 1.5 s for 50 on the machine it was measured on
      ([measured](../measurements/setup-submodule-programs.md)).
    - Not covered: a git directory elsewhere that the setup command itself gives a submodule at entry, which
      no round makes again.
  - **The gate files git ignores stay**, since each is held against a record taken before the first
    agent turn (below).
  - **A submodule the run moved or added stays checked out**, at the commit the turn's commit records and
    with nothing else in it, since the gate has to run on that commit (item on submodules above). The
    driver writes every file of its commit, whatever sparse checkout its repository sets, from the
    repository the turn left there, which a new clone does not have; a
    turn that set a sparse checkout in it is red before the gate (item on submodules above). Any
    other submodule is left for the setup command: one it checked out at entry and no longer does, as
    after a turn that set its `update` to `none` in `.gitmodules`, makes the round red, or stops the run
    where that command runs `git submodule update --init` (above).
  - **Only the run's own worktree is emptied.** The driver first checks, as `clean` does, that the path
    is named by the run's id, that git records it as a worktree of this repository, and that the
    directory there is that worktree: one replaced by a symbolic link, by another repository or by
    another worktree stops the run `terminal (git-error)` with nothing removed. So does one that another
    file system is mounted in. A mount of a directory of the same device is seen on Linux only, in
    `/proc/self/mountinfo`; on Linux, when that list cannot be read, the run stops the same way. A symbolic link in the worktree is removed, and what it names stays. A
    directory the run's user owns and cannot write, such as one a turn made read-only, is opened for
    that user first, following no link; one set aside keeps its mode. One the user does not own and
    cannot write, and one it cannot read or enter, stops the run `terminal (git-error)` before
    anything is removed. A file that still cannot go stops it the same way, after others may have been
    removed.
  - **While a run goes on, its worktree is no place for a file of yours**: the next round removes it. When
    a killed run is resumed or a question answered, the driver cannot always tell your files from the
    run's, so `resume` and `answer` remove none: if a step was in flight, or anything in the worktree is
    as new as or newer than when the driver last left it with no step running, which it marks in
    `<worktree>.stamp` beside it by that file system's clock once that clock has moved past the run's
    last write, the next round moves all but the commit's own files to
    `<worktree>.left-<n>` beside the worktree and says so. With no mark, or a worktree on another file
    system than its mark, it does the same. `clean` removes the mark. That can hold a whole `node_modules`. No command removes it: `clean`
    names it, and you delete it. A file that git does not ignore makes `resume` refuse, as before. `run` moves
    what its new worktree holds beside the base to such a directory too, before its first step (item on fetches
    below).
  - Not covered: a file outside the worktree, in the directories above it, the home directory or the
    git directory, and what a process that a service outside the run starts writes after the removal
    (item on what a step leaves running, below); code the
    setup command runs that the comparison with the base does not reach (below,
    [measured](../measurements/setup-turn-code.md)): a file a script names by a path it computes, a
    file that a file inside a submodule names when neither the checkout `run` starts in nor the entry's setup command
    has the commit the base records for it, what a file inside a submodule of a submodule names, and such a file itself
    unless a text runs it (known gap above), a dependency from a registry or a git remote with an
    install script, which needs the network ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)
    runs the setup command with no network); what a gate command writes where git ignores it, which later commands of the round read, as
    they read a build's output (known gaps above); a program that your global configuration names, which a turn that can write your home directory can change
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)); and the test command after the test turn, which
    runs in the worktree as that turn left it.
- **The gate commands come from `--gate`, or from `package.json` at the base commit.** With no
  `--gate`, a run takes the scripts that the base commit's `package.json` defines: `test:coverage`
  (or else `test`), `lint`, `typecheck` and `format:check`. Each runs as the base commit has it,
  with the worktree's `node_modules/.bin` first on the `PATH` and its `pre` and `post` scripts
  around it, not through `npm run`, so an agent that edits `package.json` does not change the gate.
  npm's `npm_*` variables are not set. A script that calls `npm run <other>` itself runs the work
  tree's `<other>`: a turn that makes it differ from the base's stops the run for a person (below).
  Other projects name their commands with `--gate`. `--gate` comes from the command line, and is not
  read from the base commit; the `gate` key of the configuration file is. `package.json` is read as
  npm reads it, here and in the comparison below: one byte order mark at its start is dropped, and a
  file that starts with two is not JSON. Adding or dropping the mark alone still counts as a change
  of every listed key that either side holds (below), because some tools read the file without
  dropping it and silently ignore their key. A key written twice in one object is read two ways:
  npm, pnpm and JSON.parse take its last value, and `node --run` its first, matching a name only as
  written, with escapes not decoded. A run without `--gate` refuses a `package.json` that writes
  `scripts`, or a script it takes, twice, and `init` then leaves the gate to fill in. Any run
  refuses a base whose `package.json` writes `scripts`, or a script or key it compares (below),
  twice, before anything is made for it, or at entry when only a submodule that your checkout lacks leads to that script
  (below). A script whose only key is written with escapes is missing
  for `node --run`, so a gate command that runs it fails, which is red and not green.
- **A run that changes how the gate runs stops.** After every step but the check (the setup
  command, each entry and gate command, and each agent turn once it is committed) the driver
  compares what the work tree then holds with the base, before any later command can read the
  change. After an agent turn, and after the setup command or a gate command of a later round, a
  difference stops the run `needs-person (gate-command-changed)`; after the setup command or an entry
  command at entry, which run on the base, it stops the run `blocked-at-entry (gate-changed-at-entry)`, since the project's own
  commands changed the gate. A gate command that rewrites a gate file stops the run even in a round
  that would end green. The stop names each script, key and file, at most five, then how many more.
  An agent turn is committed: the branch shows what it did. The prompt does not tell the agent.
  What is compared:
  - **The package scripts the gate runs**, by their exact text in the root `package.json`, a script
    that is absent counting as a value. They are the scripts taken from `package.json` and the scripts
    a `--gate` command or the `--setup` command names, then every script one of those names, to any depth, each with its `pre`
    and `post` scripts, whether the base has them or not. A name is a word of a command's text (split
    at blanks, quotes, `=` and `;`, `&`, `|`, `(`, `)`, `<`, `>`), the part of a word after `npm:`,
    `pnpm:`, `yarn:`, `bun:`, `node:` or `deno:`, or every script that a word with `*` matches, `*`
    matching any characters, compared one character at a time, so no word makes it slow. Only a name
    the base's `package.json` defines is followed. A package manager's command also names the
    scripts it runs without naming them, whether the base defines them or not, since adding one
    changes what it runs: `test` for npm's `t` and `tst`; `install`, `prepublish`, `prepare` and
    `dependencies` for `install`, `ci`, `rebuild`, `update`, `dedupe`, `prune` and their aliases;
    those and `test` for `it`, `cit`, `sit` and their long forms; `pack` and `prepare` for `pack`;
    those, `publish` and `publishOnly` for `publish`; and `stop` and `start` for `restart`. `rm`,
    `ln` and `add` are left out, being shell commands too. So `npm run test:unit`, `pnpm lint`,
    `node --run x`, `node --run=x`, `nx run-many --target=x`, `run-s test:*`, `npm ci` and its
    `prepare`, `npm cit` and `concurrently "npm:a"` are followed, and `make test` follows the `test`
    script when the base has one. Yarn's bare `yarn`, which installs, names none. A watched script
    that either side writes twice counts as changed, even when JSON.parse reads the same text, and
    so does every watched script, with `scripts` itself, when `scripts` is written twice. Keys are
    compared as JSON.parse decodes them, so `"te\u0073t"` repeats `"test"`.
  - **The settings kept in the root `package.json`**: the keys `jest`, `ava`, `mocha`, `nyc`, `c8`,
    `eslintConfig`, `eslintIgnore`, `prettier` and `stylelint`, by their JSON value, a key that is
    absent counting as a value. A byte order mark added at the start of the file, or dropped from
    it, counts as a change of each of these keys that either side holds, even when its value is the
    same: some tools read the file without dropping the mark and silently ignore their key. The
    scripts are still compared by value alone, since npm, pnpm and `node --run` drop the mark. A
    `package.json` git cannot read stops the run `terminal (git-error)`; one that is not JSON counts
    as having none of them. A key written twice at the top, or holding a key written twice at any
    depth, counts as changed.
  - **The gate files**: every path added, removed, changed or renamed in or out that matches a
    pattern of the default list or of `gateFiles` (`--gate-file`, once per pattern). The default list
    is the test runners' `vitest.config.*`, `vitest.workspace.*`, `vite.config.*`, `jest.config.*`,
    `playwright.config.*`, `cypress.config.*`, `karma.conf.*`, `.mocharc*` and `ava.config.*`; the
    coverage tools' `.nycrc*`, `.c8rc*` and `.coveragerc`; Python's `pytest.ini`, `tox.ini` and
    `noxfile.py`; the build and task runners' `Makefile`, `makefile`, `GNUmakefile`, `justfile`,
    `Taskfile.yml` and `Taskfile.yaml`; the package managers' and runtimes' `.npmrc`, `.pnpmfile.*`,
    `pnpm-workspace.yaml`, `.yarnrc`, `.yarnrc.yml`, `.pnp.cjs`, `.pnp.loader.mjs`, `bunfig.toml`,
    `deno.json` and `deno.jsonc`; the
    lint, format and type-check tools' `biome.json`, `biome.jsonc`, `eslint.config.*`, `.eslintrc*`,
    `.eslintignore`, `.prettierrc*`, `prettier.config.*`, `.prettierignore`, `.stylelintrc*`,
    `stylelint.config.*`, `.stylelintignore`, `tsconfig*.json`, `jsconfig*.json`, `ruff.toml`,
    `.ruff.toml`, `mypy.ini`, `.mypy.ini`, `.flake8`, `pyrightconfig.json`, `.pylintrc` and
    `pylintrc`; and `.gitignore`, `.ignore` and `.rgignore`, which the tools that honour them read as their
    ignore lists. The first also says what git ignores below. `pyproject.toml`, `setup.cfg` and `Cargo.toml` are not on it: they
    hold the dependencies too, and listing them would stop honest runs. Nor is pytest's
    `conftest.py`: a task that adds tests often adds or edits one. A project whose runner reads its
    settings from one of them lists it in `gateFiles`. A pattern with no `/` matches the file name
    at any depth; one with `/` is relative to the repository root, and with no `*` it covers a
    directory of that name too; `*` matches within a name. Names compare on every system as macOS
    compares them by default: letter case is ignored, a letter in two Unicode forms is one, and a
    long s is an `s` ([CORE-1630](https://linear.app/pharn-dev/issue/CORE-1630)). HFS+, the older file system of
    macOS, also passes over some characters of no width in a name. Where the run's worktree is on such a volume, a gate file
    a turn adds under a name that holds one is not seen, though a tool opens it; this was not played as a whole run
    ([CORE-1635](https://linear.app/pharn-dev/issue/CORE-1635)). A pattern that is absolute, holds an empty, `.`, `..` or `.git` part, a `\`, `**`, `?`,
    `[`, `]`, `{` or `}`, or starts with `:` or `!`, is refused. No commit holds a file under a `.git`, in any letter case,
    so such a pattern would match nothing ([CORE-1672](https://linear.app/pharn-dev/issue/CORE-1672)).
  - **Every program git holds in a `node_modules/.bin`**, at any depth
    ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)): the gate commands and `npm run` have that directory
    first on the `PATH`, so a `node` a turn commits there would run in place of yours. A `node_modules` or
    `node_modules/.bin` that is itself a link or a submodule in the commit counts too. So does what a link there leads
    to at the base, one link far: the file behind `node_modules/.bin/vitest`, as npm installs it, or the programs of
    the directory that a link in place of `node_modules` or `.bin` names, and no file deeper in it; of a link into a
    submodule, only that the turn moves the submodule to another commit counts. In a project that commits
    `node_modules`, a turn that updates such a dependency stops for a person; what the program loads is not compared
    (known gap above). Letter case is ignored, and a long s (`ſ`) counts as an `s`, as on macOS.
    A project that does not ignore `node_modules`, and whose setup command writes a program there or links the
    directory, is stopped at entry, and a turn that links it stops the run too. The summary says how to go on: add
    `node_modules` to `.gitignore`, with no `/` at its end, since `node_modules/` does not name a link, and untrack
    what git holds there with `git rm -r --cached`, or commit the change yourself.
  - **The files the setup command reaches**: the setup command runs again before each round, on the
    turn's commit, so every file of the base commit that a word names in its text is a gate file, such
    as `setup.sh` in `sh setup.sh` or `requirements.txt` in `pip install -r requirements.txt`; so is
    one a word names in a root `package.json` script the setup command reaches (the scripts above,
    from the setup command alone, so a test file a test script names is not one), in the package
    managers' files at the root (`.npmrc`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `pnpm-workspace.yaml`,
    `.yarnrc.yml`, `.yarnrc` and `bunfig.toml`: pnpm's `pnpmfile` and what its hooks file loads, Yarn's
    `yarnPath` and `plugins`) and, when the setup command runs an install, in the install scripts of
    every other `package.json` of the base; then one a word of such a file's own text names, and so
    on, to any depth. A command of such a file that starts with a package manager (`npm`, `pnpm`,
    `yarn`, `bun`, `corepack`, `npx`, `pnpx`, `bunx`, by their file name, `node --run` and `deno task`)
    names package scripts and installs as the setup command's words do, and so does a word with a
    runner's prefix (`npm:lint`); those are watched as the setup command's are: `npm ci` in `setup.sh`
    is an install, and `in` in `for f in *` is not `npm in` ([CORE-1360](https://linear.app/pharn-dev/issue/CORE-1360),
    [measured](../measurements/setup-turn-code.md)). A program a text runs is one even when the base
    does not hold it, so that a turn cannot add it: the first word of a command when it holds a `/`
    (`./tools/local.sh`), and a word with a `/` or a `.` after a shell, `.`, `source`, `exec`, `then`,
    `do`, `else` or a runtime (`node`, `python`, `python3`, `ruby`, `perl`, `bun`, `deno`, `tsx`,
    `ts-node`), past its flags, as `tools/local.sh` in
    `if [ -f tools/local.sh ]; then sh tools/local.sh; fi`; it is read from the directory the text runs
    in, the root but for a `package.json`'s install scripts, which run in its directory. A word is split as a script's name is, with each
    leading `./` dropped, and is read from the repository root and, in a file or a `package.json`
    below it, from that file's directory too; one that a pattern above would refuse is skipped. So a program
    under a `.git` that the setup command runs is not a gate file, and a turn that changes it stops nothing
    ([CORE-1672](https://linear.app/pharn-dev/issue/CORE-1672)), but for what a run compares there from its first agent
    turn on (below): each file of `.git/hooks`, where a `.sample` may be added or removed all the same, and a file that
    a git setting of yours names. A name finds a file of the base in any Unicode form, and in any letter
    case where the file system of the run's worktree does not tell letter case apart, as macOS's does not by default
    ([CORE-1600](https://linear.app/pharn-dev/issue/CORE-1600)).
    `run` asks that file system by a name in the worktree, and writes nothing. So on macOS a word that is no path
    names a file too: `version=1`, or a comment with "license" or "todo", in a setup script names `VERSION`, `LICENSE` or
    `TODO`, and a turn that edits that file stops for a person. A name does not find a file through a link to its directory
    (known gap above). Nor is a file found whose name is not UTF-8, as Linux allows: by reading alone, a turn that edits
    one the setup command's script runs stops nothing ([CORE-1636](https://linear.app/pharn-dev/issue/CORE-1636)). The name of a package manager, a shell or a runtime (`NPM ci`) counts in any letter case where
    the file system that holds `/bin`, or node, does not tell it apart. The base's own name of the file is the one
    compared and printed. A
    bare name matches the file name at any depth, as a `--gate-file` pattern does. A path inside a
    submodule the base records is one too when the commit the base records for it holds a file there,
    read from the submodule as your checkout has it, and is followed; one `run` cannot read there, the
    submodule not being checked out or its clone lacking that commit and git not fetching it, is one
    whatever it holds, and is not followed yet. Once the entry's setup command has ended well, before any gate command
    and any agent turn, the driver reads what it reaches again, in the submodules it checked out in the run's worktree,
    at the commits the base records ([CORE-1603](https://linear.app/pharn-dev/issue/CORE-1603)): what it finds there is
    compared from that command on, and printed as `gate files the setup command reaches through a submodule it checked
    out:`. So a setup command that changes such a file stops the run at entry, as in a checkout that holds the submodule.
    It fetches nothing: a file that a sparse partial clone lacks there, and that is not on disk, is named and not followed.
    When such a file is on disk, or git fails to read one there for another reason, the run stops `terminal (git-error)` and says why, in `status` too. It stops so too when a file there
    leads to a script that the root `package.json` writes twice. It takes 0.3 to 0.6 s, once, in a project whose setup
    command reaches one submodule, and about 0.3 s more for each further one, longer on a busy machine
    ([measured](../measurements/object-copy.md)). A submodule whose clone holds that commit and whose files git cannot
    list refuses the run: one with a damaged tree does, and so does a clone made with `--filter=tree:0` that lacks
    its trees when its remote does not answer. It is compared inside the checked-out submodule. A `package.json` and a
    lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`,
    `bun.lockb`) are never one: every install reads them, and a turn that adds a dependency changes
    them. A file over 1 MiB, with a NUL byte, or that git cannot read whole (over 64 MiB), is one, and the
    files it names are not followed; its content is hashed all the same, as that of each file `run` reads here
    ([CORE-1535](https://linear.app/pharn-dev/issue/CORE-1535)). A
    path a script computes (`sh "tools/$name.sh"`) is not one. `run` prints them: `gate files the
    setup command names:`. A task that must change one, such as a dependency added to
    `requirements.txt`, stops for a person ([CORE-1362](https://linear.app/pharn-dev/issue/CORE-1362)).
  - **The install scripts of every other `package.json`**: when the watched scripts hold an
    install's, as `npm ci`, `pnpm install` and their aliases give them, the `preinstall`, `install`,
    `postinstall`, `prepublish`, `prepare` scripts and their `pre` and `post` scripts of each
    `package.json` below the root, and of each one in a checked-out submodule against the commit the
    base records for it, by their text, an absent one counting as a value: an install runs a
    workspace package's and a `file:` dependency's own, and one the setup command runs in a submodule
    runs that submodule's. The programs each links into `node_modules/.bin` are compared with them:
    its `bin`, under its `name` when `bin` is a string, and its `directories.bin`, named
    `"pkgs/a/package.json" key "bin"`, since the gate puts that directory first on the PATH. A
    `package.json` is found whatever the case of its name (`Package.json`), as a case-insensitive file
    system gives it to an install. The words of a submodule's install scripts are not followed. A
    `package.json` the turn adds with one of them is a change. The stop names it by its path, as
    `"pkgs/a/package.json" script "postinstall"`.
    pnpm's `pnpm:devPreinstall` of the root is watched with the scripts an install runs.
  - **The gate files inside each checked-out submodule**, against the commit the base records for
    it, whether the change is committed in the submodule or not, and every one a submodule the base
    does not record holds. Each is named by its path from the repository root, which a pattern with
    `/` matches as it would a file of the repository. A pattern that names the submodule itself, or a
    directory above it, covers its commit and not the files in it: what the setup command builds there
    is no change.
  - **The gate files git ignores**: just before the run's first agent turn, the driver records each
    file that matches the same patterns and that git ignores, by `.gitignore` or by the repository's
    `info/exclude`, with a hash of its content. After each later step, a file added, removed or
    changed against that record is a difference, named `ignored file`. A new `.gitignore` that a build or fix turn leaves
    where git ignores it, as pytest, ruff, `python3 -m venv` and husky write in a directory of their own, stops nothing: the
    start of the next round removes it with all it ignores, also a new file of the code that the turn wrote beside it. One that
    a test turn leaves stops the run, since no such round follows that turn. Before the first agent turn there is no
    record: a gate file git ignores that the setup command writes, and an entry command reads, is
    not compared.
  - **The repository's hooks and git settings** ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)), which no commit holds and which
    decide what git runs and says in the setup and gate commands: each file of `.git/hooks`, a `.sample` that changes included, and of
    the directory `core.hooksPath` names; each setting of `.git/config`, of `config.worktree` and of the files they
    include, whatever an include's condition says; `.git/info/attributes` and `grafts`; each file of the commit that
    `.git/info/exclude` names; and each file in the repository's git directory
    or in one of its worktrees that a setting of yours or a `GIT_` variable names, such as a credential helper or the file of `GIT_CONFIG`,
    which `git config` alone reads, but not what that file names in turn. A worktree
    that was there at the record counts to the end of the run, also when git's record of it is moved away. Where a
    symbolic link leads counts, and so does a directory that cannot be listed. So do the hooks, settings and attributes in
    the git directory of each submodule checked out in the run's worktree, from one gate command of a round to the next: a
    round makes those directories again. Nothing is turned off, and nothing in your repository is written: your
    hooks and helpers run in these commands as they do for you. The gits that read all this are the driver's, which run no hook
    and no `core.fsmonitor`, fetch nothing, and are killed after 2 minutes, the limit of the whole reading. When git gives no
    answer at all, since its configuration is
    a pipe or includes one, the run stops within about five minutes and says why. The summary, `run`, `status`, `resume` and
    `clean` say it too where the git of your checkout reads that file, after 30 seconds or, where they read all this, 2 minutes,
    and `clean` keeps the run: look at that file first. `clean` also keeps a run that has not stopped while git is that slow,
    since a `resume` may go on with it. `clean` without a run id waits once, for the first run, and names each further
    run as kept and not looked at.
    - **Not every read has such a limit** ([CORE-1669](https://linear.app/pharn-dev/issue/CORE-1669)), since a checkout can take
      long. Where a pipe stands for another file that git reads, such as `.git/info/exclude`, `.git/packed-refs`, a `.gitignore`
      or `.gitattributes` in the run's worktree or the configuration of a submodule checked out there, the commit of an agent
      turn's work ends after 30 minutes, and after a gate command the run, or its summary, waits until you end it. So does the
      squash of a green run when something beside it, such as a turn of another run, has made the configuration a pipe since, as
      long as the run's branch has not moved: the look after that has a limit (below, on the branch a turn is committed
      on). A setting
      whose value is a path of many thousand parts stops the run `terminal (git-error)`, and the next `run` refuses without a
      word of which setting it is.
    - **When.** They are recorded once, just before the run's first agent turn, after the entry's setup and gate commands.
      They are held against that record after each agent turn, before the driver commits it, so that no filter the turn set
      runs in that commit, and again after the commit; after each later setup command; and after each gate command, before the
      next one starts. A hook, a hooks directory, a `.git/info/exclude` or a file that a setting names or may include that
      nobody may read when it is recorded stops the run `terminal (git-error)`, and so does a git that fails or does not end.
      `resume` and `answer` compare first, and refuse before the next agent turn, naming what changed, also when you changed
      it. After a refused `resume`, `pharn-loop clean <id>` removes the run.
    - **A setup command may install the same hooks and settings each round, and only the same**: the same bytes, the same
      permission to execute, the same place that a link leads to, and the same values in the same file. Then it stops
      nothing, as with husky, lefthook and pre-commit, whose hooks hold no time. One that writes other hooks or settings
      than at entry stops the run. That is what a hook tool does when the turn changed the file it reads, what
      `git submodule update --init` does for a submodule the turn added and, since a run cannot tell them apart, also what an honest setup command does that puts a time or a new temporary path in a hook
      or a setting.
    - **What git ignores in the run's worktree** goes at the start of a round, so it may be gone. A hook that a build or
      fix turn writes there stops nothing, since a round follows, as with an `npm install` that installs husky's `.husky/_`
      where `core.hooksPath` names it already. A new `.gitignore` that such a tool writes beside them stops nothing either. A hook that `gateFiles` covers stays in a round, and counts. One that a test turn, a setup or a gate command writes there counts.
    - **What a stop says.** The stop names each hook, setting and file, and the summary and `status` say for each what
      it was and is, as text, also after a turn that failed or asked questions. The run's state, a file in your git directory
      that only your account may read, holds a hash and the same text. No value is in either for a key that names a password, a token, a key, a header, a proxy or a
      helper, or a value that looks like one: it says `(value not shown)`. A URL is shown without its user and its
      query. A secret that nothing of this tells is shown and stored. A short secret can be guessed from its hash.
      The path of a file that a setting or a variable names can be a whole command, with a secret argument
      ([CORE-1942](https://linear.app/pharn-dev/issue/CORE-1942)). So a path that holds another character than an ASCII
      letter, a digit or one of `._/+-` is named by its start alone, up to that character:
      `git file ".git/x.sh" (the rest not shown)`. It has its whole name only where a file of that name was there when it was
      recorded, the value that names it is shown as it is, and no blank in it comes right before a `-`. Files whose paths
      start the same share that name, and each still counts by itself: the state tells them apart by a hash of the path. Of
      one that is not there and that your own git configuration names, a stop says that, and not the value. What stands
      before any such character is shown, as the `abc` in `x.sh/abc`.
    - **What to do then.** The run is over. What the turn wrote stays in the run's worktree as it left it, and the driver commits none of it: the summary says so and
      names the worktree. `pharn-loop clean` keeps such a run, and `pharn-loop clean <id>` removes it with that work, and says
      so: copy the work out first, or commit it there. After a setup or a
      gate command the branch holds the turn's work. Look at each change. Undo what you do not
      want, with `git config --unset <name>`, `git replace -d <id>`, by taking the line out of `.git/info/exclude` or by removing
      the hook, and start a new run. It is refused while any of that is
      still there, until you say that it is yours (next item). Where `answer` or `resume` refused, undo the change and call it again, and the same run goes on.
    - **A replace ref counts as a setting does** ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)): each ref under
      `refs/replace/`, or where `GIT_REPLACE_REF_BASE` says git looks for them, that a turn, a later setup command or a gate
      command adds, leads elsewhere or removes. With one, git reads another object for the one that a commit or `origin/main`
      names, so a gate command can be shown another change and no ref moves. The git that judges a run reads none (below).
      Yours from before the run stop nothing while nobody changes them.
    - **The next run asks** ([CORE-1608](https://linear.app/pharn-dev/issue/CORE-1608)). `.git/hooks`, `.git/config`, `.git/info/exclude` and
      `refs/replace/` outlive a run,
      and `pharn-loop clean` does not touch them. So a run also keeps what it found there before its first agent turn, in
      `<id>.git-settings.json` beside its seal, and compares it once more at its end. That file goes only when nothing of the
      run can still run, nothing differs, and no ref still hides that run's change where it left it (refs, below). Otherwise the next `run` names what is not as it was before that turn, and
      refuses before it makes anything or starts a program from there. So does a `resume` of a run that was killed before
      its own first turn. What you undo needs no more. `pharn-loop git-settings accept` takes the rest as yours, and names it.
      - **A run beside another asks too** ([CORE-1626](https://linear.app/pharn-dev/issue/CORE-1626)). `run` compares with what a run that
        still goes on found as well, and once more just before its own first agent turn, after its setup and gate commands at
        entry. When something differs there, a turn of the other run can have set it, so this run names it, does not start its
        turn and exits 1. Undo the change, or wait until the other run has ended and say `pharn-loop git-settings accept`;
        `pharn-loop resume <id>` then goes on. It does not run the entry again, so what a hook or a program set there wrote in
        the worktree meanwhile can stay: look first at the gate files that the run names, or start a new run (known gap above).
        A hook or a setting of this run's own setup command that the other run did not find, such as a pre-commit hook that
        holds the path of a virtual environment in the worktree, does the same: accept that one, since the setup command writes
        it again before each round. Your own `git push -u` during the entry does the same; it also stops the other run. A run
        held so has not stopped: `pharn-loop clean <id>` removes it while `resume` would refuse it, and `clean` without an id
        keeps it and names it.
      - What counts is each hook and setting that is not **as before** the run, whoever changed it since: a hook that a turn
        wrote and that changes itself once your own git starts it is still named, and so is what you changed yourself
        while the file is there. A list of what the turn changed would not be whole: a turn can hide one change behind
        another. So after a run that was killed, that stopped for a changed setting, or that stopped while something of it may
        still run, a command of yours that [would stop a run](../measurements/git-settings-writers.md), such as
        `git push -u`, `git branch -D` of a branch that tracks one or an install of husky, needs one `git-settings accept`.
        After any other run none does, but for one you type while the run's check goes on.
      - After a run that was killed, the next one refuses while the process of that run's step still runs. For anything else
        that run may have left running it waits up to a minute, and says so, then refuses and names it. End it.
        `git-settings accept` takes such a process as yours, but not that of the step. `clean` keeps the run for the same
        reason, until the process ends or you accept it.
        On macOS what it names can also belong to another run that still goes on, when that run got the killed one's nice
        value: wait until that run has ended, and try again.
        In a sandbox on macOS where `ps` does not start, `run` and `clean` do not wait and name no process, since one can be
        hidden there: they refuse, and say to go on outside it (item on what a step leaves running, below).
      - When git cannot read the configuration, `run` and `accept` both refuse and take nothing: repair the file first.
        `accept` also takes nothing while a hook, or a file that a setting or a variable names, cannot be read, or a directory
        of hooks cannot be listed or reached, since it could not name what is there: set the mode of what it names right
        first. When the file of the run cannot be read, as one of another version, `accept` shows what is there now and takes
        all of it at once, and it cannot say which of it changed. So look first at the hooks and at
        `git --no-pager config --list --show-origin`: without `--no-pager`, git starts the program that `core.pager` names.
        The list also holds each file in the repository's git directory or in one of its worktrees that a setting names, a
        program among them, or that a variable names in the shell where you type it, such as `GIT_SSH_COMMAND` or `GIT_CONFIG`
        ([CORE-1670](https://linear.app/pharn-dev/issue/CORE-1670)). A path from the work tree counts where it leads into the
        git directory, as `.git/x.sh` does. The list leaves out what starts nothing as it is: a `.sample` in a hooks
        directory, which a hook of yours can still source, your other worktrees, a setting that stops nothing (below), and a
        named file that is not there, which a merge can still bring. A link that leads nowhere is shown, with where it leads.
        It does not name a file of the work tree that a path from there names, as `tools/x.sh`, or the hooks that a relative
        `core.hooksPath` finds there; a file in a linked worktree that git no longer records, as once a turn moved that record
        away; or a file that a run does not follow either (known gap above). Nor does it say which ref the run left hiding
        part of its change. It names each ref that is not where the run found it (refs, below), and nothing asks about one
        afterwards: look at the commit that `main`, `origin/main` and each tag lead to. When the file of the run can be read,
        `accept` shows a new setting that may hold a secret, such as `credential.helper`, as `(value not shown)`, and does not
        name the file that a new setting names: read both yourself.
      - A file `commondir` in the repository's git directory has git take its hooks and settings from another place. git
        writes one only for a linked worktree, where it holds `../..`. `run`, `resume`, `answer`, `clean`, `status` and
        `git-settings` refuse any other, and say what to remove.
      - What counts is what every worktree of the repository shares: not a worktree's own `config.worktree` (known gaps
        above), and not a hooks directory in a worktree, which a relative `core.hooksPath` names.
      - Not covered: a second hook or setting that a program a turn left writes once your own git starts it, after you
        accepted; the "yes" of an agent that types the command itself, which nothing tells from yours; what runs as your user in
        no sandbox, which can remove the file as it can the seal, and then end the driver, which writes the file again before
        each step and at its end, or have a run beside it find no file while its turn goes on, or put another `.git` in your
        checkout; a change that a turn takes back just as a run beside it asks, and makes again after that; a repository moved after the run, whose files are
        kept under its old place; and what a run of an older
        pharn-loop left, which kept no such file. After one, read `.git/config`, the files it includes, `.git/hooks` and the
        directory `core.hooksPath` names yourself.
    - **What an honest turn does that stops a run** ([measured](../measurements/git-settings-writers.md) on 77 ordinary commands,
      of which 43 stop one): the first install of husky, lefthook, pre-commit or Git LFS in the repository, the first
      `git-crypt init` or `unlock` and `nbstripout --install`; an edit of a committed hook that `core.hooksPath` names
      itself, as with `.githooks`; `git lfs track` where its hooks are not there; `git config` of nearly anything but an
      identity: an alias, `core.*`, `commit.gpgsign`, `pull.*`, `push.*` or `advice.*`; `git push -u`,
      `git branch --set-upstream-to`, `git switch -c <branch> <remote branch>`, and `git branch -d` of a branch that tracks
      one; `git remote add`, `set-url`, `rename` and `remove`; `git fetch --filter`; `git sparse-checkout set`;
      `git submodule add`, `deinit`, and the first `update --init`; `git worktree add --relative-paths`; and
      `git maintenance register`; and, not measured, `git replace`, `git filter-repo` before 2.45, which adds replace refs by
      itself, and a
      `git fetch` that brings a new one where a refspec of yours fetches `refs/replace/*`. Claude Code's sandbox and Codex's do not let a turn write
      there at all. What **you** or a tool of yours does in your checkout while a run goes on counts too: `git push -u` of a
      branch of yours, a branch deleted that tracked one, a hook tool installed for the first time, a remote added, and
      what `gh`, Git Town and a credential manager note in the repository's configuration stop the run. So does the turn of
      another run in the same repository: runs share `.git/config`, so a remote that one adds stops each other run that has
      recorded it, or keeps it from its first agent turn when it has not yet, and the next `run` asks for each.
      How often a real agent's turn does one of these is not measured
      ([CORE-1365](https://linear.app/pharn-dev/issue/CORE-1365)).
    - **`.git/info/exclude` counts by the files of the commit that it names** ([CORE-1621](https://linear.app/pharn-dev/issue/CORE-1621)).
      git goes on tracking such a file, and ripgrep, Biome and other tools pass over it, so a search or a linter of the gate
      would not see it. A line that names none stops nothing: an agent, an editor or you can keep files of your own out of
      `git status` there. A line that names one stops the run, by the file's name, yours in the checkout too. One that was
      named before the first agent turn does not, and neither does a line taken out, unless another then goes on naming the
      file for only some of the tools.
      - A line names what git says it names, and what those tools make of it: `{a,b}` stands for either, `[!a]` for a `/`
        too, `\/` for a `/`, a blank at its end and a byte order mark at the start of the file for nothing, and another letter
        case for the same. `src/a.js` names each `a.js` below `src/`, since ripgrep 14 takes it so when it is told to
        search `src`.
      - A file that a later line with `!` takes back, as `.env.example` with `.env.*` and `!.env.example`, counts as not named
        while git and the tools read each line with `!` alike: it holds only letters, digits, `_`, `.`, `-`, `*`, never
        three in a row, and single slashes, at most one of them between two names, and its last name does not end with a dot.
      - Where a line names a file and none takes it back so, a line with `!` that is added, changed or taken out stops the run,
        since the tools read some of these otherwise. Where git cannot be asked about one of them (next item), any change of a
        line that is no comment does. Where a line with `!` holds more than the item above says, a file that the turn adds and
        that such a line takes back stops the run too.
      - A line that git cannot be asked about, such as one with a brace alone, with `[[:alpha:]]` or that is not UTF-8, stops
        the run by its text when it was not there before the first agent turn. While one is there, taking out another or
        changing a line with `!` stops it too, and so does another order of these. A file that the turn adds and that such a
        line of yours hides does not.
      - The stop names at most 100 files, and the rest as `more files`. With more than that, one that goes stops the run too.
      - Before the next `run`, and before the first agent turn of a run beside another, the files are those of the index of your
        main checkout. One that only the run's branch has is not asked about, and neither is one of the commit that the main
        checkout does not hold, as on another branch or in a bare repository: a run then takes the line for yours.
      - Not covered: `info/exclude` of a submodule; a file in a submodule that the repository's own names, which Biome passes
        over ([CORE-1666](https://linear.app/pharn-dev/issue/CORE-1666)); `info/exclude` in a directory `.git` that a test makes
        further down in the work tree, which ripgrep reads ([CORE-1667](https://linear.app/pharn-dev/issue/CORE-1667)); and what
        your own ignore file names, `~/.config/git/ignore` or the one your global `core.excludesFile` leads to
        ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)).
      - Not covered either: ripgrep 14 and 15 told to search two directories or more, as in `rg TODO src test`. Now and then
        they take a file of one for a file of the other, so a line `test/calc.js` hides `src/calc.js`, in 7 to 15 of 40
        searches here. 16.0.0 did not, and neither did one directory or `-j1`
        ([CORE-1789](https://linear.app/pharn-dev/issue/CORE-1789)).
      - Not covered either: an `info/exclude` that takes all of the driver's memory. A line with braces is spelled out in up to
        100 patterns, and 10 MB of such lines ended a driver with a heap of 1 GB. No run ends green for it, but the driver ends
        with no stop, and so do `resume` and the next `run` until you empty the file.
    - **What stops nothing**, since its value names no program, no file that runs and no place code is taken from, and no
      gate command's git says anything else for it (`HARMLESS` in `src/gate/git-settings.ts`, with the reason for
      each): `user.name` and `user.email`; a branch's description, and what an editor or `gh` notes for a branch under a
      name with a hyphen; and what git-lfs writes by itself, `lfs.repositoryformatversion` and `lfs.<url>.access`. A setting
      that a later git adds counts until it is on that list. A `GIT_SSH_COMMAND` or another variable that is not set where you
      call `resume` stops nothing either: what the file it named holds is compared where it is set. Nor does another
      argument of a command that such a variable holds. In your own git configuration, as in a global alias, another argument
      does stop the run where the command, or a part of it in quotes, starts with the path of a program in the repository, its
      git directory or another of its worktrees. Behind another word, as in `!sh /repo/.git/x.sh --quick`, it does not.
    - **The refs a gate command compares with** ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)). A gate command that
      checks only what changed, such as `git diff origin/main...`, `jest --changedSince=main` or `nx affected`, asks a ref
      what that is. So a run also records where every branch, tag and remote-tracking ref leads just before its first agent
      turn, and compares after each agent turn once it is committed, each later setup command and each gate command. `resume`
      and `answer` compare first too.
      - **What stops the run** is a ref that now holds part of the run's change that it did not hold then: a commit of the run's
        branch in its history, a file as the run changed it, or another type of file in that file's place. For each name git itself
        says what it finds: so a new tag, branch or file `.git/origin/main` that git takes for `origin/main` counts, and one in
        another letter case where the file system does not tell them apart, also when the ref on record is gone. A new tag on a
        commit of the run's branch counts too, since `git describe` finds it, and a new `main`, `master`, `origin/main`
        or `origin/master`, which a tool or a script asks for by itself, as turbo does, also as a file of the git directory.
      - **What stops nothing** ([measured](../measurements/ref-writers.md) on 38 ordinary commands): `git fetch`, with `--prune` and
        `--tags` too, your own commits, pulls and pushes in your checkout, and a new branch or tag on another commit. **But one
        that brings a file exactly as the run changed it stops the run**, as when a colleague pushed the same fix or the same lock file:
        a comparison with that ref does not show the file.
      - **A turn that fetches a new commit and merges it, pulls it or rebases onto it stops the run**, and so does one that takes a
        file from it: nothing in the repository tells the remote's commit from the turn's. The branch then holds the turn's
        work. A turn that merges what your repository had already fetched when the run started does not, unless it also makes one
        of those four new refs there, as `git fetch origin main:main` does where you have no `main`. A `git tag` on the
        turn's own commit stops it, as `npm version` makes, and so do you when you merge the run's branch into `main`
        while the run goes on.
      - **A setup or gate command that moves a ref of its own to `HEAD` stops the run too**, as `git tag -f checked` does: it was at
        the base before the first agent turn, and is then at the run's commit. So does one that makes a new tag there each time. Have
        the command write a ref that is no tag, with a new name each time, as `git update-ref refs/checked/<id> HEAD`, or none.
      - **What to do then.** The summary and `status` say where the ref led and leads, and what it holds. Look at that commit.
        `git update-ref --no-deref <ref> <id>` puts one back, also one that a turn made a symbolic ref, through which `git update-ref`
        alone would move your own branch. `git fetch` then brings a remote-tracking ref up to date, and
        `git update-ref --no-deref -d <ref>` removes a new one. One that is named without `refs/`, as `origin/main`, is a file of that
        name in the git directory, such as `.git/origin/main`, or a ref in another letter case: remove that instead. While it is
        there, git takes it for `origin/main` before the ref that `git fetch` moves. Then start a new run.
      - **The next run asks about it** ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)). A run that ends keeps each ref
        that then hides part of its change, beside what it kept of the hooks and settings (above). The next `run` names it and
        refuses while git still finds that commit there, by the ref or by a shorter name of it. Put it back, or
        `pharn-loop git-settings accept` takes it as yours, as you do when the turn merged what it fetched, or you merged the
        run's branch. One that leads elsewhere by then is asked about no more. A ref that git would find once
        another is gone is asked about too, such as a branch `origin/main` behind a tag of that name, and so is a new `origin/HEAD`:
        neither stops the run that made it. A remote's `HEAD` on the same commit as another of them is named once that one is put
        back. When git could not read the refs as the run ended, or not in two minutes, as with some 5,000 new tags on the run's
        commit, the next `run` refuses too, until `git-settings accept`.
      - **The next run holds its change against where an earlier one found each ref**
        ([CORE-1661](https://linear.app/pharn-dev/issue/CORE-1661)). A turn can move
        `origin/main` to the change and take the change back, so that its run ends with no word of it, and a process it left can
        move a ref once that run has stopped. So a run also keeps, in `<id>.refs.json` beside its seal, where it found each ref.
        The next one, or one beside it that starts its first agent turn, reads that and is asked nothing. It stops
        `needs-person (gate-command-changed)` when a ref then holds part of its change that it did not hold where the earlier
        run found it, and says `was … when an earlier run recorded it`. It hands on what still counts, so a run in between hides
        nothing.
        - A ref that moved **again** once the earlier run had ended is yours, as after a `git fetch`, and so is one you removed.
          After a run that was killed, that stopped for a changed hook or setting, that left something running or whose refs git
          could not read, nothing says when that was: each move since that run's first agent turn counts.
        - **A ref that was not there as that run ended counts, also when you made it since**, when git takes it for a name that
          led elsewhere, or for `main`, `master`, `origin/main` or `origin/master`: a new branch `main`, a tag with a branch's
          name, a branch deleted during a run and made again. A turn can hide one behind a file that git passes over. So does
          what a name leads to once you removed the ref that git took first for it.
        - **What an honest run then stops for** ([measured](../measurements/ref-writers.md#what-the-next-run-holds-its-change-against)):
          it merges, rebases onto or takes a file from what was fetched while the run before it went on, or after one that was
          killed, or what the item above names. That is a tag too, when the run merges its commit. A run that merges nothing of
          it is not stopped.
          `pharn-loop git-settings accept` takes each such ref as yours where git finds it then, by name, before such a task or
          after the stop. The rest of what the run found stays on record, so a ref that shows later under a name on record still
          counts, and so does one that something you let run moves later.
          `accept` while another run goes on takes nothing of that one: say it again once that run has ended. A run that waits for
          your answers, or that `resume` goes on with, keeps its own record and stops all the same: `accept` names it. Start a new
          run.
        - The last run of a repository leaves its file there, also when no ref moved: a tag behind a file that git passes over
          shows only once you remove that file. The next run removes it just before its first agent turn. `clean` leaves it.
          It holds the names of your branches and tags. With 10,000 refs it is about 1.4 MB, and about 3.4 MB
          when all of them moved since the run before. When it cannot be read, `run` refuses until `git-settings accept`.
        - Not covered: a loose ref that you remove by hand before another value of the same ref in `packed-refs`, and a new tag
          of a name nobody had that shows only so, each after a run that ended by itself or that you accepted; a branch that a
          turn moved and that you then committed to, merged into or rebased, which counts as yours (the run's summary names it in
          `moved refs:`); code that runs as your user in no sandbox, which can remove or rewrite this file as it can the seal
          (above); and a service outside the run that moves a ref later
          ([CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)).
      - **The summary names the rest.** However a run ended, its summary says in a line that starts
        `moved refs:` which branches and tags lead elsewhere than before the first agent turn, or are gone, which new ref git
        takes first for a name that was there, and how many other refs moved, as remote-tracking ones do at each `git fetch`. It
        names at most 20, then how many more, and no branch of another run (`pharn-loop/…`), which that run moves itself. A
        turn, a command of the run, you or a tool of yours moved them, and nothing tells which. After a green run none of them hides
        the change. After another one a ref can, and the summary then says so of each that the last step left there, but for a turn
        that changed a git setting too, after which only the next `run` does. The line is what
        a run found at its end: a later `status` prints the same. A new branch or tag of another name is not named.
      - Not covered: the known gaps above; a gate that asks for the commits on no remote branch (`--not --remotes`), which a push of
        the turn's branch answers, or that reads the reflog (`--fork-point`, `main@{1}`); a new tag, on a commit that is not in the
        run's history, that a gate finds by its version or its date; a replace ref that holds no id, on which a gate command's git fails; a new ref of another name than those four, which a gate asks for
        only when it is there, as some scripts do for `origin/HEAD` (known gap above,
        [CORE-1658](https://linear.app/pharn-dev/issue/CORE-1658)); a commit that a gate names by a short id, which git takes for a
        new branch of that name first; a ref that one gate command moves and puts back before it exits; and the refs of a submodule.
      - Each comparison takes about 0.1 s when nothing moved, and 0.5 s with 10,000 refs in `packed-refs`, as after a clone.
        Refs that are each a file of their own take longer, 5,000 of them about 1 s, until `git gc` packs them.
        The one at the run's end takes about 1 s more with 10,000 refs when there is a new one, and about 3 s more when all the
        others moved too or are gone.
    - **A tool that starts git without the variables it was given** does not get past this: the run stops for the change
      of the setting itself, whatever environment the command's git has. One known form is not covered
      ([CORE-1671](https://linear.app/pharn-dev/issue/CORE-1671)): a `GIT_CONFIG_GLOBAL` of yours hides a `~/.gitconfig`
      that names a program in `.git`, a turn changes that program, and a gate command's tool clears the variable. The
      record is read with your environment, so it does not hold that program.
    - Not covered: a file of the commit that a hook or a
      setting names (known gap above); a file in the git directory that only a hook's or a program's own text names, or a setting in a way
      that only a shell resolves (known gap above); the replace refs of a submodule, which each round makes again; `.git/shallow`
      and `info/sparse-checkout`; another worktree's `config.worktree`, and the
      hooks a relative `core.hooksPath` finds in another worktree than the run's; a submodule's git directory in your own
      checkout; a file that a setting names in your checkout when its git directory is kept elsewhere
      (`--separate-git-dir`); your home directory
      ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)); a program that git looks up in a directory of your
      repository on your `PATH` (known gap above); what a hook or a setting that a command writes for a later git of its own
      does before the command ends; and what a process that a service outside the run starts writes after the comparison
      (item on what a step leaves running, below). husky, lefthook and pre-commit themselves were not run for
      this: husky by the files its install writes.
    - Each comparison takes about 0.1 s: two after each agent turn, one after each setup command, two after each gate
      command. A repository whose configuration names 20,000 branches that track another takes about 0.8 s for each.

  **A file the gate executes or reads that no one listed is not covered.** Nor is: a file a command
  runs by path (`./scripts/test.sh`) or a runner's config not on the list, unless `gateFiles` or the
  setup command names it; a file inside a directory git ignores as a whole, `node_modules/` among them, or a file git
  ignores inside a submodule, which is not read, but is gone before each round; a workspace's own `package.json` (`pnpm -r test`, `--filter`, `--workspace`),
  since only the root one is compared, but for its install scripts; a setting in a key of the root `package.json` not listed
  above; a key written twice anywhere else in `package.json`, such as a script no gate command
  reaches or `dependencies`, which is not compared, as a change to it is not; a script the base does
  not define, run with `npm run x --if-present`, which a turn can add; and configuration a tool
  reads from outside the repository, such as the home directory, the environment or git's global
  excludes. There is no way yet to allow a change to a gate file: allowed and protected paths are
  planned (PL5.4). The stop needs a person, who looks at the branch and starts a new run.
- **The configuration file is read from the base commit only.** `.pharn/loop.json` is read as the
  commit the run starts from holds it: a change to it that is not committed is not read, and a run
  cannot change it for its own later turns. One byte order mark at its start, which some editors
  write, is dropped; a file that starts with two is not JSON. Its values are checked against the
  schema before the run starts. An option on the command line wins over the file. `run` prints where the configuration
  came from: `config: .pharn/loop.json at <base>`, or `config: none at <base>: the command line's
  options only`. pharn-guard reads `.pharn/ci.yml`, the only configuration file pharn-guard 0.19.0
  names, from the same commit, since every call names the base. A run that changes either file is
  reported, not stopped: the summary of `run`, `resume`, `answer` and `status` says
  `the run changed .pharn/loop.json: not read; the copy at <base> configured the run`, or the same
  of `.pharn/ci.yml`; for a file the base does not have, `the run added .pharn/loop.json: not read;
  there is none at <base>: the command line's options configured the run`, or `pharn-guard read
  none` for `.pharn/ci.yml`. The edits are read up to the run's last commit; when its last step
  recorded none, the summary also says `config edits: read up to <commit>: the last step recorded
  none`. When git cannot say, the summary says `config: cannot be read at <base>: <reason>` or
  `config edits: cannot be read: <reason>` in place of the line it cannot write, and keeps the
  other. If the branch is merged, the next run reads the changed file: protecting it is planned
  (PL5.4).
- **`allowedPaths` and `protectedPaths` are accepted and not used yet.** The file and the command
  line take them and check their form, and `run` prints a line for each one it was given. Nothing
  stops a run that changes a path outside `allowedPaths` or inside `protectedPaths`. Do not rely on
  them.
- **The model is passed to the agent, not checked.** `--model` (`model`) reaches Claude Code and
  Codex CLI as their own `--model` option, and a command template as `{model}`, which the template
  must then hold; a template that holds `{model}` with no model set is refused. The file's `model`
  goes with the file's agent: it is not read when the command line names the agent, and not used
  when the file's `agentCommand` has no `{model}`; `run` says so on standard error. Claude Code's
  `--model` wins over its `model` setting and `ANTHROPIC_MODEL`, but a model that an
  `availableModels` list in managed settings leaves out is replaced at startup with the default
  model, with only a warning. Codex's wins over the `model` of its `config.toml`. pharn-loop does
  not read which model the agent used, and no real run with `--model` is recorded yet. Without a
  model, the agent picks its own.
- **JUnit files are passed to pharn-guard, and read for test-first and the swap check.** Each `--junit` file is given to
  `pharn-guard check` as `--junit`, which reports it in its flaky section and only warns when it is
  missing. The driver removes the files before the first command of every round, as it does the
  coverage report, and before the test command runs after the test turn, so only a file that round
  or that command wrote is read; one it cannot remove stops the run `terminal (report-error)`, as the
  coverage report does, and so does one it cannot keep for the swap check (below). The swap check reads each as the test command left it (below). git must ignore each one, as it must the coverage report (above).
- **Test-first runs only where a JUnit report shows the tests.** The test command is the first gate
  command after which one of the `--junit` files is there on the base. With no `--junit`, or no
  command that writes one, a run has no test command: `auto` turns test-first off (`testFirst: off,
  no test command`), and `always` stops the run `blocked-at-entry (no-test-command)` before any agent
  turn. With `auto`, a test command that ran no test on the base turns it off too (`testFirst: off,
  the test command ran no test`). The decision, the test turn's red and every later step read the
  JUnit report alone, never the agent's words. What counts as red is read from each failure's error
  class (the `type` of its `<failure>` or `<error>`) and, when the runner names none that says it,
  from fixed markers in its message and text: an assertion error is red, a missing module, export or
  name (`TypeError`, `ReferenceError`, `ImportError`, `ERR_MODULE_NOT_FOUND`, `Cannot find module`,
  `is not a function` and the like) is red because the code under test does not exist yet, and a
  syntax or parse error of the test file is not red. Native ESM reports a missing export as a
  `SyntaxError` that says it `does not provide an export named` it: that one is red, as missing code. Any other failure is not red either. So:
  - A runner whose report does not say why a test file did not load is never red for it.
    node:test's JUnit reporter writes `test failed` for a file with a missing module and for one with
    a syntax error alike, so with node:test only an assertion is red.
  - A test that fails with a `TypeError` or a `ReferenceError` of its own, such as a typo in the
    test, counts as red because the code does not exist yet. The driver cannot tell the two apart.
  - A test that throws an error of its own class, such as `Error("not implemented")` from a stub,
    is not red: the run stops `needs-person (tests-not-red)`.
  - The whole test command runs after the test turn, not only the new tests: the base was green, so
    any failure is one the test turn's files cause. A flaky test on the base can still count.
  - A test turn may change only test files by pharn-guard's rules (`*.test.*` and `*.spec.*` in
    JavaScript and TypeScript, `*.e2e.ts`, `*.pw.ts`, `test_*.py`, `*_test.py`, `*_test.go`, and
    any file under a `test`, `tests` or `__tests__` directory). A test helper elsewhere, a fixture
    outside those directories or a snapshot next to the code counts as another file, and stops the
    run `needs-person (non-test-change)`.
  - Test-first costs one more agent session per task, and one more pharn-guard check per green
    round: after a red test turn, the check runs again against the test turn's commit, since against
    the base a test file the test turn added is new, and a build turn that weakens it is not seen.
    Like every check of the loop, it runs test integrity in block mode, and fails on a block-level
    finding: a deleted or skipped test, a test left with no assertion, a `.only`. With the strict
    policy on, the default, a weaker matcher fails it too; with `strictTestIntegrity: false`, a
    weaker matcher or fewer assertions only warn, the round stays green, and the summary lists the
    warning (`check warning:`) with those of the check against the base.
  - The second check reads its configuration from the test turn's commit, so that commit must hold
    the base's `.pharn/ci.yml`: one that holds another, whoever changed it (the setup command, say),
    stops the test turn `needs-person (non-test-change)`.
  - A commit holds no file inside a submodule. A test turn after which a checked-out submodule's
    files differ stops `needs-person (non-test-change)`, naming every checked-out submodule, even one
    under a test directory: no commit would hold a test written there, and the driver cannot tell
    which submodule changed. One the turn adds or empties, and leaves not checked out, stops it too and
    is named: a test could be red for its missing files alone. So does one whose sparse checkout then
    leaves out other files than before the turn, also fewer, and one whose index marks a file
    skip-worktree that is not there: the test command runs before the setup command checks it out again
    ([CORE-1376](https://linear.app/pharn-dev/issue/CORE-1376)). So an honest test turn that changes a
    submodule's patterns and leaves it sparse, as `git sparse-checkout add` does, stops for a person. A
    sparse checkout the turn turns off, with every file there, does not stop the run.
  - A test case the report marks skipped, and that did not fail, did not run: `auto` does not count
    it, so a test command whose tests are all skipped on the base turns test-first off.
  - The test turn's red is not the swap check's proof, and is never reported as `swap: proof`.
- **The swap check is pharn-guard's, and the loop only maps its result** ([CORE-685](https://linear.app/pharn-dev/issue/CORE-685)).
  After the last green check, `pharn-guard test --swap-check` runs the tests the run added or changed on
  the starting commit's code, in the mode where the loop's gate has already run them on the head
  (`--swap-head-junit`): it reads the head's results from the run's `--junit` files, runs the test
  command once more with only those files appended, and decides from the runner's results per test case.
  Of its results, only `tests-do-not-detect-change` keeps the run from ending green: every changed test it
  took to the base could run there, and each one it could compare, at least one, passed. It compares a test
  that passed on the head and that the base run reports under the same name, not skipped. The run then stops
  `needs-person (tests-do-not-detect-change)`, and no option turns that off. So:
  - The head's results are those the test command left ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)). The
    run keeps each `--junit` file in its directory when that command has passed, with the digest in the sealed state,
    and puts it back before pharn-guard starts, so a script that a later gate command runs cannot empty it. What
    that script left at the path is removed. A kept file that is gone or holds other bytes, or one that cannot be
    put back, stops the run `terminal (check-error)`. When two commands write the same file, the check reads the
    first one's results, and not the last one's.
  - A file that the test command left on the base must be there to keep in every later round in which that command
    passes. The run stops `terminal (report-error)` right after the command when it is not there, and when
    pharn-guard would not read it: a symbolic link, one behind a linked directory, one that is there in another
    letter case, or one with which the kept files hold over 25 MiB. The stop names the file and why. A turn can
    bring each about, from its own test or from a script that an earlier gate command runs. A file that the test
    itself wrote in place of the runner's does not stop the run (known gap above).
  - An honest run stops so too when the test command passes and writes no report, as when a cache answers for it,
    or when its tests print that much: vitest writes what a test prints to its report. It does so also where the
    swap check would be off.
  - A file that could not be kept on the base, since the command left none there or for one of these reasons, is
    never kept in that run. pharn-guard reads it as it is then, after the kept ones, so it takes no room from them.
  - A refactor whose changed tests hold for the old code as for the new stops for a person: nothing
    tells it from tests that miss the change.
  - `proof` is evidence, not a pass: a test can be written to fail on the base on purpose (known gap
    above), or write the report the check reads. It cannot make a red run green: the check comes after
    every other one.
  - `no-proof` and `not-applicable` end the run green, and the summary names them with pharn-guard's
    reason: it found no changed test file, or no changed file that is not a test's, or the new tests cannot
    run on the base code, because the module they import or the function they call is not there. So a run
    that adds a new function usually ends `no-proof (cannot-run)`, and its tests are not shown to detect
    anything. A new line no test runs still fails pharn-guard's diff coverage, where the base sets a threshold.
  - A test that misses the change can end `no-proof`, and the run is then green and claims nothing: when
    it does not load on the base, hangs there until the limit, has no case in the JUnit report to
    compare, as one that is skipped or has another name there, or when another new test of the run
    cannot run there. A turn can bring this about on purpose, and `not-applicable` or `off` too (known gaps
    above).
  - Only a vitest, jest or pytest test command is checked. pharn-guard finds the runner by the command's
    words, so `npm test` or another runner is `no-proof (runner-unknown)`. It finds a test's file in the
    JUnit report: vitest and pytest name it, and jest-junit does with `addFileAttribute: "true"`. With
    jest-junit's defaults every jest run is `no-proof (no-head-case)`. A whole run here is tested with
    vitest; jest and pytest are covered by pharn-guard's own tests.
  - The test command is the first gate command after which one of the `--junit` files is there on the
    base, whatever `testFirst` says; with none the check is off (`swap: off, no test command`). It must
    be one simple command, since pharn-guard appends the test files to its words: one with `&&`, a pipe,
    a redirection, a variable or a glob, one that starts with a word sh runs itself, such as `exec`, and
    a script the driver took from `package.json` that has a `pre` or `post` script, is not handed on, and the
    check is off (`swap: off, the test command is not one command ...`). Only that command runs on the
    base. With two suites, such as vitest and pytest, a changed test of the other one is not run there: the
    run can stop `tests-do-not-detect-change` though that test detects the change, and a change of its tests
    alone is `no-proof` (`no-head-case` or `cannot-run`).
  - The program the test command starts by a relative path, such as `.venv/bin/pytest`, is the base's
    own where git holds it there, and the run's where it does not. Only the first word is looked for so:
    with `python .venv/bin/pytest` the check is `no-proof (cannot-run)`.
  - The base run uses the head's installed dependencies: pharn-guard links `node_modules` in. So a run
    that fixes a bug by upgrading a package, with a test of it, passes there too and stops for a person.
    When a lockfile changed and tests ran there, the summary says so (`swap dependencies:`), and nothing
    decides from it.
  - No setup command runs there, so what it makes outside `node_modules` is not there, and a submodule
    is an empty directory. A test that needs one can fail there for that alone and count as `proof`, as
    one that starts a built `dist/cli.js` and asserts on its exit code. The other way round, a Python
    package installed in editable mode can be imported from the head's code when it lies outside the
    root and `src/`: tests that then pass on the base for that alone stop the run.
  - pharn-guard writes a changed test or fixture there as the bytes its commit holds: not executable,
    with no line ends converted, and no symbolic link at all. A test that needs one of these can fail
    there for that alone too.
  - pharn-guard reads the run through a git directory made for the step, as the check does, with a copy
    of the objects that git wrote from their content. The base tree is a worktree of that directory, so
    your repository never holds a record of it and loses none of its own. A test that runs git on the
    base finds no branch there, and no commit before the run's base.
  - That git directory has no filter, so a file in Git LFS or git-crypt would be its pointer, or
    encrypted bytes, and a test that reads it would fail for that. When the run added or changed such a
    file, the check is off (`swap: off, the run changed a file in Git LFS or git-crypt ...`). A base
    that keeps one cannot be checked out there, and the check is `no-proof (worktree-failed)`.
  - The base tree is in `<worktree>.swap`, beside the run's worktree. The driver removes it before the
    step and after it. When Ctrl-C, SIGTERM or SIGHUP stops the driver while pharn-guard runs, it ends
    the tests there and removes the tree too. A driver killed with SIGKILL leaves it, and so can a
    signal in the moments before pharn-guard starts and after it ends: `resume` removes it before it
    checks again, and `clean` removes it with the run. What the tests had running there goes on after a
    SIGKILL, and `resume` refuses and names it until it has ended. A directory there that the run's user
    owns and that was made read-only is opened first, and what a symbolic link names stays. When another
    file system is mounted at `<worktree>.swap` or in it, nothing there is removed: before the step the run
    stops `terminal (check-error)`, and `clean` refuses until you unmount it. A mount of a directory of the
    same device is seen on Linux only, in `/proc/self/mountinfo`; when Linux cannot read that list, the run
    stops and `clean` refuses too. What the driver cannot remove after the step, that tree or what the step
    made in the temporary directory, is named in the output and changes no result, and `clean` tries the
    tree again.
  - It runs once per run, under the test command's limit measured at entry, plus 10 minutes for the base
    tree. It is not skipped after a red test turn. The tests run again there, so a test with an effect
    outside the work tree has it once more.
  - It is compared as a gate command is (above). A file it changes or writes in the run's work tree stops the
    run, whatever its result, but for one git ignores that is no gate file. So does a HEAD it moves, a hook
    it changes, a git setting that is not a harmless one, and a ref that then holds part of the run's
    change. Another branch or tag that it moves stops nothing, and the summary names it (`moved refs:`), but
    not a branch of another run. A new one is named only when git takes it for a name that was there.
  - A swap check that cannot be set up, fails, is killed, leaves something running or writes no report that
    validates stops the run `terminal (check-error)`, and the stop says why, in `status` too: a system error
    by its code alone, such as `the swap check cannot be set up: EACCES`, and a mount without its path. The
    output has the whole message.
- **Each gate command has a time limit measured on the base commit.** On the base each runs under
  `--gate-timeout` minutes (30 by default). After that, each gets 4 times what it took on the base,
  and at least `--gate-floor` minutes (2 by default). `--gate-floor` only lengthens a limit, and a
  value below 2 minutes is a usage error. The factor and the default floor were chosen, not measured.
  A command that was quick on the base only, for example from a cache the change misses, needs a
  longer `--gate-floor`: nothing else lengthens its limit. A command past its limit
  has its process group killed, SIGTERM then SIGKILL 5 seconds later, and is unmeasured. On the base
  that ends the round, and the commands after it do not run: the run stops
  `blocked-at-entry (base-unmeasured)`, or `base-red` when a command before it was red. Later it is
  red, and the fix turn is told it timed out. A run is never green on an unmeasured command. What a gate command leaves
  running in its group is killed when it exits, and what it left in another group or session is ended
  or stops the run (item on what a step leaves running, below).
- **The prompt's byte budget is set from the templates' size, not from runs.** A template's own
  words, without the task, its criteria, the commands and what was red, stay within 1,024 bytes;
  the largest [measured](../measurements/prompt-size.md) 989. No agent run has shown yet whether
  more or fewer words do better. The text of the commands has no limit of its own; a task has one
  (below).
- **The gate commands leave the machine with every prompt.** Each `--gate` command, or each script
  found in `package.json`, is in the prompt as it is written, with the pharn-guard command and so the
  base commit and the path of the coverage report. They reach the agent and its provider on every
  turn, green or red. A secret written in a gate command is sent there: name an environment variable
  instead, in single quotes so that your shell does not put its value in the command.
- **The agent runs the check through npx, the driver does not.** The prompt names the check as
  `npx pharn-guard@<version> check ...`, with the run's base and coverage report, so the agent can run
  the same check. The driver starts the pharn-guard that pharn-loop pins, from its own dependency; the
  agent's `npx` takes it from the project, or else downloads that version from the npm registry, and
  needs the network for it. For gate commands found in `package.json` the prompt says the driver puts
  `node_modules/.bin` first on their `PATH`: the agent's shell may not, so it has to as well.
- **What the agent sees of a gate command in its own sandbox is not the gate's result.** An agent
  runs its commands in its own sandbox, if it has one, and the driver runs the gate commands outside
  it. A command that needs something the sandbox refuses can be red where the agent runs it and
  green in the gate. In both
  [real runs](../measurements/real-run-2026-12-14.md#what-else-the-transcripts-show) the target's
  test command was red in the agent's sandbox and green in the gate. Codex's sandbox refused a bind
  on `127.0.0.1` and a pipe in `/tmp`, and under Claude Code's the subprocesses that some tests
  start exited non-zero. The prompt says that a sandbox may refuse what a command needs and fail
  one that passes in the driver's run. The loop does not make the two agree: it neither loosens
  the agent's sandbox nor runs the gate commands for the agent during its turn. Only the driver's
  run decides, and a fix turn gets what was red there.
- **Of the gate's result, a fix turn gets only what was red in the round before it.** The rest of its
  prompt is what a build turn gets: the task, the gate commands and the limits. After a red round of gate commands
  that is each red command, how it ended, and the end of what it printed on standard output and
  standard error: at most 8,192 bytes in all, shared equally by the red commands that printed
  something, cut to whole lines where there is one. After a red check it is the check's command and
  the fix objects of its report, one JSON object per line, at most 4,096 bytes, and the prompt says
  when the list is cut. How many failures both limits hold is
  [measured](../measurements/fix-prompt-limits.md); whether an agent does better with more is not. Only a fix object that belongs to an
  error, or to a finding of severity `block`, counts: a report also holds fixes of notes and
  warnings, which did not make the check fail. One that does not have the shape pharn-guard documents is
  left out, so a fix turn may get the red check alone. A target that makes its line longer than 2,048
  bytes is left out too. The prompt does not hold the report. For a change below the coverage
  threshold, pharn-guard's fix only points to it, so pharn-loop names the uncovered lines in the fix's
  `target`, one fix per file and at most 20 ranges of lines in each. Nothing a green command printed is
  stored or sent. The output is passed on as printed, its escape sequences included.
- **What a red gate command prints leaves the machine with the prompt.** Its end is kept in the run's
  state directory, in a file only your user can read, until `clean`, is copied into the next fix
  prompt, and so reaches the agent and its provider. Gate commands run with your environment, so a
  test that prints a token or a whole environment when it fails sends it there. Nothing looks for
  secrets in it.
- **A run makes at most `--max-iter` build and fix turns**, 3 by default, 1 to 100. The test turn, and a build
  turn that asked, do not count. A gate still red after
  the last one stops the run `cap (iteration-cap)`, with its branch as that turn left it.
- **A fix that only a person can make stops the run.** When a fix object that counts is of the kind
  `request-review` or `split-pr`, whatever its other fields hold, the run stops `needs-person (review-requested)` or
  `needs-person (split-requested)`, the first when the report has both, before the cap is looked at
  and with no other agent turn; a resume does not go on with it. How often pharn-guard asks for a review
  of an honest change is not measured. A `request-review` that is only a warning, such as TI12 with
  the strict policy off, leaves the check at exit 0, so the run ends green, and the summary's
  `check warning` lines and the report say it.
- **A build turn may ask instead of building, once per run.** The build prompt ends with one line:
  when the task is too unclear to build, change no file and make the final message only a JSON
  object of 1 to 5 questions, each one line (`schema/pharn-loop-reply.v1.json`). The agent adapter
  reads that message whole, alone or inside one code fence that is the whole message: a sentence
  around it, a second fence or questions in prose is not read, and the turn is judged as any other. So is a reply from a turn that also changed a file,
  exited non-zero or was killed, and from a fix turn. A turn that asked is not committed, and the
  run stops `needs-person (task-unclear)`; `status` shows the questions. `pharn-loop answer` keeps
  the answers in the run's state and runs the build turn again, whose prompt no longer says how to
  ask; a turn that asks again anyway stops the run for good. `--agent-command`'s output is not read,
  so such an agent cannot ask, and its build prompt does not say how. Whether agents
  ask when they should, and only then, is not measured (CORE-689): the line stays only if that
  measurement shows it pays. A run that no person watches is not handled yet: its state says
  that it is unattended, and it may still stop on questions that nobody answers (PL2.8).
- **A run works in its own worktree, on its own branch.** It starts from the commit HEAD points to:
  changes in your checkout that are not committed are not part of it, and your checkout is not
  touched. The worktree is `$XDG_STATE_HOME/pharn-loop/worktrees/<repository>-<key>/<run id>`, or
  `~/.local/state/pharn-loop/worktrees/…` without `XDG_STATE_HOME`; the branch is
  `pharn-loop/<slug>-<suffix>`, the slug made from the task and the suffix from the run id. Runs in
  one repository go on side by side: each has its own worktree, branch and lock.
- **The state home must be outside the repository's work trees and its git directory.** `run`
  refuses, before it reads the task and before it makes anything, a worktree that would be inside
  the checkout, any worktree `git worktree list` names (not a bare repository it lists) or the git
  directory, even where git ignores the path, as `~/.local/state` in a checkout at the home
  directory, and whether the path gets there through a symbolic link, a directory not made yet or
  another case. The refusal says to set `XDG_STATE_HOME`, or, when `XDG_STATE_HOME` is outside and a
  symbolic link under it leads in, to remove that link. Not checked: the main worktree when git
  names another directory for it (a `.git` that is a symbolic link, `--separate-git-dir`), seen from
  a linked worktree; a superproject's work tree around a submodule's checkout; a bind mount of a
  directory inside them; a path changed between the check and the creation.
- **The worktree holds only what git tracks.** No dependency is installed in it, and an ignored
  file such as `.env` is not there. `--setup "<command>"` runs in the worktree before the entry
  gate, for example to install dependencies, and again before each later round (above). One that fails
  at entry stops the run `blocked-at-entry (setup-failed)` before any agent turn, and one that changes
  a watched script, key or gate file there stops it `blocked-at-entry (gate-changed-at-entry)`.
- **The worktree holds every file of the base, whatever sparse checkout your checkout has.** git
  copies your checkout's sparse checkout into the run's worktree, and the driver checks the base out
  in full there anyway, and every later round the turn's commit: a file a sparse checkout left off
  the disk could be written by a test, loaded and removed again, unseen, and the squash would hold
  the file the gate never ran on ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). Your
  own checkout stays sparse. In a partial clone, git fetches the contents of the files your sparse
  checkout leaves out when `run` makes the worktree, in one fetch: 45 to 103 MB in 5 to 26 s
  for repositories of 12,000 to 70,000 files ([measured](../measurements/sparse-partial-clone.md)).
  `run` does so rather than refuse ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371)), and
  prints nothing while it fetches. What `run` reads of the base before that, and your clone lacks, git
  fetches first: `.pharn/loop.json`, the root `package.json`, and what a setup command reaches, together
  for each level it is named at: with an install as `--setup`, the `package.json` files, then the files
  their install scripts name, then those such files name, and so on. That was one more fetch in one
  repository, and 20 more in another, whose scripts reach thousands of files: `run` took 58 s to start
  there, against 14 s with nothing to fetch. A base with more directories than the gate's sandbox pins (above) is refused before the
  worktree's files are fetched, but after those reads. When git cannot fetch the worktree's files, `run`
  refuses with git's error and leaves no worktree and no branch. git asks for no
  password at that checkout (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`): a remote that needs one your
  credential helper does not give makes `run` refuse with git's error, and a checkout that takes
  longer than 30 minutes is killed and `run` refuses, saying so. A helper that asks in a window of its
  own, as `GIT_ASKPASS` or `ssh` can, still asks until then. The reads before
  that checkout ask for no password either, and have at most 30 minutes for `.pharn/loop.json`, for the
  root `package.json`, and for all that a setup command reaches in one repository: after that, or when a
  fetch fails, `run` refuses with the error and makes nothing. The time limit kills git itself, not the
  fetch it started: a transport or helper that git ran, such as `ssh`, can keep running after `run`
  refuses, with no run left for `clean` ([CORE-1377](https://linear.app/pharn-dev/issue/CORE-1377)).
  Once `run` has made the worktree, no git call of the driver fetches, nor does one of `resume`,
  `answer`, `status` or `clean` (below): in a partial clone, one that reads an object the clone lacks,
  which a turn's commit can name, fails, and the run stops `terminal (git-error)`. The gate commands run
  on every file, so one that passes only on the files your sparse checkout keeps can be red at entry.
  A sparse checkout you use to keep out paths your file system cannot hold, such as two that differ
  only in letter case on macOS, or a name macOS refuses, no longer keeps them out of the run. A
  checkout that cannot write such a path makes `run` refuse, or a round stop `terminal (git-error)`.
  Two paths that differ only in case are written to one file with no error and no warning, which
  holds the contents of one of them. When the two hold other contents, `run` refuses the base, whose
  checkout it reads back, naming both paths; a round whose turn added such a path stops
  `terminal (git-error)` the same way
  ([CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345), [CORE-1370](https://linear.app/pharn-dev/issue/CORE-1370),
  [CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372)).
  An agent's own `git checkout`, `git reset --hard` or `git stash` in the worktree may apply the
  sparse checkout again and remove such files; the next round writes them back. A setup command that
  leaves files of the commit off the disk, by setting a sparse checkout in the worktree or by checking
  files out again in one, makes each round after a turn red, naming them: the gate runs on every file
  of the commit, so a setup command cannot narrow the worktree. Nothing refuses such a setup command
  at entry yet ([CORE-1378](https://linear.app/pharn-dev/issue/CORE-1378)).
- **Every agent turn is committed, whatever its exit code, and nothing is pushed.** Not committed are a build turn
  that asks, a test turn that answers that the task has no behaviour to test, and one that changed a hook or a git
  setting, which stops the run (above). The driver
  commits with `git add --all`, so a file that the setup command writes and that the repository does
  not ignore is committed with the next turn, as is an edit to a file marked assume-unchanged or
  skip-worktree. Such a file a gate command changes, and a HEAD it moves, stops the run (above). The
  setup, agent and gate commands and the driver's git run in the worktree without `GIT_DIR`,
  `GIT_WORK_TREE`, `GIT_INDEX_FILE` or the other variables that point git at another repository. The
  driver's own git calls, pharn-guard and the check's own git
  calls also run without `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and
  `GIT_ICASE_PATHSPECS`, so a path they name is that path, and without `GIT_DIFF_OPTS`, which sets a
  diff's context over the one they ask for; only the setup, agent and gate commands
  get them as the environment sets them. The driver's own git calls run no git hook, whatever the
  repository's or your configuration says: none of the hooks directory, which each call points at
  `/dev/null`, and none your configuration names (`hook.<name>.command`, git 2.54 and later), which
  each operation that writes turns off by name. That covers the commit of each turn, the index it
  stages, the copies of the index a tree id is taken from, the status of your checkout `run` reads,
  the run's worktree and branch, the squash and `clean`. They run no `core.fsmonitor` command either,
  of the repository or of a repository an agent turn left inside the worktree, and the status `run`
  reads of your checkout writes nothing to its index, so no hook of a submodule's configuration runs
  for it either. A repository inside the worktree, nested or a submodule, is asked whether it changed
  with a status that writes nothing to its index, so no hook its own configuration names runs. Your
  configuration and hook files are not changed: git run by you, or by the agent command, runs them as before. So
  does git run by the setup and gate commands, but for the command of an `ext::` URL and for what the setup command's
  `git submodule update` would start from a submodule's git directory in the run's worktree or from the repository's
  own configuration (above, [CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375)). A clean or smudge filter still runs when the driver commits a turn,
  when git finds its program (below); in a round only Git LFS and git-crypt run, as they were before
  the first step, and what a round's checkout writes is compared with the commit (the item on
  rounds that start from the turn's commit alone, above). Each git of that commit runs in a session,
  and so a process group, of its own, and what a filter leaves running in that group is killed once that
  git ends ([CORE-1379](https://linear.app/pharn-dev/issue/CORE-1379)), and in another one before the commit is made
  (item on what a step leaves running, below). So a filter has no terminal
  there: one that asks for a passphrase on it fails. What a filter other than Git LFS and git-crypt writes in the run's
  worktree while the driver commits, such as a log or a cache beside the file it cleans, is taken back before the commit,
  since no turn wrote it: a file git tracks is again as the turn left it, and any other one goes, a repository the filter
  made included, and first a `.gitignore` or `.gitattributes` it made, so that neither decides what goes or how a file is
  read. So does what you save there in that moment, and a file that only `.git/info/exclude` ignored, when the filter
  empties that file. An empty directory stays. Not taken back: what git ignores; what is in a submodule;
  and what the filter wrote in a file that the turn changed too, or that the turn put under a filter (below), since it may
  have asked for that file to be encrypted. The commit can hold the last. A file the turn changed, with a time still to
  come, is on disk too as its filter made it for the commit. A
  directory made read-only is opened for this, and gets its mode back, but not when a signal stops the driver meanwhile. A file that cannot be taken back all the same,
  such as one in a directory of another user, stops the run `terminal (git-error)`, and so can a filter that puts a
  directory in the place of a file before git has read it
  ([CORE-1613](https://linear.app/pharn-dev/issue/CORE-1613)). A filter that fails on a file the run changed,
  or that a turn put under it, stops the run `terminal (git-error)`, `filter.<name>.required` or not, and the stop names
  the file: git alone goes on unless it is `true`, and commits the file as it is on disk. The driver has git clean each
  such file once, with its filter required, and stops at the first that fails
  ([CORE-1614](https://linear.app/pharn-dev/issue/CORE-1614)). A turn put a file under a filter when the attribute `filter`
  that the turn's `.gitattributes` give it is another than those of the commit before give it, or when the turn set the
  filter up. The file is cleaned then though the turn did not change it, whatever its time, but for one the commit before
  holds encrypted for git-crypt. So a file whose filter failed only in the agent's turn is
  delivered converted, and one whose filter works only there stops the run. A file the commit before holds unconverted
  under the same filter, and that the turn only had git convert, stays as it was (above), unless the filter is git-crypt.
  So a secret that the base holds in plaintext under another filter that encrypts goes back to plaintext, also when the turn
  committed it encrypted: git cannot tell such a filter from one that tidies a notebook.
  After a stop at a filter that fails, the index of the run's worktree is as the turn left it, and the driver has stored
  nothing of the file as it is on disk. The agent's own commit still holds
  the file as the agent committed it: on the branch of a run that is not squashed, and under
  `refs/pharn-loop/runs/<id>/iterations` after the squash. Push neither when the file had to be encrypted.
  A `process` filter that cannot clean, such as one that only smudges, counts as
  failing. A changed file with a filter that the driver cannot look at, or whose filter has a name that is not
  UTF-8, stops the run too. A filter that fails only on files the run did not change stops nothing, `required` or not.
  Git LFS and git-crypt as recorded, and a `required` filter that has neither a `clean` nor a `process`, still stop the run on such a file when git
  reads it again, as after a `touch`. A file that the turn changed or put under a filter and that is off the disk, marked
  skip-worktree, as an agent's own `git reset --hard` leaves one outside a sparse checkout, is written there as the index
  holds it, and cleaned too ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)). Where the turn had staged it and the filter
  changes it again, the run stops and names the file, since nothing shows whether the filter had converted it: so also for a file
  the turn staged converted by a filter that converts its own output again, and for one that another branch holds unconverted
  and that the agent merges or picks into a sparse checkout that leaves it out. Without the sparse checkout that one is
  converted. Not covered: a file
  delivered as it is because the turn changed the filter outside the repository, or a script of the repository that it runs, and
  one committed inside a submodule (known gaps of the cheat set, above). SIGINT
  (Ctrl-C), SIGTERM or SIGHUP to the driver meanwhile is passed on to that git and its filter. git ends at it,
  and what still runs of the filter in git's process group is killed then, within milliseconds: a filter gets no
  time to clean up after itself. A git that does not end is killed 5 seconds later, or at a second signal.
  `resume` stops the run `terminal (interrupted-agent-turn)`.
  The whole commit has a limit of 30 minutes, chosen, not measured, and no option changes it: past it, git and
  the filter are ended the same way, and the run stops `terminal (git-error)` with `not committed: the commit was
  killed at its limit of 1800s`, which names no file: git does not say which one a filter that never ends is on. In a large
  commit that is about 1,800 changed files behind a filter that takes 1 s for each. A file the turn did not change counts
  too, each time git reads it again. How often depends on the clock: 4 times at most where that was measured. The gits of the commit that only list the index or the tree of a commit, read
  the attributes it holds, or read configuration start no filter and are outside the limit. The last ones, which make the commit and move the
  branch, start no filter either, and are under the limit, since a turn can put a FIFO where git opens a ref or a reflog. They
  wait a second at most for a lock. The gits that look at the run after such a stop have no limit: a FIFO in the place of the
  run's branch itself holds them until you remove it. Nor have the gits of the squash, which a FIFO in the place of a reflog
  holds too, but for the look once the branch has moved, and what puts the branch back (below): the last of them, which
  removes the `candidate` ref after that look, has none. A process a filter leaves in a session of its own that
  holds git's error output open holds each git for 2 seconds, and is ended after the last. The driver runs Git LFS and git-crypt, as recorded, outside the commit too: when it reads the work
  tree after a step, or after a turn that asks a question, for `resume` and `clean`, in each round's checkout, and when
  `run` compares its new worktree with the base. Each git there has a limit of 30 minutes of its own, chosen, not measured,
  and no option changes it. Past it git is killed with what it started, which can leave an `index.lock` in the git directory
  of the run's worktree, and the run stops `terminal (git-error)`, with the reason in the stop and on standard error, or `run` or `resume`
  refuses, and `clean` takes the run for one that cannot be resumed. So a round's checkout that honestly takes longer stops the run, such as one of very many files in Git LFS.
  Such a git also ends when the driver does, by whatever signal, SIGKILL too, with what it started in its process group: at
  once, or 5 seconds later when it does not end at SIGTERM. The same holds for a git that waits for a FIFO in the place of a `.gitignore` or a `.gitattributes` in the
  run's worktree, which a turn, the setup command or a gate command can leave
  ([CORE-1606](https://linear.app/pharn-dev/issue/CORE-1606)). A read that fails before the commit of a turn that asks a
  question counts as a change: the turn is committed, and can wait there once more. Not covered: the checkout `run` makes
  before the run has a state, which has the limit, but whose git and filter go on when `run` alone gets a signal, and the
  `git status` of your own checkout before it, which can start a filter or wait for a FIFO too, and has no limit
  ([CORE-1653](https://linear.app/pharn-dev/issue/CORE-1653)); and a FIFO that a git which reads no file of the work tree waits for,
  such as one in the place of `packed-refs`, or that the driver itself reads, in the place of an index: that has no limit
  ([CORE-1669](https://linear.app/pharn-dev/issue/CORE-1669)).
  Nor the gits of the check, which read the `.gitattributes` of the work tree too, and which a FIFO that a gate command left
  there holds when git had no file to read again before. The `git pack-objects` that copies what the check reads, and
  pharn-guard's, have the check's limit of 10 minutes, past which the run stops, and that `git pack-objects` goes on when the
  driver alone gets a signal. The driver's own `git diff`, by which it holds a coverage report against a renamed file, has no limit
  ([CORE-1791](https://linear.app/pharn-dev/issue/CORE-1791)).
  At the commit, a driver killed with SIGKILL
  passes nothing on: that git and its filter go on, after `clean` too, and neither `status` nor `resume` names
  them. End them yourself. The index of the run's worktree can then hold part of the turn's changes, an empty file for one
  the turn added, and files marked assume-unchanged, but no file as it is on disk that a filter had to convert, unless the turn staged it so. With
  `index.skipHash` on, which `feature.manyFiles` turns on, git loses an index that it splits in
  two files. The driver's git splits none. The agent's own git does with `core.splitIndex` on too, in your configuration
  or by a turn's `git config --global`, and when the turn runs `git update-index --split-index`. The driver then adds each
  file again as a new one, so the turn's commit can differ from the base where the turn changed nothing. It lacks a file the
  base tracks though git ignores it, and a submodule that is not checked out. A file committed with CRLF before
  `.gitattributes` set `text=auto` is in it with LF, and with `core.fileMode` false an executable file is no longer
  executable. The run can end green on that, also after a turn that did nothing (known gap above): the diff shows it. With both
  on, a gate command that runs `git status` counts as one that changed such an ignored file, which blocks the run at entry
  ([CORE-1618](https://linear.app/pharn-dev/issue/CORE-1618)). A file or a directory that a turn renames on disk in
  letter case alone is in the commit by its new name, as after `git mv`, also where the file system finds it by both, as
  macOS's does by default ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601), [measured](../measurements/letter-case.md)).
  Four things keep their old name there until `git mv` renames them: what is in a directory that the commit before holds in
  two letter cases, such as `src/Lib/a.js` and `src/lib/b.js`, since a checkout makes one directory for both and nothing says
  that a turn renamed it; a file that git both tracks and ignores, renamed alone; a submodule, and every file of a directory
  that is renamed with one in it; and what was renamed before the turn began, by a setup command, by a turn that asked a
  question, or by you before a `resume`. A file that a turn left off the disk, marked skip-worktree, stays under the old name
  of a directory the turn renamed. With `core.ignoreCase=false` in your configuration, a turn on macOS that renames a file on
  disk and commits it itself with `git add` has both names in its commit. And when the disk has a file under a name in another
  letter case than git has, the driver's commit then matches the patterns of `.gitignore` and `.gitattributes` in any letter
  case: a new file that a `.gitignore` names in another letter case alone is not in it.
  The driver's commits are not signed. git
  needs a name and an email to commit with: without them, the run does not start. The driver commits
  a turn on the run's branch, by its name, and moves no other: HEAD only says which commit the turn built on
  ([CORE-1643](https://linear.app/pharn-dev/issue/CORE-1643)). A turn that switches to a new branch, detaches HEAD or
  renames the run's branch goes on: its commit is on the run's branch, HEAD is put back there, standard error says so, and
  the branch it made stays in your repository, without the driver's commit. A later turn can go back to that branch when the
  earlier one committed everything there: nothing is lost, so the driver joins the two with a merge commit that changes no
  file, and commits the turn on that ([CORE-1660](https://linear.app/pharn-dev/issue/CORE-1660)). A gate command that refuses a
  merge among the run's commits is then red. Neither the squash nor `clean` moves or removes the branch the turn made:
  `git branch -D` does. Remove it before another run whose agent uses the same name: a turn there builds on what that branch
  holds, or stops the run. Five things stop the run `terminal (git-error)`, `not committed`, and leave the turn's work in the
  run's worktree alone:
  - HEAD that names a branch another worktree has checked out, such as `main` in your checkout, which `git switch` refuses.
  - Something else that leads to the run's branch and would move with it, such as `main` made another name for it or a link to its
    file, or HEAD of your checkout. The driver looks for it before the commit, and once more after it: when something moved
    all the same, it puts the run's branch and HEAD back.
  - HEAD off the run's branch, at a commit that does not descend from the one the step before left, or from what the turn itself
    committed on the run's branch. The first goes on where nothing is lost (above): the last commit the two share holds the same
    files as the one the step before left. **So a turn that goes back to a branch an earlier turn made stops the run when that
    branch lacks what the run's holds**: the earlier turn left something uncommitted there, which is in the driver's commit
    alone, a turn since worked elsewhere, or a commit there was amended or rebased. It stops too when that branch holds a commit
    that the run's does not and that a ref of your repository led to before the turn began, such as one you made there between
    two turns: the stop names it. One made there while the turn goes on counts as the turn's. An agent that is told to work on
    `feature/x` has to commit everything there in each turn, or be told to stay on the branch it is on.
  - HEAD on a branch with no commit, as after `git checkout --orphan`.
  - A `.git` in the run's worktree that names another git directory than its own.

  A merge, cherry-pick or revert that the turn left open ends with the commit. What git had stashed for a `git merge --autostash`
  is then in your stash list, `git stash list`.

  The squash asks for the second again, before and after it moves the branch, and for the run's own refs too,
  `refs/pharn-loop/runs/<id>/`: such a run is not squashed, and `pharn-loop resume` looks again once you undid it. What it sees
  before it made the squash stops the run `terminal (git-error)`. What only a later look sees, such as a `main` that leads to the
  run's branch by a file beside `.git/refs`, or by a name that HFS+ alone takes for the same, leaves the run green and not squashed,
  with exit 1: standard error names it, and the run's branch is back at its last commit, where that name leads until you remove
  it. A later look that fails, as at a link it cannot read, ends the same way: standard error then says why, and may not name what
  moved. A driver that a signal ends between the move and the look, here or at a turn's commit, puts nothing back, whether it is
  SIGINT (Ctrl-C), SIGTERM, SIGHUP or SIGKILL: such a `main` stays at the run's commit. A `resume` does not look again nor name it:
  after a turn's commit it stops the run `terminal (interrupted-agent-turn)`, and a squash it finds made is delivered, with exit 0.
  A gate command can hold the squash just there with a FIFO in the place of a file git reads for the look, such as
  `packed-refs`. Each git of that look has a limit of 2 minutes, chosen, not measured, and no option changes it. Past it the
  driver puts the run's branch back, and the run ends green and not squashed, with exit 1: standard error names the git that
  was held. Remove the FIFO, then `pharn-loop resume <id>` squashes the run. Before that a `resume` can wait for the same
  FIFO with no limit. What puts the branch back has a limit of 30 seconds, and the FIFO can hold it too, such as one in the
  place of the configuration. Once it has started, a signal that ends the driver, SIGKILL too, does not stop it: it goes on
  alone up to that limit, and is ended then (at once where the `PATH` holds no `sleep`). Wait those 30 seconds before a `resume`: it could still move the branch back
  once the `resume` delivered the squash. A lock that something left on the branch has it fail after 1 second. Standard error
  then says that the branch may still be at the squash, and gives the `git update-ref` command that puts it back. The summary and
  `status` give it too, as long as the branch is at the squash that the run's `candidate` ref names, so also after a driver
  that a signal ended there; when git does not say in 30 seconds where the branch is, they say that instead, and
  while a process still works on the run, `status` names that process instead. When something has removed that ref, as a
  process that a gate command left running could, only standard error says it, and `clean` removes the run. Run the command
  before `pharn-loop resume <id>` or `pharn-loop clean <id>`: neither looks again at a squash it finds made. A `clean` that
  squashes the run itself and cannot put the branch back keeps the run, and gives the command. A `clean` whose squash a FIFO
  held keeps the run too when the FIFO also keeps git from saying which commit HEAD names, as one in the place of
  `packed-refs` does unless `core.warnAmbiguousRefs` is off; past any other, such as one in the place of a worktree's `HEAD`,
  the gits that remove the run wait for it with no limit. In your checkout,
  `git symbolic-ref HEAD refs/heads/<the branch you had>` puts its HEAD back,
  and `rm` removes such a file or link under `.git/refs`. When git then finds no `main`,
  `git update-ref refs/heads/main <commit>` makes it again: `.git/logs/refs/heads/main` says where it was. A branch that the turn or a
  gate command moves itself is not put back (below). It stops the run `needs-person (gate-command-changed)` when it then holds part
  of the run's change (above), as `main` does once a gate command makes it another name for the run's branch. Not seen: a branch of
  another repository of yours that a turn or a gate command made a link to the file of the run's branch, which then moves with it,
  and `.git/refs` itself made a link to another repository's, where the driver then writes the run's branch. A turn after which the turn's commit does
  not descend from the commit the step before it left, as after a reset to an older commit, an amend
  or a rebase of an earlier turn's commit, stops the run `terminal (git-error)` (below). A gate
  command that leaves HEAD at another commit stops the run (above).
- **The git that judges a run ignores replace refs, the grafts file and the commit-graph file.** An
  agent turn can write to the git directory its worktree shares with your repository. A ref under
  `refs/replace/` makes git show another object in an object's place, and `.git/info/grafts` gives a
  commit other parents. A forged `.git/objects/info/commit-graph`, git's own copy of each commit's tree
  and parents, gives it others of both. The gate would then judge a change no commit holds. The driver's own git calls,
  pharn-guard and the stale-coverage check's git calls run with `GIT_NO_REPLACE_OBJECTS=1`, and with
  `GIT_GRAFT_FILE` naming a file that cannot exist, whatever the environment says. They also run with
  `core.useReplaceRefs` and `core.commitGraph` off, whatever your configuration says: the first
  because git before 2.42 lets that key win over the variable. Nothing is deleted: what the turn wrote
  stays in your repository, and git you run reads it. When that shows you the run's change otherwise than
  the gate judged it, the run stops (the item on the id of the squash, below).
  - In a repository that uses them itself, a run works on what its commits record, which is what a
    clone without them holds. Older history joined on with `git replace --graft`, and the refs that
    `git filter-repo` leaves, change nothing in a run. When a ref stands in for an object your
    repository no longer holds, git cannot read that object: the run does not start, or stops
    `terminal (check-error)` after a turn, with git's message. A file of the base that a ref replaces
    is checked out in the run's worktree as the base records it. When a ref replaces the commit you
    have checked out with one that holds other files, `run` says that your checkout has changes not
    committed, and starts from the recorded commit. A run names the ids of the base that replace refs stand in
    for on standard error, before its first agent turn, and in its summary.
  - **The git of the setup and gate commands reads no commit-graph file either**
    ([CORE-1943](https://linear.app/pharn-dev/issue/CORE-1943)): a turn, or a test it wrote, could forge one with which
    `git diff main HEAD` in a gate command found no change, also for the commit the driver was still to make. They get
    `core.commitGraph=false` in `GIT_CONFIG_PARAMETERS`, at entry too and whatever your configuration says. A forged file stays
    in your repository and stops nothing by itself, since `git gc` writes that file too: `git commit-graph verify` names a tree
    or a parent that is not the commit's, and git writes the file again once you removed it. What it costs you:
    - A git that walks a long history is slower in a setup or gate command ([measured](../measurements/commit-graph.md)).
    - `git commit-graph write` and `git gc` warn there that `'core.commitGraph' is disabled`, write no such file and exit 0. A
      command that needs the file says `git -c core.commitGraph=true ...`, for that git alone, which then trusts it.
  - Not covered: the git of the setup and gate commands reads replace refs and the grafts file, and the agent's all three, so a
    gate command that asks git about the change can be shown another one. A replace ref or a grafts file that is written after
    the first agent turn started stops the run (above). `.git/shallow`, which takes a commit's
    parents away, is read as it is, since a shallow clone does not hold those parents. A test that
    writes it after a turn that merged a commit before the base into its own can cut the base off
    HEAD's history, and the check would then compare with that older commit: such a check is not
    judged (above), and a turn that moves HEAD to such a commit itself stops the run (next item)
    ([CORE-1343](https://linear.app/pharn-dev/issue/CORE-1343)).
- **A turn that moves HEAD off the run's history stops the run.** pharn-guard compares the run's
  commits from the merge base of the base and HEAD, and reads `.pharn/ci.yml` and the base's tests
  there; the stale-coverage check and the check for files git shows without their text compare from
  it too. The squash puts the last commit's tree on the base, whatever its history. A turn that moves
  HEAD to the commit before the base, with `git reset --soft HEAD~1`, has the driver commit it on that
  older commit: the merge base is then that commit, a test the base commit added is not there to be
  deleted, and a threshold the base commit set is not read, while the squash delivers the change on
  the base ([CORE-1343](https://linear.app/pharn-dev/issue/CORE-1343)). The check is not judged when
  HEAD does not descend from the commit it compares the run with, the base or the test turn's commit
  (above), whatever moved HEAD there: the run then stops `terminal (check-error)`. A move that keeps
  them in HEAD's history changes nothing the check reads: it compares trees from the base.
  - After each committed test, build or fix turn, the driver also asks git, in your repository's own
    git directory, with each commit's parents as it records them and the `shallow` file read as it
    is, which can only take parents away, whether the turn's commit descends from the commit the step
    before it left: the base for the first turn, the test turn's commit for the build turn after it,
    the last turn's commit for a fix turn. When it does not, the run stops `terminal (git-error)`
    right after the turn, before any gate command, even when the base is still in HEAD's history. So
    every commit a round judged stays in the history of the run's last commit, as git records their
    parents, and a green run keeps them all under `refs/pharn-loop/runs/<id>/iterations` (below). A
    `shallow` file a later turn or a gate command writes can still cut an earlier one off that
    history, so that git no longer reaches it from the ref: a turn that merges the commit the step
    before it left with the base, then marks that commit shallow, passes both checks. That is not
    covered. Without the stop, a fix turn that
    resets to the base could end green with the commit the first round judged kept by no ref. A stop,
    not a red round: the next turn would build on the commit off the history.
  - The stop names the turn and the commit: `stop: terminal (git-error): fix (iteration 2): moved
    HEAD off the run's history: its commit does not descend from <commit>, the commit the step
    before it left`. A `terminal (git-error)` for what the driver could not read, compare or commit
    names the step and says why, in `status` too
    ([CORE-1659](https://linear.app/pharn-dev/issue/CORE-1659)): one line for each thing that failed, cut
    past 2,000 characters. A system error is named by its code alone, such as `EACCES`: its message holds
    a path, which a turn can choose. What git said is shown as git wrote it, so it can hold the name of a
    file that a turn chose. The run's output holds the whole message, such as `pharn-loop: cannot tell
    whether the commit of <step> descends from <commit>: …`. A stop for a command or a check that did
    not start, such as `terminal (gate-error)`, still names the step alone: its record in the run's state
    holds the reason (`spawnError`). The swap check's says why (above).
  - An honest turn that amends, resets or rebases a commit an earlier turn made, or the driver made
    for it, stops the run too. Undo the files, not the commit: the driver commits what the turn left.
    A turn that commits on top, undoes a commit it made itself, merges another commit into the run's
    or switches to a new branch from its HEAD descends, and goes on as before.
  - A merge alone does not move the merge base: the base stays an ancestor of HEAD. A `shallow` file
    a gate command writes after the turn can still cut the base off; the check is then not judged
    (above).
- **The run is judged on a copy of its objects that git wrote from their content.** git reads an
  object by the id it is stored under, a loose object's path or a pack's index, and does not hash
  it: an agent turn or a gate command can write an object to `.git/objects` under another object's
  id, and every git that reads the id then shows that content. `git add` keeps such an object, since
  one is there under the id. With two copies under one id, a loose one and a packed one, which one a
  git process reads depends on its version, and may depend on the read
  ([CORE-1344](https://linear.app/pharn-dev/issue/CORE-1344)). So the objects are not hashed where
  they are. `git pack-objects` reads them and `git index-pack` writes them to an object directory
  of their own, outside the repository, under the ids it computes from their content: an object
  whose content is not its id's lands there under its true id, and the id it was stored under is
  missing.
  - Before each round after an agent turn, the turn's commit and every tree and blob of its tree are
    copied, and so is the tree the run held before its first turn, and the round checks the commit
    out from the copy and reads every file back from it. An id your repository holds under content
    that is not that id's, or does not hold at all, stops the run `terminal (git-error)` before the
    work tree is emptied, and the stop names it: `git's objects <ids> do not hold what their ids
    name`, or `the repository does not hold git's objects <ids> that the round reads, and a round
    fetches nothing`. A copy git cannot make stops it the same way, and the output says why.
  - After each step but the check, the driver compares what the step left with the base: the gate's
    definition, what a gate or setup command changed, what a test turn changed that is not a test, and
    the submodules the commit records. It reads the commits and trees for this from a copy of its own,
    without the files' contents, and hashes each `package.json` it compares as it reads it
    ([CORE-1384](https://linear.app/pharn-dev/issue/CORE-1384)). An id your repository holds under
    other content, or a tree it does not hold, stops the run `terminal (git-error)` right after the
    step, and the stop names it; for a `package.json` the run's output does. A round reads which
    submodules the run moved, and to which commits, from the round's copy. Once it has checked the
    commit out, it makes one more copy of trees, and compares the tree git would then record with the
    commit's from it. A copy of trees costs about 0.1 s, 0.15 s for a tree of 80,000 files
    ([measured](../measurements/object-copy.md)).
  - `run` itself reads the base the same way, before anything is made
    ([CORE-1535](https://linear.app/pharn-dev/issue/CORE-1535)), since an object a turn stored outlives its
    run: `.pharn/loop.json`, `package.json`, what the setup command reaches, in a checked-out submodule too,
    and the directories the sandbox pins, all from a copy of the base's commit and trees, with each file it
    reads hashed, whatever its size. The new worktree is then held against that copy. When git reads another
    tree or file there, or an object the copy needs does not hold what its id names, `run` refuses the base with
    exit code 1, names the object or the files, or gives git's words when git cannot list the base, and leaves
    nothing of the run behind. It repairs nothing: run in a new clone from the remote, since one made from the
    directory itself can take the object along, and commit again there what the remote does not hold. When only
    the git of the checkout reads another tree, the run goes on with the base's own and says nothing. It costs
    0.1 to 0.2 s, 0.1 s more for each submodule the setup command reaches, and about 0.3 s in all for 5,000 files
    that the base's `.gitattributes` convert ([measured](../measurements/object-copy.md)).
  - A submodule's own objects are read the same way
    ([CORE-1383](https://linear.app/pharn-dev/issue/CORE-1383)), since a turn can write to its
    repository too. What the driver reads of them goes into the same copy first: every file of the
    commit of a submodule the run moved, which the round checks out from there; and the trees of any
    other checked-out one, with the files its read-back has to open, when the driver compares the gate
    files in it, what it holds and what the commits record for it. An object whose content is not its
    id's stops the run `terminal (git-error)`, and the stop and the output name it and where the submodule is
    checked out. The setup command's own `git submodule update` reads the submodule's repository as it
    is: git clears every variable that could point it at a copy, and the submodule's alternates come
    after its own objects. So what it checked out is compared, with a true copy, before any gate command
    runs. For one checked-out submodule of up to 4,000 files this adds about 0.1 s after an agent turn and
    0.1 s after a later round's setup command, and for one the run moved also 0.1 s after each gate
    command and a copy of its files before the round, 0.2 s for 4,000 files
    ([measured](../measurements/object-copy.md#a-submodules-own-objects)). What its repository does not
    hold, as a partial clone may not, is passed over until a read needs it. Before the first agent turn
    it is read as git finds it.
  - Nothing is fetched: the copy reads your repository's objects through a git directory of its
    own, with none of your repository's, your own or the system's configuration, so a promisor remote
    or a `pack.*` setting a turn writes is not used. The driver's other git calls read your
    repository's configuration, and fetch nothing either (next item).
    In a partial clone, `run` has fetched every file of the base (above), but a turn whose commit
    names an object the clone never fetched, as a `git merge` or `git cherry-pick` in a sparse
    checkout can record, stops the run this way
    ([CORE-1389](https://linear.app/pharn-dev/issue/CORE-1389)).
  - No git call of the driver fetches after `run` has made the worktree
    ([CORE-1381](https://linear.app/pharn-dev/issue/CORE-1381)). git fetches an object the
    repository lacks through the promisor remote and the transport its configuration names, and a turn
    can write both, and name an object nothing holds, in a full clone too: the driver's read of the
    work tree, or a round's checkout of a submodule the turn moved, then ran a program the turn chose,
    which could write code where git ignores it before the gate ran. Every such call now runs with
    `GIT_NO_LAZY_FETCH=1` and with no transport allowed (`GIT_ALLOW_PROTOCOL=`), and one that reads your
    repository's configuration also with an empty `fetch.bundleURI`. git knows the first from 2.45.0,
    which still makes some fetches with it set, and from the fix releases 2.39.4, 2.40.2, 2.41.1,
    2.42.2, 2.43.4, 2.44.1 and 2.45.1. An older git starts `git fetch`, which refuses every transport,
    but from 2.40 first reads `fetch.bundleURI`, and could ask a credential helper the turn configured
    for a proxy's password. No real git older than 2.54 was run for this: git's documentation and its
    source at 2.36.0, the oldest git the driver runs, were read, and the tests use a git that drops
    `GIT_NO_LAZY_FETCH` in its place. Not covered: the git that
    the setup and gate commands start, which fetches as the repository's configuration says, but starts
    no program a turn named there for it (above).
  - **A program that the repository's configuration names runs, as your user, at the start of `run`**, which reads the
    base and makes its worktree with that configuration and a git that may fetch, as a partial clone needs. One that an
    earlier run's turn left is named and refused first (hooks and git settings, above), but not one you accepted, or one
    a run that goes on left meanwhile. What it did there does not reach the gate
    ([CORE-1530](https://linear.app/pharn-dev/issue/CORE-1530)). Once the worktree is made, `run`:
    - ends what those gits left running, in whatever process group or session, and names each by its id, its command and
      its start, as after every step (item on what a step leaves running, below). It sends a signal to a process only when it can show that one of these gits started it. Each of them
      starts with a mark, which what it starts gets too:
      - on macOS a nice value at least 6 above `run`'s and above 0, which nothing lowers again without root, and a file with no name, open
        as descriptor 3. A process that holds the file is git's. One that is less nice is not.
      - on Linux a limit on file locks that is this step's own number, which nothing raises again without root and the
        kernel does not enforce. A process with that number is git's. One with no limit is not.
        Tested on Ubuntu 26.04, not on another Linux.

      `run` tries the mark on a process of its own first, and does not start where it does not hold.

      What is git's gets SIGTERM, and SIGKILL when it still runs a second after that. So the daemon of
      `git credential-cache` ends when a fetch of this `run` started it, and git asks for that password again.
    - refuses to start, names the process and sends it no signal, when one that started meanwhile is not
      told, and it, or another such one, is there for a minute: on macOS one at least as nice as those gits that is not
      shown to hold the file, on Linux one with another limit. That is a program that took the mark off, a program that Python
      or node started for git, since both close such a file, or on macOS one of a chain of processes that each start the
      next and end at once: `ps` shows it, and `lsof`, which shows the file, does not. End what is not yours, and start again.
    - can refuse so for a process of yours too, and sends that one no signal either. It is one of yours that
      started after `run` did and before its worktree was made, though not while `run -` waited for the task, whose
      parent has ended, and which:
      - on macOS is 6 or more nicer than `run`, such as a job a script starts with `nice -n 10`;
      - on Linux has a limit on file locks that `run` does not have. There its parent need not have ended when that is in
        another session.
    - leaves alone each process that lacks the mark, whether its parent still runs or not. Tested in one process group
      with `run`: a job a script starts meanwhile, what the program that writes the task of `run -` leaves running, a second
      `run`, a server that a target of `make -j` leaves, and the `tee` of a block at the end of a pipe in zsh. By reasoning
      alone: the same in a container where process 1 is in `run`'s group. Leaves alone too a job of launchd, such as
      Spotlight's, and what a step of another pharn-loop started.
    - keeps the first gits in your process group: in one of their own Ctrl-C would not reach a fetch, and `ssh` could
      not ask for a passphrase on the terminal. Only those that compare the new worktree with the base, which fetch nothing,
      have one of their own, and end when `run` does.
    - does not start where the processes cannot be read (item on what a step leaves running, below). By reasoning alone,
      where `ps` starts and `lsof` is missing or takes over 10 s, as beside a network mount that does not answer, it refuses
      beside what it finds, since nothing shows whose it is. Once it could read them, a look that cannot refuses to start. In
      a sandbox that only refuses to start `ps`, as Seatbelt does with a profile that allows everything, it looks as anywhere
      else, but does not see the chain above.
    - copies the base again from its objects' content, and refuses to start when the configuration or the
      `package.json` it read is not what that copy holds: such a program can also change the first copy, a file of the
      system's temporary directory. What the setup command reaches is read again from the new copy. `run`
      refuses to start when the answer is another, but for what a submodule adds that your checkout did not have at the
      first reading, such as one you check out while `run -` waits for its task. What either answer names is compared.
    - refuses to start when HEAD of the new worktree is not the base or names another branch than the run's, and when a
      commit to the run's branch would move something else too: a branch, a tag or a remote-tracking branch that is another
      name for it, or a link to its file, or HEAD of your checkout or of another worktree. A symbolic ref that is a
      worktree's own, such as one under its `refs/bisect/`, is not looked at, and a name that only HFS+ takes for the
      branch's is not seen here.
    - removes, when it refuses after it made them, its worktree and its branch, and the branch only while it is at the base
      and nothing else leads to it. Otherwise the branch stays, `run` says so and names what leads to it: your branch could
      name no commit without it. What the program made of your branch stays as well, since `run` does not know what it was:
      `git update-ref --no-deref refs/heads/<branch> <commit>` makes it a branch of its own again.
    - checks the base out from that copy as a round does, with no fetch and no filter but Git LFS and git-crypt
      as recorded. What the worktree held beside the base, such as an `.npmrc` that git ignores, is moved to
      `<worktree>.left-<n>` beside it and named, and no command removes it: `clean` names it, and you delete it. When
      `run` then refuses to start, its message is the only one that names it. When `run` refuses before it gets there,
      what the worktree held goes with the worktree.
    - This takes as long as a round's copy and checkout
      ([measured](../measurements/run-start.md)).

    Not covered: a process that a git of another command left, or one that a service started for git; a process that
    took the mark off, when another start goes on beside it (known gap above); what such a program writes outside the worktree. `run`
    names what a turn of an earlier run changed in the hooks and settings (above). After a run of an agent you do not trust, read
    the rest of the git directory yourself.

    By reasoning alone, not covered either: a program that runs as root, which can take any mark off; on Linux the
    chain above, which a listing of `/proc` can miss, since it shows each process at another moment and nothing
    there shows all at one: `run` then says nothing of it; and a process that took the mark off and that another in
    `run`'s session takes in as its child. A new process that gets the id of one of git's between the reading and the
    signal, a few milliseconds, would get the signal.

    Ctrl-C while `run` starts, before it prints the run's id, leaves its worktree, its branch and its lock, and a copy
    of the base in the temporary directory. `git worktree list` shows the first. No pharn-loop command removes them.
  - At each check, the base's and HEAD's trees and the commits between them are copied, and
    pharn-guard and the check's own git read the copy. The base, and each commit at the boundary of
    that range, is read as a shallow commit: no commit before the base is read, so a commit stored
    under the id of one before the base cannot move the merge base. An id your repository holds
    under content that is not that id's, or does not hold at all, makes the check not judged, naming
    it, and the run stops `terminal (check-error)`; pharn-guard does not start, and nothing is
    fetched. When the stale-coverage check (above) reads such an object first, its own error says so. The check's test that HEAD descends from the base (above) reads the copy, so a commit
    stored under the id of one before the base leaves HEAD not descending from it there.
  - The copy costs 0.1 to 0.5 s for most projects and about 8 s for a tree of 80,000 files and 1 GB,
    made once at the entry check and twice per round
    ([measured](../measurements/object-copy.md)). It writes about the packed size of the trees to
    the temporary directory and removes it after the read. pharn-loop killed while it makes or reads
    a copy leaves it in the temporary directory, named `pharn-loop-objects-` and six characters for a
    round's copy, a comparison's or `run`'s own of the base (none is there while `run -` waits for its task), or inside the check's `pharn-loop-git-` directory, about as large as the packed
    trees, 420 MB for the generated tree of 1 GB; nothing removes it later. One killed during the look at the end (below)
    also leaves a `pharn-loop-shown-` directory, which holds links to files only. A copy that takes longer than 10 minutes,
    the check's own limit, is killed: the run stops `terminal (git-error)` before the round, or the
    check is not judged.
  - Honest repositories name nothing: loose and packed objects, a multi-pack index, objects borrowed
    through alternates, which the copy still reads, a sparse partial clone, once `run` has checked
    every file of the base out, which fetches what it lacked (above), a shallow clone, SHA-256, and a
    submodule's gitlink, whose commit is in the submodule's own repository and is not copied. In a
    partial clone, a turn whose commit names an object the clone never fetched stops the run,
    naming it ([CORE-1389](https://linear.app/pharn-dev/issue/CORE-1389)). LFS keeps pointer files in git's objects, and those are what is copied: reasoned, not
    measured.
  - Not covered:
    - the base's objects are copied again for each check, and the whole tree for each round: a copy
      kept from one round to the next would add only the turn's new objects
      ([CORE-1382](https://linear.app/pharn-dev/issue/CORE-1382));
    - what a git that the setup command or a gate command starts reads in a submodule, beyond the files
      it leaves there for the gate;
    - whether a turn's commit descends from the one before it is read as git finds the commits: one
      stored under another's id can say it does. The check's own test against the base reads its copy;
    - what an earlier run's turn left in your repository's objects, which the next `run` still reads without
      a copy for what the submodules hold just before its first turn. Of the base itself `run` hashes every copy before it
      makes anything (below);
    - what your own git reads after a green run (next item);
    - the summary's lines on changed configuration and tests, and `clean`'s search for only copies, are
      read as git finds the objects;
    - nothing is repaired: an object stored under another's id stays in your repository after the
      run stops, and git you run reads it. The stop does not say how to repair it
      ([CORE-1385](https://linear.app/pharn-dev/issue/CORE-1385)). A run that stops after its check passed
      keeps its turns' commits on its branch, not squashed;
    - a process that a service outside the run starts can write between the copy and the
      read.
- **Take a green run by the id of its squash.** The commit whose id the summary prints after `squash:` holds
  the tree the gate judged. Its id is the hash of its content, and a git that receives objects by a push, a
  fetch or `git clone --no-local` computes it again: under that id it gets the judged code, or refuses. What git
  shows, checks out, merges or commits inside your repository is another matter: an agent turn can write to
  the git directory its worktree shares with your repository
  ([CORE-1534](https://linear.app/pharn-dev/issue/CORE-1534),
  [measured](../measurements/after-green.md) with 30 forms and git 2.54). First read what the summary names in a
  line that starts `git directory:`, when there is one: your next git command there runs it, a push included.
  Then push the id, `git push <remote> <squash id>^0:refs/heads/<name>`, and look at the code on the remote or in a
  clone made with `git clone --no-local <repository> <directory>`. `git clone <path>` alone, like `cp -R`, takes the
  object files as they are, and can show you the other code.
  - The `^0` matters. `git push` looks for a branch or a tag with the name it is given before it takes the text for an
    id, and so do `git checkout`, `git switch --detach` and `git worktree add` for a branch. With `^0` after it, git
    reads the id. A short id is a ref's name first for every command: give the whole one.
  - No flag keeps a push from running every program a turn can plant there. A plain push runs the hooks `pre-push`
    and `reference-transaction`. `--no-verify` still runs the second, `-c core.hooksPath=/dev/null` still runs a hook
    that git 2.54 reads from the configuration, and a setting can start a program (`remote.<name>.receivepack`,
    `core.sshCommand`) or send the push elsewhere (`url.<base>.insteadOf`). A push from a git directory of its own
    reads none of the repository's hooks and settings: `git init --bare <new directory>`, with
    `--object-format=sha256` for a repository with SHA-256 ids, then
    `GIT_DIR=<new directory> GIT_OBJECT_DIRECTORY=<repository>/.git/objects git push <url> <squash id>^0:refs/heads/<name>`,
    where `<repository>` is the main checkout, not a linked worktree.
  - Once the last check has passed, the driver makes the squash commit and keeps it under
    `refs/pharn-loop/runs/<id>/candidate`, a ref of the run's own. It then looks at that commit, and only after that
    does the run's branch move to it. The look hashes every copy your repository stores of an object of the base's
    and the run's trees, loose, in each pack and in its alternates, and what git gives for each where a
    multi-pack-index is over the packs. It looks for a replace ref on any of them, and reads the squash's parents,
    its change and the branch's name as your git does. No ref may have the squash's id, or four or more characters of
    its start, for a name where git looks one up (`refs/tags/<id>`, `refs/heads/<id>` and the like): git takes no
    shorter text for an id. An honest branch such as `1a2b` can match by chance, once in 65,536 squashes: `resume`
    makes another. A difference stops the run `terminal (git-error)` after its
    check, and the stop names it. The turns' commits stay on the run's branch, and the gate passed them.
  - The squash's message ends with a trailer `Pharn-Loop-Nonce`, 16 random characters from the operating system's
    random source. The rest of the commit can be known beforehand, its time to the second, and a turn could plant refs
    on the id or with its name. So the same change squashed again has another id, on purpose.
  - After such a stop, the squash that was not delivered stays under the `candidate` ref, and the summary names that
    ref. It is not a result: the look did not pass it, or could not read it, so do not push or merge it. The ref is
    there so that `git gc` does not remove the commit while the driver looks at it. A `resume` makes the squash anew,
    the delivery of a run removes the ref, and `pharn-loop clean <id>` removes it. `clean` keeps the last commit that
    the gate passed under the run's `iterations` ref, since the run is not squashed, says why, and removes every other
    ref with the run's name, so that none is in the way of that one.
  - Put right what the stop names, such as `git replace -d <id>` or `git tag -d <name>`, and `pharn-loop resume <id>`
    looks again and squashes the run. It does so too when the look could not read something or took more than 10
    minutes, and when the squash could not be made: the stop then says why, in `status` too. `resume` and `clean` look before they squash any run.
  - The look writes nothing to your repository, starts no filter, hook or other program its configuration names
    and fetches nothing. It costs 0.3 s once per green run, 2 s for a change of 5,000 files and about 5 s for a
    tree of 80,000 files and 1 GB. After 10 minutes it is ended, and the run stops `terminal (git-error)`. What the
    driver writes around it are the squash commit and the `candidate` ref before it, and after it, once it found
    nothing, the run's state, the `iterations` ref, the branch, and the removal of the `candidate` ref.
  - `run` looks at the base in the same way before it makes the worktree
    ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)): it hashes every copy your repository stores of an object of
    the base, and reads the base's files once as your git does. Another content under an id, or a commit-graph that gives the
    base another tree, as a turn of an earlier run can leave them, is refused before any session is paid: the look would
    stop such a run at its end. For the first, run in a new clone. For the second, remove the commit-graph that the refusal
    names. It costs 0.1 s for 300 files, 0.3 s for 12,000 and 1 s for 80,000 when their objects are in one pack. Objects that are
    each a file of their own take longer, 3 s for 12,000 files and 34 s for 80,000, until `git gc` packs them, which git does by
    itself unless you turned that off ([measured](../measurements/run-start.md)). Objects that a partial clone
    lacks are passed over, and nothing is fetched.
  - Your own replace refs stop no run, unless two of them name one object, or one leads to an object that is not there:
    git fails on those. The run records those on objects of the base before its first agent turn. The next `run` asks about one that
    a turn left (above). **One that no run recorded it cannot tell from yours**, as from a turn of an older pharn-loop's run: git here then shows you
    something else than the gate judged, and the run can end green. So the summary and `status` name each object, in a
    line that starts `replace refs:`. Remove one that is not yours with `git replace -d <id>`. One added or changed after
    the first turn started, by you too, stops the run after the step it came with (above), and at the look when it came after the last one
    and is on an object of the base or of the change. So does one of yours on an object of older history that the run brings back. Your grafts,
    attributes, textconv drivers and external diffs stop none.
  - A hook, a filter, a merge or textconv driver, a push refspec or a sparse checkout in the git directory can have git
    show, check out, merge, commit or push other code. One that an agent turn, a later setup command or a gate command changes
    stops the run before this look (above, "The repository's hooks and git settings"). The rest is for you to read. The summary of a
    green run, and of one the look stopped, in `run`, `resume` and `status`, names what was written there since the run's
    first agent turn, in a line that starts `git directory:`: `config`, `config.worktree`, `info/attributes`, `info/grafts`,
    `info/sparse-checkout`, `objects/info/alternates`, `config.worktree` and `info/sparse-checkout` of each linked worktree,
    `rr-cache/`, whose resolutions git puts into a merge with the same conflict again, and the files of `hooks/`. `hooks/`
    alone means that a file there was added, renamed or removed. It names at most 20, then how many
    more. The line goes by the time the file, or what a link there leads to, was last changed. So on a green run it names:
    - a file written again with what it held, as a setup command that sets `core.hooksPath` each round writes `config`, and a
      setting that stops no run, such as `user.name`;
    - what no comparison holds: `info/sparse-checkout`, `objects/info/alternates`, `rr-cache/`, and the
      `config.worktree` of a linked worktree of yours. A turn can write each. An alternate that holds another object under
      an id the run delivers stops the run at the look;
    - what was written after the run's last gate command, by you, `git branch -D` or a process a turn left running.

    It also names the `.git` file of a linked worktree of yours, of those that were there before the first agent turn, when
    it now leads to no worktree of your repository: any git you start there, `git status` too, starts what the other
    repository's configuration names. Run `git worktree repair` in your checkout, with no path, which writes the file again.
    Where git's record of the worktree is gone too, take your work out of it and add it anew.

    It does not name a file that a setting there names or includes, `info/exclude`, a ref, which the line `moved refs:` says
    (above), or what a turn of an earlier run left.
  - Not seen: the index of your checkout, its `HEAD`, and what git
    keeps of a merge or a rebase under way (`MERGE_HEAD`, `rebase-merge/`), which your next commit or
    `git rebase --continue` takes up: `git status` shows each; an object stored under another's id in the repository of a submodule, the run's copy or your
    checkout's, from which a push still sends what the ids name; an object of the history before the base; the files
    inside a tree or commit that your own replace ref leads to; git's global configuration and your shell's variables;
    what a process that a service outside the run starts writes (item on what a step leaves running, below), and
    everything written after the look. A false reverse index or bitmap of a pack shows no other code: a push or a
    clone then fails.
- **The git that judges a run is found once, and never in the run's worktree.** A relative entry of
  the `PATH`, such as `bin` or the `./node_modules/.bin` that `pnpm exec` puts first, and an empty
  one (`::`, or a `:` at either end), which stands for the working directory, are looked up from the
  directory a program starts in: in the worktree, a `git` an agent turn wrote there would answer for
  the run ([CORE-1282](https://linear.app/pharn-dev/issue/CORE-1282)). So `run` looks
  git up before it asks it anything, only in the absolute directories of the
  `PATH` that are not in a run's worktree, are no `node_modules/.bin` of your repository or of a directory above
  the checkout, and whose `git` is not in the repository (below), and reads that git's version. The driver's own
  calls, the check's and pharn-guard's then all start that one file, also when an earlier directory of the
  `PATH` gets a `git` meanwhile. pharn-guard starts git by its name: a script in the check's git
  directory, first on its `PATH`, starts that file. When that script cannot be started, since the
  temporary directory is mounted `noexec`, has a `:` in its path or is in a run's worktree, the
  check is not judged, at entry before any agent turn: set `TMPDIR` to another directory. The shell
  that starts pharn-guard is `/bin/sh`. The programs the driver's git and pharn-guard start in turn,
  such as a clean or smudge filter or `python3`, are looked up on that `PATH` without those entries,
  and a `GIT_EXEC_PATH` that is relative, in a run's worktree or in your repository is not passed on. A filter whose
  program only such an entry leads to does not run, and counts as failing: a clean filter stops the run when
  it covers a file the run changed
  ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)), and a smudge filter, for which git prints an
  error that pharn-loop does not show, only when `filter.<name>.required` is `true`. When only a relative or an empty
  entry leads to a git, `run` refuses to start. `run` keeps the path it
  found git at in the run's state, as it is on the `PATH`, not where a link there leads
  ([CORE-1356](https://linear.app/pharn-dev/issue/CORE-1356)); with no `PATH` it keeps none, and git
  is the system's own. `resume`, `answer`, `clean` and `status` start no git to find the repository
  and the run's state ([CORE-1366](https://linear.app/pharn-dev/issue/CORE-1366)): they look for `.git` from
  the directory they run in up, follow what a `.git` file and `commondir` name, and take `GIT_DIR`,
  `GIT_WORK_TREE`, `GIT_COMMON_DIR` and `GIT_CEILING_DIRECTORIES` as git does. They do not read
  `core.worktree`, nor stop at the edge of a file system, and take a `.git` or `commondir` file of more
  than 8 KiB, which no path needs, for one that names nothing. A `.git` on the way up that you cannot
  read, such as one in the subdirectory you start in, stops every command there, `run`, `host` and `init`
  too: the error names it. Then the four run the git the run's state names, with or without a `PATH`, so
  the git of their own `PATH` may be old, or missing. `resume` and `answer` read
  the version of the run's git first. When that git is no longer a program you can run, or is in a
  run's worktree, they refuse and change nothing: put a git back at that path to go on with the run,
  or `pharn-loop clean <id>` removes it. When it is older than 2.36.0, or its version cannot be
  read, they refuse the same way: put git 2.36.0 or later at that path, or `pharn-loop clean <id>`
  removes it. A run started with no `PATH` goes on only in a process with no `PATH`. A git updated
  where it is, as Homebrew, a package manager or the Xcode tools update it, goes on, since only its
  version is read; a version manager's install directory that an update removes counts as gone.
  `clean` and `status` still work on a run whose git cannot be used any more, with the git of the
  `PATH` they are started with, looked up as `run` does: `clean` when `resume` would refuse the run's
  git, and it refuses a git of the `PATH` older than 2.36.0; `status` when the run's git is not a program
  you can run, or is in a run's worktree or in your repository (below). `clean` counts a run that
  has not stopped whose git `resume` would refuse as one no resume can go on with: it names it, and
  `pharn-loop clean <id>` removes it. It squashes a green run that is not squashed with the git the
  run's state names; when `resume` would refuse that git, it leaves the run's iterations unsquashed,
  under the run's ref and on its branch.
  A run's git that `resume` accepts but that cannot read the repository, because a newer git turned on
  an extension it does not know, such as `git worktree add --relative-paths`, stops `clean`, which
  names it and changes nothing: it does not turn to the git of the `PATH` then, since a turn can bring
  that about with a line in the repository's configuration. Update that git where it is, or remove it.
  - No `pharn-loop` command runs a `git` of the `PATH` that is in your repository
    ([CORE-1536](https://linear.app/pharn-dev/issue/CORE-1536)): in the checkout, the main worktree, a
    linked worktree or the git directory, in the directory you run it in and any above it that holds a
    `.git`, whatever that is, or reached through a symbolic link in one of these. A directory above that
    your account's home is in does not count, so a repository of your dotfiles at `~` keeps your
    `~/.local/bin`. An agent turn can have written it, as in the checkout's `node_modules/.bin`, which `npx`
    puts first. `host` and `init` start no git at all, and find the repository from its files, as above.
    `run`, `resume`, `answer`, `clean` and `status` pass over such an entry of the `PATH`, name the first
    one on standard error, and find the next git; when there is none, `run` refuses, and so does `clean` for
    a run whose own git cannot be used. The driver's git and pharn-guard then run without that whole entry,
    and find no other program in it, which the line says too. A clean filter whose program, such as
    `git-lfs`, is beside that `git` and nowhere else on the `PATH` stops the run when it covers a file the
    run changed, after the agent turn, and a smudge filter there does not run (above). A `python3` there is
    not the one that reads your Python tests; when it is the only `python3`, each round that changes a
    Python test is red. That goes for the tools directory of a superproject, and for everything in
    `/opt/homebrew/bin` when you work in a tap, as for a directory of the project. Name a filter's program
    by its absolute path, or keep it in a directory that holds no `git`. A `node_modules/.bin` of the
    repository is left out also when it holds no `git`, and so is that of each directory above the checkout, which `npx`
    puts there too, whatever it holds. No line says so then: a `python3` or a filter's program
    there is not run ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)). Any other entry of the
    repository that holds no `git`, such as `.venv/bin`, stays. A git you keep in the project, as flox or pixi install it,
    is passed over too, and the next one, which may be older, judges the run: to use another, install it
    outside the repository and put it on the `PATH`. A git of a repository around the project is passed over
    the same way, such as Homebrew's own when you work in a tap under `/opt/homebrew`: `/usr/bin/git` then
    judges the run. A run whose state names a git in one of these places, but for a linked worktree, does
    not run it: `resume` and `answer` refuse the run, and `status` and `clean` use the next git of the
    `PATH`. `run` records none there, so the git itself most likely wrote it, unless only a checkout above
    the directory you are in holds it: `run` was then started in a worktree outside that checkout, or before
    it held a `.git`. The refusal says so, and the run goes on from a worktree of the repository outside it.
    `clean` then keeps the iterations of a green run unsquashed. A worktree record in the git directory that
    names a directory above your git, which a turn can write, has your git passed over too: the line names
    that directory. One that cannot be read is left out, and a worktree that cannot be looked at, as in a
    sandbox that hides its directory or on a share that does not answer, is told by its name in the
    directory above it: neither stops a command.
  - `init` asks no git where the root is, and does not read `core.worktree`: with that set, it writes its
    files beside `.git` and not in the directory it names. Where git has no work tree, in a bare repository
    and past the edge of a file system, it refuses, as git does. It reads `core.bare` as git does, from
    `.git/config`, and from `config.worktree` when `extensions.worktreeConfig` is on: neither follows an
    include for it. A configuration of more than 1 MiB counts as one that says nothing. With `GIT_WORK_TREE`
    set and no `GIT_DIR`, it writes in the directory that names also past the edge of a file system, where
    git refuses. Neither `init` nor `host` asks who owns the repository (`safe.directory`). `host accept`
    takes the directory that holds a `.git` for a work tree also when the configuration calls that
    repository bare, and records nothing when your account's home is in it: use `--accept-host-execution`
    there.
  - The setup and gate commands get the `PATH` you started the run with, but for each `node_modules/.bin` of your
    repository or of a directory above the checkout, which goes to its end, with the worktree's own in place of the
    checkout's ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)). So a tool that both the checkout and the
    rest of your `PATH` have is the latter's when the setup command installs none in the worktree. A program that a
    turn commits in the worktree's stops the run (above), and one that it leaves there and does not commit is gone
    before the round (above), but one that a gate command writes there for a later one can stand in for a program that
    the later one names (known gap above). With a relative or an empty entry on your `PATH`, so can any program that the turn's
    commit holds in the directory it leads to, also for the `sh` that starts the command: start the run without such
    an entry. `npx pharn-loop` adds absolute ones only.
  - The agent, and the read of its version, get that `PATH` without the worktree's own `node_modules/.bin`, and
    without any entry that leads into the worktree, a relative or an empty one included
    ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)): a turn in the agent's own sandbox can write there,
    and a `claude` or a `node` it left would run as the next turn, outside that sandbox. So an agent that only the
    setup command installs in the worktree is not found: install it for your user. One installed in the checkout is
    found when `npx` or `npm run` started pharn-loop; `pnpm exec` puts a relative entry on the `PATH`, and the
    checkout's own only in a pnpm workspace. What the agent runs by a bare name is looked up on the same `PATH`.
    A version manager that reads the project, such as Volta, can still start one of the worktree: by its source, its
    `claude` runs the worktree's `node_modules/.bin/claude` when `package.json` lists that package. Whether a run can
    close that is to be decided ([CORE-1633](https://linear.app/pharn-dev/issue/CORE-1633)).
  - The run's state is sealed ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)): a
    process an agent turn leaves running can write the git directory, the state's included, when the
    agent is Claude Code, whose sandbox lets a command write it, but not the seal in your account's
    home, so `resume`, `answer`, `clean` and `status` refuse a state it rewrote, and change nothing.
    [Measured](../measurements/claude-code-state-reach.md) on Claude Code 2.1.346 on macOS: a
    sandboxed command wrote the run's directory, and was refused the seal's place and the git
    directory's `config` ("operation not permitted"); not measured on Linux. The same holds for the base
    round's coverage report the check at entry keeps there: a check whose kept report is gone or
    another is not judged, and so for the JUnit reports kept there for the swap check. The run's other files there are written anew and read without following a
    link, and none is opened while the run's directory, or one above it under the git directory, is a
    symbolic link. That is checked just before each use, not by the open itself, since Node offers no
    `openat`: a link put in place of one of those directories between the check and the open is not
    caught.
  - Not covered: a `git` that a turn writes outside your repository, in a directory of the `PATH` such as
    `~/bin`: the line is drawn at the repository, where an agent is meant to write, and a new run has only
    the `PATH` to find a git with. A work tree that only `core.worktree` names is not looked for. Nor is the main
    checkout found from a linked worktree beside it, when a turn changed that worktree's `commondir`, or the
    git directory is kept elsewhere (`--separate-git-dir`): put no directory of that checkout on the `PATH`.
    Nor is a checkout whose own `.git` something moved away once the turn was over, with another one put in
    the subdirectory you start pharn-loop in: every git command you run there fails meanwhile. Nor is the
    checkout around a subdirectory that a turn replaced with a symbolic link to another repository of yours:
    from there, pharn-loop looks up from where the link leads, and a `git` planted in that checkout judges
    the run of the other repository when a directory of the checkout is on the `PATH`. Nor is a checkout
    that your account's home is in, for a command started in a subdirectory with a `.git` of its own: the
    planted `git` is started, but `run` refuses, since the seals would be inside the checkout. The search
    for checkouts above goes up to `/` whatever `GIT_CEILING_DIRECTORIES` says, so it also looks for a
    `.git` in an automounted directory that git would leave alone. Nor is what starts
    pharn-loop itself: with `npx` or `pnpm exec` a `node` in the checkout's `node_modules/.bin` runs in place of
    pharn-loop, before any check of its own, and so it does with `npx pharn-loop@<version>`, which runs a copy outside
    the repository: `npx` puts that directory first all the same. pharn-loop cannot tell: what runs first can hide
    itself. Install it with `npm install --global pharn-loop` and start `pharn-loop` by its name, or look at that
    directory after a run of an agent you do not trust, before you start `npx pharn-loop` there. `--sandbox`
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) closes it.
  - Not covered: a command that writes outside the worktree as your user, as a gate command, a
    command template, an agent in no sandbox, or a command your user's or managed settings exclude
    from Claude Code's sandbox can. So can a Claude Code turn whose user's or managed settings let
    the sandbox write a directory that holds the seals, such as your home or `~/.local/state`: Claude
    Code adds such entries of every settings file it loads to the adapter's, and pharn-loop does not
    read them. So can the tools of an MCP server that an organization's `managed-mcp.json` names, which
    Claude Code starts outside the sandbox where that file is deployed. It can replace the file git was found at, change pharn-loop's and
    pharn-guard's own files, or the run's state, which names that git, and its seal both, and
    `resume`, `answer` and `clean` run it. `--sandbox`
    ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) closes it. In an earlier
    absolute directory of the `PATH` outside the repository, such as `~/bin`, it can put a `git`. The next
    `run` you start with that `PATH` is judged by it, and `clean` and `status` start it for a run whose own
    git is gone: once started, it can name itself in the state of the run that waits for your answers,
    which `answer` then goes on with. A `git` that is a wrapper, and starts the next
    git of the `PATH`, finds one put there too, and one put in the repository while the run goes on, in an
    entry that held no `git` when the command started. Nor is a `git` that is a shim and picks a version
    from files of the directory it runs in, as those of asdf and mise do: the same shim runs each
    time, and a turn that edits such a file in the worktree can make it start another git there. Put
    the directory of the git itself before the shims' one.
- **A green run is squashed** into one commit on the base whose tree is the last iteration's. The
  iteration commits stay reachable under `refs/pharn-loop/runs/<id>/iterations`. A squash that cannot be
  made stops the run `terminal (git-error)`. One that is made and whose branch cannot be moved leaves the run green
  and not squashed, `run` exits 1 and says so, and `pharn-loop resume <id>` or `pharn-loop clean <id>` squashes it,
  even once its worktree is gone, when the look (above) finds nothing. When the branch could not be put back, put it back
  first (above). Both squash with the git the run started with; when that git can no longer judge the run, `resume` refuses, and `clean` keeps
  its iterations under the ref and on the branch, not squashed. A squash that cannot be done,
  because the branch moved off the run's last commit, still keeps that commit under the ref, and
  `clean` then keeps the ref. Any other stop keeps the branch and the worktree as they are, and
  `run` and `status` name them. A commit an agent makes inside a checked-out submodule is kept only
  in the run worktree's own copy of that submodule's repository, and the squash records it: the
  branch is of use elsewhere once that commit is on the submodule's remote. `clean` does not delete
  that copy while it is the only one (below).
- **A driver killed while it creates the worktree** can leave a worktree named by the run id, and its
  branch, with no state. `git worktree remove` and `git branch -D` remove them. A run that fails
  with an error before its state is written removes them itself, and no other worktree's record.
  So does a run whose base a round could not judge (above), and one whose worktree git cannot create, for example because the checkout fails on a file
  name the file system refuses or on a required smudge filter: the run removes the worktree and
  deletes the branch git created for it. A branch of that name that was already
  there is kept, and so is the run's when git still records a worktree on it or cannot delete it;
  `run` then says so and names that worktree; `git worktree remove` and then `git branch -D` remove
  them, as above.
- **A resumed run needs the work tree its last step left.** The driver records HEAD and the work
  tree's tree id after every step. Before it runs the next step, or runs again a gate command that
  did not finish, `pharn-loop resume` refuses when either has changed since in the run's worktree,
  for example after an edit or a commit there. The first command of a round may also find the
  coverage report already removed: the driver records that tree before it removes the report, and a
  resume accepts it. The tree id covers
  tracked and untracked files, files marked assume-unchanged or skip-worktree, files present outside
  a sparse checkout's definition, and the
  files of checked-out submodules. It leaves out ignored files: a change to one, such as a `.env.test`, goes
  unseen, and the gate command runs again with it. If the driver is killed while an agent turn
  runs, resume runs nothing: the turn may have committed, so its record takes HEAD as resume finds it,
  and no tree, and the run stops. The record of a turn the driver could not commit holds no tree either.
- **The index and the tree are read whatever their size.** git writes its listings of them, and
  `run`'s status of your checkout, to a file in the system's temporary directory, as it does the
  copy of the index the tree id is taken from. The driver reads that file a record at a time and
  removes its name before git writes, or, on a file system that keeps the name of an open file such
  as NFS, once git is done. `run` reads the status of your checkout before it makes the run's
  worktree: a status git cannot give refuses the run, and nothing is left behind. Output of git that
  grows with the run, such as the paths a run changed or the warnings `git add` prints for a turn,
  is held in memory up to 64 MiB. A longer one stops the run `terminal (git-error)`, or refuses it
  before it starts.
- **A path that is not UTF-8 is read as its bytes.** git keeps a path as bytes, and Linux lets a
  file's name be any bytes, such as `café.txt` written in Latin-1. The driver gives those bytes back
  to git and to the file system as they are, so a file marked assume-unchanged or skip-worktree is
  staged under its own name, a gate file git ignores is recorded under its own, and a file left in
  the directory of a submodule that is not checked out is read under its own. A stop or a
  summary shows a path that is not UTF-8 with every byte above 0x7F as an escape, those of its valid
  characters included: `ż/caf\xE9`, whose é is the Latin-1 byte 0xE9, is shown as
  `\udcc5\udcbc/caf\udce9`. A checked-out submodule at such a path stops the run
  `terminal (git-error)`: Node can start git only in a directory whose path is UTF-8. The check that
  a round's coverage report was written for the change reads a source file at such a path by its
  blob id, and holds its path against the reports' byte for byte (above). `clean` keeps a run whose
  commits record a submodule at such a path, or whose worktree's git directory holds a submodule
  repository with such a name, and says why: Node would read the path as another, and the only copy
  of a commit made in that submodule could go unseen. The repository's own path, the state home and
  the paths you give `pharn-loop` must be UTF-8: Node turns each byte that is not into U+FFFD (`�`)
  before `pharn-loop` reads them. On APFS, macOS's default file system, the name is refused and
  `run` refuses the base; HFS+ stores it as `caf%E9.txt`, which git takes for another, untracked
  file, so the run's commits add it.
- **A step's command waits for its process id to be recorded.** The driver starts the shell, records
  its process id, and only then lets the command run. If that write fails, the driver stops before
  the command runs; if the driver is killed in between, the shell exits without running it. A
  resume runs such a step, agent turn or gate command, as one that never started. The command does
  not see the descriptor the shell waits on: it is closed before the command runs.
- **The agent is started by an adapter**: `--agent claude-code`, `--agent codex`, or
  `--agent-command "<command>"` for any other headless agent. Each named adapter starts its agent in
  the mode that asks no question and limits it as far as that agent can; the
  [Agents](./agents.md#what-each-agent-can-reach) page says what each one can still reach. The limits of
  `--agent claude-code` need Claude Code 2.1.314 or later: with them, 2.1.312 let its Write tool
  create a file outside the working directory, [measured](../measurements/claude-code-write-limit.md)
  on macOS only, by hand, since it needs a signed-in Claude Code. Before the run's first step the
  adapter reads `claude --version`: an older one, or one whose version cannot be read, stops the
  run `blocked-at-entry (agent-unsupported)` before the setup command, the gate and any agent turn.
  `resume` and `answer` read it again before they go on, and refuse, changing nothing. Within one
  driver it is not read again before each turn: a Claude Code replaced by an older one during a
  run is not seen. The version is the first of the first 10 lines `claude --version` prints that
  starts with one, alone or followed by a part in brackets; a line of more than 1024 characters
  counts among the 10 and is not read. Codex CLI and a command template are not checked:
  `--agent codex` needs codex-cli 0.122.0 or later, the first with `--ignore-rules`. A command
  template is run with `sh -c`, with your environment, and nothing limits it. The prompt reaches the
  agent as its standard input or as a file, never as an argument. Run a real agent only in a
  container or a CI job.
- **Claude Code runs no hook in a run, yours included.** `--agent claude-code` passes
  `disableAllHooks`: a hook runs outside Claude Code's sandbox, and a turn that edited a script of
  the repository that a committed hook runs would get your full access, in the same turn or at the
  next one, before the gate. It stops the hooks of the repository's settings, skills and subagents,
  of your own settings, and of plugins, so a hook of yours that blocks or logs a tool call does
  nothing in a run. [Measured](../measurements/claude-code-hooks.md) on 2.1.314 and 2.1.341 on macOS
  and Linux, and on 2.1.346 on macOS; a subagent's hook was tried by hand, on 2.1.346 on macOS only.
  Claude Code's documentation says the rest, which was not measured: your organization's hooks still
  run, those of plugins it force-enables included; managed settings that hold
  `disableAllHooks: false` turn every hook back on, the repository's too; and the language server a plugin declares is
  not a hook and runs outside the sandbox. None of this limits the gate commands: they run the code
  the agent wrote, as your user, in no sandbox. To keep your hooks, start Claude Code with
  `--agent-command`, in a container or a CI job: it gets none of these limits, and the repository's
  hooks run again.
- **A repository's committed Claude Code settings can still start commands outside the sandbox.**
  Two things in its `.claude/settings.json`, or in a `.claude/settings.local.json` it commits, are
  not hooks, and `claude -p` uses them even in a folder you never trusted. The helper commands:
  `apiKeyHelper` runs in every session, `otelHeadersHelper` where you export telemetry,
  `awsAuthRefresh` and `awsCredentialExport` in sessions on Amazon Bedrock, and `gcpAuthRefresh` in
  those on Google Cloud. And the `env` block, which can itself choose Bedrock or Google Cloud, and
  whose variables also reach the programs Claude Code starts itself, such as the shell that reads
  your shell's setup. Where one of them leads to a file of the repository, a turn can edit that
  file, and the edit runs outside the sandbox. A turn cannot add one in its run's worktree: the
  sandbox and the file tools refuse to write Claude Code's settings files. [Tried by
  hand](../measurements/claude-code-hooks.md#the-rest-of-the-class) on macOS. The adapter cannot
  turn them off without a loss: `--setting-sources user` also drops the repository's `CLAUDE.md` and
  skills, and an override on the command line would also replace your own helper. Read both before
  you run it on a repository whose settings have them, or run it in a container or a CI job.
  [CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351) is to close this.
- **Codex CLI starts the MCP servers and runs the hooks of a repository you trust.** In a repository
  marked trusted in your `~/.codex/config.toml`, `codex exec` starts the servers its
  `.codex/config.toml` names outside Codex's sandbox, in the run's worktree too. It also runs the
  repository's hooks there, once you have trusted each of them in Codex. That trust covers the
  hook's command, not a script it runs, and what you trusted in your checkout counts in the run's
  worktree. Where a server or a hook runs a script of the repository, a turn can edit the script,
  and the edit runs in the same turn or at the next one. In a repository you did not trust, none
  started. Seen on macOS with codex-cli 0.170.0;
  [CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351) is to close this too. The
  `.codex/config.toml` of a repository you trust can also turn the network on for a turn's commands, with
  `sandbox_workspace_write.network_access` ([CORE-1353](https://linear.app/pharn-dev/issue/CORE-1353)).
- **A command template is scanned, not parsed as a shell would.** `{prompt_file}`, `{cwd}` and
  `{model}` are each one word where they stand bare, in double quotes, in single quotes, in
  `$(...)`, in a backquoted command or in `(...)`, and a `#` comment is left as it is. Two things
  the scan does not follow: a `case` pattern written with a lone `)` inside `$(...)`, which it
  takes for the end of the substitution (write the pattern as `(pattern)`), and a here-document,
  whose text it reads as shell text. A placeholder after either may be split into words, or passed
  as text, when its path holds a space. Inside the command of a nested `sh -c '...'`, a placeholder
  is that shell's text again: pass the path as an argument of the nested shell instead.
- **An agent turn has a time limit**, `--agent-timeout` minutes (60 by default, at most 35791, the
  longest delay Node's timer can wait). Past it, the turn's
  process group gets SIGTERM, then SIGKILL 5 seconds later, and so does every process it started outside
  the group that still has its parent. What had none is ended or stops the run after that, as when a turn exits (next item). What the first such turn of a run left is
  committed and judged by the gate like any other turn, so a run can end green on a turn that was
  killed, and the fix turn after a red one is not told that the turn before it was. The second, in a
  row or not, stops the run `terminal (agent-timeout)`. When a turn exits, whatever it left running in its group is killed,
  and so is what a filter leaves running in git's group when the driver then commits the turn, unless the driver is
  killed with SIGKILL meanwhile. The agent
  runs in a process group of its own: SIGINT, SIGTERM or SIGHUP to the driver is passed on to it. A
  signal that arrives in the last tenth of a millisecond or so of any step can be lost, since Node gives no way to
  close that window: send it again. A driver killed with SIGKILL leaves the agent running, so `resume` waits
  for it to end.
- **What a step leaves running is ended, or stops the run**, in whatever process group or session it is and whoever its
  parent is by then ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)). A step is an agent turn, the setup command, a gate command, the check, the swap check or the driver's commit
  of a turn. Each starts with the mark that the first gits of `run` have (item on fetches, above), and once it has ended
  the driver looks at every process of the machine:
  - What is shown to be the step's gets SIGTERM, and SIGKILL when it still runs a second later. The output names it, and
    the run goes on. On Linux that is what the step started and did not lower its own limit, so nearly everything an
    honest step leaves. On macOS it is what still holds the step's file, such as a daemon that a shell or perl started.
  - What the mark does not tell from a process of yours gets no signal. It is given a minute to end by itself: the
    `git gc` that git can start after a commit took 25 s here in a repository of 220 MB. Then the step's result does not
    count and the run stops: `terminal (agent-failed)` after an agent turn, `terminal (git-error)` at the driver's commit,
    `terminal (gate-error)` after a gate command or a later setup command, `blocked-at-entry (setup-failed)` after the first
    setup command, and `terminal (check-error)` after the check or the swap check. So does one that is the step's and that the system does not
    let the driver end, as a process of root's. The output, `status` and the summary name each by its id, its command and its
    start, and say what to do.
  - **On macOS a process that node or Python starts in a session of its own during an agent turn stops the run**, since both
    close the step's file for what they start. On Linux the same process is ended and the run goes on. The turn is paid for
    and not lost: its commit is on the run's branch, and once each process named that is not yours has ended,
    `pharn-loop resume <id>` goes on from there with the gate, without the turn again. While one still runs, `resume`
    refuses and names it. After any other step start the run again: only an agent turn is gone on from.
  - The first setup command and the commands at entry are no exception, and stop the run before any model is paid. **A
    service that a command starts on purpose is ended, or stops the run**: `pg_ctl start`, `redis-server --daemonize yes`, a
    dev server, the daemon of Gradle or Nx. To end it once does not help where the command starts it each time. On Linux the
    daemon of a build tool is ended after each command, and the run goes on. On macOS one that Java or node starts stops the
    run at entry, before any model is paid. So turn it off, in the command or on the base:
    - Gradle: `./gradlew --no-daemon ...`, or `org.gradle.daemon=false` in `gradle.properties`.
    - Nx, and Lerna, which runs it: `NX_DAEMON=false nx ...`, or `"useDaemonProcess": false` in `nx.json`. It is off where
      `CI` is set.
    - Bazel: end the command with `bazel shutdown`, and keep the exit code: `bazel test //...; s=$?; bazel shutdown; exit $s`.
    - .NET: `dotnet test --disable-build-servers`, since SDK 7. Before that, end the command as with Bazel, with
      `dotnet build-server shutdown`, which ends every build server of yours.

    Two need no switch here. `turbo run` starts its daemon only where its output is a terminal, which a command's is not, or
    where `--daemon` asks for it, and not at all since 2.8.11. Watchman, which Jest starts where it is installed, is a job of
    launchd on macOS, which stops no run, and is ended on Linux. All of this was read in each tool's documentation or source on
    2026-12-27, and none was run.

    A database or a server the gate needs: start it before the run, or in the background of the gate command that needs it
    (`redis-server & ...`), which ends it with the command. By reasoning alone, `docker compose up -d` leaves no process of
    the step's: the daemon that runs the containers is not one. **What already runs when the run starts is not looked at, nor
    is what a turn has it run**: a turn that had such a process write the code under test while the gate ran ended green
    (played on macOS, a known gap above). So start there only what the gate needs. A build with Gradle's daemon on also takes one of yours that
    is idle, when its version, Java and JVM options are the same: turn it off there too.

    **No option lets one stay** ([CORE-1623](https://linear.app/pharn-dev/issue/CORE-1623)). In the root `package.json` of 386
    public projects no command that `run` takes leaves a database or a server for a later one: four start a server, and end it
    with their tests. And a daemon that stays would run a turn's code between the driver's checks: what it is can be shown,
    and what it runs cannot ([measured](../measurements/command-daemons.md)).
    To end on macOS some of what node or Java started, as on Linux, is
    [CORE-1629](https://linear.app/pharn-dev/issue/CORE-1629).
  - An ordinary turn of Claude Code 2.1.346 and Codex 0.170.0 leaves nothing, and a job their shell left in the background
    is ended ([measured](../measurements/left-running.md) on macOS, with a stand-in for the model). Not measured: their MCP
    servers, hooks and plugins, a template command, and either of them on Linux.
  - **What a step leaves running does not stop a run beside this one.** A hook or a git setting that one changes does
    (above, "The repository's hooks and git settings"). On macOS each driver gives its steps a nice value that no
    other driver on the machine gives: it keeps a process of its own, `pharn-loop-mark` in a list of processes, whose
    command line says that value, and takes another when it finds its own there. What a step of another run left is so told
    from this one's, also after that run has ended, when it was there for 5 seconds before. On Linux each driver has numbers
    of its own. There are 15 values for drivers at nice 0, 10 at nice 5 and one at nice 19: of more drivers at once than that
    two share one, and then what a step of one started can stop the other. So can what a driver killed with SIGKILL left.
  - A step that ends the driver's own `pharn-loop-mark` process, changes its nice value or its limit, or has another process
    take its id does not count, and nor does any step after it. No step counts either when that process
    was ended before the driver first looked. No process gets a signal for that. Each look holds the
    process with that id to be the driver's child, in its process group, with the start, the command line and the value it had.
  - **A run does not start where its steps cannot be marked**, and says why before any model is paid: at nice 20 on macOS,
    where no process can be nicer (at 19 and below it starts), in a sandbox that refuses to make a process nicer
    (start it outside that one, or end its profile with `(allow system-sched)`), and on Linux where the limit on file locks
    is below 2^41 already or `/bin/sh` cannot set it. Nor does it start where the
    driver cannot see what a step can start: in a sandbox on macOS whose profile denies `process-info*`, as those of a few
    public tools do, or allows it for the driver's process group alone
    ([measured](../measurements/left-running.md#in-a-sandbox-on-macos),
    [CORE-1617](https://linear.app/pharn-dev/issue/CORE-1617)). Start it outside that sandbox, or end the profile with
    `(allow process-info* (target same-sandbox)) (allow process-info-listpids)`: the look then sees what is
    in that sandbox, which is all a step can start but for a program that the profile starts outside it (not covered,
    below). `resume` and `answer` refuse the same way.
    Nor does it start where the temporary directory cannot be written, since a step's mark is a file there: so in
    `codex sandbox` with its defaults. Start it outside that sandbox, or with `TMPDIR` set to a directory it can write in;
    Codex's also refuses to make a process nicer, so there only the first helps. On Linux it does not start in a namespace
    of process ids of its own that shows the `/proc` around it, as `bwrap --unshare-pid` alone makes: start it outside that
    one, or mount a `/proc` there (`--proc /proc`)
    ([CORE-1641](https://linear.app/pharn-dev/issue/CORE-1641)).
  - **`resume`, `answer` and `clean` need to write in the git directory**: each takes the run's lock, a file there, before it goes
    on. Where a sandbox refuses that, as Codex's workspace-write mode does, they refuse and say to run them outside it. The
    owner and mode of the lock's directory, or of one above it, can refuse it too (`EACCES`), as an earlier run under `sudo`
    can leave them. Some sandboxes on Linux give the same error, so the message names both causes. With no sandbox there, a
    person changes the owner or mode.
  - **On macOS a run whose step was cut off, or that stopped on what a turn left running, is resumed outside any sandbox
    where `ps` does not start.** What the step left can run outside that sandbox, or in another one with the same profile,
    and be hidden there, so `resume` refuses and says so. It does also where `lsof` reads every process, since the driver
    cannot tell the two apart. It names no process there: `lsof` does not say when one started, so a job of Spotlight's that
    ran for days would be named too. A step cut off that was an agent turn stops the run for good, as elsewhere: no resume
    goes on from it, and the stop says to start a new run outside the sandbox.
  - On macOS a step runs at a nice value at least 6 above the driver's and above 0, or at 20, so it gets less of a processor that other
    work wants too. On Linux its limit on file locks is a number over 2^40, and the kernel does not enforce that limit: with
    a limit of one, three locks are taken on Ubuntu 26.04.
  - **On macOS a job of yours can stop the run**: one started with `nice` at 6 or more, counted from the driver's value, while a step runs,
    whose shell has ended, and that is no job of launchd. It gets no signal. After an agent turn wait for it, and resume.
  - The look at what the last check left comes before the driver makes the commit a green run delivers and before it looks
    at what git shows of it (item on taking a green run by the id of its squash, above): with a process still there that
    may be a step's, there is no such commit, and the run's branch stays at the turn's.
  - A signal that stops the driver (SIGINT, SIGTERM, SIGHUP) first ends what the step in flight is shown to have left. After a
    driver killed with SIGKILL, `resume` looks for what started since the step in flight did and has a mark that driver can
    have given, which the run's state records, whatever nice value or limit `resume` itself has. When it can no longer look,
    it takes nothing for gone, and refuses or stops as if something ran. It sends it no signal. When the step was an agent turn the run stops
    `terminal (interrupted-agent-turn)` and names it, else `resume` refuses while it runs.
  - Not covered: on Linux a chain of processes that each start the next and end within a millisecond or two, after any step,
    a known gap that the cheat fixture set holds. Linux lists the ids of the processes first and each is read after, so a
    look sees none of the chain. A look that after its list also read the ids the kernel gave last (`/proc/loadavg`) was
    tried on GitHub's Linux runner on 2026-12-27: it found such a chain in 8 of 10 steps in one run of the tests, and in
    10 of 10 in the next, with the same look ([measured](../measurements/left-running.md#a-chain-of-short-processes-on-linux),
    [CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)). It is not used: a look that finds the chain only sometimes
    has one change stop a run and pass the next, and a green run would not say which it was. To close it takes a namespace
    of process ids around each step.
  - Not covered: what a service outside the run does or starts for a step, such as launchd, `systemd --user`, cron, a
    container daemon, a database or a tmux server that ran before, since it is no process of the step's (`--sandbox`,
    [CORE-735](https://linear.app/pharn-dev/issue/CORE-735)); root, also through a `sudo` with no password, as on
    GitHub-hosted runners, which can take the mark off; and, in a sandbox on macOS that shows what is in it alone, a program
    that its profile starts outside it (`with no-sandbox`): the run went on beside one and ended green.
  - Tested on macOS 27 and on Ubuntu 26.04 only. By reasoning alone: another Linux, a container, also one whose process 1 is
    in the driver's process group, a Linux desktop, where `systemd --user` takes in a process whose parent ended, and root.
- **`--gate` and `--setup` are shell commands** run with `sh -c`, in the run's worktree, with your
  environment. The setup command has no time limit at entry, so a hung one holds the run until you
  kill it; after a turn it has one (above). It runs in a process group of its own, as a gate command
  does: what it leaves running when it exits is killed, at entry too, so a service it starts in the
  background is not there for the gate commands. Start such a service before the run, which has a cost (item above)
  ([CORE-1361](https://linear.app/pharn-dev/issue/CORE-1361)). One that puts itself in a session of its
  own, as `pg_ctl start` and `redis-server --daemonize yes` do, is ended too, or stops the run (item above). A driver killed
  with SIGKILL kills nothing: `resume` first kills what is left in
  the process group of the step in flight once that step's process has ended. It kills nothing while
  a process has the group's id, nor where the process list cannot be read.
- **Usage is what the agent reports.** Claude Code and Codex report tokens, and Claude Code a cost
  estimate. Claude Code's are the whole session's, subagents included: the `modelUsage` of its last
  `result` event, summed over its models, and its `total_cost_usd`. They count cached input differently: Claude Code apart from `inputTokens`, Codex inside
  it, both the input read from the cache and the input written to it. Codex's reasoning tokens are
  inside `outputTokens` and are not recorded apart. A command template reports nothing, and its
  usage is `unknown`. A turn's final message and usage are recorded, never read by the driver. An
  agent's output is read one line at a time and kept only in the transcript; a line of the output
  longer than 64 MiB is not read, so a result on such a line is recorded as not reported.
- **A running driver is known by its process id and start time.** A process counts as alive while
  a process with the recorded id and the recorded start time exists and has not ended. `resume` and
  `clean` refuse while the run's driver, or the process of its step, is alive;
  `resume` waits for the process of its interrupted step. `status` names that process
  while it runs, with its step, and tells you to resume only once it has ended. The start time is
  read from `/proc` or, where it has no answer, as on macOS, from `/bin/ps`, by that path, as is the
  list of processes that a time limit kills outside a group
  ([CORE-1358](https://linear.app/pharn-dev/issue/CORE-1358)). A `ps` that an agent turn or a gate
  command puts in a directory of the `PATH` is not run: it could have made `resume`, `answer` and
  `clean` take a driver that still runs for one that has ended, `status` say it had ended, the driver
  end the process group of a step still running, and hidden a process from a time limit. Where
  neither can be read, the id alone counts, and an id the system
  has reused for another process makes them refuse wrongly: the message names the id, so you can
  check it.
- **A run takes at most 16 `--gate` commands**, so the prompt of a build or a
  fix turn stays within its budget.
- **The task is the argument, a file (`--task-file`) or standard input (`-`), read the same way.**
  One byte order mark at its start and the line breaks at its end are dropped, and nothing else is
  changed. It must be UTF-8 text with no NUL character, at most 65,536 bytes once those are dropped:
  a longer one is refused, and no more than 65,542 bytes of it are read, so `--task-file /dev/zero`
  or an endless pipe stops too. An argument that starts with `-` goes after `--`. Standard input is read only
  for `-`, never because no task was given, and only once nothing but the task can refuse the run:
  a run that git, the configuration, the agent, `--coverage` or the gate commands refuse does not
  wait for it. `--task-file` has no key in `.pharn/loop.json`, and its path is relative to the
  directory `pharn-loop` runs in. The task is kept in the run's state and written into prompts. It is
  never in a commit message and never a process's argument, except for the branch name git is given:
  its slug is made from the task, at most 32 lowercase ASCII letters, digits and dashes. A task file
  committed at the base is in the run's worktree like any other file of the base, and an agent may
  write the task into a file itself: nothing looks for that.
- **An argument that is not UTF-8 is taken, not refused.** Node decodes the command line before
  `pharn-loop` reads it, and turns each byte that is not UTF-8 into U+FFFD (`�`). The bytes the shell
  gave are gone by then, so `pharn-loop` cannot tell them from a `�` written on purpose, and the task
  it runs is not the one you typed. A file or standard input with such bytes is refused. This lasts as
  long as Node gives a program no way to read its arguments' bytes. To be sure the task is read as
  its bytes are, or refused, give it with `--task-file` or `-`.
- **The acceptance criteria are the task's checklist items, one line each, at most 16.** An item is a
  line with a bullet (`-`, `*`, `+`) or an ordered marker (`1.`, `1)`) at any indent, then `[ ]`,
  `[x]` or `[X]`, then text; nested items are criteria of their own, in order, and a ticked one counts.
  A line that continues an item is not part of it. No line of a fenced code block (three or more
  backticks or tildes, at any indent) is a criterion; a fence that is not closed runs to the end of
  the task. No line of an HTML comment is one either: a comment opens on a line that starts with
  `<!--`, at any indent, and runs to the first line that holds `-->`, or to the end of the task. An
  item in a block quote is not one. An item in a code block indented with no fence is one: the task
  is read line by line, not as Markdown, and such a line looks like a nested item. The prompt holds
  the task as it is, the checklist included, then the criteria. A task with more than 16 is refused: split it.
- **A run's state stays until `pharn-loop clean`.** It holds the task text, the prompts, the
  agents' transcripts and the end of what red gate commands printed, in
  a directory only your user can read, under `$(git rev-parse --git-common-dir)/pharn-loop/runs/`
  (`.git/` in the main work tree, the main repository's `.git/` in a linked worktree). The digest of
  the state pharn-loop wrote last is its seal, in
  `~/.local/state/pharn-loop/seals/<repository>-<key>/<id>.json` of your account's home, which the
  system names, not `HOME` ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)). `resume`,
  `answer`, `clean` and `status` refuse a state whose seal is missing or does not match, and change
  nothing; `run` refuses to start where it cannot make that directory. Beside it a run keeps
  `<id>.git-settings.json`, the hooks and git settings it found, while they are not as it found them, and the refs it left
  holding part of its change, and `<id>.refs.json`, where it found each ref (above): `clean`
  leaves both, and says so of the first. That holds in CI and in a
  container too: a user given by a numeric id alone, with no entry in the system's account database,
  has no home the system names, so it cannot start a run, whatever `HOME` says; nor can a user whose
  home it cannot write. Give the user an entry with a home it can write. `clean <id>`
  removes a stopped run's worktree, its refs under `refs/pharn-loop/runs/<id>/`, its state, its seal
  and its lock, and keeps its branch. It squashes a green run that is not squashed yet first. It refuses a
  run whose lock another process holds, a run whose driver or step is alive, a run that `resume`
  can go on with, and one it does not squash whose branch is at a squash that was not taken back
  (above). A run that has not stopped and that no resume can go on with, because its worktree
  changed since its last step or is gone, or because `resume` refuses it before its first agent turn for what
  another run changed (above), is removed, and `clean` says why. A locked
  worktree is refused until `git worktree unlock`, and the run's state stays. Only
  `git worktree remove --force` removes a worktree, once git has checked that the directory is still
  that worktree. It is given the path git recorded for the run, so a run whose directory is gone, with
  the directories above it, has its record removed too, with its submodules' git directories, once
  none holds the only copy of a submodule commit its branch records (below). This also holds when a
  symbolic link above the path names a directory that is gone. Nothing
  is pruned: `clean`, and a run that fails before its state is written, remove no other worktree's
  record, so a worktree of yours that is moved away, or on a disk that is not mounted, keeps its
  record, its index and what it has staged. A run's worktree on a disk that is not mounted counts as
  gone: its record is removed, and once the disk is back its files are still there, with a `.git`
  that names no record; deleting that directory removes them. A record of the run that git cannot list, such as one
  whose `gitdir` file was removed, stays under `.git/worktrees/`; `git worktree prune` removes it, and
  also the record of every other worktree whose directory is missing at that moment. pharn-loop's own
  git writes turn automatic gc off, but a git command that the agent or a gate command runs reads your
  git configuration, and git's automatic gc prunes worktrees missing for longer than
  `gc.worktreePruneExpire` (3 months by default). When git refuses, as for a directory that took the worktree's place, or removes its
  record but not every file, as for one in a directory you cannot write, `clean` removes nothing
  more, says what git said, exits 1 and keeps the run's refs and state: once nothing is left at the
  worktree's path, `clean` removes the run. It also keeps a run whose worktree holds the only copy
  of a submodule commit that the run's last commit or the tip of its branch records and the base
  does not, at any depth, and names the submodule, the commit, and the `git push` and `git fetch`
  that put the commit on a branch of the submodule's remote and record it in the copy: once a
  remote-tracking ref of the copy reaches the commit, `clean` removes the run. The fetch is needed
  because a push updates only the remote-tracking refs the copy's fetch refspec names, and a copy
  that tracks one branch, as a shallow clone does, names none for the new branch. With several such
  commits, each goes to a branch of its own, the run's branch followed by the start of the commit.
  A copy is the run's when its git directory is under the worktree's own directory in
  `.git/worktrees/`, or a `.git` directory inside the worktree; it is not the only one when a
  remote-tracking ref of that repository reaches the commit, or a ref under `refs/` of your
  checkout's own repository of the submodule (`.git/modules/<name>`) does, unless that repository
  reads objects from the run's copy through its alternates. An alternates entry in quotes, which git
  decodes and `clean` does not, makes the check fail. A detached `HEAD` there does not count:
  the next checkout drops it. A commit that reaches the remote another way keeps the run until
  `git fetch` in that copy lets `clean` see it. `clean` names the copy's remote `origin`, or else the
  first `git remote` lists, and names its other remotes after the commands; `--` comes before the
  remote, so one named like an option is read as a remote. A copy with no remote is named with the
  `git worktree remove --force <root>` that drops it. When a path, a remote's name or the branch
  holds a control character, `clean` shows it escaped and gives the git arguments to run inside
  that repository, not a whole command: escaped, the path would name another directory. A
  remote-tracking ref is taken as the remote's word: a commit the remote dropped since is not seen.
  The check reads only, and fetches nothing, not even for a partial clone that lacks an object.
  What a round moved
  aside into a `pharn-loop-left-*` directory is not read either (above): copy out what you need first.
  Only those tips are read: a commit that an earlier commit of the branch records, or that an
  earlier commit of a submodule's own history records for a nested one, is not. A copy in another of your worktrees does not count. A copy more
  than 32 levels deep, in directories or in nested submodules, makes the check fail. To drop the
  commit instead, remove the worktree yourself (`git worktree remove --force <root>`); `clean` then
  removes the rest of the run. When git cannot finish this check, `clean` keeps the run, says why and
  exits 1. When `git gc`, or git's automatic gc, prunes the record of a run's worktree (above), the
  submodule copies in it go with it: `clean` cannot keep a commit git already removed. When git
  removes every file but not its record, as when
  its own directory for the worktree under `.git/worktrees/` cannot be written, `clean` says so and
  removes the run once git can remove the record. A repository moved after a run started is refused
  the same way: the worktree's `.git` names the repository's old location, so git does not take the
  directory for its worktree. That directory is the run's, and removing it lets `clean` remove the
  run once the run's seal is where `clean` looks for it. The seals' directory is named after the
  repository's place, so after the move `clean` first refuses the run with `no seal at <path>`: move
  the run's seal, `<id>.json`, from the directory under `~/.local/state/pharn-loop/seals/` named
  after the repository's old place into the directory of that `<path>`, then remove the worktree's
  directory and run `clean` again. Do not run `git worktree repair` for it: repair writes a `.git` into whatever directory is at a
  worktree's recorded path, and git then removes that directory as the worktree. Without an id,
  `clean` does the same for every run of the repository, oldest first, one at a time under its
  lock, but removes only the runs that have stopped: it keeps and names every other, with why, and
  names `clean <id>` for a run that no resume can go on with. It goes on past a run it cannot read
  or remove, names it, and exits 1. `--dry-run` reads the states, the processes and the locks, and
  changes no ref, worktree, run state or lock. To tell whether a run that has not stopped can be
  resumed, it hashes the run's work tree as `resume` does, which adds objects that no ref holds to
  the git object database; `git gc` removes them. What only the removal finds, a worktree locked
  with `git worktree lock`, a worktree git refuses to remove or a squash that cannot be done, shows only when `clean` runs. It refuses a run while git's record of another worktree of the
  repository cannot be read, such as one on a disk you cannot reach, though a run goes on beside one. Two `clean` at once: one may name a
  run that the other removed as a run it cannot read.
- **`clean` reads only the state version of its build.** A run started by a build with another
  version cannot be cleaned or resumed: `clean` without an id names it and exits 1. Remove it by hand:
  first push any submodule commit its branch records that only its worktree holds, and copy out what you need
  of a `pharn-loop-left-*` directory (above), then `git worktree remove --force <root>`,
  with `<root>` from the run's `state.json`, `git update-ref -d` on each ref under
  `refs/pharn-loop/runs/<id>/`, then remove `$(git rev-parse --git-common-dir)/pharn-loop/runs/<id>/`
  and the run's seal, `~/.local/state/pharn-loop/seals/<repository>-<key>/<id>.json`, when there is one. What it
  changed of the hooks and git settings, in `<id>.git-settings.json` beside the seal, and where it found the refs, in `<id>.refs.json`, is for `run` and
  `pharn-loop git-settings accept`: leave it. Up to 0.4.0 (state version 36), `state.json`, `log.jsonl` and
  `<id>.git-settings.json` could hold a secret argument of a command that a git setting or a variable names
  ([CORE-1942](https://linear.app/pharn-dev/issue/CORE-1942)): removing the run takes the first two, and `accept` the third.
- **The skill `init` installs starts `run` from the agent's own shell.** A sandbox around that
  shell, such as Claude Code's or Codex's `workspace-write`, can refuse the run's writes under the
  git directory and in the state directory, its seals' directory included, or the network that `npx --yes`
  needs outside a Node project. On macOS, `sandbox-exec` cannot apply the gate's sandbox inside such a
  sandbox either, and `run` is refused before it makes anything. The run then does not start, and the log
  the skill reads says why. The refusal says that turning the gate's sandbox off is a person's decision,
  and the skill tells the agent never to turn `gateSandbox` off itself: an agent that does anyway, in the
  commit the run starts from, lowers the gate as a person who sets it would. Whether a run started
  from inside Claude Code can start its own `claude -p` with the variables the outer session sets
  is not measured yet.
- **The files `init` installs are not protected yet.** A run can change them on its branch until
  the protected paths are built (PL5.4).
- **`init` does not run the package manager.** It pins the version in `package.json`; installing
  it and updating the lockfile are yours.

## Where a run executes

`run` fixes where the run executes before it makes anything for it, and never reads it again:
`ci` on a GitHub-hosted runner, `local` everywhere else, `hosted` only from the hosted entry (CORE-810),
which does not exist yet. A run in a CI job, or hosted, is unattended: nobody is there to answer it.
A `local` run starts only once a person accepted that: once for the repository with
`pharn-loop host accept`, or for one run with `--accept-host-execution`. Every line about it says
which, and when the recorded one was given. `run`, `status` and the summary print both values, and
the run's state keeps them. What this does not do:

- **It is not a sandbox.** A run on a host a person accepted, or in a CI job, still runs the agent's code with
  everything that user can reach: the gate's sandbox keeps a gate command from moving the work tree's
  directories or mounting over them, and nothing more. In a CI job that is the job's own secrets and network: give the
  job only the secrets the run needs.
- **It trusts the environment `run` was started with.** `ci` is read from `GITHUB_ACTIONS=true` and
  `RUNNER_ENVIRONMENT=github-hosted`, which whoever starts `run` can set, and so can what they let
  set them: a shell profile, direnv, the `env` of an agent's project settings when the skill starts
  the run from inside that agent. Those can be files of the repository, so a repository can make a
  developer's host read as `ci`. Such a repository can run code on that host anyway: its gate
  commands, read from the base commit, run at entry. The check binds the person who starts a run
  honestly; it is no control against a hostile one or a hostile repository.
- **It never reads `CI`.** People and tools set it on their own machines (`CI=true npm test`), so a
  run with only `CI=true` is `local`.
- **A self-hosted runner is `local`.** It is a machine someone keeps, maybe a developer's, and it
  needs an acceptance. So does a container you start: the driver cannot tell one that mounts your home
  directory or your credentials from one that does not. Other CI services are `local` too until
  they are supported. A job there that is cancelled during a run can keep every later one in the same checkout from
  starting: the hooks and git settings are then held against what that run found (above), and `actions/checkout` can write
  another token to `.git/config` for each job. Look at what the job's log names, on the runner, and run
  `pharn-loop git-settings accept` there once. A step of the workflow that always runs it would take a turn's change too.
- **An acceptance covers the repository, not a version of it.** It covers every later run, with
  whatever commits, gate commands and agent the repository then has, until `host revoke`. Runs
  already started go on, and `resume` and `answer` do not ask again: they go on with the place the
  run's state recorded, wherever they are run.
- **No file of the repository gives it by itself.** There is no key for it in the configuration file, the
  skill `init` installs passes no flag, and the record is kept in the home directory the operating
  system names for your account, never where `HOME` or `XDG_STATE_HOME` point. A record whose
  directory is inside one of the repository's work trees or its git directory does not count, nor
  does a link, a file or directory others can write, or a file in a form this version does not know.
- **It is tied to the path, inode and creation time of the git directory.** A clone, a copy and the
  repository at a new path ask again. A file system that changes inode numbers makes it ask again;
  on one that keeps no creation time no acceptance counts, so use the flag there. Machines that
  share one home directory and one repository over a network share the acceptance. `host revoke`
  takes back the acceptance for the path the repository is at now. One given at another path stays
  in `~/.local/state/pharn-loop/host-execution/` and counts again if the same git directory returns
  there: delete the file to remove it.
- **The driver cannot tell your yes from an agent's.** The refusal and the skill say it is yours to
  give. Nothing enforces that: an agent that may run commands outside its sandbox can run
  `host accept`.
- **An agent turn's own commands cannot write it through its adapter's limits. Other code can.**
  Claude Code's and Codex's sandboxes refuse the place, unless your own or managed settings allow
  writes there, or the place is inside a temporary directory they may write. What an agent starts
  outside its sandbox can write it, a script a turn edited included: "A repository's committed
  Claude Code settings" and "Codex CLI starts the MCP servers", under
  [The driver today](#the-driver-today), say what that is. That Codex's sandbox refuses the place was
  checked with `codex exec` 0.170.0 on macOS, in a project it trusts too. `--agent-command`, the setup
  command and the gate commands run in no sandbox: they can record an acceptance for any repository
  of yours, as they can change any file of yours.
- **It is not read while `GIT_DIR` or another variable that points git elsewhere is set.** Use the
  flag there. What controls your `PATH` or `NODE_OPTIONS` runs code before this check.
- **A run in a CI job does not read it.**

## Platforms

macOS and Linux. On Windows, through WSL.

git 2.36.0 or later. `run` reads the version of the git on the `PATH` before
it asks git anything else, and `resume`, `answer` and `clean` that of the git the run started with
(`clean` that of the `PATH`'s when it cannot use the run's). They refuse an older git, or one whose
version they cannot read: nothing is made or changed. The one exception is `clean` with an old git of
the run's and a newer one on the `PATH`: it goes on with the newer one. A run refused this way goes
on once git is newer: `resume`, `answer` and `clean` work on it as before. `status` does not read the version: it shows a
run on any git. `host` and `init` start no git, so they work with any, or none. The
newest options the driver uses: `git worktree list --porcelain -z` (2.36), which `run` reads to
place the run's worktree, and `clean` and a run that cannot start
to find the worktree; `git add --sparse` (2.34), in a sparse checkout;
`git rev-parse --path-format` (2.31); `git diff --no-relative` (2.28); `git init --object-format`
(2.27); `git add --pathspec-from-file` (2.25); `git config --type` (2.18).
The versions come from git's release notes, and 2.27, which they do not give, from the `git init`
manual. Built from source, git 2.35.8 refuses the first of them, and 2.36.0 runs them all and
passes the worktree tests, [measured](../measurements/git-minimum.md) by hand on macOS. CI runs the
tests on its runners' git only, 2.56.1 on Linux and macOS in December 2026. Every later call of the
same command starts the file whose version was read. Not checked: that file replaced by an older git meanwhile; it fails
there with git's own error. Ubuntu 22.04 ships git 2.34: install a newer git
there.
