# What a copy of a run's objects costs

A round checks the turn's commit out, and the check reads the run, from a copy of their objects that git
wrote from their content: `git pack-objects` reads them from the repository and `git index-pack` writes
them to a new object directory under the ids it computes
([CORE-1344](https://linear.app/pharn-dev/issue/CORE-1344)). This is the measurement that decided it.
Measured on 2026-12-21 on a laptop with 8 GB, macOS, Node 24.13.1 and git 2.54.0, one command at a time.
The two generated repositories were built with `git fast-import`. To repeat a row, after `pnpm build`:

```bash
node measurements/object-copy.mjs <repo> <base> <head> [--round <work>] [--alternatives]
node measurements/object-copy.mjs --generate <dir> [--files 80000] [--mean 12000] [--commits 1000000]
```

The first prints the row for the base's and the head's trees, named by the repository's directory, a row
for their commits and trees alone, and one for the objects new since the base only. Each time is the fastest and the slowest of three runs.
`--round <work>` also times the round's removal and `reset --hard`, in a worktree of a shared clone in
`<work>`, and `--alternatives` the other ways below. `--generate` builds the two repositories and prints the
commands that measure them; the same arguments build the same repositories. The first cell of each row below
was written by hand.

## What it costs

| Repository | Files | Objects | Size | Copy (`pack-objects \| index-pack`), base and head trees | Re-hash in place (not taken) | Round's removal and `reset --hard` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| This repository, at d5d6ce1 | 225 | 291 | 3.0 MB | 0.15–0.16 s | 0.03 s | 0.06 s |
| A Next.js application | 3,853 | 4,593 | 33.7 MB | 0.40–0.51 s | 0.14 s | |
| Generated, 80,000 files (a tree the size of Linux's) | 80,003 | 84,274 | about 970 MB (420 MB packed) | 7.7–7.8 s | 3.3–4.3 s | 15.9–17.6 s |
| The same, objects new since the base only | | 71 | 0.8 MB | 0.07 s | 0.1 s | |

The commits and trees alone, without the files, which the driver copies after each step it compares, and
once more per round after the checkout
([CORE-1384](https://linear.app/pharn-dev/issue/CORE-1384)), measured on 2026-12-23 on the same laptop with
the same versions, with other processes running beside it:

| Repository | Files | Both trees: objects | Copy | Commits and trees alone: objects | Copy |
| --- | ---: | ---: | ---: | ---: | ---: |
| This repository, at 13ab631 | 280 | 333 | 0.19 s | 32 | 0.09 s |
| Generated, 80,000 files of 1,200 bytes on average (`--mean 1200`) | 80,003 | 84,275 | 1.2–1.4 s | 4,249 | 0.15 s |

- A step's copy holds no file, so the size of the files does not change its cost, only the number of
  directories and entries does. The first table's generated files are ten times as large; the copy of the
  trees alone was not measured there.
- The first table's row of this repository is the script's. The other rows are from the first measurement, with the
  scripts this one was made from, on the same laptop the same day; their size is that of the work tree.
- The copy is made once at the entry check, for the base's tree, and per round twice: the turn's
  commit before the round's checkout, and the base and the head at the check. That is under 1 s per
  round for most projects, and about 15 s per round for a tree of 1 GB, next to the 16 to 18 s that the
  round's removal and checkout already cost there.
- Copying the objects new since the base only, into a copy kept from one round to the next, would cost
  0.07 s per round after the first: [CORE-1382](https://linear.app/pharn-dev/issue/CORE-1382). It needs
  the kept copy checked before each use, and a new one after a resume.
- The copy writes about the packed size of the trees to the temporary directory, 420 MB for the
  generated tree, and removes it once the round's checkout or the check has read it. pharn-loop killed
  while it makes or reads a copy leaves it there, named `pharn-loop-objects-` and six characters for a
  round's copy, or inside the check's `pharn-loop-git-` directory; nothing removes it later.

## A submodule's own objects

What the driver reads of a checked-out submodule's objects goes into the same copy
([CORE-1383](https://linear.app/pharn-dev/issue/CORE-1383)): its trees when it compares them, and every
file of its commit when the run moved it. To repeat a pair of rows, after `pnpm build` and with the `dist/`
of a build from before the change:

```bash
node measurements/object-copy.mjs --submodule <dir> --files 4000 --mean 2500 --before <dist>
```

It generates a repository with one checked-out submodule and times the driver's comparisons after each kind
of step, with one build and the other in turn. Each time is the median of 9. The copy of the repository's
own trees is not counted. Measured on 2026-12-23 on the same laptop with the same versions, with other
processes running beside it. "Before" is `main` at 3594cb1, which made no copy of a submodule's files: the
script times that copy with either build, and its time is left out of those rows.

| Files, build | Packed | After a gate command | After an agent turn | After a later setup command | After a gate command, submodule moved | Copy of all its files, once per round, submodule moved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 20, before | 0.1 MB | 0.21 s | 0.43 s | 0.19 s | 0.21 s | – |
| 20, now | 0.1 MB | 0.21 s | 0.53 s | 0.29 s | 0.32 s | 0.07 s |
| 4,000, before | 5.2 MB | 0.24 s | 0.49 s | 0.35 s | 0.23 s | – |
| 4,000, now | 5.2 MB | 0.23 s | 0.57 s | 0.46 s | 0.34 s | 0.17 s |
| 50,000, before | 20.7 MB | 0.51 s | 1.06 s | 2.13 s | 0.49 s | – |
| 50,000, now | 20.7 MB | 0.50 s | 1.16 s | 2.35 s | 0.64 s | 0.61 s |

- Up to 4,000 files, it adds about 0.1 s after an agent turn and 0.1 s after a later round's setup command,
  and nothing after a gate command. For a submodule the run moved it also adds 0.1 s after each gate command,
  and the copy of its files before the round.
- The rows of 50,000 files, of 600 bytes on average, add 0.1 to 0.2 s per step.
- One submodule was measured. Each more adds its own copies.

## The base, before the run's first step

`run` reads its base from a copy of the base's commit and trees, and holds the new worktree against it
([CORE-1535](https://linear.app/pharn-dev/issue/CORE-1535)). To repeat a row, after `pnpm build`:

```bash
node measurements/object-copy.mjs --entry <repo> [--setup <command>]
```

It makes a run's worktree in a shared clone of the repository, once as before the change and once with the
listing that has a clone fetch its trees, the copy and the comparison, in turn. With `--setup` it also reads what
that setup command reaches, with the submodules checked out. Each time is the median of 9.
Measured on 2026-12-23 on the same laptop with the same versions, with other processes running beside it; the last
four rows on 2026-12-24, twice each and the one with a setup command four times, with files of 600 bytes on average.

| Repository | Files | Worktree alone | With the copy | Difference |
| --- | ---: | ---: | ---: | ---: |
| Generated, 300 files | 303 | 0.37 s | 0.47 s | 0.10 s |
| This repository, with a `.gitattributes` | 291 | 0.45–0.47 s | 0.61–0.65 s | 0.16–0.18 s |
| Generated, 80,000 files of 1,200 bytes on average | 80,003 | 15.68 s | 15.68 s | within the noise |
| Generated, 300 files and a submodule of 302 | 301 | 0.40–0.42 s | 0.49–0.53 s | 0.09–0.11 s |
| The same, with a setup command that runs a script of the submodule, which runs another | 301 | 0.49–0.57 s | 0.68–0.80 s | 0.19–0.23 s |
| Generated, 5,000 files | 5,000 | 1.11–1.13 s | 1.21–1.26 s | 0.10–0.13 s |
| The same, with `* text eol=crlf` in its `.gitattributes` | 5,001 | 1.90–2.15 s | 2.16–2.44 s | 0.27–0.29 s |

A submodule the setup command reaches adds 0.1 s, for a copy of its trees. A base with a `.gitattributes` costs one
more copy, of those files and of each file git converts. On the large tree, whose copy of trees
takes 0.15 s (above), the difference is less than the checkout's own variation.

With `--setup` the script prints a second row: what the driver reads again of what the setup command reaches, once that has
checked the submodules out in the run's worktree ([CORE-1603](https://linear.app/pharn-dev/issue/CORE-1603)). It happens
once per run, after the entry's setup command, and not at all where no submodule is checked out. Measured on 2026-12-27 on
the same laptop, six times each, with other processes running beside it, on generated files of up to 600 bytes.

| Repository | Files | Files reached | Added at entry |
| --- | ---: | ---: | ---: |
| 300 files and a submodule of 302, a script of which runs another | 302 | 2 | 0.28–0.54 s |
| 5,000 files and a submodule of 4,002, the same | 5,002 | 2 | 0.36–0.52 s |
| 300 files, 100 packages with an install script and a submodule of 302, with a setup command that installs too | 602 | 202 | 0.47–0.60 s |
| 300 files and 1 submodule of 302, a script of the root runs one of it, which runs another | 303 | 3 | 0.47–0.93 s |
| The same with 5 such submodules | 303 | 11 | 1.50–4.68 s |
| The same with 20 | 303 | 41 | 7.13–14.84 s |

The last three rows were taken later that day, six times each too, with test runs of other work beside them. The time grows
with the submodules that the setup command reaches, each of which git reads on its own: by the fastest times, about 0.35 s for
each further one. With less beside it, a run of the same kind took 0.38 s for one, 1.50 s for 5 and 6.13 s for 20.

## What was weighed against it

Re-hashing each object where it is, through `git cat-file --batch`, costs about half as much and stopped
every form of the cheat in a prototype. It was not taken: it is not sound.

- **Two copies of one id.** A repository can hold an id twice, loose and in a pack, one copy with the
  id's content and one with other content. Which one a read gets was measured with
  `node measurements/object-copy.mjs --two-copies <dir>`, once per version, each way round, with four
  reads of the id: `git cat-file blob <id>`, `git cat-file --batch` asked the id first, and
  `git cat-file --batch` asked first another object of the same pack, or a loose object:

  | git | Each read of the id gets |
  | --- | --- |
  | 2.36.0 | the packed copy, both ways round, in all four reads |
  | 2.41.0 | the packed copy, both ways round, in all four reads |
  | 2.54.0 | the loose copy, both ways round, in all four reads |

  Which copy a read gets depends on the version, and may depend on the read: in the prototype, on
  2.54.0, `git cat-file blob <id>` read the packed copy and a `git cat-file --batch` over the commit's
  objects the loose one; these four reads did not show that. A re-hash and the git that checks out or
  judges the commit can then read other bytes under the same id.

`index-pack` computes every id from the bytes it is given. A copy of an id whose content is not that id's
lands in the new directory under its true id, so the id it was stored under is missing there, and the run
stops. If `pack-objects` read the true copy, that is the only one the copy holds. No lookup order, no
multi-pack index and no configuration of the repository decides what the copy holds.

The other ways, on the generated tree of 80,000 files:

| Way | Time | Why not |
| --- | ---: | --- |
| `git fsck` | 5.7 s, with no history | It reads every object of the repository, so it grows with the history. |
| `git rev-list --objects --verify-objects`, both trees | 4.8–5.0 s | It hashes blobs only, not the trees and commits it parses, exits 0 on a mismatch, and uses git's slower SHA-1 that detects collisions. |
| Re-hashing every commit of a history of 1,000,000 commits, generated, instead of keeping the history out of the judges | 10.4–11.2 s per check | `git merge-base` itself takes 0.01 s there. The check's copy holds the commits between the base and the head, and the base is cut as a shallow commit: no commit before it is read. |

## Honest repositories

Each names nothing (`test/fixtures/objects.test.ts`):

- loose objects, a packed repository, a multi-pack index, and objects borrowed through alternates
  (`git clone --shared`);
- a sparse partial clone (`--filter=blob:none --sparse`), once every file is checked out, as `run`
  does: the copy, and the checkout from it, fetch nothing. Before that, the copy names the objects
  the clone lacks as missing and fetches nothing for them, and the run stops. Also with git 2.36.0;
- a shallow clone cut at the head (`--depth 1`);
- a SHA-256 repository, whose objects are hashed with SHA-256;
- a submodule's gitlink: the commit it names is in the submodule's own repository, and is not copied.

LFS stores pointer files in git's objects, and those are what is copied; no filter runs. This is
reasoned, not measured.
