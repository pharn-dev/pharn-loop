# Why a run stopped

```bash
npx pharn-loop status        # the latest run
npx pharn-loop status <id>   # another one
```

The last line says how it stopped and why:

```text
stop: needs-person (gate-command-changed): build (iteration 1)
```

| Stop               | In short                                                    | Exit code |
| ------------------ | ----------------------------------------------------------- | --------- |
| `green`            | Everything passed. One commit waits on the run's branch.    | 0, or 1 when it could not be squashed |
| `cap`              | The run used all its build turns and is still red.          | 1         |
| `needs-person`     | Something needs your decision.                              | 1         |
| `blocked-at-entry` | The starting commit or the setup is not ready for a run.    | 1         |
| `terminal`         | A step broke, so the run could not go on.                   | 1         |

Exit code 2 means that the command line or the configuration file has a mistake, or that `run` found no gate command.

A stopped run keeps its branch and its worktree, so you can look at the work. Start a new run after you
fix the cause.

## `cap`

| Cause           | What happened                       | What to do                                                                   |
| --------------- | ----------------------------------- | ---------------------------------------------------------------------------- |
| `iteration-cap` | The last allowed turn was still red. | Look at the branch. Make the task smaller or clearer, or raise `--max-iter`. |

## `needs-person`

| Cause                        | What happened                                                            | What to do                                                                       |
| ---------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `task-unclear`               | The agent asked questions.                                               | `pharn-loop answer <id> "<answers>"`                                             |
| `gate-command-changed`       | A step changed a script, a setting, a hook, a ref or a file the gate depends on. | Read the change. If you want it, make it yourself and start a new run from there. |
| `gate-changed-files`         | A check wrote to a file Git does not ignore, or moved `HEAD`.            | Ignore the file, or use a check that does not write.                             |
| `review-requested`           | Pharn Guard says that only a person can accept the change.               | Review the branch.                                                               |
| `split-requested`            | Pharn Guard says that the change is too large.                           | Split the task.                                                                  |
| `non-test-change`            | The test turn changed a file that is not a test.                         | Read the change, then run again.                                                 |
| `tests-do-not-detect-change` | The test turn wrote no test, all its tests passed already, or [the run's changed tests also pass on the old code](./gate.md#the-swap-check). | Check that the work is not done yet. Say in the task what should change. After a swap check, read the tests: if they are right, as in a refactor, an upgraded package, or a change that a second test suite tests, take the branch yourself. |
| `tests-not-red`              | The new tests failed for the wrong reason: they do not load, for example. | Look at the test output, then run again.                                         |

## `blocked-at-entry`

No agent has started yet.

| Cause                         | What happened                                                       | What to do                                                             |
| ----------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `base-red`                    | A check, or Pharn Guard, fails on the starting commit.              | Fix it first. A package that is not found: set [`setup`](./quick-start.md#1-set-it-up). No project yet: [start one](./quick-start.md#start-a-new-project). The line that starts `next:` says which. |
| `base-unmeasured`             | A check did not finish in time.                                     | Raise `--gate-timeout` (30 minutes by default) or make it faster.      |
| `coverage-missing`            | The checks wrote no coverage report where `coverage` says.          | Correct the path, or turn coverage on in the test command.             |
| `setup-failed`                | The `setup` command failed, or it left a process running that may be yours. | Run it by hand in a new clone. When the stop names a process, start it before the run instead. |
| `gate-changed-at-entry`       | `setup` or a check changed something the gate depends on.           | Commit the change, or stop the command from making it.                 |
| `gate-changed-files-at-entry` | A check wrote to a file Git does not ignore.                        | Ignore the file, or use a check that does not write.                   |
| `agent-unsupported`           | The adapter refused [project settings](./agents.md#project-settings), or Claude Code is too old or its version cannot be read. | Update Claude Code or fix the named file and start a new run. |
| `no-test-command`             | `--test-first always` is set and no test command was found.         | Set `junit`, or use `--test-first auto`.                               |

## `terminal`

| Cause                    | What happened                                                     | What to do                                                                    |
| ------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `agent-failed`           | The agent exited with an error, its turn left a process running that may be yours, or the adapter refused [project settings](./agents.md#project-settings) before a turn. | For a settings refusal, fix the named file or the step that wrote it and start a new run. Otherwise start the agent by hand. Is it signed in? When the stop names a process, end it unless it is yours, then do what the line that starts `go on:` says: `pharn-loop resume <id>`, or start the run again. |
| `agent-timeout`          | Two turns hit the time limit.                                     | Make the task smaller, or raise `--agent-timeout`.                            |
| `gate-error`             | A check could not start, or it left a process running that may be yours. | Check that the command exists and that `setup` installs it. When the stop names a process, have the check stop it. |
| `check-error`            | Pharn Guard could not judge the run, in its check or in [the swap check](./gate.md#the-swap-check), or a process was left running there. | Read what it printed. After the swap check, the stop's line says why too.     |
| `git-error`              | A Git step failed, or left something the driver does not trust.   | Read the stop's line. It names the step and says why.                         |
| `report-error`           | A report could not be kept or removed.                            | Check the disk and the permissions.                                           |
| `interrupted-agent-turn` | The driver was killed while the agent worked.                     | Start a new run. The work it left is in the worktree.                         |

## The driver was killed

```bash
npx pharn-loop resume <id>
```

`resume` goes on where the run was. It cannot repeat an agent turn that was cut off.

## `run` refuses to start after an earlier run

A run that stopped or was killed may have left a changed Git hook, Git setting or ref in your repository.
`run` names each one. Undo it, or say that it is yours:

```bash
npx pharn-loop git-settings accept
```

When `run` cannot read what the earlier run found, it names none. `accept` then shows what is there and
takes all of it at once, so look first at your hooks and at `git --no-pager config --list --show-origin`.

A run can also stop because a ref holds part of its change and is not where an **earlier** run found it. The stop
says `changed since an earlier run recorded it`. That happens when the run merges what was fetched while the run before
it went on, or a new `main` or `origin/main` you made since. Look at the commit the ref leads to. If it is yours, the
same command takes it, and you can run it before such a task too.

## Clean up

```bash
npx pharn-loop clean --dry-run   # what it would remove
npx pharn-loop clean
```

It removes the worktrees and the state of stopped runs. It keeps their branches.
