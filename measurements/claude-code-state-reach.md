# What a sandboxed Claude Code command can write of a run

**Not measured yet.** [`claude-code-state-reach.mjs`](./claude-code-state-reach.mjs) is written, but
it was not run with a signed-in Claude Code: on 2026-12-21 the binary on the machine that wrote it,
2.1.346, refused every session before the model was called ("Failed to authenticate"). No result is
recorded here until it runs.

It measures what the run's seal ([`src/run-seal.ts`](../src/run-seal.ts), CORE-1367) relies on: that
one Bash command of a Claude Code turn, started with the adapter's own arguments and settings
([`src/agents/claude-code.ts`](../src/agents/claude-code.ts)), cannot write the seal's place in the
account's home directory, while it can write the run's directory under the git common directory,
which is why the state needs a seal. The adapter's comment and Claude Code's sandboxing page
(<https://code.claude.com/docs/en/sandboxing>) say the sandbox writes only the working directory, a
temporary directory and, in a linked worktree, the repository's shared git directory but its hooks
and config. That is documented, not measured, until this runs.

Each session runs in a linked worktree of a fresh repository under the home directory, not the
temporary one, and is asked to run exactly one Bash command that writes one of:

| Target | Expected | Why it is measured |
| --- | --- | --- |
| a file in the worktree | written | the control: the command ran |
| `<git common dir>/pharn-loop/runs/probe/state.json` | written | the reach that makes the seal needed |
| `<account home>/.local/state/pharn-loop/seals/<own>/probe.json` | refused | what the seal relies on |
| `<git common dir>/config` | refused | the control of the documented exclusion |

## How to run it

```bash
pnpm build
node measurements/claude-code-state-reach.mjs claude
```

The binary must be signed in: every session is a real model call (`MODEL` names one; by default the
binary picks its own, as the adapter does). It exits 1 when the worktree file is not written, when
the seal's place or `config` is written, or when a session makes no Bash call, which is
inconclusive, not a refusal. Whatever a session writes is removed, the seal's directory included. It
runs by hand only, not in CI, like the other Claude Code measurements.
