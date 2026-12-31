# What an agent turn leaves running, and what the look for it costs

Once a step has ended, the driver looks at every process of the machine, ends what is shown to be the step's, and stops
the run on what it cannot tell from a person's process ([CORE-1533](https://linear.app/pharn-dev/issue/CORE-1533)). That
rule would stop every run of an agent that leaves a process of its own behind. So the two agents were measured first.
Measured on 2026-12-24 on a laptop with 8 GB, macOS 27.0 and Node 24.13.1. To repeat it, after `pnpm build`:

```bash
node measurements/left-running.mjs claude-code
node measurements/left-running.mjs codex
node measurements/left-running.mjs cost 31
```

## What the agents leave

The real CLIs, Claude Code 2.1.346 and Codex 0.170.0, started by the agent port with the adapters' own arguments. A server
on 127.0.0.1 plays the model, so no account and no network is used: it has the agent run one shell command and then ends
the turn. The answer was the same for both.

| The turn | Left once the turn ended | The turn's result |
| --- | --- | --- |
| answers, and runs nothing | nothing | counts |
| writes a file | nothing | counts |
| leaves a job in the background of its shell (`nohup sleep 300 &`) | nothing: the agent ends it | counts |
| starts a process in a session of its own from node | that process | the run stops and names it, and a resume goes on from the turn once it has ended |

So an ordinary turn stops no run, and the last row is what the rule is for. On Linux that process has the step's limit on
file locks and is ended (`test/fixtures/step-left-running.test.ts`), so the result counts there.

Not measured: a real model, an MCP server, a hook or a plugin, a long session, the two agents on Linux, and any agent
behind a command template.

## How long a process gets to end by itself

git starts `git gc` in the background after a commit that leaves many loose objects. One such, `git gc --auto` in a
repository of 8,000 loose objects and 220 MB, half of it random, took 25 s at a load of 10 with git 2.54.0. So what is not
told gets a minute, and not the 15 s it had at first.

## What the look costs a step

A step that runs `true`, 31 times without the look and 31 with it, in turn, three times over, with other work on the
machine (a load of 19 to 45) and about 700 processes. The middle one, the fastest and the slowest:

| | Without | With | More |
| --- | ---: | ---: | ---: |
| 1 | 10 ms (6–16) | 52 ms (42–69) | 42 ms |
| 2 | 7 ms (6–13) | 42 ms (34–212) | 35 ms |
| 3 | 9 ms (6–14) | 44 ms (35–72) | 35 ms |

Most of it is one `ps` of all processes, 22 ms by itself. The first step of a driver took 103 to 120 ms, since it also
starts the process that shows the driver's mark. A step that leaves something takes longer: about 0.1 s when it ends at
once, and a minute when it is not told and stays. Not measured on Linux, where the driver reads `/proc` and starts no `ps`.

## In a sandbox on macOS

