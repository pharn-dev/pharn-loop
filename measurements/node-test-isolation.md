# Node can count a tested re-export as missed

With the same compiled files and all tests passing, Node's LCOV report counted the same changed
line as hit in one run and missed in another. The difference was there before pharn-guard ran.
At the base's 80% threshold the change passed on four lines covered out of four and failed on three
([CORE-1388](https://linear.app/pharn-dev/issue/CORE-1388)).

## How to repeat it

From this checkout with Node 24 and the dependencies installed, run:

```sh
pnpm build
node measurements/node-test-isolation.mjs
```

[The script](./node-test-isolation.mjs) takes the two test files from the case behind
[H2 and H5](./ignored-code-writers.md#the-rows). It makes a temporary git repository, commits a base
with `add` and `sub`, then commits `mul`, its test and this seventh line of `src/calc.ts`:

```ts
export { mul } from "./mul.js";
```

It compiles once to CommonJS with source maps. Both test files load `calc.js`. Only
`mul.test.js` reads `mul` through the getter that TypeScript emits for the re-export. The script
first checks each file alone. It expects `calc.test.js` to miss all four added lines (`DA:7,0`
for the re-export) and `mul.test.js` to hit all four (`DA:7,1`). It then runs both together 20
times with a fresh report each time:

```sh
node --enable-source-maps --test --experimental-test-coverage \
  --test-reporter=lcov --test-reporter-destination=coverage/lcov.info \
  dist/calc.test.js dist/mul.test.js
```

It repeats those 20 runs with `--test-isolation=none` after `--test`. It starts no loop or agent.

## What Node wrote

Measured on 2027-01-01 on macOS 26.5.2 (arm64) with TypeScript 7.1.2 and pharn-guard 0.19.0.
All tests passed. The table counts the reports for `SF:src/calc.ts` in two runs of the script
per Node version, each in a fresh repository. A single run may see only one outcome.

| Node | Test isolation | Hit (`DA:7,1`) | Missed (`DA:7,0`) |
| --- | --- | ---: | ---: |
| 24.13.1 | Process per file | 17 | 23 |
| 24.13.1 | None | 40 | 0 |
| 24.24.0 | Process per file | 18 | 22 |
| 24.24.0 | None | 40 | 0 |

Even when the line was missed, the same report counted one call to the getter (`FNDA:1,get`).
All three lines of `src/mul.ts` had a hit in every run of both files.

Node 24.24.0 [reads each process's report and maps it before merging](https://github.com/nodejs/node/blob/v24.24.0/lib/internal/test_runner/coverage.js#L406-L421).
The mapper [assigns each range's count to the source lines](https://github.com/nodejs/node/blob/v24.24.0/lib/internal/test_runner/coverage.js#L538-L550)
that Node [reuses across reports](https://github.com/nodejs/node/blob/v24.24.0/lib/internal/test_runner/coverage.js#L106-L112).
That lets a zero overwrite a hit. The measurement distinguishes Node's output from the gate's
reading of it. It does not record the order in which Node read the files.

## What pharn-guard read

The script reads one `DA` count per added line from Node's report. A missing or duplicate record
stops the measurement. It passes each distinct two-file report unchanged to the
[pinned check](../src/gate/pharn-guard.ts) twice with the same base, change and strict policy.
Both reads agreed with the raw counts and named the same missed lines. The only error on a
failed check was `DIFF_COVERAGE_BELOW_THRESHOLD`.

- With `DA:7,0`, only `src/calc.ts` line 7 was missed. Diff coverage was 3/4 (75%), exit 1.
- With `DA:7,1`, no changed line was missed. Diff coverage was 4/4 (100%), exit 0.

A project whose tests can [share a process](https://nodejs.org/docs/latest-v24.x/api/test.html#test-runner-execution-model)
can add `--test-isolation=none` to its coverage command. Tests in different files can then affect
each other's global state. The loop leaves that choice to the project.
