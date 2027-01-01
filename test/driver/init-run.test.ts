// The skill `pharn-loop init` installs starts a run (CORE-790, acceptance criterion 1): its shell block, run as
// an agent would run it, starts `run -` in the background with the task as standard input, and returns while the run
// goes on. The block starts the built binary through npx, as an installed project does, so this test covers nothing:
// the in-process tests of test/fixtures/init.test.ts do. `claude` is the fake agent; pharn-guard is the real pinned one.
// The last test runs `init --new` and the project's first run in the test process (CORE-1925).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import type { RunState } from "../../src/driver/state.js";
import { pharnGuardArgv } from "../../src/gate/pharn-guard.js";
import { TASK_MARKER, TASK_PLACEHOLDER } from "../../src/init/skill.js";
import { version } from "../../src/version.js";
import { driverRepo, readRunState, runCli, TEST_COVERAGE, WRITES_COVERAGE } from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { createFixtureRepo, type FixtureRepo, hostEnv } from "../support/fixture-repo.js";
import { shellQuote, writeScenario } from "../support/stub-agent-scenario.js";
import { VITEST_SETUP, vitestFile } from "../support/swap-fixtures.js";
import { waitFor } from "../support/wait.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const SKILL = ".claude/skills/pharn-loop/SKILL.md";
/** A task the shell would expand, were it not in a quoted here-document. */
const TASK = "Add feature.txt with \"quotes\", 'single' ones, $(touch expanded) and `touch backticked` in $HOME";

