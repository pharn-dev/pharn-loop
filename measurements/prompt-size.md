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
The test counts them the same way. The long cases take as many gate commands as a run takes (16), 10
criteria, iteration 100 of 100 and the longest time limit, so each number in the prompt is as long as
it gets.

| Prompt | Own bytes |
| --- | ---: |
| Build, 2 gate commands | 295 |
| Fix, 2 gate commands, 1 red | 366 |
| Build, 16 gate commands, 10 criteria, longest limits | 397 |
| Fix, the same, no red result | 398 |
| Fix, 16 gate commands, all exited 255 | 629 |
| Fix, 16 gate commands, all timed out | 613 |
| Fix, 16 green, red check, fix list cut | 471 |

- The largest is 629 bytes: a fix turn after every gate command was red. 1,024 bytes is the
  smallest power of two that holds it, and the budget.
- The budget leaves about 400 bytes. Text added to a template beyond that needs a new measurement
  (AGENTS.md, rule 5).

## What it does not say

- Whether an agent does better with more words or fewer. No agent ran. The real runs of PL1.8 are
  the first to show it.
- How long the task, the commands or the red output are. They have limits of their own, or none.
