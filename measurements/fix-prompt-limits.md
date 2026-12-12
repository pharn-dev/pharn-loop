# What the size limits of a fix prompt hold

A fix prompt holds at most 8,192 bytes of red output, shared equally by the red commands that printed
something, and at most 4,096 bytes of fix objects (`src/driver/prompt.ts`). This measurement says how
many failures those limits hold. Measured on 2026-12-12 with
[`fix-prompt-limits.mjs`](./fix-prompt-limits.mjs), on macOS (arm64) with Node 24.13.1, vitest 5.1.2,
TypeScript 7.0.2, Biome 2.6.10 and pharn-ci 0.13.0. To repeat it:

```bash
pnpm build
node measurements/fix-prompt-limits.mjs
```

## Red output

Each tool fails on 1, 5, 20 and 50 things in one file. A failure counts when the end of the output, cut
as the driver cuts it, still holds what the tool says about that failure: its message, or its place. Output sizes vary by a few
bytes between runs, with the times the tools print.

| Tool | Failures | Output, bytes | In the last 1024 | In the last 2048 | In the last 4096 | In the last 8192 | In the last 16384 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| vitest | 1 | 800 | 1 | 1 | 1 | 1 | 1 |
| vitest | 5 | 2736 | 2 | 4 | 5 | 5 | 5 |
| vitest | 20 | 9936 | 2 | 4 | 9 | 17 | 20 |
| vitest | 50 | 24364 | 2 | 4 | 8 | 17 | 35 |
| node --test | 1 | 893 | 1 | 1 | 1 | 1 | 1 |
| node --test | 5 | 4501 | 2 | 3 | 5 | 5 | 5 |
| node --test | 20 | 18002 | 2 | 3 | 5 | 10 | 19 |
| node --test | 50 | 45127 | 2 | 3 | 5 | 10 | 19 |
| tsc | 1 | 55 | 1 | 1 | 1 | 1 | 1 |
| tsc | 5 | 275 | 5 | 5 | 5 | 5 | 5 |
| tsc | 20 | 1111 | 18 | 20 | 20 | 20 | 20 |
| tsc | 50 | 2791 | 18 | 36 | 50 | 50 | 50 |
| biome lint | 1 | 925 | 1 | 1 | 1 | 1 | 1 |
| biome lint | 5 | 3479 | 1 | 2 | 5 | 5 | 5 |
| biome lint | 20 | 13363 | 1 | 2 | 5 | 11 | 20 |
| biome lint | 50 | 13571 | 0 | 2 | 5 | 11 | 20 |

- 4,096 bytes is the smallest of these sizes that holds all 5 failures of every tool, and 8,192 is
  the smallest limit that still does when two red commands share it.
- With 20 failures and one red command, 8,192 bytes hold 10 to 20 of them.
- Biome prints at most 20 findings by default, so its last two rows are close.

## Fix objects

One check is red because files are uncovered, the other because test files are deleted. Paths are 35
or 41 characters long. A deleted test file also leaves two fix objects that name no file.

| Red check | Fix objects | Bytes | Whole in 1024 | Whole in 2048 | Whole in 4096 | Whole in 8192 | Whole in 16384 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 uncovered files | 1 | 139 | 1 | 1 | 1 | 1 | 1 |
| 5 uncovered files | 5 | 695 | 5 | 5 | 5 | 5 | 5 |
| 20 uncovered files | 20 | 2780 | 7 | 14 | 20 | 20 | 20 |
| 50 uncovered files | 50 | 6950 | 7 | 14 | 29 | 50 | 50 |
| 1 deleted test files | 3 | 480 | 3 | 3 | 3 | 3 | 3 |
| 5 deleted test files | 7 | 1168 | 6 | 7 | 7 | 7 | 7 |
| 20 deleted test files | 22 | 3748 | 6 | 12 | 22 | 22 | 22 |
| 50 deleted test files | 52 | 8908 | 6 | 12 | 24 | 47 | 52 |

- 4,096 bytes is the smallest of these sizes that holds the fixes of 20 files.

## What it does not say

- Whether an agent does better with more or less of this. No agent ran.
- How long the output of other tools is. A tool that prints its summary first, or a long one last, is
  served worse.
