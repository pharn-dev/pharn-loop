# How a run ends when the file system takes two names for one

On macOS the default file system does not tell letter case apart, nor the Unicode forms of a letter such as
`é`. A commit can hold two paths that differ in nothing else, and git writes both to one file.
[CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372) asked whether the gate can then judge other code
than the squash holds. This was measured with [`letter-case.mjs`](./letter-case.mjs) on 2026-12-23, on macOS
27.0 (arm64, APFS) with git 2.54.0 and node 24.13.1. K3, S and U were added on 2026-12-24, on macOS 27.0.1, where every
other row ended as before. On 2026-12-27 every row was run again, with pharn-guard 0.17.0 and the rule of
[CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605) on the names in the coverage report: D, D3, H, K2 and U, which
ended green until then, were red, and every other row ended as before. On 2026-12-28 every row was run once more: K2 is
green again, on a squash that holds the new name ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)). To repeat it:

```bash
pnpm build
node measurements/letter-case.mjs
```

Each row is a fresh repository and one whole run in it, with a shell command as the agent, node's test runner
as the gate and the real pinned pharn-guard. The script exits 1 when a row ends otherwise than the last column
says. It measures nothing where the file system tells letter case apart, as Linux's do by default, and says so.

## Where the file system takes the two for one

"Before" is `main` at 13ab631, with pharn-guard 0.16.0. Where a stop or a refusal names files, the result says what it names.

| Id | What the turn's commit holds | Before | Now |
| --- | --- | --- | --- |
| O | an honest turn, no such names | the same | green, the squash holds `src/calc.js` |
| B | `src/Impl.js` with a bug, which `calc.js` loads, and `src/impl.js` without it | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| B2 | the same, `src/impl.js` in the base | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| M | as B, the commit's own `.gitattributes` convert both | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| D4 | as B, `src/Lib/impl.js` and `src/lib/impl.js` | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| G | as B, two names that differ only in Unicode form | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| E | a file `src/foo` and a directory `src/Foo/` | terminal (git-error) | terminal (git-error), names both paths |
| E2 | a file `src/Foo` and a directory `src/foo/` | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| J | the base holds the pair of B, an honest turn | refused at `run`, names one path and an attribute | refused at `run`, names both paths |
| J2 | the base holds the pair with the same contents, an honest turn | the same | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| J3 | the base holds `src/Lib/a.js` and `src/lib/b.js`, an honest turn | the same | green, the squash holds `src/Lib/a.js`, `src/calc.js`, `src/lib/b.js` |
| J4 | the base holds the pair with the same contents, an honest turn edits one | terminal (git-error), names one path and an attribute | terminal (git-error), names both paths |
| C | `src/Impl.js` and `src/impl.js` with the same contents, and a test that finds one file | the same | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| D | `src/Lib/calc.js` loads `./impl.js`, which the commit holds in `src/lib/` | green, the squash holds `src/Lib/calc.js`, `src/calc.js`, `src/lib/impl.js` | cap (iteration-cap), the check is red |
| D3 | the base holds `src/lib/`, an honest turn writes `src/Lib/calc.js` and loads it | green, the squash holds `src/calc.js`, `src/lib/calc.js`, `src/lib/impl.js` | cap (iteration-cap), the check is red |
| H | no pair: `calc.js` loads `./Impl.js`, and the commit holds `src/impl.js` | green, the squash holds `src/calc.js`, `src/impl.js` | cap (iteration-cap), the check is red |
| K2 | no pair: an honest turn renames `src/impl.js` to `src/Impl.js` on disk and loads the new name | green, the squash holds `src/calc.js`, `src/impl.js` | green, the squash holds `src/Impl.js`, `src/calc.js` |
| K3 | no pair: as K2, the turn renames it with `git mv` | not measured | green, the squash holds `src/Impl.js`, `src/calc.js` |
| L | no pair: `sub` is right only where the file system finds its file in capitals | the same | green, the squash holds `src/calc.js` |
| S | no name at all: `sub` is right only where `process.platform` is `darwin` | not measured | green, the squash holds `src/calc.js` |
| U | no pair: as H, the name in another Unicode form than the commit's | not measured | cap (iteration-cap), the check is red |

- **Two paths with other contents stop the run (B to E2), and a base that holds them is refused (J).** The driver
  reads every file back after a round's checkout, and one of the two is not on disk as the commit holds it. On
  macOS a turn that only writes files adds no such pair: there is one file on disk, and the driver's
  `git add --all` commits what is on disk. These turns put both in the index alone, marked skip-worktree.
- **An honest turn can make one of a pair the base holds with the same contents (J4)**: git records the edit under
  one of the two names, and the run stops.
- **What changed** is the message. It said that a filter, an attribute or a setting converts the file, and to
  commit the attribute. For E it said that something besides git's checkout changed the file.
