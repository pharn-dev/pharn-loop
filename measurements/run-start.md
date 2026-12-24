# What starting from the base alone costs a run

`run` makes its worktree with the repository's own configuration, and git runs the programs that names. So once the
worktree is made, `run` kills what those left running, copies the base's objects again and checks the base out again
from the copy, as each round does ([CORE-1530](https://linear.app/pharn-dev/issue/CORE-1530)). This is what that adds to
the start of a run. Measured on 2026-12-24 on a laptop with 8 GB, macOS 27.0, Node 24.13.1 and git 2.54.0, with other
work on the machine (a load of 4 to 6). To repeat a row, after `pnpm build` here and in a checkout of the commit before the change:

```bash
node measurements/run-start.mjs <files> <times> <dist before> dist
```

Each time is from the start of the process to its first line, which `run` prints once the worktree is ready: the middle
of the runs, and the fastest and the slowest. The two builds take turns. The repositories are generated: ten files of
about 2.5 KB in each directory. With no setup command; with one, `run` also reads again the files it reaches.

| Files | Directories | Runs | Start before | Start now | More |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 300 | 30 | 9 | 0.89 s (0.88–0.92) | 1.29 s (1.25–1.35) | 0.4 s |
| 12,000 | 1,200 | 5 | 3.26 s (3.23–4.74) | 6.50 s (6.10–6.58) | 3.2 s |

It is paid once a run. A round after an agent turn already makes the same copy and checkout
([copy](./object-copy.md), [checkout](./clean-rounds.md)).
