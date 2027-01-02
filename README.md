<div align="center">

<p align="center">
  <img src="./assets/pharn-logo.svg" alt="Pharn Loop" width="96">
</p>

<h1 align="center">Pharn Loop</h1>

**The build loop for coding agents.**

[![CI](https://github.com/pharn-dev/pharn-loop/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pharn-dev/pharn-loop/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pharn-loop)](https://www.npmjs.com/package/pharn-loop)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-green)](./LICENSE)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/loop-dark.svg">
    <img src="./assets/loop-light.svg" alt="How Pharn Loop works: a task goes to the agent, which writes a failing test first and then builds. The change passes setup, tests, lint, types and format. Pharn Guard finds a skipped test and sends it back. The second attempt passes and leaves one commit for your review." width="830">
  </picture>
</p>

![A run: the agent writes a failing test, builds the change and skips an old test, Pharn Guard turns the gate red, the agent restores the test, and the run ends as one commit on its own branch.](./assets/demo.gif)

<p align="center"><sub>The output is from a real run, shortened. A script plays the agent, so that the run repeats.</sub></p>

Give Claude Code or Codex a task and a way to check its work. Pharn Loop runs the agent in its own Git
worktree, then runs your checks and [Pharn Guard](https://github.com/pharn-dev/pharn-guard). What
failed goes back to the agent until everything passes or it reaches your limit.

## Start

These docs describe `main`. Check [Unreleased](./CHANGELOG.md#unreleased) for changes since the npm
release. Version 0.4.0 lacks the project settings checks below and lets user or trusted project
settings enable network access for sandboxed Codex commands.

For an existing npm project with a test command that writes coverage, follow the
[setup guide](./docs/quick-start.md#1-set-it-up). Before you run `host accept`, read
[what you accept](./docs/quick-start.md#2-accept-that-it-runs-on-your-machine). It lets this
repository run code as your user on this machine, including in future runs.

```bash
npx pharn-loop init --agent claude-code
npm install  # update the lockfile after init pins pharn-loop
```

In `.pharn/loop.json`, set `coverage` to your report path and `setup` to `"npm ci"`.
Review and commit the generated files, `package.json` and `package-lock.json`. Then run

```bash
npx pharn-loop host accept
npx pharn-loop run "Add a rate limit to the login route"
```

No project yet? [Start a new one](./docs/quick-start.md#start-a-new-project) from an empty directory.

## Good to know

- A passing run leaves one commit on a local branch. You review it, push it and open the pull request.
- Exit codes and Git decide when the work is done. No model does.
- [The gate](./docs/gate.md) takes its settings from the starting commit. The agent cannot change
  them for its own run.
- The agent writes a failing test first when your tests write a JUnit report and
  [`junit` names it](./docs/quick-start.md#1-set-it-up). Where [the swap check](./docs/gate.md#the-swap-check)
  can run, a run whose new tests all pass on the old code too stops for you.
- On your own machine the agent can read your files.
  [Read what each agent can reach](./docs/agents.md#what-each-agent-can-reach) first.
- Before initial setup and each turn, the adapters refuse the
  [project settings](./docs/agents.md#project-settings) they list: Claude Code helpers,
  environment variables and plugins, and Codex hooks, MCP servers, plugins and marketplaces.
  Claude Code project hooks stay in the settings; the adapter passes `disableAllHooks`, and
  managed settings with `disableAllHooks: false` turn hooks back on.
  [Measured on macOS](./measurements/agent-settings.md). Linux is untested.

Needs macOS or Linux (with bubblewrap), Node 24 and Git 2.36.
[All requirements](./docs/quick-start.md#what-you-need). This is an early version: expect changes.

[Documentation](./docs/README.md) · [What a green run does not guarantee](./docs/LIMITS.md) ·
[Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)