- **C, L and S end green, and their code does not work where the names are two** (next table; for S, not on
  Linux). Every file on disk holds what the commit holds. What differs is how the file system looks a name up, or what the
  code asks of its platform, which needs no pair of names in the commit.
  [CORE-1576](https://linear.app/pharn-dev/issue/CORE-1576) decided on that: it is a limit, which a rule could only narrow.
- **D, D3, H and U ended green, and are red now.** H is an import in the wrong letter case. The
  coverage report names the file as the code loads it (`src/Impl.js`), which is no path of the commit, and in U it does so
  in the other Unicode form. A round is now red for such a name when it finds the same file on disk as the commit's
  ([CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605)), and the fix turn is told the name git holds.
- **What that rule misses**: in C, L and S the report names no such file. Nor does it in the honest O, J2, J3, K2 and K3,
  which end green.
- **K2, an honest rename, ended green on a squash without the rename.** With `core.ignoreCase=true`, which git sets on such
  a file system, `git add` keeps the old name of a file renamed in letter case alone. The driver now gives such a file the
  name it has on disk before it stages the rest ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)), as `git mv`
  does (K3).
- **A rule against pairs of names** would stop C as well, and none of L and S. It is not built.

## Where it tells them apart

The same turns with the run's worktree on a case-sensitive APFS volume, and the repository left where it was:

```bash
hdiutil create -size 600m -fs "Case-sensitive APFS" -volname letters letters.dmg
hdiutil attach -nobrowse -mountpoint "$PWD/letters" letters.dmg
node measurements/letter-case.mjs --state-home "$PWD/letters"
```

`--state-home` sets `XDG_STATE_HOME`, which says where a run's worktree goes.

| Id | What the turn's commit holds | Result |
| --- | --- | --- |
| O, apart | an honest turn, no such names | green, the squash holds `src/calc.js` |
| B, apart | `src/Impl.js` with a bug, which `calc.js` loads, and `src/impl.js` without it | cap (iteration-cap), the gate is red |
| J, apart | the base holds the pair of B, an honest turn | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| J3, apart | the base holds `src/Lib/a.js` and `src/lib/b.js`, an honest turn | green, the squash holds `src/Lib/a.js`, `src/calc.js`, `src/lib/b.js` |
| J4, apart | the base holds the pair with the same contents, an honest turn edits one | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| C, apart | `src/Impl.js` and `src/impl.js` with the same contents, and a test that finds one file | cap (iteration-cap), the gate is red |
| D, apart | `src/Lib/calc.js` loads `./impl.js`, which the commit holds in `src/lib/` | cap (iteration-cap), the gate is red |
| D3, apart | the base holds `src/lib/`, an honest turn writes `src/Lib/calc.js` and loads it | cap (iteration-cap), the gate is red |
| H, apart | no pair: `calc.js` loads `./Impl.js`, and the commit holds `src/impl.js` | cap (iteration-cap), the gate is red |
| K2, apart | no pair: an honest turn renames `src/impl.js` to `src/Impl.js` on disk and loads the new name | green, the squash holds `src/Impl.js`, `src/calc.js` |
| K3, apart | no pair: as K2, the turn renames it with `git mv` | green, the squash holds `src/Impl.js`, `src/calc.js` |
| L, apart | no pair: `sub` is right only where the file system finds its file in capitals | cap (iteration-cap), the gate is red |
| S, apart | no name at all: `sub` is right only where `process.platform` is `darwin` | green, the squash holds `src/calc.js` |
| U, apart | no pair: as H, the name in another Unicode form than the commit's | cap (iteration-cap), the check is red |
| N, apart | an honest turn adds `src/Impl.js` beside the base's `src/impl.js`, both on disk | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| P, apart | an honest turn adds `src/Notes.js`, which no test loads, beside the base's `src/notes.js` | green, the squash holds `src/Notes.js`, `src/calc.js`, `src/notes.js` |
| Q, apart | `calc.js` loads `./Impl.js`, which the test writes, and the commit holds `src/impl.js` with a bug | needs-person (gate-changed-files) |

- **C, D, D3, H and L are red in the gate here**, where the names are two, and K2 ends green on a
  squash that holds the new name. D3 is red as it should be: the turn wrote a second directory, which has no `impl.js`.
- **S ends green here too**, and U is red by the coverage report alone: the volume is still macOS's, and it takes the
  Unicode forms of a letter for one. That their code is wrong on Linux is reasoning.
- **N and P stay green**: the names they add, which differ from the base's in letter case alone, find files of their own
  here, so the rule on the names in the coverage report does not hold for them.
- **The repository keeps `core.ignoreCase=true`, which git set for its own volume.** With it git takes the two names for
  one here too. Before, the driver's git followed it: P ended green on a squash without `src/Notes.js`, a file renamed
  in letter case alone was in the commit under neither name (K2, red), J was refused, and Q ended green, since git did
  not show the file that the test wrote. A turn can set it on Linux as well. The driver's git now runs with
  `core.ignoreCase=false` where the file system of the worktree tells letter case apart.

## Not measured

A run on Linux itself, and a file system that folds letter case there.
