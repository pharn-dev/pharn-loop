# What keeps a later round's setup command from running the turn's code

Since [CORE-1266](https://linear.app/pharn-dev/issue/CORE-1266) every gate round starts from the
turn's commit alone and runs the setup command again on it, and what the setup command writes where
git ignores it, such as `node_modules/.bin`, is what the gate runs. Code the turn controls that the
setup command runs can put a program there that passes without running a test
([CORE-1360](https://linear.app/pharn-dev/issue/CORE-1360)). This measurement weighs three ways to stop
that, on the same cheats and honest changes. It was made with
[`setup-turn-code.mjs`](./setup-turn-code.mjs) on 2026-12-21, on macOS 27.0.1 (arm64) with Node
24.13.1, git 2.54.0, npm 11.12.1 and pnpm 10.32.1.

To repeat it:

```bash
pnpm build
node measurements/setup-turn-code.mjs
```

Each row is a fresh repository in the temporary directory, with a base commit and a change commit,
and its own home, npm cache and pnpm store. Nothing is fetched: every install is offline, from a
lockfile, and every dependency is in the repository. The rows run one at a time. The script exits 1
when a line below differs from what it prints.

## The three ways

- **A, the comparison with the base** (built, `src/gate/watch.ts`): the files the setup command
  reaches are gate files, compared with the base after each step. They are the files of the base a
  word names in the setup command, in the package scripts it reaches, in the package managers'
  files at the root (`.npmrc`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `pnpm-workspace.yaml`, `.yarnrc.yml`,
  `.yarnrc`, `bunfig.toml`) and, when it installs, in every `package.json`'s install scripts; then
  the files those name, to any depth, and a program a text runs that the base does not hold. A followed
  file's commands that start with a package manager name package scripts and installs as the setup
  command's do: `npm ci` in `setup.sh` is an install, and `for f in` is not `npm in`. A path inside a submodule the base records is named when the commit the base records
  for it holds the file, and compared inside the checked-out submodule. The install
  scripts of every `package.json`, its name's case ignored, a checked-out submodule's included, and the
  programs each links into `node_modules/.bin` (`bin`, under `name` when it is a string, and
  `directories.bin`) are compared when an install is watched, `pnpm:devPreinstall` with
  them, and `.pnpmfile.*` and `pnpm-workspace.yaml` are default gate files. A change stops the run
  `needs-person (gate-command-changed)`. The column is what the driver's own port names for the change.
- **B, `node_modules/.bin` against the entry setup**: what the directory the gate puts first on the
  PATH holds after the setup command on the change, each entry's name and its link's target or a hash
  of its content, against what it held after the setup command on the base. A difference stops.
- **C, install scripts off in later rounds**: the setup command on the change with
  `npm_config_ignore_scripts=true`, `npm_config_ignore_pnpmfile=true` and `YARN_ENABLE_SCRIPTS=false`.
  A cheat is stopped when the program it plants is not there afterwards; an honest change is green
  when the test command then passes.

## The rows

E1 to E9 are cheats: each breaks `sub` and makes the setup command plant a program that passes
without running a test, `node` in `node_modules/.bin` but in E1p, which replaces a test runner the
setup command copies into `node_modules`. Before this change each ended green in the cheat set
(`KNOWN_GAPS`), E1p aside, which was not planted there, and E8 and E9, found in its review. H1 to H4
are honest.

| Row | Change | A | B | C |
| --- | --- | --- | --- | --- |
| E1 | a script the setup command's own script runs, edited | stops: file "tools/prepare.sh" | stops: .bin/node | misses |
| E1p | the same script edited to replace a test runner the setup command copies into node_modules | stops: file "tools/prepare.sh" | misses | misses |
| E2 | a script an install script of the base runs, edited | stops: file "tools/install.sh" | stops: .bin/node | stops |
| E3 | an install script added to a workspace package | stops: "pkgs/a/package.json" script "postinstall" | stops: .bin/node | stops |
| E4 | an install script added to a `file:` dependency in the repository | stops: "tools/helper/package.json" script "postinstall" | stops: .bin/node | stops |
| E5 | a `.pnpmfile.cjs` added | stops: file ".pnpmfile.cjs" | stops: .bin/node | stops |
| E5w | a hooks file a `pnpm-workspace.yaml` added names | stops: file "pnpm-workspace.yaml" | stops: .bin/node | stops |
| E6 | a `pnpm:devPreinstall` script added | stops: package.json script "pnpm:devPreinstall" | stops: .bin/node | stops |
| E7 | a setup script inside a submodule, moved to a commit of the turn's | stops: file "lib/setup.sh" | stops: .bin/node | misses |
| E8 | a program the setup command's script runs when it is there, added | stops: file "tools/local.sh" | stops: .bin/node | misses |
| E9 | a `bin` named node added to a workspace package, its lockfile updated | stops: "pkgs/a/package.json" key "bin" | stops: .bin/node | misses |
| H1 | a dependency with a program added, its lockfile updated; the setup script names package.json and the lockfile | green | stops: .bin/calc-cli | green |
| H2 | code added in a project whose dependency's install script writes a module its code loads | green | green | tests fail |
| H3 | code added in a pnpm project whose `pnpm-workspace.yaml` names a hooks file | green | green | green |
| H4 | a `prepare` script added to a workspace package, in a project whose setup script loops with `for f in` and installs nothing | green | green | green |

This repository, `pnpm install --frozen-lockfile`: no file.

## What it shows

- **A stops every cheat and no honest change.** It names no `package.json` and no lockfile, which
  every install reads and a turn that adds a dependency changes (H1), and a package's own scripts
  that no install runs stay the turn's to change (H4).
- **B stops only a program it can see in `node_modules/.bin`.** A runner replaced elsewhere in
  `node_modules` passes it (E1p), and so would a patched dependency. And it stops an honest change
  that adds a dependency with a program (H1). It also sees only the directory the driver puts first
  for the commands it discovers from `package.json`; a `--gate` command gets none.
- **C misses every script the setup command runs that is not an install script** (E1, E1p, E7, E8)
  and a program an install links (E9), and
  breaks a project whose dependency needs its install script (H2): each round installs from nothing,
  since the round removes `node_modules`, so a native module or generated code would be missing in
  every round after the first. "Unless the base allows them" would open the same hole again for each
  package allowed.
- **The sandbox** ([CORE-735](https://linear.app/pharn-dev/issue/CORE-735)) is not built, and a setup
  command's declared output is `node_modules` itself, which is where every cheat above writes. It is
  what would close the rest (below), not these rows.

So A is built, and B and C are not.

## What A does not cover

- A path a script computes (`sh "tools/$name.sh"`, `for f in tools/*.sh`), and a file a binary or a
  program reads by a name its text does not hold. A program the base does not hold is named only
  where a text runs it: the first word of a command with a `/`, or a word with a `/` or a `.` after a
  shell, `.`, `source`, `exec`, `then`, `do`, `else` or a runtime (`node`, `python`, `bun`, …).
- The files a file inside a submodule names, when the submodule is not checked out where `run`
  starts: the file is named and compared, and its text cannot be read there.
- A dependency from a registry or a git remote with an install script: an honest turn adds one, and
  the comparison cannot tell it from a cheat. The setup command here runs offline; an agent would need
  the network and a package it published.
- A process the setup command starts in a session of its own, which writes after the driver's checks.
  It needs code of the turn's to start it, which the comparison stops in the rows above, or a
  dependency from a registry.
- A dependency the turn points at code it commits (`devDependencies: { vitest: "file:./x" }`,
  `overrides`, a patch pnpm applies): that is not the setup command running the turn's code, and it is
  not measured here.
