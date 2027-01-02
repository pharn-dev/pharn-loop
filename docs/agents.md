# Agents

```bash
npx pharn-loop run "Add a rate limit to the login route" --agent codex
```

| Option                    | Agent                                                      |
| ------------------------- | ---------------------------------------------------------- |
| `--agent claude-code`     | Claude Code 2.1.314 or later                               |
| `--agent codex`           | Codex CLI, codex-cli 0.122.0 or later                      |
| `--agent-command "<cmd>"` | Any other agent that runs from a command, with no question |

Claude Code 2.1.341 and Codex CLI 0.170.0 each finished one real run
([record](../measurements/real-run-2026-12-20.md)). That is one run each, not a success rate.

Set the agent once with `agent` or `agentCommand` in [`.pharn/loop.json`](./configuration.md).

## Use another agent

```bash
npx pharn-loop run "Fix the date parser" --agent-command "my-agent --cwd {cwd} --prompt {prompt_file}"
```

`{prompt_file}` is the file that holds the prompt, `{cwd}` is the run's worktree and `{model}` is the
model. The prompt is also the command's standard input. The command runs with `sh -c`. Its output is not
read, so such an agent cannot ask questions.

## Choose a model

`--model <name>`, or `model` in `.pharn/loop.json`, is passed on to the agent. With neither, the agent picks
its own. pharn-loop does not check which model was used.

- The file's `model` goes with the file's agent. It is not read when the command line names the agent.
- A command template must hold `{model}` when you name a model with `--model`, and must not when you name none.
- The file's `model` is not used when the file's `agentCommand` has no `{model}`. `run` says so.

## Time limits and usage

A turn past its limit (`--agent-timeout`, 60 minutes by default) is killed with every process it started.
The gate judges what the first such turn left. The second ends the run.

Each turn's transcript is kept with the run's state. Usage the agent does not report is recorded as
`unknown`, never as 0.

## What each agent can reach

**Run a real agent in a CI job, or in a container you trust to hold none of your credentials.** Nothing
below keeps an agent from reading your files or your credentials.

