# pharn-loop: Limits

> **Status:** design. Only the driver's state machine and its run state are built, so no guarantee
> below is enforced today. Each guarantee gets the name of its check and of the fixture that proves
> it when that check ships. What the driver does until then is under
> [The driver today](#the-driver-today).

## What a green run is meant to guarantee

- The project's own gate commands passed on the run's commits.
- pharn-gate (today published as `pharn-ci`) passed on the diff against the base commit: the share
  of new lines run by tests is at or above the threshold the project set, and no test was deleted,
  skipped or loosened to get there.
- The gate was configured by the base commit, not by the run.
- The gate commands are the ones the base commit defined.
- The run's tests are not known to miss the change. If the tests the run added or changed ran on
  the base code and all passed there, the run is not green.
- The branch holds the code change and no file of the loop.

## What a green run does not guarantee

- **The change is what was meant.** A change can pass every check and miss the intent of the task.
- **The tests assert the right thing.** A test that fails on the old code and passes on the new one
  proves a difference, not correctness.
- **A new test was shown to fail on the old code.** A run can be green without that proof: when it
  changed no test, or when its new tests cannot load on the base code, which is normal for
  brand-new code. The summary then says the proof is missing.
- **Nothing happened outside git.** The gate commands run code the agent just wrote. The gate reads
  the diff. It does not see files written elsewhere, network calls or what was read from the
  environment.
- **Secrets stayed secret.** A credential that the run can read, the agent's own key included, can
  be read by code the gate runs. A sandbox limits this. It does not remove it.
- **The agent ignored hostile text.** The driver follows no text it reads. It cannot stop an agent
  from following text in a task, an issue or a file.
- **A fix is fixed in production.** A fix run proves a failing test and a green gate.

## The driver today

`pharn-loop run` works, with interim parts that later tasks replace:

- **Green means the `--gate` commands exited 0.** pharn-gate is not called yet, so nothing checks
  coverage or test integrity, and the gate commands come from the command line, not from the base
  commit.
- **The run works in the current checkout.** It refuses to start when the work tree has any change,
  untracked files included, and while another run in the same repository is running: one driver at
  a time holds a lock under the git directory. The agent's changes stay in the work tree,
  uncommitted: there is no worktree, branch or commit per run yet.
- **A resumed run needs the work tree its last step left.** The driver records HEAD and the work
  tree's tree id after every step. Before it runs the next step, or runs again a gate command that
  did not finish, `pharn-loop resume` refuses when either has changed since, for example after
  `git stash`, a commit or another run, and refuses while another run is running. The tree id covers
  tracked and untracked files, files marked assume-unchanged or skip-worktree, files present outside
  a sparse checkout's definition (this needs git 2.34 or later; an older git stops the run), and the
  files of checked-out submodules. It leaves out ignored files: a change to one, such as a `.env.test`, goes
  unseen, and the gate command runs again with it. If the driver is killed while an agent turn
  runs, resume runs nothing: the turn may have committed, so its record takes HEAD and the tree as
  resume finds them, and the run stops.
- **A step's command waits for its process id to be recorded.** The driver starts the shell, records
  its process id, and only then lets the command run. If that write fails, the driver stops before
  the command runs; if the driver is killed in between, the shell exits without running it. A
  resume runs such a step, agent turn or gate command, as one that never started. The command does
  not see the descriptor the shell waits on: it is closed before the command runs.
- **`--agent` and `--gate` are shell commands** run with `sh -c`, in the repository's top directory,
  with your environment. The agent gets the prompt on its standard input. Nothing limits what the
  agent can read or change, and there is no permission mode: run it only where that is acceptable.
- **No time limit.** A hung agent or gate command holds the run until you kill it.
- **A running driver is known by its process id and start time.** A process counts as alive while
  a process with the recorded id and the recorded start time exists and has not ended. `run` and
  `resume` refuse while the driver of another unfinished run, or the process of its step, is alive;
  `resume` also waits for the process of its own interrupted step. `status` names that process
  while it runs, with its step, and tells you to resume only once it has ended. The start time is
  read from `/proc` or from `ps`. Where neither can be read, the id alone counts, and an id the system
  has reused for another process makes them refuse wrongly: the message names the id, so you can
  check it.
- **A run takes at most 16 `--gate` commands**, so the prompt of a fix turn stays within its
  budget.
- **The run's state is never removed.** It holds the task text and the prompts, in a directory only
  your user can read, under `$(git rev-parse --git-common-dir)/pharn-loop/runs/` (`.git/` in the
  main work tree, the main repository's `.git/` in a linked worktree). Delete it by hand;
  `pharn-loop clean` is planned.

## Where a run may execute

An unattended run belongs in a container or a CI job. On a developer's host it needs an explicit
flag, and the summary records it.

## Platforms

macOS and Linux. On Windows, through WSL.
