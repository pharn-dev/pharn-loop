# pharn-loop: Architecture

> **Status:** design, with these parts built: the driver's state machine and the run state (the
> **Driver** and **Run state** rows below, and the stops and causes), and the worktree and branch of
> each run with a commit per agent turn and the squash on green (**Where things live**), and the
> **Agent adapter** row: Claude Code, Codex CLI and a command template, with a time limit per turn.
> The **Gate** row is built in part: the project's commands, each with a time limit measured on the
> base commit, then `pharn-guard check` with the base commit, test integrity in block mode and the
> strict policy, which also runs on the base before any agent turn and needs the coverage report to
> be there, and after the last green check pharn-guard's swap check, which runs the run's changed
> tests on the base code. The commands come from `--gate`, from the
> configuration file, or from a Node project's `package.json` at the base, run as the base has them.
> The configuration file is built: `.pharn/loop.json`, read from the base commit and checked against
> its schema, with a command-line form for every key but `strictTestIntegrity` and `gateSandbox`. The fix loop is built: a red gate sends the agent only what was red, up
> to the iteration cap. The prompts of the build and the fix turn are built, with the task's
> acceptance criteria: its checklist items. The task comes from an argument, a file or standard
> input, and is kept in the run's state. `pharn-loop init` is built: the configuration, the pinned
> version and a skill per agent. Test-first is built: the test turn, the test command after it, and
> the second check against the test turn's commit. Questions on an unclear task are built for a run a person starts and
> answers: the build turn may reply with questions, and `pharn-loop answer` goes on with the run.
> Where a run executes is built: `local`, `ci` or `hosted`, fixed at entry, and a run on a host starts
> only with `--accept-host-execution` or an acceptance `pharn-loop host accept` recorded. Each gate
> command runs in a sandbox, each round starts from the turn's commit alone, and after each step the driver
> looks at what it changed of the gate, the hooks, the git settings and the refs, and at what it left running.
> Not built yet: the plan for a large task, the review, the **Publisher** row, the hosted entry, and what the
> text below calls planned. A part is described as built only after its code and tests are on `main`.

## One run

```
entry ──> [test ──> tests red] ──> build ──> gate ──> [swap check] ──> green
                                              │  ▲
                                              ▼  │
                                             fix ─┘   other stops: cap, terminal, needs-person, blocked-at-entry
```

