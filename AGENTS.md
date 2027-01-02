# AGENTS.md

Instructions for AI coding agents (and humans) working in this repo. They govern all changes.

## What this is

pharn-loop is an agent-agnostic delivery loop: a task in, a green branch out, checked by a gate the
agent cannot game. The code so far is the CLI and the driver: `pharn-loop run`, `status` and
`resume` run a task as a state machine and keep its state under the git directory. At entry, `run` selects
`ci` on a GitHub-hosted runner and `local` everywhere else. A local run starts only with
`--accept-host-execution` or an acceptance a person recorded for the repository. Each run works in
its own worktree and branch, commits every agent turn and squashes a green run; `pharn-loop clean`
removes stopped runs. The agent is started by an adapter (`src/agents/`: Claude Code, Codex CLI, a
command template), with a time limit per turn. Each gate round starts from the turn's commit alone,
after the setup command. The gate runs the project's commands (`--gate`, or a
Node project's `package.json` scripts at the base commit), each with a time limit measured on the
base, then pharn-guard at a pinned version, with test integrity in block mode and a strict policy
that only the base's configuration turns off, then its swap check, which runs the run's changed tests on
the base code and stops a run whose tests all pass there too. The task comes from an argument, a file (`--task-file`) or
standard input (`-`), and its checklist items are its acceptance criteria. Each agent turn gets one
prompt: the task, its acceptance criteria, the gate commands and the limits. After a red gate the
next one also gets what was red, and only that, until the gate is green or the iteration cap is
reached. Where a JUnit report shows that the project runs tests, a test turn comes first, unless `testFirst`
is `never`, and must leave a failing test or answer that the task has no behaviour to test. A build turn may
ask questions once instead, and `pharn-loop answer` goes on. A step that changes how the gate runs, a git
hook or a git setting, or leaves a ref holding part of the change, stops
the run for a person, and what a step leaves running is ended or stops it. A turn after which the run's commits hold the base's tree, or what they held before the
first agent turn, is red without the gate. One configuration file, `.pharn/loop.json`, read from
the base commit and checked against `schema/pharn-loop.v1.json`, sets the same values as the
command line, which wins, and the two that lower the gate, `strictTestIntegrity` and `gateSandbox`, which
have no option. `pharn-loop init` writes that file once, pins the version in a
Node project's `package.json`, and installs a skill per agent that starts `run` in the background
and reads `status`. `init --new` writes a fixed Node project too, where the repository has no code.

## Layout

- `CONSTITUTION.md`: the rules the project does not trade away. Read it before a design change.
- `ARCHITECTURE.md`: how one run works. `FEATURES.md`: what is planned and what is built.
- `schema/`: the JSON Schemas of the configuration file and of a build turn's reply with questions,
  each versioned by its file name and shipped in the package. A breaking change gets a new file.
