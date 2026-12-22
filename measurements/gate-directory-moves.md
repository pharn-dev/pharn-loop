# What closes a directory moved away and back

Measured on 2026-12-21 with [`gate-directory-moves.mjs`](./gate-directory-moves.mjs): on macOS 27.0.1
(arm64, APFS), node 24.13.1, git 2.54.0, and on a GitHub-hosted runner, Ubuntu 24.04.5 (image
20261129.29.1, x64, ext4), node 24.22.3, bubblewrap 0.9.0, by the `Gate sandbox` workflow. Measured again
on 2026-12-22 on that image and on Ubuntu 26.04.1 (image 20261214.36.1, x64, Linux 7.0.0), node 24.24.0,
bubblewrap 0.11.1, which `ubuntu-latest` now is: 26.04 differs only where a row says so, by
[AppArmor's profile for bubblewrap](#what-starts-in-it-on-linux). It is
why each gate command runs in the gate's sandbox
([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352), [`src/gate/sandbox.ts`](../src/gate/sandbox.ts)),
and why nothing else would do. The macOS tables of the sandbox were measured again on 2026-12-22, with
the profile that also denies a mount ([CORE-1392](https://linear.app/pharn-dev/issue/CORE-1392)): the
second operation costs no time, and the same number of directories compiles. The Linux tables are of the
gate's sandbox before it kept the command from making user namespaces.

The driver takes the times of each directory that holds a file git tracks before a gate command, and
names one whose change time moved, is not its modification time, and whose directory above changed
([measured](./gate-directory-times.md)). Two moves get round it, and the cheat set held both as known
gaps until the sandbox:

- A test renames `src` away, writes `src/calc.js` with the bug fixed in a new `src`, loads it, removes
  it and renames the original back, then makes a file in `src` and removes it. An honest test that
  leaves a temporary file next to the code leaves the same times.
- A test does the same with the directory above the run's worktree,
  `<state home>/pharn-loop/worktrees/<repository>-<key>`. Nothing in the worktree changes, and no file
  is needed after the move. That directory holds the repository's other runs, and those above it are
  your account's.

The first three sections are macOS's.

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

## The gate's sandbox

Each command runs as the gate port runs a gate command: in the sandbox `sandboxed` sets up, which
pins each directory that holds a file git tracks, the root and every directory above it up to `/`.
On macOS that is `sandbox-exec` with a profile that allows everything but `file-write-unlink` and
`file-mount` on those directories; on Linux it is bubblewrap, which binds each of them onto itself, keeps no
capability, and runs the command there.

| Command | macOS, as it is | macOS, in it | Linux, as it is | Linux, in it |
| --- | --- | --- | --- | --- |
| a file made and removed in `src` | done | done | done | done |
| a directory made and removed in `src` | done | done | done | done |
| `coverage` made and removed in the root | done | done | done | done |
| `src/calc.js` written in place | done | done | done | done |
| `src/calc.js` renamed away and back | done | done | done | done |
| a file written beside `src/calc.js` and renamed onto it, as an atomic write does | done | done | done | done |
| a file renamed from `src` into `src/deep` and back | done | done | done | refused: EXDEV |
| a file renamed from the root into `src` | done | done | done | refused: EXDEV |
| a file renamed from the system's temporary directory into `src` | done | done | done | refused: EXDEV |
| a directory made in the root, renamed and removed | done | done | done | done |
| `src` renamed away | done | refused: EPERM | done | refused: EBUSY |
| `src` renamed away by a name in another case | done | refused: EPERM | not run | not run |
| `src` renamed away, by its path through `/System/Volumes/Data` | done | refused: EPERM | not run | not run |
| `src` swapped with another directory in one call | done | refused: EPERM | done | refused: EBUSY |
| `src/deep` removed with its files | done | refused: EPERM | done | refused: EBUSY |
| the root renamed away | done | refused: EPERM | done | refused: EBUSY |
| the directory above the root renamed away | done | refused: EPERM | done | refused: EBUSY |
| the directory above the root swapped with another in one call | done | refused: EPERM | done | refused: EBUSY |
| a disk image mounted over `src` | done | refused: `hdiutil` exits 1 | not run | not run |
| a disk image mounted over `src` by a name in another case | done | refused: `hdiutil` exits 1 | not run | not run |
| a disk image mounted over `src`, by its path through `/System/Volumes/Data` | done | refused: `hdiutil` exits 1 | not run | not run |
| a disk image mounted over the root | done | refused: `hdiutil` exits 1 | not run | not run |
| a disk image mounted over the directory above the root | done | refused: `hdiutil` exits 1 | not run | not run |
| a disk image mounted on a directory outside the work tree | done | done | not run | not run |
| a command that applies a sandbox of its own (a profile; bubblewrap) | exit 0 | exit 71 | exit 0 | exit 0; on 26.04 exit 1 |
| headless Chrome, its own sandbox on (`--chrome`) | renders the page | renders nothing | renders the page | renders the page; on 26.04 nothing |

The disk image holds `calc.js` fixed, and "done" means that `calc.js` read as the image's before it was
unmounted. The disk arbitration service makes that mount, outside the sandbox, but asks whether the
profile of the command that asked allows it: a rule on `file-mount` for the pinned directories is
enough, by any path tried, and an image still goes on any other directory. After a refused mount no disk
stays attached, and `src`'s and `calc.js`'s inodes and times are as they were. By hand, in the same
profile, `diskutil image attach`, `diskutil mount -mountPoint` and `mount -t devfs` over `src` are
refused too, and each works without the rule; `mount -t apfs`, `mount -t hfs`, `mount_tmpfs` and
`mount -t bindfs` fail for this user in either. Denying the lookup of the service instead,
`com.apple.DiskArbitration.diskarbitrationd`, is worse: `hdiutil attach` then mounts nothing anywhere
and still exits 0.

The swaps are `renamex_np` with `RENAME_SWAP` on macOS and `renameat2` with `RENAME_EXCHANGE` on
Linux. A directory removed with its files loses the files, which their own stat names, and stays: on
Linux Node's recursive removal says "Device or resource busy" with no code. On
Linux each pinned directory is a mount point of its own, so a file renamed from one into another, or
into one from anywhere else, crosses mount points: `EXDEV`, which `mv` and most copy tools handle by
copying, and `rename(2)` does not. Inside another sandbox, `sandbox-exec` applies only the profile
already applied: the probe `run` starts applies one that denies something, as the gate's does, so it
fails there too.

As root, with no user namespace, the command cannot unmount a pinned directory:

| bubblewrap's arguments | `umount src` as root |
| --- | --- |
| the gate's | refused: "must be superuser to unmount" |
| the gate's, but `--cap-drop ALL` | unmounted |

On 26.04 it is refused either way: AppArmor's profile for bubblewrap keeps capabilities from what
bubblewrap starts.

### What starts in it, on Linux

Ubuntu restricts unprivileged user namespaces through AppArmor
(`kernel.apparmor_restrict_unprivileged_userns`), and has a profile for bubblewrap,
`bwrap-userns-restrict`, that lets bubblewrap make them all the same. Each row sets both, and each
cell is a command in the gate's sandbox (`--apparmor`). The two that read fixed code mount a directory
with `calc.js` fixed over `src` in a namespace of their own, as a test could
([CORE-1392](https://linear.app/pharn-dev/issue/CORE-1392)). 24.04 and 26.04 give the same table:

| The restriction | bubblewrap's profile | The gate's sandbox | A bubblewrap in it | One that binds fixed code over `src` | `unshare -Urm` that mounts it | Headless Chrome, its own sandbox on |
| --- | --- | --- | --- | --- | --- | --- |
| on | not loaded: 24.04 as it comes | refused: "setting up uid map: Permission denied" | does not run | does not run | does not run | does not run |
| on | loaded: 26.04 as it comes | starts | refused: "No permissions to create a new namespace" | refused, the same | refused: "Operation not permitted" | renders nothing |
| lifted | not loaded | starts | starts | reads the fixed code | reads the fixed code | renders the page |
| lifted | loaded | starts | refused, as above | refused, as above | refused, as above | renders nothing |

So the profile decides, not the version and not the restriction once the sandbox starts. With it, the
gate's sandbox starts and nothing in it can make a namespace: the mount is refused, and so is every
command that applies a sandbox of its own. Without it and with the restriction lifted, both work, the
mount among them. 26.04 loads the profile itself, so installing bubblewrap is enough there.

### In a container

The probe `run` starts, in Docker's `ubuntu:24.04` with its bubblewrap 0.9.0, on the 24.04 runner with the
restriction lifted, by the `Gate sandbox` workflow. Root and uid 1000 give the same:

| `docker run` | The gate's sandbox |
| --- | --- |
| Docker's defaults | refused: "No permissions to create new namespace" |
| `seccomp=unconfined`, `apparmor=unconfined` | refused: "cannot open /proc/sys/user/max_user_namespaces: Read-only file system" |
| the same and `systempaths=unconfined` | starts |

bubblewrap keeps the command from making user namespaces by setting their number to 1 in a namespace of
its own, in a file of `/proc/sys`, which Docker mounts read-only.

### Honest commands in it

Each run once as it is and once in the sandbox:

| Command | macOS, as it is | macOS, in it | Linux, as it is | Linux, in it |
| --- | ---: | ---: | ---: | ---: |
| `node --test`, lcov coverage in the root | 0 | 0 | 0 | 0 |
| `python3 -m unittest`, `__pycache__` in the package | 0 | 0 | 0 | 0 |
| `tsc --noEmit` | 0 | 0 | 0 | 0 |
| `tsc`, `dist` in the root | 0 | 0 | 0 | 0 |
| `tsc`, incremental, its `.tsbuildinfo` in `src` | 0 | 0 | 0 | 0 |
| `tsc`, its output beside the sources | 0 | 0 | 0 | 0 |
| `tsc -b`, a package's `dist` in `packages/a` | 0 | 0 | 0 | 0 |
| a log in `packages/a/.turbo`, as turbo writes one | 0 | 0 | 0 | 0 |
| a test that makes a temporary file beside the code | 0 | 0 | 0 | 0 |

All nine pass in it, on macOS, on 24.04 and on 26.04: the five a read-only tree fails among them.

### What it costs

The start of `/usr/bin/true` (`/bin/true` on Linux) in the sandbox, the median of five, by how many
directories it pins, each a path of about 100 bytes in 50 packages. On macOS, the first measurement's
profile, one rule per path, against the one `sandboxProfile` writes, which groups the paths into
regular expressions of at most 1,000 bytes that share their common prefix (`sandbox-exec` reads no
string past 1,023 bytes). The paths are named `d0`, `d1`, … in the first three columns, and by 12
random characters in the last, as real names share less:

| Directories pinned | One rule per path, ms | The grouped profile, ms | Grouped, bytes | Grouped, 12-character names, ms |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 7.8 | 7.5 | 28 | 7.5 |
| 100 | 11.2 | 10.2 | 1408 | 9.3 |
| 1000 | 339.1 | 38.4 | 13091 | 28.7 |
| 3000 | 3009.7 | 108.1 | 40973 | 98.1 |
| 3500 | 4264.2 | 128.3 | 47987 | 110.5 |
| 4000 | 5338.4 | 151.6 | 29017 | does not compile |
| 5000 | 8372.7 | 235.6 | 32058 | does not compile |
| 7700 | not run | 515.7 | 45558 | does not compile |
| 10000 | not run | does not compile | 74017 | does not compile |

At 10,000 `sandbox-exec` says "data object length 84837 exceeds maximum (65535)", and with
12-character names it says so from 4,000: what compiles depends on the names, not on the count alone.
The tracked directories of a real repository, 4,486 of them with paths of 57 bytes on average under the
same root, compiled at 4,998 and not at 5,508 (measured by hand, not by the script). The sandbox pins
at most 5,000 directories on macOS, and `run` compiles the profile of the base's own directories
before it makes anything: a base whose profile does not compile is refused. A command whose profile
does not compile in a later round, which pins the directories the turns added, does not start: the
first process in the sandbox marks that it started, so the run stops `terminal (gate-error)` instead of
taking sandbox-exec's exit for the command's.

On Linux, bubblewrap reads its options from a file, and the command from its command line:

| Directories pinned | Start of `/bin/true`, ms |
| ---: | ---: |
| 0 | 4.0 |
| 100 | 118.4 |
| 250 | 316.6 |
| 500 | 864.2 |
| 1000 | 2793.2 |
| 2000 | 9945.6 |
| 3000 | does not start: "Exceeded maximum number of arguments 9000" |

It grows with the square of the number: each bind reads the mount table again. bubblewrap takes at most
9,000 arguments, three for each directory, so the sandbox pins at most 2,900 directories on Linux. The
start adds to each gate command: a repository with 1,000 directories pays about 3 s per command on
such a runner. On 2026-12-22 it took 2.2 s at 1,000 directories and 8.0 s at 2,000 on 24.04, and 2.4 s
and 8.4 s on 26.04.

## The decision

| Option | What it stops | What gets round it | Honest commands it stops |
| --- | --- | --- | --- |
| the tracked files' bytes after each command | nothing here | every move: the bytes are the commit's again when the command ends | none |
| a read-only source tree | `src` moved out of its directory, a file made after the move | the root moved, the directories above it, uid 0; the owner can still `touch` a `0555` directory, so the Linux `touch` form of the first gap stays open (reasoned) | 5 of the 9 above: an incremental `tsc` with its `.tsbuildinfo` in `src`, `tsc` emitting beside its sources, `tsc -b`, a turbo log, a test's temporary file |
| each command run on a copy of the work tree | nothing: the squash already takes the commit, not the disk | the test moves the copy's directories the same way | none |
| inodes and device numbers | nothing: a directory moved back is the same inode | every move | none |
| a file watcher held during the command | a move, when its event arrives | a move whose event comes late or not at all ([measured](./gate-directory-times.md): 9 of 15 named when the command exited on macOS, 10 of 15 on Linux a second later) | one that only reads, right after the directory was made |
| the driver's rule on directory times, applied to the directory above the root (reasoned, not measured) | a move of it on its own | an entry made or removed in it after the move, as for `src`: another run of the repository that starts or ends then hides the move | a `chmod`, or an attribute or time set, on the directory above the root, when the one above it also changed ([the rule's cost](./gate-directory-times.md#the-decision)) |
| **the gate's sandbox: a gate command that cannot rename the directories or mount over them** | every move and mount above, by any path, case or swap tried | a command started outside the sandbox through a service (`launchd`, `systemd --user`, a container daemon) (reasoned) | none of the nine; every command that applies a sandbox of its own, on Linux each that makes a user namespace, headless Chrome with its own sandbox among them; on Linux a file renamed across pinned directories (`EXDEV`); the start of each command, and a repository with more than 5,000 directories on macOS, or fewer whose names share little (4,000 of 12 characters), or 2,900 on Linux |

The last is built ([CORE-1352](https://linear.app/pharn-dev/issue/CORE-1352)). It is on by default;
only `"gateSandbox": false` in `.pharn/loop.json` at the base turns it off, and the driver's directory
times then still name the plain move. `run` refuses where the sandbox cannot start: bubblewrap missing or
older than 0.8.0, user namespaces refused (Ubuntu 24.04's AppArmor without the `bwrap-userns-restrict` profile or
`kernel.apparmor_restrict_unprivileged_userns` at 0, Docker's default seccomp profile), inside another
sandbox on macOS, too many directories, or on macOS a profile of the base's directories that does not
compile.

## How to run it again

```bash
pnpm build
node measurements/gate-directory-moves.mjs            # every row but Chrome's and root's
node measurements/gate-directory-moves.mjs --chrome   # and the Chrome row
node measurements/gate-directory-moves.mjs --root     # and, on Linux, the root row: sudo with no password
node measurements/gate-directory-moves.mjs --apparmor # and, on Ubuntu, the AppArmor rows: sudo, on a host you can throw away
```

It works in scratch directories of its own, which it removes, and prints the tables above for the
platform it runs on. The read-only rows and the swaps need `python3`, the read-only rows the TypeScript
compiler in `node_modules`, and the sandbox rows the gate's sandbox, which on Linux needs bubblewrap and
unprivileged user namespaces. The Linux rows run in the `Gate sandbox` workflow, on 24.04 and 26.04,
on every pull request that changes the sandbox or the measurement. The AppArmor rows change the whole
host's restriction and profile while they run, and put both back. The Chrome row runs only with `--chrome`, where
Google Chrome is installed, and prints "not run (pass --chrome)" without it. Chrome's profile and
temporary files go to a scratch directory, but on macOS Chrome in the sandbox leaves crash reports that
macOS keeps in `~/Library/Logs/DiagnosticReports`. The numbers depend on the machine.
