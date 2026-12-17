// The stub agent's own tests. It plays a headless coding agent in the work tree it is started in, so the driver tests in
// this directory run the real driver without a model.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { STUB_AGENT, turnsPlayed, writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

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

test("a writeHex step writes to the path its bytes give, in a directory it creates", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const path = "src/café.js";
  const scenario = writeScenario({ steps: [{ writeHex: Buffer.from(path).toString("hex"), content: "built\n" }] });
  onTestFinished(scenario.cleanup);

  const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(0);
  expect(readFileSync(join(repo.dir, path), "utf8")).toBe("built\n");
});

test("a writeHex path that is not hex, holds a NUL or leaves the working directory stops the stub agent", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const hex = (path: string): string => Buffer.from(path).toString("hex");
  const cases: [string, string][] = [
    ["src/a.js", "not in hex"],
    ["abc", "not in hex"],
    [hex("a\0b.js"), "outside the working directory, or holding a NUL"],
    [hex("../escape.js"), "outside the working directory, or holding a NUL"],
    [hex("/tmp/escape.js"), "outside the working directory, or holding a NUL"],
    [hex("src/../.."), "outside the working directory, or holding a NUL"],
  ];
  for (const [writeHex, why] of cases) {
    const scenario = writeScenario({ steps: [{ writeHex, content: "escaped\n" }] });
    onTestFinished(scenario.cleanup);

    const result = spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

    expect(result.status, writeHex).toBe(2);
    expect(result.stderr, writeHex).toBe(`stub-agent: writeHex path ${why} ${JSON.stringify(writeHex)}\n`);
  }
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("each start plays the next turn, the last turn repeats, and every start is counted", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario({
    turns: [{ steps: [{ write: "turn.txt", content: "one\n" }], exit: 1 }, { steps: [{ print: "two\n" }] }],
  });
  onTestFinished(scenario.cleanup);
  const start = () => spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, encoding: "utf8" });

  expect(start().status).toBe(1);
  expect(readFileSync(join(repo.dir, "turn.txt"), "utf8")).toBe("one\n");
  for (let index = 0; index < 2; index++) {
    const result = start();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("two\n");
  }
  expect(turnsPlayed(scenario.path)).toBe(3);
});

test("a scenario with steps is counted too", () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const scenario = writeScenario({ steps: [] });
  onTestFinished(scenario.cleanup);

  expect(turnsPlayed(scenario.path)).toBe(0);
  spawnSync(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir });
  expect(turnsPlayed(scenario.path)).toBe(1);
});

test.each([
  [
    "turns next to steps",
    '{"turns":[{}],"steps":[]}',
    /^stub-agent: a scenario has "turns", or "steps" and "exit", not both\n$/,
  ],
  ["turns that are empty", '{"turns":[]}', /^stub-agent: "turns" is not a non-empty list: \[\]\n$/],
  ["a turn that is not an object", '{"turns":[1]}', /^stub-agent: a turn is not a JSON object: 1\n$/],
  ["a bad step in a later turn", '{"turns":[{},{"steps":[{"x":1}]}]}', /^stub-agent: unknown step \{"x":1\}\n$/],
  [
    "a step that both prints and hangs",
    '{"steps":[{"print":"ok","hang":"marker"}]}',
    /^stub-agent: a step has more than one of "write", "writeHex", "print", "hang", "mark", "await": \{"print":"ok","hang":"marker"\}\n$/,
  ],
  [
    "a relative mark marker",
    '{"steps":[{"mark":"marker"}]}',
    /^stub-agent: mark marker path is not absolute "marker"\n$/,
  ],
  [
    "a relative await marker",
    '{"steps":[{"await":"marker"}]}',
    /^stub-agent: await marker path is not absolute "marker"\n$/,
  ],
  [
    "a relative hang marker",
    '{"steps":[{"hang":"marker"}]}',
    /^stub-agent: hang marker path is not absolute "marker"\n$/,
  ],
])("a scenario with %s stops the stub agent with exit code 2 and is not counted", (_name, text, stderr) => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const path = writeRawScenario(text);

  const result = spawnSync(process.execPath, [STUB_AGENT, path], { cwd: repo.dir, encoding: "utf8" });

  expect(result.status).toBe(2);
  expect(result.stderr).toMatch(stderr);
  expect(turnsPlayed(path)).toBe(0);
});

test("a hang step writes its marker with the stub's process id and waits until the stub is killed", async () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const marker = join(mkdtempSync(join(tmpdir(), "pharn-loop-marker-")), "started");
  onTestFinished(() => rmSync(dirname(marker), { recursive: true, force: true }));
  const scenario = writeScenario({ steps: [{ hang: marker }, { write: "never.txt", content: "x\n" }] });
  onTestFinished(scenario.cleanup);

  const child = spawn(process.execPath, [STUB_AGENT, scenario.path], { cwd: repo.dir, stdio: "ignore" });
  const exited = once(child, "exit");
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") !== "");
  expect(readFileSync(marker, "utf8")).toBe(`${child.pid}\n`);
  expect(child.exitCode).toBeNull();

  child.kill("SIGKILL");
  const [code, signal] = await exited;
  expect([code, signal]).toEqual([null, "SIGKILL"]);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("two stubs that each mark and then await the other's marker both go on, so both ran at once", async () => {
  const repo = createFixtureRepo();
  onTestFinished(repo.cleanup);
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-marker-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const [a, b] = [join(dir, "a"), join(dir, "b")];
  const first = writeScenario({ steps: [{ mark: a }, { await: b }, { print: "a done\n" }] });
  const second = writeScenario({ steps: [{ mark: b }, { await: a }, { print: "b done\n" }] });
  onTestFinished(first.cleanup);
  onTestFinished(second.cleanup);

  const start = (path: string) => {
    const child = spawn(process.execPath, [STUB_AGENT, path], { cwd: repo.dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    // `close`, not `exit`: output can still arrive after the process has exited.
    return once(child, "close").then(([code]) => ({ code, out, pid: child.pid }));
  };
  const [ranA, ranB] = await Promise.all([start(first.path), start(second.path)]);

  expect(ranA).toMatchObject({ code: 0, out: "a done\n" });
  expect(ranB).toMatchObject({ code: 0, out: "b done\n" });
  expect(readFileSync(a, "utf8")).toBe(`${ranA.pid}\n`);
  expect(readFileSync(b, "utf8")).toBe(`${ranB.pid}\n`);
});
