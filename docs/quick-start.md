# Quick start

You need a repository with a test command that writes a coverage report. This page takes a Node
project from no setup to a finished run. With no project yet, [start a new one](#start-a-new-project).

These pages describe the code on `main`. **Unreleased** in the [changelog](../CHANGELOG.md#unreleased)
lists what the version on npm does not have yet.

## Start a new project

From an empty directory to a first finished run, with [what you need](#what-you-need) installed. For
Codex CLI, write `--agent codex`. `init --new` needs a version newer than 0.4.0: with an older one, commit a
project of your own and start at [step 1](#1-set-it-up).

**Before you run this, read [what you accept](#2-accept-that-it-runs-on-your-machine).** `host accept` asks
nothing: from then on, runs of this repository use your files, your network and your credentials.

```bash
mkdir my-project && cd my-project
git init
npx pharn-loop init --new --agent claude-code
npm install
git add --all && git commit --message "Start the project"
npx pharn-loop host accept
npx pharn-loop run "Add a function slugify(text) in src/slugify.js: lower case, words joined by single hyphens"
```

`init --new` writes a small Node project: `package.json`, `.gitignore`, one source file, one passing
test with vitest, and a `.pharn/loop.json` with nothing to fill in. Replace the source file and its test
with your own. It writes nothing when the root of the repository holds more than a readme, a license, and
git's and agents' files. It [looks at the names there and no further](./LIMITS.md#the-driver-today).

- **TypeScript, a linter or a formatter:** add it yourself and commit it, before a run. A run that adds
  or changes such a file, or `.gitignore`, [stops for you](./stops.md#needs-person), because the gate
  depends on it.
- **Another language:** commit a test command that passes and writes an lcov or Cobertura report. Then go
  on with [step 1](#1-set-it-up), and name the command in [`gate`](./configuration.md).

Then [look at the result](#4-look-at-the-result). The steps below are for a project you have already.

## 1. Set it up

```bash
npx pharn-loop init --agent claude-code   # or --agent codex
```

`init` does three things:

- It writes `.pharn/loop.json`.
- It pins the version in `package.json`. Run your package manager's install after it.
- It installs a skill, so you can also start a run from inside the agent.

Open `.pharn/loop.json`. Fill in the value marked `FILL IN`, and add `setup` and `junit`, which `init` does
not write. A Node project with vitest ends up with this:

```json
{
  "$schema": "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json",
  "agent": "claude-code",
  "setup": "npm ci",
  "coverage": "coverage/lcov.info",
  "junit": ["reports/junit.xml"]
}
```

- `setup` installs your dependencies. A run works in a new worktree, which has no `node_modules`. Without
  `setup` your tests do not start there, and the run stops before the agent does anything.
- `coverage` is the lcov or Cobertura report your tests write.
- `junit` is optional. With it the agent [writes a failing test first](./how-it-works.md#the-test-comes-first),
  and [the swap check](./gate.md#the-swap-check) runs the new tests on the old code. Without it the run goes
  straight to the change.

The checks are the scripts in your `package.json`. This `test` script writes both reports, with
`@vitest/coverage-v8` installed:

```json
"test": "vitest run --coverage --coverage.reporter=lcov --reporter=default --reporter=junit --outputFile.junit=reports/junit.xml"
```

Git must ignore both reports. Then commit the files. A run reads its settings from the commit it starts
from, so a file you have not committed is not used.

## 2. Accept that it runs on your machine

```bash
npx pharn-loop host accept
```

The agent and your checks will run as your user, with your files, your network and your credentials.
Read [Where a run executes](./where-it-runs.md) before you accept. A job on a GitHub-hosted runner does
not need this step.

## 3. Start a run

```bash
npx pharn-loop run "Add a rate limit to the login route"
```

A longer task can come from a file or from another command:

```bash
npx pharn-loop run --task-file task.md
gh issue view 42 --json body --jq .body | npx pharn-loop run -
```

Checklist items in the task (`- [ ] ...`) become its acceptance criteria.

You can also start it from inside the agent: type `/pharn-loop <task>` in Claude Code or
`$pharn-loop <task>` in Codex CLI.

## 4. Look at the result

```bash
npx pharn-loop status
```

A run that passed prints its branch and one commit, among other lines:

```text
branch: pharn-loop/add-the-discount-code-half-b1e26f
squash: <the commit>
stop: green (gate-passed): gate (iteration 2)
```

Nothing is pushed. Review the branch, push it and open the pull request yourself. If the run stopped
for another reason, see [Why a run stopped](./stops.md).

```bash
npx pharn-loop clean   # remove the worktrees and state of stopped runs; the branches stay
```

## What you need

- **macOS or Linux.** On Windows, use WSL.
- **Node 24.**
- **git 2.36.0 or later**, with your `user.name` and `user.email` set. Ubuntu 22.04 ships an older one. `run` refuses it.
- **A coding agent.** Claude Code 2.1.314 or later, or codex-cli 0.122.0 or later. pharn-loop checks the
  version of Claude Code, not of Codex.
- **Reports from your tests.** A coverage report in lcov or Cobertura format. A JUnit report too, if you
  want [the test to come first](./how-it-works.md#the-test-comes-first). Git must ignore both.
- **On Linux, bubblewrap** 0.8.0 or later and unprivileged user namespaces, for the
  [gate's sandbox](./gate.md#the-sandbox). macOS ships what it needs.

### Install bubblewrap

On Ubuntu 26.04, which GitHub's `ubuntu-latest` runner is:

```bash
sudo apt-get install -y bubblewrap
```

On Ubuntu 24.04, load the AppArmor profile that Ubuntu has for bubblewrap too:

```bash
sudo apt-get install -y bubblewrap apparmor-profiles
sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

On a runner you throw away, you can lift the restriction for every program instead:
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. Ubuntu 22.04's bubblewrap, 0.6.1, is
too old.

## Update

Name the new version. Where a project has one installed, plain `npx pharn-loop` runs that one.

```bash
npx pharn-loop@<version> init
```

`init` updates the skills it wrote and keeps any you changed. `init --check` says what differs.

## If you do not trust the agent

`npx` runs programs from the project's `node_modules/.bin` first, and an agent can write one there. Then
install pharn-loop outside the project and start it by name:

```bash
npm install --global pharn-loop
pharn-loop run "Add a rate limit to the login route"
```

[Limits](./LIMITS.md#platforms) says why.
