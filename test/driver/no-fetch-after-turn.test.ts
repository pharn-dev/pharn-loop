// What the driver's git may do once an agent turn has run, by the command line in the test process: no call of it may
// fetch, since the turn can name the program a fetch starts (CORE-1381).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { gitProgram } from "../../src/git.js";
import {
  driverRepo,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";

/** What the agent turn writes in the log of git's calls: the calls after it are the ones the turn could have shaped. */
const TURN = "the agent turn";

function newRepo(files?: Record<string, string>): FixtureRepo {
  const repo = driverRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** Runs a task in `repo` whose one agent turn is the shell command `agent`. */
function start(
  repo: FixtureRepo,
  agent: string,
  args: readonly string[] = [],
  env = repo.env,
): ReturnType<typeof runCli> {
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
  return runCli([...argv, ...args], repo, env);
}

/**
 * A git first on the PATH of `env` that writes a line for each call of it in `log`, then runs the git found there: the
 * two variables, `-` for one that is not set, whether `fetch.bundleURI` is set empty, whether the call reads a git
 * directory its environment names, the driver's own, and the call's arguments.
 */
function loggedGit(repo: FixtureRepo): { log: string; env: NodeJS.ProcessEnv } {
  const top = dirname(repo.dir);
  const log = join(top, "git.log");
  const bin = join(top, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
args=$(printf '%s ' "$@" | tr '\\n' ' ')
case "$GIT_CONFIG_PARAMETERS" in *"'fetch.bundleURI'=''"*) bundle=none ;; *) bundle=- ;; esac
printf '%s\\n' "lazy=\${GIT_NO_LAZY_FETCH--} protocols=\${GIT_ALLOW_PROTOCOL--} bundle=$bundle own=\${GIT_DIR:+yes} $args" >> '${log}'
exec '${gitProgram(repo.env)}' "$@"
`,
    { mode: 0o755 },
  );
  return { log, env: { ...repo.env, PATH: `${bin}${delimiter}${repo.env.PATH}` } };
}

/** The calls of `log`, and those after the agent turn. */
function callsOf(log: string): { all: string[]; after: string[] } {
  const lines = readFileSync(log, "utf8").trimEnd().split("\n");
  const turn = lines.indexOf(TURN);
  return { all: lines.filter((line) => line !== TURN), after: lines.slice(turn + 1) };
}

const fetchesNothing = (call: string): boolean => call.startsWith("lazy=1 protocols= ");

test("after an agent turn, no git call of a run may fetch, those of the check and of the final report included", async () => {
  const repo = newRepo({
    "package.json": '{"name":"root","private":true,"scripts":{"postinstall":"node build.js"}}\n',
    "build.js": "// built\n",
  });
  const { log, env } = loggedGit(repo);
  // `npm ci` never runs, after `true ||`: naming it has `run` read the files an install reaches.
  const ran = await start(repo, `echo '${TURN}' >> '${log}' && ${WRITES_FEATURE}`, ["--setup", "true || npm ci"], env);

  expect(ran.stderr).toBe("");
  expect(ran.code).toBe(EXIT_OK);
  const { all, after } = callsOf(log);
  expect(after.filter((call) => call.includes(" --show-object-format "))).toHaveLength(1);
  expect(after.filter((call) => !fetchesNothing(call))).toEqual([]);
  // Before the turn too, a call that must not fetch goes without the bundles the repository's configuration names. The
  // driver's own git directories have no such configuration, nor has the `git init` that makes one.
  const readsConfiguration = (call: string): boolean => !call.includes(" own=yes ") && !call.includes(" init --quiet ");
  const pinned = all.filter((call) => fetchesNothing(call) && readsConfiguration(call));
  expect(pinned.length).toBeGreaterThan(0);
  expect(pinned.filter((call) => !call.includes(" bundle=none "))).toEqual([]);
}, 60_000);

test("a run whose turn removes the run's state is taken back with a git that fetches nothing", async () => {
  const repo = newRepo();
  const { log, env } = loggedGit(repo);
  const ran = await start(
    repo,
    `echo '${TURN}' >> '${log}' && rm -r '${join(repo.dir, ".git", "pharn-loop")}'`,
    [],
    env,
  );

  expect(ran.code).toBe(EXIT_STOPPED);
  const { after } = callsOf(log);
  // With no state left, the run's worktree is removed as for a run that did not start.
  expect(after.filter((call) => call.includes(" worktree remove --force "))).toHaveLength(1);
  expect(after.filter((call) => !fetchesNothing(call))).toEqual([]);
});

test.each([
  // The turn's own setting of it stops the run first (CORE-1577).
  ["the turn configured", false, { stop: "needs-person", cause: "gate-command-changed" }],
  ["a person configured", true, { stop: "terminal", cause: "git-error" }],
])("the final report runs no transport %s, for a base commit the turn removed", async (_, before, stop) => {
  const repo = newRepo();
  const top = dirname(repo.dir);
  const ran = join(top, "ran");
  const program = join(top, "transport");
  writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
  const base = repo.git("rev-parse", "HEAD").trim();
  const settings = { promisor: "true", url: ".", uploadpack: program };
  if (before) for (const [key, value] of Object.entries(settings)) repo.git("config", `remote.x.${key}`, value);
  const agent = [
    ...(before ? [] : Object.entries(settings).map(([key, value]) => `git config remote.x.${key} '${value}'`)),
    `rm -f '${join(repo.dir, ".git", "objects", base.slice(0, 2), base.slice(2))}'`,
    WRITES_FEATURE,
  ].join(" && ");
  const { code, stdout } = await start(repo, agent);

  expect(code).toBe(EXIT_STOPPED);
  expect(readRunState(repo, printedRunId(stdout)).stop).toMatchObject(stop);
  // The report read the commit, and git said it is not there.
  expect(stdout).toContain(`config: cannot be read at ${base}`);
  expect(existsSync(ran)).toBe(false);
});
