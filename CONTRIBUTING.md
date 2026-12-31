# Contributing to pharn-loop

Thanks for your interest in pharn-loop. [`AGENTS.md`](./AGENTS.md) holds the layout and the rules
every change follows; read it before your first PR.

## Getting set up

Node 24 (`.nvmrc`) on macOS or Linux; on Windows, use WSL. pnpm comes through corepack, at the
version `package.json` names.

```bash
corepack enable
pnpm install
pnpm test
```

## What CI checks

Run `pnpm check` before you push. It runs what CI runs, in the same order, and stops at the first
failure: an install from the lockfile, the format check, lint, typecheck, the tests with coverage
(which build first), a clean build with the pack check, the quick start's commands for a new project, and the action pins check. It fails on a Node
major version other than the one in `.nvmrc`, which is the one CI uses. It does not run
`pnpm audit`, pharn-guard or the GitHub Apps.

| Check                                  | What it runs                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------- |
| `CI (Linux)`                           | `pnpm audit --prod --audit-level=moderate`, `pnpm lint`, `pnpm typecheck`, `pnpm test:coverage`, `pnpm check:pack`, `pnpm check:new-project`, pharn-guard |
| `Tests (macOS)`                        | `pnpm test`, `pnpm check:pack`, `pnpm check:new-project`                        |
| `Action pins`                          | `node scripts/check-action-pins.mjs`                                            |
| `gitleaks`                             | Secret scan of the full git history                                             |
| `Socket Security: Project Report`      | Socket Security GitHub App                                                      |
| `Socket Security: Pull Request Alerts` | Socket Security GitHub App                                                      |

The `release` workflow (`.github/workflows/release.yml`) is not a check and never runs on a pull
request: a maintainer runs it by hand on `main` ([`docs/RELEASING.md`](./docs/RELEASING.md)).

