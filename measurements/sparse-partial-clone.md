# What a run costs in a sparse partial clone of a large repository

A run's worktree holds every file of the base, whatever sparse checkout the developer's checkout has
([CORE-1342](https://linear.app/pharn-dev/issue/CORE-1342)). In a sparse partial clone, such as one
`scalar clone` makes, `run` so fetches the contents of the files the sparse checkout leaves out, and each
round after an agent turn checks the whole commit out again. This is the measurement that decided whether
`run` should refuse such a clone rather than fetch ([CORE-1371](https://linear.app/pharn-dev/issue/CORE-1371)).
Measured on 2026-12-22 on a laptop with 8 GB, macOS 27.0.1, Node 24.13.1 and git 2.54.0, over a home
connection to GitHub, one run at a time. To repeat a row, after `pnpm build`:

```bash
node measurements/sparse-partial-clone.mjs <repository> <work> [--scalar] [--times 2] [--sandbox-off]
```

Each measure is a whole run of two agent turns, the first red and the second green, with a command as the
agent, a gate command that does nothing else, and a stand-in for pharn-guard. So the times are those of the
driver and its git: a project's setup, tests and agent come on top. Each clone was measured in pairs: a run
in the clone as it was made, then one in the same clone, which then holds every file and has nothing to fetch.

## Result

| Repository | Files | Directories | Contents the clone lacks | Size of the files | Packs of the clone | Fetched | Fetch | Start | Start, nothing to fetch | Round | Round, nothing to fetch |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| angular/angular, `scalar clone` | 11,798 | 2,745 | 10,798 | 123 MB | 68 MB | 60 MB | 5.8–7.7 s | 11.8–24.3 s | 5.1–17.0 s | 7.8–33.2 s | 8.6–26.8 s |
| microsoft/vscode, shallow | 21,743 | 4,739 | 21,189 | 384 MB | 1 MB | 103 MB | 21.6–22.2 s | 34.3–45.9 s | 12.0–13.6 s | 15.7–29.6 s | 17.0–35.6 s |
| microsoft/TypeScript, `scalar clone` | 70,188 | 746 | 67,152 | 233 MB | 1111 MB | 45 MB | 11.8–20.5 s | 48.2–65.2 s | 19.7–48.7 s | 22.8–59.2 s | 31.7–58.3 s |
| kubernetes/kubernetes, shallow | 32,122 | 6,187 | 24,676 | | 1 MB | none | | refused after 0.7 s | | | |

"Start" is from the command to the first gate command, and "Round" from the end of an agent turn to the step
after its gate command. Each cell is the lowest and the highest of two pairs, and of both rounds of each.

- **The fetch is made once.** git asks for every missing file in one fetch, at the checkout of the worktree.
  No later step of any run fetched, and neither did the second run: the contents stay in the clone's packs
  once the run's worktree is gone.
- **It made the start 7 to 34 s longer**, about as long as one or two of the driver's own rounds there. In
  the pairs it was 7 and 7 s for angular, 21 and 34 s for vscode, 28 and 17 s for TypeScript.
- **A round costs no more in a sparse partial clone.** With nothing to fetch the rounds took as long, within
  the noise. What a round costs is the size of the commit: its files are committed, copied, removed, checked
  out and read back, and so they are in a full clone.
- **The times are noisy.** Other work ran on the laptop, and the same step took up to four times as long in
  one pair as in the other. The counts and the sizes do not depend on it.
- **A repository of many directories is refused before anything is fetched.** The gate's sandbox pins at most
  5,000 directories on macOS and 2,900 on Linux ([measured](./gate-directory-moves.md)), and `run` counts
  them from the trees, which such a clone holds. On Linux, vscode would be refused too. Only
  `"gateSandbox": false` at the base lets such a base reach the fetch.

## Decision: `run` fetches, and does not refuse

- The cost is paid once per clone and base, and is small next to a run, whose agent turns and gate take minutes.
- A refusal would have the developer fetch the same files by hand, by turning their own sparse checkout off
  or making a full clone, for the same download.
- Keeping the developer's sparse checkout in the run instead would leave files of the commit off the disk,
  which a test could write, load and remove unseen (CORE-1342).
- What is too large ends in a refusal already: by the directory limit before the fetch, or after 30 minutes
  of checkout, which kills it. At the slowest rate above, 2.2 MB/s, 30 minutes are about 4 GB.

It would be decided again for a repository, within the directory limit, whose fetch takes many minutes: `run`
prints nothing until its worktree is made, and does not say that it is fetching.

## Not measured

- Linux, and a clone with more directories than the sandbox pins and the sandbox off.
- A server that speaks the GVFS protocol, such as Azure Repos with Microsoft's own build of git: it serves
  missing objects another way.
- A remote that is slow to answer or stalls ([CORE-1377](https://linear.app/pharn-dev/issue/CORE-1377)), and a
  turn that merges files the clone never fetched ([CORE-1389](https://linear.app/pharn-dev/issue/CORE-1389)).
