# Configuration

One file: `.pharn/loop.json` in the root of your repository. A run reads it from the commit it starts from,
so commit it. `pharn-loop init` writes it with `agent`, `coverage` and, where `package.json` has no scripts to
use, `gate`. Add the other keys yourself. `init --new`, for a [new project](./quick-start.md#start-a-new-project),
writes `setup` and `junit` too.

A Node project, whose checks come from the scripts in `package.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json",
  "agent": "claude-code",
  "setup": "npm ci",
  "coverage": "coverage/lcov.info"
}
```

A Python project, which names its checks:

```json
{
  "$schema": "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json",
  "agent": "codex",
  "setup": "pip install -e '.[test]'",
  "gate": [
    "pytest --cov --cov-report=xml:coverage.xml --junitxml=reports/junit.xml",
    "ruff check ."
  ],
  "coverage": "coverage.xml",
  "junit": ["reports/junit.xml"],
  "maxIter": 5
}
```

## Keys

Every key but the last two is also an option of `run`. The option wins over the file. A list on the command
line replaces the file's list.

| Key                   | Option             | What it sets                                                                                     | Default             |
| --------------------- | ------------------ | ------------------------------------------------------------------------------------------------ | ------------------- |
| `agent`               | `--agent`          | `claude-code` or `codex`. Set this or `agentCommand`.                                            | none                |
| `agentCommand`        | `--agent-command`  | [Any other agent](./agents.md#use-another-agent), as a command.                                  | none                |
| `model`               | `--model`          | The model the agent uses.                                                                        | the agent's own     |
| `agentTimeout`        | `--agent-timeout`  | Minutes one agent turn may take.                                                                 | 60                  |
| `maxIter`             | `--max-iter`       | How many build turns a run may take, up to 100.                                                  | 3                   |
| `coverage`            | `--coverage`       | The lcov or Cobertura report your checks write. Git must ignore it.                              | none, required      |
| `junit`               | `--junit`          | The JUnit reports your checks write. Git must ignore them. [Test first](./how-it-works.md#the-test-comes-first) and [the swap check](./gate.md#the-swap-check) need one. | none                |
| `gate`                | `--gate`           | Your checks, each run with `sh -c`.                                                              | from `package.json` |
| `setup`               | `--setup`          | A command that installs what the checks need, such as `npm ci`: a run's worktree starts without `node_modules`. It runs before every gate, so it must work twice. | none                |
| `gateFiles`           | `--gate-file`      | More files a run may not change, such as scripts your checks call.                               | none                |
| `gateTimeout`         | `--gate-timeout`   | Minutes each check may take on the starting commit.                                              | 30                  |
| `gateFloor`           | `--gate-floor`     | The shortest limit of a check after that, in minutes.                                            | 2                   |
| `testFirst`           | `--test-first`     | `auto`, `always` or `never`: whether [the test comes first](./how-it-works.md#the-test-comes-first). | `auto`          |
| `allowedPaths`        | `--allowed-path`   | Planned. Accepted and not used yet.                                                              | none                |
| `protectedPaths`      | `--protected-path` | Planned. Accepted and not used yet.                                                              | none                |
| `strictTestIntegrity` | none               | `false` turns the strict policy off: a weakened matcher or a mocked module then only warns.                                   | `true`              |
| `gateSandbox`         | none               | `false` turns the [gate's sandbox](./gate.md#the-sandbox) off.                                   | `true`              |

The last two lower the gate, so only the file in the starting commit can set them. The run's summary says
when one is off.

The [schema](../schema/pharn-loop.v1.json) describes each key in full. A key it does not have is an error.

## Secrets

The file holds none. Tokens and API keys come from the environment.

## Pharn Guard's settings

The coverage threshold and the other settings of Pharn Guard are in its own file, `.pharn/ci.yml`. The run
uses the one from the starting commit.
