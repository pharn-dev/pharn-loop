// Driver tests start the real driver against a fixture repository, with the stub agent as the agent command. The driver
// is PL1.2 (CORE-676) and does not exist yet, so this example runs the stub agent itself in a fixture repository, the
// way the driver will. PL1.2 replaces it with a test of the driver.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

/** Writes `text` as a scenario file as it is, so a test can hand the stub agent a scenario that is not valid. */
function writeRawScenario(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-scenario-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "scenario.json");
  writeFileSync(path, text);
  return path;
}

test.each([
  ["not JSON", "not json", /^stub-agent: cannot read the scenario: /],
  ["null", "null", /^stub-agent: the scenario is not a JSON object\n$/],
  ["a list", "[]", /^stub-agent: the scenario is not a JSON object\n$/],
  ["steps that are not a list", '{"steps":{}}', /^stub-agent: "steps" is not a list: \{\}\n$/],
  ["a null step", '{"steps":[null]}', /^stub-agent: unknown step null\n$/],
])("a scenario that is %s stops the stub agent with exit code 2", (_name, text, stderr) => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, writeRawScenario(text)], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(stderr);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("a missing scenario file stops the stub agent with exit code 2", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, join(repo.dir, "no-such-scenario.json")], {
    cwd: repo.dir,
    encoding: "utf8",
  });

  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(/^stub-agent: cannot read the scenario: /);
});

test.each([
  ["a bad step", { steps: [{ write: "a.txt", content: "a\n" }, { delete: "README.md" } as never] }],
  ["a bad exit code", { steps: [{ write: "a.txt", content: "a\n" }, { print: "done\n" }], exit: -1 }],
])("a scenario with %s runs none of its steps", (_name, scenarioValue) => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario(scenarioValue);
  onTestFinished(scenario.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("a write path outside the working directory stops the stub agent with exit code 2", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const outside = join(dirname(repo.dir), `${basename(repo.dir)}-escape.txt`);
  onTestFinished(() => rmSync(outside, { force: true }));

  for (const path of [`../${basename(outside)}`, outside, "", ".", "src/../.."]) {
    const scenario = writeScenario({ steps: [{ write: path, content: "escaped\n" }] });
    onTestFinished(scenario.cleanup);

    const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

    expect(result.status, path).toBe(2);
    expect(result.stderr, path).toBe(`stub-agent: write path outside the working directory ${JSON.stringify(path)}\n`);
  }
  expect(existsSync(outside)).toBe(false);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("a write path whose name starts with two dots stays inside the working directory", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario({ steps: [{ write: "..config/settings.txt", content: "kept\n" }] });
  onTestFinished(scenario.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(0);
  expect(readFileSync(join(repo.dir, "..config/settings.txt"), "utf8")).toBe("kept\n");
});
