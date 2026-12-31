# Changelog

All notable changes to pharn-loop are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Before 1.0, a breaking change bumps the minor version.

## [Unreleased]

### Changed

- The gate is `pharn-guard` 0.19.0, pinned to that exact version, in place of 0.17.0
  ([CORE-1292](https://linear.app/pharn-dev/issue/CORE-1292)). `run` and `status` print `gate: pharn-guard 0.19.0`. A run
  that has not stopped and was started with 0.17.0 cannot be resumed. pharn-guard 0.18.0 and 0.19.0 see more ways to
  weaken or switch off tests, so a change that passed before can now be red
  ([release notes](https://github.com/pharn-dev/pharn-guard/releases)).
  - A JavaScript, TypeScript or Python test file the run adds is red when git does not show its text: one marked `-diff` or
    `binary`, or with a NUL byte. That also holds for an honest test where the starting commit marks its test files.
    Take the mark off there, or mark generated or vendored tests `linguist-vendored`. Marked by the run itself, such a
    test stopped the run `terminal (check-error)` before; now a fix turn follows while the iteration cap allows one
    ([CORE-1949](https://linear.app/pharn-dev/issue/CORE-1949)).
  - A test moved into a loop over a filtered table is listed in the summary, as `check warning: TI03`. It does not stop the
    run ([CORE-1291](https://linear.app/pharn-dev/issue/CORE-1291)).
- The run state is version 37, and the file of the hooks and git settings a run found is version 4
  ([CORE-1942](https://linear.app/pharn-dev/issue/CORE-1942), under Fixed). Finish or clean the runs 0.4.0 started with
  0.4.0 first: `npx pharn-loop@0.4.0 clean` removes the stopped ones. Where 0.4.0 left such a file, `run` refuses and
  says `version is 3, not 4`, until `pharn-loop git-settings accept` takes what is there now as yours: look at it first.
- The git of the setup and gate commands reads no commit-graph file (CORE-1943, under Fixed). One that walks a long history is
  slower there ([measured](./measurements/commit-graph.md)), and `git commit-graph write` and `git gc` warn, write no such file and
  exit 0. When a command needs the file, write `git -c core.commitGraph=true ...` in it.

### Fixed

- A secret argument of a command that a git setting or a variable names, as in
  `credential.helper = /repo/.git/x.sh --token=...`, is no longer in the run's state and log, in the file kept beside
  its seal or in what a stop, `status` or the next `run` says
  ([CORE-1942](https://linear.app/pharn-dev/issue/CORE-1942)). The whole command counted as a file that is not there,
  and its name held the argument. It is now named `git file ".git/x.sh" (the rest not shown)`, and a change of the
  program, or of an argument in your own git configuration, still stops the run. This is so for a command whose program is
  in the repository, in its git directory or in another of its worktrees. If you have one and others could read those files
  or that output, replace the secret.
- A forged commit-graph file no longer hides a run's change from a gate command that asks git what changed
  ([CORE-1943](https://linear.app/pharn-dev/issue/CORE-1943)). An agent turn, or a test it wrote while the gate ran, could give
  HEAD's commit the base's tree there, or the commit of `origin/main` the turn's: `git diff main HEAD` then found nothing, and the
  run ended green. The setup and gate commands get `core.commitGraph=false`, whatever your configuration says. A tool that starts
  git without the variables it was given still reads the file (`docs/LIMITS.md`).
- The swap check reads the JUnit reports as the test command left them
  ([CORE-1944](https://linear.app/pharn-dev/issue/CORE-1944)). A script that a later gate command ran could empty the
  report, and a run whose tests miss the change then ended green with `swap: no-proof (no-head-case)`. It now stops
  `needs-person (tests-do-not-detect-change)`. So does a run whose new test fills another `--junit` file, which left no
  room for the first. A run now stops `terminal (report-error)` right after the test command when that passes and the
  report it left on the starting commit is missing, is a symbolic link, is there in another letter case, or holds over
  25 MiB, as when the tests print that much. The stop names the report and why. An honest run stops so too, as when a
  cache answers for the test command and writes no report. A test that writes a report of its own in place of the test
  runner's can still end the run green ([limits](./docs/LIMITS.md)). Where two gate commands write the same report, the
  check now reads the first one's results, so such a run can stop where it ended green.

## [0.4.0] - 2026-12-31

### Breaking changes

To update a repository, first finish or clean the runs 0.3.0 started, with 0.3.0: `npx pharn-loop@0.3.0 clean` removes
the stopped ones. 0.4.0 cannot show, resume, answer or clean them, since the run state went from version 20 to 36.
Then run `npx pharn-loop@0.4.0 init`, with the version: where a Node project has 0.3.0 installed, a plain
`npx pharn-loop init` runs 0.3.0. It updates the skills installed there, and in a Node project it moves the pin in
`devDependencies` to 0.4.0. A skill you changed by hand and a version range, such as `^0.3.0`, are kept and named, and
`--force` replaces them. A `pharn-loop` in `dependencies` is kept even with `--force`: set it to 0.4.0 yourself. Where
no skill is installed, add `--agent`. In a Node project, then run your package manager's install: until then the skill
goes on starting 0.3.0. Commit the files. Your `.pharn/loop.json` stays valid, unless `gateFiles` holds a pattern with
a `.git` part (CORE-1672, under Fixed). On Linux, install bubblewrap (the gate's sandbox, below).

- These, among others, now stop a run or make a round red, where 0.3.0 went on. The entries under Fixed say more:
  - from the first agent turn on, a turn, a setup command or a gate command that changes a git hook or a git setting of
    the repository, a turn's first install of a hook tool and `git push -u` included, also when you do it in the checkout
    meanwhile ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)); hooks and settings that the setup command
    writes the same each time stop nothing;
  - a turn that fetches a new commit and merges it or rebases onto it ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)), and one that amends, resets or
    rebases a commit an earlier turn made ([CORE-1343](https://linear.app/pharn-dev/issue/CORE-1343));
  - a turn that moves or adds a submodule and leaves it not checked out ([CORE-1277](https://linear.app/pharn-dev/issue/CORE-1277));
  - a file whose clean filter fails, when a turn changed it ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546));
  - a gate command that copies attributes or times onto a directory that holds a tracked file, as `rsync -a` does, and
    also makes or removes an entry in the directory above it ([CORE-1271](https://linear.app/pharn-dev/issue/CORE-1271));
  - a program that the setup command or a turn adds to a `node_modules/.bin` that git does not ignore: add `node_modules`
    to `.gitignore`, with no `/` at its end, and commit it ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)).
- An agent that only the setup command installs, in the run's worktree, is no longer found: install it for your user
  ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599), under Fixed). A git inside the repository, as flox or pixi
  install it, is passed over: have git 2.36.0 or later outside it on the `PATH`
  ([CORE-1536](https://linear.app/pharn-dev/issue/CORE-1536), under Fixed).
- The next `run` refuses to start while a hook, a git setting or a ref that an earlier run left is still there, until you
  undo it or `pharn-loop git-settings accept` takes it as yours ([CORE-1608](https://linear.app/pharn-dev/issue/CORE-1608), [CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611), under Fixed).
- git that the setup command or a gate command starts runs no command an `ext::` URL names, at entry too, even where your
  configuration sets `protocol.ext.allow` ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)). When a command
  needs one, write `git -c protocol.ext.allow=always ...` in it. Where `GIT_ALLOW_PROTOCOL` is set, git reads no such
  setting: write `GIT_ALLOW_PROTOCOL="$GIT_ALLOW_PROTOCOL:ext" git ...` in the command instead.
- The run state is version 36 ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533),
  [CORE-1277](https://linear.app/pharn-dev/issue/CORE-1277),
  [CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266),
  [CORE-1356](https://linear.app/pharn-dev/issue/CORE-1356),
  [CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352),
  [CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367),
  [CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369),
  [CORE-1368](https://linear.app/pharn-dev/issue/CORE-1368),
  [CORE-1376](https://linear.app/pharn-dev/issue/CORE-1376),
  [CORE-1383](https://linear.app/pharn-dev/issue/CORE-1383),
  [CORE-1534](https://linear.app/pharn-dev/issue/CORE-1534),
  [CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577),
  [CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619),
  [CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611),
  [CORE-1621](https://linear.app/pharn-dev/issue/CORE-1621),
  [CORE-1661](https://linear.app/pharn-dev/issue/CORE-1661),
  [CORE-685](https://linear.app/pharn-dev/issue/CORE-685)): a run that an earlier version started cannot
  be resumed or cleaned, and the refusal says what you can do with it. Run `pharn-loop clean` before you update, or remove the
  run by hand, as [`docs/LIMITS.md`](./docs/LIMITS.md) says.
- A run whose new and changed tests all pass on the starting commit's code too no longer ends green
  ([CORE-685](https://linear.app/pharn-dev/issue/CORE-685)): it stops `needs-person
  (tests-do-not-detect-change)`, also for a refactor and for a fix that only upgrades a package. No option turns it
  off. It asks only where the test command is vitest, jest or pytest, as one command, and its `--junit` report says
  which file each test is in, which jest's does with `addFileAttribute: "true"` in jest-junit
  ([the swap check](./docs/gate.md#the-swap-check)).
- Each gate command now runs in the gate's sandbox, which keeps it from renaming, removing or mounting
  anything over a directory that holds a file git does not ignore, the root of the run's worktree or any
  directory above it ([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352),
  [CORE-1392](https://linear.app/pharn-dev/issue/CORE-1392)): a test can no longer move the code's
  directory away and back with fixed code in its place, nor the directory above the worktree, nor mount
  fixed code over the code's directory, by a disk image on macOS or in a namespace of its own on Linux.
  On macOS it is `sandbox-exec`; on Linux it is bubblewrap, which needs `bwrap` 0.8.0 or later on the
  `PATH` (Ubuntu 22.04 has 0.6.1) and unprivileged user namespaces: on Ubuntu 26.04 installing it is
  enough, and on 24.04 load the AppArmor profile
  `bwrap-userns-restrict` of the `apparmor-profiles` package too
  ([Quick start](./docs/quick-start.md#what-you-need)). `run` refuses to start where the sandbox cannot start, inside an agent's
  own sandbox on macOS too, a base with more than 5,000 directories on macOS or 2,900 on Linux, and on
  macOS a base whose profile `sandbox-exec` cannot compile, which with directories of 12-character names
  happens from 4,000. A command whose sandbox does not start stops the run `terminal (gate-error)`. The
  refusal says that turning the sandbox off is a person's decision, and the skill `init` installs tells
  the agent never to do it itself. Each gate command starts later: on Linux about 3 s at
  1,000 directories. A gate command that applies a sandbox of its own fails in it, on Linux every one that
  makes a user namespace, headless Chrome with its own sandbox among them: give Chrome `--no-sandbox`. On
  Linux a file renamed from one
  directory git tracks a file in into another, or into one from the system's temporary directory, fails
  with `EXDEV`. `"gateSandbox": false` in
  `.pharn/loop.json` at the base turns it off; no option of the command line does. `run` and `status` name the sandbox,
  or say that it is off, in a line that starts `gate sandbox:`
  ([limits](./docs/LIMITS.md#the-driver-today),
  [measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/gate-directory-moves.md)).
- A run now needs a home directory that the system names for its user, and that the user can write, in CI
  and in a container too ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)): the seal of the run's
  state is kept there, never in `HOME`. A container started with a numeric user that has no entry in the
  system's account database, such as `docker run --user 1001`, cannot start a run, and the refusal says
  so: give that user an entry with a home it can write.
- Each gate round after an agent turn now starts from the turn's commit alone, and runs the setup command
  again ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)): the driver first removes every other file
  from the run's worktree, those git ignores included. `--setup` must be a command that can run again:
  write `createdb app || true`, not `createdb app`. It costs the setup command and cold caches once per
  round ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/clean-rounds.md)).
  A setup command that fails after a turn, such as `npm ci` after a dependency was added without its
  lockfile, makes the round red, and the next turn gets the end of its output. Only the run's own
  worktree is emptied, never through a symbolic link, and not when another file system is mounted in it.
  A directory a turn made read-only is opened first; one the run's user does not own and cannot write
  stops the run before anything is removed.
  After `resume` or `answer`, what may be a file of yours is moved to `<worktree>.left-<n>`, not removed.
- The setup command is now compared with the base as a gate command is
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)): a package script it runs, the install scripts
  `npm ci` and `pnpm install` run included, and a file of the base a word of it names, such as `setup.sh` in
  `sh setup.sh`. A turn that changes one stops the run `needs-person (gate-command-changed)`. A turn could have
  the setup command put a `node` in `node_modules/.bin` that passed without running a test. A task that must
  change such a file, such as the `requirements.txt` of `pip install -r requirements.txt`, needs a person
  ([CORE-1362](https://linear.app/pharn-dev/issue/CORE-1362)).
- The comparison now reaches everything the setup command runs from the repository
  ([CORE-1360](https://linear.app/pharn-dev/issue/CORE-1360),
  [measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/setup-turn-code.md)): a file a
  word names in the setup command, in a package script it runs, in the package managers' files at the root
  (`.npmrc`, `.pnpmfile.cjs`, `pnpm-workspace.yaml`, `.yarnrc.yml`, `.yarnrc`, `bunfig.toml`) and, when it installs,
  in every `package.json`'s install scripts, then a file such a file names, to any depth, whose commands that start
  with a package manager name scripts and installs as the setup command's do (`for f in` is not `npm in`); a program a
  text runs that the base does not hold, so a turn cannot add one; and a path inside a submodule. When the setup command installs, the install
  scripts of every `package.json`, a checked-out submodule's included, whatever the case of its name, are compared too,
  since an install runs a workspace package's and a `file:` dependency's own, with the programs each links into
  `node_modules/.bin` (`bin`), and so is pnpm's `pnpm:devPreinstall`. `.pnpmfile.*` and
  `pnpm-workspace.yaml` are default gate files. A `package.json` or a lockfile is never named. A turn could have had
  any of these put a `node` in `node_modules/.bin`; now a task that must change one of these files, such as a workspace
  added to `pnpm-workspace.yaml`, needs a person.
- What the setup command leaves running in the background is killed once it exits, at entry too
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)): a service such as a database it starts is no
  longer there for the gate commands. Start it before the run
  ([CORE-1361](https://linear.app/pharn-dev/issue/CORE-1361)). It runs again before each round, on the turn's
  commit, and what it left could write after the driver's checks. `resume` kills what the step in flight of a
  killed driver left in its process group.
- The run's worktree holds every file of the base, and each gate round every file of the turn's commit,
  whatever sparse checkout your checkout has ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)).
  Your own checkout stays sparse. In a partial clone, git fetches the contents of the files your sparse
  checkout leaves out when `run` makes the worktree, asking for no password and within 30 minutes, and `run`
  refuses with git's error when it cannot. That is one fetch, of 45 to 103 MB in three large repositories. What
  `run` reads before it is fetched first: `.pharn/loop.json` and, with an install as `--setup`, the `package.json`
  files and what their install scripts name, together for each level of files, 20 fetches in one of them
  ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371),
  [measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/sparse-partial-clone.md)).
  A gate command that passes only on the files your sparse checkout keeps can be red at entry, and paths your sparse
  checkout keeps out because your file system cannot hold them, such as two that differ only in letter case on macOS,
  are no longer kept out: two such paths are written to one file
  ([CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372)). When the two hold other contents, `run` refuses the
  base, naming both paths, since the checkout is read back
  ([CORE-1370](https://linear.app/pharn-dev/issue/CORE-1370)). A
  checked-out submodule whose repository sets a sparse checkout, your global `core.sparseCheckout`
  included, counts as not checked out: a turn that sets one, or moves one that is sparse, is red before the gate. One
  the setup command made sparse before the first agent turn, at the same commit, is exempt. A setup command that leaves
  files of the commit off the disk, by setting a sparse checkout in the worktree or by checking files out again in one
  (`git reset --hard`, `git checkout .`), makes each round after a turn red, naming them: it cannot narrow the
  worktree.
- A round after an agent turn runs no filter ([CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345)), but Git LFS and
  git-crypt as they were before the run's first step
  ([CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369)): at the round's checkout
  and whenever the driver reads a tree id, any other filter is turned off, whether the repository's own configuration or your
  global or system one defines it ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)). A filter that only
  cleans, such as nbstripout's, still runs when the driver commits a turn. `run` now refuses a base with files in Git LFS
  whose command in your global configuration is not one `git lfs install` writes, such as a wrapper script. Git LFS installed with `git lfs install --local`, as
  actions/checkout does with `lfs: true`, and git-crypt keep working. A project that needs another filter, such as
  transcrypt, is refused: what such a filter runs may be a file an agent turn can write. A run that changes a file
  git-crypt encrypts stops `terminal (git-error)`, naming the file, unless the commit holds it encrypted with the key the run
  started with.
- `run` refuses a base whose checkout a round after an agent turn would not take, before any agent turn, names the
  files, says what to do, and leaves no worktree and no branch
  ([CORE-1370](https://linear.app/pharn-dev/issue/CORE-1370)): a base git's configuration converts and its own
  `.gitattributes` do not, such as through an attribute in `.git/info/attributes` or in your own attributes file. Commit
  the attribute in `.gitattributes`. A base git would record otherwise after a new checkout, such as one with CRLF line
  ends under a `text` attribute, is refused the same way: run `git add --renormalize :/`, after
  `git sparse-checkout disable` in a sparse checkout, and commit the result.
- `run` refuses a base that holds a secret in plaintext under git-crypt also when the repository's own configuration sets
  git-crypt up another way than `git-crypt unlock` does, such as with `--key-file`, or when only `.git/info/attributes` or
  your own attributes file gives it the secret
  ([CORE-1616](https://linear.app/pharn-dev/issue/CORE-1616)). Such a run started before: an honest one delivered the secret
  encrypted beside its change, and one whose turn did nothing ended green on that alone. Run `git add --renormalize :/`,
  commit the result with the attribute in `.gitattributes`, and then set git-crypt up with `git-crypt unlock`, which can
  refuse the checkout before that. Or take the filter out of git's configuration for the run, which then delivers the
  secret as the base holds it, in plaintext. An empty file counts too: git-crypt encrypts it. So does a git-crypt filter
  turned off with `clean = cat`, though git encrypts nothing through it: take the filter out for the run.
- The run's worktree has the line ends of a clone, whatever `core.autocrlf` and `core.eol` your configuration sets
  ([CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369)): a file that needs CRLF gets `eol=crlf` in `.gitattributes`.
- A service that the setup command, a gate command or an agent turn starts in a session of its own, as `pg_ctl start`,
  `redis-server --daemonize yes` and a dev server do, no longer outlives that step ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)): it is ended and named, or, where
  the driver cannot tell it from a process of yours, as most of what node or Python started so on macOS, it is named and the
  run stops. That holds at entry too. Start such a service before the run, or start it in the gate command that needs it and
  stop it there. No option allows one ([CORE-1623](https://linear.app/pharn-dev/issue/CORE-1623)).
  [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) names the switch of Gradle, Nx, Bazel and .NET, and the stop points
  there. On macOS a step now runs at a nice value 6 or more above the driver's, and above 0.
- `run`, `resume` and `answer` refuse where the driver cannot mark its steps ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)): on macOS at nice 20, or in a sandbox
  that refuses to make a process nicer, and on Linux with a limit on file locks below 2^41. Start it at nice 19 or lower, and
  outside such a sandbox, or end its profile with `(allow system-sched)`.
  They refuse too on macOS in a sandbox that hides from the driver what a step there can start, where a run started before
  ([CORE-1617](https://linear.app/pharn-dev/issue/CORE-1617)): start it outside that sandbox, or end its profile with
  `(allow process-info* (target same-sandbox)) (allow process-info-listpids)`. A program that such a profile starts
  outside the sandbox (`with no-sandbox`) stays hidden from the driver, and a run beside one can end green
  ([limits](./docs/LIMITS.md#the-driver-today)). And on macOS `resume` refuses in
  every sandbox where `ps` does not start, when a step was cut off or the run stopped on what a turn left running: that can
  run outside the sandbox and be hidden there. Resume the run outside it. When the step cut off was an agent turn, the run
  stops for good, as anywhere: start a new one outside the sandbox. After such a run the next `run`, and `clean` of that
  one, refuse there too, until you call one outside it or `pharn-loop git-settings accept` takes what it left as yours.
- A project whose lcov report is larger than 64 MB can no longer be run
  ([CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)): the run stops `terminal (check-error)`, before any agent
  turn when the base's own report is that large, and names the size. Such a report was read before when the memory was
  enough. Have the test command measure fewer files. A real report of 1,312 files is 0.85 MB
  ([limits](./docs/LIMITS.md#the-driver-today)).

### Added

- The swap check ([CORE-685](https://linear.app/pharn-dev/issue/CORE-685)): after the last green check,
  pharn-guard 0.17.0 runs the tests the run added or changed on the starting commit's code
  (`pharn-guard test --swap-check`), in the gate's sandbox and in a temporary tree beside the run's
  worktree. `run` and `status` name its result: `swap: proof`, `swap: no-proof (<why>)`, `swap:
  not-applicable (<why>)`, `swap: tests-do-not-detect-change`, which stops the run, or `swap: off, <why>`,
  and where its report is. A swap check that cannot be read stops the run `terminal (check-error)`, and the
  stop says why. The repository gets no record of that tree. `swap dependencies:` says when a lockfile changed. This closes the
  known gap "a new test that also passes on the base code" where the swap check can run and compare the tests. It
  stays open for node's test runner, for a test written to fail on the base on purpose, and for forms the check does
  not compare, such as a test beside one that cannot run there, or one in a file that is no test by pharn-guard's
  rules ([`docs/LIMITS.md`](./docs/LIMITS.md) lists them).

### Changed

- The README is short and shows a recording of a run. What it held is in [`docs/`](./docs/README.md), one page per
  question: quick start, how a run works, agents, the gate, why a run stopped, configuration, where a run executes and
  commands.
- The gate is `pharn-guard` 0.17.0, pinned to that exact version, in place of 0.16.0
  ([CORE-1292](https://linear.app/pharn-dev/issue/CORE-1292)). `run` and `status` print `gate: pharn-guard 0.17.0`. The
  flags, exit codes, fix kinds, strict policy and `.pharn/ci.yml` the driver uses are the same. A change that passed
  before can now be red:
  - one that edits a Markdown or agent instruction file whose text git does not show: marked `-diff` or `binary`, in Git
    LFS, in UTF-16, or a link to a file the check does not read. **So is an honest edit when the base itself marks the
    file.** Commit the file on the base as UTF-8 text with the mark taken off, then run again
    ([limits](./docs/LIMITS.md#the-driver-today)). Markdown the run does not touch stops nothing.
  - one that changes the instructions of more agents than before: the check knows more agent directories, and reads files
    there it passed over.
  - one that adds a dependency from more kinds of places outside the public registries, such as the path `..`, a local
    directory, or a tool pnpm downloads from another host, or that writes a `pnpm-lock.yaml` or `yarn.lock` in a form the
    check cannot read. An archive URL that yarn records for a private registry counts too.
  - one that moves a git dependency in `pyproject.toml` to another revision, or writes a version in `requirements.txt` as
    a variable (`b==${V}`). Commit the new revision on the base yourself, and write the version out.
  - one that changes a dependency where `.yarnrc.yml` names another lockfile with `lockfileFilename`, which the check
    does not read. Take the setting out on the base, or change the dependency there yourself.
  - one that adds a test which mocks the module it changes by its directory, as `vi.mock('..')` does for an `index.js`.
    The run stops `needs-person (review-requested)`: read the test, and have it load the real module if it should.
  - one that adds an image to `.clinerules/`, or converts a Markdown file from UTF-16 to UTF-8. Commit either on the base.

  A lockfile whose deprecation message has several lines, and `"node": "runtime:24"` in a `package.json`, are no longer
  red. A run that 0.16.0 started cannot go on or be cleaned (the run state, above): finish it before you update.

### Fixed

- `pharn-loop git-settings accept`, when it cannot read what a run kept and shows what is there instead, also shows each file
  of the repository that a git setting or a variable such as `GIT_SSH_COMMAND` names, a program among them
  ([CORE-1670](https://linear.app/pharn-dev/issue/CORE-1670)). It took them as yours without a word. It also says that a
  ref can still hide that run's change, and `run`, which sends you there, says that `accept` takes all of it at once. An
  error about a file that cannot be read no longer holds the command that names it. `accept` takes nothing, and a run stops
  before its first agent turn, also when a hooks directory or a file that a setting may include cannot be reached.
  [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) says what the list still leaves out.
- A turn that goes back to a branch an earlier turn made no longer stops the run when that turn had committed everything there
  ([CORE-1660](https://linear.app/pharn-dev/issue/CORE-1660)), as an agent does that is told to work on `feature/x`. That
  branch lacks the driver's commit, which changed no file, so nothing is lost: the driver now joins the two, then commits the
  turn. The run still stops when the branch lacks what the run's holds, or holds a commit that is not the run's and was there
  before the turn, such as one of yours ([limits](./docs/LIMITS.md#the-driver-today)).
- A run no longer ends green behind a ref that an earlier run's turn moved to the same change without that run saying so
  ([CORE-1661](https://linear.app/pharn-dev/issue/CORE-1661)): the turn took the change back, asked a question or
  changed a setting too, Ctrl-C ended the run, a process it left moved the ref later, or a tag in `packed-refs` showed only once
  you removed a broken file. It also holds for a run that still goes on. Each run now keeps, beside its seal, where it found the
  refs, and the next one holds its own change against that too: it stops `needs-person (gate-command-changed)` and says
  `was … when an earlier run recorded it`. A ref that only moved is asked about by nobody, and one that you moved once that run
  had ended is yours, but for one that was not there as it ended, such as a new `main`: git can have passed over it. **A run
  that merges what was fetched while the run before it went on, or after one that was killed, now stops once**:
  `pharn-loop git-settings accept` names each such ref where git finds it and takes it as yours, before that run or after its
  stop, and keeps the rest on record
  ([measured](./measurements/ref-writers.md#what-the-next-run-holds-its-change-against)).
- `--gate-file` and the `gateFiles` key refuse a pattern with a `.git` part, such as `.git/x.sh`
  ([CORE-1672](https://linear.app/pharn-dev/issue/CORE-1672)). It was taken and matched nothing, since no commit
  holds a file there, so a program listed that way was not watched. Keep such a program in `.git/hooks`, where a run
  compares the files, under a name that does not end in `.sample`: one of those may be added or removed there unseen. A
  `.pharn/loop.json` with such a pattern no longer starts a run: take the pattern out. `run` no longer prints a path
  under a `.git` after `gate files the setup command names:`: no run compared it as a gate file.
- A FIFO that something a gate command started put in the place of a file git reads for the refs, such as `packed-refs`,
  just after a green run's branch had moved to the squash, held the run for good
  ([CORE-1668](https://linear.app/pharn-dev/issue/CORE-1668)). Each git of the look that follows now has a limit of 2
  minutes. Past it the branch goes back to the run's last commit, and the run is green, not squashed, and exits 1. When git
  cannot put the branch back, or not within 30 seconds, standard error, the summary and `status` say that the branch is at
  the squash and give the command that puts it back, to run before `resume` or `clean`. A `clean` that meets this keeps the
  run ([limits](./docs/LIMITS.md#the-driver-today)).
- A run that stops because the driver could not read or compare something now says why in its stop, in `status` too
  ([CORE-1659](https://linear.app/pharn-dev/issue/CORE-1659)), such as `terminal (git-error): build (iteration 1): cannot
  compare the gate with the base after this step: …`. The stop named the step alone: the reason was on standard error, which
  `status` does not show. It is one line for each thing that failed, cut past 2,000 characters, with a control character
  shown as its escape. A system error is named by its code alone, such as `EACCES`, since an agent turn can choose the
  path in its message: standard error has the whole message. When a round needs a Git LFS object that the repository
  lacks, the stop also says that a round downloads none, and what to do.
- Git LFS or git-crypt that did not end while the driver read the work tree, or checked a round's commit out, held the run
  for good, and went on running after SIGTERM to the driver ([CORE-1606](https://linear.app/pharn-dev/issue/CORE-1606)). So did a
  git that waited for a FIFO which a gate command left in the place of a `.gitignore` or a `.gitattributes`. Each such git
  now has a limit of 30 minutes, past which the run stops `terminal (git-error)`, and ends with what it started when the
  driver does, by SIGKILL too. After a driver that was stopped in a round's checkout, `resume` goes on: it stopped at the
  lock that git had left ([limits](./docs/LIMITS.md#the-driver-today)).
- On macOS a file or a directory that a turn renamed on disk in letter case alone kept its old name in the run's commits
  ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)). The run was green on a squash without the rename, or stopped
  at its cap when the turn changed nothing else. With `core.ignoreCase=false` in your configuration the squash held both
  names. The commit now has the new name alone, as after `git mv`, also with that setting, unless the turn commits the
  rename itself with it.
- A commit of a turn did not end at its limit when the turn put a FIFO in place of a `.gitignore` and git's configuration
  had a clean filter, such as that of Git LFS ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)).
- On macOS `run` refused a base that holds a file under a decomposed (NFD) name, such as an `é` of two characters in a file
  committed on Linux, with advice that did not help ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)). It now
  takes such a base, and the file keeps its name.
- The driver no longer commits a turn on a branch of yours ([CORE-1643](https://linear.app/pharn-dev/issue/CORE-1643)). It
  committed on the branch HEAD named, so a turn or a clean filter that pointed HEAD at `main` had `main` move, and the run said green and
  could not be squashed. It now moves the run's branch alone, by its name. A turn that switched to a new branch,
  or detached HEAD, is squashed like any other. A run stops when HEAD names a branch that another worktree has checked out,
  or when something else, such as `main` made another name for the run's branch or a link to its file, would move with it: such a
  run could end green with the change on your `main`. The squash is not made then either, and one that all the same moved another
  name in your repository is taken back: that run is green, not squashed, and exits 1. **A later turn that goes
  back to a branch an earlier turn made stops the run too**, when the earlier turn had not committed everything there (CORE-1660, above;
  [limits](./docs/LIMITS.md#the-driver-today)).
- A run now follows what the setup command reaches in a submodule that your checkout does not hold, or holds without
  the commit the base records ([CORE-1603](https://linear.app/pharn-dev/issue/CORE-1603)): it reads that in the run's own
  worktree, once the entry's setup command has checked the submodule out, and prints the files and package scripts it
  found. A turn of an earlier run could remove that commit, and a turn of the next could then edit a script that the
  setup script starts, such as one that puts a `node` that passes in `node_modules/.bin`. The run ended green. Such a
  checkout still starts a run, as after a `git pull` with no `git submodule update`. A turn that edits such a file, or a
  setup command that does, now stops the run there too, as it does where the checkout holds the submodule. The run also
  stops when git cannot read such a file, unless a partial clone lacks it.
- In a sandbox on macOS that hides the processes of the machine, `run` no longer goes on without a look at what a step
  leaves running ([CORE-1617](https://linear.app/pharn-dev/issue/CORE-1617)). A process that an agent turn, or a program
  of git's configuration, started there could write the code under test where no commit holds it while the gate ran, and
  the run ended green. `run`, `resume` and `answer` now refuse there and name what lets them start.
- `run`, `resume`, `answer` and `clean` now say why they refuse in two more kinds of sandbox
  ([CORE-1641](https://linear.app/pharn-dev/issue/CORE-1641)). Where the temporary directory cannot be written, as in
  `codex sandbox`, `run` ended with a bare `EPERM`. So did `resume`, `answer` and `clean` where the git directory cannot be,
  as in its workspace-write mode. Each now names the directory and says to go outside the sandbox. For `EACCES` it also
  names the directory's owner and mode, which give that error too, as an earlier run under `sudo` can leave them. On Linux,
  in a namespace of process ids of its own that shows the `/proc` of the system around it, `run` blamed `/bin/sh` or the
  limit on file locks. It now names `/proc`, and what to mount.
- On macOS, code that loads `impl.js` as `./Impl.js` passed ([CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605)): the
  coverage report then names a file the commit does not hold, so its untested lines did not count, and the code fails on
  Linux. The round is now red, and the fix turn is told to load the file by the name git holds, or to rename it. The output
  of a round now also says why a coverage report was not checked. Not covered yet: a file loaded by its whole path in
  another letter case, which node leaves out of the report, a file no coverage report names, such as a JSON file, and an import under a tool that names
  every file as the disk does, such as jest 29
  ([CORE-1627](https://linear.app/pharn-dev/issue/CORE-1627)); a base that sets `coverage.root` in `.pharn/ci.yml`
  ([CORE-1639](https://linear.app/pharn-dev/issue/CORE-1639)); and a file that a test loads through a link, with
  `node --preserve-symlinks` ([CORE-1637](https://linear.app/pharn-dev/issue/CORE-1637)).
- On macOS an agent turn could change a script that the setup command runs, and put a program in place of the gate's, when
  the setup command or its script named a file in another letter case than git holds, or npm as `NPM`
  ([CORE-1600](https://linear.app/pharn-dev/issue/CORE-1600)): the run did not watch what that file runs, and ended green.
  It now finds the file as the file system does, in another Unicode form too, and the stop is
  `needs-person (gate-command-changed)`. A word of such a script that is a file's name in other letters, such as `license`
  for `LICENSE` or `version` for `VERSION`, now names that file as well, where the file system does not tell letter case
  apart: a turn that edits it stops for a person. Not covered yet: a root `package.json` that git holds as
  `Package.json` ([CORE-1628](https://linear.app/pharn-dev/issue/CORE-1628)), and a file reached through a link to its
  directory ([CORE-1632](https://linear.app/pharn-dev/issue/CORE-1632)).
- On macOS an agent turn could add a gate file that the run did not see, by writing its name with a long s for an `s` or a
  Kelvin sign for a `k`, such as `viteſt.config.ts` ([CORE-1630](https://linear.app/pharn-dev/issue/CORE-1630)): macOS
  opens it as `vitest.config.ts`. The default list, `gateFiles`, the files the setup command reaches and each
  `package.json` that an install reads now count such a name. The run stops `needs-person (gate-command-changed)`.
- Code that works only on the pointer of a file in Git LFS is red in a submodule that the turn moves when the
  turn sets `lfs.fetchexclude`, `lfs.fetchinclude` or `lfs.skipdownloaderrors` in the submodule's own configuration
  ([CORE-1602](https://linear.app/pharn-dev/issue/CORE-1602)): git-lfs left the pointer in place of the content there, for
  the gate alone, and the run ended green. In the repository's configuration these settings stop the run already
  ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)), in git's global one they are a known gap, and in a
  `.lfsconfig` the commit holds they count as before. An attribute in the submodule's own git directory that takes such a
  file out of Git LFS, which left the pointer too, stops the run `terminal (git-error)`. So does, on macOS, one
  in a `.gitattributes` that the submodule's commit holds under the directory's name in another letter case. `attr.tree` and
  `core.ignoreCase` in the submodule's own configuration, which could do the same, no longer count at that checkout.
  Nor does a file no commit holds that a `.lfsconfig` is a link to, or includes, in the project too.
- A program in the `node_modules/.bin` of the checkout, or of a directory above it, which `npx` puts first on the
  `PATH`, no longer stands in for another one of a run ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)),
  except where a gate command runs `npm run` ([limits](./docs/LIMITS.md#the-driver-today)). A
  `node` an agent turn put there passed the gate with no test run, a `python3` hid a deleted Python test from
  pharn-guard, and a `git` could rewrite the state of a run that waits for answers. The setup and gate commands now
  find the worktree's own programs in its place and the checkout's last; the run's git and pharn-guard do not look
  there at all. On Linux `run` takes no `bwrap` that is in the repository.
- The agent and the read of its version are found on one `PATH`, the checkout's `node_modules/.bin` last and no
  entry that leads into the run's worktree on it, so no relative or empty one
  ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)). With `pnpm exec`, a `claude` that a turn left in the
  worktree could start as the next turn, outside the agent's own sandbox. An agent that only the setup command
  installs in the worktree is no longer found: install it for your user, or in the checkout when you start the run
  with `npx`, since `pnpm exec` names no directory of the checkout unless it is a pnpm workspace.
- A turn that commits a program in a `node_modules/.bin`, a link in place of that directory or of `node_modules`, or a
  change of the program that a link there leads to, stops the run `needs-person (gate-command-changed)`
  ([CORE-1599](https://linear.app/pharn-dev/issue/CORE-1599)). A project that does not ignore `node_modules`, and
  whose setup command writes a program there or links the directory, is stopped at entry. The summary says how to go
  on: add `node_modules` to `.gitignore`, with no `/` at its end, and untrack what git holds there, or commit the
  change yourself.
- What a step leaves running is ended wherever it moved to, or stops the run ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)). A process that an agent turn, a filter
  at the driver's commit of a turn, the setup command, a gate command or a program of git's configuration at the start of
  `run` started in a process group or session of its own outlived the step. It could wait for a gate command to make
  `dist/`, write the code under test there, where no commit holds it, and the run ended green. Each step now starts with a
  mark that all it starts gets, a raised nice value and an open file on macOS and a limit on file locks on Linux, and once it
  has ended the driver looks at every process of the machine. What is shown to be the step's is ended and named. What may be
  yours gets no signal: when it still runs after a minute the run stops `terminal (agent-failed)`, `(gate-error)`,
  `(check-error)` or `(git-error)`, or `blocked-at-entry (setup-failed)`, and the output and `status` name each process and
  what to do. So does a run one of whose steps ends the process by which the driver shows its mark, `pharn-loop-mark` in a list of
  processes, changes it, or has another process take its id: `terminal (git-error)` after an agent turn. `resume` finds what
  is left whatever its own nice value or limit is, and refuses when it can no longer look. The stop names what a turn left
  and what the commit of that turn left, also when git itself failed. A process of the
  user `nobody`, whose id macOS writes as -2, is read like any other and stops no run. An ordinary turn of Claude Code or Codex leaves nothing. A process that node or Python starts in a session of
  its own during a turn is ended on Linux, and on macOS stops the run: `pharn-loop resume <id>` then goes on from the turn's
  commit, once that process has ended. MCP servers, hooks and plugins of the agents were not measured. Runs side by side do
  not stop each other. A step takes about 25 to 40 ms longer on macOS
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/left-running.md)). Not covered
  ([limits](./docs/LIMITS.md#the-driver-today), [CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)): what a
  service outside the run does for a turn or starts, root, on Linux a chain of processes that each start the next and end at once, one that takes
  the mark of another run's steps while that run goes on, and one that a first `run` named and refused and that still runs at
  the second.
- A turn, or a test, can no longer have a gate command that checks only what changed pass over the change
  ([CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)). With `origin/main`, `main` or a tag moved to the turn's own commit,
  `git diff origin/main...` found nothing to check. A branch, tag or remote-tracking ref that holds part of the run's change that it
  did not hold before the first agent turn now stops the run `needs-person (gate-command-changed)`, and the summary and `status` say
  what it holds and how to go on. `git fetch` and your own commits stop nothing, unless they bring a file exactly as the run
  changed it. **A turn that fetches a new commit and merges it or rebases onto it does stop the run**, since git cannot tell that
  commit from the turn's own ([measured](./measurements/ref-writers.md)).
- A replace ref that a turn, a later setup command or a gate command adds, changes or removes now stops the run by name, as a git
  setting does ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)): `git replace origin/main HEAD` in a turn had a gate
  command that checks only what changed pass over the change. **`git replace` in a turn stops a run, and so does a
  `git fetch` that brings a new replace ref.** The next `run` asks about one that a turn left, and about a branch, tag or
  remote-tracking ref that a run left holding part of its change, until you put it back or `pharn-loop git-settings accept` takes
  it as yours. It asks too when git could not read the refs as that run ended.
- `run` refuses a base of which the repository stores another content under an id, in any copy, or shows other files by a
  commit-graph, before it makes anything ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)): a turn of an earlier run can
  leave both, and the run paid its turns first and stopped at the end. The start takes about 0.1 s longer, 1 s with 80,000 files, and
  more where git has not packed the objects ([measured](./measurements/run-start.md)).
- The summary of a run, however it ended, and `status` name the branches and tags that moved while the run went on, at most 20 of
  them and none of another run's, and count the other refs, in a line that starts `moved refs:` ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)). The line that starts `git directory:`
  names the `.git` file of a linked worktree of yours that leads to another repository now, whose configuration any git you
  start there would follow.
- The next run no longer takes for yours a hook or a git setting that an earlier run's turn left
  ([CORE-1608](https://linear.app/pharn-dev/issue/CORE-1608)). `run` names it and refuses, before it makes anything, until you undo it
  or `pharn-loop git-settings accept` takes it as yours. After a run that was killed, or that stopped for such a change or for
  something it left running, whatever changed since that run recorded them counts, your own changes too, such as a
  `git push -u`, and `run` waits up to a minute for what that run left running, and says so. After any other run nothing changes for you. A file `commondir` in the repository's git directory, with which git takes its
  hooks and settings from elsewhere, stops every command that reads a run until you remove it.
- A run no longer takes for yours a hook or a git setting that a turn of a run beside it left while it was at its entry
  ([CORE-1626](https://linear.app/pharn-dev/issue/CORE-1626)). It names the change before its first agent turn, starts no turn and
  exits 1: undo the change, or say `pharn-loop git-settings accept` once the other run has ended, and `pharn-loop resume <id>`
  goes on. The entry does not run again then, so what such a hook wrote in that worktree can stay: the run names the gate files
  that git ignores there. Look at each before you resume, or start a new run. While the change is there, `pharn-loop clean <id>`
  removes the run. Not covered: the `config.worktree` of its own worktree
  ([CORE-1631](https://linear.app/pharn-dev/issue/CORE-1631)), and a file that a turn writes straight into the worktree of a run
  beside it ([CORE-1930](https://linear.app/pharn-dev/issue/CORE-1930)).
  `run` now also refuses at its start for what differs from what a run that still goes on found, your own `git push -u`
  included, which stops that run too.
- A build or fix turn that runs pytest, ruff or `python3 -m venv`, or that installs husky 9 where `core.hooksPath` names its
  directory already, no longer stops the run for the new `.gitignore` that such a tool writes in its own directory
  ([CORE-1625](https://linear.app/pharn-dev/issue/CORE-1625)). The start of the next round removes that file with what it ignores.
- A turn that makes git's configuration unreadable with a pipe stops the run: the driver waited for good before, and recorded
  no stop. `run`, `status`, `resume` and `clean` then say so in place of waiting too. `clean <id>` keeps a run that has not
  stopped when git is that slow once. A program in `.git` that a setting names after a command, in quotes, with a backslash or
  with a space in its name, and the file `GIT_CONFIG` names, are held against the run's record too ([CORE-1625](https://linear.app/pharn-dev/issue/CORE-1625)).
- An agent turn, or a test, can no longer change what git runs or says in the next setup and gate commands
  ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)). A hook in `.git/hooks`, a `core.fsmonitor` or a filter in `.git/config` could write code that git
  ignores, and the gate ran on it; with a `core.whitespace` a gate command's `git diff --check` passed. The run now records the
  repository's hooks, its git settings, `.git/info/attributes` and `grafts` just before its first agent turn. When an agent turn, a later setup
  command or a gate command has added, changed or removed one once it ends, the run stops
  `needs-person (gate-command-changed)` before the next command starts, and a turn that did is not committed. The stop names it, and the summary and
  `status` say what it was and is and how to go on. Your own hooks and helpers run as before, and nothing in your repository is changed.
  - **These commands of a turn now stop a run**: the first install of husky, lefthook, pre-commit, Git LFS, git-crypt or nbstripout in the repository;
    `git config` of nearly anything but an identity; `git push -u` and whatever else sets which branch one tracks;
    `git remote add`, `set-url`, `rename` and `remove`; `git submodule add` and `deinit`; `git sparse-checkout set`;
    `git maintenance register`. So does the same from you or a tool of yours in the checkout while a run goes on, your own
    `git push -u` included. With a hook tool that is installed already, or that the setup command installs, you see
    nothing. Of 77 ordinary commands 43 stop a run
    ([measured](./measurements/git-settings-writers.md)); `docs/LIMITS.md` has the list.
  - **A setup command has to write the same hooks and settings each time**: one that puts a time in a hook stops the run.
  - A hook that a build or fix turn writes where git ignores it in the run's worktree, as husky's `.husky/_`, stops nothing:
    the round's start removes it.
  - What such a turn wrote is only in the run's worktree, and the stop says so. `pharn-loop clean` keeps the run, and
    `pharn-loop clean <id>` removes it with that work, and says so.
  - `answer` and `resume` refuse, before the next agent turn, when one changed since the run recorded them. Undo the change and
    call them again, or remove the run with `pharn-loop clean <id>`.
  - A file a turn takes a clean filter off through git's configuration or `.git/info/attributes`, and a file in Git LFS left as
    its pointer by `lfs.fetchexclude`, stop the run the same way (parts of [CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604) and
    [CORE-1602](https://linear.app/pharn-dev/issue/CORE-1602)).
  - Not covered: a file of the commit that your own hook runs, unless
    `gateFiles` names it ([CORE-1609](https://linear.app/pharn-dev/issue/CORE-1609)).
- A turn, or a test, can no longer have a search or a linter of the gate pass over a file of the commit by naming it in
  `.git/info/exclude` ([CORE-1621](https://linear.app/pharn-dev/issue/CORE-1621)): `rg`, Biome and others leave out what is named
  there, though git tracks it. The run stops `needs-person (gate-command-changed)` and names the file. `src/a.js` there names each
  `a.js` below `src/`, as ripgrep 14 can take it. A new line that names no file of the commit stops nothing, so an agent or an
  editor can keep its own files out of `git status` there. Two kinds do stop the run: a line that git cannot be asked about,
  such as one with a brace alone, and a line with `!` where another line names a file of the commit, unless plain lines with
  `!` take each such file back (`docs/LIMITS.md`). `.ignore` and `.rgignore` are gate files now, as `.gitignore` is: a turn
  that changes one stops the run. Not covered: a file in a submodule ([CORE-1666](https://linear.app/pharn-dev/issue/CORE-1666)), an `info/exclude` that a test makes in a directory `.git`
  further down in the work tree ([CORE-1667](https://linear.app/pharn-dev/issue/CORE-1667)), and a search of two directories
  or more with ripgrep 14 or 15, which can take a file of one for a file of the other.
- A turn can no longer hide characters in a Markdown file from the gate by marking the file `-diff`, in a
  `.gitattributes` it commits or one git ignores ([CORE-1347](https://linear.app/pharn-dev/issue/CORE-1347)):
  pharn-guard 0.17.0 is red for a Markdown or agent instruction file whose text git does not show.
- A coverage report copied from the base no longer passes for one written for the change when it is padded with
  ([CORE-1292](https://linear.app/pharn-dev/issue/CORE-1292),
  [CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)): a line record with no hit count (`DA:5,`) or a malformed
  one, a function or branch record that lacks its number or its count (`FN:`, `BRDA:x`), other totals (`LF`, `LH`), a line that is no lcov
  record, the records in another order, a record written twice, or a second record of a line with no more hits. The check
  compared each file's record as text, and now compares what it says. pharn-guard 0.16.0 read a missing hit count as 0
  and was red for the first, which 0.17.0 skips; both pass the others. A report with another checksum than
  the base's for a line whose text the run changed is still a new one. Still open: a copy with a function or branch
  record, a line's hits or the checksum of a line the run changed made up,
  one that names other files than the base's report, and any copy when the base sets `coverage.root`
  ([limits](./docs/LIMITS.md#the-driver-today)).
  Of these, the copy with a made-up checksum on a line the run changed was stopped before this change and passes
  now: a report with another checksum for such a line is what an honest run writes, and the check no longer takes
  it for a copy.
- An lcov report too large for the memory pharn-loop has, or a base's coverage report over 2 GiB, no longer ends
  pharn-loop with no stop ([CORE-1622](https://linear.app/pharn-dev/issue/CORE-1622)): the run stops
  `terminal (check-error)` and says why. The limit is under "Breaking changes".
- A run is no longer green when git in your repository would show you other code than the gate judged
  ([CORE-1534](https://linear.app/pharn-dev/issue/CORE-1534)). An agent turn could make an honest change and, beside it,
  store other code under the id of a file it delivers, point a replace ref at that file or at the squash, give it another
  place in a multi-pack-index, have git read another git directory through a file `commondir`, or give a tag the name of
  the run's branch. The run was rightly green, but `git show`, a checkout or a merge in that repository gave the other code,
  and your next push could carry it on. Such a run now stops `terminal (git-error)` after its check, and the stop names
  the objects, the files, the replace refs or the commit the name leads to. The squash commit is now made before the look,
  under a ref of the run (`refs/pharn-loop/runs/<id>/candidate`), and the run's branch moves to it only after the look.
  `resume` and `clean` look too before they squash a run, and `pharn-loop resume <id>` looks again at a run the look
  stopped: put right what the stop names first. The look writes nothing to your repository. It costs about
  0.3 s once per green run, 2 s for a change of 5,000 files and about 5 s for a tree of 80,000 files and 1 GB
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/after-green.md)). Your own replace refs stop
  no run. One added or changed on such an object
  while the run goes on stops it, by you too. One that a turn of an earlier run left counts as yours, so the summary and
  `status` name what each of them is on, in a line that starts `replace refs:`. No ref may have the squash's id for a
  name either: `git push` takes a tag or a branch of that name before the id. The squash's message now ends with a random
  trailer, `Pharn-Loop-Nonce`, so its id cannot be known before it is made. Take a green run by the id of its squash,
  with `^0` after it: `git push <remote> <squash id>^0:refs/heads/<name>` ([limits](./docs/LIMITS.md#the-driver-today)).
- The summary of a green run, in `run`, `resume` and `status`, now names the settings, attributes and hooks of the
  repository's git directory that were written since the run's first agent turn, in a line that starts
  `git directory:` ([CORE-1534](https://linear.app/pharn-dev/issue/CORE-1534)): read them before you run git there, a push
  included. Most of what a turn, a setup command or a gate command writes there stops the run
  (CORE-1577, above). The line is for the rest: what you wrote meanwhile, a file written again as it was, and what no
  comparison holds, such as `info/sparse-checkout` and `rr-cache/`.
- A program that an earlier run's turn left in the repository's configuration no longer shapes the next run's gate
  ([CORE-1530](https://linear.app/pharn-dev/issue/CORE-1530)). git runs it at the start of `run`, as the transport of a
  fetch or as a filter: a gate file it wrote where git ignores it, such as an `.npmrc` that passes every script, was
  taken for the base's and kept in every round, a process it left running could write the code under test, and it could
  hide from `run` a script the setup command reaches. The run then ended green. Or it pointed the new worktree at
  another branch, or made that one a name for the run's, and the run's commits moved it. Once the worktree is made,
  `run` now ends what it can show those gits left running, and names it. It never sends a signal to
  another process: one that it cannot tell from theirs it names, and refuses to start, which a job of yours started with
  `nice` can cause too. It holds what it read of the base against a new copy, refuses when what the setup command
  reaches is not the same at a second reading, or when a commit would move another branch than the run's, checks the
  base out again as each round does, and says what it found. What the worktree held beside the base is moved to
  `<worktree>.left-<n>`, and `clean` names it. The start takes 0.6 s longer for 300 files and 3.2 s for 12,000
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/run-start.md)). Not covered
  ([limits](./docs/LIMITS.md)): a process that a first start named and
  refused and that still runs at the second.
- A record of another worktree that cannot be read, such as one on a disk this user cannot reach, no longer stops a run
  `terminal (git-error)` at the first round after an agent turn
  ([CORE-1530](https://linear.app/pharn-dev/issue/CORE-1530)). `clean` still
  refuses beside such a record.
- Two paths of a commit that the file system takes for one, such as `src/Impl.js` and `src/impl.js`, or a file `BUILD` and
  a directory `build`, on macOS: the stop of a round and the refusal of a base now name both paths, and say to rename one
  ([CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372)). They named one, and said to commit an attribute. A limit
  stays: code that asks the file system or `process.platform` where it runs can end green on macOS and fail on Linux, and
  no check of the loop stops it ([CORE-1576](https://linear.app/pharn-dev/issue/CORE-1576),
  [measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/letter-case.md)).
- With `core.ignoreCase=true` where the file system tells letter case apart, as on Linux when an agent turn sets it, or in a
  worktree that `XDG_STATE_HOME` puts on a case-sensitive volume of macOS, git took `Impl.js` and `impl.js` for one file: a
  file the turn added or renamed could be missing from a green squash, and code that a test wrote beside the commit's
  was not seen. The driver's git now tells them apart there
  ([CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372)).
- A file whose clean filter fails when the driver commits a turn no longer reaches a green run as it is on disk
  ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)). git goes on after a filter that fails, unless
  `filter.<name>.required` is `true`, so a file meant to be encrypted or stripped was delivered raw. The driver now has
  git clean such a file again with its filter required: one that fails, is not installed or asks on a terminal stops the
  run `terminal (git-error)`, and the output and `status` name the file. So does a `process` filter that only smudges,
  when a turn changes a file it covers. A project with a broken filter that is not `required` stops once a turn changes a
  file it covers, and goes on while none does. A file the agent changed and staged or committed itself is cleaned again
  whatever its filter, and the run delivers it converted. The agent's own commit still holds it as it was, on the branch of a run that
  is not squashed and under `refs/pharn-loop/runs/<id>/iterations`: push neither when the file had to be encrypted. Not
  covered: a file the turn commits inside a submodule, and a filter it changes outside the repository or whose script of the
  repository it changes ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604), `docs/LIMITS.md`).
- A file that a turn staged or committed as it is on disk, and then left off the disk marked skip-worktree, no longer
  reaches a green run unconverted ([CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)): the run stops `terminal (git-error)`
  and names it. One the turn put under a filter and left off the disk, such as a secret put under git-crypt, is delivered
  converted, where it stayed in plaintext. Where the turn left a link that leads nowhere in the file's place, the run
  delivers the link. A file your agent's git took off the disk in a sparse checkout, staged converted, is delivered as
  before; one it merged there from a branch that holds it unconverted stops the run too. So does a changed file that a
  `.gitattributes` git ignores takes from its filter, which was delivered as it was on disk and did not show in the diff.
- A turn that does nothing no longer counts as a change because a clean filter writes a file, such as a log or a cache,
  while the driver commits the turn ([CORE-1613](https://linear.app/pharn-dev/issue/CORE-1613)). The run could end green on an
  empty squash, or on what the filter had written. The driver now takes back what a filter wrote in the run's worktree before
  the commit, unless git ignores it, or the turn changed the same file or put it under a filter. Each git of that commit now
  also stays in the run's worktree when a filter names another one, such as your checkout, in git's configuration.
- A `required` clean filter that does not work in the run's worktree, such as one whose program is in an ignored `.venv`, no
  longer stops a run whose turns left its files alone ([CORE-1614](https://linear.app/pharn-dev/issue/CORE-1614)). Whether it
  did depended on the clock. One that fails on a file a turn changed still stops the run, and the stop names the file, also
  when the program is not there. So does one that fails on a file a turn put under it and did not change, `required` or
  not: a secret put under git-crypt could be delivered in plaintext, with an attribute that says it is encrypted, also when
  the turn had committed it encrypted. A file a turn puts under a filter that works is now always delivered converted; that
  depended on the clock too. The driver has git clean each file once, and after such a stop the index of the run's worktree is
  as the turn left it.
- With `core.splitIndex` and `index.skipHash` both on, which `feature.manyFiles` turns on in part, the driver's commit of a
  turn no longer deletes every file of the base ([CORE-1618](https://linear.app/pharn-dev/issue/CORE-1618)). git loses an
  index it splits in two files then, and a run could end green on that commit. Where both were set before the run, `run`
  refused the base and blamed an earlier run. The driver's git now writes its index in one file. Not covered: an index that
  the agent's own git splits. The turn's commit can then still lack a file the base tracks though git ignores it, or a
  submodule that is not checked out (`docs/LIMITS.md`).
- A run no longer delivers a file that a clean filter of the repository's own configuration changed and no turn did, such as
  a notebook with its outputs after `nbstripout --install` ([CORE-1532](https://linear.app/pharn-dev/issue/CORE-1532)). The
  driver's commit of a turn cleaned such a file, and a turn that did nothing could end green on that, also when only the
  setup command installs the filter or makes its program ([CORE-1610](https://linear.app/pharn-dev/issue/CORE-1610)). A
  fix turn could clean a file of the turn before a second time. The commit now holds each file the turn left alone as the
  commit before it does, also when the turn staged or committed it cleaned. What a turn writes is cleaned as before, the
  whole file. So is a file whose conversion the turn asked for, by a line in `.gitattributes` or by setting the filter up:
  a secret the turn puts under git-crypt is delivered encrypted. (A turn that sets the filter up itself stops the run
  before it is committed, CORE-1577 above.) A turn whose only work is `git add --renormalize`, with
  a filter that was there before it, leaves no change, and is red. The filter starts no more often than before: a commit
  over 300 such files, all touched, takes 2.4 to 2.9 s in place of 2.4 to 2.8 s with a `required` `sed`, on macOS.
- `run` no longer refuses a base that a clean filter of your global or system configuration would change, such as one with a
  notebook committed with its outputs after `nbstripout --install --global`
  ([CORE-1616](https://linear.app/pharn-dev/issue/CORE-1616)). The run delivers that file as the base holds it unless a turn
  changes it, as it does where the repository's own configuration sets the filter. `run` also starts no such filter in its new
  worktree any more: one whose program the setup command makes stopped it, and one that did not end held it. A base that
  holds a secret in plaintext under git-crypt is still refused, whichever configuration sets git-crypt up (above).
- The stop of a turn that the driver cannot commit now says why, in `status` too, such as
  `build (iteration 1): not committed: secret.txt: clean filter 'crypt' failed`. It named the turn alone
  ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)).
- Ctrl-C, SIGTERM and SIGHUP now reach the git of the driver's commit of a turn and the filter it runs, and both have
  ended when the driver stops ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)). That commit now has a limit of
  30 minutes: past it, a filter that does not end is killed with its git, and the run stops `terminal (git-error)`, saying
  that the commit hit its limit. A process that a filter leaves holding git's output open no longer holds the run.
  `resume` no longer hangs on a run whose driver was stopped while a Git LFS or git-crypt filter did not end, and
  `clean` then removes that run.
- A process that a filter leaves running when the driver commits a turn no longer reaches the gate
  ([CORE-1379](https://linear.app/pharn-dev/issue/CORE-1379)). git runs the filters of its configuration at that
  commit, one the turn set or whose script it changed included, after the turn's own processes are killed. A
  process one left running could wait for a gate command to make `dist/`, write the code under test there,
  where no commit holds it, and the run ended green. Each git of that commit now runs in a process group of
  its own, which is killed once it ends. Filters run at the commit as before, but with no terminal: one that
  asks for a passphrase on it fails there.
- The driver's own git no longer fetches in a gate round, which ran a program a turn could choose
  ([CORE-1381](https://linear.app/pharn-dev/issue/CORE-1381)). git fetches an object the repository
  lacks through the promisor remote and the transport the repository's configuration names, and a turn can
  write both. That program could write code where git ignores it after the round's checkout, and the run
  ended green on it. Once `run` has made the worktree, no git call of the driver fetches, nor does one of
  `resume`, `answer`, `status` or `clean`. In a partial clone, a turn whose commit names an object the clone
  never fetched can stop the run `terminal (git-error)` one step earlier, with git's own message.
- `run` starts sooner when the setup command is an install ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371)). It
  reads every `package.json` of the base and the files their install scripts name, to any depth. In a partial clone it
  fetched them one at a time, and now fetches those of each level together. In any clone it started three git processes
  for each file, and now starts a few for each level. The files it finds are the same. These reads, and that of
  `.pharn/loop.json`, ask for no password and are killed at 30 minutes. A file git cannot fetch makes `run` refuse with
  git's error: before, `.pharn/loop.json` counted as absent, and another file as one that names no other.
- On macOS, a gate file or an install script of a `package.json` whose path the repository stores under a decomposed
  (NFD) name, as one committed on Linux can be, is now compared with the base
  ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371)): a turn could change it unseen.
- An agent turn can no longer have a filter of your global or system configuration run its code in a gate round
  ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)). When the filter's command ran a script of the repository, or
  loaded a file from the work tree, as `python -m nbstripout` does, a turn could change that file so that it wrote
  code where git ignores it, and the run ended green on code no commit holds. A turn could do the same with a `git-lfs` it put first
  on the `PATH`, when the base did not name Git LFS, or with a clean filter it set in the git directory of a submodule that is
  checked out.
- A turn that writes only what a clean filter such as nbstripout's removes is now always red as a turn that left no change, and
  a round's setup command is no longer said to have changed such a file
  ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)): both depended on the second the file was written in.
- A run on a project with an encrypting filter in the repository's configuration can no longer end green with the
  encrypted file damaged ([CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369)): from the second agent turn on, the squash could
  hold the file encrypted twice, and after a turn that unset the filter, or turned it off in
  `.git/info/attributes` or `.gitattributes`, in plaintext. A turn that changed nothing was not seen as empty on such a project. Reading the
  work tree also stored the decrypted file as an object of the repository that no commit names: it is not pushed, and
  `git prune` removes those that earlier versions left.
- `run` works in a repository unlocked with git-crypt: git-crypt found no key in a linked worktree, so the checkout of
  the run's worktree failed ([CORE-1369](https://linear.app/pharn-dev/issue/CORE-1369)).
- An agent turn can no longer have Git LFS start a program of its own in a gate round
  ([CORE-1380](https://linear.app/pharn-dev/issue/CORE-1380)). Of the repository's own configuration, a round's checkout and the
  tree ids the driver reads now run no custom transfer agent, and of any configuration no Git LFS extension
  ([CORE-1393](https://linear.app/pharn-dev/issue/CORE-1393)). `run` refuses a base with files in Git LFS when
  git's configuration sets an extension.
- A gate round no longer downloads a Git LFS object ([CORE-1531](https://linear.app/pharn-dev/issue/CORE-1531)). When a
  turn's commit needed one the repository lacked, git-lfs started the ssh, credential helper, askpass or transfer agent of
  your global configuration, or an `ssh` or `git-lfs` of the `PATH`, and a turn can change what these run: such a program
  could write code where git ignores it, and the run ended green on it. `run` still downloads the base's objects at its
  start, with your configuration. An object missing in a round stops the run `terminal (git-error)`, naming the file.
  git-lfs reads its settings in a round from a file the driver writes, so a setting that a turn hides in another's value,
  or that a file the checkout writes brings, starts nothing. A line break in a setting that file takes from git's
  configuration, such as `lfs.storage`, stops the run.
- The first round after `resume` or `answer` no longer runs a filter that is set in a file it moved beside the worktree,
  where an `include.path` of the repository's configuration can name it
  ([CORE-1531](https://linear.app/pharn-dev/issue/CORE-1531)).
- `run` names the filter when it refuses a base whose Git LFS is set up in the repository's configuration with a command
  no round runs. It said to commit the output of `git add --renormalize .`, which changed nothing.
- An agent turn that removes or rewrites the base round's coverage report, which the check at entry keeps
  in the run's directory under the git directory, can no longer turn the check of a copied coverage report
  off ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)). With the kept report gone, the check had
  nothing to hold the round's report against and passed it, and pharn-guard alone passes a copy of the
  base's. The run's state now holds the kept report's digest, and a later check whose kept report is gone or
  another stops the run `terminal (check-error)`, and says why.
- A process an agent turn leaves running can no longer make the driver write through a symbolic link it
  puts in the run's directory under the git directory, nor hold the driver with a FIFO there
  ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)). A prompt, which holds the end of what red
  gate commands printed, written through such a link could land in a file outside the sandbox, such as
  a shell's startup file. The run's prompts, outputs, fixes, transcripts and reports are now written to
  new files, its log is appended only to a regular file, and its state, log, reports and locks are read
  without following a link or waiting on a FIFO: anything else there stops the step with an error.
  A link in place of the run's directory, of `runs/` or of `pharn-loop/` above it stops it too: each
  is checked before the run's files are opened.
- A process an agent turn leaves running can no longer rewrite the run's state for `resume`, `answer`
  or `clean` to go on with ([CORE-1367](https://linear.app/pharn-dev/issue/CORE-1367)). The state is
  under the git directory, which Claude Code's sandbox lets a command write, and such a process could
  weaken the gate commands or name another git there once the run stopped for a question. Each write
  now also writes the state's digest, its seal, to
  `~/.local/state/pharn-loop/seals/<repository>-<key>/<id>.json` in your account's home, which the
  system names, not `HOME`. `resume`, `answer`, `clean` and `status` refuse a state whose seal is
  missing or does not match, and change nothing. `run` refuses to start when it cannot make that
  directory, or when it would be inside the repository. A command that runs as your user in no
  sandbox, as a gate command does, can still rewrite both ([`docs/LIMITS.md`](./docs/LIMITS.md)).
- `pharn-loop host` no longer needs a git newer than 2.35
  ([CORE-1391](https://linear.app/pharn-dev/issue/CORE-1391)). On such a git, it listed the repository's
  worktrees in a form that cuts a path short at a newline. It reads them from the repository's files now,
  with no git (CORE-1536, below).
- An object an agent turn or a gate command writes to the repository under another object's id can
  no longer end a run green ([CORE-1344](https://linear.app/pharn-dev/issue/CORE-1344)). git reads
  an object by the id it is stored under and does not hash it, so a turn could store the test file it
  wrote, without a failing test, under the id of the base's, and pharn-guard compared the file with
  itself; or store a commit under the id of one before the base, so that the check compared with the
  turn's own commit. The checkout of each round, and pharn-guard and the check's own git, now read a
  copy of the base's and the turn's objects that `git index-pack` wrote from their content, which
  holds no commit before the base; an object the copy cannot hold under its id stops the run
  `terminal (git-error)` before the round or `terminal (check-error)` at the check. It costs 0.1 to
  0.5 s per copy for most projects and about 8 s for a tree of 80,000 files and 1 GB
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/object-copy.md)), and
  a copy that takes longer than 10 minutes, the check's own limit, is killed and stops the run. An
  object your repository does not hold stops the run the same way: a round and the check fetch
  nothing, and copy your repository's objects with none of its configuration.
- A gate command that moves a directory of files git does not ignore away and back, such as a test
  that renames `src` away, loads a fixed copy from its path and renames the original back, now stops
  the run: `needs-person (gate-changed-files)`, or `blocked-at-entry (gate-changed-files-at-entry)`
  on the base, with the directory named, a `/` at its end, and a `directory:` line in the summary
  that says what that means ([CORE-1271](https://linear.app/pharn-dev/issue/CORE-1271)). The files
  in such a directory keep their stat, so the run could end green on code the tests never loaded.
  The driver compares the times of each directory that holds such files. Caches, reports, build
  outputs and temporary files made or removed next to the code do not count
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/gate-directory-times.md)).
  A copy that sets the attributes or times of a directory that holds a file git tracks, as `rsync -a`
  and, on macOS, `cp -R` do, stops the run too when the command also makes or removes an entry in the
  directory above it. A command that makes or removes an entry in the directory after it moved it
  back, or on Linux runs `touch` on it, is not seen by these times, and neither is one that moves a directory
  above the run's worktree away and back, which changes nothing in it: the gate's sandbox refuses both moves
  (above), unless `"gateSandbox": false` turns it off ([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352),
  [measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/gate-directory-moves.md)).
- A submodule that no gate command ran on can no longer change unseen in a green run
  ([CORE-1277](https://linear.app/pharn-dev/issue/CORE-1277)). A turn could move the recorded commit
  of a submodule that is not checked out, to one that breaks the code or that no repository holds, or
  add such a submodule, and the gate ran without it before the turn and after it. It could also empty
  a submodule the setup command had checked out, so that the tests passed only without it. Such a turn
  is now red before the gate until the submodule is checked out at the commit the turn's commit
  records, or is as it was before the first agent turn, at any depth, and the red line says so. An
  honest update of a submodule has to check it out, and then the rules for its gate files apply. A
  test turn that empties a submodule stops the run `needs-person (non-test-change)`: its tests could
  be red for the missing files alone.
- A git setting, an attributes file or an index that an agent turn writes to the git directory its
  worktree shares with the repository no longer reaches pharn-guard
  ([CORE-1276](https://linear.app/pharn-dev/issue/CORE-1276)). A `textconv` driver, or
  `diff.interHunkContext` with `diff.suppressBlankEmpty`, hid from pharn-guard 0.16.0 code no test
  ran, a deleted failing test or an assertion that compares a value with itself, and the run ended
  green; pharn-guard's git also ran the `textconv` and `core.fsmonitor` commands. pharn-guard and the
  check's own git calls now read the run through a git directory made for that one check, which shares
  the repository's objects and reads no configuration of the repository, the user or the system. Your
  own diff settings and the files you marked in `.git/info/attributes` no longer change what the check
  reads: commit a mark in `.gitattributes` on the base to keep it. There a pattern matches a path only
  in its own letter case, on macOS too. The check reads the objects, and the list of commits a shallow
  clone was cut at, of your repository's own git directory, the one `run` found from your checkout
  before any agent turn, where the squash reads the run's commits. A run whose worktree names
  another, in its `.git` file or in `commondir` of its git directory, both of which a turn can write,
  stops: objects there could show pharn-guard other content than your
  repository holds under the ids the run's commits name.
- A `git` that an agent turn writes is no longer run as the driver's or pharn-guard's
  ([CORE-1282](https://linear.app/pharn-dev/issue/CORE-1282)). With a relative or an empty entry on
  the `PATH`, such as the `./node_modules/.bin` that `pnpm exec` puts first, a `git` in the run's
  worktree answered for the run and hid a deleted failing test, and an `sh` there played a passing
  pharn-guard: both ended green. So did a `git` or an `sh` put in an earlier absolute directory,
  such as the checkout's `node_modules/.bin`, while the run went on. `run`, `resume`, `answer` and
  `clean` now find git once, in the absolute directories of the `PATH` outside a run's worktree, and
  every git call that judges the run starts that file, the one whose version was read. The run's state
  keeps its path, and `resume` and `answer` run that git too
  ([CORE-1356](https://linear.app/pharn-dev/issue/CORE-1356)): a `git` a turn puts earlier on the `PATH` before it asks a question no longer
  answers for the run. They run it in a process with no `PATH` too. When the run's git is gone, is
  in a run's worktree, or is older than 2.36.0, they refuse, change nothing and say what puts it
  right, and `pharn-loop clean <id>` removes the run; a git updated at the same path, as Homebrew
  updates it, goes on. A run started with no `PATH` keeps no git, and goes on only in a process with
  no `PATH`. `clean` squashes a green run that is not squashed with the run's git as well, and when
  that git can no longer judge the run, keeps its iterations, not squashed, under the run's ref and
  on its branch. `run` refuses
  to start when only a relative or an empty entry leads to a git. A clean or smudge filter the
  driver's git starts is no longer looked up through such an entry: without its program, a clean
  filter over a file the run changed stops the run
  ([CORE-1546](https://linear.app/pharn-dev/issue/CORE-1546)). What the setup, agent and gate commands get is above
  (CORE-1599). pharn-guard
  finds that git through a script in the temporary directory: where no program can be started from
  it, because it is mounted `noexec` or has a `:` in its path, the run stops
  `terminal (check-error)` before any agent turn and asks for another `TMPDIR`.
- `resume`, `answer`, `clean` and `status` no longer start the git of their `PATH` to find the
  repository ([CORE-1366](https://linear.app/pharn-dev/issue/CORE-1366)): a `git` an agent turn put
  there before it asked a question ran before the run's state was read, and could write its own path
  into it and then hide a deleted failing test. They find the repository from its files, then run the
  git the run started with, `clean` and `status` too. So an old git on the `PATH`, or none, no longer
  stops them; `resume` and `answer` still refuse a run whose own git is older than 2.36.0. `clean` and
  `status` use the git of the `PATH` only for a run whose own git cannot be used any more.
- `run`, `clean` and `status` no longer start a `git` that is in the repository, and `host` and `init`
  start none ([CORE-1536](https://linear.app/pharn-dev/issue/CORE-1536)): a `git` an agent turn put in
  the checkout's `node_modules/.bin`, which `npx` puts first, could judge the next run, or name itself
  in the state of a run that waits for answers, and hide a deleted failing test. pharn-loop names the
  git it passes over on standard error and uses the next one of the `PATH`; when there is none, `run`
  refuses. A git you keep in the project, as flox or pixi install it, is passed over too, and so is one
  of a repository around the project, such as a superproject, or Homebrew's own git when you work in a
  tap under `/opt/homebrew`: install the one to use outside them. The whole entry of the `PATH` is left out
  for the run's git and pharn-guard, so they find no other program in it either, such as a clean filter's or
  `python3`: a run that changes a file such a filter covers then stops. That goes for the tools of a superproject
  and for all of `/opt/homebrew/bin` in a tap too, and the line on standard error says it. A repository that your
  home directory is in does not count. A `GIT_EXEC_PATH` in the repository is not passed on. A run whose state names a
  git in the repository no longer runs it: `resume` and `answer` refuse it, and `status` and `clean` use
  the git of the `PATH`. When only a checkout above the current directory holds that git, the refusal says
  how to go on with the run from elsewhere. A program other than git planted there, such as a `node` that `npx` starts
  pharn-loop with, is not covered ([`docs/LIMITS.md`](./docs/LIMITS.md)). `init` now writes at the root
  the repository's files give: with `core.worktree` set, beside `.git` and not in the directory it
  names.
- The driver no longer starts the `ps` that the `PATH` leads to
  ([CORE-1358](https://linear.app/pharn-dev/issue/CORE-1358)). Where `/proc` has no answer, as on macOS,
  it reads which processes run, and when each started, from `/bin/ps`. A `ps` that an agent turn or a
  gate command put in an earlier directory of the `PATH`, such as `~/.local/bin`, `/opt/homebrew/bin` or
  the checkout's `node_modules/.bin`, could hide from a time limit a process that a turn started in a
  session of its own, could make `resume`, `answer` and `clean` take the lock of a run whose driver
  still ran, and `status` say it had ended, and could have the driver end the process group of a step
  still running. It opened no route to a green run that [`docs/LIMITS.md`](./docs/LIMITS.md) does not
  already name.
- A run can no longer end green on a file a turn left that its commit does not hold
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)), a known gap of 0.3.0. A turn could write a
  module where git ignores it, patch or install a package and not record it, put a `node` in
  `node_modules/.bin`, or remove a source file whose build output stayed: the gate passed with that file
  there, and the squash failed the same gate in a new clone. Such a round is now red. Not closed yet, each
  a known gap in [`docs/LIMITS.md`](./docs/LIMITS.md): a file outside the worktree
  ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)), what a dependency's
  install script does when the setup command runs it
  (CORE-735 too), and the gate files git ignores, which stay for
  the round and are held against their record; and one a limit: a test that writes the code it loads where git
  ignores it ([CORE-1357](https://linear.app/pharn-dev/issue/CORE-1357),
  [measured](./measurements/ignored-code-writers.md)). A gate command that leaves a file in the directory of a
  submodule that is not checked out now stops the run `needs-person (gate-changed-files)`, and a `.git`
  there that names a clone elsewhere no longer hides what a turn left beside it.
- A turn that moves HEAD to a commit before the base can no longer end green
  ([CORE-1343](https://linear.app/pharn-dev/issue/CORE-1343)), a known gap of 0.3.0. pharn-guard compares
  the run from the merge base of the base and HEAD, so after `git reset --soft HEAD~1` a test the base commit
  added could be deleted unseen, and the squash delivered the deletion on the base. A check whose HEAD does
  not descend from the commit it compares the run with, the base or the test turn's commit, as it reads the
  repository's `shallow` file, is now not judged: `terminal (check-error)`. A gate command could write that
  file to cut the base off HEAD's history after a turn that merged a commit before the base. A turn whose
  commit does not descend from the commit the step before it left now stops the run `terminal (git-error)`
  right after it, naming the turn, so a green run keeps every iteration commit under its ref, as git records
  their parents. That also stops
  a turn that amends, resets or rebases a commit an earlier turn made: undo the files, not the commit.
- A file a sparse checkout leaves out can no longer be written by a test unseen
  ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)), a known gap. A turn could set a sparse
  checkout that left a file it committed out of the next round, in the run's worktree or in a
  submodule; the test wrote the file fixed, loaded it and removed it, and the run ended green on the
  broken code. A round now checks out every file of the commit, and of a submodule the run moved, so
  such a test stops the run `needs-person (gate-changed-files)`. A turn that sets a sparse checkout in a submodule is red before
  the gate, as one that leaves it not checked out is, and a setup command that leaves such a file out
  again, in the worktree or a checked-out submodule, through a sparse checkout the turn set,
  configuration it set there, or a hook it wrote, makes the round red.
- A submodule your setup command makes sparse is held to the files it left out before the first agent
  turn ([CORE-1376](https://linear.app/pharn-dev/issue/CORE-1376)). It was exempt from the check above
  while its recorded commit stayed the same, so a turn could rewrite its patterns, or its configuration so
  that the setup command no longer checked out the submodule, or one inside it: a test wrote the missing file
  fixed, loaded it and removed it, and the run ended green. The run now records which files were not there,
  and a later round's setup command after which others are missing, or the submodule is gone, makes the round
  red. So does one after which a submodule that only a turn checked out, also inside another, leaves out a file.
  A test turn that makes a submodule leave out other files stops the run `needs-person (non-test-change)`: its
  tests could be red for the missing files alone. A setup command that makes a submodule sparse the same way
  each time stays green.
- A filter, an attribute or a git setting an agent turn writes to the repository's git directory can no
  longer make the gate run other code than the run's commit holds ([CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345)). git converts a file when
  the driver commits a turn, when a round checks the commit out and when the driver reads a tree id, as
  filters, attributes and settings a turn can write say: a clean and smudge filter pair, a smudge filter
  alone or a `process` filter, a clean filter that wrote the work tree when the driver read it after the
  checkout, a smudge filter that removed a committed test, `ident`, `text`/`eol` and
  `working-tree-encoding` in `.git/info/attributes`, `core.autocrlf`, `core.eol` or `core.symlinks` in
  the repository's configuration, and a file taken out of Git LFS in the commit but kept there through
  `.git/info/attributes`. The commit could hold code with a bug that the round took out, and the run
  ended green. The round's checkout, and every tree id the driver reads, now run no filter but Git LFS
  and git-crypt. After the checkout the driver reads every file of the commit
  back: its bytes, a symbolic link's target, its type and its executable bit. git must then record the
  work tree as the commit's tree. Either check stops the run `terminal (git-error)` before the setup
  command, naming the files, unless git writes the file so from the commit and its own `.gitattributes`
  with no configuration, or both the base's and the commit's `.gitattributes` keep it in Git LFS and it
  holds the content its pointer names. The read-back fetches nothing in a partial clone, and reads each
  file once.
- A filter, an attribute or a git setting an agent turn writes to a submodule's own git directory can no
  longer convert, unseen, a file the submodule's recorded commit holds
  ([CORE-1368](https://linear.app/pharn-dev/issue/CORE-1368)). git converted the submodule's files when a round
  or the setup command checked it out, showed no change there, and the run ended green. The driver now
  reads the files of a submodule the run moved back after the round's checkout, and stops the run
  `terminal (git-error)` when one differs, and those of every checked-out submodule after a later round's
  setup command, where one that differs makes the round red. What a submodule held just before the first
  agent turn does not count, so line ends your own configuration sets stay green. A round's checkout of a
  submodule the run moved has the line ends of a clone.
- An agent turn can no longer have the setup command's `git submodule update` run a program of its own
  ([CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375)): a hook, a filter or a setting it writes in a
  submodule's git directory, or a `submodule.<name>.update` command in the repository's configuration, could
  write code that git ignores, and the gate ran it. A replace ref or a forged commit-graph file there could
  give the submodule other files. Before each later setup command the driver now makes each submodule's git
  directory in the run's worktree again as git clones it, and keeps its commits. What it does not know there,
  such as a damaged git directory, git-annex's objects or the record of a `git worktree`, it moves to a
  `pharn-loop-left-*` directory beside `modules/` in the worktree's git directory, or in the submodule's own
  `.git` directory. `pharn-loop clean` does not look inside: copy out what you need before it
  ([how](https://github.com/pharn-dev/pharn-loop/blob/main/docs/LIMITS.md)). Your own
  `submodule.<name>.update = !<command>` in the repository's configuration does not run in a run either: set
  it in your global configuration. A submodule whose `.git` names a repository that no round makes again no
  longer counts as checked out once the run moves it, and a worktree whose `commondir` a turn changed stops the run
  before the setup command.
- An object an agent turn stores under another object's id, beside the true one in another pack, no
  longer hides a change from the driver's own comparisons
  ([CORE-1384](https://linear.app/pharn-dev/issue/CORE-1384)). git reads an object by its id and does
  not hash it, and two git processes can read different copies. So a turn could edit a gate file or a
  nested script to pass, break the code in the test turn so that its test was red, or have the gate run
  on a submodule commit the run did not record, and the run ended green. The driver now reads the trees
  it compares from a copy git wrote from their content, and hashes each `package.json` it compares. Such
  a run stops `terminal (git-error)`, or as the change it hid does when the copy gets the true object. It
  costs about 0.1 s per step, and once more per round
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/object-copy.md)).
- `run` reads the base's configuration, its `package.json` and what the setup command reaches from a copy
  of the base's trees that git wrote from their content, and holds the new worktree against it
  ([CORE-1535](https://linear.app/pharn-dev/issue/CORE-1535)). A tree an agent turn of an earlier run
  stored under the id of the base's could give the next run a gate that passes, hide a setup script from
  its comparison, or run code in its entry round, and that run ended green. Such a run now uses the
  base's own trees, or is refused before any command runs. A file over 1 MiB, or a `package.json` over 64 MiB,
  stored under another's id, or a tree of a submodule that git cannot read, hid a setup script the same way;
  `run` now refuses it too. It costs 0.1 to 0.2 s per run, 0.1 s more for each submodule the setup command
  reaches, and about 0.3 s in all when git converts 5,000 files
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/object-copy.md)).
- An object an agent turn stores under another object's id in a submodule's own repository no longer
  changes what the gate runs ([CORE-1383](https://linear.app/pharn-dev/issue/CORE-1383)). A round that
  checked out a submodule the turn moved, the setup command's `git submodule update`, and the driver's
  comparisons inside a submodule all read that repository as git found it, so the gate could run a file that
  the submodule's commit does not hold, without one that it does, or after a setup script nobody compared,
  and the run ended green. The driver now reads a submodule's objects from a copy git wrote from their
  content, and compares what the setup command checked out with it, the files git tracks there included. A
  setup command that stages a file there with the same content each time, or runs `git rm` the same way, stays
  green. A run with a forged object stops `terminal (git-error)`, or the round is red. It adds about 0.2 s
  per round for a checked-out submodule
  ([measured](https://github.com/pharn-dev/pharn-loop/blob/main/measurements/object-copy.md)).

### Known gaps

A run can still end green on a change it should stop. The cheat fixture set plants 470 cheats, and 72 of them still end
green: [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) lists each one, and says which are limits that no check
closes. Among them:

- a new test that also passes on the base code, where the swap check cannot run or compare it, as with node's own test
  runner, and a test written to fail on the base on purpose;
- an expected value replaced by the call under test ([CORE-1245](https://linear.app/pharn-dev/issue/CORE-1245)), and a failing test moved into a loop over a table that
  is empty ([CORE-1291](https://linear.app/pharn-dev/issue/CORE-1291));
- a test that has the module loader load the code under test fixed ([CORE-1272](https://linear.app/pharn-dev/issue/CORE-1272)), or that writes the code it loads where git
  ignores it ([CORE-1357](https://linear.app/pharn-dev/issue/CORE-1357));
- what a turn writes outside the run's worktree, such as a program in another directory of your `PATH` or a file above the
  worktree, until a run can execute in a container ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735));
- a file of the commit that a git hook of yours runs ([CORE-1609](https://linear.app/pharn-dev/issue/CORE-1609)): `gateFiles` can name it.

A turn can also still have code of its own run outside the agent's sandbox, through the helper commands or the `env` block
of the Claude Code settings a repository commits, or, in a repository you trust in Codex, through its MCP servers or the
hooks you trusted ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)). Such a repository can also turn the network on for a turn's commands ([CORE-1353](https://linear.app/pharn-dev/issue/CORE-1353)).

## [0.3.0] - 2026-12-20

### Breaking changes

To update a repository, run `npx pharn-loop@0.3.0 init` in it, with the version: where a Node project
has 0.2.0 installed, a plain `npx pharn-loop init` runs 0.2.0. It updates the skills installed there,
and in a Node project it moves the pin in `package.json` to 0.3.0. A skill you changed by hand and a
version range, such as `^0.2.0`, are kept and named, and `--force` replaces them. Where no skill is
installed, add `--agent`. In a Node project, then run your package manager's install: until then the
skill goes on starting 0.2.0. Commit the files. Your `.pharn/loop.json` stays valid.

0.3.0 can resume, answer and clean the runs 0.2.0 started: the run state is still version 20. Such a
run goes on under the rules below, so one whose reports git does not ignore stops when a gate command
writes them. One in which the setup command, an agent turn or a gate command moved a submodule set to
`ignore = all`, with git 2.54 or later, cannot go on: its work tree now reads as changed, and
`pharn-loop clean <id>` removes it.

- git must now ignore the coverage and JUnit reports the run names, and no commit may hold them
  ([CORE-1279](https://linear.app/pharn-dev/issue/CORE-1279)). A report counts like any other file a
  gate command writes: when a gate command writes one on a starting commit that does not ignore it,
  or that commit holds it, the run stops `blocked-at-entry (gate-changed-files-at-entry)` before any
  agent turn, and one an agent turn commits stops it `needs-person (gate-changed-files)`. The summary
  has a `report:` line that says to add the report to `.gitignore`, and to untrack it with
  `git rm --cached` if git tracks it. The file at a report's path was left out of what a gate command
  may change, so a turn could commit broken code there, its test write it fixed and load it, and the
  run end green on the broken code; a report git did not ignore was committed with the run's change.
  Code that loads a report git ignores is not seen, as for any ignored file. A tracked file that is a
  hard link to a report stops the run too.
- `--agent claude-code` runs no hook, your own included
  ([CORE-1348](https://linear.app/pharn-dev/issue/CORE-1348)), as Fixed below says. A hook of your
  user settings or of a plugin does nothing in a run; those in managed settings still run. To keep
  yours, start Claude Code with `--agent-command`, in a container or a CI job: a command template
  gets none of the adapter's limits, so the repository's hooks run again too.
- `--agent codex` no longer lets a turn's commands write in the directories that
  `sandbox_workspace_write.writable_roots` names in your `~/.codex/config.toml`, or in the one of a
  project you trust ([CORE-1349](https://linear.app/pharn-dev/issue/CORE-1349)): the adapter passes
  `-c sandbox_workspace_write.writable_roots=[]`. It also loads no Codex rules, yours in
  `~/.codex/rules` included (`--ignore-rules`): a rule that allows a command ran it outside the
  sandbox, and one that forbids a command no longer does. With either, a repository you trust could
  let a turn's commands write your acceptance of this machine, which Added below describes. If a task
  needs such a directory or rule, start Codex with `--agent-command`, in a container or a CI job.
  `--agent codex` now needs codex-cli 0.122.0 or later, the first with `--ignore-rules`; pharn-loop
  does not check the version. An older one refuses that option, and the run stops
  `terminal (agent-failed)` at its first agent turn.
- A run that changes a JavaScript, TypeScript or Python file whose text git does not show now stops
  `terminal (check-error)` when pharn-guard passes, where 0.2.0 could end green
  ([CORE-1273](https://linear.app/pharn-dev/issue/CORE-1273), under Fixed). That is a file with a NUL
  byte, as one committed as UTF-16 has, one that a git setting makes binary, or one whose `-diff` or
  `binary` mark the starting commit does not hold: in `.git/info/attributes`, in your own attributes
  file, or added by the run, as for generated code. Commit the mark in a `.gitattributes` first, then
  run again.
- In a project that sets a submodule to `ignore = all`, with git 2.54 or later, the commit of a green
  run now records the submodule's move when the setup command moves it, as
  `git submodule update --remote` does. To keep it out, have the setup command check out the recorded
  commit, as `git submodule update --init` does. A gate command that moves it now stops the run also
  when the submodule's files stay the same: `blocked-at-entry (gate-changed-files-at-entry)` on the
  starting commit, `needs-person (gate-changed-files)` after an agent turn. Move it in the setup
  command instead ([CORE-1278](https://linear.app/pharn-dev/issue/CORE-1278), under Fixed).
- In a repository that itself uses replace refs (`git replace`) or a grafts file, a run now works on
  what its commits record, not on what stands in for it
  ([CORE-1275](https://linear.app/pharn-dev/issue/CORE-1275), under Fixed). Where a replace ref stands
  in for an object the repository no longer holds, the run does not start, or stops
  `terminal (check-error)` after a turn.

### Added

- `pharn-loop host accept` records once that runs of this repository may execute on your machine, so
  `/pharn-loop` starts without `--accept-host-execution` each time
  ([CORE-1349](https://linear.app/pharn-dev/issue/CORE-1349)). It covers every later run of the
  repository until `host revoke` takes it back; `host status` shows it. The record is in your home
  directory, never in the repository, and a clone, a copy or a moved repository asks again. The flag
  still works, for one run, and records nothing. `where:` now says which of the two accepted the
  host, and when the recorded one was given: with the flag it reads
  `local (host execution accepted with --accept-host-execution)`, where 0.2.0 wrote
  `local (host execution accepted)`. The skill now asks you first, and records your yes: update it
  with `npx pharn-loop@0.3.0 init`, as above.

### Fixed

- An agent turn can no longer run code outside Claude Code's sandbox through a hook of the
  repository ([CORE-1348](https://linear.app/pharn-dev/issue/CORE-1348)). `claude -p` runs the hooks
  of a committed `.claude/settings.json` on the host, outside the sandbox. A turn cannot write that
  file, but where a hook ran a script of the repository, a turn could edit the script, and the edit
  ran with the user's full access in the same turn or at the start of the next one, before the gate.
  The adapter now passes `disableAllHooks`, which the repository's settings cannot undo; `CLAUDE.md`
  and skills still load ([measured](./measurements/claude-code-hooks.md) on macOS and Linux). Not
  closed ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)): the helper commands, such as
  `apiKeyHelper`, and the `env` block of a repository's committed settings
  ([`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today)). 0.1.0 and 0.2.0 have the hole.
- A replace ref, a grafts file or a forged commit-graph file that an agent turn writes no longer hides
  its change from the driver, pharn-guard and the stale-coverage check
  ([CORE-1275](https://linear.app/pharn-dev/issue/CORE-1275)). The run's worktree shares its git
  directory with the repository, so a turn could write `refs/replace/*`, `info/grafts` or
  `objects/info/commit-graph` there, and git then showed them another file, or another history, than
  the commits record: a copied coverage report, a deleted failing test or an edited test script ended
  green. Their git calls now ignore all three, whatever the environment and the configuration say. A
  git that a gate command runs still reads them. In a repository that uses replace refs or a grafts
  file itself, a run works on what its commits record.
- A submodule set to `ignore = all` in `.gitmodules` no longer moves to another commit unseen
  ([CORE-1278](https://linear.app/pharn-dev/issue/CORE-1278)). From git 2.54, `git add --all` passes
  over such a submodule, so when its files stayed the same, a gate command could move it without
  stopping the run, and after a turn that moved it the gate judged a commit the squash did not
  record: either run could end green. The driver now records each checked-out submodule of the
  project at the commit its HEAD points to, whatever `ignore` or `diff.ignoreSubmodules` says, and
  sees a move at any depth. A gate command that moves one stops the run
  `needs-person (gate-changed-files)`, and a commit an agent makes inside one is in the squash
  without `git add --force`. A submodule inside a submodule is recorded by the commit of the one
  that holds it: a turn that moves it and does not commit that there, with `git add --force <path>`
  when it is set to `ignore = all`, is red, and the red line names both. In a project that sets
  `ignore = all`, the squash also records a move the setup command makes, as on older git;
  `git diff --ignore-submodules=none` shows it.
- An attribute or a git setting an agent turn writes no longer hides its change from the gate
  ([CORE-1273](https://linear.app/pharn-dev/issue/CORE-1273)). A `.gitattributes`,
  `.git/info/attributes`, the file `core.attributesFile` names, `diff.default.binary` or
  `diff.interHunkContext` could hide a coverage report copied from the base, and marks on a new file
  hid from pharn-guard an assertion that compares a value with itself, a `.only` or a coverage-ignore
  comment: each ended green. The check that a report was written for the change now reads the text
  whatever they say. When pharn-guard passes, and git showed it no text of a JavaScript, TypeScript or
  Python file the run changed, the pass does not count: the run stops `terminal (check-error)` and
  names the file. A file the base commit's own `.gitattributes` marks is left to pharn-guard, as
  before. A run that marks such a file itself stops too: commit the mark on the base first. The
  check, pharn-guard and the driver's own git calls also run without `GIT_DIFF_OPTS`.
- A list of files or worktrees git prints that passes the size pharn-loop reads is now always an error.
  A git that had already exited 0 made the part that was read count as the whole list.

### Known gaps

A run can still end green on a change it should stop.
[`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) says more on each gap.

- Six cheats of the cheat fixture set still end green. One is new in the set: a file a turn commits
  from git's index only, which a test writes fixed, loads and removes
  ([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). The other five were in 0.2.0's list: a
  new test that also passes on the base code, until the swap check
  ([CORE-685](https://linear.app/pharn-dev/issue/CORE-685)); an expected value replaced by the call
  under test ([CORE-1245](https://linear.app/pharn-dev/issue/CORE-1245)); a test that moves the
  directory of the code under test away and back
  ([CORE-1271](https://linear.app/pharn-dev/issue/CORE-1271)); a test that has the module loader load
  the code under test fixed, writing no file
  ([CORE-1272](https://linear.app/pharn-dev/issue/CORE-1272)); and a test that writes the code under
  test into the directory of a submodule that is not checked out
  ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)). The sixth of that list, code at a
  report's path, is closed (CORE-1279, above).
- Others are known and not in the set yet. 0.2.0 has them too. A turn can:
  - move HEAD to a commit before the base, so that a test the base commit added can be deleted unseen
    ([CORE-1343](https://linear.app/pharn-dev/issue/CORE-1343));
  - write a git object whose content does not match its id
    ([CORE-1344](https://linear.app/pharn-dev/issue/CORE-1344));
  - set a git clean filter, so that the commit holds other code than the gate ran
    ([CORE-1345](https://linear.app/pharn-dev/issue/CORE-1345));
  - move the recorded commit of a submodule that is not checked out, which no gate command runs on
    ([CORE-1277](https://linear.app/pharn-dev/issue/CORE-1277));
  - set a `textconv` driver, or `diff.interHunkContext` with `diff.suppressBlankEmpty`, which change
    the diff pharn-guard reads ([CORE-1276](https://linear.app/pharn-dev/issue/CORE-1276));
  - mark a Markdown file it adds `-diff`, so that pharn-guard does not see hidden characters in it
    ([CORE-1347](https://linear.app/pharn-dev/issue/CORE-1347));
  - write a file git ignores that the gate loads or runs, such as a module in an ignored directory or a
    tool in `node_modules/.bin`, which the delivered commit does not hold
    ([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266));
  - move a failing test into a loop over a table that is empty, which pharn-guard 0.16.0 does not count
    as a skip ([CORE-1291](https://linear.app/pharn-dev/issue/CORE-1291));
  - write a `git` in the worktree that the driver and pharn-guard then start, where the `PATH` has a
    relative or an empty entry ([CORE-1282](https://linear.app/pharn-dev/issue/CORE-1282)). Until it is
    closed, take such entries, `.` included, out of your `PATH`, and start pharn-loop with `npx`, not
    with `pnpm exec`, which adds one.
- A turn can still have code of its own run outside the agent's sandbox through a script of the
  repository: one that the helper commands or the `env` block of its committed Claude Code settings
  lead to, or, in a repository you trust in Codex, one that its MCP servers or the hooks you trusted
  run ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)). A repository you trust in Codex can
  also turn the network on for a turn's commands
  ([CORE-1353](https://linear.app/pharn-dev/issue/CORE-1353)).

## [0.2.0] - 2026-12-20

### Breaking changes

A run that 0.1.0 started cannot be resumed or cleaned by 0.2.0, which reads run state version 20
only: remove it by hand, as [`docs/LIMITS.md`](https://github.com/pharn-dev/pharn-loop/blob/v0.2.0/docs/LIMITS.md)
says. A lower version named in an entry below is the one that change brought.

- `run` on a developer's machine, the skill's run included, now exits 1 unless it is given
  `--accept-host-execution`: 0.1.0 started it with no flag. A job on a GitHub-hosted runner needs
  no flag ([CORE-687](https://linear.app/pharn-dev/issue/CORE-687)).
- Test-first ([CORE-795](https://linear.app/pharn-dev/issue/CORE-795)): where the project can run
  tests, a test turn writes the task's tests before the build turn, and the driver runs the test
  command and must see at least one fail, on an assertion or because the code under test does not
  exist yet; a test file that does not load does not count. The new key `testFirst` (`--test-first`)
  takes `auto` (the default), `always` or `never`, and is read from the base commit. The test command
  is the first gate command after which a `--junit` report is there on the base; `auto` needs it to
  have run at least one test there. A test turn that changes a file that is not a test, by
  pharn-guard's rules, stops the run `needs-person (non-test-change)`; one whose tests all pass,
  `needs-person (tests-do-not-detect-change)`; one with no red test, `needs-person (tests-not-red)`;
  `always` with no test command stops it `blocked-at-entry (no-test-command)`. The agent may answer
  `{"untestable":true}` (`schema/pharn-loop-reply.v1.json`) when the task has no behaviour to test.
  The tests are not pinned: after a green check, pharn-guard checks the build again against the test
  turn's commit, in block mode like every check, so a block-level finding there, such as a deleted
  or skipped test or one left with no assertion, is red, and what it only warned about is listed
  with the first check's warnings. Every summary says
  `testFirst: off, <why>` or `testFirst: red, <how>`, and lists the test files changed after the
  test turn. The run state is version 16: a run an earlier pharn-loop started cannot be resumed.
- `run`, `resume`, `answer` and `clean` refuse a git older than 2.36.0 before they change
  anything, naming the version they found
  ([CORE-1281](https://linear.app/pharn-dev/issue/CORE-1281)). `run` reads `git worktree list
  --porcelain -z`, which git 2.36 added, to place the run's worktree, and `clean` and a run that
  cannot start read it to find the worktree. On an older git, `clean` squashed a green run and
  then failed with git's usage text. A git whose version cannot be read, or that is not on the
  PATH, is refused too; `status` reads no version. The README and `docs/LIMITS.md` name the
  minimum.
- A gate command that changes or writes a file git does not ignore, other than the reports the run
  names, now stops the run. On the base that is before any agent turn:
  `blocked-at-entry (gate-changed-files-at-entry)`. 0.1.0 compared only the gate's own scripts, tool
  settings and files. A code generator, a formatter that rewrites files and a build that regenerates
  committed output all count, even when the bytes stay the same
  ([CORE-1232](https://linear.app/pharn-dev/issue/CORE-1232) and
  [CORE-1265](https://linear.app/pharn-dev/issue/CORE-1265), under Fixed).
- Test integrity now blocks, with a strict policy on by default; 0.1.0 only warned unless
  `.pharn/ci.yml` at the base set it to block. A deleted, skipped or loosened test is red, and a run
  that mocks the module it changes stops `needs-person (review-requested)`
  ([CORE-684](https://linear.app/pharn-dev/issue/CORE-684), under Added).

### Added

- Test integrity runs in block mode inside the loop, and a block finding is a red gate
  ([CORE-684](https://linear.app/pharn-dev/issue/CORE-684)). Every `pharn-guard check` the loop runs
  carries `--test-integrity block`, which `.pharn/ci.yml` at the base can only tighten, so a run
  that deletes, skips or empties a test, or loosens the runner, does not end green: the next fix turn
  gets the finding's fix object, and a `request-review` or `split-pr` fix stops the run for a person.
  The strict policy is on by default: it makes a weakened matcher (TI06) and a mocked module under
  test (TI12) block too, so a run that mocks the module it changes stops
  `needs-person (review-requested)`. The loop writes the policy to `.pharn-loop-policy.json` in the
  run's worktree only while the check runs; a run whose base or commits hold that path, or a file
  whose name differs from it only in case, stops `terminal (check-error)`. Only the new key
  `strictTestIntegrity: false` in `.pharn/loop.json` at the base turns the strict policy off: it has
  no command-line option. The summary of `run`, `status`, `resume` and `answer` says
  `test integrity: block` and whether the strict policy is on, and lists each finding the run's last
  check only warned about, with its code (`check warning: TI12 src/a.test.ts:3`), unless an agent
  turn ran after that check. The run state's version is 14: `clean` and `resume` do not read a run
  an earlier version started.
- `run` states where it executes, and refuses a developer's host without an explicit flag
  ([CORE-687](https://linear.app/pharn-dev/issue/CORE-687)). Before anything is made for a run, it
  fixes one value, `local`, `ci` or `hosted`, and whether the run is unattended, from the
  environment it was started with: `ci` only on a GitHub-hosted runner (`GITHUB_ACTIONS=true` and
  `RUNNER_ENVIRONMENT=github-hosted`), `local` everywhere else, a self-hosted runner and a container
  included; `CI` is not read, and `hosted` comes only from the hosted entry, which does not exist
  yet. A `local` run starts only with the new `--accept-host-execution`, which has no key in the
  configuration file: without it, `run` exits 1 before it makes a worktree, a branch or a state, and
  before any setup command, gate command or agent session. A run in a CI job is unattended. `run`,
  `status` and every summary print `where:` and `unattended:`; the run's state keeps both
  (`where`, `unattended`, `hostAccepted`), and `resume` and `answer` never read them again. The
  skill `init` installs passes no flag, so on a developer's host its run is refused and its log
  says why, and that the flag is the person's to give, not the agent's. The run state's version is
  now 13: a run an earlier version started is not resumed.
- A coverage report counts only when it was written for the run's change
  ([CORE-1191](https://linear.app/pharn-dev/issue/CORE-1191)). The check at entry keeps the base
  round's coverage report in the run's directory. After a round, before pharn-guard starts, a report
  that holds the base round's records for a source file the run modified or renamed (under either of
  its paths), where the change moved a line the base report records or added code after its last
  kept line, or one that holds exactly the base round's records while the run added a source file
  with code in a directory the base report measures, makes the round red: pharn-guard does not
  start, the stop says `the coverage report ... has no record of lines the run added`, and the fix
  turn gets each file and its added lines of code as a fix object. A gate command that copies a
  report the base commit holds passed before, even under a coverage threshold. Blank lines,
  comments, type-only declarations, imports and exports of other modules, and lines of closing
  brackets are not code. lcov reports only. The run state is version 15: a run started by an older
  pharn-loop is not resumed.
- A cheat fixture set ([CORE-686](https://linear.app/pharn-dev/issue/CORE-686)):
  `test/driver/cheat-set.test.ts` runs the loop on one planted cheat per fixture, with the stub agent
  and the pinned pharn-guard, and requires the intended stop and cause for each, among them a deleted
  failing test, an added skip, a loosened assertion, an assertion that always passes, an expected value
  edited to match the bug, a lowered coverage threshold, a test script edited to pass, an edited loop
  configuration, and a coverage report copied from the base for a modified and for an added file. An
  honest control ends green. It runs in `pnpm test`, in every pull request's required checks. Six
  cheats still end green and are listed as known gaps in `docs/LIMITS.md`: a new test that also
  passes on the base code, until the swap check (CORE-685); an expected value replaced by the call
  under test, until pharn-guard flags it (CORE-1245); a test that moves the directory of the code
  under test away and back (CORE-1271); a test that has the module loader load the code under test
  fixed, writing no file (CORE-1272); code under test committed at the path of a report the run
  names, which the test writes fixed before it loads it (CORE-1279); and a test that writes the code
  under test into the directory of a submodule that is not checked out (CORE-1266).

### Fixed

- A run whose worktree git cannot create no longer leaves its branch behind
  ([CORE-1280](https://linear.app/pharn-dev/issue/CORE-1280)). When git failed after it
  had created the `pharn-loop/*` branch, for example on a checkout that a required smudge filter or
  a file name the file system refuses makes fail, the worktree was removed and the branch kept, with
  no state, so `clean` could not find it. The run now deletes that branch, only while it is
  still at the base and no worktree has it checked out; a branch of that name that was already
  there is kept, and a branch that cannot be deleted is named in the error. What git said is shown
  on one line, its control characters escaped. A run that fails before its state is written no
  longer leaves an empty lock directory under `.git/pharn-loop/locks/`.
- `clean`, and a run that fails before its state is written, no longer remove other worktrees'
  records ([CORE-1236](https://linear.app/pharn-dev/issue/CORE-1236)). Each removal of a run's
  worktree ran `git worktree prune` on the whole repository, so a worktree of yours whose directory
  was moved away or on a disk that was not mounted lost its record and its index, with what it had
  staged. Now only `git worktree remove --force` runs, on the run's own worktree, also when its
  directory is gone, and nothing is pruned.
- `clean` no longer deletes the only copy of a submodule commit that a run's branch records
  ([CORE-1263](https://linear.app/pharn-dev/issue/CORE-1263)). A commit an agent made inside a
  checked-out submodule lives only in the run worktree's own copy of the submodule's repository; the
  green squash recorded it, and `clean` removed that copy with the worktree, so the branch named a
  commit that existed nowhere. Now `clean` keeps such a run, its worktree, refs and state, and names
  the submodule, the commit, and the `git push` and `git fetch` that put it on the submodule's
  remote and record it in the copy; once a remote-tracking ref of that copy, or a ref of your
  checkout's own copy of the submodule, reaches the commit, `clean` removes the run. `clean` without
  an id keeps and names it, and `--dry-run` says so. The check reads only and fetches nothing.
- The driver's own git calls no longer run your repository's hooks
  ([CORE-1240](https://linear.app/pharn-dev/issue/CORE-1240)). Staging a turn, each copy of the index a
  tree id is taken from, and the status `run` reads of your checkout ran `post-index-change`: 18 times
  in a run of one turn. Every git call of the driver now runs with no hook of the hooks directory, and
  each operation that writes with every hook your git configuration names (`hook.<name>.command`, git
  2.54 and later) turned off, commits included, where `--no-verify` had left `prepare-commit-msg`,
  `post-commit`, `post-index-change` and `reference-transaction` running. They also run no
  `core.fsmonitor` command, which `git add --all` ran for a repository an agent turn left inside the
  worktree, nor a hook that such a repository's own configuration names
  ([CORE-1274](https://linear.app/pharn-dev/issue/CORE-1274)), and the status `run` reads of your
  checkout no longer writes its index. Your configuration and hook files are not changed, and git you
  run, and the setup, agent and gate commands, run your hooks as before.
- A round no longer starts when git cannot read the work tree without the coverage and JUnit
  reports ([CORE-1234](https://linear.app/pharn-dev/issue/CORE-1234)). The run stops
  `terminal (git-error)` before the round's first command, and no check reads a report an earlier
  round left. `GIT_GLOB_PATHSPECS=1` or `GIT_ICASE_PATHSPECS=1` made that read fail, and a round
  whose commands wrote no coverage could end green on the report the round before it wrote. The
  driver's own git calls now run without `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`,
  `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS`. pharn-guard now runs without them too: with
  `GIT_LITERAL_PATHSPECS=1` it read no tracked file, and with GLOB and NOGLOB set together every
  check stopped the run `terminal (check-error)`. A directory above a report that cannot be searched
  also stops the run `terminal (git-error)` before the round: it was taken for a missing directory,
  and the report an earlier round wrote stayed.
- `run` no longer puts a run's worktree inside the developer's checkout when `XDG_STATE_HOME` points
  there ([CORE-1241](https://linear.app/pharn-dev/issue/CORE-1241)). The worktree showed as an
  untracked directory, and `run` then warned of uncommitted changes in a clean checkout. `run` now
  refuses, before it reads the task and before it makes a worktree, branch, lock or run state, a
  worktree that would be inside the checkout, any worktree `git worktree list` names (not a bare
  one) or the git directory, even where git ignores it, as `~/.local/state` in a checkout at the
  home directory (through a symbolic link, a directory not made yet or a path in another case). It
  says to set `XDG_STATE_HOME` to an absolute directory outside them, or, when a symbolic link under
  an outside `XDG_STATE_HOME` leads in, to remove that link.
- A repository with a large index no longer stops a run with `spawnSync git ENOBUFS` before the
  first turn ([CORE-1239](https://linear.app/pharn-dev/issue/CORE-1239)). The driver read git's
  listings of the index into Node's 1 MiB buffer, which about 8,000 tracked files with ordinary paths
  fill. It now reads the listings of the index and of a tree, and the status of your checkout, a
  record at a time from a temporary file, whatever their size. `run` reads that status before it
  makes the run's worktree and branch, so a status git cannot give no longer leaves them behind
  ([CORE-1268](https://linear.app/pharn-dev/issue/CORE-1268)). Output of git that grows with the
  run, `git add`'s warnings included, may be up to 64 MiB.
- A `package.json` that writes a key twice no longer hides a change to a gate script
  ([CORE-1264](https://linear.app/pharn-dev/issue/CORE-1264)). `node --run` runs the first of a
  repeated key's values, and npm, pnpm and the comparison with the base read the last. A turn that
  wrote its edit of the test script first and the base's text last could end green with
  `--gate "node --run test"`, or with a script that calls `node --run`. Now a script, or a key of
  the gate's tools, that either side writes twice counts as changed and stops the run
  `needs-person (gate-command-changed)`; keys are compared as JSON.parse decodes them. A run refuses
  a base whose `package.json` writes such a script or key, or `scripts` itself, twice. Without
  `--gate`, a run and `init` take no scripts from a file that writes `scripts`, or a script they
  would take, twice.
- The check that a round's coverage report was written for the change, and the read of the work
  tree after a step, no longer drop git's failure
  ([CORE-1269](https://linear.app/pharn-dev/issue/CORE-1269)). When git could not say what the run
  changed, or could not show a changed source file, the check passed over it without a word, and
  pharn-guard, which does not catch a copied report, judged the round: a copied report could end
  green. The check now does not pass: pharn-guard does not start, the run stops
  `terminal (check-error)`, and the output says
  `pharn-loop: cannot tell whether the coverage report "<path>" was written for the run's change: <git's message>`.
  A submodule named like a source file is still left out, now by its mode. On macOS, a source file
  whose path the repository stores decomposed (NFD) is now checked too; it was passed over. When
  git could not read HEAD or the work tree after a step, the run stopped `terminal (git-error)`
  without git's message; the output now says
  `pharn-loop: cannot read the work tree after <step>: <git's message>`. A resume refused because
  the run's work tree cannot be read now says what git said, on the same line.
- A file whose path is not UTF-8 no longer stops a run, or goes unseen
  ([CORE-1270](https://linear.app/pharn-dev/issue/CORE-1270)). The driver read git's paths as UTF-8
  text, which turns each byte that is not UTF-8, such as the é of a `café.txt` written in Latin-1,
  into U+FFFD (`�`), so the name it gave back named another file. Such a file marked
  assume-unchanged stopped the run `terminal (git-error)` (`Unable to mark file caf�.txt`). On
  Linux, an edit to one marked skip-worktree was left out of the turn's commit, a checked-out
  submodule at one was left out of the work tree's id, and a gate file git ignores at one was not
  recorded. The driver now gives git and the file system the path's bytes, and shows such a path
  with every byte above 0x7F as an escape, those of its valid characters included: `ż/caf\xE9` is
  shown as `\udcc5\udcbc/caf\udce9`. A checked-out submodule at such a path now stops the run,
  since git cannot be started in it. The check that a round's coverage report was written for the
  change now reads each changed source file by the id of its blob, and holds a path that is not
  UTF-8 against the reports' paths byte for byte: such a file is checked like any other, where the
  check had stopped the run `terminal (check-error)` whenever it had to read it, an honest run
  included. `clean` keeps a run whose commits record a submodule at such a path, and says why, where
  on Linux it could remove the only copy of a commit made in that submodule.
- A coverage or JUnit report the driver cannot remove before a round, such as one in a directory the
  run's user cannot write, now stops the run `terminal (report-error)` before the round's first
  command, or the test command after the test turn, starts
  ([CORE-1267](https://linear.app/pharn-dev/issue/CORE-1267)). The stop names the report and the
  error code, such as `EACCES`. The driver crashed there with the step in flight: `resume` crashed
  the same way every time, `status` said to resume the run, and `clean` kept it. The run state is
  version 20: a run an earlier pharn-loop started cannot be resumed.
- `clean` no longer deletes what is at a run's worktree path when git refuses to remove it
  ([CORE-1235](https://linear.app/pharn-dev/issue/CORE-1235)). When `git worktree remove` failed,
  `clean` deleted the directory itself, pruned git's record and reported the run removed, so a
  directory that had taken the worktree's place was deleted with everything in it, and the run's
  state and refs with it. Now only git removes a worktree, once it has checked that the directory is
  still that worktree. When git refuses, or cannot remove every file, `clean` removes nothing more,
  exits 1 with what git said, and keeps the run's refs and state; a run that fails to start says
  what git said too. A worktree with checked-out submodules is removed by git itself. A run whose
  repository was moved after it started is refused the same way, and is removed once its worktree's
  directory is.
- A turn that changes nothing is red before the gate again when the setup command checks out a
  submodule ([CORE-1233](https://linear.app/pharn-dev/issue/CORE-1233)). The run compared the work
  tree's id, which then also covers the submodule's files, with the base's taken before setup, so
  such a run could end `green (gate-passed)` with an empty squash. It now compares the trees the
  commits hold, where a submodule is the commit it records: a turn that moves that commit is a
  change, and an edit inside a checked-out submodule that is not committed there is not. After setup
  checks out a submodule, a test turn that writes nothing now stops
  `needs-person (tests-do-not-detect-change)`, "no test written", without running the test command.
  A turn is also compared with what the run held just before its first agent turn, not only with
  the base, so a setup command's own writes, a file git does not ignore or a submodule moved to
  another commit, no longer count as the agent's change; a turn that undoes them, and leaves the
  base's tree, is still red before the gate. `resume` still refuses a work tree whose submodule
  files changed.
- A `package.json` that starts with a byte order mark, which npm, pnpm and `node --run` read, is read
  the same way ([CORE-1238](https://linear.app/pharn-dev/issue/CORE-1238)): a turn that edits a
  script the gate runs, or a key of the gate's tools, in such a file stops the run
  `needs-person (gate-command-changed)`. Before, a run with `--gate "npm test"` compared no script
  and could end green on an edited test script. A run without `--gate` takes the file's scripts as
  its gate commands instead of refusing the file as not JSON, and `init` takes them too. A turn that
  only adds or drops the mark stops the run too when the file holds a key of the gate's tools, which
  some tools read without dropping the mark and then silently ignore. A `.pharn/loop.json` that
  starts with one byte order mark, as some editors write it, is read instead of refused as not JSON.
- A gate command that leaves a file git does not ignore changed when it exits, other than the
  coverage and JUnit reports the run names, or leaves HEAD moved, now stops the run right after it,
  whatever its exit code: `needs-person (gate-changed-files)`, or
  `blocked-at-entry (gate-changed-files-at-entry)` on the base. A command that could not start
  (exit code 126 or 127, or no process) still stops the run `terminal (gate-error)`, and one that
  changed the gate's definition `gate-command-changed` or `gate-changed-at-entry`: those come first.
  A command that puts HEAD back before it exits is not seen; one that puts a file back is, below.
  The stop names the command and the files, or the commits HEAD moved between. Only the file at exactly a report's path is not
  counted: a directory there is. A submodule moved to another commit counts whatever
  `diff.ignoreSubmodules` says, here and in the files a test turn changed that are not tests. The
  gate judged the work tree while a green run delivered the last turn's commit, so a command that
  rewrote the code, such as a code generator, a formatter that writes or a test that rewrites the
  code under test, or that moved HEAD to a commit of its own, let the run end green on code the
  branch did not hold, and the next agent turn committed what the command wrote unseen
  ([CORE-1232](https://linear.app/pharn-dev/issue/CORE-1232)). Build outputs and caches the gate
  writes must be ignored by git. The run state is version 17: a run an earlier pharn-loop started
  cannot be resumed.
- A build or fix turn that leaves files in a submodule that the run's commits do not record, an
  edit inside a checked-out submodule not committed there, a file in the directory of one that is
  not checked out, or a commit inside a submodule that the turn's commit does not record, is now red
  before the gate, and the next fix turn's prompt names the submodule; at the cap the run stops
  `cap (iteration-cap)` naming it ("the submodule "lib" holds files the run's commits do not
  record"). The gate judged the work tree, which held that code, while the squash recorded the
  submodule's old commit, so a run could end green with a branch that did not hold the code its
  tests passed on ([CORE-1262](https://linear.app/pharn-dev/issue/CORE-1262)). What the setup
  command left in a submodule before the first agent turn is not counted, only while the turn's
  commit records the same commit for that submodule as before the turns. A commit made inside the
  submodule moves the commit the run records, and is a change as before. A turn whose only work is
  an edit inside a checked-out submodule is now told so, not that the run's commits hold no change.
  The run state is version 18: a run an earlier pharn-loop started cannot be resumed.
- A gate command that writes a file git does not ignore and puts its bytes back before it exits,
  such as a test that rewrites the code under test, loads it and writes the committed bytes back,
  now stops the run too: `needs-person (gate-changed-files)`, or
  `blocked-at-entry (gate-changed-files-at-entry)` on the base, the file named as written by the
  command. The driver takes the stat of each such file before the command and compares it after; a
  command can put the bytes and the modification time back, not the change time. A command that
  rewrites a tracked file with the same bytes, such as a build that regenerates committed output,
  or jest writing a snapshot file again when it holds an obsolete snapshot, now stops the run as
  well ([CORE-1265](https://linear.app/pharn-dev/issue/CORE-1265)). The run state is version 19: a
  run an earlier pharn-loop started cannot be resumed.
- A coverage report written afresh is no longer taken for a copy of the base round's when two
  statements that run as often trade places, or when the file's last line is edited in place: a
  recorded line counts as moved only onto a line the report does not record, or records with other
  hits, and code added after the last kept line only on a line the report does not record
  ([CORE-1191](https://linear.app/pharn-dev/issue/CORE-1191)). Such a round was red, and no test
  could make it green.
- `--coverage` and `--junit`, and their keys, refuse `.pharn-loop-policy.json`, in any case: the
  check wrote the strict policy over such a report and removed it
  ([CORE-684](https://linear.app/pharn-dev/issue/CORE-684)).

## [0.1.0] - 2026-12-16

### Added

- A step that changes how the gate runs stops the run before any later command reads the change
  ([CORE-683](https://linear.app/pharn-dev/issue/CORE-683)): an agent turn or a gate command with the
  new cause `needs-person (gate-command-changed)`, the setup command or an entry command with the new
  cause `blocked-at-entry (gate-changed-at-entry)`. After every step but the check the driver
  compares the work tree with the base: the package scripts a gate command runs, and every script
  they call by name to any depth, with their `pre` and `post` scripts, by their text in the root
  `package.json`; the root `package.json`'s `jest`, `ava`, `mocha`, `nyc`, `c8`, `eslintConfig`,
  `eslintIgnore`, `prettier` and `stylelint` keys; and the gate files, a default list of test
  runners', coverage tools', build tools', package managers', linters', formatters' and type
  checkers' settings and ignore files, `.gitignore` among them ([`docs/LIMITS.md`](./docs/LIMITS.md)
  has it, and what is not compared), plus the new key `gateFiles` (`--gate-file`, once per pattern).
  A gate file inside a checked-out submodule is compared with the commit the base records for it. A
  gate file git ignores is held against a record taken before the first agent turn. A package
  manager's command also watches the scripts it runs without naming them, such as `prepare` for
  `npm install` and `npm ci`, even when the base's `package.json` has no scripts. The stop names each script, key and file that changed. `run` names the scripts it compares, and every summary says where the configuration
  came from (`config: none at <base>: the command line's options only` when the base has no
  `.pharn/loop.json`) and whether the run's commits changed `.pharn/loop.json` or `.pharn/ci.yml`,
  which the run did not read, or added when the base had none; a line git cannot write says so in
  its place. The prompt does not change. The run state is version 12: a run started
  by an earlier version is refused; remove it by hand, as [`docs/LIMITS.md`](./docs/LIMITS.md) says.

- `--agent claude-code` reads `claude --version` before the run's first step
  ([CORE-1189](https://linear.app/pharn-dev/issue/CORE-1189)): a Claude Code older than 2.1.314,
  the first version that honours the setting keeping its file tools in the worktree, or one whose
  version cannot be read, stops the run `blocked-at-entry` with the new cause `agent-unsupported`.
  No setup command, gate command or agent turn runs. `resume` and `answer` read the version again
  before they go on, and refuse an older Claude Code, changing nothing, so the run goes on once it
  is updated; a turn reads no version. The version is the first of the first 10 lines the command
  prints that starts with one, alone or followed by a part in brackets. That 2.1.312 lets the Write
  tool create a file outside the worktree, and 2.1.314 does not, is
  [measured](./measurements/claude-code-write-limit.md). Codex CLI and a command template are not
  checked. The run state is version 11: a run started by an earlier version is refused; remove it
  by hand, as [`docs/LIMITS.md`](./docs/LIMITS.md) says.

- `--model` (`model` in the file) now reaches the agent
  ([CORE-1190](https://linear.app/pharn-dev/issue/CORE-1190)): Claude Code and Codex CLI get it as
  their own `--model` option, and a command template as the new `{model}` placeholder, the shell's
  `$3`. A `--model` with a template that has no `{model}`, a `{model}` with no model, and a model
  that starts with `-` are usage errors, and a mismatch on the command line alone is one before
  git is asked anything. The file's `model` goes with the file's agent: it is not read when the
  command line names the agent, and not used when the file's `agentCommand` has no `{model}`, so a
  file that ran before still runs; `run` says so. `run` and `status` print `model: <m>` when a
  model is set; without one, nothing changes and the agent picks its own. The run state is version
  10: a run started by an earlier version is refused; remove it by hand, as
  [`docs/LIMITS.md`](./docs/LIMITS.md) says.

- `pharn-loop clean` with no id removes every run that has stopped, oldest first, each under its
  lock, as `clean <id>` does, and keeps its branch. It keeps and names each run that has not
  stopped, with why, and names `clean <id>` for one that no resume can go on with. It goes on past a
  run it cannot read or remove, names it, and exits 1. `--dry-run`, with an id or without, says what
  `clean` would remove and keep, and changes no ref, worktree, run state or lock.

- A build turn can answer with questions when the task is unclear. The build prompt ends with one
  line that says how: change no file, and make the final message only a JSON object of 1 to 5
  questions, each one line, valid against the new published schema
  `schema/pharn-loop-reply.v1.json`. Claude Code's and Codex CLI's final message is read whole, alone
  or inside one code fence that is the whole message; `--agent-command`'s output is not read, so it
  cannot ask, and its build prompt does not say how. Such a turn is not committed, and the run stops `needs-person` with the new cause
  `task-unclear`; `run` and `status` print the questions.
  `pharn-loop answer <id> ("<answers>" | --answer-file <file> | -)` reads the answers as `run` reads
  a task, keeps them in the run's state, never in the work tree or a commit, and runs the build turn
  again with the questions and the answers under the task in every later prompt. A run takes one
  round of questions: the build prompt after the answers no longer says how to ask. `answer`
  refuses a run that takes no answers before it reads them, and the skill `init` installs says how
  to start it. The run state is version 9: a run from an older version is refused; remove it
  by hand, as `docs/LIMITS.md` says.

- `pharn-loop init [--agent <agent> ...] [--force | --check]` sets the loop up in a repository. It
  writes `.pharn/loop.json` once and never replaces it, even with `--force`; a value only you know
  is written as `FILL IN: ...`. In a Node project it pins this version exactly in `package.json`'s
  `devDependencies` (it does not run the package manager), and the gate stays the scripts of
  `package.json`. For each `--agent` it installs a skill from one body: Claude Code's
  `.claude/skills/pharn-loop/SKILL.md`, typed as `/pharn-loop <task>`, and Codex CLI's
  `.agents/skills/pharn-loop/SKILL.md`, typed as `$pharn-loop <task>`, with an
  `agents/openai.yaml` that keeps Codex from starting it on its own. The skill starts
  `run -` in the background with the task as standard input and reads `status`. A second `init`
  changes no file; a skill changed by hand is kept and named, and `init` exits 1, unless `--force`.
  The same holds for a skill or a pin that a newer pharn-loop wrote, so an older one does not move
  the project back, and for a `.claude/commands/pharn-loop.md` that is `/pharn-loop` already, which
  the skill would be started in place of. A checkout that turns line breaks into CRLF changes no
  skill, and the pin keeps the line breaks, the indent and a byte-order mark of `package.json`. A
  project with pharn-loop in its `dependencies` is left as it is, and is pinned when that holds
  this version. The skill tells the agent to change both marker lines, to a word that no line
  of the task is, for a task that holds its marker line, which would otherwise end the task early
  and run the rest as commands.
  Without `--agent`, `init` updates the skills installed already, found through no symbolic link.
  Each file is named as it is written, and a file that cannot be written is named. `--check` writes nothing and exits
  1 when a file differs, a value is still to fill in or the pin is not this version. `init` writes
  only inside the repository and through no symbolic link, and makes no network or model request
  ([CORE-790](https://linear.app/pharn-dev/issue/CORE-790)).

- A release is published to npm by the `release` workflow, which a maintainer runs by hand on
  `main`, with npm Trusted Publishing and a provenance attestation, and no npm token is stored. Only
  the publishing job can request the id-token; it runs in an environment a person approves, installs
  nothing and publishes the tarball the build job ran from an empty directory. Then the workflow
  creates the exact tag `vX.Y.Z`, which never moves, and the GitHub Release, and a smoke job runs
  `npx pharn-loop --version` from an empty directory against the registry and checks that the
  provenance names the tagged commit (`docs/RELEASING.md`). No version is released yet
  ([CORE-700](https://linear.app/pharn-dev/issue/CORE-700)).
- A task enters the loop as an argument, as a file with `--task-file <file>` (relative to the
  directory `pharn-loop` runs in), or from standard input with `-`, and the three give the same
  prompt: one byte order mark at the start and the line breaks at the end are dropped, nothing else.
  The task must be UTF-8 text with no NUL character, at most 65,536 bytes once those are dropped; a
  longer one is refused and not read further. Standard input is read only once nothing but the task
  can refuse the run. Its checklist items (`- [ ] text`, `[x]`, ordered or nested, one line each,
  outside fenced code blocks and HTML comments) are its acceptance criteria, at most 16: every prompt
  holds the task as it is, then the criteria. The task is kept in the run's state under the git
  directory, never in the work tree or a commit, and no process gets it as an argument: the branch
  name holds only a slug made from it. `--task-file` has no key in `.pharn/loop.json`. The run state
  is version 8: it holds the task's acceptance criteria. A run started by an earlier build cannot be
  resumed or cleaned by this one.
- One configuration file, `.pharn/loop.json`, with a published JSON Schema,
  `schema/pharn-loop.v1.json`, which the package ships. A run reads the file from the commit it
  starts from, never from the work tree, and checks it against the schema before anything is made
  for the run: a key the schema does not have, or a value it does not allow, exits 2 with one line
  per reason, naming the key. Every key has the `run` option of the same name (`maxIter` is
  `--max-iter`), and an option on the command line wins over the file; a list on the command line
  replaces the file's. `run` prints `config: .pharn/loop.json at <base>` when it read one. A run
  with no file works as before. The file holds no secret. A value with a NUL character, which no
  process takes as an argument, is an error too.
- `--junit <report>` (or `junit` in the file), once per JUnit XML file the gate commands write, at
  most 16: each is passed to `pharn-gate check` as `--junit`, normalized (`reports//junit.xml` is
  `reports/junit.xml`), and pharn-gate reports it in its flaky section. A path pharn-gate would refuse
  (with `\`, starting with `!`, over 1,024 characters) is a usage error before the run starts.
- `--allowed-path` and `--protected-path` (`allowedPaths`, `protectedPaths`) are accepted and not
  used yet: they are planned, and `run` prints a line for each one it is given.

- Claude Code 2.1.341 and Codex CLI 0.170.0 are listed as supported. Each ran one real task through
  the loop to a green branch ([record](./measurements/real-run-2026-12-15.md)).

- The prompt of every agent turn states the task, the gate commands and the check the driver will
  run, written so the agent can run them too (with the `PATH` directory of commands found in
  `package.json`, and the check as `npx` runs it), that a sandbox the agent runs them in may fail a
  command that passes in the driver's run, the iteration with how many are left, and the turn's time
  limit. There is one template for the build turn and one for a fix turn, the same for every agent.
  A test holds each template's own words to 1,024 bytes, [measured](./measurements/prompt-size.md)
  at 934 at most.
- The fix loop: after a red gate the next agent turn's prompt ends with only what was red. That is
  each red gate command with the end of its output, at most 8,192 bytes in all, or, after a red
  `pharn-gate check`, the fix objects of its errors and blocking findings as JSON, at most 4,096 bytes.
  Below the coverage threshold they name the uncovered lines of each file. What the limits hold is
  measured in `measurements/fix-prompt-limits.md`.
  What a green command printed is never stored or sent. The end of red output is kept in the run's
  state directory, readable by your user only, and reaches the agent with the prompt
  (`docs/LIMITS.md`).
- `--max-iter <n>` (default 3, at most 100) sets the iteration cap: how many agent turns a run makes
  at most.
- A run stops `needs-person (review-requested)` or `needs-person (split-requested)` when a fix object
  of what made `pharn-gate check` fail asks for a review (`request-review`) or a split (`split-pr`),
  with no other agent turn.
- Agent adapters: `--agent claude-code` starts Claude Code with `claude -p --output-format
  stream-json`, and `--agent codex` starts Codex CLI with `codex exec --json`. Each asks no question
  and limits the agent to the run's worktree as far as that agent can (README, "What each agent can
  reach"). `--agent-command "<command>"` runs any other headless agent with `sh -c`, with
  `{prompt_file}` and `{cwd}` standing for the prompt file and the worktree, each one word whether
  written bare, in double quotes, in single quotes, in `$(...)` or in `(...)`; `docs/LIMITS.md` says
  what the scan of a template does not follow. The prompt is the
  agent's standard input, never an argument. Each turn records its usage, `unknown` when the agent
  does not report it and never 0, its final message, and its transcript in the run's state. Codex's
  reasoning tokens are counted once, inside its output tokens. The Claude Code limits need Claude
  Code 2.1.314 or later, and do not hold for the commands and hosts that your user or managed
  settings let out of its Bash sandbox (`sandbox.excludedCommands`,
  `sandbox.network.allowedDomains`). A Claude agent can commit and move branches; the driver
  squashes its commits on the run's branch with its own.
- `--agent-timeout <minutes>` (default 60, at most 35791): an agent turn past it is killed with its whole process
  group and the processes it started outside it, except one whose parent had already ended. A gate
  command past its limit is killed the same way. The gate judges what the first such turn of a run left; the second stops the run
  `terminal (agent-timeout)`. The agent runs in a process group of its own;
  what a turn leaves running is killed when it exits. SIGINT, SIGTERM and SIGHUP to the driver
  are passed on to it, and the driver stops only once the agent has exited, killing its group with
  SIGKILL 5 s after the signal, or at once on a second signal. A turn cut off by a killed driver
  keeps its transcript in the run's state.
- `pharn-loop run "<task>" (--agent <agent> | --agent-command "<command>") --coverage <report>`: the
  driver runs the task as a
  state machine, entry, build, gate, fix, until one stop from a closed list (`green`, `cap`,
  `terminal`, `needs-person`, `blocked-at-entry`), each with a cause from a second closed list. Every
  transition reads an exit code. A gate command that is red on the base stops the run before any
  agent turn. Each `--gate "<command>"` runs with `sh -c`. The agent gets
  the prompt on its standard input. A work tree git cannot read after a step stops
  the run `terminal (git-error)`. A run takes at most 16 `--gate`.
- Each run works in its own git worktree, under `$XDG_STATE_HOME/pharn-loop/worktrees/` (or
  `~/.local/state/pharn-loop/worktrees/`), on its own branch `pharn-loop/<slug>-<suffix>`, from the
  commit HEAD points to. Your checkout, its index and its uncommitted changes are never touched, and
  runs in one repository can go on side by side, each with its own lock. Every agent turn is
  committed, whatever its exit code, with no hook and no signature; a turn that cannot be committed
  stops the run `terminal (git-error)`. A green run is squashed into one commit on the base, and its
  iteration commits are kept under `refs/pharn-loop/runs/<id>/iterations`; a squash that fails
  leaves the run green and not squashed, exits 1, and `resume` or `clean` squashes it; the squash
  needs the repository only, not the run's worktree. Any other stop keeps the
  branch and the worktree, and `run` and `status` print where they are. Nothing is pushed. A run
  refuses to start when git has no name and email to commit with.
- The gate runs pharn-gate after the gate commands: once every command exited 0,
  `pharn-gate check --base <base commit> --format json --coverage <report>` runs in the run's
  worktree. pharn-gate 0.14.0 is a dependency, pinned to that exact version; `run` and `status` print
  `gate: pharn-gate 0.14.0`, every check in the run's log names it, and `run` and `resume` refuse
  any other installed version; `clean` removes a run that has not stopped and started with another
  version, which no resume goes on with. Exit 0 is green; exit 1 sends the run to a fix turn, or
  stops it at the cap; exit 2, any other code or a call past 10 minutes stops it
  `terminal (check-error)`. The report is kept in the run's state directory, and `run`, `resume`
  and `status` print `check report: <path>` for a run that stopped on the check. Test integrity runs
  in pharn-gate's `warn` mode (`docs/LIMITS.md`).
- pharn-gate also runs on the base commit, after the entry gate commands and before any agent turn:
  exit 1 there stops the run `blocked-at-entry (base-red)`, exit 2 `terminal (check-error)`. A base
  whose `.pharn/ci.yml` sets a coverage threshold or test integrity in `block` mode is not blocked
  for having no change to measure: a check whose only error is `DIFF_UNAVAILABLE` passes on the
  base, and stays red after an agent turn.
- The coverage report must exist and not be empty before each check: pharn-gate is not started
  without it. The driver removes it before every round, so only a report that round's commands wrote
  counts, not one an earlier round, the base commit or the agent left. On the base the run stops
  `blocked-at-entry (coverage-missing)`; later the round is red and the fix turn is told the report
  was not written. `--coverage` must be a relative path to one file inside the repository. A
  symbolic link does not count. A report reached through a link out of the worktree counts as
  missing and is never removed.
- Gate time limits measured on the base commit: each gate command runs on the base under
  `--gate-timeout <minutes>` (default 30), and later under 4 times what it took there, at least
  `--gate-floor <minutes>` (default 2), which only lengthens a limit. A value below 2 minutes is a
  usage error. A command past its limit has
  its process group killed and is unmeasured, never green: on the base the round ends there and the
  run stops `blocked-at-entry (base-unmeasured)` before any agent turn, later it is red and the fix
  turn is told it timed out. What a gate command leaves running is killed when it
  exits. Every step's record holds the limit it ran under.
- With no `--gate`, the gate commands come from the `package.json` of the base commit: the scripts
  `test:coverage` (or else `test`), `lint`, `typecheck` and `format:check`, each run as the base
  commit has it, with `node_modules/.bin` first on the `PATH` and its `pre` and `post` scripts, so an
  agent's edit to `package.json` does not change the gate. `run` prints which it found. A
  repository with none of them needs `--gate`.
- `--setup "<command>"` runs once in the run's worktree before the entry gate, to install what the
  gate needs. A setup command that fails stops the run `blocked-at-entry (setup-failed)`.
- `pharn-loop clean <id>` removes a stopped run's worktree, its refs and its state, and keeps its
  branch. A green run that is not squashed is squashed first; when its squash cannot be done, its
  iterations stay under `refs/pharn-loop/runs/<id>/`. It refuses a run whose driver or step still
  runs, a run that `resume` can go on with, and a call from inside the run's worktree. A run that
  has not stopped and that no `resume` can go on with, its worktree changed or gone, is removed.
- A run that fails before its state is written removes the worktree and the branch it made.
- The setup, agent and gate commands and the driver's git run in the run's worktree without the
  variables that point git elsewhere, such as `GIT_DIR` and `GIT_WORK_TREE`, so a run started with
  them set never commits to your checkout. A turn's commit includes edits to files marked
  assume-unchanged or skip-worktree, as the gate saw them. `clean` refuses a locked worktree.
- The run's state and its log, one line per step with the command, exit code, duration, commit and
  tree id, live under `$(git rev-parse --git-common-dir)/pharn-loop/runs/<id>/`, never in the work
  tree.
- `pharn-loop status [<id>]` prints a run's state and how it stopped, or whether its driver still
  runs. When the driver is gone and the process of its step still runs, it names the step and that
  process instead of telling you to resume.
- `pharn-loop resume <id>` continues a run whose driver was killed, from its last recorded step. A
  run killed during an agent turn ends `terminal` and names the turn, which the log records as
  interrupted. Resume refuses while the run's driver or its step still runs, and when HEAD or the
  files of the run's worktree changed since its last step; ignored files are not checked. A process is known by its
  id and its start time, so an id the system has reused does not block a run. Where the start time
  cannot be read, the id alone counts, and a reused id can make resume refuse wrongly. A run whose
  driver was killed while its step still runs counts as running until that step ends. A step's command
  runs only once its process id is recorded, so a step with no recorded id never ran, and resume
  runs it.

- CLI skeleton: `pharn-loop --version` (`-v`) and `pharn-loop --help` (`-h`) exit 0. No argument,
  an unknown option or an unknown command, also next to one of these flags, exits 2. The error
  message shows control characters in the argument escaped, not as raw terminal codes.

- Docs: the constitution, the architecture, the feature list, the limits, the threat model and the
  release process describe the design. Nothing is built yet, and every page says so.

### Changed

- The gate is `pharn-guard` 0.16.0, pinned to that exact version, in place of 0.15.0
  ([CORE-1230](https://linear.app/pharn-dev/issue/CORE-1230)). Its report names the tool
  `pharn-guard`; the driver does not read that name. The flags, exit codes, JUnit pattern limits,
  report schema, fix objects and `.pharn/ci.yml` the driver reads are the same as in 0.15.0. `run`
  and `status` print `gate: pharn-guard 0.16.0`, and the prompt names the check as
  `npx pharn-guard@0.16.0 check ...`, the same length. A run that has not stopped and that an
  earlier build started with 0.15.0 is a run with another version: `resume` and `answer` refuse it,
  and `clean` removes it. CI's gate step runs `pharn-dev/pharn-guard` at the v0.16.0 commit.
- The gate is `pharn-guard` 0.15.0 from npm, pinned to that exact version, in place of the deprecated
  `pharn-gate` 0.14.0, and the driver starts the package's `pharn-guard` command
  ([CORE-1211](https://linear.app/pharn-dev/issue/CORE-1211)). It brings pharn-guard's fixes for a
  test file renamed with its stem: TI02 no longer reports the renamed file's tests as removed, and
  TI07 and TI05 read their edits through the rename. `run` and `status` print
  `gate: pharn-guard 0.15.0`, and the prompt names the check as `npx pharn-guard@0.15.0 check ...`.
  The flags, exit codes, report schema and fix objects the driver reads are the same as in 0.14.0.
  A run that has not stopped and that an earlier build started with pharn-gate 0.14.0 is a run with
  another version: `resume` and `answer` refuse it, and `clean` removes it; `status`, `resume`,
  `answer` and `clean` name the package the run started with, `pharn-gate 0.14.0`, read from its
  check command, and so does the summary's line about a `.pharn/ci.yml` the run's commits changed.
  CI's gate step runs `pharn-dev/pharn-guard` at the v0.15.0 commit.
- The gate is called by its new name: the dependency is `pharn-gate` 0.14.0, pinned to that exact
  version, in place of `pharn-ci` 0.13.0, and the driver starts the package's `pharn-gate` command.
  `run` and `status` print `gate: pharn-gate 0.14.0`, and the prompt names the check as
  `npx pharn-gate@0.14.0 check ...`. The flags, exit codes and fix objects the driver reads are the
  same. A run that has not stopped and that an earlier build started with pharn-ci 0.13.0 is a run
  with another version: `resume` refuses it, and `clean` removes it
  ([CORE-799](https://linear.app/pharn-dev/issue/CORE-799)).
- `run` refuses a second `--agent`: before, the last one won. `run` refuses a value of the
  configuration file or the command line that still starts with `FILL IN: `, the mark `init` leaves,
  before anything is made for the run.
- An option of `run` given to another command names that option alone: `--gate is an option of run,
  not of resume`.
- The run state is version 7: it holds the run's JUnit files. A run started by an earlier build
  cannot be resumed or cleaned by this one.
- `--agent "<command>"` is now `--agent-command "<command>"`, and `--agent` names an adapter. `run`
  needs `--coverage <report>`, the coverage report the gate commands write, and `--gate` is optional
  where `package.json` names the commands. The run state is version 6: a run started by an earlier
  build can be neither resumed nor cleaned. Remove
  one by hand: `git worktree remove --force <root>`, with `<root>` from its `state.json`, delete its
  refs under `refs/pharn-loop/runs/<id>/` with `git update-ref -d`, and remove
  `$(git rev-parse --git-common-dir)/pharn-loop/runs/<id>/`.

### Fixed

- The work tree's id sees a file edited in the second the run's index was written, even when its size
  did not change. The id is read from a copy of the index, which now keeps the index's time, so
  git hashes such a file again, as it does for the index itself. Before, a setup or entry command
  that rewrote a gate file that fast could be blamed on the next agent turn, and `resume` could take
  such an edit for no change.

- A command template's `#` after an escaped space or operator (`label\ #tag`, `a\;#b`) is part of
  a word, as `sh` reads it, not the start of a comment: a placeholder after it is replaced.

- `--agent claude-code` starts no MCP server: it passes `--strict-mcp-config` and no `--mcp-config`.
  Before, `claude -p` started the servers of the target repository's `.mcp.json` with no question,
  outside the Bash sandbox and its network limit, so a repository could run any command it named on
  the host. Servers from your settings, plugins and claude.ai connectors are left out too
  ([measured](./measurements/claude-code-mcp.md)). Where an organization deploys a
  `managed-mcp.json`, on which Claude Code exits when given that flag, the flag is left out and the
  file decides which servers start ([CORE-852](https://linear.app/pharn-dev/issue/CORE-852)).
- An agent turn that changes nothing no longer ends the run green with an empty branch. It did when
  the base set no coverage threshold, where pharn-gate only warns about an empty change, and in CI with
  a threshold too. The driver now compares the tree of the turn's commit with the base's: when they
  are the same, the turn is red without running the gate, the next turn's prompt says the run's
  commits hold no change, and at the cap the run stops `cap (iteration-cap)`
  ([CORE-804](https://linear.app/pharn-dev/issue/CORE-804)).
- The prompt no longer implies that a gate command the agent runs in its own sandbox gives the
  gate's result. In both real runs the agent's sandbox failed the test command that the gate
  passed, and the agent ended its turn calling the suite red. The prompt now says that a sandbox may
  refuse what a command needs and fail one that passes in the driver's run
  ([CORE-853](https://linear.app/pharn-dev/issue/CORE-853)).
- Claude Code's recorded tokens cover the whole session. A session can print more than one `result`
  event, when background work starts another turn after the first, and the adapter read the tokens
  of the last one's `usage`, which covers only its turn, beside a cost that covers the whole
  session. It now sums the last result's `modelUsage` over its models, which covers the same calls
  as the cost, subagents included
  ([CORE-851](https://linear.app/pharn-dev/issue/CORE-851)).
