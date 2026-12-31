// The swap check's pure parts: its values held equal to the pinned pharn-guard's, the words of a test command, and the
// arguments of the call. The port against real processes is in test/fixtures/swap-port.test.ts; the transitions SW0 to
// SW7 in test/unit/machine.test.ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { SWAP_OUTCOMES, SWAP_REASONS, SWAP_RESULTS, SWAP_RUNNERS } from "../../src/driver/state.js";
import { JUNIT_KEPT_MAX_BYTES } from "../../src/gate/junit.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import { shellWord, simpleWords } from "../../src/gate/shell.js";
import { MAX_SWAP_SECONDS, swapArgs, swapSeconds } from "../../src/gate/swap.js";

/** The pinned pharn-guard's bundle, wherever the package is installed. */
function bundle(): string {
  const manifest = createRequire(import.meta.url).resolve("pharn-guard/package.json");
  return readFileSync(join(manifest, "..", "index.js"), "utf8");
}

/** The strings of the array the bundle assigns to `name`. */
function bundledList(text: string, name: string): string[] {
  const listed = new RegExp(`\\b${name} = \\[([^\\]]*)\\]`).exec(text)?.[1];
  expect(listed, `${name} in the pinned pharn-guard's bundle`).toBeDefined();
  return JSON.parse(`[${(listed ?? "").replace(/,\s*$/, "")}]`) as string[];
}

describe("the swap check's values", () => {
  test.each([
    ["SWAP_RESULTS", SWAP_RESULTS],
    ["SWAP_OUTCOMES", SWAP_OUTCOMES],
    ["SWAP_REASONS", SWAP_REASONS],
    ["SWAP_RUNNERS", SWAP_RUNNERS],
  ])("%s are the pinned pharn-guard's", (name, list) => {
    expect([...list]).toEqual(bundledList(bundle(), name));
  });
});

describe("simpleWords", () => {
  test.each([
    ["vitest run", ["vitest", "run"]],
    ["  vitest   run\t--coverage ", ["vitest", "run", "--coverage"]],
    [
      "vitest run --reporter=junit --outputFile.junit=reports/junit.xml",
      ["vitest", "run", "--reporter=junit", "--outputFile.junit=reports/junit.xml"],
    ],
    ["python -m pytest -q tests/", ["python", "-m", "pytest", "-q", "tests/"]],
    ["/abs/node_modules/.bin/jest --ci", ["/abs/node_modules/.bin/jest", "--ci"]],
    ["vitest run 'a b'", ["vitest", "run", "a b"]],
    ['vitest run "a b"', ["vitest", "run", "a b"]],
    ["vitest run a\\ b", ["vitest", "run", "a b"]],
    ["vitest --name='it'\\''s'", ["vitest", "--name=it's"]],
    ["'A=b' vitest", ["A=b", "vitest"]],
    ["vitest A=b", ["vitest", "A=b"]],
    ["env CI=1 vitest run", ["env", "CI=1", "vitest", "run"]],
    ["vitest exec", ["vitest", "exec"]],
  ])("%j is one command: %j", (command, words) => {
    expect(simpleWords(command)).toEqual(words);
  });

  test.each([
    ["", "no word"],
    ["   ", "no word"],
    ["pnpm build && vitest run", "a second command"],
    ["vitest run || true", "a second command"],
    ["vitest run; echo done", "a second command"],
    ["vitest run | tee out", "a pipe"],
    ["vitest run &", "a background command"],
    ["vitest run > out.txt", "a redirection"],
    ["vitest run < in.txt", "a redirection"],
    ["vitest run $FILES", "a variable"],
    ['vitest run "$FILES"', "a variable in double quotes"],
    ["vitest run `ls`", "a command substitution"],
    ["vitest run (a)", "a subshell"],
    ["vitest run {a,b}", "a brace"],
    ["vitest run test/*.ts", "a glob"],
    ["vitest run test/?.ts", "a glob"],
    ["vitest run [ab].ts", "a glob"],
    ["vitest run ~/tests", "a tilde"],
    ["vitest run # a comment", "a comment"],
    ["vitest run\nvitest run", "a line break"],
    ["vitest run 'a", "an unclosed quote"],
    ['vitest run "a', "an unclosed quote"],
    ['vitest run "a\\"b"', "a backslash in double quotes"],
    ["vitest run \\", "a trailing backslash"],
    ["NODE_OPTIONS=--x vitest run", "an assignment first"],
    ["  CI=1 vitest", "an assignment first, after blanks"],
    ["A='b c' vitest", "an assignment with a quoted value"],
    ["exec vitest run", "a word sh runs itself first"],
    ["command vitest run", "a word sh runs itself first"],
    ["eval vitest run", "a word sh runs itself first"],
    ["time vitest run", "a word sh runs itself first"],
    [". ./run.sh", "a word sh runs itself first"],
    ["source run.sh", "a word sh runs itself first"],
    ["builtin exec vitest", "a word sh runs itself first"],
    ["'exec' vitest run", "a word sh runs itself first"],
    ["sh -c 'vitest run' && sh -c 'node post.js'", "a script with its post script, as discover.ts writes it"],
  ])("%j is not one command: %s", (command) => {
    expect(simpleWords(command)).toBeNull();
  });

  test.each([
    [["vitest", "run"]],
    [["node", "/path with space/runner.mjs", "junit.xml"]],
    [["vitest", "--name", "it's", "a&b", "$HOME", "*.ts", ""]],
  ])("reads back the words shellWord quotes: %j", (words) => {
    expect(simpleWords(words.map(shellWord).join(" "))).toEqual(words);
  });
});

