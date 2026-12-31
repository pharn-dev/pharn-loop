# How a run works

![A run: test, build, gate, commit.](../assets/demo.gif)

The recording above is one real run with its output shortened. A script played the agent, so the run can
be repeated.

A program drives the run. It starts the agent, runs your checks and decides what comes next from exit
codes, from fields it checked against a schema, and from Git. It never asks a model what to do.

## The steps

1. **Start.** The run gets its own worktree, outside your repository, and a branch named
   `pharn-loop/<task>-<id>`. Your checkout is not touched. Changes you have not committed are not part of
   the run.
2. **Check the starting point.** The gate runs once before any agent. If your tests are red already, the
   run stops here.
3. **Test**, when `junit` is set. The agent writes tests for the task and nothing else. At least one must
   fail.
4. **Build.** The agent makes the change. The driver commits the result.
5. **Gate.** The worktree is reset to that commit. Your checks run, then Pharn Guard.
6. **Red?** The agent gets the task again with what failed. Steps 4 to 6 repeat until the gate is green or
   the run has used its limit, 3 build turns by default.
7. **Do the tests see the change?** The tests the run changed are run on the old code. If they all pass there
   too, the run stops for you ([the swap check](./gate.md#the-swap-check)).
8. **Green.** The run's commits become one commit on its branch. Nothing is pushed.

## The test comes first

The test step is there when your test command writes a JUnit report that `junit` names, and at least one
test ran on the starting commit. It costs one more agent session. The summary says whether it ran:

```text
testFirst: red, 1 by an assertion
```

The agent may also answer that the task has no behaviour to test, and the run goes on to the build.
`--test-first never` turns the step off. `--test-first always` stops a run that has no test command.

A test that fails before the change and passes after it shows a difference. It does not show that the
test asks for the right thing. Read the tests as you read the code.

## Each round starts clean

Before the gate runs, the driver removes every file from the worktree that the commit does not hold,
ignored files included. Then it runs your `setup` command again. A package the agent installed but did not
record is gone, so the gate goes red, as it would in a new clone.

So `setup` must be a command that can run twice: `createdb app || true`, not `createdb app`. Start a
service the gate needs, such as a database, before the run. What `setup` leaves running is ended.

## What the agent is told

The prompt is short and the same for every agent: the task, its acceptance criteria, the gate's commands,
the turn's number and its time limit. After a red gate it also holds the end of each failed command's
output, or Pharn Guard's fix hints.

The gate's commands and their output reach the agent and its provider. Do not write a secret in a command
or let one print it.

## When the task is unclear

The agent may change nothing and ask 1 to 5 questions instead. The run stops, and `status` shows them.
Answer and it goes on:

```bash
npx pharn-loop answer <id> "Limit by IP address, 5 tries a minute"
```

A run takes one round of questions. An agent you start with `--agent-command` cannot ask.

## Where things are kept

- The run's state, prompts, reports and transcripts: under your repository's Git directory, in
  `pharn-loop/runs/<id>`. Never in a commit.
- The worktree: under `~/.local/state/pharn-loop`, or `$XDG_STATE_HOME/pharn-loop`.
- The state's digest, its seal, and a record of the hooks, Git settings and refs the run found: in
  `~/.local/state/pharn-loop/seals` of your account's home, whatever `HOME` or `XDG_STATE_HOME` says.

`pharn-loop clean` removes all of it once a run has stopped, but for the record, which the next `run`
reads. [Architecture](../ARCHITECTURE.md) has every detail of a run.
