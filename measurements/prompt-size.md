# The size of the prompt templates' own words

`test/unit/prompt.test.ts` holds each prompt template's own words to a byte budget. This measurement
gives the size those words have today, so the budget is set from it. Measured on 2026-12-13 with
[`prompt-size.mjs`](./prompt-size.mjs), with Node 24.13.1. To repeat it:

```bash
pnpm build
node measurements/prompt-size.mjs
```

A template's own words are the prompt without the text given from outside: the task, its acceptance
criteria, each gate command and the check at every place the prompt names them, and the fix objects.
The `npx` before the check, the line that names the gate commands' `PATH`, the line that states their time
limits and the quotes around each criterion are the template's own.
The test counts them the same way. The long cases take as many gate commands as a run takes (16),
found in `package.json` so the `PATH` line is there, 10 criteria, iteration 100 of 100 and the
longest time limits (the turn's and the gate commands' floor), so each number in the prompt is as long as it gets.
The red rows at the end add the criteria to the longest red lines: a command that could not start, and the
intro a red result has when a red command printed something.

| Prompt | Own bytes |
| --- | ---: |
| Build, 2 gate commands | 419 |
| Fix, 2 gate commands, 1 red | 490 |
| Build, 2 gate commands from package.json | 472 |
| Build, 16 gate commands from package.json, 10 criteria, longest limits | 600 |
| Fix, the same, no red result | 601 |
| Fix, 16 gate commands, all exited 255 | 812 |
| Fix, 16 gate commands, all timed out | 796 |
| Fix, 16 green, red check, fix list cut | 656 |
| Fix, 10 criteria, 16 gate commands all exited 255, each printed | 937 |
| Fix, 10 criteria, 16 gate commands all timed out, each printed | 921 |
| Fix, 10 criteria, 16 gate commands none could start | 964 |
| Fix, 10 criteria, 15 gate commands could not start, 1 exited 255 and printed | 997 |

- The largest is 997 bytes: a fix turn with 10 criteria after 15 gate commands could not start and
  the 16th was red and printed something. 1,024 bytes is the smallest power of two that holds it,
  and the budget.
- The budget leaves 27 bytes. Text added to a template beyond that needs a new measurement
  (AGENTS.md, rule 5).

## What it does not say

- Whether an agent does better with more words or fewer. No agent ran. The real runs of PL1.8 are
  the first to show it.
- How long the task, the commands or the red output are. They have limits of their own, or none.
