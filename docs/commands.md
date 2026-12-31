# Commands

`pharn-loop --help` prints the full reference. This page is the short one.

| Command                                | What it does                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `init --agent <agent>`                 | Set the repository up: configuration, pinned version, one skill per agent.          |
| `init --new --agent <agent>`           | The same, with a small Node project to [start from](./quick-start.md#start-a-new-project), where there is no code. |
| `init --check`                         | Say what differs from what this version writes, and write nothing.                  |
| `host accept`, `status`, `revoke`      | [Accept](./where-it-runs.md) that runs execute on this machine, show it, take it back. |
| `run "<task>"`                         | Start a run.                                                                        |
| `run --task-file <file>`, `run -`      | The same, with the task from a file or from standard input.                         |
| `status [<id>]`                        | Show a run and how it stopped. Without an id, the latest.                           |
| `answer <id> "<answers>"`              | Answer the agent's questions and go on. Also `--answer-file <file>`, or `-`.        |
| `resume <id>`                          | Continue a run whose driver was killed, or whose `status` says to resume it.        |
| `clean [<id>]`                         | Remove stopped runs and keep their branches. `--dry-run` only says what it would do. |
| `git-settings accept`                  | Take a changed Git hook, setting or ref as yours, after [`run` refused](./stops.md#run-refuses-to-start-after-an-earlier-run). |

`run`, `answer` and `resume` stay in the foreground until the run stops. Start them in the background if you
want your terminal back. Runs in one repository can go on side by side.

## Options of `run`

Each one is also a key in the [configuration file](./configuration.md#keys), where the defaults are, except
for the two marked with a star.

| Option                                             | What it sets                                       |
| -------------------------------------------------- | -------------------------------------------------- |
| `--task-file <file>` *                             | The file that holds the task.                      |
| `--accept-host-execution` *                        | Accept this machine for this run only.             |
| `--agent`, `--agent-command`, `--model`            | Which [agent](./agents.md) builds the change.      |
| `--agent-timeout`, `--max-iter`                    | How long one turn may take, and how many there are. |
| `--gate`, `--setup`, `--gate-file`                 | What the [gate](./gate.md) runs and guards.        |
| `--coverage`, `--junit`                            | The reports your checks write.                     |
| `--gate-timeout`, `--gate-floor`                   | How long a check may take.                         |
| `--test-first auto\|always\|never`                 | Whether the test comes first.                      |

## The task

UTF-8 text of at most 65536 bytes. Its checklist items (`- [ ] ...`) are its acceptance criteria, at most
16. A task that starts with `-` goes after `--`.

## Exit codes

| Code | Meaning                                                                       |
| ---- | ----------------------------------------------------------------------------- |
| 0    | The run is green, or the command did its work.                                |
| 1    | The run [stopped for another reason](./stops.md), or it could not start. Also: a green run could not be squashed, `init --check` found a difference, or `host status` found no acceptance. |
| 2    | The command line or the configuration file has a mistake, or `run` found no gate command.                     |
