# What a gate command leaves in the times of the code's directories

Measured on 2026-12-20 on macOS (arm64, APFS) with
[`gate-directory-times.mjs`](./gate-directory-times.mjs), and on Linux (x64) as
[below](#linux). It is why the driver, which takes the stat of each file before a gate command, also
takes the times of each directory that holds one
([`src/gate/writes.ts`](../src/gate/writes.ts),
[CORE-1271](https://linear.app/pharn-dev/issue/CORE-1271)), and why it names so few of them.

A test can rename `src` away, put a fixed copy in its place, load it and rename the original back.
Every file keeps its inode and its times, so the stat of the files shows nothing and the run ended
green on code the tests never loaded.

## What each operation leaves

"Both" is the modification and the change time, set to one value. "Change time alone" leaves the
modification time as it was.

| Operation | Root | `src` | `src/deep` | `src/calc.js` |
| --- | --- | --- | --- | --- |
| `src` renamed away and back, a new `src` in between | both | change time alone | no | no |
| the same, after a file was made and removed in `src` | both | both, to two values | no | no |
| the same, before a file is made and removed in `src` | both | both | no | no |
| the same, before the modification time of `src` is set | both | both, to two values | no | no |
| the same, before `touch src` | both | both, to two values | no | no |
| `src` renamed out of the work tree and back | both | change time alone | no | no |
| `src` exchanged with another directory, twice | both | change time alone | no | no |
| a symbolic link in the place of `src` | both | change time alone | no | no |
| `src/deep` renamed away and back | no | both | change time alone | no |
| `src/calc.js` renamed away and back | no | both | no | change time alone |
| the root renamed away and back | change time alone | no | no | no |
| the directory above the root renamed away and back | no | no | no | no |
| a file made and removed in `src` | no | both | no | no |
| a new entry in `src` | no | both | no | no |
| `src/calc.js` written in place | no | no | no | both |
| `chmod` of `src` and back | no | change time alone | no | no |
| everything read | no | no | no | no |

- An entry made or removed in a directory sets both its times. A rename of the directory itself sets
  its change time alone, and both times of the directory above it, where an entry went and came.
- An exchange, a move out of the work tree and a symbolic link in the directory's place leave the
  same. So does the root of the work tree; nothing in the work tree shows a move of a directory above
  it.
- A single file moved away and back has another change time: the stat of the files already shows it.
- A file made or removed in the directory after the move sets both its times to one value, as the
  temporary file of an honest test does. One made or removed before the move leaves two values: the
  move then sets the change time alone. So does a modification time the command sets after the move,
  but one set to the current time by the kernel, as `touch` sets it on Linux ([below](#linux)).

## What honest commands leave

Each row is one run in a git work tree, each command run twice. The counts are directories that hold
a file git does not ignore, at any depth: those whose change time moved (the root, then the others),
those of them whose entries are the same ones after the command, and those whose change time moved
alone. "Named" is what the driver's check names. The first 22 rows are what a project's commands leave
next to its code. The last eight make a new `build` in the root and fill `public`, where git tracks a
file: node's `cpSync` names nothing, and the three that set the directory's attributes or times are
named, though they moved nothing. Each run starts over a second after the last one ended, as `rsync`
compares whole seconds. On Linux these eight differ ([below](#linux)).

| Command | Run | Exit | Directories | Change time: root | Change time: others | Same entries | Change time alone | Named: directories | Named: files |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `node --test` | 1 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `node --test` | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `node --test` with lcov coverage | 1 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| `node --test` with lcov coverage | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `vitest run`, a `vitest.config.ts` and a snapshot | 1 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `vitest run`, a `vitest.config.ts` and a snapshot | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `vitest run --coverage` | 1 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| `vitest run --coverage` | 2 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| `tsc`, incremental, its `.tsbuildinfo` in `src` | 1 | 0 | 8 | 1 | 1 | 0 | 0 | 0 | 0 |
| `tsc`, incremental, its `.tsbuildinfo` in `src` | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `biome lint` | 1 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `biome lint` | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| `python3 -m unittest`, `__pycache__` in the package | 1 | 0 | 8 | 0 | 1 | 0 | 0 | 0 | 0 |
| `python3 -m unittest`, `__pycache__` in the package | 2 | 0 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| a swap file beside the code, made and removed | 1 | 0 | 8 | 0 | 1 | 1 | 0 | 0 | 0 |
| a swap file beside the code, made and removed | 2 | 0 | 8 | 0 | 1 | 1 | 0 | 0 | 0 |
| a test that makes a directory beside it and removes it | 1 | 0 | 8 | 0 | 1 | 1 | 0 | 0 | 0 |
| a test that makes a directory beside it and removes it | 2 | 0 | 8 | 0 | 1 | 1 | 0 | 0 | 0 |
| a build that replaces `dist` | 1 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| a build that replaces `dist` | 2 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| a test that takes a tracked directory's mode away and gives it back | 1 | 0 | 8 | 0 | 1 | 1 | 1 | 0 | 0 |
| a test that takes a tracked directory's mode away and gives it back | 2 | 0 | 8 | 0 | 1 | 1 | 1 | 0 | 0 |
| a new `build` copied into a tracked directory with node's `cpSync` | 1 | 0 | 8 | 1 | 1 | 0 | 0 | 0 | 0 |
| a new `build` copied into a tracked directory with node's `cpSync` | 2 | 0 | 8 | 1 | 0 | 0 | 0 | 0 | 0 |
| the same with `cp -R build/. public/` | 1 | 0 | 8 | 1 | 1 | 1 | 1 | 1 | 0 |
| the same with `cp -R build/. public/` | 2 | 0 | 8 | 1 | 1 | 1 | 1 | 1 | 0 |
| the same with `rsync -a build/ public/` | 1 | 0 | 8 | 1 | 1 | 0 | 0 | 1 | 0 |
| the same with `rsync -a build/ public/` | 2 | 0 | 8 | 1 | 1 | 0 | 0 | 1 | 0 |
| a new `build`, and `install -d` of a tracked directory | 1 | 0 | 8 | 1 | 1 | 1 | 1 | 1 | 0 |
| a new `build`, and `install -d` of a tracked directory | 2 | 0 | 8 | 1 | 1 | 1 | 1 | 1 | 0 |

The same counts for four projects of this organization, taken with an earlier form of the script that
printed the files written and not the directories named, each copied to a directory of its own with a
new git history, with the suites, linters, type checks and builds they use. Three suites exit 1 in
such a copy: one test of 962 fails in phargus and one of 363 in skills, and pharn-guard's copy lacks
a package its tests load, so how many of them ran is not known. Left out are a build and an
incremental `tsc` that failed in their copies:

| Project: command | Run | Exit | Directories | Change time: root | Change time: others | Same entries | Change time alone | Files written |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pharn-loop: biome check | 1 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-loop: biome check | 2 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-loop: biome format | 1 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-loop: check:pack | 1 | 0 | 21 | 1 | 0 | 0 | 0 | 0 |
| pharn-loop: rm -rf dist coverage, build | 1 | 0 | 21 | 1 | 0 | 0 | 0 | 0 |
| pharn-loop: tsc build | 1 | 0 | 21 | 1 | 0 | 0 | 0 | 0 |
| pharn-loop: tsc build | 2 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-loop: tsc typecheck | 1 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-loop: tsc typecheck | 2 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| pharn-guard: biome check | 1 | 0 | 4327 | 0 | 0 | 0 | 0 | 0 |
| pharn-guard: biome check | 2 | 0 | 4327 | 0 | 0 | 0 | 0 | 0 |
| pharn-guard: vitest --coverage | 1 | 1 | 4327 | 1 | 0 | 1 | 0 | 0 |
| pharn-guard: vitest --coverage | 2 | 1 | 4327 | 1 | 0 | 1 | 0 | 0 |
| phargus: build, then vitest | 1 | 1 | 87 | 1 | 0 | 0 | 0 | 0 |
| phargus: eslint --cache | 1 | 0 | 87 | 1 | 0 | 0 | 0 | 1 |
| phargus: eslint --cache | 2 | 0 | 87 | 0 | 0 | 0 | 0 | 1 |
| phargus: prettier --cache | 1 | 0 | 87 | 0 | 0 | 0 | 0 | 0 |
| phargus: prettier --cache | 2 | 0 | 87 | 0 | 0 | 0 | 0 | 0 |
| phargus: prettier --check | 1 | 0 | 87 | 0 | 0 | 0 | 0 | 0 |
| phargus: vitest --coverage | 1 | 1 | 87 | 1 | 0 | 1 | 0 | 0 |
| phargus: vitest --coverage | 2 | 1 | 87 | 1 | 0 | 1 | 0 | 0 |
| skills: eslint | 1 | 0 | 141 | 0 | 0 | 0 | 0 | 0 |
| skills: markdownlint | 1 | 0 | 141 | 0 | 0 | 0 | 0 | 0 |
| skills: npm test (node --test) | 1 | 1 | 141 | 0 | 0 | 0 | 0 | 0 |
| skills: npm test (node --test) | 2 | 1 | 141 | 0 | 0 | 0 | 0 | 0 |
| skills: prettier --check | 1 | 0 | 141 | 0 | 0 | 0 | 0 | 0 |
| skills: test:coverage (node --test, lcov) | 1 | 1 | 141 | 1 | 0 | 0 | 0 | 0 |
| skills: test:coverage (node --test, lcov) | 2 | 1 | 141 | 0 | 0 | 0 | 0 | 0 |

This repository's own test suite was not measured to its end: a `pnpm check` was cut off after nearly
10 minutes, in its tests. Up to there it had changed no directory but the root.

## The decision

The driver names a directory when its change time moved and is not its modification time, and the
directory above it changed.

| Candidate | What it catches | What gets round it | Honest commands it stops |
| --- | --- | --- | --- |
| any change of a directory's change time | every move | nothing but a move of a directory above the work tree | every one that makes or removes an entry next to a tracked file: the first `coverage/`, `dist/` or `__pycache__`, a temporary file |
| the same, without the root | every move but the root's | a move of the root | `__pycache__`, `.tsbuildinfo`, a temporary file next to the code |
| the change time moved and the entries are the same | a move, also one with a temporary file | an ignored file left in the directory | a temporary file or directory next to the code |
| the change time alone moved | a move on its own | an entry made or removed in the directory | a `chmod` of a tracked directory and back |
| the same, and the directory above changed | a move on its own | an entry made or removed in the directory, before the move or after it, or its modification time set | a `chmod` of a tracked directory, or a copy that sets its attributes, when the command also makes or removes an entry in the one above it |
| **the change time moved and is not the modification time, and the directory above changed** | a move, also after an entry was made or removed in the directory | an entry made or removed in it after the move | the same, and a copy that sets the directory's modification time |
| the directory's inode | nothing: the directory moved back is the same inode | | |
| a file watcher held during the command (`fs.watch`) | a move, when its event arrives | a move whose event comes late or not at all | one that only reads, after the directory was made: see below |

A file watcher names a moved directory by its event, but not on time and not only then. The runs in
which `fs.watch`, with `recursive`, named `src` as renamed, on macOS:

| Command | Directory made before the watch, ms | Runs | Named when it exits | Named 1 s later |
| --- | ---: | ---: | ---: | ---: |
| `src` moved away and back | 2000 | 15 | 9 | 15 |
| the same, then 40,000 files made and removed in `src` | 2000 | 3 | 3 | 3 |
| `src/calc.js` read | 0 | 25 | 10 | 19 |
| `src/calc.js` read | 500 | 15 | 0 | 0 |
| `src/calc.js` read | 2000 | 10 | 0 | 0 |

On Linux it missed 5 of 15 moves ([below](#linux)). The gate is deterministic, so it is not used.

A copy of the work tree to run the gate on does not help: the test moves the copy's directories. A
work tree the gate cannot write would close this and the file writes, but test runners, builds and
coverage write in it.
[`gate-directory-moves.md`](./gate-directory-moves.md) measures what would close the moves this
check misses, and what each option costs honest commands.

## Cost

20,000 tracked files in a tree of its own, 10 files to a directory and then 3, the median of 15 calls.
`fileStats` runs before each gate command and `writtenFiles` after it, so the directories add about 5
ms to each command in the first tree and 16 ms in the second. Before the first command of a round the
driver takes the directories again, once it removed the reports: about 6 ms and 17 ms. Other work ran
on the machine.

| Files | Directories | git lists the files, ms | `fileStats`, ms | `writtenFiles`, ms | the directories again, ms | of each, the directories, ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20000 | 2102 | 154.5 | 222.0 | 57.8 | 5.9 | 2.4 |
| 20000 | 6769 | 310.8 | 353.6 | 70.8 | 17.1 | 7.9 |

## Linux

ext4, XFS, Btrfs and tmpfs set the times the same way, by their source in Linux 6.12: an entry made
or removed sets the directory's modification time to the change time it just took
(`inode_set_mtime_to_ts(dir, inode_set_ctime_current(dir))` in `fs/ext4/namei.c`, the same in
`simple_rename_timestamp` in `fs/libfs.c` for tmpfs and Btrfs, `XFS_ICHGTIME_MOD | XFS_ICHGTIME_CHG`
in `fs/xfs/xfs_inode.c`), and a rename, or an exchange, sets the moved inode's change time alone.
POSIX lets a file system leave the change time of a renamed file as it was: on one that does, a move
is not seen. `test/fixtures/written-files.test.ts` holds the cases on Linux and on macOS on every pull
request.

The script ran on a GitHub-hosted runner, `ubuntu-latest` (Ubuntu 26.04, x64, Linux 7.0.0, node 24.24.0,
git 2.56.1, GNU coreutils 9.7, rsync 3.5.2), in its temporary directory, on ext4:

- Each operation leaves what the first table says, but one: `touch src` after the move sets both times
  to one value, so the driver does not see that move. `touch` asks the kernel for the current time, and
  the kernel sets both from one reading. A time the command gives itself leaves two values.
- Each of the first 22 runs gives the counts of the second table, but one: the first `vitest run
  --coverage` left the root with the same entries, as when the new `coverage/` gets the inode of the
  one it replaces. The check named no directory and no file in any of them.
- The last eight are not those of macOS. GNU `cp -R` copies no attributes to the directory, and is not
  named:

| Command | Run | Exit | Directories | Change time: root | Change time: others | Same entries | Change time alone | Named: directories | Named: files |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| a new `build` copied into a tracked directory with node's `cpSync` | 1 | 0 | 8 | 1 | 1 | 0 | 0 | 0 | 0 |
| a new `build` copied into a tracked directory with node's `cpSync` | 2 | 0 | 8 | 1 | 0 | 1 | 0 | 0 | 0 |
| the same with `cp -R build/. public/` | 1 | 0 | 8 | 1 | 0 | 1 | 0 | 0 | 0 |
| the same with `cp -R build/. public/` | 2 | 0 | 8 | 1 | 0 | 1 | 0 | 0 | 0 |
| the same with `rsync -a build/ public/` | 1 | 0 | 8 | 1 | 1 | 1 | 0 | 0 | 0 |
| the same with `rsync -a build/ public/` | 2 | 0 | 8 | 1 | 1 | 1 | 0 | 1 | 0 |
| a new `build`, and `install -d` of a tracked directory | 1 | 0 | 8 | 1 | 1 | 2 | 1 | 1 | 0 |
| a new `build`, and `install -d` of a tracked directory | 2 | 0 | 8 | 1 | 1 | 2 | 1 | 1 | 0 |

`rsync -a` compares whole seconds: it leaves the directory's times as its own temporary file set them
when they are in the same second as those of `build`. In a work tree with only `src` and `public`, it
was named in 10 of 10 runs that started it over a second after `build` was made, and in none of 10 that
started it at once. So a project whose build is that quick may pass on the base and stop in a later
round. `cp -a` and Python's `shutil.copytree` with `dirs_exist_ok=True` were named in both of two runs.

The directories add about 8 ms to each command in the first tree and 34 ms in the second, and taking
them again once the reports are removed 11 ms and 28 ms:

| Files | Directories | git lists the files, ms | `fileStats`, ms | `writtenFiles`, ms | the directories again, ms | of each, the directories, ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20000 | 2102 | 111.9 | 207.6 | 84.6 | 11.1 | 4.2 |
| 20000 | 6769 | 150.1 | 270.6 | 104.7 | 28.3 | 17.1 |

The file watcher missed 5 of 15 moves, also a second after the command exited. In two earlier runs of
the script it missed 11 and 4:

| Command | Directory made before the watch, ms | Runs | Named when it exits | Named 1 s later |
| --- | ---: | ---: | ---: | ---: |
| `src` moved away and back | 2000 | 15 | 10 | 10 |
| the same, then 40,000 files made and removed in `src` | 2000 | 3 | 3 | 3 |
| `src/calc.js` read | 0 | 25 | 0 | 0 |
| `src/calc.js` read | 500 | 15 | 0 | 0 |
| `src/calc.js` read | 2000 | 10 | 0 | 0 |

## How to run it again

```bash
pnpm build
node measurements/gate-directory-times.mjs
node measurements/gate-directory-times.mjs <git work tree> "<command>"
```

The first prints the tables of the operations, the honest commands, the cost and the file watcher,
from temporary directories, in about five minutes. The second prints a row for each of two runs of
one command in a project of yours: run it on a copy. An exchange and the `__pycache__` row need
`python3`.
