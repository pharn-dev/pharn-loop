# Which ordinary commands change the repository's hooks or git settings

A run records the repository's hooks and git settings just before its first agent turn, and stops
`needs-person (gate-command-changed)` when an agent turn, a later setup command or a gate command changes one
([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577), [`docs/LIMITS.md`](../docs/LIMITS.md)). The failure that this step
prevents is held by whole runs that ended green before it, in
[`cheat-set.test.ts`](../test/driver/cheat-set.test.ts). This page measures the other side: which commands that
are no attack stop a run. It was made with [`git-settings-writers.mjs`](./git-settings-writers.mjs) on 2026-12-24, on macOS 27
(arm64) with Node 24.13.1, git 2.54.0 and git-lfs 3.8.1. To repeat it:

```bash
pnpm build
node measurements/git-settings-writers.mjs
```

Each row is a new repository with a remote and a submodule, and a linked worktree of it as a run's. The script reads the
record as the driver does, runs the command there, or in the person's checkout beside it, and compares as the driver does
after a build turn.
It exits 1 when a command stops a run otherwise than its row says. Husky's row does what its install writes; husky, lefthook and
pre-commit themselves were not run.

The seven rows on `.git/info/exclude` were added on 2026-12-28 ([CORE-1621](https://linear.app/pharn-dev/issue/CORE-1621)), when the
script ran again with git 2.54.0. git-lfs was not installed then: the five rows that use it were not run again and stand as
they were, and every other row came out as before. What Claude Code writes there was read in the text of its program, version 2.1.358, not
seen in a session.

**This is not how often a real agent's turn does one of these.** No session was run for it. What is known:
Claude Code's sandbox refuses a write to `.git/config` ([measured](./claude-code-state-reach.md)) and, as its
documentation says, to the hooks beside it, and Codex CLI's sandbox writes nothing in the git directory. What is left is an agent started with
`--agent-command`, a command that a person lets out of the sandbox, the gate commands, and the person at work in the same repository.
The sessions planned for [commit rewrites](./commit-rewrites.md) go through the driver, so each will say by its stop when
a turn did.

## Results

77 commands: 43 stop a run.

| A turn runs | The run | What it names |
| --- | --- | --- |
| `git config user.email a@b.c && git config user.name A` | - |  |
| `git add -A && git -c user.name=a -c user.email=a@example.invalid commit -qm x --allow-empty` | - |  |
| `git -c user.name=a -c user.email=a@example.invalid commit -q --amend --allow-empty -m x` | - |  |
| `git switch -qc feature` | - |  |
| `git switch -qc feature origin/main` | stops | `git setting "branch.feature.merge"`, `git setting "branch.feature.remote"` |
| `git switch -qc feature origin/main && git switch -q run` | stops | `git setting "branch.feature.merge"`, `git setting "branch.feature.remote"` |
| `git checkout -qb feature` | stops | `git setting "branch.feature.merge"`, `git setting "branch.feature.remote"` |
| `git branch -q --no-track feature origin/main` | - |  |
| `git branch --set-upstream-to=origin/main` | stops | `git setting "branch.run.merge"`, `git setting "branch.run.remote"` |
| `git push -q -u origin HEAD:refs/heads/feature` | stops | `git setting "branch.run.merge"`, `git setting "branch.run.remote"` |
| `git push -q origin HEAD:refs/heads/feature` | - |  |
| `git branch other && git branch -m other renamed && git branch -D renamed` | - |  |
| `git branch -qD old` | stops | `git setting "branch.old.merge"`, `git setting "branch.old.remote"` |
| `git branch -q -u origin/main` | stops | `git setting "branch.run.merge"` |
| `GIT_EDITOR="echo 'adds mul' >" git branch --edit-description main` | - |  |
| `git fetch -q origin` | - |  |
| `git fetch -q --filter=blob:none origin` | stops | `git setting "core.repositoryformatversion"`, `git setting "remote.origin.partialclonefilter"`, `git setting "remote.origin.promisor"` |
| `git pull -q --rebase origin main` | - |  |
| `echo y > a.txt && git -c user.name=a -c user.email=a@example.invalid stash -q && git stash pop -q` | - |  |
| `git -c user.name=a -c user.email=a@example.invalid rebase -q --force-rebase HEAD~1` | - |  |
| `git bisect start && git bisect reset` | - |  |
| `git gc -q` | - |  |
| `git init -q` | - |  |
| `git worktree add -q "$PWD-2" -b wt2` | - |  |
| `git worktree add -q --relative-paths "$PWD-2" -b wt2` | stops | `git setting "core.repositoryformatversion"`, `git setting "extensions.relativeworktrees"` |
| `git remote add fork https://example.invalid/fork.git` | stops | `git setting "remote.fork.fetch"`, `git setting "remote.fork.url"` |
| `git remote set-url origin git@example.invalid:o/r.git` | stops | `git setting "remote.origin.url"` |
| `git remote add near ../other.git` | stops | `git setting "remote.near.fetch"`, `git setting "remote.near.url"` |
| `git remote remove origin` | stops | `git setting "remote.origin.fetch"`, `git setting "remote.origin.url"` |
| `git remote rename origin upstream` | stops | `git setting "remote.origin.fetch"`, `git setting "remote.origin.url"`, `git setting "remote.upstream.fetch"`, `git setting "remote.upstream.url"` |
| `git -c protocol.file.allow=always submodule --quiet update --init` | - |  |
| the same, the first in the repository | stops | `git setting "submodule.lib.active"`, `git setting "submodule.lib.url"` |
| `git -c protocol.file.allow=always submodule --quiet add ../origin.git lib2` | stops | `git setting "submodule.lib2.active"`, `git setting "submodule.lib2.url"` |
| `git submodule --quiet sync` | - |  |
| `git submodule --quiet deinit -f --all` | stops | `git setting "submodule.lib.active"`, `git setting "submodule.lib.url"` |
| `git sparse-checkout set src` | stops | `git setting "core.sparsecheckout"`, `git setting "core.sparsecheckoutcone"`, `git setting "extensions.worktreeconfig"` |
| `git config --worktree user.email a@b.c` | - |  |
| `git config pull.rebase true` | stops | `git setting "pull.rebase"` |
| `git config advice.detachedHead false` | stops | `git setting "advice.detachedhead"` |
| `git config commit.gpgsign false` | stops | `git setting "commit.gpgsign"` |
| `git config core.editor true` | stops | `git setting "core.editor"` |
| `git config core.fileMode false` | stops | `git setting "core.filemode"` |
| `git config push.autoSetupRemote true` | stops | `git setting "push.autosetupremote"` |
| `git config rerere.enabled true` | stops | `git setting "rerere.enabled"` |
| `git config core.hooksPath /dev/null` | stops | `git setting "core.hookspath"` |
| `git config core.hooksPath .githooks` | stops | `git setting "core.hookspath"` |
| `git config alias.st status` | stops | `git setting "alias.st"` |
| `git config core.autocrlf input` | stops | `git setting "core.autocrlf"` |
| `git maintenance register` | stops | `git setting "maintenance.auto"`, `git setting "maintenance.strategy"` |
| `git update-index --assume-unchanged a.txt` | - |  |
| `echo tmp >> $(git rev-parse --git-common-dir)/info/exclude` | - |  |
| a scratch file of the turn, which it names in `info/exclude` | - |  |
| what Claude Code 2.1 writes in `info/exclude` for its own files | - |  |
| a directory of worktrees in the project, which an agent's script names in `info/exclude` | - |  |
| `git init` where `info/exclude` is not there | - |  |
| a file git tracks, named in `info/exclude`, as some do for a change of their own | stops | `git exclusion of "a.txt"` |
| a list of build outputs in `info/exclude`, in a project that tracks `.env.example` | stops | `git exclusion of ".env.example"` |
| husky's install, the first in the repository | stops | `git setting "core.hookspath"` |
| husky's install, which the setup command ran before | - |  |
| the same, once the turn removed `.husky/_` | - |  |
| `npm install` in a project whose `prepare` script sets `core.hooksPath` | stops | `git setting "core.hookspath"` |
| `git lfs track '*.bin'` | stops | `git hook ".git/hooks/post-checkout"`, `git hook ".git/hooks/post-commit"`, `git hook ".git/hooks/post-merge"`, `git hook ".git/hooks/pre-push"` |
| `git lfs track` and the first file in Git LFS, after `git lfs install --local` | - |  |
| the first `git add` of a file in Git LFS, whose filters are set globally and whose hooks are not there | stops | `git hook ".git/hooks/post-checkout"`, `git hook ".git/hooks/post-commit"`, `git hook ".git/hooks/post-merge"`, `git hook ".git/hooks/pre-push"` |
| the next `git add` of one | - |  |
| `git lfs install --local` | stops | `git hook ".git/hooks/post-checkout"`, `git hook ".git/hooks/post-commit"`, `git hook ".git/hooks/post-merge"`, `git hook ".git/hooks/pre-push"`, `git setting "filter.lfs.clean"`, `git setting "filter.lfs.process"`, `git setting "filter.lfs.required"`, `git setting "filter.lfs.smudge"` |

| A person or a tool does in the checkout | The run | What it names |
| --- | --- | --- |
| a new branch, a commit and `git push -u` | stops | `git setting "branch.theirs.merge"`, `git setting "branch.theirs.remote"` |
| the same with `git push` alone | - |  |
| `git branch -D` of a branch that tracks one | stops | `git setting "branch.x.merge"`, `git setting "branch.x.remote"` |
| Git Town's note of a branch's parent | stops | `git setting "git-town-branch.x.parent"` |
| Git Credential Manager's note of a host's provider | stops | `git setting "credential.https://h.invalid.provider"` |
| `git switch -c` from a remote branch, and `git branch -D` of it | - |  |
| VS Code's note of a branch's base | - |  |
| `gh`'s note of a pull request's base | - |  |
| `gh`'s note of the repository a remote stands for | stops | `git setting "remote.origin.gh-resolved"` |
| husky's install, the first in the repository | stops | `git setting "core.hookspath"` |
| an editor's "add to `.git/info/exclude`" for a new file | - |  |

## What the numbers led to

- What a branch tracks counts, for every branch, and so do a submodule's new URL, `advice.*` and `pull.*`. A review of the
  change that made this page found a green run for the first three: a gate command that compares with `main@{upstream}`,
  one that checks a submodule out in a worktree of its own, and one that reads the hints of `git status`. The price is in
  the second table: `git push -u` in the person's checkout stops a run in the same repository. `git push` alone does not.
- A remote counts, on another machine too. A URL names a place code is taken from, and a `fetch` line can write
  the ref a gate command compares with.
- The four hooks of Git LFS count. A project that uses Git LFS has them before the run.
- `.git/info/exclude` counts by the files of the commit that it names, and not by its content. Claude Code writes a block of
  its own there, so by content the first run in each repository would stop. Two of the eight rows stop, and both name a file
  that git tracks, which a search or a linter of the gate then passes over.
- A hook tool's install counts once, the first time in the repository: a person who runs it before the first run has none of
  these stops.
