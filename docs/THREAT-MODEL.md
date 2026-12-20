# pharn-loop: Threat model

> **Status:** the loop is built in part. A control counts only when it names the test or fixture that
> proves it. One marked planned is not built, and nothing enforces it today. What a built control
> misses is in its row or in [`LIMITS.md`](./LIMITS.md#the-driver-today). This document is changed by
> a person: an agent may propose text and may not merge it.

## What is protected

- **The repository.** Its history, its default branch, its CI and agent configuration.
- **The gate's verdict.** Green must mean the checks passed as the base commit defined them.
- **Credentials in the run.** The agent's key, and whatever else the environment `run` was started
  with holds: the agent and the gate commands get it. Planned, with the parts that will use them: a
  token for the code host, a tracker key, an upload token for pharn.dev.
- **The host** the run executes on.

## From whom

- **The author of a task or an issue**, who may plant instructions in its text.
- **A dependency or a file in the repository** that carries instructions or runs code in the gate.
- **The agent itself**, when it follows planted instructions or takes a shortcut to green.

## Ways in, and the control

| Input                          | Risk                                           | Control                                                                 |
| ------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------- |
| Task text, issue text          | Instructions to the agent or the driver        | The driver treats it as data: it goes into the run's state and the prompt, a slug of it names the run's branch, and it reaches no shell ([test](../test/driver/task-input.test.ts)). It cannot stop the agent from reading it. Planned: tasks read from issues. |
| Fix task file                  | Instructions in a path or a name               | Planned, with `pharn-loop fix`: validated against a schema, and passed on as quoted data. |
| pharn-guard report             | A hostile message field                        | Only named fields are read ([test](../test/fixtures/pharn-guard.test.ts)). A message's text is not one of them; no test plants a hostile one. The report as a whole is not validated against pharn-guard's schema. The exit code says whether the check is red. The driver decides two things from the fields: that the base has no change to measure, and that a fix needs a person. It passes on the fix objects to the next fix turn (below), and the findings that only warned to the summary. |
| Gate output                    | Text that claims the run passed                | The exit code decides, never the text: the driver's core matches no text ([test](../test/unit/driver-boundary.test.ts)). Two kinds of report the commands write count too. A round with no coverage report of its own is red ([test](../test/driver/gate.test.ts)), and so is one whose report was copied from the base, in the forms [`LIMITS.md`](./LIMITS.md#the-driver-today) describes ([test](../test/driver/coverage-copy.test.ts)). Test-first counts red tests in the JUnit report, by each failure's class or by fixed markers in its text ([test](../test/unit/junit.test.ts)). Code the gate runs can forge either report. |
| Gate output                    | Instructions to the agent: a fix turn's prompt holds the end of what a red command printed | Bounded, and only from red commands ([test](../test/driver/fix-loop.test.ts)). The driver treats it as data. It cannot stop the agent from reading it. |
| Gate output                    | A secret a red command printed reaches the agent and its provider | The run's state keeps only the end of red output, in a file the user alone can read ([test](../test/driver/fix-loop.test.ts)). `run` also prints all output as it comes, green too, and the skill `init` installs sends that to a log. Nothing looks for secrets in either. |
| Gate commands                  | Their text reaches the agent and its provider in every prompt: a secret written in one, or instructions in a `package.json` script | Taken from `--gate`, or from the base commit's `.pharn/loop.json` ([test](../test/driver/config.test.ts)) or `package.json` ([test](../test/driver/gate.test.ts)), never the work tree. Each is one quoted line ([test](../test/unit/prompt.test.ts)). Nothing looks for secrets in them. |
| pharn-guard fix object         | Instructions to the agent in a hint or a path  | Only the fields of the schema, as one line of JSON, and only of what made the check fail ([test](../test/fixtures/pharn-guard.test.ts)). The hint and the path still reach the agent. |
| Agent message, reviewer answer | Text that asks the driver to act               | The driver acts on two replies only, each a whole message valid against the reply's schema ([test](../test/unit/reply.test.ts)) from a turn that left the work tree as it was: a build turn's questions stop the run for a person ([test](../test/driver/questions.test.ts)), and a test turn's answer that the task has no behaviour to test turns test-first off, on the agent's word, and the summary says so ([test](../test/driver/test-first.test.ts)). Any other message is recorded and decides nothing. No message reaches a command; [the test](../test/driver/gate.test.ts) shows it for a command template's output only. Planned: a reviewer's answer. |
| Agent configuration in the repository (`.mcp.json`, `.claude/settings.json`, the frontmatter of skills and subagents) | An MCP server or a hook it names is a command the agent's CLI starts on the host, whether or not the agent calls it: outside the agent's sandbox, with the network and the user's environment and credentials. Claude Code's `claude -p` starts those of `.mcp.json`, of the settings and of skills with no question, even in a folder never trusted; a subagent's need the folder trusted. Where such a command runs a script of the repository, an agent turn can edit the script, and the edit runs there in the same turn or at the next one, before the gate. | The Claude Code adapter passes `--strict-mcp-config` and no `--mcp-config`, checked on its arguments ([test](../test/driver/adapters.test.ts)); that Claude Code then starts no MCP server is [measured](../measurements/claude-code-mcp.md) on 2.1.341, again on every pull request that changes the adapter (`Claude Code MCP` workflow). Where an organization deploys a `managed-mcp.json`, Claude Code exits when given that flag: the adapter leaves it out ([test](../test/unit/agents.test.ts)), and only the file's servers start, measured on Linux in the same workflow. The adapter also passes `disableAllHooks` ([test](../test/driver/adapters.test.ts)), which the repository's settings cannot undo: Claude Code then runs no hook of the repository, the user or a plugin, [measured](../measurements/claude-code-hooks.md) on macOS on 2.1.314, 2.1.341 and 2.1.346 and, in the same workflow, on Linux on 2.1.314 and 2.1.341, with a script a turn had edited. An organization's hooks still run, and by Claude Code's documentation managed settings that hold `disableAllHooks: false` turn every hook back on. Not measured: the language server of a plugin, which runs outside the sandbox by the same documentation. Not closed ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)): the helper commands a repository's settings can name, such as `apiKeyHelper`, and their `env` block still lead Claude Code to run code outside the sandbox, a file a turn edited included ([`LIMITS.md`](./LIMITS.md#the-driver-today)). Codex CLI loads no project configuration it does not trust; in a repository the user marked trusted it starts the MCP servers of `.codex/config.toml`, and runs the hooks the user trusted, outside its sandbox, a script a turn edited included ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)). A command template limits nothing. |
| Configuration                  | The run edits its own limits or its gate       | Read from the base commit, never from the work tree; the command line wins over it ([test](../test/driver/config.test.ts)). A change to a script of the root `package.json` that a gate command reaches by name, to a key of the gate's tools there, or to a gate file stops the run ([test](../test/driver/gate-definition.test.ts)). Not compared, among others: a workspace's own `package.json`, a script the base does not define and the gate runs with `--if-present`, and a file that is neither on the default list of gate files nor in the project's `gateFiles` ([`LIMITS.md`](./LIMITS.md#the-driver-today)). |
| The diff                       | Edits to agent instructions, CI or hooks       | Planned: protected paths stop the run for a person. Today `protectedPaths` is accepted and not used ([test](../test/driver/config.test.ts)). One kind of edit is red already: pharn-guard's test integrity blocks a workflow edit that keeps CI from running the tests or ignores their failures, in the forms its signal TI11 blocks. No test here proves that yet. |
| The diff                       | Edits to the command or config `init` wrote    | Planned: the same protected paths, so that a run cannot edit how it is started. Today a run does not read its own edit to `.pharn/loop.json`, and the summary names it ([test](../test/driver/config.test.ts)). Nothing names an edit to the installed skill or the pinned version. Once merged, the next run starts from each of them. |
| The diff                       | A weakened test, a lowered threshold           | pharn-guard in block mode, with its configuration read from the base commit and a strict policy that only the base turns off ([test](../test/driver/test-integrity.test.ts)). The cheat set holds the planted cheats that stop the run, and the known gaps that still end green ([test](../test/driver/cheat-set.test.ts), [`LIMITS.md`](./LIMITS.md#the-driver-today)). Planned: the swap check, for a new test that also passes on the base code. |
| Workflow input                 | Shell injection through a task text            | `run` takes the task from a file or standard input, and it reaches no shell ([test](../test/driver/task-input.test.ts)). Planned: workflow templates, whose inputs reach the driver as a file or a variable, never in a command. |
| Where the run executes         | The agent's code, in its turns and in the gate commands, runs on a developer's host with their files, network and credentials, which the gate does not see | Fixed at entry from the environment `run` was started with: only a GitHub-hosted runner (`GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`) is `ci`; any other place is `local` and starts only with `--accept-host-execution`, which no file of the repository can give; without it nothing is made and no agent starts ([test](../test/driver/place.test.ts)). Whoever starts `run`, and what sets their environment (an agent's project settings among them), can make a host read as `ci`: this binds an honest operator, and is no sandbox. |

## Not handled

- An agent that obeys planted text inside its own session. The gate judges the result, not the
  session.
- Code the gate runs that writes outside git or calls the network: the driver runs the gate commands
  in no sandbox. `--sandbox` is planned.
- A credential that the run can read being sent out by code the gate runs. The planned sandbox, with
  a limited network, narrows this.
- A leaked upload token, once uploads are built: the loop uploads nothing today. As designed, it can
  store a false run record for one repository. It can read nothing and changes no verdict.
- A branch of the repository moved during a run, the default branch included. The gate commands run
  in no sandbox, and Claude Code's sandbox lets a command write the shared git directory
  ([README](../README.md#what-each-agent-can-reach)). The driver checks `HEAD` after each gate
  command and the run's own branch at the squash, and no other branch.
- A person with write access who merges a bad pull request.

## Reporting

See [`SECURITY.md`](../SECURITY.md).
