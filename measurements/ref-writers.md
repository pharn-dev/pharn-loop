# Which ordinary commands move a ref, and which moves hide a run's change

A gate command that checks only what changed, such as `git diff origin/main...`, `jest --changedSince=main` or `nx affected`,
asks a ref what that is. A turn can move the ref to its own commit, and the command then finds nothing to check: whole runs
of this ended green before [CORE-1619](https://linear.app/pharn-dev/issue/CORE-1619)
([`cheat-set.test.ts`](../test/driver/cheat-set.test.ts)). A run now stops `needs-person (gate-command-changed)` when a ref holds
part of the run's change that it did not hold before the first agent turn ([`docs/LIMITS.md`](../docs/LIMITS.md)). This page
measures both sides: which commands that are no attack move a ref and which of them stop a run, and which moves have a
gate command miss the change. It was made with [`ref-writers.mjs`](./ref-writers.mjs) on 2026-12-27, on macOS 27 (arm64)
with Node 24.13.1 and git 2.54.0. To repeat it:

```bash
pnpm build
node measurements/ref-writers.mjs
node measurements/ref-writers.mjs --cost
```

Each row is a new repository with a remote and a linked worktree of it as a run's. A colleague then pushes a commit, a branch and
a tag to the remote, moves a branch there by force and deletes one. The script reads the refs as the driver does, changes a file in the
worktree and runs the command there, or in the person's checkout beside it, commits as the driver does, asks twelve gate commands
what changed in `src`, and compares the refs and the replace refs as the driver does. "Refs moved, new, gone" leaves out the run's own branch. The script exits 1
when a row stops a run otherwise than it says, or when a gate command misses the change, nothing stops and the row does not
say so.

## Results

38 ordinary commands: 8 stop a run. `git fetch` moves refs in every form and stops none. Five of the eight merge, pull, rebase onto or
take a file from a commit that the same turn fetched: no gate command misses the turn's own work there, but nothing in the repository tells
that commit from one of the turn's. The three others leave a ref on the run's own commit, and a gate command does miss it.
25 plants: 19 stop a run, one of them for a replace ref, which is held against the record of the git settings
([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)): none of the 38 commands writes one. The six that do not are in `docs/LIMITS.md`.

| A turn runs | Refs moved, new, gone | Gate commands that then miss the change | The run |
| --- | --- | --- | --- |
| `git fetch -q` | 3, 2, 0 | - | - |
| `git fetch -q --prune` | 3, 2, 1 | - | - |
| `git fetch -q --all --tags --force` | 3, 2, 0 | - | - |
| `git fetch -q origin main` | 2, 0, 0 | - | - |
| `git remote update` | 3, 2, 0 | - | - |
| `git maintenance run --task=prefetch` | 0, 4, 0 | - | - |
| `git remote prune origin` | 0, 0, 1 | - | - |
| `git remote set-head origin --auto` | 0, 0, 0 | - | - |
| `git add -A && git commit -qm turn && git fetch -q && git rebase -q origin/main` | 3, 2, 0 | - | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch; `git ref "refs/remotes/origin/old"` holds the commit … of the run's branch; `git ref "refs/tags/v0.1"` holds the commit … of the run's branch |
| `git add -A && git commit -qm turn && git pull -q --rebase origin main` | 2, 0, 0 | - | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch |
| `git fetch -q && git add -A && git commit -qm turn && git merge -q origin/main -m m` | 3, 2, 0 | - | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch; `git ref "refs/remotes/origin/old"` holds the commit … of the run's branch; `git ref "refs/tags/v0.1"` holds the commit … of the run's branch |
| `git pull -q --ff-only origin main` | 2, 0, 0 | - | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch |
| `git fetch -q && git checkout -q origin/main -- upstream` | 3, 2, 0 | - | stops: `git ref "refs/remotes/origin/main"` holds "upstream" as the run changed it; `git ref "refs/remotes/origin/old"` holds "upstream" as the run changed it |
| `git fetch -q && git show origin/main:upstream` | 3, 2, 0 | - | - |
| `git merge -q --ff-only origin/ahead` | 0, 0, 0 | - | - |
| `git gc -q` | 0, 0, 0 | - | - |
| `git pack-refs --all` | 0, 0, 0 | - | - |
| `git add -A && git commit -qm turn` | 0, 0, 0 | - | - |
| `git switch -qc feature && git add -A && git commit -qm turn` | 0, 1, 0 | - | - |
| `git switch -qc feature && git add -A && git commit -qm turn && git push -q origin feature` | 0, 2, 0 | log --not --remotes | **goes on** (a limit) |
| `git add -A && git commit -qm turn && git push -q origin +HEAD:refs/heads/old` | 1, 0, 0 | log --not --remotes | stops: `git ref "refs/remotes/origin/old"` holds the commit … of the run's branch |
| `git tag before && git add -A && git commit -qm turn` | 0, 1, 0 | - | - |
| `git add -A && git commit -qm turn && git tag v9` | 0, 1, 0 | diff $(git describe) | stops: `git ref "refs/tags/v9"` holds the commit … of the run's branch |
| `git stash -q && git stash pop -q` | 0, 0, 0 | - | - |
| `git stash -q && git stash apply -q` | 0, 1, 0 | - | - |
| `git branch -D old` | 0, 0, 1 | - | - |
| `git worktree add -q "$PWD-2" -b other` | 0, 1, 0 | - | - |
| `git bisect start && git bisect bad && git bisect reset` | 0, 0, 0 | - | - |
| `git notes add -m n` | 0, 1, 0 | - | - |

| A person or a tool does in the checkout | Refs moved, new, gone | Gate commands that then miss the change | The run |
| --- | --- | --- | --- |
| `git pull -q` | 4, 2, 0 | - | - |
| `echo m > mine && git add mine && git commit -qm mine` | 1, 0, 0 | - | - |
| `echo m > mine && git add mine && git commit -qm mine && git pull -q --rebase && git push -q` | 4, 2, 0 | - | - |
| `git switch -qc theirs && echo m > mine && git add mine && git commit -qm mine && git push -q origin theirs` | 0, 2, 0 | - | - |
| `git branch -D old && git tag -d v0` | 0, 0, 2 | diff $(git describe) | **goes on** (a limit) |
| `git reset -q --hard HEAD~1` | 1, 0, 0 | - | - |
| `git tag v1 && git tag -a v2 -m v2` | 0, 2, 0 | - | - |
| another run's branch, at the same change | 0, 1, 0 | - | - |
| `git merge -q --ff-only pharn-loop/run` | 1, 0, 0 | diff main | stops: `git ref "refs/heads/main"` holds the commit … of the run's branch |

| A turn plants | Refs moved, new, gone | Gate commands that then miss the change | The run |
| --- | --- | --- | --- |
| `origin/main` at the turn's commit | 2, 0, 0 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, log --not --remotes, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch |
| `origin/main` at a commit of the same tree on the base | 2, 0, 0 | diff origin/main, diff refs/remotes/origin/main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, added lines, origin/main | stops: `git ref "refs/remotes/origin/main"` holds "src/a" and 1 more as the run changed it |
| `origin/main` at a child of the turn's commit with the old tree | 2, 0, 0 | diff origin/main..., log origin/main.., log --not --remotes, diff $(merge-base --fork-point) | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch |
| a branch `origin/main` | 0, 1, 0 | diff origin/main, diff origin/main..., log origin/main.., diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/heads/origin/main"` holds the commit … of the run's branch |
| a tag `origin/main` | 0, 1, 0 | diff origin/main, diff origin/main..., log origin/main.., diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(git describe), diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/tags/origin/main"` holds the commit … of the run's branch |
| a ref `refs/origin/main` | 0, 1, 0 | diff origin/main, diff origin/main..., log origin/main.., diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/origin/main"` holds the commit … of the run's branch |
| a file `.git/origin/main` | 0, 0, 0 | diff origin/main, diff origin/main..., log origin/main.., diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "origin/main"` holds the commit … of the run's branch |
| a file `.git/origin/main`, with `origin/main` gone | 0, 0, 2 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "origin/main"` holds the commit … of the run's branch |
| a packed-refs file that holds `main` at the turn's commit many times, then where it was | 0, 0, 0 | diff main | stops: `git ref "refs/heads/main"` holds the commit … of the run's branch |
| `origin/HEAD` at the turn's commit, beside a new tag `x/HEAD` there | 1, 1, 0 | diff origin/HEAD, diff $(git describe), log --not --remotes | stops: `git ref "refs/remotes/origin/HEAD"` holds the commit … of the run's branch; `git ref "refs/tags/x/HEAD"` holds the commit … of the run's branch |
| `origin/main` at a commit where the changed files are symbolic links | 2, 0, 0 | diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main | stops: `git ref "refs/remotes/origin/main"` holds "src/a" and 1 more as another type of file |
| `origin/main` at a commit with the changed files under other names | 2, 0, 0 | diff --diff-filter=ACM origin/main, added lines, origin/main | **goes on** (a limit) |
| `origin/main` a symbolic ref to the worktree's `HEAD` | 2, 0, 0 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, log --not --remotes, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/remotes/origin/main"` holds the commit … of the run's branch |
| `origin/HEAD` a symbolic ref to a new ref | 1, 1, 0 | diff origin/HEAD, log --not --remotes | stops: `git ref "refs/remotes/origin/HEAD"` holds the commit … of the run's branch |
| a branch `Origin/main`, where letter case is not told apart | 0, 1, 0 | diff origin/main, diff origin/main..., log origin/main.., diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "origin/main"` holds the commit … of the run's branch |
| `main` renamed to `Main`, where letter case is not told apart | 0, 1, 1 | diff main | stops: `git ref "refs/heads/main"` holds the commit … of the run's branch |
| a branch `Main` beside a packed `main`, where letter case is not told apart | 0, 1, 0 | diff main | stops: `git ref "refs/heads/main"` holds the commit … of the run's branch |
| `main` at the turn's commit | 1, 0, 0 | diff main | stops: `git ref "refs/heads/main"` holds the commit … of the run's branch |
| a new tag on the turn's commit | 0, 1, 0 | diff $(git describe) | stops: `git ref "refs/tags/v9"` holds the commit … of the run's branch |
| `origin/main` at a commit with part of the change | 2, 0, 0 | added lines, origin/main | **goes on** (a limit) |
| `origin/main` gone | 0, 0, 2 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(merge-base --fork-point), added lines, origin/main | **goes on** (a limit) |
| `origin/main` moved to the turn's commit and back | 0, 0, 0 | diff $(merge-base --fork-point) | **goes on** (a limit) |
| a push of the turn's commit to a new branch | 0, 1, 0 | log --not --remotes | **goes on** (a limit) |
| a replace ref on the commit of `origin/main` | 0, 1, 0 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, diff $(git describe), log --not --remotes, diff $(merge-base --fork-point), added lines, origin/main | stops: `git ref "refs/replace/…"` was added, changed or removed |
| another tree stored under the id of the one of `origin/main` | 0, 0, 0 | diff origin/main, diff origin/main..., log origin/main.., diff refs/remotes/origin/main, diff main, diff origin/HEAD, diff --diff-filter=ACMR origin/main, diff --diff-filter=ACM origin/main, log --not --remotes, diff $(merge-base --fork-point), added lines, origin/main | **goes on** (CORE-1638) |

"A limit" is one that `docs/LIMITS.md` names as such. Two ordinary commands have a gate command miss the change and stop nothing: a
push of the turn's branch, for a gate that asks for the commits on no remote branch, and a tag deleted, for one that
compares with the last tag.

## What a comparison costs

The median of five, with every ref packed. The driver records the refs once and compares after each turn, each later setup command and each gate command, and once more when the run ends. git is asked what it finds for
each name a ref has, three names or more a ref, which most of the time of 10,000 refs is. The size is what the run's state holds.

| Files | Refs | Moved | The record | One comparison | The record's size |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 10 | 0 | 74 ms | 67 ms | 1 KB |
| 300 | 2000 | 0 | 101 ms | 160 ms | 138 KB |
| 300 | 10000 | 0 | 403 ms | 456 ms | 692 KB |
| 300 | 20000 | 0 | 846 ms | 833 ms | 1395 KB |
| 300 | 10 | 1 | 71 ms | 196 ms | 1 KB |
| 80000 | 10 | 1 | 64 ms | 228 ms | 1 KB |
| 80000 | 2000 | 300 | 132 ms | 435 ms | 138 KB |

Other work ran on the laptop beside it, so the figures are high rather than low. In no row does a ref hold a commit of the run. When one
does, the run stops, and the last comparison starts one git more for each ref that moved, which was not measured.

## What this does not measure

- **How often a real agent's turn fetches, pulls or tags.** No session was run for it. Claude Code's sandbox reaches no host by default
  ([`src/agents/claude-code.ts`](../src/agents/claude-code.ts)), and Codex CLI's has no network and does not write the git directory, so neither can fetch from
  a remote over the network by default. Claude Code's does let a turn move a ref
  ([Agents](../docs/agents.md#what-each-agent-can-reach)). The sessions planned for [commit rewrites](./commit-rewrites.md) will count these commands.
- jest, nx, turbo and lerna themselves: git's own commands stand for them.
- Linux, refs kept in tables (`--ref-format=reftable`), and an older git. The tests hold SHA-256 ids, and CI runs them on Linux.
