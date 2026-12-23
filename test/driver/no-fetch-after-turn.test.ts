// What the driver's git may do once an agent turn has run, by the command line in the test process: no call of it may
// fetch, since the turn can name the program a fetch starts (CORE-1381).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_STOPPED } from "../../src/cli.js";
import { gitProgram } from "../../src/git.js";
import { driverRepo, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";

/** What the agent turn writes in the log of git's calls: the calls after it are the ones the turn could have shaped. */
const TURN = "the agent turn";

test("a run whose turn removes the run's state is taken back with a git that fetches nothing", async () => {
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const top = dirname(repo.dir);
  const log = join(top, "git.log");
  const bin = join(top, "bin");
  mkdirSync(bin);
  // Each call's two variables, `-` for one that is not set, then its arguments on the same line.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nargs=$(printf '%s ' "$@" | tr '\\n' ' ')\n` +
      `printf '%s\\n' "lazy=\${GIT_NO_LAZY_FETCH--} protocols=\${GIT_ALLOW_PROTOCOL--} $args" >> '${log}'\n` +
      `exec '${gitProgram(repo.env)}' "$@"\n`,
    { mode: 0o755 },
  );
  const agent = `echo '${TURN}' >> '${log}' && rm -r '${join(repo.dir, ".git", "pharn-loop")}'`;
  const argv = [
    "run",
    "Make the feature",
    "--agent-command",
    agent,
    "--gate",
    WRITES_COVERAGE,
    "--test-first",
    "never",
  ];
  const ran = await runCli(argv, repo, { ...repo.env, PATH: `${bin}${delimiter}${repo.env.PATH}` });

  expect(ran.code).toBe(EXIT_STOPPED);
  const calls = readFileSync(log, "utf8").trimEnd().split("\n");
  const after = calls.slice(calls.indexOf(TURN) + 1);
  // With no state left, the run's worktree is removed as for a run that did not start.
  expect(after.filter((call) => call.includes(" worktree remove --force "))).toHaveLength(1);
  expect(after.filter((call) => !call.startsWith("lazy=1 protocols= "))).toEqual([]);
});
