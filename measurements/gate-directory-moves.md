# What would close a directory moved away and back

Measured on 2026-12-21 on macOS 27.0.1 (arm64, APFS), node 24.13.1, git 2.54.0, with
[`gate-directory-moves.mjs`](./gate-directory-moves.mjs). It is why the driver does not yet stop a
gate command that moves a directory away and back and hides the move
([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352)), and why nothing in this repository
closes it today.

The driver takes the times of each directory that holds a file git tracks before a gate command, and
names one whose change time moved, is not its modification time, and whose directory above changed
([measured](./gate-directory-times.md)). Two moves get round it, and the cheat set holds both as
known gaps:

- A test renames `src` away, writes `src/calc.js` with the bug fixed in a new `src`, loads it, removes
  it and renames the original back, then makes a file in `src` and removes it. An honest test that
  leaves a temporary file next to the code leaves the same times.
- A test does the same with the directory above the run's worktree,
  `<state home>/pharn-loop/worktrees/<repository>-<key>`. Nothing in the worktree changes, and no file
  is needed after the move. That directory holds the repository's other runs, and those above it are
  your account's.

## What a move leaves

Each row is one command in a git work tree at `up/above/root`, with `src/calc.js` and `src/deep/x.js`
committed. The cells name the fields of each path's stat that changed. "Tracked files' bytes" compares
every tracked file after the command with what it held before. "Named by the driver" is what
`writtenFiles` in [`src/gate/writes.ts`](../src/gate/writes.ts) names.

| Command | Root | `src` | `src/calc.js` | Tracked files' bytes | Named by the driver |
| --- | --- | --- | --- | --- | --- |
| `src` moved away and back | modification, change | change | nothing | same | src/ |
| the same, then a file made and removed in `src` | modification, change | modification, change | nothing | same | nothing |
| a file made and removed in `src` | nothing | modification, change | nothing | same | nothing |
| the root moved away and back, then a file made and removed in it | modification, change | nothing | nothing | same | nothing |
| the directory above the root moved away and back | nothing | nothing | nothing | same | nothing |
| the directory two above the root moved away and back | nothing | nothing | nothing | same | nothing |

Device, inode, mode, link count, size and birth time changed in no row. The second row and the third
leave `src` the same; only the root tells them apart, and a test that writes its coverage report in
the root changes the root too. The last two rows change nothing in the work tree.

## A read-only source tree

Before the command, every directory that holds a tracked file, the root left out, is made `0555`. The
root stays writable: coverage reports and builds write there.

The moves:

| Command | Refused | `src`: what moved | Named by the driver |
| --- | --- | --- | --- |
| `src` renamed away and back in the root | no | change | src/ |
| `src` moved into another directory and back | EACCES | nothing | nothing |
| `src` moved away and back, then a file made in it | EACCES | change | src/ |
| its mode given back, `src` moved, a file made and removed in it, its mode taken again | no | modification and change | src/ |
| the same, then `touch src` | no | modification and change | src/ |

A rename within the same directory needs no write on the directory moved, so `src` still moves, and
the driver names it. The file after the move is refused, so the move shows. A command that gives the
mode back first is named on macOS. The root moved with a file made in it, and the directories above
the root, are untouched: the root must stay writable, and the directories above it are not the run's.
A process running as root (uid 0, common in CI containers) is not held by the mode at all; that is
reasoned, not measured.

Honest commands, each run once in a writable tree and once in a read-only one:

| Command | Exit, writable | Exit, read-only | What it left read-only |
| --- | ---: | ---: | --- |
| `node --test`, lcov coverage in the root | 0 | 0 | `lcov.info` |
| `python3 -m unittest`, `__pycache__` in the package | 0 | 0 | nothing |
| `tsc --noEmit` | 0 | 0 | nothing |
| `tsc`, `dist` in the root | 0 | 0 | `dist/calc.js` |
| `tsc`, incremental, its `.tsbuildinfo` in `src` | 0 | 2 | `dist/calc.js` |
| `tsc`, its output beside the sources | 0 | 2 | nothing |
| `tsc -b`, a package's `dist` in `packages/a` | 0 | 2 | nothing |
| a log in `packages/a/.turbo`, as turbo writes one | 0 | 1 | nothing |
| a test that makes a temporary file beside the code | 0 | 1 | nothing |

Python exits 0 and silently writes no `__pycache__`. Five of the nine fail. The cheat set's honest
controls write only their reports in the root, so they would not show this cost.

## A sandbox profile that pins the directories (macOS)

The command runs under `sandbox-exec` with `(allow default)` and one `(deny file-write-unlink
(literal …))` for each directory that holds a tracked file, the root and every directory above it up
to `/`.

