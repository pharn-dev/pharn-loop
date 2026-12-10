# pharn-loop: Limits

> **Status:** design. The loop is not built yet, so nothing below is enforced today. Each guarantee
> gets the name of its check and of the fixture that proves it when that check ships.

## What a green run is meant to guarantee

- The project's own gate commands passed on the run's commits.
- pharn-gate (today published as `pharn-ci`) passed on the diff against the base commit: the share
  of new lines run by tests is at or above the threshold the project set, and no test was deleted,
  skipped or loosened to get there.
- The gate was configured by the base commit, not by the run.
- The gate commands are the ones the base commit defined.
- The run's tests are not known to miss the change. If the tests the run added or changed ran on
  the base code and all passed there, the run is not green.
- The branch holds the code change and no file of the loop.

## What a green run does not guarantee

- **The change is what was meant.** A change can pass every check and miss the intent of the task.
- **The tests assert the right thing.** A test that fails on the old code and passes on the new one
  proves a difference, not correctness.
- **A new test was shown to fail on the old code.** A run can be green without that proof: when it
  changed no test, or when its new tests cannot load on the base code, which is normal for
  brand-new code. The summary then says the proof is missing.
- **Nothing happened outside git.** The gate commands run code the agent just wrote. The gate reads
  the diff. It does not see files written elsewhere, network calls or what was read from the
  environment.
- **Secrets stayed secret.** A credential that the run can read, the agent's own key included, can
  be read by code the gate runs. A sandbox limits this. It does not remove it.
- **The agent ignored hostile text.** The driver follows no text it reads. It cannot stop an agent
  from following text in a task, an issue or a file.
- **A fix is fixed in production.** A fix run proves a failing test and a green gate.

## Where a run may execute

An unattended run belongs in a container or a CI job. On a developer's host it needs an explicit
flag, and the summary records it.

## Platforms

macOS and Linux. On Windows, through WSL.
