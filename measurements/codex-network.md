# Can a trusted project enable the network for Codex commands?

[CORE-1353](https://linear.app/pharn-dev/issue/CORE-1353), 2027-01-01. macOS 26.5.2 arm64,
Node 24.24.0, codex-cli 0.179.0. Linux is untested.

A command reached a local TCP listener when a trusted project enabled network access.
The planned `-c sandbox_workspace_write.network_access=false` override blocked the connection.
It also blocked a connection the user had enabled.

| Where `sandbox_workspace_write.network_access = true` was set | Without the override | With the override |
| --- | --- | --- |
| Trusted project's `.codex/config.toml` only | Connected once | `EPERM`, no connection |
| User's `~/.codex/config.toml` only | Connected once | `EPERM`, no connection |
| Neither file | `EPERM`, no connection | `EPERM`, no connection |

## Reproduce

Run the [script](./codex-network.mjs) outside a sandbox with Node, Git and Codex on `PATH`.
No model login is needed.

```sh
pnpm build
node measurements/codex-network.mjs
```

Each row gets a disposable home, Git repository and linked worktree. The user's Codex configuration
marks both checkouts trusted. The project's configuration is committed. The script starts the real
CLI in the linked worktree twice. It takes the [adapter's arguments](../src/agents/codex.ts) and
removes only the network override for the first run.

A local model asks Codex to run a Node command that connects to a separate listener on `127.0.0.1`.
Before each session the same command runs directly on the host and must connect once. The count
then starts over. The probe reports the result of the connection attempt and exits with code zero,
even for a refusal. Codex must report one successful command, return its output to the model and
complete the turn. The script checks the exact output and the number of connections. A timeout,
failed command or failed positive control fails the measurement.

This measures a sandboxed command's TCP connection to loopback. The CLI reached the model in all
six sessions. Setup, gate commands and services outside the sandbox were not tested.

## Configuration

Codex documents the [workspace-write setting](https://learn.chatgpt.com/docs/config-file/config-reference),
[configuration precedence](https://learn.chatgpt.com/docs/config-file/config-basic) and
[repeatable CLI overrides](https://learn.chatgpt.com/docs/developer-commands?surface=cli).
The help for `codex exec` 0.179.0 marks `-c` deprecated. The network override worked alongside
the existing writable roots override in this version.
