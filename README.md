<div align="center">

<p align="center">
  <img src="./assets/pharn-logo.svg" alt="Pharn OSS" width="96">
</p>

<h1 align="center">Pharn Loop</h1>

An agent-agnostic delivery loop: a task in, a green branch out, checked by a gate the agent cannot game.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-green)](./LICENSE)
[![Part of Pharn](https://img.shields.io/badge/part%20of-Pharn-609AA4)](https://pharn.dev)

</div>

> **Status:** early. The driver runs a task as a state machine in a worktree and on a branch of its
> own, commits every agent turn, squashes a green run into one commit, and keeps its state under the
> git directory. It starts the agent and the gate through interim `--agent` and `--gate` commands:
> no agent adapter and no pharn-ci gate exist yet. Nothing is released. This page describes the
> design. It makes no claim about results, because nothing has been measured.

## What it will do

You give it a task. A driver written in code starts the coding agent you chose, runs your project's
own checks and the gate on the result, and repeats until the gate is green or a limit is reached.
Your repository receives the code change and nothing else.

The gate is [pharn-gate](https://github.com/pharn-dev/pharn-ci), today published as `pharn-ci`.

Planned use. Nothing is published yet.

```bash
npx pharn-loop init --agent claude-code   # once per repository
```

`init` will write a configuration file, pin the version and add a thin `/pharn-loop` command for
your agent. Then you start a task from inside the agent, or from a terminal:

```text
/pharn-loop Add a rate limit to the login route
```

```bash
npx pharn-loop run "Add a rate limit to the login route"
```

The installed command only starts the driver. The process is code, not a prompt.

## What it is designed to do differently

These are design goals. None is built or measured yet.

- **No process files.** No spec, plan or record will be committed. The run's state will live under
  the git directory. What `init` installs is configuration and a command that starts the tool.
- **Any agent.** The process will live in the driver, not in one agent's prompt files. Adapters are
  planned for Claude Code and Codex CLI first, with a command template for any other headless agent.
  An agent is listed as supported only after a real run.
- **A gate the run cannot edit.** The checks and their configuration will come from the base
  commit. A deleted, skipped or loosened test will be a red gate. New tests will have to fail on the
  old code.
- **No model in the driver.** Every step will be decided by an exit code, a field validated against
  a schema or a git fact.
- **Heavy steps only when needed.** A review session will start on a signal from the diff, not on
  every change. One exception: where the project can run tests, the tests will be written first and
  seen to fail before the build. That costs one more agent session, and it will stay the default
  only if the benchmark shows a difference.

## What you will need

- macOS or Linux. On Windows, WSL: the driver starts processes, stops a whole process group at a
  timeout and runs your gate commands, and those differ on native Windows. CI runs the tests on
  macOS and on Linux.
- Node 24.
- A coding agent with a headless mode.
- A test command that writes a coverage report, and a JUnit report for the swap check.

## Read more

- [`CONSTITUTION.md`](./CONSTITUTION.md): the rules the project does not trade away.
- [`ARCHITECTURE.md`](./ARCHITECTURE.md): how one run works.
- [`FEATURES.md`](./FEATURES.md): what is planned and what is built.
- [`docs/LIMITS.md`](./docs/LIMITS.md): what a green run does not guarantee.
- [`docs/THREAT-MODEL.md`](./docs/THREAT-MODEL.md): what is protected, and from whom.

pharn-loop replaces [pharn-oss](https://github.com/pharn-dev/pharn-oss), which is archived.

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

Do not open a public issue for a vulnerability. See [`SECURITY.md`](./SECURITY.md).

## License

[Apache 2.0](./LICENSE)