- `src/`: the CLI. `bin.ts` is the binary, `cli.ts` parses the command line, `config.ts` reads and
  validates the configuration file against the schema and holds the table of its keys and their
  options, `text.ts` shows text from outside as text, `next-step.ts` says in one line what to do where a run has
  nothing to start from, `version.ts`
  reads the version from `package.json`, and those of the test tools a new project gets, `test-files.ts` says which files are tests, by the pinned pharn-guard's rules, `task.ts` reads the task from an argument, a
  file or standard input and finds its acceptance criteria, `repository.ts` finds the repository
  and its worktrees from its files for every command, starting no git, and says when those files are not as git writes
  them, `git.ts` finds the git
  that judges a run, outside the repository, and for `resume`, `answer`, `clean`
  and `status` puts the one the run's state names in its place, gives a run's commands a `PATH` on which the
  repository's `node_modules/.bin` comes last, and the agent one that leads nowhere into the run's worktree,
  reads git facts, makes a run's git writes (worktree, commits, squash, clean), runs each git of a turn's
  commit that may start a filter or reads or moves a ref through `process.ts`, in a process group of its own, starts each other one that may start a recorded filter, or that
  reads a `.gitignore` or a `.gitattributes` of the run's work tree, under a limit and beside a shell that ends it with the driver, and holds the oldest
  git the driver runs, `branch.ts` names a run's branch, `worktree-path.ts` places its worktree
  and asks whether the file system there tells letter case apart, `letter-case.ts` says how two paths compare where it does not,
  `disk-names.ts` decides from the names which files a turn renamed on disk in letter case alone,
  `work-tree-files.ts` empties it before a gate round, once `git.ts` has checked that it is the
  run's own, finds a file system mounted in it, removes the swap check's base tree beside it, and marks beside it when the driver last left it
  with no step running, for a resume to tell a person's files; `git.ts` then checks the commit out,
  with no filter, whatever configuration defines it, but the Git LFS and git-crypt ones the
  run recorded, and reads every file back, so a round whose checkout git converted in any other way
  stops, `objects.ts` copies the objects of the commits a round checks
  out and the check reads, and the commits and trees alone that `run` reads of its base and the driver compares after a step, into an object directory of their own, as git writes them from their
  content, and names an object whose content is not its id's or that the repository does not hold,
  reading the repository through a git directory of its own and fetching nothing (`git.ts` puts what it reads
  of a submodule's own objects in the same copy, in the same way),
  `submodule-repositories.ts` makes the git directories of a run's submodules again before a later setup
  command, as git clones them, and says which directories are the run's own,
  `conversions.ts` says which filters a base's `.gitattributes` name and which of them a run may record and
  run in its rounds, those Git LFS and git-crypt set up themselves, and which settings git-lfs reads
  there in place of git's configuration, so that it starts no program and downloads nothing,
  `process.ts` starts every process a run runs (held until its process id is recorded; an agent in a
  process group of its own, killed at its time limit),
  `process-table.ts` finds what a killed process started outside its group,
  `left-running.ts` marks each step, and the first gits of a `run`, and looks at every process of the machine
  once it has ended: what the mark shows to be the step's is ended, and what it does not tell from a
  person's is named and stops the run,
  `refused-write.ts` says where the system refused a write that comes first, as a sandbox or the owner and
  mode of a directory can, and what to do,
  `command-ports.ts` runs the `--gate` commands under their time limits and the `--setup` command,
  each in a process group of its own that is killed once it exits, and kills what a killed driver's
  step left in its group,
  `place.ts` fixes where a run executes (`local` or `ci`) and whether it is unattended,
  from the environment `run` was started with, and refuses a host nobody accepted;
  `host-acceptance.ts` keeps a person's acceptance of this host for one repository, in their
  account's home directory, for `host accept`, `host revoke`, `host status` and `run`;
  `run-seal.ts` says where the seal of each run's state goes, in the same home directory, outside
  the repository: the store refuses a state whose bytes its seal does not match;
  `left-settings.ts` keeps beside the seal the hooks and git settings a run found before its first agent turn, and the refs it
  left hiding part of its change, for the next `run`, which refuses while one is not as it was then or such a ref is still there,
  for a run at its entry, which does not start its first agent turn then, and for `git-settings accept`;
  `left-refs.ts` keeps beside them where a run found the refs, which the next one, or one beside it, holds its own change against
  too, and hands on, until a person takes them where they lead with `git-settings accept`;
  `lock.ts` lets one process at
  a time act on a run.
- `src/init/`: `pharn-loop init`. `skill.ts` holds the one skill body and the table of each agent's
  files, with the paths read from each agent's current documentation; `pin.ts` pins the version in
  `package.json`; `semver.ts` tells a newer version from an older one; `config-file.ts` writes the
  configuration file; `skeleton.ts` holds the fixed files of the new project `init --new` writes and says which
  names in a repository's root are no code; `index.ts` plans, applies and checks
  what init writes. It starts no process and reaches no network;
  `test/unit/init-boundary.test.ts` checks that.
- `src/agents/`: the agent adapters, outside the driver core. `claude-code.ts`, `codex.ts` and
  `template.ts` say how each agent is started and read its final message and usage, and
  `claude-code.ts` holds the oldest Claude Code the adapter starts; `adapter.ts` says what an adapter is;
  `project-settings.ts` checks which project settings the named adapters refuse before initial setup and each turn; `reply.ts` reads
  a final message that is a reply with questions, against its schema; `index.ts` is the agent port.
  Each CLI flag is read from the agent's current documentation, never from memory.
- `src/gate/`: the gate's parts outside the driver core. `pharn-guard.ts` starts pharn-guard, a dependency
  pinned to one exact version, through its package's bin, never imported; `sandbox.ts` runs each gate
  command where it cannot move the work tree's directories or mount over them (`sandbox-exec` on macOS, bubblewrap on
  Linux), and probes that it can start; `discover.ts` finds the
  gate commands in a Node project's `package.json`; `watch.ts` says which package scripts, `package.json`
  keys and gate files, the programs git holds in a `node_modules/.bin` and the files that links there lead to among
  them, a run compares with its base after each step, and builds the port that compares them,
  and the one that adds what the entry's setup command reaches in the submodules it checked out; `writes.ts` takes the stat of the files
  git does not ignore before each gate command and
  names those it wrote and the directories it moved away and back; `git-settings.ts` records the hooks, the git
  settings and the replace refs that no commit holds, with the files of the commit that `.git/info/exclude` names, says which
  settings are harmless and why, and what changed since; `refs.ts` records where
  each ref leads, and says which then hides the run's change from a gate command that compares with it, which else moved by the run's end, which of
  those that an earlier run left hiding its change are still there, and which are not where an earlier run found them; `stale-coverage.ts` says whether a
  round's coverage report was written for the run's change, against the base round's report, and names files as the
  commit does, before pharn-guard starts; `hidden-text.ts` names the changed files whose text git did not show pharn-guard,
  when it passes; `swap.ts` runs pharn-guard's swap check after the last green check, the test command on the base code
  in a base tree beside the run's worktree, as the gate runs it, and validates the report the driver maps to a stop;
  `git-dir.ts` makes the git directory pharn-guard and all of these read the run
  through, so nothing an agent turn wrote to the repository's shapes what they read; `git-read.ts` is
  how the two read git; `junit.ts` counts the tests of a JUnit report and how each failed; `shell.ts` quotes a word
  for sh; `shown.ts` says, before a run's branch moves to its squash, whether git in the person's
  repository shows that commit as it is recorded, says which objects of the base a person's own replace refs stand in
  for before the first agent turn, says before a run is made whether the repository holds or shows its base otherwise, names the
  settings, attributes and hooks written there since that turn and the linked worktrees led to another repository, and writes
  nothing there.
