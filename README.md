# pharn-loop

An agent-agnostic delivery loop: a task in, a green branch out, checked by a gate the agent cannot game.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-green)](./LICENSE)
[![Part of Pharn](https://img.shields.io/badge/part%20of-Pharn-609AA4)](https://pharn.dev)

> **Status:** early. There is no code and no release yet. This page describes the design. It makes
> no claim about results, because nothing has been measured.

## What it will do

You give it a task. A driver written in code starts the coding agent you chose, runs your project's
own checks and [pharn-gate](https://github.com/pharn-dev/pharn-ci) on the result, and repeats until
the gate is green or a limit is reached. Your repository receives the code change and nothing else.

```bash
npx pharn-loop run "Add a rate limit to the login route"   # planned, not published yet
```

## What makes it different

- **No process files.** No spec, plan or record is committed. The run's state lives under the git
  directory.
- **Any agent.** Claude Code, Codex CLI, or any headless agent through a command template. The
  process lives in the driver, not in one agent's prompt files.
- **A gate the run cannot edit.** The checks and their configuration come from the base commit. A
  deleted, skipped or loosened test is a red gate. New tests must fail on the old code.
- **No model in the driver.** Every step is decided by an exit code.
- **Heavy steps only when needed.** A review session starts on a signal from the diff, not on every
  change.

## What you will need

- macOS or Linux. On Windows, WSL.
- Node 24.
- A coding agent with a headless mode.
- A test command that writes a coverage report.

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
