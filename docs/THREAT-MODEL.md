# pharn-loop: Threat model

> **Status:** draft of the design. The loop is not built, so every control below is planned. A
> control counts only when it names the test or fixture that proves it. This document is changed by
> a person: an agent may propose text and may not merge it.

## What is protected

- **The repository.** Its history, its default branch, its CI and agent configuration.
- **The gate's verdict.** Green must mean the checks passed as the base commit defined them.
- **Credentials in the run.** The agent's key, a token for the code host, a tracker key, an upload
  token for pharn.dev.
- **The host** the run executes on.

## From whom

- **The author of a task or an issue**, who may plant instructions in its text.
- **A dependency or a file in the repository** that carries instructions or runs code in the gate.
- **The agent itself**, when it follows planted instructions or takes a shortcut to green.

## Ways in, and the planned control

| Input                          | Risk                                           | Control                                                                 |
| ------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------- |
| Task text, issue text          | Instructions to the agent or the driver        | The driver treats it as data. It cannot stop the agent from reading it. |
| Fix task file                  | Instructions in a path or a name               | Validated against a schema. Passed on as quoted data.                   |
| pharn-guard report             | A hostile message field                        | Only validated fields are read.                                         |
| Gate output                    | Text that claims the run passed                | The exit code decides, never the text.                                  |
| Gate output                    | Instructions to the agent: a fix turn's prompt holds the end of what a red command printed | Bounded, and only from red commands. The driver treats it as data. It cannot stop the agent from reading it. |
| Gate output                    | A secret a red command printed reaches the agent and its provider | Only the end of red output is kept, in a file the user alone can read. Nothing looks for secrets in it. |
| Gate commands                  | Their text reaches the agent and its provider in every prompt: a secret written in one, or instructions in a `package.json` script | Taken from `--gate` or the base commit's `package.json`, never the work tree. Each is one quoted line. Nothing looks for secrets in them. |
| pharn-guard fix object         | Instructions to the agent in a hint or a path  | Only the fields of the schema, as one line of JSON, and only of what made the check fail. |
| Agent message, reviewer answer | Text that asks the driver to act               | Only validated fields are read. The text is shown, never executed.      |
| Agent configuration in the repository (`.mcp.json`) | An MCP server it names is a command the agent's CLI starts on the host when the session starts, whether or not the agent calls it: outside the agent's sandbox, with the network and the user's environment and credentials. Claude Code's `claude -p` starts them with no question, even in a folder never trusted. | The Claude Code adapter passes `--strict-mcp-config` and no `--mcp-config`, checked on its arguments ([test](../test/driver/adapters.test.ts)); that Claude Code then starts no MCP server is [measured](../measurements/claude-code-mcp.md) on 2.1.341, again on every pull request that changes the adapter (`Claude Code MCP` workflow). Where an organization deploys a `managed-mcp.json`, Claude Code exits when given that flag: the adapter leaves it out ([test](../test/unit/agents.test.ts)), and only the file's servers start, measured on Linux in the same workflow. Codex CLI loads no project configuration it does not trust. A command template limits nothing. |
| Configuration                  | The run edits its own limits or its gate       | Read from the base commit. A changed gate command stops the run.        |
| The diff                       | Edits to agent instructions, CI or hooks       | Protected paths stop the run for a person.                              |
| The diff                       | Edits to the command or config `init` wrote    | The same protected paths. A run cannot edit how it is started.          |
| The diff                       | A weakened test, a lowered threshold           | pharn-guard in block mode, and the swap check.                          |
| Workflow input                 | Shell injection through a task text            | Inputs reach the driver as a file or a variable, never in a command.    |
| Where the run executes         | The agent's code, in its turns and in the gate commands, runs on a developer's host with their files, network and credentials, which the gate does not see | Fixed at entry from the environment `run` was started with: only a GitHub-hosted runner (`GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`) is `ci`; any other place is `local` and starts only with `--accept-host-execution`, which no file of the repository can give; without it nothing is made and no agent starts ([test](../test/driver/place.test.ts)). Whoever starts `run`, and what sets their environment (an agent's project settings among them), can make a host read as `ci`: this binds an honest operator, and is no sandbox. |

## Not handled

- An agent that obeys planted text inside its own session. The gate judges the result, not the
  session.
- Code the gate runs that writes outside git or calls the network, when the run is not in a sandbox.
- A credential that the run can read being sent out by code the gate runs. A sandbox with a limited
  network narrows this.
- A leaked upload token. It can store a false run record for one repository. It can read nothing
  and changes no verdict.
- A person with write access who merges a bad pull request.

## Reporting

See [`SECURITY.md`](../SECURITY.md).