- `src/driver/`: the driver core: the state machine (`machine.ts`), the closed lists of stops and
  causes (`stops.ts`), the run state and its store, run ids (`run-id.ts`), the gate's time limits
  (`gate-timeout.ts`), the end of a command's output (`tail.ts`), what the driver asks of the parts around it
  (`ports.ts`), the three prompt templates (`prompt.ts`, whose byte
  budget `test/unit/prompt.test.ts` holds), and the loop (`driver.ts`). It imports no
  adapter and no network module, and names no agent; `test/unit/driver-boundary.test.ts` checks
  that.
- `test/`: one directory per test layer (`unit/`, `driver/`, `fixtures/`, `cli/`) and the shared
  helpers in `support/`. [`CONTRIBUTING.md`](./CONTRIBUTING.md#tests) says what goes where.
  `test/driver/cheat-set.test.ts` is the cheat fixture set, and its rows are in `test/driver/cheats/`, one
  file per theme: a cheat found later is added there before it is fixed. No file under `test/` is over
  384 KiB, since pharn-guard compares none over 512 KiB; `test/unit/test-file-sizes.test.ts` checks that.
- `scripts/check-action-pins.mjs`: fails when a third-party action is not pinned to a commit SHA.
- `scripts/check-pack.mjs`: packs the package and runs the tarball from an empty directory; `--out`
  keeps the tarball for the release.
- `scripts/check-new-project.mjs`: runs the commands of "Start a new project" in `docs/quick-start.md`, read from
  the page, from an empty directory to a green run, with a script as the agent; `--real` starts a real one, in
  `new-project-run.yml` alone.
- `scripts/release-notes.mjs`: prints a version's release notes from `CHANGELOG.md`, or why it
  cannot.
- `scripts/check-release.mjs`: checks a published version against the npm registry: `npx` from an
  empty directory, the provenance, the published file.
- `scripts/check.mjs`: `pnpm check`, the checks CI runs, in its order. It leaves out `pnpm audit`,
  pharn-guard and the GitHub Apps.
- `measurements/`: what was measured, each with the script that measures it.
- `docs/`: the user documentation, one question per page, with `docs/README.md` as its index; the limits,
  the threat model and the release process. The README stays short: detail goes to these pages.
- `assets/demo/`: the page and the script that make `assets/demo.gif`, the recording in the README.
- `.github/`: workflows, rulesets as code, issue and pull request templates. `release.yml` publishes
  a release to npm. A maintainer runs it by hand. From the release PR's merge until `Release tag` is
  green, merge nothing else into `main` unless the [recovery procedure](./docs/RELEASING.md#when-release-tag-fails-after-the-publish)
  allows it.

## Rules

1. **Never weaken, skip or delete a test or a check to make CI pass.** If it is wrong, fix it and
   explain why in the PR description.
2. **Keep dependencies minimal; justify every new one** in the PR.
3. **Pin third-party actions to a commit SHA.**
4. **Structure lives in the driver's code.** The driver branches on exit codes and validated
   fields. It never asks a model what to do next.
5. **The agent prompt fits on one screen.** Do not add steps, stages or emphasis to it. Raising its
   byte budget needs a measurement.
6. **A step is added only after a measurement** shows the failure it prevents.
7. **Commit no process record**: no spec, plan or run log. A measurement of the product under
   `measurements/` is a product document, not a process record.
8. **A doc says "planned" until the code and its test are on `main`.** `docs/THREAT-MODEL.md` is
   merged by a person.

## Repo protection

`main` is protected by a GitHub ruleset: changes go through a pull request, squash-merge only, signed
commits, linear history, one approval including a code owner. The required checks are `gitleaks`,
`Action pins`, `CI (Linux)`, `Tests (macOS)` and the two Socket Security checks. The job names in `.github/workflows/` are a contract
with the ruleset: renaming one blocks every PR until the ruleset is edited to match. The rulesets are
kept as code in `.github/rulesets/` (committing them does not apply them; see its README). Never
weaken them to get a change through.

## Commands

Node 24 and pnpm (`corepack enable` picks the version in `package.json`).

```bash
pnpm install
pnpm check           # everything below, in CI's order; run it before you push
pnpm format:check    # biome: format only
pnpm lint            # biome: format and lint
pnpm typecheck
pnpm test            # builds, then runs every test layer
pnpm test:coverage   # the same, with coverage/lcov.info for pharn-guard
pnpm check:pack      # the packed tarball runs from an empty directory
pnpm check:new-project  # the quick start's commands for a new project, to a green run; after a build
node scripts/check-action-pins.mjs
```

Every dependency is pinned to an exact version.

## Conventions

- Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, …).
- Add a line under **Unreleased** in `CHANGELOG.md` for every user-visible change.
