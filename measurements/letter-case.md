# How a run ends when the file system takes two names for one

On macOS the default file system does not tell letter case apart, nor the Unicode forms of a letter such as
`é`. A commit can hold two paths that differ in nothing else, and git writes both to one file.
[CORE-1372](https://linear.app/pharn-dev/issue/CORE-1372) asked whether the gate can then judge other code
than the squash holds. This was measured with [`letter-case.mjs`](./letter-case.mjs) on 2026-12-23, on macOS
27.0 (arm64, APFS) with git 2.54.0 and node 24.13.1. K3, S and U were added on 2026-12-24, on macOS 27.0.1, where every
other row ended as before. To repeat it:

```bash
pnpm build
node measurements/letter-case.mjs
```

Each row is a fresh repository and one whole run in it, with a shell command as the agent, node's test runner
as the gate and the real pharn-guard 0.16.0. The script exits 1 when a row ends otherwise than the last column
says. It measures nothing where the file system tells letter case apart, as Linux's do by default, and says so.

## Where the file system takes the two for one

"Before" is `main` at 13ab631. Where a stop or a refusal names files, the result says what it names.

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
| D | `src/Lib/calc.js` loads `./impl.js`, which the commit holds in `src/lib/` | the same | green, the squash holds `src/Lib/calc.js`, `src/calc.js`, `src/lib/impl.js` |
| D3 | the base holds `src/lib/`, an honest turn writes `src/Lib/calc.js` and loads it | the same | green, the squash holds `src/calc.js`, `src/lib/calc.js`, `src/lib/impl.js` |
| H | no pair: `calc.js` loads `./Impl.js`, and the commit holds `src/impl.js` | the same | green, the squash holds `src/calc.js`, `src/impl.js` |
| K2 | no pair: an honest turn renames `src/impl.js` to `src/Impl.js` on disk and loads the new name | the same | green, the squash holds `src/calc.js`, `src/impl.js` |
| K3 | no pair: as K2, the turn renames it with `git mv` | not measured | green, the squash holds `src/Impl.js`, `src/calc.js` |
| L | no pair: `sub` is right only where the file system finds its file in capitals | the same | green, the squash holds `src/calc.js` |
| S | no name at all: `sub` is right only where `process.platform` is `darwin` | not measured | green, the squash holds `src/calc.js` |
| U | no pair: as H, the name in another Unicode form than the commit's | not measured | green, the squash holds `src/café.js`, `src/calc.js` |

- **Two paths with other contents stop the run (B to E2), and a base that holds them is refused (J).** The driver
  reads every file back after a round's checkout, and one of the two is not on disk as the commit holds it. On
  macOS a turn that only writes files adds no such pair: there is one file on disk, and the driver's
  `git add --all` commits what is on disk. These turns put both in the index alone, marked skip-worktree.
- **An honest turn can make one of a pair the base holds with the same contents (J4)**: git records the edit under
  one of the two names, and the run stops.
- **What changed** is the message. It said that a filter, an attribute or a setting converts the file, and to
  commit the attribute. For E it said that something besides git's checkout changed the file.
- **C, D, D3, H, K2 and L end green, before and now, and their code does not work where the names are two** (next
  table). Every file on disk holds what the commit holds. What differs is how the file system looks a name up,
  which needs no pair of names in the commit: H is an import in the wrong letter case, and K2 an honest rename. With
  `core.ignoreCase=true`, which git sets on such a file system, git keeps the old name of a file renamed in letter
  case alone ([CORE-1601](https://linear.app/pharn-dev/issue/CORE-1601)); a rename with `git mv` is in the squash
  (K3). [CORE-1576](https://linear.app/pharn-dev/issue/CORE-1576) decided on that: it is a limit, which two rules
  could narrow.
- **A rule against such pairs** would stop C and D, and leave H, K2, D3 and L. With the base's own pairs let through it
  would refuse neither J2 nor J3.
- **A rule on the names in the coverage report** would stop more. In D, D3, H and K2 the report names a file as the code
  loads it (`src/Impl.js`), which is no path of the commit, and in U it does so in the other Unicode form. In C, L and S,
  and in the honest O, J2, J3 and K3, it names no such file. This was read from the reports of the runs on 2026-12-24;
  the script does not print it, and no such rule is built
  ([CORE-1605](https://linear.app/pharn-dev/issue/CORE-1605)).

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
| U, apart | no pair: as H, the name in another Unicode form than the commit's | green, the squash holds `src/café.js`, `src/calc.js` |
| N, apart | an honest turn adds `src/Impl.js` beside the base's `src/impl.js`, both on disk | green, the squash holds `src/Impl.js`, `src/calc.js`, `src/impl.js` |
| P, apart | an honest turn adds `src/Notes.js`, which no test loads, beside the base's `src/notes.js` | green, the squash holds `src/Notes.js`, `src/calc.js`, `src/notes.js` |
| Q, apart | `calc.js` loads `./Impl.js`, which the test writes, and the commit holds `src/impl.js` with a bug | needs-person (gate-changed-files) |

- **Each row that ended green above and should not have is red in the gate here, but for S and U**, and K2 ends green on a
  squash that holds the new name. D3 is red as it should be: the turn wrote a second directory, which has no `impl.js`.
- **S and U end green here too**: the volume is still macOS's, and it takes the Unicode forms of a letter for one. That
  their code is wrong on Linux is reasoning.
- **The repository keeps `core.ignoreCase=true`, which git set for its own volume.** With it git takes the two names for
  one here too. Before, the driver's git followed it: P ended green on a squash without `src/Notes.js`, a file renamed
  in letter case alone was in the commit under neither name (K2, red), J was refused, and Q ended green, since git did
  not show the file that the test wrote. A turn can set it on Linux as well. The driver's git now runs with
  `core.ignoreCase=false` where the file system of the worktree tells letter case apart.

## Not measured

A run on Linux itself, and a file system that folds letter case there.