1. **Entry.** Before anything is made for the run, `run` refuses a git older than 2.36.0 (`resume`
   and `answer` read the version of the run's git again, and refuse such a git too). It finds that
   git once, by an absolute path outside the run's worktree, outside the repository and outside any
   checkout above the directory it runs in, where an agent turn can write one, and every git that
   judges the run, pharn-guard's too, is that one. The run's state keeps its path, and `resume` and
   `answer` run that one too, while it is still a program outside a run's worktree and the
   repository, at 2.36.0 or later, and refuse the run when it is not. `clean` runs it on the same
   terms and `status` whatever its version, and each turns to the git of its own `PATH` when it
   cannot, `clean` to one at 2.36.0 or later only. These four find the repository and the run's
   state from files alone, before they start any git, and pass over a git of the `PATH` in the
   repository as `run` does; `host` and `init` start none. What judges the run gets a `PATH` with no
   `node_modules/.bin` of the repository or of a directory above the checkout, and the setup and gate commands one with
   the worktree's own in place of the checkout's and those at its end, since `npx` puts them first and an agent turn can
   write them. The agent, and the read of its version, get them last too, and no entry that leads into the run's
   worktree, which a turn can write from inside the agent's own sandbox. The
   command line fixes where it executes, from the environment it
   was started with: `ci` on a GitHub-hosted runner, `local` everywhere else, `hosted` only from the
   hosted entry (CORE-810, not built). A run in a CI job or hosted is
   unattended: nobody is there to answer it. A `local` run starts only with
   `--accept-host-execution`, or with the acceptance a person recorded for the repository
   (`pharn-loop host accept`): one file in their account's home directory, tied to the repository's
   git directory and read once, here. Without either nothing is made and no agent starts, and the
   driver too refuses such a run before it writes its state. Where it executes, whether it is
   unattended and who accepted the host go into the run's state, `status` and the summary, and
   nothing reads them again. Before `run` starts a git that could start a program, it compares the repository's hooks and
   git settings with what earlier runs, and those that go on, kept of them, and refuses while one is not as before such a run, or nothing can say so,
   until a person says that it is theirs (`pharn-loop git-settings accept`). So it does while a ref still hides the change of an earlier run where that run left it. `run` reads the configuration, `package.json` and what the setup command reaches from a
   copy of the base's commit and trees that git wrote from their content, not as the repository's objects show them,
   which a turn of an earlier run can have written. Before it makes anything it hashes every copy the repository stores of the
   base's objects, as the look at the end does, and refuses a base that git there can read otherwise; and it refuses one whose new
   worktree does not hold what that copy says. The driver records the base commit, creates a git worktree and a branch for the run,
   reads the checkout back, and records the settings of Git LFS and git-crypt, when the base's own
   `.gitattributes` name them or git's global or system configuration defines them, and the files git-crypt converts. A base with a file git's configuration converts in any other way, or would record otherwise from
   there with no other filter than those two, or that holds a file in plaintext under git-crypt, is refused with what to do, and nothing is left of the run. Up to here git ran the programs its
   configuration names, which a turn of an earlier run can have written. So the driver ends what it can show they
   left running and refuses on what it cannot tell from it, copies the base again, refuses to start
   when the configuration it read is not what that copy holds, when what the setup command reaches there is not what it
   read, when HEAD of the new worktree is not the run's branch at the base or when another ref leads to that branch too,
   and checks the base out from it as a round does; what the worktree held beside it is moved beside the
   worktree. It then
   asks the agent port whether it starts the run's agent: one it does not, such as a Claude
   Code older than the adapter's limits need, stops the run before any step. `resume` and `answer`
   ask again before they go on, and refuse, changing nothing. The driver then
   runs the setup command in the worktree when there is one (to install what the gate needs; what it
   leaves running is ended once it exits, as every step's is, below), adds to what the run compares what that command
   reaches in the submodules it checked out, which the checkout `run` was started in may not hold, and runs
   the gate once on the base. A command that is red on the base stops the run before any
   model is called. The entry run also measures how long each command takes.
2. **Build.** The driver starts the agent with one prompt: the task, its acceptance criteria, the
   gate commands, and the limits (iteration k of N, the time limit). The agent's work is committed, on the
   run's branch whatever branch HEAD names by then (a turn that goes back to a branch on which an earlier one committed
   everything goes on: the driver first joins the two histories, with a merge that changes no file, unless that branch holds
   a commit that was there before the turn and is not the run's), and the run stops when that commit would show on another
   one too.
   The filters of git's configuration run at that commit, and what one leaves running is ended before the
   commit is made, or at the commit's limit of 30 minutes. What one writes in the worktree is taken back before the
   commit, unless git ignores it, it is in a submodule, or the turn changed the same file or put it under a filter. A
   file the turn left as it was stays in the commit as it was, though a filter would change it, unless the turn put it
   under that filter or set the filter up. A filter that fails on a file the run changed, or that a turn put under it,
   stops the run, whether it is `required` or not; one that fails on a file the turn left alone stops nothing, but for Git
   LFS and git-crypt as recorded. A file of the turn's that is off the disk, marked skip-worktree, is written there and
   cleaned too, and stops the run when its filter changes what the turn had staged.
3. **Gate.** A round starts as the entry round did, from a commit and nothing else: the driver removes
   every other file from the worktree, those git ignores included, checks out every file of the
   turn's commit, whatever sparse checkout is set, and runs the setup command again. It first checks
   that the directory is the run's own worktree, as `clean` does. The checkout runs no filter but Git LFS and
   git-crypt, as the run recorded them before its first step, whatever configuration defines another, gives
   Git LFS its settings in a file of the driver's, so that it starts no extension and downloads nothing
   (`run`'s own checkout downloaded the base's objects), and
   writes line ends as a clone does. A git there that does not end, or in another read of the work tree, is ended after
   30 minutes, which stops the run, or with the driver. A submodule the run
   moved or added stays checked out, at its recorded commit. Then it reads every file of the commit back, and checks that git would record
   the commit's tree there: a file git wrote otherwise than the commit holds it, through an
   attribute, a setting or a filter no committed `.gitattributes` holds, one git-crypt
   encrypts that the run changed and does not hold encrypted with the key it started with, or one
   something else changed, stops the run `terminal (git-error)` before the setup command. The files of a
   submodule left checked out are read back the same way. Last, the driver makes each submodule's git
   directory in the worktree again as git clones it, with its commits, so that the setup command's
   `git submodule update` starts no hook, filter or setting an agent turn wrote there. So green
   is about the commit the run delivers. A setup command that fails there, leaves files the commit does not hold, or leaves one it holds off the disk, marked
   skip-worktree, makes the round red: it passed on the base. So does one that leaves a checked-out submodule with a
   file otherwise than the commit recorded for it holds it, and than just before the first agent turn, and one after
   which a submodule it made sparse leaves out other files than it did then.
   The project's commands run with timeouts taken from the entry measurement. Then
   pharn-guard checks the run's commits against the base. A turn after which the run's commits hold
   the base's tree, or the tree the run held just before its first agent turn, changed nothing: it
   is red without the gate, since an empty change is never green. What the setup command and the
   entry round wrote or checked out is not the agent's change, a turn that undoes it leaves the
   base's tree, and a submodule is in that tree as the commit it records, so checking one out
   changes nothing. A turn after which a submodule's directory holds other files than the commit the
   turn's commit records for it, a change not committed inside a checked-out submodule or a file in
   one that is not checked out, is red without the gate too, unless it held them just before the
   first agent turn and the turn's commit records the same commit for it: the squash would not hold
   what the gate judged. So is a turn that moved, added or emptied a submodule and left it not
   checked out, or set a sparse checkout in one: the gate would not judge a commit the squash holds.
   A check whose HEAD does not
   descend from the commit it compares the run with, the base or the test turn's commit, is not
   judged: pharn-guard compares the run from the merge base of the two, which a reset to a commit
   before the base, or a `shallow` file a gate command writes, would move below it, while the squash
   puts the tree on the base. A turn whose commit does not descend from the commit the step before it
   left stops the run before the gate, so a green run keeps every commit a round judged, as git records
   their parents. A gate command that changes or
   writes a file git does not ignore, a coverage or JUnit report the run names included, even
   putting its bytes back before it exits, or leaves HEAD moved when it exits, stops the run right
   after it, whatever its exit code, unless it could not start or changed the gate's definition,
   which stop the run first: the gate judges the files the turn committed, which the squash
   delivers. What a step left is compared on a copy of the commits and trees that git wrote from their
   content, and one stored under another's id stops the run after the step. Before
   pharn-guard starts, the driver holds the round's coverage report against the one the base round
   wrote at entry, which it keeps: a report that still holds the base's records for a source file
   the run changed, where the change added or moved a line a coverage tool records, was copied, not
   written for the change. A report that names a file of the commit in another letter case or Unicode form, as it does on
   macOS when the code loads the file so, leaves that file's lines uncounted. In both cases the round is red without
   pharn-guard, and the fix turn gets each such file, with its added lines or the name the report gives it. A pass from pharn-guard counts only when git showed it the text of
   each changed source and test file, but for those the base commit's own attributes mark: otherwise
   the run stops. pharn-guard, and the driver where it asks git about the change for these two
   checks, read the run through a git directory made for that one check: it shares the objects of
   the repository's own git directory, the one the command line found before any agent turn, and
   holds no configuration, attributes or index that an agent turn could have written. It reads
   those objects through a copy that `git index-pack` wrote from their content, and so does each
   round's checkout of the turn's commit, and of the commit of a submodule the run moved: an object
   stored under another object's id stops the run instead of being read, and nothing is fetched for an
   object the repository lacks. No git call of the driver fetches once `run` has made the worktree.
4. **Fix.** After a red gate the agent gets the same prompt with its own iteration number, and of
   the gate's result only what is red: the failing command, the end of its output and the gate's fix
   objects. Every turn is committed.
5. **Stop.** The run ends in one stop from a closed list, with a cause from a second closed list.
   A stop on something the driver could not read or compare also says why, in `status` too: that text is
   shown, and nothing reads it.
   On `green` the iterations are squashed into one commit, in three steps. Once the last check passed, and the swap check after it, the
   driver makes the squash commit, with a random trailer so that no turn can know its id, and keeps it under a ref of
   the run's own. Then it looks at what git in the
   person's repository shows of that commit: it hashes every copy stored there of an object of the two trees,
   looks for replace refs on them and for refs with the commit's id for a name, and reads the squash's parents and its change once as a person's git does,
   by the branch's name. A difference from what the commits record, which an agent turn can plant beside an
   honest change, stops the run instead. Only then does the run's branch move to the squash, and back when another name in
   the repository moved with it, or when git does not say so in time: the run is then green and not squashed. The look writes
   nothing to the repository. `resume` and `clean` look the same way before they squash a run.

## Steps that run only when they are needed

The shortest run goes entry, build, gate, green: one agent session. Four more steps exist for the
cases that run does not cover. Test-first is on by default where the project can run tests, and so is
the swap check of the gate (**The gate**, below), which starts no agent. The other three do not run by default.

- **Test-first.** Before the build turn, a test turn writes the tests for the task and nothing
  else, from its own template, which asks for tests and lists no step. The driver runs the test
  command and must see at least one test fail, by an assertion or because the code does not exist
  yet. Then the build turn starts. The configuration sets `testFirst` to `auto`, `always` or
  `never`, read from the base commit. The test command is the first entry command after which a
  JUnit report the run names (`--junit`) is there; the driver decides from the counts the tests port
  reads from that report, never from the agent's words. `auto` is on when that command ran at least
  one test on the base, which the entry round passed. Otherwise it is off, and the summary says why
  (`testFirst: off, no test command`). `always` is on with any test command, and stops the run at
  entry without one. Each failure is red by an assertion, red because the code under test does not
  exist yet (a missing module, export or name), or not red: a test file that does not parse detects
  nothing. The tests port reads that from the error class the runner names for the failure, and
  from fixed markers in its message when the class says nothing ([LIMITS](./docs/LIMITS.md#the-driver-today)).
  If every test passes before the build, the run stops for a person with the cause
  `tests-do-not-detect-change`; with failures and none red, `tests-not-red`. A test turn that changes
  a file that is not a test, by the rules pharn-guard uses for tests (`src/test-files.ts`), stops for
  a person too (`non-test-change`). The agent may answer `{"untestable":true}`, valid against
  `schema/pharn-loop-reply.v1.json`, when the task has no behaviour to test: that turn is not
  committed, and the run goes on to the build turn. The tests are not pinned: the build turn may
  edit them. pharn-guard judges the run's commits against the base, where the test turn's files are
  new, so it cannot see a build turn that deletes, skips or loosens one of them; after a green check
  the driver runs the check once more against the test turn's commit, which changed test files only
  and so holds the base's configuration (a commit that holds another `.pharn/ci.yml` stops the test
  turn). In block mode, as every check of the loop, it fails on a block-level finding, such as a
  deleted or skipped test or one left with no assertion, and its red is the round's; with the strict
  policy off, a weaker matcher or fewer assertions only warn, and the summary lists the warning. The summary says `testFirst: red` with how many tests
  were red each way, and lists every test file changed after the test turn. A red test turn is
  reported under its own name, never as `swap: proof`: the swap check has one definition, in
  pharn-guard L3.5, where `proof` needs a failed assertion on the base. It costs one more agent
  session per task, and one more check per green round. This step was added by an owner decision of
  2026-12-11, before any measurement, as an exception to rule 6 of [AGENTS.md](./AGENTS.md#rules)
  and rule 2 of the [constitution](./CONSTITUTION.md); CORE-691 runs the benchmark with it on and off,
  and it stays the default only if the record shows it changes the result.

- **Questions on an unclear task.** The build turn may change no file and make its whole final
  message a JSON object of 1 to 5 questions, valid against `schema/pharn-loop-reply.v1.json`. The
  agent adapter reads and validates it; the driver decides from the validated questions and git
  alone, never from the message. Such a turn is not committed, and the run stops for a person with
  the cause `task-unclear`. `pharn-loop answer` keeps the answers in the run's state and runs the
  build turn again, as iteration 1, with the questions and the answers under the task in every
  later prompt. A run takes one round of questions. A clear task costs no extra session: the build
  prompt only says how to ask, to an agent whose reply the adapter reads, and not after the answers. Planned: an unattended run (the run's state says which are) does
  not ask; the agent states its assumptions, and they go into the pull request description (PL2.8).
- **A plan for a large task.** `pharn-loop plan "<task>"` splits a task into smaller ones and puts
  them in the queue. A person runs it. The driver only suggests it, after a run hits its iteration
  cap or its diff is too large. The plan is never written to the work tree.
- **Review.** A second agent reviews the diff in a fresh session when a signal from the diff fires.
  The configuration can set review to `signals`, `always` or `never`, and it is read from the base
  commit.

Each of the four stays only if the benchmark shows that it changes the result. For test-first that
also decides whether it stays on by default.

## Parts

| Part          | What it does                                                                        |
| ------------- | ----------------------------------------------------------------------------------- |
| Driver        | The state machine. Decides every step from exit codes, validated fields, git facts. |
| Agent adapter | Starts one headless agent session, with the model the run asks for, and returns its exit code, message, usage, transcript. Its agent port refuses an agent older than the version its limits need, or whose version it cannot read. |
| Gate          | Runs the project's commands, then pharn-guard, and after the last green check its swap check, which needs a test command that is one simple command. Returns green, red or error. |
| Run state     | One directory per run under the git directory. Never in the work tree. Sealed by its digest in the account's home. |
| Publisher     | Pushes a green branch and opens a draft pull request. Runs no model.                |

The driver core names no agent, no code host and no issue tracker. Each of them is behind an
interface, and a test checks the import boundary.

## Where things live

- **The run's work:** a worktree under `$XDG_STATE_HOME/pharn-loop/worktrees/` (or
  `~/.local/state/pharn-loop/worktrees/`) and a branch `pharn-loop/<slug>-<suffix>`, the suffix from the run id. The
  worktree holds every file of the base, whatever sparse checkout the developer's checkout has. The developer's checkout
  is not touched: `run` refuses, before it reads the task and makes anything, a state home that
  would put the worktree inside the checkout, any worktree `git worktree list` names (not a bare
  one) or the git directory, even where git ignores it. Every agent turn is one commit; on `green` the turns are squashed into one commit
  and kept under `refs/pharn-loop/runs/<id>/iterations` until `pharn-loop clean`, which keeps a run whose
  worktree holds the only copy of a submodule commit its branch records.
- **The run's state and log:** under `$(git rev-parse --git-common-dir)/pharn-loop/`. The seal of the state, the
  digest of the bytes pharn-loop wrote last, is in `~/.local/state/pharn-loop/seals/` of the account's home, which an
  agent's sandbox does not let it write: a state something else rewrote is refused, and nothing reads it. Beside it, from
  the first agent turn on, a run keeps the hooks and git settings it found, for the next `run`; the file goes only once
  nothing of the run runs and a whole comparison finds nothing, or a person took what they were shown. A second file holds where
  the run found the refs; it goes once a later run has taken that over, and `git-settings accept` writes it anew. `clean` leaves
  both.
- **The task text:** in the run's state. It is never committed. Nor are a person's answers to the
  run's questions, kept in the same state.
- **Configuration:** one file in the repository, `.pharn/loop.json`, read from the base commit and
  checked against the schema `schema/pharn-loop.v1.json`, which the package ships. Every value but
  `strictTestIntegrity` and `gateSandbox` also has a command-line form, and the command line wins. Its keys for the allowed and protected paths
  are accepted and not used yet.
- **What `init` installs:** the configuration `.pharn/loop.json`, written once and never replaced,
  with the values only a person knows marked `FILL IN: `, which `run` refuses; in a Node project, an
  exact pin of this version in `package.json`'s `devDependencies`; and one skill per chosen agent,
  from one body: `.claude/skills/pharn-loop/SKILL.md` for Claude Code, typed as `/pharn-loop <task>`,
  and `.agents/skills/pharn-loop/SKILL.md` for Codex CLI, typed as `$pharn-loop <task>`, with an
  `agents/openai.yaml` that keeps Codex from starting it on its own. The skill starts
  `pharn-loop run -` in the background with the task as standard input, and reads
  `pharn-loop status`. On a host nobody accepted, it asks the user first and records their yes with
  `pharn-loop host accept`. It holds no stage of the process. A hash in its frontmatter tells a file `init`
  wrote from one a person changed, which `init` keeps unless `--force`. It also keeps a skill or a
  pin that a newer version wrote, and a `.claude/commands/pharn-loop.md` that is `/pharn-loop`
  already. Planned: these files become
  protected paths, so a run that edits them stops for a person (PL5.4), and `init --ci` installs
  the CI workflow templates (CORE-708, PL4.4).

## Two ways to start a run

- From a terminal or a CI job: `pharn-loop run "<task>"`.
- From inside an agent: `/pharn-loop <task>`. The command hands the task to the same driver, which
  then starts its own headless agent sessions. The session you typed in does not run the loop.

## The gate cannot be edited by the run

- pharn-guard is always called with the base commit, so it reads its configuration from there.
- Test integrity runs in block mode: the loop's own call says `--test-integrity block`, which
  `.pharn/ci.yml` can only tighten. A block finding makes the check red, and its fix object goes to
  the next fix turn as data. On top of it the strict policy makes a weakened matcher and a mocked
  module under test block too. pharn-guard reads a policy only from a file in the repository, so the
  check port writes it into the worktree just before the check and removes it when the check ends:
  no agent turn, gate command or commit sees it. Only `strictTestIntegrity: false` in the loop's
  configuration at the base turns it off, and the summary says so.
- The loop reads its own configuration from the base commit too.
- A gate whose definition differs between the base and the work tree stops the run, after every step
  but the check and before any later command reads it: the package scripts a gate command runs,
  followed by name through the scripts they call to any depth, the `package.json` keys of the gate's
  tools, and the gate files, a default list of runners' and tools' settings plus the project's own
  (`gateFiles`), every program git holds in a `node_modules/.bin`, with the file a link there leads to, and the
  files the setup command reaches, followed by the words that name them to any depth, with those git ignores held
  against a record taken before the first agent turn, but for a new `.gitignore` that a build or fix turn leaves there,
  which the round's start removes. The repository's
  hooks, git settings and replace refs, which no commit holds, are held against a record too, taken once,
  just before the first agent turn. By then a turn of another run can have changed one, so what is there is first held against
  what other runs kept: on a difference the run starts no turn and waits, not stopped, for a `resume`. From
  then on a turn, a later setup command or a gate command that changes one,
  or names a file of the commit in `.git/info/exclude`, which a search or a linter then passes over,
  stops the run, and nothing in the repository is turned off or written. A turn is compared before
  the driver commits it, since the commit runs the filters they name, and one that changed them is
  not committed. A short list of settings that cannot change what a command does is left out, and so is a
  hook that a build or fix turn writes where git ignores it, which the round's start removes; every
  other counts. git's commit-graph file, a copy of each commit's tree and parents, is not compared, since `git gc` writes it too:
  the git of the setup and gate commands reads none. The refs are recorded at the same moment, since a gate command that checks only what changed compares with one: a ref
  that then holds part of the run's change stops the run too, once the turn is committed, and one that `git fetch` moved to other
  changes does not. Once the run has ended, the refs are compared once more: the next `run` asks about each that hides the change, and
  the summary names each branch and tag that moved. A run also keeps where it found each ref, and the next one, or one beside it,
  holds its own change against that too: a turn can move a ref and take its change back. When the
  setup command installs, the install scripts of every `package.json` are compared too, with the
  programs each links into `node_modules/.bin`: an install runs a workspace package's and a `file:`
  dependency's own. An
  agent turn or a gate command stops it for a person; the setup command or an entry command blocks
  it at entry. A file nothing lists is not compared ([LIMITS](./docs/LIMITS.md#the-driver-today)).
- A gate command may change only files git ignores, and may not move HEAD. After each entry or gate
  command, and the test command after the test turn, the driver compares the work tree with the tree
  the command started from, and HEAD with the commit the step before it left; any other change stops
  the run before a later command or the check reads it, so no agent turn commits it. A coverage or
  JUnit report the run names is compared like any other file: git must ignore it, and no commit may
  hold it, since the tests could load code from its path that the delivered commit does not hold. An
  entry command blocks the run at entry; any other stops it for a person. Just before each such
  command, and before it removes the reports, the driver also takes the stat of each file git does
  not ignore, and a file whose stat changed was written by the command, even with its bytes put
  back: a command cannot set a file's change time back. It takes the times of the directories that
  hold those files too, and one whose change time moved and is not its modification time, with a
  change in the directory above it, was moved away and back. Files git ignores are not compared: a
  round starts without any, and a command may read what an earlier one of its round wrote. Code
  substituted in memory, a filesystem with whole-second times, a process that a service outside the run starts, and HEAD
  moved and put back before the command exits are not seen
  ([LIMITS](./docs/LIMITS.md#the-driver-today)).
- What a step leaves running does not run beside the next one (`src/left-running.ts`). Each step starts with a mark that all
  it starts gets, and once it has ended the driver looks for the mark among all processes of the machine. What is shown to be
  the step's is ended. What may be the step's or a person's gets no signal: the run stops, by the stops there are, and the
  stop names each process. After an agent turn a resume goes on from the turn's commit once none of them runs. Each driver
  gives its steps a mark that no other driver gives, and says which on the command line of a process it keeps, so runs side
  by side tell theirs apart. A driver that cannot mark its steps, or cannot read the machine's
  processes, starts no run. What this does not see is in [LIMITS](./docs/LIMITS.md#the-driver-today).
- Each entry and gate command, the test command after the test turn, and the test command the swap check runs on the base code, runs in the gate's sandbox
  (`src/gate/sandbox.ts`): `sandbox-exec` on macOS, bubblewrap on Linux. It cannot rename, remove
  or mount anything over a directory that holds a file git does not ignore, the root of the worktree
  or a directory above it, so it cannot move one away and back with fixed code in its place, which a
  temporary file made in it after, or a move above the work tree, would hide from the directories'
  times, nor mount fixed code over one, which changes nothing in the work tree
  ([measured](./measurements/gate-directory-moves.md)). `run` probes the sandbox before it makes
  anything and refuses a run where it cannot start; the run's state keeps its program, which `resume`
  and `answer` probe again. Only `"gateSandbox": false` in the configuration at the base turns it off.
  The driver passes the gate port the stats it took before the command; the port starts the sandbox.
- After the last green check, the tests the run added or changed run against the base code: the swap
  check (`src/gate/swap.ts`). If all of them pass there, they do not detect the change, and the run stops
  for a person (`tests-do-not-detect-change`). The check is pharn-guard's (`pharn-guard test
  --swap-check`), the one definition of its four results, in the mode where the loop's own gate has run
  the tests on the head: the driver maps the result to a stop, judges no test, and the summary names it.
  It needs the test command, the entry command after which a JUnit report the run names was there,
  whatever `testFirst` says. The run keeps the reports as that command left them, at entry and after it passed
  in each later round, with their digests in the sealed state, and the port puts them back first: a script a
  later gate command runs can empty one. One kept at entry that cannot be kept again, such as a symbolic link
  in its place, stops the run `terminal (report-error)`; one that could not be kept at entry is read as it is.
  Without a test command, with one that is not one simple command, or when the run changed a
  file in Git LFS or git-crypt, it is off and the summary says so. pharn-guard reads the run through a git
  directory made for the step, and makes its base tree as a worktree of that one, beside the run's worktree:
  the repository holds no record of it.
  The test command runs there as the gate runs it, in the gate's sandbox and with the gate's environment.
  It runs the tests the run wrote after every judge has ended, so what it leaves in the run's work tree,
  HEAD, the hooks, the git settings and the refs are compared as after a gate command. It starts no agent,
  and costs one run of the changed tests. It runs after a red test turn too. It was added for a cheat the
  cheat fixture set held as a known gap: a new test that also passes on the base code.

## What a run leaves in the repository

A branch with the code change. A published run adds a draft pull request. Its description carries
the task, the gate result and the task contract (criteria, tests, allowed paths) as a block that
pharn-guard can read. No file is written for any of it.

## The gate tool

The gate is [pharn-guard](https://github.com/pharn-dev/pharn-guard). It is a separate project, it uses
no model, and it is called as a pinned command.
