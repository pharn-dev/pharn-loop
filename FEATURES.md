# pharn-loop: Features

> **Status:** the rows marked **built** link to their test. Every other row is **planned**. The first
> release is 0.1.0, and the latest is 0.4.0. A row is changed to "built"
> by the pull request that adds its code and its test, with a link to the test, so the row is true
> from the moment that pull request is on `main`.

## The loop

| Feature                                                                         | Status  |
| ------------------------------------------------------------------------------- | ------- |
| `pharn-loop --version` and `--help`                                             | built ([test](./test/cli/bin.test.ts)) |
| `pharn-loop init`: configuration, a pinned version, a thin command per agent    | built ([test](./test/fixtures/init.test.ts)) |
| `pharn-loop run "<task>"`: one task to a green branch                           | built ([record](./measurements/real-run-2026-12-20.md)) |
| A worktree and a branch per run, a commit per iteration, one squashed commit    | built ([test](./test/driver/worktree.test.ts)) |
| `pharn-loop clean [<id>]`: stopped runs' worktrees, refs and state; `--dry-run` | built ([test](./test/driver/worktree.test.ts)) |
| A setup command run in the run's worktree before the entry gate and before each later round | built ([test](./test/driver/worktree.test.ts)) |
| Run state under the git directory, nothing in the work tree                     | built ([test](./test/driver/transitions.test.ts)) |
| The run's state is sealed outside the repository: `resume`, `answer`, `clean` and `status` refuse one that something else rewrote, and `run` refuses where it cannot make the seal | built ([test](./test/driver/state-seal.test.ts), [measurement](./measurements/claude-code-state-reach.md)) |
| The driver commits a turn on the run's branch alone, whatever branch HEAD names, goes on with a turn that goes back to a branch on which an earlier one committed everything, and neither commits nor squashes where that would move another branch of the repository too | built ([test](./test/driver/worktree.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| Gate timeouts measured on the base commit, not fixed                            | built ([test](./test/driver/gate.test.ts)) |
| Gate commands found in a Node project's `package.json` at the base commit       | built ([test](./test/driver/gate.test.ts)) |
| One prompt template per kind of turn, for every agent, within a byte budget     | built ([test](./test/unit/prompt.test.ts)) |
| A fix loop that gives the agent only what is red, with an iteration cap         | built ([test](./test/driver/fix-loop.test.ts)) |
| A closed list of stops and causes, shown by `pharn-loop status`; a stop on something the driver could not read or compare says why | built ([test](./test/unit/stops.test.ts), [why](./test/driver/transitions.test.ts)) |
| One configuration file with a schema, and a command-line form for every key but the two that lower the gate, `strictTestIntegrity` and `gateSandbox` | built ([test](./test/unit/config.test.ts)) |
| Tasks from an argument, a file or standard input, with their acceptance criteria | built ([test](./test/driver/task-input.test.ts)) |
| Where a run executes (`local`, `ci`, `hosted`) and whether it is unattended, fixed at entry and shown by `status` | built ([test](./test/driver/place.test.ts)) |
| A run on a developer's host starts only with `--accept-host-execution` or a recorded acceptance | built ([test](./test/driver/place.test.ts)) |
| A person accepts host execution once per repository: `pharn-loop host accept`, `revoke` and `status` | built ([test](./test/driver/host-acceptance.test.ts)) |
| git 2.36.0 or later: `run` refuses an older or unreadable one on the `PATH`, and `resume`, `answer` and `clean` one the run started with (`clean` when the `PATH` has no newer one), before they change anything | built ([test](./test/driver/worktree.test.ts), [`host` needs none](./test/driver/host-acceptance.test.ts), [measurement](./measurements/git-minimum.md)) |

## Agents

