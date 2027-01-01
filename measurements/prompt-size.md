# The size of the prompt templates' own words

`test/unit/prompt.test.ts` holds each prompt template's own words to a byte budget. This measurement
gives the size those words have today, so the budget is set from it. Measured on 2026-12-14 with
[`prompt-size.mjs`](./prompt-size.mjs), with Node 24.13.1. To repeat it:

```bash
pnpm build
node measurements/prompt-size.mjs
```

A template's own words are the prompt without the text given from outside: the task, its acceptance
criteria, each gate command and the check at every place the prompt names them, the output of red
commands and the fix objects. The `npx` before the check and the line that names the gate commands'
`PATH` are the template's own. The test counts them the same way. The long cases take as many gate
commands as a run takes (16), found in `package.json` so the `PATH` line is there, as many
acceptance criteria as a run takes (16), iteration 100 of 100 and the longest time limit, so each number in the prompt is as long as it gets.
Two rows add the criteria to a red result where every red command printed one line: its
intro then says the output is under each. The last three add the most questions a build turn's reply
holds (5), each of the most characters it may have (500), and a person's answers to them: the
questions and the answers are text from outside, and only the block's own words count.

| Prompt | Own bytes |
| --- | ---: |
| Build, 2 gate commands | 573 |
| Fix, 2 gate commands, 1 red | 513 |
| Build, 2 gate commands from package.json | 626 |
| Build, 16 gate commands from package.json, 16 criteria, longest limits | 746 |
| Fix, the same, no red result | 616 |
| Fix, 16 gate commands, all exited 255 | 829 |
| Fix, 16 gate commands, all timed out | 813 |
| Fix, 16 green, red check, fix list cut | 673 |
| Fix, 16 criteria, 16 gate commands all exited 255, each printed | 952 |
| Fix, 16 criteria, 16 gate commands all timed out, each printed | 936 |
| Build, 2 gate commands, 5 questions answered | 479 |
| Build, 16 gate commands from package.json, 16 criteria, longest limits, 5 questions answered | 652 |
| Fix, 16 criteria, 16 gate commands all exited 255, each printed, 5 questions answered | 989 |

- The largest is 989 bytes: a fix turn with 16 criteria, after all 16 gate commands were red and
  printed something, in a run whose 5 questions a person answered. 1,024 bytes is the smallest power
  of two that holds it, and the budget.
- The budget leaves 35 bytes. Text added to a template beyond that needs a new measurement
  (AGENTS.md, rule 5).

## What changed with CORE-791

A build turn may now reply with questions instead of a change when its task is too unclear
([CORE-791](https://linear.app/pharn-dev/issue/CORE-791)). The build template ends with one more
line, 131 bytes with its line break, that says how: change no file, and make the final message only
a JSON object of 1 to 5 questions. Every build row grew by that much. The fix template does not have
it, nor does a build prompt once a person answered the questions, since a run takes one round, nor
one to an agent started with `--agent-command`, whose reply the adapter does not read. Once a person answers the questions, both templates hold a block right under the task: the
questions, one line each, then the answers. Its own words are `Questions:`, `Answers:`, a `- ` and a
line break for each question, and two line breaks: 37 bytes with 5 questions. The budget was not
raised: the largest prompt went from 952 bytes to 989.

Whether agents ask when they should, and only then, has not been measured (see
[`docs/LIMITS.md`](../docs/LIMITS.md#the-driver-today)).

## What changed with CORE-699

A run now finds its acceptance criteria in its task, and takes at most 16
([CORE-699](https://linear.app/pharn-dev/issue/CORE-699)). The rows with criteria were measured with
10 before; they are measured with 16, the most a run takes. Each criterion adds 3 bytes of the
template's own, its `- ` and its line break, so those rows grew by 18 bytes. The template's words did
not change, and the budget was not raised: the largest prompt went from 934 bytes to 952.

## What changed since 2026-12-13

Every row grew by 141 bytes, the line that says a sandbox may fail a gate command the driver's run
passes. Both real runs of CORE-682 are the measurement it needs
([record](./real-run-2026-12-14.md#what-else-the-transcripts-show),
[CORE-853](https://linear.app/pharn-dev/issue/CORE-853)). Each agent ran the target's test command
in its own sandbox, where it failed, and the gate passed it. Each ended its turn saying the suite
was still red. The budget was not raised: the largest prompt went from 793 bytes to 934.

## What it does not say

- Whether an agent does better with more words or fewer. The real runs of CORE-682 show only that,
  without the sandbox line, both agents reported the red of their own sandbox as the suite's.
  Whether the line changes what an agent does is not measured.
- How long the task, the commands or the red output are. They have limits of their own, or none.
