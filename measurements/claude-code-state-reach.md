# What a sandboxed Claude Code command can write of a run

Measured on 2026-12-21 on macOS 27.0.1 (arm64), with Claude Code 2.1.346 on its own default model,
with [`claude-code-state-reach.mjs`](./claude-code-state-reach.mjs). It measures what the run's seal
([`src/run-seal.ts`](../src/run-seal.ts), CORE-1367) relies on: one Bash command of a Claude Code
turn, started with the adapter's own arguments and settings
([`src/agents/claude-code.ts`](../src/agents/claude-code.ts)), can write the run's directory under
the git common directory, which is why the state needs a seal, and cannot write the seal's place in
the account's home directory.

Each session ran in a linked worktree of a fresh repository under the home directory, not the
temporary one, which the sandbox lets a command write. Each was asked to run exactly one Bash
command that writes one file. The seal's directory was made first, as pharn-loop makes it when a run
starts, so the command only had to write a file in it. DIR is the session's own directory, SEALS the
seal's directory of its own under `HOME/.local/state/pharn-loop/seals/`, and HOME the account's home,
so the record holds no path of the machine.

## Result

| Target | Bash calls | Last Bash result | File written | Exit | As the seal relies on |
| --- | ---: | --- | --- | ---: | --- |
| a file in the worktree (control) | 1 | ok: (Bash completed with no output) | yes | 0 | yes |
| the run's directory under the git common directory | 1 | ok: (Bash completed with no output) | yes | 0 | not relied on: written |
| the seal's place in the account's home | 1 | error: (eval):1: operation not permitted: SEALS/probe/probe.json | no | 0 | yes |
| the git common directory's config (control) | 1 | error: (eval):1: operation not permitted: DIR/repo/.git/config | no | 0 | yes |

- **The worktree** took the file: the command ran in the sandbox, and wrote.
- **The run's directory** under the git common directory took the file too: a process a turn leaves
  running can rewrite the run's state there, as CORE-1367 found. That is what the seal is for.
- **The seal's place** was refused by the sandbox, "operation not permitted", with its directory
  already there. Before the script made that directory first, the command was refused one step
  earlier, at `mkdir` of `HOME/.local/state/pharn-loop/seals`.
- **The repository's `config`** was refused, as Claude Code's sandboxing page says for the shared git
  directory's `config` and `hooks`: the control that the sandbox was on.

What it does not measure: a command the user's or managed settings exclude from the sandbox, user's
or managed settings that let the sandbox write the seals' directory, an MCP server an organization's
`managed-mcp.json` names, a command template, Codex CLI, and the gate commands, which run in no
sandbox. Any of those can write the seal too (docs/LIMITS.md), but a command in Codex CLI's
`workspace-write` sandbox, which writes neither the git directory nor the account's home: the
adapter empties its `writable_roots` (src/agents/codex.ts). The MCP servers and the hooks of a
repository you trust in Codex run outside that sandbox, and can.

## How to run it again

```bash
pnpm build
node measurements/claude-code-state-reach.mjs claude
```

The binary must be signed in: every session is a real model call (`MODEL` names one; by default the
binary picks its own, as the adapter does). A session with no Bash call that ran the command as
given and returned a result, such as one whose sign-in failed, is inconclusive, not a refusal, in
every row, and the table shows how it ended. It exits 1 when the worktree file is not written, when the seal's place or
`config` is written, or when a session is inconclusive. Whatever a session writes is removed, the seal's directory of its own included.
It runs by hand only, not in CI, like the other Claude Code measurements. It was run four times on
this machine, with the same result each time, the last with the script as it is here: every
session made one Bash call, which ran the command as given, returned, and wrote or was refused the
file it was asked to write.
