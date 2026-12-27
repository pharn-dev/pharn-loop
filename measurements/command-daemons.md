# What a project's commands start on purpose, and what the driver does with it

What a setup or gate command leaves running is ended, or stops the run
([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533), [`docs/LIMITS.md`](../docs/LIMITS.md#the-driver-today)). Should a
key of `.pharn/loop.json` let one stay ([CORE-1623](https://linear.app/pharn-dev/issue/CORE-1623))? This page measures who
would need it: which tools public projects start in the commands a run takes, and what the driver does with each way to
start one. Made with [`command-daemons.mjs`](./command-daemons.mjs) on 2026-12-27, on macOS 27.0.1 with Node 24.13.1. To
repeat it, with `gh` signed in for the first:

```bash
pnpm build
node measurements/command-daemons.mjs projects
node measurements/command-daemons.mjs starts
```

## What projects run

The most starred public repositories on GitHub that are not archived: 300 of TypeScript, 200 of JavaScript, 100 of Java and
100 of Kotlin. Only files of the root were read. Of the 500 of the first two, 438 have a `package.json`, and 386 a script that
`run` takes as a gate command when no `--gate` is given (`test:coverage` or `test`, `lint`, `typecheck`, `format:check`).
Each was read with the scripts it calls by name:

| In the commands `run` would take | Projects of 386 | Leaves a process, by the tool's documentation or source |
| --- | ---: | --- |
| `nx`, or `lerna run`, with an `nx.json` that leaves the daemon on | 9 (2.3%) | yes, unless `CI` is set or it is in Docker |
| `bazel` | 2 (0.5%) | yes, for 3 hours |
| `jest` | 36 (9.3%) | only where Watchman is installed and does not run yet |
| `turbo` | 49 (12.7%) | not since 2.8.11, before that yes |
| `docker compose up`, `pg_ctl`, `redis-server`, `mongod`, or a server in the background | 0 | |

In a setup-like script (`setup`, `prepare`, `postinstall`, `bootstrap` and the like) one project runs `docker compose up`, whose
containers are no process of the step's, and none starts a database or Redis itself. Of the 200 Java and Kotlin projects 112
have `gradlew` (31 and 81), and none turns Gradle's daemon off in the `gradle.properties` of the root. That daemon is on by
default and stays for 3 hours.

So what stays behind is a build tool's cache, which nobody needs to survive and which each tool can turn off. No project in
the sample starts a service that a later command would need.

The limits of this: popular repositories are not typical ones, a CONTRIBUTING file or a CI workflow can say to start a
service that no script does, and a person's own `--setup` is seen nowhere. The ranking moves from day to day, and a count
with it by one or two.

## What the driver does with each

`runStep`, with the minute that a process gets to end by itself cut to 3 s, and stand-ins that start a `sleep` as the
tool's source does. No build tool was installed or run for this. git's daemon is the real one.

| Started | As | On macOS |
| --- | --- | --- |
| by fork and setsid, no descriptor closed | `pg_ctl start`, `redis-server --daemonize yes` | ended in 0.4 s, and the result counts |
| by node, `detached: true`, whose client goes on for 3 s | Nx | not told from a person's process: the result does not count, and the run stops |
| by node, `detached: true`, whose client ends at once | | the same |
| by git, `core.fsmonitor=true` | itself | killed with the step's process group, and the result counts |

By reasoning alone: Java closes what its child should not get, so a Gradle daemon is like Nx's on macOS. On Linux the mark
survives all of that, so each is ended and the run goes on; the tests hold that there for a process that node starts
(`test/fixtures/step-left-running.test.ts`), not for these tools.

## Why no key lets one stay

An allowed process can be told by its command, its id and its start. What it runs cannot. A Gradle or Nx daemon runs the
build scripts and plugins of the turn inside itself, a database runs the turn's SQL (`COPY ... TO PROGRAM`), and Redis writes
a file where `CONFIG SET dir` says. So a turn's code could wait in the allowed process and write the code under test
while the gate runs, which is what CORE-1533 closed. This is by reasoning, and was not played.