What each way to read the processes gives inside another sandbox, by its Seatbelt profile
([CORE-1617](https://linear.app/pharn-dev/issue/CORE-1617)). Measured by hand on 2026-12-27, on macOS 27.0.1 with Node
24.13.1 and codex-cli 0.180.0. The driver uses `ps`, or `lsof` where `ps` does not start. "Hides" is
`(version 1)(allow default)(deny process-info*)(allow process-info* (target same-sandbox))`.

| Profile | `ps` | `lsof -u` | `pgrep` | A process can be made nicer | `run` |
| --- | --- | --- | --- | --- | --- |
| `(version 1)(allow default)` | does not start | reads all | reads all | yes | starts |
| hides | does not start | reads nothing | reads all | yes | refuses |
| hides, then `(allow process-info-listpids)` | does not start | reads those in the same sandbox | reads | yes | starts |
| `(allow default)(deny process-info*)(allow process-info* (target self))`, with or without `(allow process-info-listpids)` | does not start | does not read the driver | not run | yes | refuses |
| `(allow default)(deny process-info* (target others))` | does not start | reads the driver's process group, and nothing in another session | not run | yes | refuses |
| either of these two, then `(allow process-info* (target same-sandbox)) (allow process-info-listpids)` | does not start | reads those in the same sandbox | not run | yes | starts |
| hides, then `(deny mach-lookup (global-name "com.apple.sysmond"))` | not run | reads nothing | reads nothing | yes | refuses, by reasoning |
| `(deny default)`, with file reads, exec, fork and sysctl allowed | not run | reads all | reads nothing | no, until `(allow system-sched)` | refuses until then, by reasoning |
| `codex sandbox` with its defaults, where the temporary directory cannot be written either (2026-12-29) | does not start | reads all | reads nothing | no | refuses, and names that directory |
| `codex sandbox`, in its workspace-write mode | does not start | reads all | reads nothing | no | refuses |
| `(allow default)(deny system-sched)` | does not start | reads all | not run | no | refuses, and starts once `(allow system-sched)` ends the profile |

In the second row a run went on without a look before CORE-1617: a process that git left, or that an agent turn started in
a session of its own, wrote the code under test, and the run ended green (`test/driver/cheat-set.test.ts` plants both). In
the third row what git left is ended and the run is green (`test/driver/start-alone.test.ts`). `pgrep` was not taken in
place of `lsof`: it depends on a service that some profiles deny, and says neither the parent nor a file of a process.

Two sandboxes started with the same profile are not the same sandbox: in the third row `lsof` does not list what runs in the
other, nor what runs outside both. So `resume` goes on from no step there that may have left something running
(`test/driver/left-running.test.ts`). A sandbox started inside one with the same profile is the same one, and one with
another profile did not start there.

Read, not run, on 2026-12-27: the public profiles of Letta Code (its `isolatePid` option), cabin, raptor and limen deny
`process-info*`. mise's does too, and allows `process-info-listpids`. Those of Codex, Anthropic's sandbox-runtime, Gemini CLI
and nono do not. Not measured: another macOS than 27.

## A chain of short processes on Linux

Linux lists the ids of the processes first and each is read after, so of a chain of processes that each start the next and
end, a list shows none: each is gone when its turn comes ([CORE-1624](https://linear.app/pharn-dev/issue/CORE-1624)). The
kernel says which id it gave last (`/proc/loadavg`). So a look was tried that after its list read the last 8 ids, again and
again until three tries brought no new one, and 100 times at most.

Measured on 2026-12-27 by the tests of [#148](https://github.com/pharn-dev/pharn-loop/pull/148) on GitHub's Linux runner
(Ubuntu 26.04), with the same look in both runs. Each step left one chain of perl processes, and it counts as found when the
driver still saw the chain as it gave up on it, after 5 s:

| Run of the tests | Each process waits a millisecond | Each waits for nothing |
| --- | --- | --- |
| [first](https://github.com/pharn-dev/pharn-loop/actions/runs/52115942650) | 8 of 10 steps | 8 of 10 steps |
| [second](https://github.com/pharn-dev/pharn-loop/actions/runs/52125765644) | 10 of 10 steps | 10 of 10 steps |

In the four steps of the first run where it was not found, the look said nothing of it. So it finds a chain in some steps
and not in others, and it was taken out: a check gives the same answer each time or is not one. The code and its test are in
[fc85bca](https://github.com/pharn-dev/pharn-loop/commit/fc85bca991dfa37358aad328463c0d739480009c). Not measured: a chain
written in C, and a namespace of process ids around each step, which would show all of a chain.

## A leftover beside a person's job

Whether anything tells a process that took off what shows whose it is from a job a person started with `nice`, once the shell
of each has ended. Compared by hand on 2026-12-27, on macOS 27.0.1, side by side: `ps` gave the same parent (1), user, nice
value, terminal, state and flags for both, and `lsof` the same files. So a second `run` goes on beside either.
