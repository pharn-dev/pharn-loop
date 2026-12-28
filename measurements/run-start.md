# What starting from the base alone costs a run

`run` makes its worktree with the repository's own configuration, and git runs the programs that names. So once the
worktree is made, `run` ends what it can show those left running, copies the base's objects again and checks the base out again
from the copy, as each round does ([CORE-1530](https://linear.app/pharn-dev/issue/CORE-1530)). This is what that adds to
the start of a run. Measured on 2026-12-24 on a laptop with 8 GB, macOS 27.0, Node 24.13.1 and git 2.54.0, with other
work on the machine (a load of 8 to 10). To repeat a row, after `pnpm build` here and in a checkout of the commit before the change:

```bash
node measurements/run-start.mjs <files> <times> <dist before> dist
```

Each time is from the start of the process to its first line, which `run` prints once the worktree is ready: the middle
of the runs, and the fastest and the slowest. The two builds take turns. The repositories are generated: ten files of
about 2.5 KB in each directory. With no setup command; with one, `run` also reads again the files it reaches.

| Files | Directories | Runs | Start before | Start now | More |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 30 | 11 | 0.92 s (0.88–1.21) | 1.54 s (1.34–1.86) | 0.6 s |
| 12,000 | 1,200 | 5 | 4.54 s (3.88–5.50) | 7.76 s (6.95–8.47) | 3.2 s |

About 0.1 s of it is the mark that tells what those gits left running, as the same builds with and without it showed
in the same 11 runs of 300 files (1.43 s and 1.54 s). The rest is the copy and the checkout.

Two later checks, what else leads to the run's branch (three git calls) and `ps` beside `lsof`, are not in the table. Seven
runs of 300 files without and with them, at a load of 10 to 18: 1.41 s (1.36–2.59) and 1.60 s (1.41–2.96).

It is paid once a run. A round after an agent turn already makes the same copy and checkout
([copy](./object-copy.md), [checkout](./clean-rounds.md)).

## Every stored copy of the base's objects

Before it makes anything, `run` hashes each copy the repository stores of an object of the base, and reads the base's files once
as your git does ([CORE-1611](https://linear.app/pharn-dev/issue/CORE-1611)). Measured on 2026-12-28 on the same laptop, with
other work on it, on the same generated files, five times each; this part alone, with no run around it:

```bash
node measurements/run-start.mjs <files> <times> base
```

| Files | In one pack | Each object a file of its own |
| ---: | ---: | ---: |
| 300 | 0.12 s (0.09–0.13) | 0.20 s (0.18–0.21) |
| 12,000 | 0.25 s (0.18–0.34) | 3.19 s (2.53–3.96) |
| 80,000 | 0.98 s (0.95–1.10) | 34.07 s (33.19–38.66) |

A clone has its objects in packs. So does a repository that git packs by itself: `git commit` and others start that once there are
about 6,700 objects that are files of their own, so the last column's two larger rows need `gc.auto` or `maintenance.auto` turned
off, as the script does. `git gc` ends it.
