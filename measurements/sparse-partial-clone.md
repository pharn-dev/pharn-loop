# What a run costs in a sparse partial clone of a large repository

A run's worktree holds every file of the base, whatever sparse checkout the developer's checkout has
([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). In a sparse partial clone, such as one
`scalar clone` makes, `run` so fetches the contents of the files the sparse checkout leaves out, and each
round after an agent turn checks the whole commit out again. This is the measurement that decided whether
`run` should refuse such a clone rather than fetch ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371)).
Measured on 2026-12-22 on a laptop with 8 GB, macOS 27.0.1, Node 24.13.1 and git 2.54.0, over a home
connection to GitHub, one run at a time. To repeat a row, after `pnpm build`:

```bash
node measurements/sparse-partial-clone.mjs <repository> <work> [--scalar] [--times 2] [--sandbox-off] [--setup <command>]
```

Each measure is a whole run of two agent turns, the first red and the second green, with a command as the
agent, a gate command that does nothing else, and a stand-in for pharn-guard. So the times are those of the
driver and its git: a project's setup, tests and agent come on top. The runs were made in sets of three: one in
the clone as it was made, one in the same clone, which then holds every file and has nothing to fetch, and one in
a full clone of the same commit, neither sparse nor partial, and shallow. The last two change places in every
other set.

## Result

With no setup command and no `.pharn/loop.json` at the base, two sets for each repository:

| Repository | Files | Directories | Contents the clone lacks | Size of the files | Packs of the clone | Fetched | Fetch | Start | Start, nothing to fetch | Start, full clone | Round | Round, nothing to fetch | Round, full clone |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| angular/angular, `scalar clone` | 11,798 | 2,745 | 10,798 | 123 MB | 68 MB | 60 MB | 4.6–5.3 s | 8.4–9.3 s | 4.0–4.6 s | 4.0–5.3 s | 7.5–8.2 s | 7.1–8.8 s | 6.8–8.1 s |
| microsoft/vscode, shallow | 21,743 | 4,739 | 21,189 | 384 MB | 1 MB | 103 MB | 24.1–25.7 s | 32.8–33.8 s | 8.2–8.8 s | 8.9–9.9 s | 12.5–15.2 s | 12.0–14.1 s | 12.9–14.3 s |
| microsoft/TypeScript, `scalar clone` | 70,188 | 746 | 67,152 | 233 MB | 932 MB | 45 MB | 9.0–10.8 s | 26.8–34.5 s | 22.5–23.2 s | 13.5–16.8 s | 18.5–24.8 s | 23.0–24.7 s | 19.4–23.1 s |
| kubernetes/kubernetes, shallow | 32,122 | 6,187 | 24,676 | | 1 MB | none | | refused after 0.2 s | | | | | |

"Start" is from the command to the first step, and "Round" from the end of an agent turn to the step after its
gate command. Each cell is the lowest and the highest of two sets, and of both rounds of each.

With an install as the setup command, one set for each repository, before `run` read those files together and since.
The command, `npm ci --help`, is an install to `run` and installs nothing:

| Repository | `package.json` files | Reads | Fetches | Fetched | Fetch | Start | Start, nothing to fetch | Start, full clone |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| angular/angular, `scalar clone` | 86 | one at a time | 73 | 60 MB | 58 s | 69 s | 8 s | 8 s |
| | | together | 2 | 60 MB | 6 s | 11 s | 5 s | 5 s |
| microsoft/vscode, shallow | 140 | one at a time | 3,157 | 106 MB | 42 min | 54 min | 13 min | 135 s |
| | | together | 21 | 103 MB | 41 s | 58 s | 14 s | 16 s |

- **The checkout of the worktree makes one fetch.** git asks there for every file still missing at once. No later
  step of any run fetched, and neither did the second run: the contents stay in the clone's packs once the run's
  worktree is gone. With no setup command it made the start 4 to 26 s longer: 4 and 5 s for angular, 26 and 24 s
  for vscode, 12 and 4 s for TypeScript.
