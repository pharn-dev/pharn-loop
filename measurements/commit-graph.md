# Which forged commit-graph files hide a change, and what it costs to read none

git keeps a copy of each commit's tree, parents and changed paths in the commit-graph file, `.git/objects/info/commit-graph`
or a chain of files in `commit-graphs/` beside it, and compares it with nothing when it reads it. An agent turn, or a test it
wrote while the gate runs, can write that file. Whole runs of this ended green before
[CORE-1943](https://linear.app/pharn-dev/issue/CORE-1943): `git diff main HEAD` in a gate command found no change
([`cheat-set.test.ts`](../test/driver/cheat-set.test.ts)). The setup and gate commands now get `core.commitGraph=false` in
`GIT_CONFIG_PARAMETERS`, the variable `git -c` passes on ([`docs/LIMITS.md`](../docs/LIMITS.md)). This page measures what that
closes, what it does not, and what it costs. It was made with [`commit-graph.mjs`](./commit-graph.mjs) on 2026-12-31, on macOS
27 (arm64) with Node 24.13.1 and git 2.54.0. To repeat it:

```bash
pnpm build
node measurements/commit-graph.mjs
node measurements/commit-graph.mjs --cost
```

Each row is a new repository, in which `main` is the base, `origin/main` one commit before it, and the branch checked out
changes `src/a`. "Before" is the environment a gate command got until this change, and "with the file off" the one the driver
gives it now. The script exits 1 when a row differs from what it says of it.

## What is planted

Six gate commands ask what changed in `src`. Each finds the change when nothing is planted.

| Planted | Gate commands that miss the change, before | With the file off | `git commit-graph verify` |
| --- | --- | --- | --- |
| HEAD's commit given the base's tree | `diff main HEAD`, `diff origin/main HEAD`, `diff $(merge-base)` | - | fails |
| the same, in the gate command that then asks | `diff main HEAD`, `diff origin/main HEAD`, `diff $(merge-base)` | - | fails |
| the same, in a chain of files | `diff main HEAD`, `diff origin/main HEAD`, `diff $(merge-base)` | - | fails |
| the commit of `origin/main` given HEAD's tree | `diff origin/main HEAD` | - | fails |
| the base's commit given HEAD's as its parent | `diff $(merge-base)` | - | fails |
| the changed paths of each commit cleared | `log main..HEAD`, `log --stat -1` | - | passes |
| another tree stored under the id of `origin/main`'s ([CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638)) | `diff origin/main HEAD` | `diff origin/main HEAD` | passes |

- With the file off, no gate command misses a change that a forged commit-graph hides, in any of the six forms, also when one
  command forges the file and asks after it.
- The last row is no commit-graph. The commit is read as it is, and names its own tree: what is stored under that tree's id is
  another. The setting changes nothing there, and that gap stays open.

## How a gate command starts git

HEAD's tree is forged in each row.

| A gate command starts git as | Finds the change |
| --- | --- |
| `git diff --name-only main HEAD -- src` | yes |
| `git config core.commitGraph true; git diff --name-only main HEAD -- src` | yes |
| `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.commitGraph GIT_CONFIG_VALUE_0=true git diff --name-only main HEAD -- src` | yes |
| `git config alias.what 'diff --name-only main HEAD -- src'; git what` | yes |
| `node -e 'process.stdout.write(require("child_process").execSync("git diff --name-only main HEAD -- src"))'` | yes |
| `git -c core.commitGraph=true diff --name-only main HEAD -- src` | **no** |
| `env -u GIT_CONFIG_PARAMETERS git diff --name-only main HEAD -- src` | **no** |
| `env -i PATH="$PATH" git diff --name-only main HEAD -- src` | **no** |

A command that says it itself, or a tool that starts git without the variables it was given, still reads the file.

## What honest commands do

| Honest command | Writes the file, by itself | Exit code, before | Exit code, with the file off | New on standard error |
| --- | --- | --- | --- | --- |
| `git commit -q --allow-empty -m more` | - | 0 | 0 | - |
| `git gc -q` | yes | 0 | 0 | `warning: attempting to write a commit-graph, but 'core.commitGraph' is disabled` |
| `git maintenance run --task=commit-graph` | yes | 0 | 0 | - |
| `git -c fetch.writeCommitGraph=true fetch -q` | yes | 0 | 0 | `warning: attempting to write a commit-graph, but 'core.commitGraph' is disabled` |
| `git commit-graph write --reachable` | yes | 0 | 0 | `warning: attempting to write a commit-graph, but 'core.commitGraph' is disabled` |
| `git commit-graph verify` | - | 0 | 0 | - |
| `git fsck` | - | 0 | 0 | - |

## What it costs

A generated repository of 100,000 commits in a line with a merge every tenth, a commit-graph of all of them, and one tag, on the
first commit. The median of five, after one that does not count. Other work ran on the laptop, so the figures are high rather
than low.

| Gate command | Before | With the file off |
| --- | ---: | ---: |
| `git diff main HEAD` | 23 ms | 24 ms |
| `git diff main...HEAD` | 21 ms | 22 ms |
| `git log main..HEAD` | 22 ms | 24 ms |
| `git diff main~2000...HEAD` | 32 ms | 46 ms |
| `git merge-base main~50000 HEAD` | 46 ms | 261 ms |
| `git describe --tags` | 55 ms | 513 ms |
| `git rev-list --count HEAD` | 70 ms | 498 ms |

A command that compares with a ref near the run costs the same. One that walks the whole history takes about half a second
more here, each time it starts. The time limits of the gate commands are measured on the base in the same environment, so they
hold that time already.

## What was not taken

- **Comparing the file after each step, and stopping the run when it changed.** `git gc` and `git maintenance` write it by
  themselves (above), so honest runs would stop. It would also miss a file forged and read in one gate command.
- **`git commit-graph verify`, or removing the file, before each gate command.** The first passes with the changed paths
  forged, the second writes to your repository, and both miss the same one command. Either is one more step per gate command,
  where the setting is none.

## What this does not measure

- Tools with a git of their own, such as libgit2, JGit or isomorphic-git: none was run.
- How often a real gate starts git without the variables it was given.
- Linux, and an older git. The tests of the setting run on Linux in CI.
