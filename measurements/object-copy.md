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

The first prints the row for the base's and the head's trees, named by the repository's directory, and a
second row for the objects new since the base only. Each time is the fastest and the slowest of three runs.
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

- The row of this repository is the script's. The other rows are from the first measurement, with the
  scripts this one was made from, on the same laptop the same day; their size is that of the work tree.
- The copy is made once at the entry check, for the base's tree, and per round twice: the turn's
  commit before the round's checkout, and the base and the head at the check. That is under 1 s per
  round for most projects, and about 15 s per round for a tree of 1 GB, next to the 16 to 18 s that the
  round's removal and checkout already cost there.
- Copying the objects new since the base only, into a copy kept from one round to the next, would cost
  0.07 s per round after the first: [CORE-1382](https://linear.app/pharn-dev/issue/CORE-1382). It needs
  the kept copy checked before each use, and a new one after a resume.
- The copy writes about the packed size of the trees to the temporary directory, 420 MB for the
  generated tree, and removes it once the round's checkout or the check has read it.

## What was weighed against it

Re-hashing each object where it is, through `git cat-file --batch`, costs about half as much and stopped
every form of the cheat in a prototype. It was not taken: it is not sound.

- **Two copies of one id.** In a repository with a pack that holds other content under an id beside the
  true loose object, `git cat-file blob <id>` read the pack's copy. A `git cat-file --batch` over the
  commit's objects read the loose one, since it had already read objects from that directory. Which
  copy a git process reads depends on what it read before: a re-hash and the git that checks out or
  judges the commit can read other bytes under the same id.
- **The order changed between versions.** git 2.54 reads a loose object before a packed one; 2.36.0 and
  2.41.0 read the pack first.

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
