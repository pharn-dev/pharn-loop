# Pharn Loop documentation

These pages describe the code on `main`. The **Unreleased** part of the [changelog](../CHANGELOG.md)
lists what the version on npm does not have yet.

## Use it

| Page                                      | The question it answers                                    |
| ----------------------------------------- | ---------------------------------------------------------- |
| [Quick start](./quick-start.md)           | How do I get from an empty setup to a finished run?        |
| [How a run works](./how-it-works.md)      | What happens between the task and the commit?              |
| [Agents](./agents.md)                     | Which agents can I use, and what can each one reach?       |
| [The gate](./gate.md)                     | What has to pass, and what stops a run?                    |
| [Why a run stopped](./stops.md)           | What does this stop mean, and what do I do now?            |
| [Configuration](./configuration.md)       | What goes in `.pharn/loop.json`?                           |
| [Where a run executes](./where-it-runs.md) | What do I accept when I run it on my machine?             |
| [Commands](./commands.md)                 | Which commands and options are there?                      |
| [Limits](./LIMITS.md)                     | What does a green run not guarantee?                       |

## For contributors

- [Contributing](../CONTRIBUTING.md): setup, checks and tests.
- [Constitution](../CONSTITUTION.md): the rules the project does not trade away.
- [Architecture](../ARCHITECTURE.md): how one run works, step by step.
- [Features](../FEATURES.md): what is built and what is planned, each built part with its test.
- [Threat model](./THREAT-MODEL.md): what is protected, and from whom.
- [Releasing](./RELEASING.md): how a version gets to npm.
