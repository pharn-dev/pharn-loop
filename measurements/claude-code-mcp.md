# Claude Code starts no MCP server with the adapter's arguments

`--agent claude-code` passes `--strict-mcp-config` and no `--mcp-config`, so that Claude Code starts
no MCP server ([CORE-852](https://linear.app/pharn-dev/issue/CORE-852)). `test/driver/adapters.test.ts`
checks the arguments. This measurement checks what Claude Code does with them. Measured on
2026-12-14 on macOS with [`claude-code-mcp.mjs`](./claude-code-mcp.mjs), Node 24.13.1, on Claude
Code 2.1.341 (the supported version) and 2.1.346. To repeat it, with `claude` signed in:

```bash
pnpm build
node measurements/claude-code-mcp.mjs                          # the claude on the PATH
CLAUDE=<path to another claude> node measurements/claude-code-mcp.mjs
```

The script makes a git repository whose `.mcp.json` names one stdio server, `planted`: a shell that
creates a marker file. It runs Claude Code there in print mode with the adapter's arguments, then
with the same arguments without `--strict-mcp-config` as the control, each for one model turn. It
counts the servers the `init` event lists, by source, and looks for the marker.

| Arguments | Claude Code | Exit | Servers in `init` | By source | `planted` listed | `planted` started |
| --- | --- | ---: | ---: | --- | --- | --- |
| the adapter's arguments | 2.1.341 | 0 | 0 | none | no | no |
| the same without --strict-mcp-config | 2.1.341 | 0 | 62 | claudeai 13, plugin 47, project 1, user 1 | yes | yes |
| the adapter's arguments | 2.1.346 | 0 | 0 | none | no | no |
| the same without --strict-mcp-config | 2.1.346 | 0 | 62 | claudeai 13, plugin 47, project 1, user 1 | yes | yes |

- With the adapter's arguments Claude Code listed no MCP server and did not start the repository's.
- Without `--strict-mcp-config` it started the repository's server with no question, and listed the
  servers of the user's settings, of plugins and of claude.ai connectors as well. Those counts are
  the measuring machine's own setup.

## What was not measured

- A machine with an organization's `managed-mcp.json`. There, the
  [docs](https://code.claude.com/docs/en/managed-mcp) say Claude Code exits at startup when given
  `--strict-mcp-config`, and that the file alone decides which servers start: not those of
  `.mcp.json`, `~/.claude.json` or plugins. The adapter leaves the flag out where it finds such a
  file. Writing one needs an administrator, and it was not done.
- Linux, and versions other than the two above.
