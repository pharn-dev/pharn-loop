// Driver tests start the real driver against a fixture repository, with the stub agent as the agent command. The driver
// is PL1.2 (CORE-676) and does not exist yet, so this example runs the stub agent itself in a fixture repository, the
// way the driver will. PL1.2 replaces it with a test of the driver.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { STUB_AGENT, writeScenario } from "../support/stub-agent-scenario.js";

test("the stub agent plays its scenario in the work tree it is started in", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario({
    steps: [{ write: "src/feature.txt", content: "built\n" }, { print: "done\n" }],
    exit: 3,
  });
  onTestFinished(scenario.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(3);
  expect(result.stdout).toBe("done\n");
  expect(result.stderr).toBe("");
  expect(readFileSync(join(repo.dir, "src/feature.txt"), "utf8")).toBe("built\n");
  expect(repo.git("status", "--porcelain")).toBe("?? src/\n");
});

test("an unknown step stops the stub agent with exit code 2", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario({ steps: [{ delete: "README.md" } as never] });
  onTestFinished(scenario.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(2);
  expect(result.stderr).toBe('stub-agent: unknown step {"delete":"README.md"}\n');
  expect(repo.git("status", "--porcelain")).toBe("");
});

test.each([[Number.NaN], [Number.POSITIVE_INFINITY], [-1], [256]])(
  "exit code %s stops the stub agent with exit code 2",
  (exit) => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const scenario = writeScenario({ steps: [], exit });
    onTestFinished(scenario.cleanup);

    const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^stub-agent: bad exit code /);
  },
);
