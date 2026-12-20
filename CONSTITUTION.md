# pharn-loop: Constitution

The rules this project does not trade away. A change that breaks one of them is rejected, whatever
it fixes.

> **Status:** the loop is built in part: [`FEATURES.md`](./FEATURES.md) says what is built and what
> is planned. These rules bind the design and every change that builds it. They are not a list of
> what works today.

## What the product promises

1. **Nothing but the change.** A run commits no process file to the user's repository: no spec, no
   plan, no record of the run. Its state lives under the git directory. What `pharn-loop init`
   installs is setup, not a record: the configuration, a pinned version, a thin command for the
   agent and, if asked, workflow templates.
2. **Heavy steps only when they are needed.** A review session or an extra check runs when a signal
   from the diff asks for it, never by default. One exception: the test turn (test-first) is on by
   default where the project can run tests. It was added by an owner decision, before any
   measurement. It stays on by default only if the benchmark shows that it changes the result.
3. **Any coding agent.** The process lives in the driver. An agent is a command the driver starts.

## How it is built

4. **Structure lives in code.** The driver is a state machine. It branches on exit codes, on fields
   validated against a schema and on git facts. It never asks a model what to do next, and it never
   reads free text to decide.
5. **The prompt fits on one screen.** It states the goal, the acceptance criteria and the real
   limits. It prescribes no steps. A test holds the byte budget. The same holds for the command
   `init` installs: it starts the driver and reads its status, and it carries no step of the process.
6. **A step is added only after a measurement** shows the failure it prevents.
7. **Green means the gate said so.** The gate is deterministic: the project's own commands, then
   pharn-guard. No model judges whether a test was weakened. The gate's configuration is read from
   the base commit, so a run cannot edit its own judge.
8. **Text from outside is data.** Task text, issues, reports, gate output and agent messages are
   passed on or shown. The driver follows none of it.

## What it says about itself

9. **No claim without a record.** A number in the README links to a committed measurement. An agent
   is listed as supported only after a real run.
10. **What is not covered is written down**, in [`docs/LIMITS.md`](./docs/LIMITS.md) and
    [`docs/THREAT-MODEL.md`](./docs/THREAT-MODEL.md).
