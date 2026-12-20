# What a gate round that starts from the commit alone costs

Each gate round after an agent turn starts from the turn's commit alone: the driver removes every other
file from the run's worktree, checks the commit out and runs the setup command again
([CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266)). This is the measurement that decided it.
Measured on 2026-12-20 on a laptop with 8 GB, macOS, Node 24.13.1 and git 2.54, one
command at a time, with at most two test workers. To repeat a row:

```bash
node measurements/clean-rounds.mjs <project> <work> "<setup>" ["<gate command>"...]
```

It prints the row, named by the project's directory: the first cell of each row below was written by hand.
With no gate command it measures the setup command and the removal only, as the install-only rows. With gate
commands it also prints how many files git ignores after two rounds and how many the second changed.
"Added per round" is what a round after an agent turn now costs more: the removal and checkout, the setup
again, and the round after it less the round on the same files, each as its cell shows it.

## What it costs

| Project | Setup at entry | Entry round | Round on the same files | Removal and checkout | Setup again | Round after it | Added per round |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A small npm project, node's test runner | 1.3 s | 14.8 s | 14.3 s | 0.4 s | 0.8 s | 15.6 s | 2.5 s |
| This repository (pnpm, vitest, its unit tests only) | 1.3 s | 6.6 s | 3.9 s | 0.2 s | 1.4 s | 6.0 s | 3.7 s |
| An npm library, vitest, builds `dist` | 1.8 s | 125.1 s | 119.6 s | 0.9 s | 1.7 s | 130.0 s | 13.0 s |
| A pnpm workspace, install only | 1.3 s | | | 1.8 s | 0.7 s | | 2.5 s |
| A Next.js application, npm, install only | 11.2 s | | | 6.3 s | 9.9 s | | 16.2 s |

- Each setup command also passed with npm and pnpm offline after the first: no download.
- Not in the table: before the removal the driver reads every directory of the worktree for a file system
  mounted in it. That took 0.5 to 1.2 s for an application with 79,000 files under `node_modules`, with
  other work on the laptop. A resume that reads the times of every file took 2.1 to 3.7 s there, once.
- The application's gate is in the [real runs](./real-run-2026-12-20.md): setup 15.8 to 23.2 s, an
  entry round of 601 to 689 s and a later one of 555 to 651 s on a GitHub-hosted runner. A round there
  costs the setup and 37 to 46 s of cold caches more, most of it the type check, in runs of 30 to 44
  minutes.

## What was weighed against it

One more round at the end, on a second checkout, gives the same answer once per run and costs a setup and
a whole round: about 620 s more for that application, where this costs about 65 s per round. It also tells
the agent of a missing lockfile only after a whole green round. Comparing the files git ignores would stop
honest runs: in every project whose gate ran, the second round rewrote ignored files, 1, 105 and 157 of
them, coverage, build outputs and caches in `node_modules`.

## What it finds

Whole runs with pharn-guard 0.16.0 and a stub agent, each squash then tested in a new clone with only the
setup command run. Before the change each of these ended green, and its squash failed the same tests there:

- a module the turn writes in `node_modules`, in `dist`, under an ignored directory, in a directory named
  `.git`, or excluded by `.git/info/exclude`, by `core.excludesFile` or by an ignored `.gitignore`;
- a package the turn edits in `node_modules`, and a `node` it puts in `node_modules/.bin`;
- four mistakes an honest agent makes: a package installed without its lockfile, or not recorded at all, a
  source file removed whose build output stays, and a `.env` the code needs.

After it each is red, and in the four mistakes the fix turn got the failing command and ended the run green
with a squash that passes in a new clone. Three honest runs, with no setup command, with a package added
and locked, and with a build, stayed green.