| Feature                                                      | Status  |
| ------------------------------------------------------------ | ------- |
| Claude Code adapter                                          | built ([test](./test/driver/adapters.test.ts)) |
| Codex CLI adapter                                            | built ([test](./test/driver/adapters.test.ts)) |
| A command template for any other headless agent              | built ([test](./test/driver/adapters.test.ts)) |
| The model the run asks for, passed to every agent            | built ([test](./test/driver/adapters.test.ts)) |
| A time limit per agent turn that kills its process group     | built ([test](./test/fixtures/agent-port.test.ts)) |
| What an agent turn, the setup command, a gate command, the check or a filter at the driver's commit leaves running is ended, in whatever process group or session it is; what cannot be told from a person's process is named and stops the run ([what a look can miss](./docs/LIMITS.md#the-driver-today)) | built ([test](./test/fixtures/step-left-running.test.ts), [mark](./test/fixtures/left-running.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/left-running.md)) |
| The driver's commit of a turn has a limit of 30 minutes, and SIGINT, SIGTERM or SIGHUP to the driver ends its git and the filter it runs | built ([test](./test/fixtures/git-run.test.ts), [signal](./test/driver/resume.test.ts)) |
| Once the run has its worktree, any other git of the driver that may start Git LFS or git-crypt in the run's worktree, or that lists or records its files by a `.gitignore` or a `.gitattributes` there, has a limit of 30 minutes, and ends with the filter it runs when the driver does, by whatever signal (not the gits of the check, nor those that read git's settings, [limits](./docs/LIMITS.md#the-driver-today)) | built ([test](./test/fixtures/supervised-git.test.ts), [signal](./test/driver/resume.test.ts)) |
| A clean filter that fails on a file the run changed, or that a turn put under it, when the driver commits the turn, stops the run, `required` or not (not a file the turn commits inside a submodule, [CORE-1604](https://linear.app/pharn-dev/issue/CORE-1604)), and so does one the turn stages as it is and leaves off the disk | built ([test](./test/fixtures/git-run.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| A file that only a clean filter would change, and no turn did, is delivered as the base holds it; one a turn puts under a filter is delivered converted | built ([test](./test/fixtures/git-run.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| Claude Code 2.1.314 or later: an older or unreadable one stops a run at entry, and `resume` and `answer` refuse it | built ([test](./test/driver/adapters.test.ts), [measurement](./measurements/claude-code-write-limit.md)) |
| Claude Code runs no hook of the repository, the user or a plugin in an agent turn | built ([test](./test/driver/adapters.test.ts), [measurement](./measurements/claude-code-hooks.md)) |
| Gemini CLI, Copilot CLI, Grok and Cursor adapters            | planned |
| An agent table generated from real runs, with a weekly smoke | planned |

## A gate the run cannot game

| Feature                                                                   | Status  |
| ------------------------------------------------------------------------- | ------- |
| pharn-guard at a pinned version after the project's commands, with the base | built ([test](./test/driver/gate.test.ts)) |
| pharn-guard reads the run through a git directory made for the check, and its pass counts only when git showed it the text of the source files the run changed, but for those the base itself marks | built ([test](./test/fixtures/git-dir.test.ts), [test](./test/fixtures/hidden-text.test.ts)) |
| The gate's and the loop's configuration read from the base commit         | built ([test](./test/driver/config.test.ts)) |
| Test integrity in block mode with the strict policy: a deleted, skipped or loosened test is red | built ([test](./test/driver/test-integrity.test.ts)) |
| Swap check: a run whose new and changed tests all pass on the base code too stops for a person, where [it can run them](./docs/gate.md#the-swap-check) | built ([test](./test/driver/swap.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| Test-first: a test turn whose tests the driver sees fail before the build | built ([test](./test/driver/test-first.test.ts)) |
| A changed gate command, a package script it or the setup command calls, a file the setup command reaches, an install script of any `package.json` the setup command's install runs, in a checked-out submodule too, a tool's `package.json` key or a gate file stops the run | built ([test](./test/driver/gate-definition.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| A coverage report counts only when it was written for the files the run changed, not copied from the base, and names them as the commit does | built ([test](./test/driver/coverage-copy.test.ts)) |
| A gate command that changes or writes a file git does not ignore, a report the run names included, or leaves HEAD moved when it exits, stops the run | built ([test](./test/driver/gate-changes-files.test.ts)) |
| Each gate command runs in a sandbox that keeps it from moving the work tree's directories and those above it, or mounting over them: `sandbox-exec` on macOS, bubblewrap on Linux; only the base's configuration turns it off | built ([test](./test/driver/gate-sandbox.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/gate-directory-moves.md)) |
| A run starts from the base alone, whatever a program of git's configuration wrote or left running when `run` made the worktree (not a process an earlier start refused to start beside, a [limit](./docs/LIMITS.md#the-driver-today)) | built ([test](./test/driver/start-alone.test.ts), [mark](./test/fixtures/left-running.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/run-start.md)) |
| Each round starts from the turn's commit alone: a file a turn left that its commit does not hold does not reach the gate (not yet: a file outside the worktree, [CORE-735](https://linear.app/pharn-dev/issue/CORE-735); the gate files git ignores stay for the round, held against a record) | built ([test](./test/driver/commit-alone.test.ts), [measurement](./measurements/clean-rounds.md)) |
| The run's worktree holds every file of the base, and each round every file of the turn's commit, whatever sparse checkout yours has | built ([test](./test/driver/commit-alone.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/sparse-partial-clone.md)) |
| A round's checkout holds the turn's commit: it runs no filter but Git LFS and git-crypt, as recorded before the first step, whatever configuration defines another, so Git LFS installed with `--local` and git-crypt work, and a file it writes otherwise than the commit holds it, or that git would then record otherwise, stops the run, in a submodule the run moved too; one the setup command leaves so in any checked-out submodule, and not so just before the first agent turn, makes the round red | built ([test](./test/fixtures/check-out-alone.test.ts), [filters](./test/fixtures/conversions.test.ts), [Git LFS](./test/fixtures/git-lfs.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| `run` refuses, before any agent turn and with what to do, a base whose checkout no round would take: converted by an attribute, a filter or a setting its own `.gitattributes` do not hold, or recorded otherwise by git once checked out, with no filter but Git LFS and git-crypt, or that holds a secret in plaintext under git-crypt | built ([test](./test/driver/worktree.test.ts), [fixtures](./test/fixtures/git-run.test.ts)) |
| A turn that leaves files in a submodule its commit does not record is red before the gate | built ([test](./test/driver/submodules.test.ts)) |
| A turn that moves, adds or empties a submodule and leaves it not checked out, or sets a sparse checkout in one, is red before the gate | built ([test](./test/driver/submodules.test.ts), [cheat set](./test/driver/cheat-set.test.ts)) |
| The setup command starts no program an agent turn named in a submodule's git directory: each round makes that directory again as git clones it, with its commits | built ([test](./test/fixtures/submodule-repositories.test.ts), [the round](./test/fixtures/check-out-alone.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| A turn, a later setup command or a gate command that changes the repository's hooks, git settings or replace refs, or names a file of the commit in `.git/info/exclude`, stops the run, by name, before the next command starts, but for a hook that git ignores in the run's worktree, which the next round removes (a limit: a file of the commit that a hook runs, [CORE-1609](https://linear.app/pharn-dev/issue/CORE-1609)) | built ([test](./test/fixtures/git-settings.test.ts), [a run](./test/driver/gate-definition.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/git-settings-writers.md)) |
| A branch, tag or remote-tracking ref that an agent turn, a later setup command or a gate command leaves holding part of the run's change stops the run, by name, so a gate command that checks only what changed since that ref is not fooled; the next `run` asks about one that is still there, and holds its own change against where an earlier run, or one beside it, found each ref; the summary names the other branches and tags that moved, at most 20 (not yet: another object stored under a commit's id, or another commit written for a tag in `packed-refs`, [CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638), a file put back as an old commit had it, [CORE-1656](https://linear.app/pharn-dev/issue/CORE-1656), and a new `origin/HEAD`, [CORE-1658](https://linear.app/pharn-dev/issue/CORE-1658)) | built ([test](./test/fixtures/refs.test.ts), [a run](./test/driver/gate-definition.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/ref-writers.md)) |
| The git of the setup and gate commands reads no commit-graph file, which a turn or a test can forge so that git shows a commit with another tree (not yet: a tool that starts git without the variables it was given, [CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638)) | built ([test](./test/fixtures/command-ports.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/commit-graph.md)) |
| What is not as an earlier run, or one beside it, found it of the repository's hooks and git settings, or what that run left running, keeps the next `run` from starting, and one at its entry from its first agent turn, by name, until it is undone or `pharn-loop git-settings accept` takes it as the person's (not yet: the `config.worktree` of the linked worktree it starts from, or of its own, [CORE-1631](https://linear.app/pharn-dev/issue/CORE-1631), and a gate file git ignores that such a hook, or a turn of the run beside it, wrote in its worktree while it was at its entry, [CORE-1930](https://linear.app/pharn-dev/issue/CORE-1930)) | built ([test](./test/fixtures/left-settings.test.ts), [runs](./test/driver/left-settings.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| `run` refuses, before it makes anything and with what to do, a base of which the repository stores another content under an id, in any copy, or that a commit-graph gives another tree | built ([test](./test/fixtures/shown.test.ts), [runs](./test/driver/forged-base.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/run-start.md)) |
| A turn whose commit does not descend from the commit the step before it left stops the run, and a check whose HEAD does not descend from its base is not judged | built ([test](./test/driver/worktree.test.ts), [test](./test/fixtures/pharn-guard.test.ts)) |
| The round's checkout and the check read a copy of the run's objects that git wrote from their content: an object whose content is not its id, or that the repository does not hold, stops the run | built ([test](./test/driver/cheat-set.test.ts), [test](./test/fixtures/objects.test.ts), [measurement](./measurements/object-copy.md)) |
| What the driver compares after each step it reads from such a copy of the commits and trees, and it hashes each `package.json` it compares | built ([test](./test/driver/cheat-set.test.ts), [test](./test/fixtures/comparisons-read-a-copy.test.ts), [measurement](./measurements/object-copy.md)) |
| What the driver checks out, reads back and compares inside a submodule it reads from such a copy of the submodule's own objects | built ([test](./test/driver/cheat-set.test.ts), [test](./test/fixtures/submodule-objects.test.ts), [measurement](./measurements/object-copy.md)) |
| Once `run` has made the worktree, no git of the driver fetches | built ([test](./test/driver/no-fetch-after-turn.test.ts), [programs](./test/fixtures/no-lazy-fetch.test.ts)) |
| A green run whose repository would show you other code than the gate judged stops: the driver looks before the run's branch moves to the squash | built ([test](./test/driver/after-green.test.ts), [forms](./test/fixtures/shown.test.ts), [cheats](./test/driver/cheat-set.test.ts), [measurement](./measurements/after-green.md)) |
| A protected path stops the run for a person                               | planned |
| The git that judges a run is the one `run` finds outside any run's worktree, kept in the run's state; `resume`, `answer`, `clean` and `status` find the repository without starting a git, then run that one | built ([test](./test/fixtures/git-program.test.ts), [the lookup](./test/fixtures/repository.test.ts), [cheat set](./test/driver/cheat-set.test.ts)) |
| A program in the `node_modules/.bin` of the checkout, or of a directory above it, stands in for no other of a run, except where a gate command runs `npm run`; one that a turn commits in a `node_modules/.bin` stops the run | built ([test](./test/fixtures/git-program.test.ts), [a run](./test/driver/gate-definition.test.ts), [cheats](./test/driver/cheat-set.test.ts)) |
| A cheat fixture set that runs in CI                                       | built ([test](./test/driver/cheat-set.test.ts)) |
| End-to-end tests and screenshots as a gate for UI changes                 | planned |

## Beyond one run

| Feature                                                                     | Status  |
| --------------------------------------------------------------------------- | ------- |
| A reviewer session that starts only on a signal from the diff               | planned |
| A review switch: on signals, always or never                                | planned |
| Questions instead of code when the task is unclear, then `pharn-loop answer` | built ([test](./test/driver/questions.test.ts)) |
| An unattended run states its assumptions instead of asking, in the pull request description | planned |
| `pharn-loop plan`: a large task split into tasks for the queue              | planned |
| A draft pull request with the task contract in its description              | planned |
| `pharn-loop fix`: a fix task to a draft pull request, failing test first    | planned |
| A queue with limits for concurrency and spend                               | planned |
| Tasks from GitHub and Linear issues                                         | planned |
| `--sandbox`: the whole run in a container, with a limited network           | planned |
| Workflow templates that run a task or a fix in CI                           | planned |
| Run summaries uploaded to pharn.dev, off by default                         | planned |
| GitLab: merge requests, a CI template, issues                               | planned |

## Evidence

| Feature                                                        | Status  |
| -------------------------------------------------------------- | ------- |
| A benchmark: the loop against a bare agent on the same tasks   | planned |
| The in-loop cheat rate, measured under a rule written first    | planned |
