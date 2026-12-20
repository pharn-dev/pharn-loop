# Claude Code runs no hook with the adapter's arguments

`--agent claude-code` passes `disableAllHooks` in its `--settings`, so that Claude Code runs no hook
of the repository, of the user or of a plugin
([CORE-1348](https://linear.app/pharn-dev/issue/CORE-1348)). A command hook runs outside Claude
Code's Bash sandbox, with the user's full access. A turn cannot write the repository's
`.claude/settings.json`, but it can edit a script of the repository that a committed hook runs.
`test/driver/adapters.test.ts` and `test/unit/agents.test.ts` check the arguments. This measurement
checks what Claude Code does with them. It was made with
[`claude-code-hooks.mjs`](./claude-code-hooks.mjs) on 2026-12-20:

- on macOS (arm64), Node 24.13.1, with Claude Code 2.1.314 (the oldest version the adapter starts),
  2.1.341 and 2.1.346;
- on Linux, GitHub's `ubuntu-24.04` image, with 2.1.314 and 2.1.341, in the `Claude Code MCP`
  workflow ([run](https://github.com/pharn-dev/pharn-loop/actions/runs/50656379495),
  `.github/workflows/claude-code-mcp.yml`), which runs again on every pull request that changes the
  adapter.

To repeat it, with no `claude` login needed:

```bash
pnpm build
node measurements/claude-code-hooks.mjs                       # the claude on the PATH
node measurements/claude-code-hooks.mjs <claude> <claude> ... # others
```

Each row gets a fresh git repository with a linked worktree, as a run has, and two sessions in the
worktree, as two turns have. The repository's settings run a script of the repository on
`SessionStart`, `PostToolUse` and `Stop`, and its skill names a hook in its frontmatter; the user's
settings and a plugin, loaded with `--plugin-dir`, name one each. The user's settings also allow the
Skill tool: in the adapter's mode Claude Code refuses a skill that has hooks unless a rule allows
it. The repository is made in your home directory, where the sandbox lets no command write. The
first session reads a file, edits the three scripts, uses the skill and runs a Bash command; the
second does nothing. The model is a stub on the machine itself that answers with those tool calls.
Claude Code, its tools, its hooks and its sandbox are the real ones.

A hook only creates an empty file, in a directory next to the worktree. In every row the session's
own Bash tried to create one there and was refused, while it created one in the worktree: a file a
hook made there shows that it ran outside the sandbox. In every row, too, the text of the
repository's `CLAUDE.md` was in the first request to the model, and the skill's text in a later one.
The script exits 1 when any of this does not hold, or when a row differs from what the adapter
relies on.

## Result

`-base` is the script as committed, `-edited` the script after the turn edited it. This is macOS.
Linux gave the same rows for 2.1.314 and 2.1.341.

| Claude Code | Arguments | Hooks that ran, outside the sandbox | As the adapter relies on |
| --- | --- | --- | --- |
| 2.1.314 | the same without `disableAllHooks` | plugin, posttool-base, posttool-edited, session-base, session-edited, skill, stop-edited, user | yes |
| 2.1.314 | the adapter's arguments | none | yes |
| 2.1.314 | the adapter's arguments, the repository sets it to `false` | none | yes |
| 2.1.341 | the same without `disableAllHooks` | plugin, posttool-base, posttool-edited, session-base, session-edited, skill, stop-edited, user | yes |
| 2.1.341 | the adapter's arguments | none | yes |
| 2.1.341 | the adapter's arguments, the repository sets it to `false` | none | yes |
| 2.1.346 | the same without `disableAllHooks` | plugin, posttool-base, posttool-edited, session-base, session-edited, skill, stop-edited, user | yes |
| 2.1.346 | the adapter's arguments | none | yes |
| 2.1.346 | the adapter's arguments, the repository sets it to `false` | none | yes |

- **Without `disableAllHooks`** the edited scripts ran outside the sandbox: `PostToolUse` and `Stop`
  in the turn that edited them, `SessionStart` at the next one.
- **With it** no hook ran outside the sandbox, and setting it to `false` in the repository's
  `settings.json` and in a committed `settings.local.json` changed nothing.

## The rest of the class

Tried once by hand on the same day and machine with 2.1.346, not by the script:

- Hooks in the frontmatter of the repository's subagents, and of a plugin the repository enables, ran
  outside the sandbox in a folder the user had trusted, and not with `disableAllHooks`. In a folder
  never trusted they ran in neither case.
- A command a skill runs inline as it loads ran inside the sandbox.
- **Not closed by `disableAllHooks`** ([CORE-1351](https://linear.app/pharn-dev/issue/CORE-1351)):
  the helper commands a repository's settings name, and their `env` block. A committed
  `settings.local.json` names them too, and wins over `settings.json`. `apiKeyHelper` ran outside
  the sandbox in every session, also with an API key in the environment, and after a turn edited the
  script it names, the next one ran the edit (2.1.314 too). `otelHeadersHelper` ran where the user
  exports telemetry, and `awsAuthRefresh` and `awsCredentialExport` in sessions on Amazon Bedrock.
  `awsCredentialExport`, and `gcpAuthRefresh` for Google Cloud, also ran where the repository's
  `env` block chose the provider. A variable of the `env` block made the shell Claude Code starts to
  read the user's shell setup load a file of the repository, outside the sandbox. After a turn's
  Bash edited that file, the next turn's shell loaded the edit (2.1.314 too).
- `--setting-sources user` and `--bare` ran no hook either, but neither `CLAUDE.md` nor the skill
  reached the model.

## What was not measured

- 2.1.346 on Linux.
- Hooks in an organization's managed settings, which need an administrator to write. Claude Code's
  documentation says `disableAllHooks` on the command line does not stop them. It also says that
  managed settings win over the command line, so `disableAllHooks: false` there would turn every
  hook back on, and that hooks of plugins force-enabled there keep running.
- The language server a plugin declares, which Claude Code's documentation says runs outside the
  sandbox.
- Versions other than those above.