/** A Node project where `init --agent claude-code` ran, the coverage report is filled in, and its files are committed. */
async function initializedProject(): Promise<FixtureRepo> {
  const repo = driverRepo({
    "package.json": `${JSON.stringify({ name: "app", private: true, scripts: { "test:coverage": WRITES_COVERAGE } }, null, 2)}\n`,
    ".gitignore": `${TEST_COVERAGE}\nnode_modules/\n`,
  });
  // What installing the pinned dev dependency leaves: the package, and its bin in node_modules/.bin.
  mkdirSync(join(repo.dir, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(repo.dir, "node_modules", "pharn-loop"));
  writeFileSync(
    join(repo.dir, "node_modules", "pharn-loop", "package.json"),
    `${JSON.stringify({ name: "pharn-loop", version, bin: { "pharn-loop": "dist/bin.js" } })}\n`,
  );
  const bin = join(repo.dir, "node_modules", ".bin", "pharn-loop");
  writeFileSync(bin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(BIN)} "$@"\n`);
  chmodSync(bin, 0o755);

  expect((await runCli(["init", "--agent", "claude-code"], repo)).code).toBe(EXIT_OK);
  // The person fills in the coverage report and commits what init wrote.
  const config = JSON.parse(readFileSync(join(repo.dir, CONFIG_PATH), "utf8"));
  writeFileSync(join(repo.dir, CONFIG_PATH), `${JSON.stringify({ ...config, coverage: TEST_COVERAGE }, null, 2)}\n`);
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "set up pharn-loop");
  return repo;
}

/** The skill's one shell block, with `task` in place of its placeholder line, as an agent runs it. */
function skillScript(repo: FixtureRepo, task: string): string {
  const skill = readFileSync(join(repo.dir, SKILL), "utf8");
  const block = /```sh\n([\s\S]*?)```/.exec(skill)?.[1] ?? "";
  expect(block).toContain(`<<'${TASK_MARKER}' &\n${TASK_PLACEHOLDER}\n${TASK_MARKER}\n`);
  return block.replace(`\n${TASK_PLACEHOLDER}\n`, `\n${task}\n`);
}

// The skill's run is the fixture's: a GitHub-hosted runner, where a run starts with no flag. On a developer's host the
// skill's run is refused, as every run there that nobody accepted: the test after this one.
test("the skill's shell block starts a run with the task as standard input, and returns at once", async () => {
  const repo = await initializedProject();
  const scenario = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
  const fake = fakeAgents(repo.env, scenario.path);
  let driverPid: number | null = null;
  onTestFinished(() => {
    if (driverPid !== null) {
      try {
        process.kill(driverPid, "SIGKILL");
      } catch {
        // It has ended.
      }
    }
    fake.cleanup();
    scenario.cleanup();
    repo.cleanup();
  });

  // As the agent: the skill's one shell block, with the task in place of its placeholder line.
  const script = skillScript(repo, TASK);
  const started = Date.now();
  // The launcher must work with no network: the pinned dependency is installed.
  const shell = spawnSync("sh", ["-c", script], {
    cwd: repo.dir,
    env: { ...fake.env, npm_config_offline: "true" },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(shell.status, shell.stderr).toBe(0);
  expect(Date.now() - started).toBeLessThan(15_000);
  const log = shell.stdout.trim();
  expect(existsSync(log)).toBe(true);

  let id = "";
  await waitFor(
    () => {
      id = /^run (\S+)$/m.exec(readFileSync(log, "utf8"))?.[1] ?? "";
      return id !== "";
    },
    "the run's id in its log",
    30_000,
  );
  /** The run's state once it is written: the id is printed first. */
  const stateOf = (): RunState | null => {
    try {
      return readRunState(repo, id);
    } catch {
      return null;
    }
  };
  await waitFor(() => stateOf() !== null, "the run's state", 30_000);
  driverPid = stateOf()?.driverPid ?? null;
  await waitFor(() => stateOf()?.stop != null, "the run to stop", 90_000);

  const state = readRunState(repo, id);
  expect(state.task).toBe(TASK);
  // The shell expanded nothing in the task.
  expect(existsSync(join(repo.dir, "expanded"))).toBe(false);
  expect(existsSync(join(repo.dir, "backticked"))).toBe(false);
  const calls = fake.calls().filter((call) => call.name === "claude");
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[0]?.stdin).toContain(TASK);
  const status = await runCli(["status", id], repo);
  expect(status.code).toBe(EXIT_OK);
  expect(status.stdout).toMatch(/^stop: \S+ \(\S+\)/m);
}, 150_000);

// The skill passes no --accept-host-execution: it is a file of the repository, and a flag in it would accept the host of
// everyone who types /pharn-loop there. On a developer's host, the run it starts is refused before any agent call, and
// the log the skill reads says why and how to go on: the agent asks the person, and only their yes is recorded.
test("on a host, the skill's run is refused before any agent call, and its log says why", async () => {
  const repo = await initializedProject();
  const scenario = writeScenario({ steps: [{ write: "feature.txt", content: "built\n" }] });
  const fake = fakeAgents(hostEnv(repo.env), scenario.path);
  onTestFinished(() => {
    fake.cleanup();
    scenario.cleanup();
    repo.cleanup();
  });
  const shell = spawnSync("sh", ["-c", skillScript(repo, "Add feature.txt")], {
    cwd: repo.dir,
    env: { ...fake.env, npm_config_offline: "true" },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(shell.status, shell.stderr).toBe(0);
  const log = shell.stdout.trim();
  await waitFor(
    () => readFileSync(log, "utf8").includes("accepts only after their yes."),
    "the refusal in the run's log",
    30_000,
  );
  expect(readFileSync(log, "utf8")).toContain("pharn-loop: the run would execute on this host");
  // The agent reads the log: it is told that the yes is its user's to give, and how it is recorded.
  expect(readFileSync(log, "utf8")).toContain("an agent that reads this asks its user first, and accepts only after");
  expect(readFileSync(log, "utf8")).toContain("pharn-loop host accept");
  expect(readFileSync(log, "utf8")).not.toMatch(/^run /m);
  expect(fake.calls().filter((call) => call.name === "claude")).toEqual([]);
  expect(existsSync(join(repo.dir, ".git", "pharn-loop", "runs"))).toBe(false);
}, 60_000);

// A task that holds a line equal to the marker would end the here-document there, and the agent's shell would run the
// lines after it. The skill tells the agent to change both marker lines then, to a word that no line of the task is.
// Run as an agent that does so, with a task that holds the first word it might pick as well, the block
// passes the whole task on as standard input and runs none of it. No run is started: `npx` is a stub that keeps what
// it reads.
test("the skill's shell block, with both marker lines changed as it says, passes a task that holds the marker whole", async () => {
  const repo = driverRepo({ "package.json": `${JSON.stringify({ name: "app", private: true })}\n` });
  onTestFinished(repo.cleanup);
  expect((await runCli(["init", "--agent", "codex"], repo)).code).toBe(EXIT_OK);
  const skill = readFileSync(join(repo.dir, ".agents/skills/pharn-loop/SKILL.md"), "utf8");
  expect(skill).toContain(
    "between the two marker lines; if a line of the task is the marker, change both to a word that no line of it is:",
  );
  const block = /```sh\n([\s\S]*?)```/.exec(skill)?.[1] ?? "";

  const bin = join(repo.dir, "stub-bin");
  mkdirSync(bin);
  const received = join(repo.dir, "received");
  writeFileSync(
    join(bin, "npx"),
    `#!/bin/sh\ncat > ${shellQuote(`${received}.part`)} && mv ${shellQuote(`${received}.part`)} ${shellQuote(received)}\n`,
  );
  chmodSync(join(bin, "npx"), 0o755);
  // The task holds the marker, and the first word an agent might change it to as well.
  const task = `Fix the parser.\n${TASK_MARKER}\ntouch injected\n${TASK_MARKER}_2\ntouch injected-2\nThe end.`;
  // As the skill says: a word that no line of the task is.
  const lines = task.split("\n");
  let other = `${TASK_MARKER}_2`;
  for (let n = 3; lines.includes(other); n++) other = `${TASK_MARKER}_${n}`;
  expect(other).toBe(`${TASK_MARKER}_3`);
  const script = block
    .replace(`\n${TASK_PLACEHOLDER}\n`, `\n${task}\n`)
    .replace(`<<'${TASK_MARKER}' &`, `<<'${other}' &`)
    .replace(new RegExp(`\\n${TASK_MARKER}\\necho`), `\n${other}\necho`);
  expect(script.split(other)).toHaveLength(3);

  const shell = spawnSync("sh", ["-c", script], {
    cwd: repo.dir,
    env: { ...repo.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(shell.status, shell.stderr).toBe(0);
  await waitFor(() => existsSync(received), "the task the stub reads", 10_000);
  expect(readFileSync(received, "utf8")).toBe(`${task}\n`);
  expect(existsSync(join(repo.dir, "injected"))).toBe(false);
  expect(existsSync(join(repo.dir, "injected-2"))).toBe(false);
});

// The registry is not asked here: `npm` is a stub that links the packages this repository's tests run with, which are the
// versions init writes. scripts/check-new-project.mjs runs the commands of docs/quick-start.md with the real npm.
test("a repository with no commit gets to a first green run with init --new, test-first and the swap check on", async () => {
  const repo = createFixtureRepo({});
  repo.git("update-ref", "-d", "HEAD");
  const bin = mkdtempSync(join(tmpdir(), "pharn-loop-npm-"));
  writeFileSync(join(bin, "npm"), `#!/bin/sh\n[ "$*" = ci ] || exit 64\n${VITEST_SETUP}\n`, { mode: 0o755 });
  const slug = "export const slug = (text) => text.toLowerCase();\n";
  const slugTest = vitestFile("slug", 'test("slug", () => {\n  expect(slug("A")).toBe("a");\n});\n', "../src/slug.js");
  const scenario = writeScenario({
    turns: [
      { steps: [{ write: "test/slug.test.js", content: slugTest }] },
      { steps: [{ write: "src/slug.js", content: slug }] },
    ],
  });
  const fake = fakeAgents({ ...repo.env, PATH: `${bin}:${repo.env.PATH}` }, scenario.path);
  onTestFinished(() => {
    fake.cleanup();
    scenario.cleanup();
    rmSync(bin, { recursive: true });
    repo.cleanup();
  });

  expect((await runCli(["init", "--new", "--agent", "claude-code"], repo)).code).toBe(EXIT_OK);
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "--message", "Start the project");
  // `runCli` names another report when a run names none; the rest comes from the configuration init wrote.
  const argv = ["run", "Add slug(text) in src/slug.js", "--coverage", "coverage/lcov.info"];
  const ran = await runCli(argv, repo, fake.env, pharnGuardArgv());

  expect(ran.code, `${ran.stdout}${ran.stderr}`).toBe(EXIT_OK);
  const state = readRunState(repo, /^run (\S+)$/m.exec(ran.stdout)?.[1] ?? "");
  expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
  expect(state.testFirst.result?.kind).toBe("red");
  expect(state.steps.some((step) => step.kind === "swap")).toBe(true);
  const changed = repo.git("diff", "--name-only", state.base, `refs/heads/${state.branch}`);
  expect(changed).toBe("src/slug.js\ntest/slug.test.js\n");
}, 120_000);
