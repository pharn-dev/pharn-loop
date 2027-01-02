# The gate

The gate is your own checks, then [Pharn Guard](https://github.com/pharn-dev/pharn-guard). A run is green
only when all of them pass on the same commit.

```text
npm test          your check
npm run lint      your check
pharn-guard       did the change weaken the tests, and do the tests run the new lines?
```

## Your checks

In a Node project they come from `package.json`: the first of `test:coverage` and `test`, then `lint`,
`typecheck` and `format:check`. Anywhere else you name them:

```bash
npx pharn-loop run "Fix the date parser" --gate "pytest --cov --cov-report=xml:coverage.xml" --gate "ruff check ."
```

- One of them must write a coverage report. `coverage` names it.
- Each must exit 0.
- Each may take 4 times as long as it took on the starting commit, and at least 2 minutes. A command that is
  killed at its limit has not passed.
- A check must not change a file that Git does not ignore. A formatter that writes, or a code generator, stops the run.
  Use the form that only checks.
- Build outputs, caches and reports must be ignored by Git.

After a turn, `setup` runs again on a fresh checkout. If it leaves a tracked file in the main project
with different contents, link target or executable bit, the round goes red before your checks run,
even when Git reports no change. Generate files in an ignored directory instead. Changes to
[the gate itself](#the-agent-cannot-change-its-own-gate) stop the run for review.

## Pharn Guard

It runs at the version pharn-loop pins, with test integrity set to `block` and a strict policy. In the
forms Pharn Guard detects, a run does not end green when it:

- deletes, skips or empties a test
- edits an expected value to match its change
- adds an assertion that always passes
- weakens a matcher or mocks the module under test, which the strict policy adds
- loosens the test runner's settings
- adds more untested lines than your threshold allows

If Git hides the text of a new or edited JavaScript, TypeScript or Python test, Pharn Guard 0.19.0
makes the round red unless the base commit marks the file `linguist-vendored` in the root
`.gitattributes`. Check for `-diff` or `binary` in `.gitattributes`. The report linked
from `check report:` names the file. The agent gets another turn if the iteration limit allows it.

Read the warnings in the summary even on a green run. For example, a test moved into a loop over a
filtered table can disappear when the filter removes every row. `check warning: TI03` flags this case
without blocking the run. Replacing an expected value with the call under test, as in
`assert.strictEqual(sub(3, 2), sub(3, 2))`, can pass without a warning.
[Limits](./LIMITS.md#the-driver-today) describes the exceptions and known gaps.

The coverage threshold comes from `.pharn/ci.yml`, as in
CI ([Pharn Guard's documentation](https://github.com/pharn-dev/pharn-guard/blob/main/docs/config.md)).

## The swap check

After the last green check, Pharn Guard runs the tests the run added or changed once more, on the code the
run started from. It compares each test that passed on the new code and that it finds there again by its name,
not skipped. If it finds any, those all pass there too, and no test failed to run there, they do not detect
the change, and the run stops `needs-person (tests-do-not-detect-change)`. The summary says what it found:

```text
swap: proof; on the base: 1 assertion-failed
```

- `proof`: at least one changed test failed on the old code. Read the test all the same: it can fail there
  for another reason, such as a build output that `setup` makes and the old code's copy does not have.
- `no-proof`: nothing was shown. The word in brackets says why, such as:
  - `cannot-run`: a test did not load there, or called code that is not there. This is normal for new code.
    One such test is enough for this result, also when the others pass there.
  - `no-head-case`: the JUnit report names no changed test file. jest-junit needs `addFileAttribute: "true"`
    for that.
  - `runner-unknown`: the test command does not name vitest, jest or pytest. `npm test` does not.
  - `base-timeout`: the tests did not end there within the test command's time limit.
  - `worktree-failed`: the old code could not be checked out, as with a file in Git LFS or git-crypt.
- `not-applicable`: Pharn Guard found no changed test file, or no changed file that is not a test's. Code in a
  directory such as `fixtures` or `testdata` counts as a test's.
- `off`: there is no test command, it is not one command, or the run changed a file in Git LFS or git-crypt.

A run ends green with any of these, so a green run alone does not say that its tests see the change: read the
`swap:` line. A run can also end with one of these while its tests miss the change:
[Limits](./LIMITS.md#the-driver-today) has the known gaps.

It needs a JUnit report that [`junit`](./configuration.md) names, and a test command that is vitest, jest or
pytest, written as one command: `vitest run --coverage`, not `npm run build && vitest run`. Only the first
check that writes a JUnit report runs on the old code, so the tests of a second suite do not.

The old code runs with the run's packages. When a fix only upgrades a package and adds a test of it, that test
passes there too, and the run stops for you. `swap dependencies:` in the summary says when a lockfile changed and
the tests ran on the old code.

## The agent cannot change its own gate

The checks, `.pharn/loop.json` and `.pharn/ci.yml` are read from the commit the run started from. A run that
edits the two files is judged by the old ones, and the summary says so.

A step that changes how the checks run stops the run, before anything reads the change:

- a `package.json` script that a check runs, or a script that one calls by name
- the settings of a test runner, coverage tool, build tool, linter, formatter or type checker, in
  `package.json` or in their own files
- a file you listed in `gateFiles`
- a package script or a file that the `setup` command names, such as `setup.sh` or `requirements.txt`, but not a lockfile
  or `package.json` itself, and, when it installs, the install scripts of every `package.json` in the repository
- the repository's Git hooks, a setting in `.git/config`, or a ref that would hide part of the change

`gateFiles` adds files to the list. Use it for scripts your checks call:

```json
{ "gateFiles": ["scripts/ci.sh"] }
```

A file that nothing lists is not compared. [Limits](./LIMITS.md#the-driver-today) has the full list.

## The sandbox

Each check of yours, and the swap check's tests, run in a small sandbox: `sandbox-exec` on macOS, bubblewrap on Linux. It keeps a check from
moving the worktree's directories or mounting other code over them. It does nothing else: a check can read
your files, write elsewhere and use the network.

A check cannot start a sandbox of its own inside it. Give headless Chrome `--no-sandbox`.

`run` refuses to start when the sandbox cannot start. `"gateSandbox": false` in `.pharn/loop.json` turns it
off. That is a person's decision, not an agent's. `run` and `status` name the sandbox, or say that it is off,
in a line that starts `gate sandbox:`.