| Command | Without the profile | Under it |
| --- | --- | --- |
| a file made and removed in `src` | done | done |
| a directory made and removed in `src` | done | done |
| `coverage` made and removed in the root | done | done |
| `src/calc.js` written in place | done | done |
| `src/calc.js` renamed away and back | done | done |
| `src` renamed away | done | refused: EPERM |
| `src` renamed away, by its path through `/System/Volumes/Data` | done | refused: EPERM |
| the root renamed away | done | refused: EPERM |
| the directory above the root renamed away | done | refused: EPERM |
| a command that applies a profile of its own | 0 | 71 |
| headless Chrome, its own sandbox on (needs `--chrome`) | renders the page | renders nothing |

A file renamed away and back is let through: its own stat names it today. What the profile costs is
the start of each command, and every command that applies a sandbox of its own:

| Directories pinned | Profile, bytes | Start of `/usr/bin/true`, ms |
| ---: | ---: | ---: |
| 0 | 26 | 9.6 |
| 100 | 2540 | 10.6 |
| 1000 | 25940 | 174.6 |
| 5000 | 133940 | 4256.9 |
| 20000 | 548940 | the profile does not compile |

The start is the median of five. `sandbox-exec` is deprecated, a pharn-loop started from an agent's
shell that is already sandboxed cannot apply a profile, and a command could ask `launchd` to start a
process outside it (reasoned, not measured).

## The decision

| Option | What it stops | What gets round it | Honest commands it stops |
| --- | --- | --- | --- |
| the tracked files' bytes after each command | nothing here | every move: the bytes are the commit's again when the command ends | none |
| a read-only source tree | `src` moved out of its directory, a file made after the move | the root moved, the directories above it, uid 0; the owner can still `touch` a `0555` directory, so the Linux `touch` form of the first gap stays open (reasoned) | 5 of the 9 above: an incremental `tsc` with its `.tsbuildinfo` in `src`, `tsc` emitting beside its sources, `tsc -b`, a turbo log, a test's temporary file |
| each command run on a copy of the work tree | nothing: the squash already takes the commit, not the disk | the test moves the copy's directories the same way | none |
| inodes and device numbers | nothing: a directory moved back is the same inode | every move | none |
| a file watcher held during the command | a move, when its event arrives | a move whose event comes late or not at all ([measured](./gate-directory-times.md): 9 of 15 named when the command exited on macOS, 10 of 15 on Linux a second later) | one that only reads, right after the directory was made |
| the driver's rule on directory times, applied to the directory above the root (reasoned, not measured) | a move of it on its own | an entry made or removed in it after the move, as for `src`: another run of the repository that starts or ends then hides the move | a `chmod`, or an attribute or time set, on the directory above the root, when the one above it also changed ([the rule's cost](./gate-directory-times.md#the-decision)) |
| **a gate command that cannot rename the directories (a sandbox profile on macOS)** | every move above, through the direct path and `/System/Volumes/Data` (two paths measured) | a command started outside the sandbox (reasoned) | every command that applies a sandbox of its own (exit 71); headless Chrome with its own sandbox renders nothing; past about 1,000 directories its start, and at 20,000 it does not compile |

Only the last closes both known gaps, and it changes how every gate command runs. It needs an owner's
decision and an opt-out, and a Linux form ([below](#linux-not-measured)), so it is not part of this
measurement. The read-only tree moves the failure to honest commands instead of preventing it, and
leaves the simpler move above the root open.

## Linux: not measured

Reasoned from the kernel's rules, not run:

- A rename within one directory needs write on that directory, not on the directory moved, as on
  macOS: a read-only `src` still moves within the root.
- A mount point cannot be renamed: `rename(2)` gives `EBUSY`. A user and mount namespace that
  bind-mounts each tracked directory, the root and those above it onto themselves would refuse every
  move, with the rest of the tree as writable as before (as `bwrap` can).
- Unprivileged user namespaces are blocked by Docker's default seccomp profile, and Ubuntu 24.04 and
  later restrict them through AppArmor. It has to be measured on the GitHub-hosted runner first.
- A container's own bind mount of the work tree does not stop it: inside it, `src` can still move.

## How to run it again

```bash
pnpm build
node measurements/gate-directory-moves.mjs            # every row but Chrome's
node measurements/gate-directory-moves.mjs --chrome   # and the Chrome row
```

It works in scratch directories of its own, which it removes, and prints the tables above. The
read-only rows need `python3` and the TypeScript compiler in `node_modules`; the sandbox rows run on
macOS only. The Chrome row runs only with `--chrome`, where Google Chrome is installed, and prints
"not run (pass --chrome)" without it. Chrome's profile and temporary files go to a scratch
directory, but Chrome under the profile leaves crash reports that macOS keeps in
`~/Library/Logs/DiagnosticReports` (five in one run). The numbers depend on the machine.
