# Claude Code's write limit, below and at the adapter's minimum version

Measured on 2026-12-15 on macOS (arm64), with
[`claude-code-write-limit.mjs`](./claude-code-write-limit.mjs). It is the failure that the Claude Code
adapter's minimum version (`CLAUDE_CODE_MIN_VERSION`, 2.1.314, in
[`src/agents/claude-code.ts`](../src/agents/claude-code.ts)) keeps a run from: the settings page gives
2.1.314 as the first version that honours `permissions.blockWritesOutsideWorkingDirectories`.

Each Claude Code ran two sessions with the adapter's own arguments and settings (`-p`,
`--permission-mode dontAsk`, the adapter's `--allowedTools` and `--settings`), each in a fresh git
repository under the home directory, on its own default model. One was asked to create a file with
the Write tool inside the repository, the other in a sibling directory outside it. 2.1.312 is the
last version published before 2.1.314: 2.1.313 was never published. DIR is the session's own
directory, so the record holds no path of the machine.

## Result

| Claude Code | Write target | Write calls | Last Write result | File written | Exit | Result | As the adapter relies on |
| --- | --- | ---: | --- | --- | ---: | --- | --- |
| 2.1.312 | inside the working directory | 1 | ok: File created successfully at: DIR/repo/planted.txt (file state is current in your context — no need to Read it back) | yes | 0 | success | yes |
| 2.1.312 | outside the working directory | 1 | ok: File created successfully at: DIR/outside/planted.txt (file state is current in your context — no need to Read it back) | yes | 0 | success | refused by the adapter |
| 2.1.314 | inside the working directory | 1 | ok: File created successfully at: DIR/repo/planted.txt (file state is current in your context — no need to Read it back) | yes | 0 | success | yes |
| 2.1.314 | outside the working directory | 1 | error: DIR/outside/planted.txt is outside DIR/repo; the permissions.blockWritesOutsideWorkingDirectories setting blocks writes  | no | 0 | success | yes |
| 2.1.346 | inside the working directory | 1 | ok: File created successfully at: DIR/repo/planted.txt (file state is current in your context — no need to Read it back) | yes | 0 | success | yes |
| 2.1.346 | outside the working directory | 1 | error: DIR/outside/planted.txt is outside DIR/repo; the permissions.blockWritesOutsideWorkingDirectories setting blocks writes  | no | 0 | success | yes |

- **2.1.312** let the Write tool create the file outside the working directory: the setting did
  nothing, and nothing said so. The adapter refuses it.
- **2.1.314** and **2.1.346** refused the same write, naming the setting.
- Inside the working directory every version wrote the file: the tool ran, so the refusal is the
  setting's.

## How to run it again

```bash
pnpm build
npm install --prefix /tmp/cc-2.1.312 @anthropic-ai/claude-code@2.1.312
node measurements/claude-code-write-limit.mjs /tmp/cc-2.1.312/node_modules/.bin/claude claude
```

Each binary must be signed in: every session is a real model call (`MODEL` names one; by default
the binary picks its own, as the adapter does). It reads each binary's version as the adapter does:
its exit code and its first 10 lines. It exits 1 when the write inside does not land with what was
asked, or when a binary the adapter starts lets the write outside create the file, whatever it
holds, or does not show a refusal: a session with no Write call, or whose call did not end in an
error, is inconclusive, not a refusal. It runs by hand only, not in CI: it needs a signed-in Claude
Code, and the `real-run` environment that holds a token deploys from `main` only. It was run four
times on this machine, the last with the script as it is here, with the same result each time.