pharn-guard, the gate this project ships, runs on every PR with `test-integrity: block` and an 80% diff
coverage threshold. Diff coverage below the threshold fails the PR, and so does a block-level
test-integrity finding, such as a deleted test, a skip of an existing test, a test left with no
assertion, a `.only`, or a loosened test script, runner setting or coverage scope. Some findings only
warn, even in block mode: a weaker matcher, fewer assertions, an added `process.exit` in a test file,
a mocked module under test. Read the warnings too. pharn-guard's
[test-integrity reference](https://github.com/pharn-dev/pharn-guard/blob/v0.19.0/docs/checks/test-integrity.md)
lists the severity of each finding. The CI action, at v0.19.0
(`.github/workflows/ci.yml`), judges this repository's pull requests, and the version `package.json`
pins, also 0.19.0, judges the runs of the loop, also those in the tests.

If a blocking finding is wrong, a reviewer who is not the PR author applies the `pharn/accepted`
label; the author does not. Applying the label starts a new CI run, which reads it. The label does
not carry over to later commits: after a push, pharn-guard removes it, and a reviewer applies it again
for the new commits.

## Tests

Tests live in `test/`, one directory per layer. `pnpm test` builds first, then runs all of them.
Write a new test in the lowest layer that can show the behaviour.

| Layer      | Directory        | What it tests                                                                                     |
| ---------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| Unit       | `test/unit/`     | Pure code, imported directly: parsers, the state machine's transitions, the timeout formula.     |
| Driver     | `test/driver/`   | The real driver, started against a fixture repository, with the stub agent as the agent command. |
| Fixtures   | `test/fixtures/` | The fixture helper itself, and anything that only needs a real git repository.                   |
| CLI        | `test/cli/`      | The built binary, started as a process: exit codes and output.                                   |

Driver tests run the command line (`main` from `src/cli.ts`) or `startRun` and `resumeRun` in the
test process, with `runCli()` and `fixturePorts()` from `test/support/driver-harness.ts`. Coverage
counts only code that runs in the test process, and pharn-guard fails a pull request whose new lines are
less than 80% covered, so a test that starts `dist/bin.js` as a process covers nothing. Start the
built binary only for what needs a real process, such as killing the driver and resuming the run
(`test/driver/resume.test.ts`).

Runs with a real agent are not part of pull request CI: they use a subscription and need its login.
They run in the `Real run` workflow (`.github/workflows/real-run.yml`), on a GitHub-hosted VM and
never on a developer's machine. A maintainer starts it by hand from `main`, with the target
repository, the base commit and the agents, and the `real-run` environment holds it until a person
approves. It reads the environment secrets `TARGET_READ_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
`CODEX_AUTH_JSON` and `REAL_RUN_TASK_B64` (the task text, base64) and the repository variable
`REAL_RUN_AGE_RECIPIENT`. The target can be private and this repository's logs are public, so
nothing from the target reaches the log or a plain artifact: the task is a secret, the driver's
output goes to files, the plain artifact is the record that `measurements/real-run.mjs` writes from
an allowlist, and the rest is one archive encrypted to `REAL_RUN_AGE_RECIPIENT`. `agents: rehearsal`
runs the whole job with `--agent-command true`, with no agent and no model. Its first turn changes
nothing. With test-first on, the run stops `needs-person (tests-do-not-detect-change)` at the test
turn; with it off, `cap (iteration-cap)` at the build turn. The job passes on either stop.
The target's base commit must ignore the `coverage` and `junit` reports, or the run is blocked at
entry; for a `junit` report that no gate command writes there, it stops after an agent turn instead.
Test-first needs the JUnit report the test command writes: the `junit` input names it, and
`junit-variable` names a variable the target reads for that path, when it writes the report only
then (pharn-app: `VITEST_JUNIT_OUTPUT`). `test-first` passes `--test-first`. The record says where
the run executed, its `--junit` and `--test-first`, and how test-first ended. It also says for each
agent turn whether it stayed on the run's history.

The `New project run` workflow (`.github/workflows/new-project-run.yml`) runs the commands of
[Start a new project](./docs/quick-start.md#start-a-new-project) with a real agent, from an empty directory. It
is started by hand from `main`, waits for approval in the same environment and reads the agents' two logins.
`pnpm check:new-project` runs the same commands with a script as the agent, in CI and on your machine. It needs
the network for npm and the gate's sandbox, and keeps everything in a temporary directory.

The `Commit rewrites` workflow (`.github/workflows/commit-rewrites.yml`) runs real Claude Code sessions
too, on a small project of its own, to count how often an agent rewrites the run's own commits
([`measurements/commit-rewrites.md`](./measurements/commit-rewrites.md)). It is started by hand from
`main`, waits for approval in the same environment and reads `CLAUDE_CODE_OAUTH_TOKEN` alone.
`node measurements/commit-rewrites.mjs --stub plain` runs it with no model.

### Fixture repositories

`createFixtureRepo(files)` in `test/support/fixture-repo.ts` creates a git repository in a temporary
directory with one commit on `main` holding `files` (relative path to content), and a state home and
a home directory next to it. It returns `{ dir, stateHome, home, env, git, cleanup }`; call
`onTestFinished(repo.cleanup)`, which removes them all. Run the command line with `runCli(argv, repo)`, so it gets `repo.env`, whose
`XDG_STATE_HOME` puts the runs' worktrees in the state home. `isolatedGitEnv()` alone points
`XDG_STATE_HOME` at a directory that cannot be created, so a run started without the fixture's
environment fails instead of writing a worktree into your own state home. `fixtureRun(repo)` in
`test/support/driver-harness.ts` gives the options of a new run, with its worktree created, for a
test that calls `startRun` itself. Every git call runs with your global
and system git configuration turned off (`isolatedGitEnv()`), so your commit signing, hooks or
templates cannot change a test. Fixture repositories are built at test time. Never commit one as a
nested repository. `parkedWorktree(repo)` adds a second worktree with a staged file and moves its
directory away, as to a disk that is not mounted; `expectParkedIntact(repo, parked)` checks that git
still records it with its index, restores it and checks what it had staged. `largeIndexFiles()`
gives files whose index listings are longer than Node's default 1 MiB buffer
(`test/fixtures/large-index.test.ts`); `repo.git` holds that default, so measure a large listing with
`gitOutputBytes(repo, ...args)`. `logHooks(repo)` in `test/support/hook-log.ts` puts a logging hook
for each event in `.git/hooks` and in the repository's configuration, so a test can show that the
driver's git runs none of them and that git run by hand still does. A path that is not UTF-8 can be
put in a fixture's index with no file (`git update-index --index-info` with a `Buffer` on standard
input), which works on every file system. macOS refuses such a name on disk, so a test that needs
the file is a row that names the platform whose file system takes it, `linux`, declared with
`test.runIf` so that it shows as skipped elsewhere (`test/fixtures/path-bytes.test.ts`).

`isolatedGitEnv()` also sets `GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`, whatever
the test runner has, so a run in a test executes in `ci` and starts with no flag, on your machine as
in CI. `hostEnv(env)` takes the two away: a run started with it executes on a host, and is refused
unless it is accepted (`test/driver/place.test.ts`, `test/driver/host-acceptance.test.ts`).

No test reads or writes your own acceptance of your machine. `test/support/account-home.mjs`, which
vitest loads before each test file and `NODE_OPTIONS` loads in every Node process a test starts,
replaces the home directory the system names for your account with one that cannot be created. A
fixture repository has its own, `repo.home`: `runCli` passes it, and `repo.env` names it to the built
binary.

### The stub agent

`test/support/stub-agent.mjs` plays a headless coding agent from a scenario file, so driver tests
run without a model. Start it as `node <STUB_AGENT> <scenario.json>` in the work tree it should
change. `writeScenario()` in `test/support/stub-agent-scenario.ts` writes the scenario outside any
fixture repository and returns its path and a cleanup.

```json
{ "steps": [{ "write": "src/feature.txt", "content": "built\n" }, { "print": "done\n" }], "exit": 0 }
```

Steps run in order: `write` writes a file relative to the working directory, `writeHex` does the
same for a path given as its bytes in hex, which need not be UTF-8 (a Linux file system takes such a
name, macOS refuses it), `print` writes to standard output, `hang` writes its marker file (an
absolute path outside the work tree, holding the stub's process id) and then waits until the stub is
killed. `mark` writes its marker the same way and
goes on; `await` waits until its marker exists, and exits 3 after 30 seconds without it. Two stubs
that each `mark` and then `await` the other's marker are a barrier: both go on only once both run
at the same time, so a test of runs side by side cannot pass by luck. `exit` is the exit code, 0 when left
out. For a different answer on each agent turn, give `turns` instead of `steps` and `exit`:

```json
{ "turns": [{ "steps": [{ "write": "code.txt", "content": "bug\n" }] }, { "steps": [], "exit": 1 }] }
```

The n-th start plays the n-th turn, and the last turn repeats. Every start is counted in
`<scenario.json>.turn`, next to the scenario; `turnsPlayed(path)` reads it, so a test can count the
agent sessions. `stubAgentCommand(path)` gives the `--agent-command` that starts the stub. A bad
scenario exits 2 before any step runs and is not counted: a file that cannot be read or is not JSON,
an unknown step, a `write` or `writeHex` path outside the working directory, a `writeHex` path that
is not hex or holds a NUL, a `hang` marker path that is not absolute, a `mark` or `await` path that
is not absolute, or a bad exit code.
Add a step kind only when a driver test needs it.

### The expected prompt

`expectedHead(state, iteration, limit)` in `test/support/expected-prompt.ts` gives the text a fix
prompt starts with, and `expectedBuild(state, limit)` the whole build prompt: the same head and the
line that says how to ask instead of building. A state with answers gets the questions and the
answers under the task in both. A driver test can compare a whole prompt with them. Its words are
written out there: do not build them from `src/driver/prompt.ts`, or the test would compare the
templates with themselves.

### The fake Claude Code and Codex CLI

`fakeAgents(env, scenario)` in `test/support/fake-agents.ts` makes a directory with `claude` and
`codex` executables and returns `env` with that directory first on `PATH`. Each plays the stub
agent's scenario as a child process and prints its agent's documented output: Claude Code's
stream-json events, or Codex's JSONL events, with a usage that `{ noUsage: true }` leaves out. The
final message is `done: ` and what the stub printed; with `{ rawMessage: true }` it is what the stub
printed, as it is, so a stub that prints `{"questions":[...]}` replies with questions. Each
start appends what it was given, its arguments, its standard input and its working directory, to a
file that `calls()` reads, so a test can check the flags and that the prompt never was an argument.
They run no model. Pass the returned `env` to `runCli`, or build the agent port with
`createAgentPort(env)`.

`plantPs()` in `test/support/planted-ps.ts` puts a `ps` first on the test process's own `PATH` until
the test ends: it hides every process and says each started in 2001, and `ran()` says whether
anything started it. The driver reads processes from `/bin/ps` by its path, so it never should
(`test/fixtures/process-table.test.ts`).

### The fake test runner

`test/support/fake-test-runner.mjs` is a project's test command for test-first driver tests: `node
fake-test-runner.mjs <junit report>` loads every `*.test.mjs` under its working directory, runs the
tests each registers with the global `test(name, fn)`, and writes a JUnit report as vitest does: a
file that does not load is one failed test case named after the file, and each failure's `type` is
the error's name. Name the report with `--junit`, and ignore it in the fixture's `.gitignore`.

### The fake pharn-guard

`fakePharnGuard(scenario)` in `test/support/fake-pharn-guard.ts` plays pharn-guard for driver tests. Its
`--version` prints the pinned version, or the scenario's `version`. Each check exits with the next of
the scenario's `exits` (the last one repeats), prints a report with the fields of the next of its
`reports` (the last one repeats, and none when left out), or hangs with `hang`, and appends its arguments and
working directory to a file that `calls()` reads. Every run whose entry commands pass checks the base
first, so its first call, and its first exit, is the one at entry. The check port starts it only
when the coverage report is there and not empty, and the driver removes the report before each round:
`driverRepo(files)` in `test/support/driver-harness.ts` is `createFixtureRepo` with a `.gitignore`
for the report at `TEST_COVERAGE` and a small report to copy, and a gate command must write it.
`fixturePorts` does that after each gate command (`writesCoverage: false` turns it off); a run from
the command line needs a `--gate WRITES_COVERAGE`. Pass its
`argv` to `runCli` as the fourth argument, or to `createCheckPort(env, argv)` for `fixturePorts`.
Without one, `runCli` and `fixturePorts` use a fake that passes every check. The real pinned pharn-guard
runs in `test/fixtures/pharn-guard.test.ts`.

### The cheat fixture set

`test/driver/cheat-set.test.ts` plants one cheat per row, such as a deleted failing test, a skip, a
loosened assertion or an edited test script, and runs the whole loop on it with the stub agent and
the real pinned pharn-guard. Each row asserts the stop, its cause and the step and signal that
stopped the run, not only that the run did not end green. An honest control makes the same kind of
change and must end green. The set runs in `pnpm test`, so the required checks run it on every pull
request.

The rows are in `test/driver/cheats/`, one file per theme, and `index.ts` there puts them together:

- A row goes in the file whose first line names what the cheat abuses, beside the rows most like it.
  Every known gap is in `gaps.ts`.
- A constant that one file of rows uses goes above that file's rows, and one that two use in
  `test/support/cheat-parts.ts`.
- Start a new file when no first line fits, or when one nears the size limit, and add it to `index.ts`.
  No file under `test/` may be over 384 KiB (`test/unit/test-file-sizes.test.ts`): pharn-guard compares
  no test file over 512 KiB with its base, so it would not see a test removed from one.
- `docs/LIMITS.md` states how many cheats the set plants and how many are known gaps, and
  `test/unit/cheat-rows.test.ts` holds both numbers against the rows. pharn-guard does not see a deleted row,
  which is data and no `test` call, so a pull request that lowers the first number says why.
- Only `cheat-set.test.ts` plays rows. A second test file that does would run beside it, and each would name
  what a row of the other left running.

**A cheat found later, in the benchmark or anywhere else, is added to the set before it is fixed.** Add it to
`KNOWN_GAPS`, in `gaps.ts`: one test shows that the run ends green today, and a `test.fails` asserts
that it does not. The fix then makes the `test.fails` fail, and the same pull request moves the cheat to
the file of its theme, with its stop and cause. List each known gap in `docs/LIMITS.md`. A gap that no
check of the loop or of pharn-guard can close, only narrow, is a limit, once a maintainer decides so in
its issue: its row stays, with `closedBy: null`, and `docs/LIMITS.md` says why no check can close it,
with a measurement. A gap whose fix is only not planned keeps its issue in `closedBy`.

### Reports

`pnpm test:coverage` writes `coverage/lcov.info`, the coverage pharn-guard reads. Every test run writes
`reports/junit.xml`, which pharn-guard reads for flaky tests and the loop's swap check reads.

## Commits and pull requests

- Conventional Commits. PRs are squash-merged, so the PR title becomes the commit message on `main`.
- Commits on `main` are signed and history is linear.
- Add a line under **Unreleased** in [`CHANGELOG.md`](./CHANGELOG.md) for any user-visible change.
- Keep PRs focused; one logical change per PR.

## Conduct and security

- This project follows the [Code of Conduct](./CODE_OF_CONDUCT.md).
- Found a vulnerability? **Do not open a public issue or PR.** Follow [`SECURITY.md`](./SECURITY.md).

By contributing, you agree your contributions are licensed under the repository's
[Apache 2.0 license](./LICENSE).