describe("swapArgs", () => {
  test("is pharn-guard's test command in its base-only mode, with each JUnit file twice and the words after --", () => {
    const args = swapArgs(
      {
        base: "0123456789abcdef0123456789abcdef01234567",
        junit: ["reports/junit.xml", "py.xml"],
        kept: [null, null],
        reportPath: "/runs/r/swap-9.json",
        baseTimeoutMs: 240_000,
      },
      ["vitest", "run", "--coverage"],
    );
    expect(args).toEqual([
      "test",
      "--junit",
      "reports/junit.xml",
      "--junit",
      "py.xml",
      "--swap-check",
      "--swap-base",
      "0123456789abcdef0123456789abcdef01234567",
      "--swap-report",
      "/runs/r/swap-9.json",
      "--swap-head-junit",
      "reports/junit.xml",
      "--swap-head-junit",
      "py.xml",
      "--swap-timeout",
      "240",
      "--",
      "vitest",
      "run",
      "--coverage",
    ]);
  });

  test("names the reports that were kept first, for the head and the base run: pharn-guard reads only so many bytes in all", () => {
    const args = swapArgs(
      {
        base: "0123456789abcdef0123456789abcdef01234567",
        junit: ["later.xml", "junit.xml"],
        kept: [null, { path: "/runs/r/junit-1.xml", digest: "ab".repeat(32) }],
        reportPath: "/runs/r/swap-9.json",
        baseTimeoutMs: 240_000,
      },
      ["vitest", "run"],
    );
    const named = (option: string): (string | undefined)[] =>
      args.flatMap((arg, at) => (arg === option ? [args[at + 1]] : []));
    expect(named("--junit")).toEqual(["junit.xml", "later.xml"]);
    expect(named("--swap-head-junit")).toEqual(["junit.xml", "later.xml"]);
  });

  test("the most bytes the kept reports hold is the most pharn-guard reads", () => {
    const bundle = readFileSync(pharnGuardArgv()[1] as string, "utf8");
    expect(/\bJUNIT_MAX_TOTAL_BYTES = (\d+)/.exec(bundle)?.[1]).toBe(String(JUNIT_KEPT_MAX_BYTES));
  });

  test.each([
    [240_000, 240],
    [120_001, 121],
    [1, 1],
    [0, 1],
    [MAX_SWAP_SECONDS * 1000 + 1, MAX_SWAP_SECONDS],
    [2_147_483_647, MAX_SWAP_SECONDS],
  ])("gives the base run %i ms as %i whole seconds, from 1 to a day", (ms, seconds) => {
    expect(swapSeconds(ms)).toBe(seconds);
  });
});
