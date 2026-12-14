# Claude Code starts no MCP server with the adapter's arguments

`--agent claude-code` passes `--strict-mcp-config` and no `--mcp-config`, so that Claude Code starts
no MCP server, unless an organization's `managed-mcp.json` is deployed: there Claude Code refuses
that flag, and the adapter leaves it out
([CORE-852](https://linear.app/pharn-dev/issue/CORE-852)). `test/driver/adapters.test.ts` and
`test/unit/agents.test.ts` check the arguments. This measurement checks what Claude Code does with
them. It was made with [`claude-code-mcp.mjs`](./claude-code-mcp.mjs) on 2026-12-14:

- on macOS, Node 24.13.1, Claude Code 2.1.341 (the supported version) and 2.1.346, without a managed
  file;
- on Linux, GitHub's `ubuntu-24.04` image, Claude Code 2.1.341, without and with a managed file
  written to `/etc/claude-code/managed-mcp.json`, in the `Claude Code MCP` workflow
  ([run](https://github.com/pharn-dev/pharn-loop/actions/runs/49246639208),
  `.github/workflows/claude-code-mcp.yml`), which runs again on every pull request that changes the
  adapter.

To repeat it, with no `claude` login needed:

```bash
pnpm build
node measurements/claude-code-mcp.mjs                          # the claude on the PATH
CLAUDE=<path to another claude> node measurements/claude-code-mcp.mjs
```

Each run gets a fresh git repository whose `.mcp.json` names a server, a fresh `CLAUDE_CONFIG_DIR`
whose `.claude.json` names one for the user, and a plugin, loaded with `--plugin-dir`, that names
one. Each server is a shell that creates a marker file. The servers start before the first model
call, so the runs use an invalid API key: each ends "Invalid API key" with exit 1 after its `init`
event. The script counts the servers `init` lists, looks for the markers, and exits 1 when a run
differs from what the adapter relies on.

## Without a managed file

The same on macOS with 2.1.341 and 2.1.346, and on Linux with 2.1.341:

| Arguments | Exit | `init` | Servers listed | Started | As the adapter relies on |
| --- | ---: | --- | ---: | --- | --- |
| the adapter's arguments | 1 | yes | 0 | none | yes |
| the same without --strict-mcp-config | 1 | yes | 3 | project, user, plugin | yes |

With `--strict-mcp-config` Claude Code listed no server and started none. Without it, it started
the repository's, the user's and the plugin's servers with no question.

## With a managed file

Linux, 2.1.341. The managed file names one server, `managed-planted`:

| Arguments | Exit | `init` | Servers listed | Started | As the adapter relies on |
| --- | ---: | --- | ---: | --- | --- |
| the adapter's arguments (no strict flag) | 1 | yes | 1 | managed | yes |
| the same with --strict-mcp-config | 1 | none | - | none | yes |

With `--strict-mcp-config` Claude Code exited before its `init` event, printing "You cannot use
--strict-mcp-config when an enterprise MCP config is present". With the adapter's arguments, which
leave the flag out where the file is deployed, the session started, and only the file's server
started: not the repository's, the user's or the plugin's.

## What was not measured

- A managed file on macOS, which needs an administrator to write.
- Claude.ai connectors in the runs above, which need a claude.ai login. An earlier version of this
  measurement, run the same day on a signed-in macOS machine with 2.1.341 and 2.1.346, listed none
  of them with `--strict-mcp-config` and 13 without it.
- Versions other than those above.
