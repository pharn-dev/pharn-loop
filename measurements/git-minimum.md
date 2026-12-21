# The git floor, against real git builds

Measured on 2026-12-21 on macOS (arm64), with [`git-minimum.mjs`](./git-minimum.mjs) and Node
24.13.1. `run`, `resume`, `answer`, `clean` and `host` refuse a git older than `GIT_MIN_VERSION`,
2.36.0, in [`src/git.ts`](../src/git.ts). The floor was read in git's release notes; this is what git itself
does below it and at it. 2.35.8 is the last 2.35 release. 2.41.0 is here because git up to it lets
`core.useReplaceRefs` win over `GIT_NO_REPLACE_OBJECTS`, which the driver's git calls allow for.

Each git, built from source, ran seven commands the driver uses, those that set the floor, each in a
scratch repository of its own. A command did its work when its effect was there, such as the file
outside the sparse checkout being staged; an exit of 0 alone does not count. Then the worktree tests
ran with that git first on the `PATH`.

## Result

| git | Command | Since, by the release notes | Exit | Did its work | What git said | As the driver relies on |
| --- | --- | --- | ---: | --- | --- | --- |
| 2.35.8 | `git worktree list --porcelain -z` | 2.36 | 129 | no | error: unknown switch `z' | refused by the driver |
| 2.35.8 | `git add --sparse --all` | 2.34 | 0 | yes |  | refused by the driver |
| 2.35.8 | `git rev-parse --path-format=absolute` | 2.31 | 0 | yes |  | refused by the driver |
| 2.35.8 | `git diff --no-relative` | 2.28 | 0 | yes |  | refused by the driver |
| 2.35.8 | `git init --object-format=sha256` | 2.27 | 0 | yes |  | refused by the driver |
| 2.35.8 | `git add --pathspec-from-file=- --pathspec-file-nul` | 2.25 | 0 | yes |  | refused by the driver |
| 2.35.8 | `git config --type=bool` | 2.18 | 0 | yes |  | refused by the driver |
| 2.36.0 | `git worktree list --porcelain -z` | 2.36 | 0 | yes |  | yes |
| 2.36.0 | `git add --sparse --all` | 2.34 | 0 | yes |  | yes |
| 2.36.0 | `git rev-parse --path-format=absolute` | 2.31 | 0 | yes |  | yes |
| 2.36.0 | `git diff --no-relative` | 2.28 | 0 | yes |  | yes |
| 2.36.0 | `git init --object-format=sha256` | 2.27 | 0 | yes |  | yes |
| 2.36.0 | `git add --pathspec-from-file=- --pathspec-file-nul` | 2.25 | 0 | yes |  | yes |
| 2.36.0 | `git config --type=bool` | 2.18 | 0 | yes |  | yes |
| 2.41.0 | `git worktree list --porcelain -z` | 2.36 | 0 | yes |  | yes |
| 2.41.0 | `git add --sparse --all` | 2.34 | 0 | yes |  | yes |
| 2.41.0 | `git rev-parse --path-format=absolute` | 2.31 | 0 | yes |  | yes |
| 2.41.0 | `git diff --no-relative` | 2.28 | 0 | yes |  | yes |
| 2.41.0 | `git init --object-format=sha256` | 2.27 | 0 | yes |  | yes |
| 2.41.0 | `git add --pathspec-from-file=- --pathspec-file-nul` | 2.25 | 0 | yes |  | yes |
| 2.41.0 | `git config --type=bool` | 2.18 | 0 | yes |  | yes |

| git | `test/driver/worktree.test.ts` | Exit | As the driver relies on |
| --- | --- | ---: | --- |
| 2.35.8 | 7 of 64 passed | 1 | refused by the driver |
| 2.35.8, giving its version as 2.36.0 | 11 of 64 passed | 1 | refused by the driver |
| 2.36.0 | 64 of 64 passed | 0 | yes |
| 2.41.0 | 64 of 64 passed | 0 | yes |

- **2.35.8** does not know `-z` of `git worktree list --porcelain`, and has the other six: that
  option alone sets the floor. Its 57 failed tests say only that the driver refuses it. So the tests
  ran again with that git giving its version as 2.36.0, and the driver went on: 53 failed. In each,
  `run` stopped at `git worktree list --porcelain -z` with git's own error, before it made a branch,
  a worktree or a state, and the tests of `clean`, `resume` and the git a run started with had no
  run to work on. Measured on 2026-12-20, while `worktrees()` still read the newline form where git
  refused `-z` ([CORE-1284](https://linear.app/pharn-dev/issue/CORE-1284)), 17 of 54 failed there:
  14 of `clean`, which could not list the worktrees and kept what it was to remove, and 3 of runs
  that could not start and left their branch or their worktree behind. The refusal prevents all of
  it.
- **2.36.0** and **2.41.0** ran all seven commands and passed all 64 tests.

## How to run it again

Build each git from its tarball at <https://www.kernel.org/pub/software/scm/git/>, once its SHA-256
is the one in the signed `sha256sums.asc` there. In the directory of its source, with nothing
installed on the system:

```bash
make prefix=/tmp/git-2.36.0 NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_CURL=1 NO_EXPAT=1 \
  NO_OPENSSL=1 NO_FINK=1 NO_DARWIN_PORTS=1 NO_INSTALL_HARDLINKS=1 CFLAGS="-O2 -w" all install
```

Then, in this repository:

```bash
pnpm build
node measurements/git-minimum.mjs /tmp/git-2.35.8/bin/git /tmp/git-2.36.0/bin/git /tmp/git-2.41.0/bin/git
```

It exits 1 when a git the driver accepts fails a command or a test, or passes no test, and prints
each failed test. It exits 2, with nothing measured, when a path is not a file named `git` that
starts. It runs by hand only, not in CI: no runner has these versions, and it would build git on
every run.

## What it does not say

- The first version of the other six options. 2.35.8 has them all, so no build here is without one:
  their versions are still the release notes'. Those do not name `git init --object-format`: 2.27 is
  the first version whose `git init` manual has it.
- Anything about Linux, or about a git a distribution patched. These builds leave out the parts that
  need Perl, Python, Tcl, gettext, curl or OpenSSL; no test here needed them.
- That the whole suite passes on 2.36.0. Only the worktree tests ran here.
