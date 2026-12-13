# The size of the prompt templates' own words

`test/unit/prompt.test.ts` holds each prompt template's own words to a byte budget. This measurement
gives the size those words have today, so the budget is set from it. Measured on 2026-12-13 with
[`prompt-size.mjs`](./prompt-size.mjs), with Node 24.13.1. To repeat it:

```bash
pnpm build
node measurements/prompt-size.mjs
```

A template's own words are the prompt without the text given from outside: the task, its acceptance
criteria, each gate command and the check at every place the prompt names them, the output of red
commands and the fix objects. The `npx` before the check and the line that names the gate commands'
`PATH` are the template's own. The test counts them the same way. The long cases take as many gate
commands as a run takes (16), found in `package.json` so the `PATH` line is there, 10 criteria,
iteration 100 of 100 and the longest time limit, so each number in the prompt is as long as it gets.
The last two rows add the criteria to a red result where every red command printed one line: its
intro then says the output is under each.

| Prompt | Own bytes |
| --- | ---: |
| Build, 2 gate commands | 301 |
| Fix, 2 gate commands, 1 red | 372 |
| Build, 2 gate commands from package.json | 354 |
| Build, 16 gate commands from package.json, 10 criteria, longest limits | 456 |
| Fix, the same, no red result | 457 |
| Fix, 16 gate commands, all exited 255 | 688 |
| Fix, 16 gate commands, all timed out | 672 |
| Fix, 16 green, red check, fix list cut | 532 |
| Fix, 10 criteria, 16 gate commands all exited 255, each printed | 793 |
| Fix, 10 criteria, 16 gate commands all timed out, each printed | 777 |

- The largest is 793 bytes: a fix turn with 10 criteria after all 16 gate commands were red and
  printed something. 1,024 bytes is the smallest power of two that holds it, and the budget.
- The budget leaves about 230 bytes. Text added to a template beyond that needs a new measurement
  (AGENTS.md, rule 5).

## What it does not say

- Whether an agent does better with more words or fewer. No agent ran. The real runs of PL1.8 are
  the first to show it.
- How long the task, the commands or the red output are. They have limits of their own, or none.
