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
> git directory. It starts Claude Code, Codex CLI or any other headless agent through an adapter,
> with a time limit per turn. The gate runs your project's commands, each with a time limit measured
> on the base commit, then `pharn-guard check` at a pinned version, with test integrity in block
> mode and a strict policy, on the base too before any agent turn. The commands come from `--gate`, from the [configuration file](#configuration), or from the
> base commit's `package.json` scripts of a Node project. Claude Code 2.1.341 and Codex CLI 0.170.0 each ran
> one real task through the loop to a green branch, with test-first, from a commit on `main` with pharn-guard
> 0.16.0, so they are listed as supported ([record](./measurements/real-run-2026-12-20.md)). The first
> release is 0.1.0, and the latest is 0.3.0. This page describes the design. Two runs show what happened. They give no rate, so this page claims none.

## What it will do

You give it a task. A driver written in code starts the coding agent you chose, runs your project's
own checks and the gate on the result, and repeats until the gate is green or a limit is reached.
Your repository receives the code change and nothing else.

The gate is [pharn-guard](https://github.com/pharn-dev/pharn-guard).

It runs with `npx`:

```bash
npx pharn-loop init --agent claude-code   # once per repository; --agent codex, or both
```

`init` writes `.pharn/loop.json`, pins the version in a Node project's `package.json` and installs
a skill for each agent: `/pharn-loop <task>` in Claude Code, `$pharn-loop <task>` in Codex CLI. Fill
in the values marked `FILL IN:` (the coverage report your tests write; outside a Node project, the
test command too), then commit the files: a run reads its configuration from the commit it starts
from. `init` again updates the skills it wrote and keeps any you changed; `init --check` says what
differs. To update pharn-loop, name the new version, `npx pharn-loop@<version> init`: where a project
has one installed, plain `npx pharn-loop` runs that one. Then you start a task from inside the agent, or from a terminal:

```text
/pharn-loop Add a rate limit to the login route
```

```bash
npx pharn-loop run "Add a rate limit to the login route"
npx pharn-loop run --task-file task.md
gh issue view 42 --json body --jq .body | npx pharn-loop run -
```

`npx` runs programs of the project's `node_modules/.bin` first, a `node` an agent wrote there among them. For an
agent you do not trust, install pharn-loop with `npm install --global pharn-loop` and start it as `pharn-loop`
([why](./docs/LIMITS.md#platforms)).

The task is the argument, a file or standard input, read the same way. Its checklist items
(`- [ ] ...`) are its acceptance criteria, stated in every prompt under the task.

On your own machine a run starts only once you accepted that it executes there: once for the
repository with `npx pharn-loop host accept`, or for one run with `--accept-host-execution` (see
[Where a run executes](#where-a-run-executes)). `/pharn-loop` asks you the first time. In a job on a
GitHub-hosted runner a run needs neither.

The installed command only starts the driver. The process is code, not a prompt.

## What it is designed to do differently

These are design goals. Most are built: [`FEATURES.md`](./FEATURES.md) links each built part to its
test. Their effect is not measured yet.

- **No process files.** No spec, plan or record is committed. The run's state lives under the git
  directory. What `init` installs is configuration and a command that starts the tool.
- **Any agent.** The process lives in the driver, not in one agent's prompt files. Adapters exist
  for Claude Code and Codex CLI, with a command template for any other headless agent (see
  [Agents](#agents)). An agent is listed as supported only after a real run.
- **A gate the run cannot edit.** The gate's configuration comes from the base commit, and a run that
  changes a gate command stops. A deleted, skipped or loosened test is a red gate, in the forms
  pharn-guard detects. Planned: new tests must fail on the old code.
- **No model in the driver.** Every step is decided by an exit code, a field validated against a
  schema or a git fact.
- **Heavy steps only when needed.** Planned: a review session that starts on a signal from the diff,
  not on every change. One exception is built: where the project can run tests, the tests are written
  first and seen to fail before the build. That costs one more agent session, and it stays the
  default only if the benchmark shows a difference.

## Agents

The driver starts one headless session per agent turn and reads its exit code, its final message,
its usage and its transcript. The prompt reaches the agent as its standard input, or as a file the
command names: it is never put on the command line. A turn past its time limit (`--agent-timeout`,
60 minutes by default, at most 35791) is killed with every process it started. The gate
judges what the first such turn of a run left, and the second stops the run
`terminal (agent-timeout)`. Usage the agent does not report is recorded as `unknown`, never as 0.
The transcript stays in the run's state under the git directory.

The prompt is the same for every agent: the task, the gate commands and the pharn-guard check the
driver will run, written so the agent can run them too, the iteration with how many are left, and
the turn's time limit. It also says that a sandbox the agent runs them in may refuse what they
need and fail a command that passes in the driver's run: in the first two
[real runs](./measurements/real-run-2026-12-15.md#what-changed-in-the-loop-since-the-first-record) the agent's
sandbox failed the test command that the gate then passed. Only the driver's run decides. After a red gate it also holds what was red: each failed command with the end of its output, or the fix objects of
pharn-guard's report. So the gate commands, and what a red one prints, reach the agent and its provider:
do not write a secret in one, or let one print it. A run makes at most `--max-iter` agent turns,
3 by default.

When the task is too unclear to build, the build turn may change no file and make its whole final
message a JSON object of 1 to 5 questions
([`schema/pharn-loop-reply.v1.json`](./schema/pharn-loop-reply.v1.json)). The run then stops
`needs-person (task-unclear)` and `status` prints the questions. `pharn-loop answer <id> "<answers>"`
(or `--answer-file <file>`, or `-` for standard input) keeps the answers in the run's state, never
in a commit, and runs the build turn again with them. A run takes one round of questions, and an
agent started with `--agent-command` cannot ask: its output is not read, so its prompt does not say
how. `answer` runs the rest of the run, as `run` does: start it in the background.

A step that changes how the gate runs stops the run before any later command reads the change: a
package script a gate command or the setup command runs, a script one of those calls by name, a
`package.json` key of a test, coverage, lint or format tool, or a gate file, a default list of test
runners', build tools', linters' and type checkers' settings and ignore files plus the patterns of
`gateFiles` (`--gate-file`) and the files the setup command reaches (those its text, its scripts and
the package managers' settings name, to any depth), in the repository or a checked-out submodule,
the install scripts and `bin` of every `package.json` when the setup command installs, and from the run's first agent turn
on also one git ignores, one of the repository's hooks, a setting in its `.git/config`, a replace ref, a file of the commit named in `.git/info/exclude`, or a ref that then hides the run's change from a gate command that compares with it. An agent turn, or the setup command or a gate command after one, that does
stops the run `needs-person (gate-command-changed)`; the setup command or an entry command before any
turn, which run on the base, stop it `blocked-at-entry (gate-changed-at-entry)`. The stop names what changed. The setup command may write hooks and git settings, as an install of husky does, when it writes the same ones each time; a turn that
installs a hook tool for the first time stops the run, and the next run starts once you undo it or say with
`pharn-loop git-settings accept` that it is yours. After such a run, or one that was killed, any change there since it recorded them needs the same. A hook or a new `.gitignore` that a build turn writes where git ignores it in the run's
worktree stops nothing, since the next round removes it. A file
nothing lists is not compared: [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) has the list
and what is left out.

Each gate round after an agent turn starts from that turn's commit alone: every other file is removed
from the run's worktree, those git ignores included, and the setup command (`--setup`) runs again
first. A package the agent installed and did not record, or a module it wrote where git ignores it,
is gone, so the round is red, as a new clone would be; [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today)
says what this does not cover. So `--setup` must be a command that can run
again: `createdb app || true`, not `createdb app`. What it leaves running, a daemon it starts on purpose too, is
ended once it exits, or stops the run and is named, so start a service the gate needs, such as a database, before the run,
and turn a build tool's daemon off, as with `gradlew --no-daemon` or `NX_DAEMON=false`
([which ones](./docs/LIMITS.md#the-driver-today)).

A gate command judges the files the agent's turn committed, which a green run delivers. One that
changes or writes a file git does not ignore, even when it puts the bytes back before it exits, such
as a code generator, a formatter that writes or a test that rewrites the code under test, that moves
a directory of such files away and back, or that leaves HEAD moved when it exits, stops the run
`needs-person (gate-changed-files)` right after it, whatever its exit code, and on the base
`blocked-at-entry (gate-changed-files-at-entry)`. The stop names the command and the files, or the
commits HEAD moved between. Two stops come first: a command that could not start, with exit code 126
or 127 or no process at all, stops the run `terminal (gate-error)`, and one that changed the gate's
definition stops it as above. A command that moves HEAD and puts it back before it exits is not seen,
nor are the other gaps [`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) lists. Build outputs,
caches and the coverage and JUnit reports the gate writes must be ignored by git, and no commit may
hold them: a run from a commit where they are not is blocked at entry, or, for a JUnit report no
gate command writes there, stops for a person after an agent turn.

The check runs pharn-guard's test integrity in block mode: a run that deletes, skips or empties a
test, edits an expected value to match its change, adds an assertion that always passes, or
loosens the test runner, in the forms pharn-guard detects, does not end green. Some forms still
end green: pharn-guard 0.17.0 does not see an expected value replaced by the call under test
(`assert.strictEqual(sub(3, 2), sub(3, 2))`,
[CORE-1245](https://linear.app/pharn-dev/issue/CORE-1245)), and
[`docs/LIMITS.md`](./docs/LIMITS.md#the-driver-today) lists the known gaps, which the cheat fixture set
holds. The next fix turn gets the finding's fix object, as
pharn-guard wrote it, and a fix only a person can make (`request-review`, `split-pr`) stops the run
for one. A strict policy is on by default: a weakened matcher and a mocked module under test block
too. The summary says `test integrity: block` and whether the strict policy is on, and lists each
finding the last check only warned about, with its code, unless an agent turn ran after that
check.

| `--agent`                 | Started as                                                                          | Asks no question because                      |
| ------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| `claude-code`             | `claude -p --output-format stream-json --verbose --permission-mode dontAsk … [--model <m>] --settings …` | `dontAsk` denies anything that would ask      |
| `codex`                   | `codex -a never exec --json --sandbox workspace-write -c sandbox_workspace_write.writable_roots=[] --ignore-rules [--model <m>] --cd <worktree> -` | `-a never` returns a failed command to the model |
| `--agent-command "<cmd>"` | `sh -c "<cmd>"`, with `{prompt_file}` and `{cwd}` as the paths and `{model}` as the model, one word each, quoted or not | it is up to the command                       |

The flags were read from each agent's documentation on 2026-12-11 and checked against Claude Code
2.1.341 and codex-cli 0.170.0; `--model` was read on 2026-12-15 and checked against Claude Code
2.1.346 and codex-cli 0.170.0; Codex's `-c` and `--ignore-rules` were read on 2026-12-20 and checked against codex-cli
0.170.0. `--model <m>` (or `model` in the file) is passed only when it is given: without it the
agent picks its own model. A command template must hold `{model}` when a model is given, and must
not when none is. The file's `model` goes with the file's agent: it is not read when the command
line names the agent, and not used when the file's `agentCommand` has no `{model}`; `run` says so.

Supported, each after one real run that ended green
([record](./measurements/real-run-2026-12-20.md)): Claude Code 2.1.341 and Codex CLI 0.170.0. The
command template is not an agent and is not listed.

### What each agent can reach

**Run a real agent in a CI job, or in a container you trust to hold none of your credentials.**
Nothing below keeps an agent from reading your files or your credentials, and on your own machine a
run starts only once you accepted that ([Where a run executes](#where-a-run-executes)). Nor
does anything below limit the gate: the driver runs the gate commands, and with them the code the
agent wrote, as your user. The gate's sandbox only keeps a gate command from moving the work tree's
directories or mounting over them ([limits](./docs/LIMITS.md#the-driver-today)); it limits no read,
no other write and no network.

- **Claude Code.** It may read, edit and write files and run Bash; anything else that would ask is
  denied. Its file tools refuse to write outside the run's worktree. Every Bash command runs in
  Claude Code's sandbox (Seatbelt on macOS, bubblewrap and socat on Linux), which writes only to the
  worktree, a temporary directory and the repository's shared git directory, its hooks and config
  excepted. It reaches only the hosts that your user or managed settings list in
  `sandbox.network.allowedDomains`, none by default. A command may not retry outside the sandbox,
  but a command that matches an entry of `sandbox.excludedCommands` in your user or managed settings
  runs outside it, with no limit and no question. A repository's own settings can add neither. Where
  the sandbox cannot start, for example in a container without bubblewrap or user namespaces, the
  session fails instead of running unsandboxed. It starts no MCP server: not those of the
  repository's `.mcp.json`, which `claude -p` would otherwise start with no question and outside the
  sandbox, nor those of your settings, your plugins or your claude.ai connectors. Where your
  organization deploys a `managed-mcp.json`, that file decides which servers start: the adapter then
  leaves out the flag that keeps them all out, on which Claude Code would exit. To give the agent
  MCP servers, start Claude Code with `--agent-command`. It runs no hook: not those of the
  repository's `.claude/settings.json`, its skills and its subagents, which would run outside the
  sandbox, where a turn that edits a script such a hook runs would get your full access
  ([measured](./measurements/claude-code-hooks.md)), nor those of your own settings and your
  plugins. Your organization's hooks still run, those of plugins it force-enables included, and
  managed settings that hold `disableAllHooks: false` turn every hook back on. `CLAUDE.md` and
  skills load as usual. These limits need Claude Code 2.1.314 or later, the first version with the
  setting that keeps the file tools in the worktree: with them, 2.1.312 [let its Write tool create a
  file outside it](./measurements/claude-code-write-limit.md). Before the run's first step the
  adapter reads `claude --version`: an older Claude Code, or one whose version cannot be read, stops
  the run `blocked-at-entry (agent-unsupported)` before the setup command, the gate and any agent
  turn. `resume` and `answer` read it again before they go on, and refuse an older one, changing
  nothing: update Claude Code and run them again. What it does not limit: reads, the commands and
  hosts your user and managed settings let out of the sandbox, your organization's hooks, and two
  things a repository's committed `.claude/settings.json` or `.claude/settings.local.json` can hold,
  which `claude -p` uses even in a folder you never trusted: helper commands such as `apiKeyHelper`,
  and an `env` block ([limits](./docs/LIMITS.md#the-driver-today)). Read both before you run it on a
  repository whose settings have them. Its Read tool reads any file your user can, your credentials
  included. Only a sandboxed Bash command is kept from the common credential locations, such as
  `~/.ssh`, and it reads the rest of the machine.
- **Codex CLI.** Its `workspace-write` sandbox lets commands write in the worktree and in the
  temporary directories, such as `/tmp`, and keeps the network off, unless your
  `~/.codex/config.toml` or the one of a project you trust sets
  `sandbox_workspace_write.network_access`. The directories that
  `sandbox_workspace_write.writable_roots` names in either are not writable in a run: the adapter
  sets that list empty. It also loads no rules (`--ignore-rules`), yours included: a rule that allows
  a command would run it outside the sandbox. On Linux it needs bubblewrap or
  unprivileged user namespaces. What it does not limit: reads, the configuration, MCP servers
  and plugin hooks of your `~/.codex`, which `codex exec` loads, and, in a repository you marked
  trusted in Codex, the MCP servers of its `.codex/config.toml` and the hooks you trusted, which
  Codex runs outside its sandbox ([limits](./docs/LIMITS.md#the-driver-today)).
- **A command template.** The driver limits nothing: the command runs with your environment and
  can reach whatever your user can.

An agent does not need to commit: the driver commits every turn. A worktree's git directory lies
outside it, so Codex, which writes only in the worktree and the temporary directories, cannot
commit. Claude Code's sandbox lets a command write the shared git directory of a linked worktree, so
a Claude agent can commit, and can move any branch, yours included. The driver commits on the run's
branch, whatever new branch the agent switched to, and moves no other branch of your repository: where that would move another one too, it neither commits nor squashes, and says so. The squash holds
the commits an agent made and the driver's. The run's own state is in that git directory too, so pharn-loop keeps its digest, the
seal, in your account's home, where the sandbox does not let a command write: `resume`, `answer`,
`clean` and `status` refuse a state something else rewrote, and change nothing
([limits](./docs/LIMITS.md#the-driver-today)).

## Where a run executes

The gate reads the diff: the files the run's commits changed. It does not see anything else that
happens while the run goes on. The agent's code runs, in the agent's turns and in the gate commands,
and nothing watches what it does outside git:

- **Files outside the repository.** Code that writes to your home directory, your shell profile,
  another checkout or a system file leaves no trace in the diff.
- **The network.** Code that downloads, uploads or calls a service is not seen.
- **Secrets.** Code that reads a credential it can reach, an SSH key, a token in your environment or
  the agent's own key, and sends it out, is not seen.

So `run` fixes where it executes before it makes anything for the run, and prints it as
`where: local`, `ci` or `hosted`, with `unattended: yes` or `no`. `status` and the summary at the
end of the run print the same two lines.

- **`ci`**: a job on a GitHub-hosted runner, a virtual machine GitHub gives one job and then
  discards. The run starts with no flag. It is unattended: nobody is there to answer it.
- **`local`**: everywhere else, your machine, a self-hosted runner and a container you start
  included. The run executes as your user, with your files, your network and your credentials. It
  starts only once you accepted that: once for the repository with `pharn-loop host accept`, or for
  one run with `--accept-host-execution`. Without either, `run` exits 1 and makes nothing: no
  worktree, no branch, no setup command, no gate command, no agent session. `pharn-loop host revoke`
  takes the acceptance back, and `host status` shows it. Every line about the run says which of the
  two accepted it, and when the recorded one was given:
  `where: local (host execution accepted for this repository on 2026-12-20T16:01:02.345Z)`. The
  person who started it is there to answer it, so it is not unattended.
- **`hosted`**: a runner Pharn hosts. Only the hosted entry (PL16.1) will set it, and it does not
  exist yet.

How it knows: from two variables of the environment `run` was started with, as GitHub sets them in
every job, `GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`. Not from `CI`, which people
and tools set on their own machines, and not from any file of the repository: a run's agent starts
after the value is fixed, and `resume` and `answer` go on with the value the run's state recorded.
Whoever starts `run` can set those variables, and so can what they let set them, such as the `env`
of an agent's project settings when the skill starts the run: a repository you do not trust can
make your machine read as `ci`. The check binds an honest operator. It is not a sandbox
([`docs/LIMITS.md`](./docs/LIMITS.md#where-a-run-executes)).

An acceptance covers every later run of the repository, whatever its commits, gate commands and
agent are by then, until you take it back. No file of the repository accepts your machine by itself: there
is no key for it in the configuration file, and the skill `init` installs does not pass the flag. On
the first `/pharn-loop` the skill's agent asks you, and records your yes with `host accept`. The
record is in `~/.local/state/pharn-loop/host-execution/` of your account's home directory, whatever
`HOME` or `XDG_STATE_HOME` say. Another clone, a copy and the repository at a new path ask again; its
worktrees share one acceptance. What it cannot rule out is in
[`docs/LIMITS.md`](./docs/LIMITS.md#where-a-run-executes).

## Configuration

One file configures the loop: `.pharn/loop.json` at the root of your repository. A run reads it from
the commit it starts from, never from the work tree, so a run cannot change its own configuration,
and a file you have not committed is not read. It is checked against the schema
[`schema/pharn-loop.v1.json`](./schema/pharn-loop.v1.json): a key the schema does not have is an
error that names it, and the run does not start.

The file is optional. Every key but `strictTestIntegrity` is also an option of `pharn-loop run`,
named after it (`maxIter` is `--max-iter`, `allowedPaths` is `--allowed-path`), and an option on the
command line wins over the file. A list given on the command line replaces the file's list.
`pharn-loop run --help` lists the options. `strictTestIntegrity: false` turns the strict
test-integrity policy off. It lowers the gate, so only the file at the base commit sets it, and the
summary then says `strict policy off`.

The file holds no secret. Tokens and API keys come from the environment only.

A Node project, whose gate commands come from the scripts in `package.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json",
  "agent": "claude-code",
  "coverage": "coverage/lcov.info"
}
```

A Python project, which names its gate commands:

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

`gateFiles` adds the files your gate commands read or run to the default list of gate files: a run
that changes one stops for a person. `allowedPaths` and `protectedPaths` are accepted and not used
yet: they are planned, and a run that is given one says so. The schema's descriptions say what each
key does.

`run` prints where the configuration came from, `config: .pharn/loop.json at <base>` or
`config: none at <base>: the command line's options only`. When the run's commits change
`.pharn/loop.json` or pharn-guard's `.pharn/ci.yml`, the summary says so: the run was judged with the
base's copy.

## What you will need

- macOS or Linux. On Windows, WSL: the driver starts processes, stops a whole process group at a
  timeout and runs your gate commands, and those differ on native Windows. CI runs the tests on
  macOS and on Linux.
- Node 24.
- git 2.36.0 or later, outside the repository: a git in it is passed over, since an agent can write
  one there. `run` refuses an older git on your `PATH`, and `resume` and `answer`
  one the run started with, before they change anything; `clean` then uses the one on your `PATH`, unless
  that is older too ([why](./docs/LIMITS.md#platforms)).
- The gate's sandbox: on macOS `sandbox-exec`, which macOS ships; on Linux bubblewrap (`bwrap`) 0.8.0
  or later, outside the repository, and unprivileged user namespaces. On Ubuntu 26.04, which GitHub's `ubuntu-latest` runner is,
  `sudo apt-get install -y bubblewrap` is enough. On Ubuntu 24.04, load the AppArmor profile Ubuntu has
  for bubblewrap too:

  ```bash
  sudo apt-get install -y bubblewrap apparmor-profiles
  sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
  sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
  ```

  On a runner you throw away you can lift the restriction for every program instead
  (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). Ubuntu 22.04's bubblewrap, 0.6.1,
  is too old. On macOS and Linux a gate command cannot start a sandbox of its own: give headless Chrome
  `--no-sandbox` ([limits](./docs/LIMITS.md#the-driver-today)).

  `run` refuses to start where it cannot start the sandbox, inside an agent's own sandbox on macOS
  too. `"gateSandbox": false` in `.pharn/loop.json` turns it off: that is a person's decision, not an
  agent's ([what that costs](./docs/LIMITS.md#the-driver-today)).
- A coding agent with a headless mode. For `--agent claude-code`, Claude Code 2.1.314 or later.
  For `--agent codex`, codex-cli 0.122.0 or later, which pharn-loop does not check.
- A test command that writes a coverage report, and a JUnit report for test-first. git must ignore
  both.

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
