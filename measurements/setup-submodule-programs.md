# Which programs of an agent turn's the setup command's git starts in a later round

A gate round starts from the turn's commit alone and runs the setup command again. In a project with
submodules that is `git submodule update --init` or a command that holds it, and git then reads
configuration, hooks and files that an agent turn can write: in each submodule's git directory, under
`.git/worktrees/<id>/modules/`, and in the repository's own. This is the measurement of which of them
name a program that git starts there, and of what a round does about it since
[CORE-1375](https://linear.app/pharn-dev/issue/CORE-1375). It was made with
[`setup-submodule-programs.mjs`](./setup-submodule-programs.mjs) on 2026-12-23, on macOS 27.0.1 (arm64)
with Node 24.13.1 and git 2.54.0. To repeat it:

```bash
pnpm build
node measurements/setup-submodule-programs.mjs
node measurements/setup-submodule-programs.mjs --cost <repository>
```

Each cell is a fresh repository with a submodule `lib`, which has its own submodule `vendor`, and a
linked worktree in which the setup command has run. One thing is planted as a turn can plant it, the
work tree is emptied, the commit is checked out, and the setup command of the column runs. "runs" says
that the planted program ran. In the first four columns git does all of it by itself, as `main` did
before the change, whose round also emptied the work tree and left the git directories as they were. In
the last one the driver's own `checkOutAlone` and `setupCommandEnv` do their part, with each of the four
setup commands: "-" says that none started the program, "stops" that the round stopped before the setup
command, and a name is the setup command that still started it. The script exits 1 when that column
differs from what it expects.

The columns are `git submodule update --init`, the same with `--recursive` and with `--force`, and
`git fetch . HEAD:refs/setup/seen` before it.

## Results

| Planted in | update --init | --recursive | --force | fetch, then update | a round now |
| --- | --- | --- | --- | --- | --- |
| lib: a smudge filter and its attribute | runs | runs | runs | runs | - |
| lib: a clean filter and its attribute | - | - | - | - | - |
| lib: hooks/post-checkout | runs | runs | runs | runs | - |
| lib: hooks/post-index-change | runs | runs | runs | runs | - |
| lib: hooks/reference-transaction | runs | runs | runs | runs | - |
| lib: hooks/pre-commit | - | - | - | - | - |
| lib: core.hooksPath | runs | runs | runs | runs | - |
| lib: hook.x.command (git 2.54) | runs | runs | runs | runs | - |
| lib: core.fsmonitor | runs | runs | runs | runs | - |
| lib: core.sshCommand, with an ssh URL and the commit gone | runs | runs | runs | runs | - |
| lib: remote.origin.uploadpack, with the commit gone | runs | runs | runs | runs | - |
| lib: an ext:: URL and protocol.ext.allow, with the commit gone | runs | runs | runs | runs | - |
| lib: submodule.vendor.update = !<command> | - | runs | - | - | - |
| lib: a commondir that names a copy with a hook | runs | runs | runs | runs | - |
| the worktree: a commondir that names a copy with a submodule.lib.update = !<command> | runs | runs | runs | runs | stops |
| the repository: submodule.lib.update = !<command> | runs | runs | runs | runs | - |
| the repository: core.fsmonitor | runs | runs | runs | runs | - |
| the repository: submodule.lib.gitdir names a copy with a hook (git 2.54) | runs | runs | runs | runs | - |
| the repository: hooks/post-checkout | - | - | - | - | - |
| the repository: hooks/post-index-change | - | - | - | - | - |
| the repository: hooks/reference-transaction | - | - | - | runs | fetch, then update |
| the repository: core.sshCommand and an ssh URL of lib, whose git directory is gone | - | - | - | - | - |
| the repository: an ext:: URL of lib and protocol.ext.allow, lib's git directory gone | - | - | - | - | - |
| the repository: init.templateDir with a hook, lib's git directory gone | - | - | - | - | - |
| moved lib: hooks/post-checkout | - | - | runs | - | - |
| moved lib: core.fsmonitor | - | runs | runs | - | - |
| moved lib: submodule.vendor.update = !<command> | - | - | - | - | - |

- **In a submodule's git directory git starts almost anything**: filters, hooks, `core.fsmonitor`, and a
  transport when the commit is gone. The list has no end that a check could compare: `hook.<name>.command`
  came with git 2.54. So a round makes the directory again as git clones it, and keeps from its
  configuration only the settings it knows to name no program.
- **In the repository's own configuration `git submodule update` reads three settings**:
  `submodule.<name>.update`, `submodule.<name>.gitdir` and `core.fsmonitor`. These are turned off in the
  setup command's environment. It starts no hook or filter of the superproject, and a clone it makes reads
  no `core.sshCommand`, `init.templateDir` or `ext::` URL from there.
- **What still runs**: a hook in the repository's own git directory when the setup command does more than
  update submodules ([CORE-1577](https://linear.app/pharn-dev/issue/CORE-1577)). A program your global
  configuration names is not in the table: it runs in each column, as it does for you
  ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)).
- **"moved"**: a submodule the turn moved stays checked out at its new commit, so the setup command starts
  less there. `submodule.vendor.update` runs nothing, since `vendor` stays at its commit too.
- Not measured: Linux, a git older than 2.54, and the real git-lfs.

## What it costs

Making the git directories again, each a copy of a clone of this repository, against one clone of it over
`file://`, which a round would need if it removed them instead (and a network one in most projects). The
first column is the median of three runs of `--cost`; the second is one run of the same code before it was
merged, on the same machine while other work ran on it.

| | Alone | Beside other work |
| --- | ---: | ---: |
| 1 submodule | 0.05 s | 0.12 s |
| 10 submodules | 0.18 s | 0.43 s |
| 50 submodules | 0.79 s | 1.5 s |
| one clone over `file://` | 0.23 s | not recorded |

This is once per round. A project with no submodule pays one `git config` per setup command.
