# Which project settings stop a run before the agent starts?

[CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351), 2026-12-31. macOS 26.5.2 arm64,
Node 24.24.0, Claude Code 2.1.346 and Codex CLI 0.170.0. Linux is untested here.

A setting can stay exactly as committed while an ordinary script it names changes. In two sessions
of Claude Code, the second ran the edited API helper outside the sandbox. Codex did the same with a
trusted project's MCP server. The planned adapter check refuses both projects before starting a CLI.

## Method

Run from the checkout with the desired CLI versions first on PATH. The
[script](./agent-settings.mjs) accepts row names after the mode to run a subset.

```sh
pnpm build
node measurements/agent-settings.mjs baseline
node measurements/agent-settings.mjs check
```

Each row gets a new repository, linked worktree, temporary home and settings, with a model stub
on the loopback interface. No login is needed. The CLI arguments come from the built adapters.
The Claude Code runs used the normal branch with no managed MCP file.

- **Baseline** starts the real CLI directly twice, bypassing the proposed refusal. A script creates
  an empty marker next to the worktree. The first turn replaces the script with one that creates a
  different marker. Its sandboxed command must create a file inside the worktree and fail to create
  a marker outside it. The script prints observations, including failed provider sessions.
- **Check** sends risky settings through the built `run` command from a linked checkout. Each must
  exit 1 with `blocked-at-entry (agent-unsupported)`, the file and key or hook filename. A stand-in
  on PATH records any launch, including a version probe. No launch or model request is allowed.
  Refusal precedes any provider, trust or hook approval decision in the CLI.
- **Controls** run real sessions on projects with ordinary settings. The first model request must
  include the project's instruction text. Claude invokes the planted Skill tool with permission in
  the test user's settings. Codex reads the listed skill. The body must reach a later request.
  The controls also check the edit and both sandbox writes. A failed control or missed refusal
  makes `check` exit nonzero.

## Observations

| Project setting | Direct CLI observation | Driver result |
| --- | --- | --- |
| Claude `apiKeyHelper` in either settings file | Base marker, then edited marker at the second session | Refused each file |
| `env` with `ZDOTDIR` and a project `.zshenv` | Base marker only in this fixture | Refused |
| `awsCredentialExport` and `gcpAuthRefresh`, provider chosen by user or project | Base marker for each. No model turn completed | Refused all four |
| `awsAuthRefresh`, user selected Bedrock | Base marker. No model turn completed | Refused |
| `otelHeadersHelper`, local telemetry exporter | Edited marker in the editing session | Refused |
| `proxyAuthHelper`, trusted folder, user enabled `CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER` with proxy variables set | Base and edited markers in the editing session | Refused |
| Project plugin with a TypeScript language server, trusted or untrusted | Reading a TypeScript file gave no marker. Server activation unconfirmed | Refused both declarations |
| Codex standalone and inline hooks | No marker with project trust alone. Approved hooks were not retested | Refused even without hook approval |
| Codex `mcp_servers` | Base then edited in a trusted project. Neither in an untrusted project | Refused both |
| Codex `plugins` or `marketplaces` in a trusted project | No marker from the local plugin's MCP server in either case | Refused each key |

The Codex plugin rows used a local marketplace and a plugin with an MCP server. One row enabled
the plugin in the project and set the marketplace in the temporary user's configuration. The other
reversed those roles. Neither installed the plugin in advance.

The ticket records a separately approved Codex hook. Here the driver rejects the file before
Codex can read any approval, including in an untrusted repository.

The baseline rows without an edited marker do **not** show containment. In particular, the provider
sessions had no valid cloud credentials, and neither plugin experiment established that its server
started. The earlier [hook measurement](./claude-code-hooks.md#the-rest-of-the-class) and the issue
record additional observations. The refusal does not depend on reproducing those triggers.

## Which checkout supplied the setting?

With the setting only in the run's worktree, both Claude settings files and the Codex MCP table
produced the base marker and then the edited one. With the setting only in the dirty main checkout,
Claude Code's `.claude/settings.local.json` still produced both markers. Its `.claude/settings.json`
and the Codex MCP table produced neither. The driver refused all six cases. Checking both locations
can reject a setting the CLI would ignore. See the [limits](../docs/LIMITS.md#the-driver-today).

## Compatibility

Both controls passed. The first request carried `CLAUDE.md` or `AGENTS.md`, and the skill body
reached a later request. Codex listed the project skill with an abbreviated root. The first turn of each control could
write inside the worktree and could not create the outside marker with its own shell command.

On Claude Code 2.1.314, the oldest supported version, the control also passed. Repeating the
`API` and `shell` baseline rows gave the same markers as 2.1.346. The driver refused all 25
settings cases on macOS before starting a CLI, so those results do not depend on its version.
