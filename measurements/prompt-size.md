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
The last two rows add the criteria to a red result where every red command printed one line: its
intro then says the output is under each.

| Prompt | Own bytes |
| --- | ---: |
| Build, 2 gate commands | 442 |
| Fix, 2 gate commands, 1 red | 513 |
| Build, 2 gate commands from package.json | 495 |
| Build, 16 gate commands from package.json, 16 criteria, longest limits | 615 |
| Fix, the same, no red result | 616 |
| Fix, 16 gate commands, all exited 255 | 829 |
| Fix, 16 gate commands, all timed out | 813 |
| Fix, 16 green, red check, fix list cut | 673 |
| Fix, 16 criteria, 16 gate commands all exited 255, each printed | 952 |
| Fix, 16 criteria, 16 gate commands all timed out, each printed | 936 |

- The largest is 952 bytes: a fix turn with 16 criteria after all 16 gate commands were red and
  printed something. 1,024 bytes is the smallest power of two that holds it, and the budget.
- The budget leaves about 70 bytes. Text added to a template beyond that needs a new measurement
  (AGENTS.md, rule 5).

## What changed with PL1.10

A run now finds its acceptance criteria in its task, and takes at most 16
([CORE-699](https://linear.app/pharn-dev/issue/CORE-699)). The rows with criteria were measured with
10 before; they are measured with 16, the most a run takes. Each criterion adds 3 bytes of the
template's own, its `- ` and its line break, so those rows grew by 18 bytes. The template's words did
not change, and the budget was not raised: the largest prompt went from 934 bytes to 952.

## What changed since 2026-12-13

Every row grew by 141 bytes, the line that says a sandbox may fail a gate command the driver's run
passes. Both real runs of PL1.8 are the measurement it needs
([record](./real-run-2026-12-14.md#what-else-the-transcripts-show),
[CORE-853](https://linear.app/pharn-dev/issue/CORE-853)). Each agent ran the target's test command
in its own sandbox, where it failed, and the gate passed it. Each ended its turn saying the suite
was still red. The budget was not raised: the largest prompt went from 793 bytes to 934.

## What it does not say

- Whether an agent does better with more words or fewer. The real runs of PL1.8 show only that,
  without the sandbox line, both agents reported the red of their own sandbox as the suite's.
  Whether the line changes what an agent does is not measured.
- How long the task, the commands or the red output are. They have limits of their own, or none.
