// A run in a sparse partial clone of a repository with many workspace packages, by the command line in the test process:
// what `run` fetches before its first step when the setup command is an install, and what it does when it cannot.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import { driverRepo, printedRunId, readRunState, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { type PartialClone, partialClone } from "../support/partial-clone.js";
import { stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const PACKAGES = 30;

function newClone(files: Record<string, string> = {}, how?: readonly string[]): PartialClone {
  const all: Record<string, string> = { "package.json": '{"name":"root","private":true}\n', ...files };
  for (let at = 0; at < PACKAGES; at++) {
    const dir = `packages/p${at}`;
    all[`${dir}/package.json`] = JSON.stringify({ name: `p${at}`, scripts: { postinstall: "node build.js" } });
    all[`${dir}/build.js`] = `// ${at}\n`;
  }
  const origin = driverRepo(all);
  onTestFinished(origin.cleanup);
  return partialClone(origin, how);
}

/** Runs a task in `clone`. `npm ci` never runs, after `true ||`: naming it makes the setup command an install. */
function start(clone: PartialClone): ReturnType<typeof runCli> {
  const agent = writeScenario({ steps: [{ write: "code.txt", content: "changed\n" }] });
  onTestFinished(agent.cleanup);
  const argv = ["run", "Make the feature", "--agent-command", stubAgentCommand(agent.path), "--gate", WRITES_COVERAGE];
  return runCli([...argv, "--test-first", "never", "--setup", "true || npm ci"], clone);
}

test("a run whose setup command installs fetches the files it reaches together, and the rest at the checkout", async () => {
  const clone = newClone({ "docs/a.md": "a\n" });
  const ran = await start(clone);
  expect(ran.stderr).toBe("");
  expect(ran.code).toBe(EXIT_OK);
  expect(readRunState(clone, printedRunId(ran.stdout)).watch.files).toContain(`packages/p${PACKAGES - 1}/build.js`);
  // The package.json files, the files their scripts name, and what the checkout still lacks.
  expect(clone.fetches()).toBe(3);
  expect(clone.lacks()).toEqual([]);
});

test.each([["--filter=blob:none"], ["--filter=tree:0"], ["--filter=tree:0", "--sparse"]])(
  "a run starts from the base alone in a clone made with %s %s, and ends green",
  async (...how) => {
    const clone = newClone({}, how);
    const ran = await start(clone);
    // Nothing was killed, and nothing was beside the base (CORE-1530).
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    expect(clone.lacks()).toEqual([]);
  },
);

test.each([
  ["the package.json files", {}],
  ["the configuration, which is not taken for a base without one", { [CONFIG_PATH]: '{ "maxIter": 2 }\n' }],
])("a run that cannot fetch %s is refused with git's error, and makes nothing", async (_, files) => {
  const clone = newClone(files);
  const gone = join(clone.stateHome, "gone");
  clone.git("remote", "set-url", "origin", `file://${gone}`);
  const ran = await start(clone);
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toMatch(/^pharn-loop: git .* failed: /u);
  expect(ran.stderr).toContain(gone);
  expect(clone.git("branch", "--list", "pharn-loop/*")).toBe("");
  expect(existsSync(join(clone.dir, ".git", "pharn-loop", "runs"))).toBe(false);
});