Nothing below limits the gate either. The driver runs your checks, and with them the code the agent
wrote, as your user. The [gate's sandbox](./gate.md#the-sandbox) limits no read, no network and only a few
writes.

The driver commits every turn, so an agent does not need to commit.

### Claude Code

It may read, edit and write files and run Bash. Anything else that would ask you is denied.

**What is limited**

- **Writes.** Its file tools refuse to write outside the run's worktree. Bash commands run in Claude Code's
  sandbox (Seatbelt on macOS, bubblewrap and socat on Linux). They write only to the worktree, a temporary
  directory and the repository's shared Git directory, its hooks and config excepted.
- **Network.** Bash reaches only the hosts in `sandbox.network.allowedDomains` of your user or managed
  settings. There are none by default.
- **Project settings.** The adapter refuses [settings](#project-settings) that let helpers, environment
  variables or plugins start commands outside the sandbox.
- **MCP servers.** None start: not the repository's, yours, your plugins' or your claude.ai connectors. To
  use them, start Claude Code with `--agent-command`.
- **Hooks.** None run: not the repository's, those of its skills and subagents, your own or your plugins'
  ([why](../measurements/claude-code-hooks.md)).

`CLAUDE.md` and skills load as usual. Where the sandbox cannot start, the session fails. It does not go on
without one.

**What is not limited**

- **Reads.** Its Read tool reads any file your user can, credentials included. A Bash command is kept from
  the common credential locations, such as `~/.ssh`, and reads the rest of the machine.
- **Commands you let out.** A command that matches `sandbox.excludedCommands` in your user or managed
  settings runs outside the sandbox with no question. A repository's settings cannot add one.
- **Your organization's settings.** Its hooks still run, those of plugins it force-enables included.
  Managed settings with `disableAllHooks: false` turn every hook back on. A `managed-mcp.json` decides
  which MCP servers start.
- **Your branches.** The sandbox lets a command write the shared Git directory, so the agent can commit and
  can move any branch, yours included.

These limits need Claude Code 2.1.314 or later: 2.1.312
[created a file outside the worktree](../measurements/claude-code-write-limit.md). The driver reads the
version before the run's first step and stops the run on an older one.

### Codex CLI

It runs with its `workspace-write` sandbox and never asks.

**What is limited**

- **Writes.** Commands write in the worktree and in temporary directories, such as `/tmp`. The directories
  in your `sandbox_workspace_write.writable_roots` are not writable in a run. Codex cannot commit.
- **Network.** The adapter [disables network access](../measurements/codex-network.md) for sandboxed
  commands on every turn, even if you enabled it in `~/.codex/config.toml` or a trusted project's
  `.codex/config.toml`. Codex can still contact the model. Setup and gate commands keep their own
  network access.
- **Project settings.** The adapter refuses [project hooks, MCP servers, plugins and marketplaces](#project-settings)
  even in a trusted repository.
- **Rules.** None load, yours included: a rule that allows a command would run it outside the sandbox.

On Linux it needs bubblewrap or unprivileged user namespaces.

**What is not limited**

- **Reads.**
- **Your `~/.codex`.** `codex exec` loads its configuration, MCP servers and plugin hooks.

### Project settings

Version 0.4.0 lacks these checks and the Codex network override above.

A turn can edit a script that a helper, hook or server runs with your permissions. Before initial setup or a
version check, the Claude Code and Codex adapters check the run's worktree and the main checkout
when Git identifies one. They check again on `resume`, on `answer` and before each turn.
Later rounds can run setup and gate commands before the next settings check. The same
[checks](./LIMITS.md#the-driver-today) apply even if you trust the project or accepted host execution.

- **Claude Code** refuses `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`,
  `otelHeadersHelper`, `proxyAuthHelper`, `env`, `enabledPlugins`, `extraKnownMarketplaces` and
  `additionalMarketplaces` in either `.claude/settings.json` or `.claude/settings.local.json`.
- **Codex** refuses `.codex/hooks.json` and the top-level `hooks`, `mcp_servers`, `plugins` and
  `marketplaces` keys in `.codex/config.toml`.

A key alone suffices. This includes an empty environment, a disabled plugin or server and a hook
you have never trusted. The adapter does not predict which command will run. It leaves your personal
and managed settings alone. Project instructions and skills still load in an allowed project
([macOS measurement](../measurements/agent-settings.md)).

If the setting is in the recorded tree, remove it in a new commit and start a new run. Leave the
run's worktree intact. If setup created the file, fix setup. A refused `resume` or `answer` changes
nothing. You can retry after fixing a setting outside the recorded tree, for example a local
file in the main checkout. See [limits](./LIMITS.md#the-driver-today) before running code you don't trust.

### A command template

The driver limits nothing. The command runs with your environment and reaches whatever your user can.

## How each agent is started

| `--agent`                 | Command                                                                             | Why it asks nothing                           |
| ------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| `claude-code`             | `claude -p --output-format stream-json --verbose --permission-mode dontAsk … [--model <m>] --settings …` | `dontAsk` denies anything that would ask      |
| `codex`                   | `codex -a never exec --json --sandbox workspace-write -c sandbox_workspace_write.writable_roots=[] -c sandbox_workspace_write.network_access=false --ignore-rules [--model <m>] --cd <worktree> -` | `-a never` returns a failed command to the model |
| `--agent-command "<cmd>"` | `sh -c "<cmd>"`                                                                     | It is up to the command                       |

The prompt reaches the agent on standard input or in a file. It is never on the command line. The flags
were read from each agent's documentation and checked against Claude Code 2.1.341 and codex-cli 0.170.0 in
December 2026. The second `-c` was checked with codex-cli 0.179.0 on January 1, 2027.