- **What `run` reads of the base before that is fetched first**, when the clone lacks it. `.pharn/loop.json` is one
  more fetch: in a small repository whose base holds it, the first run made two.
- **With an install as the setup command, the files it reaches are fetched together, level by level.** `run` then
  reads every `package.json` of the base, each file their install scripts name, and each file those name, to any
  depth, to compare them as gate files. Each level is one fetch, however many files it holds: one in angular, and 20
  in vscode, for about 3,200 files. The last fetch of each run is the checkout's.
- **Read one at a time, those files were the whole cost.** At 0.8 s a fetch, vscode's took 42 minutes. Each fetch
  left a pack of its own, and every later git call looked through them: with nothing left to fetch the start still
  took 13 minutes, and the rounds 22 to 34 s, against 15 s in a full clone. Read together, the rounds took 16 to 19 s
  in that clone, against 14 to 18 s in a full one.
- **In a full clone the time went to processes.** `run` started three git processes for each file, and now starts a
  few for each level: 16 s to vscode's first step, against 135 s.
- **With no setup command, a round costs about what it does in a full clone.** The mean of the rounds in the sparse
  partial clone, both runs of each set together, was 7.9 s against 7.3 s in the full clone for angular, 13.4 s
  against 13.5 s for vscode, and 22.4 s against 20.6 s for TypeScript: up to 9% more, less than the rounds of one
  repository differ among themselves. What a round costs is the size of the commit: its files are committed,
  copied, removed, checked out and read back. TypeScript's start with nothing to fetch was 6 to 9 s longer than in
  the full clone, which is shallow where the `scalar clone` holds the history.
- **The times are noisy.** The same step took up to a third longer in one set than in the other. The counts and
  the sizes do not depend on it.
- **A repository of many directories is refused before the checkout's fetch.** The gate's sandbox pins at most
  5,000 directories on macOS and 2,900 on Linux ([measured](./gate-directory-moves.md)), and `run` counts them from
  the trees, which such a clone holds. On Linux, vscode would be refused too. What `run` reads before it, above, is
  fetched all the same: a repository of 5,102 directories was refused after one fetch when its base held
  `.pharn/loop.json`, and after two when it also held ten `package.json` files below its root and the setup command
  was an install, 11 when they were read one at a time. Only `"gateSandbox": false` at the base lets such a base
  reach the checkout.

## Decision: `run` fetches, and does not refuse

- The checkout's fetch is paid once per clone and base, and is small next to a run, whose agent turns and gate take
  minutes.
- A refusal would have the developer fetch the same files by hand, by turning their own sparse checkout off
  or making a full clone, for the same download.
- Keeping the developer's sparse checkout in the run instead would leave files of the commit off the disk,
  which a test could write, load and remove unseen (CORE-1342).
- A checkout that is too large ends in a refusal already: by the directory limit before its fetch, or after 30
  minutes, which kills it. At the slowest rate above, 4 MB/s, 30 minutes are about 7 GB.

The decision covers the reads before the checkout too, now that they are fetched together: they too are paid once
per clone and base, and end after 30 minutes. One at a time, vscode's 42 minutes were not small next to a run.

It would be decided again for a repository, within the directory limit, whose checkout's fetch takes many minutes:
`run` prints nothing until its worktree is made, and does not say that it is fetching.

## Not measured

- Linux, and a clone with more directories than the sandbox pins and the sandbox off.
- A server that speaks the GVFS protocol, such as Azure Repos with Microsoft's own build of git: it serves
  missing objects another way.
- A remote that is slow to answer or stalls ([CORE-1377](https://linear.app/pharn-dev/issue/CORE-1377)), and a
  turn that merges files the clone never fetched ([CORE-1389](https://linear.app/pharn-dev/issue/CORE-1389)).
