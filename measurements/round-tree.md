# What the tree comparison sees after checkout and setup

[CORE-1390](https://linear.app/pharn-dev/issue/CORE-1390) asked whether the tree comparison can
accept a file whose bytes differ from the blob it names. **Yes.** On Git 2.54.0 built with
`USE_NSEC=YesPlease`, the comparison missed a same-size checkout conversion when the copied
index was newer than the file, even within the same second. The driver's separate checkout
read-back checks those bytes before setup. A later setup command can change them again.

## Repeat the measurement

On 2027-01-01 on macOS (Darwin 25.5.0, arm64, APFS), with Node 24.24.0 and Git 2.54.0 built
from the release source with `make -j1 USE_NSEC=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_CURL=YesPlease NO_PERL=YesPlease NO_PYTHON=YesPlease CFLAGS=-O0 git`,
the following commands used that Git first on `PATH`.

```sh
pnpm build
node measurements/round-tree.mjs
```

[The script](./round-tree.mjs) uses temporary repositories and a home of its own. Pass
`--dist /path/to/other/dist` to print another build's setup results without asserting the new
stops. The baseline was `f3a9f39`. The script first checks that the index records fractional
mtimes and that Git acts on them. With `core.trustctime=false`, an in-place one-byte edit with
its original mtime looks clean. Moving that mtime from .125 to .250 within the same second
must make Git report the file. The two stock builds tried here, Apple Git 2.50.1 and Git 2.56.0,
recorded fractional times but missed that edit. A Git version alone does not establish this property.

## Checkout

A test smudge writes `two` in place of `one` at checkout. The clean command passes the bytes
through. The script compares the actual `Git.tree` result with staging into a separate index
seeded by `read-tree HEAD`. It reads the blob id for the path in each result. The control keeps
`one`. The probe changes only the index time in the two forced cases. It repeats the timestamp
copy via Node's `Date` on a scratch file to account for rounding to milliseconds.

The table shows one trial per case on the baseline. Times are nanoseconds within the second.

| Case | File | Original index | Copied index | Disk | Git.tree | Fresh staging |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Unchanged | 493010000 | 493097999 | 493000030 | one | one | one |
| Natural timing | 673710481 | 673826522 | 674000024 | two | one | two |
| Forced file as new as or newer than index | 849521759 | 849637676 | 848000049 | two | two | two |
| Forced older file | 21658251 | 21788418 | 23000001 | two | one | two |

Natural timing varies. A separate natural trial gave a copied index older than the file and
Git detected the difference. The forced cases isolate the ordering. The numbers are observations,
not a miss rate.

The probe isolates staging. A real round restricts filters and first copies objects by content.
In [the driver test](../test/driver/commit-alone.test.ts), a stand-in for a recorded Git LFS
filter writes different bytes of the same length. Read-back names the file and stops the run
`terminal (git-error)` before the gate. Keep that content check and use the tree comparison for
missing files, additions and changes Git sees. No test here changes the driver's private object copy.

## Setup

The CLI runs a stub agent, a gate that tests subtraction, and a stand-in for pharn-guard.
The turn breaks subtraction and edits a file imported by setup. With a literal import, all three
edits stop at the build turn with `gate-command-changed`. With a computed import, setup runs.
[The fixtures](../test/support/setup-edits.ts) leave the following differences.

| Computed import, one run each | Baseline | With the planned comparison |
| --- | --- | --- |
| The index entry holds the fix but the cached tree still names the commit | Green | Red at setup |
| The same-size edit keeps its mtime and Git ignores ctime | Green | Red at setup |
| A changed `$Id: … $` expansion cleans to the same `$Id$` | Green | Red at setup |
| An honest rewrite leaves identical bytes | Green | Green |

In each red case the command exited zero, the driver named `src/calc.js` and the gate never ran.
With one iteration the run stopped at the cap. Even a fresh Git index can lose the `ident`
difference. The planned comparison reuses the verified file digests from checkout and reads
the superproject's tracked files again after setup. It adds no read to rounds without setup.
It does not discover computed imports, inspect ignored build output or detect a temporary
change that setup restores before it exits. Submodule checks remain separate.

## Cost

For 1,000 tracked files of 1 KiB each and one of 16 MiB on a warm filesystem, the existing
skip-worktree query took 8, 7, 8, 8 and 9 ms. With the extra content comparison the same calls took
50, 51, 49, 48 and 49 ms. The difference between the medians was 41 ms. This times only the comparison after
setup. The cost grows with file count and bytes, including hydrated Git LFS content. The driver
keeps a digest, mode and size per path during setup. It can report a different size immediately,
without opening the file. At the same size it checks the content. The timing run used
`node --max-old-space-size=64 measurements/round-tree.mjs`.
