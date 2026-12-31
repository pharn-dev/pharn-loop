// The configuration file .pharn/loop.json (PL1.9, CORE-698): read from the commit the run starts from, validated
// against the schema, and each of its values given on the command line instead wins over it. A run with no file at all
// is every other driver test.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { type Context, EXIT_OK, EXIT_STOPPED, EXIT_USAGE, type Io, main } from "../../src/cli.js";
import { CONFIG_PATH } from "../../src/config.js";
import { FILL_IN } from "../../src/init/config-file.js";
import {
  type CliResult,
  driverRepo,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  writeRunState,
} from "../support/driver-harness.js";
import { fakePharnGuard, GREEN_PHARN_GUARD } from "../support/fake-pharn-guard.js";
import { type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Remove the bug from code.txt";
const NO_BUG = "! grep -q bug code.txt";
const BUG = { write: "code.txt", content: "bug\n" };
const FIXED = { write: "code.txt", content: "fixed\n" };
/** Two turns: the first leaves the bug, the second fixes it. */
const TWO_TURNS: Scenario = { turns: [{ steps: [BUG] }, { steps: [FIXED] }] };

/**
 * The command line in the test process, as `runCli` runs it, but with no `--coverage` added: here the file may give it.
 */
async function cli(
  argv: readonly string[],
  repo: FixtureRepo,
  pharnGuard: readonly [string, ...string[]] = GREEN_PHARN_GUARD,
): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const context: Context = { cwd: repo.dir, env: repo.env, pharnGuard, home: repo.home };
  const code = await main(argv, io, context);
  return { code, stdout, stderr };
}

/** A fixture repository whose base commit holds code.txt and, when `config` is given, .pharn/loop.json with it. */
function repoWith(config?: unknown): FixtureRepo {
  const files: Record<string, string> = { "code.txt": "ok\n" };
  if (config !== undefined) files[CONFIG_PATH] = `${JSON.stringify(config, null, 2)}\n`;
  const repo = driverRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** The stub agent's command for `scenario`. */
function agentFor(scenario: Scenario): string {
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  return stubAgentCommand(stub.path);
}

/** A file that sets everything a run needs. */
function fullConfig(scenario: Scenario, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $schema: "https://raw.githubusercontent.com/pharn-dev/pharn-loop/main/schema/pharn-loop.v1.json",
    agentCommand: agentFor(scenario),
    // The last gate command writes the coverage report, as a project's tests do: the check needs it.
    gate: [NO_BUG, WRITES_COVERAGE],
    coverage: TEST_COVERAGE,
    ...extra,
  };
}

/** Nothing was made for a run that did not start: no run directory, no lock, no run branch. */
function expectNothingMade(repo: FixtureRepo): void {
  expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  expect(existsSync(join(repo.dir, ".git", "pharn-loop"))).toBe(false);
  expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
}

describe("a run set up by the file alone", () => {
  test("takes the agent, the gate, the coverage report and the cap from .pharn/loop.json at the base", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { maxIter: 2, agentTimeout: 5, gateTimeout: 7, gateFloor: 3 }));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.stderr).not.toContain("not used yet");
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).toContain(`config: ${CONFIG_PATH} at ${base}\n`);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state).toMatchObject({
      cap: 2,
      adapter: "command",
      gates: [NO_BUG, WRITES_COVERAGE],
      coverage: TEST_COVERAGE,
      junit: [],
      agentTimeoutMs: 5 * 60_000,
      entryTimeoutMs: 7 * 60_000,
      gateFloorMs: 3 * 60_000,
      stop: { stop: "green" },
    });
  });

  test("a file only in the work tree, not committed, is not read", async () => {
    const repo = repoWith();
    mkdirSync(join(repo.dir, ".pharn"));
    writeFileSync(join(repo.dir, CONFIG_PATH), JSON.stringify(fullConfig(TWO_TURNS)));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain(
      `pharn-loop: run needs --agent or --agent-command, or agent or agentCommand in ${CONFIG_PATH}\n`,
    );
    expectNothingMade(repo);
  });

  test("a run with no file and no --coverage asks for either", async () => {
    const repo = repoWith();
    const ran = await cli(["run", TASK, "--agent-command", "x", "--gate", "g"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain(`pharn-loop: run needs --coverage <report>, or coverage in ${CONFIG_PATH}`);
    expectNothingMade(repo);
  });

  test("a run with no file and no agent asks for either", async () => {
    const repo = repoWith();
    const ran = await cli(["run", TASK, "--gate", "g", "--coverage", "c"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain("pharn-loop: run needs --agent or --agent-command");
    expectNothingMade(repo);
  });
});

describe("the command line wins over the file", () => {
  test("--max-iter replaces maxIter", async () => {
    // One turn is not enough for TWO_TURNS: the file's cap would stop the run.
    const repo = repoWith(fullConfig(TWO_TURNS, { maxIter: 1 }));
    const ran = await cli(["run", TASK, "--max-iter", "3"], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(readRunState(repo, printedRunId(ran.stdout))).toMatchObject({ cap: 3, stop: { stop: "green" } });
  });

  test("--gate replaces the file's whole list of gate commands", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { gate: ["false"] }));
    const ran = await cli(["run", TASK, "--gate", NO_BUG, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(readRunState(repo, printedRunId(ran.stdout)).gates).toEqual([NO_BUG, WRITES_COVERAGE]);
  });

  test("--agent-command replaces the file's agent without a conflict between them", async () => {
    const repo = repoWith({ agent: "codex", gate: [NO_BUG, WRITES_COVERAGE], coverage: TEST_COVERAGE });
    const ran = await cli(["run", TASK, "--agent-command", agentFor(TWO_TURNS)], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(readRunState(repo, printedRunId(ran.stdout)).adapter).toBe("command");
  });

  test("a flag that is not valid is named as the flag, before the file is read", async () => {
    const repo = repoWith({ unknown: true });
    const ran = await cli(["run", TASK, "--max-iter", "0"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain('pharn-loop: --max-iter takes a whole number of agent turns, 1 to 100: "0"');
  });
});

describe("a file that is not valid", () => {
  test("an unknown key is an error that names the key and the base, and nothing is made for the run", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { maxIterations: 3 }));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stdout).toBe("");
    // The message only: the help is about the command line, not the file.
    expect(ran.stderr).toBe(`pharn-loop: ${CONFIG_PATH} at ${base}: unknown key "maxIterations"\n`);
    expectNothingMade(repo);
  });

  test("every reason is listed, one per line", async () => {
    const repo = repoWith({ maxIter: 0, gate: ["ok", 3], agent: "aider" });
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(
      [
        `pharn-loop: ${CONFIG_PATH} at ${base}: maxIter: takes 1 to 100, not 0`,
        `pharn-loop: ${CONFIG_PATH} at ${base}: gate[1]: is 3, not a string`,
        `pharn-loop: ${CONFIG_PATH} at ${base}: agent: takes one of claude-code, codex, not "aider"`,
        "",
      ].join("\n"),
    );
  });

  test("a file that is not JSON is an error", async () => {
    const repo = driverRepo({ "code.txt": "ok\n", [CONFIG_PATH]: "{ maxIter: 3 }\n" });
    onTestFinished(repo.cleanup);
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toMatch(/^pharn-loop: \.pharn\/loop\.json at [0-9a-f]+: not JSON: /);
    expectNothingMade(repo);
  });

  test("a file that sets agent and agentCommand is an error naming both", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { agent: "codex" }));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain("sets agent and agentCommand: set one");
  });

  test("a coverage report the gate cannot read is named as the file's key", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { coverage: "/tmp/lcov.info" }));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(
      `pharn-loop: ${CONFIG_PATH} at ${base}: coverage "/tmp/lcov.info": takes a path relative to the repository ` +
        "root, not an absolute one\n",
    );
    expectNothingMade(repo);
  });

  test.each([
    ["setup", { setup: "true\u0000" }],
    ["gate", { gate: ["true", "printf x\u0000"] }],
    ["agentCommand", { agentCommand: "agent\u0000 --headless" }],
    ["model", { model: "a\u0000b" }],
  ])("a NUL character in %s is an error before anything is made: no process takes one", async (key, extra) => {
    const repo = repoWith(fullConfig(TWO_TURNS, extra));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(`pharn-loop: ${CONFIG_PATH} at ${base}: ${key} holds a NUL character\n`);
    expectNothingMade(repo);
  });

  test.each([
    ["coverage", { coverage: `${FILL_IN}the lcov report` }],
    ["gate", { gate: ["true", `${FILL_IN}your test command`] }],
  ])("a %s still marked FILL IN by init is an error before anything is made", async (key, extra) => {
    const repo = repoWith(fullConfig(TWO_TURNS, extra));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(
      `pharn-loop: ${CONFIG_PATH} at ${base}: ${key} still holds the mark pharn-loop init left: fill it in\n`,
    );
    expectNothingMade(repo);
  });

  test("a JUnit glob is named as the file's key", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { junit: ["reports/*.xml"] }));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain(': junit "reports/*.xml": takes one file, not a glob\n');
  });
});

describe("the configuration a run reads, and the run's own edits to it", () => {
  test("a turn that rewrites .pharn/loop.json is judged with the base's copy, and the summary says so", async () => {
    // The base's file caps the run at one turn, with a gate the turn does not pass; the turn's copy would give five
    // turns and a gate that always passes.
    const agent = agentFor({
      steps: [
        { write: CONFIG_PATH, content: `${JSON.stringify({ maxIter: 5, gate: ["true", WRITES_COVERAGE] })}\n` },
        BUG,
      ],
    });
    const repo = repoWith({
      agentCommand: agent,
      gate: [NO_BUG, WRITES_COVERAGE],
      coverage: TEST_COVERAGE,
      maxIter: 1,
    });
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.cap).toBe(1);
    expect(state.gates).toEqual([NO_BUG, WRITES_COVERAGE]);
    expect(state.stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: `gate (iteration 1): ${JSON.stringify(NO_BUG)} exited 1`,
    });
    expect(state.steps.filter((step) => step.kind === "build" || step.kind === "fix")).toHaveLength(1);
    const edited = `the run changed ${CONFIG_PATH}: not read; the copy at ${base} configured the run\n`;
    expect(ran.stdout).toContain(`config: ${CONFIG_PATH} at ${base}\n`);
    expect(ran.stdout).toContain(edited);
    expect(ran.stdout).not.toContain("the run changed .pharn/ci.yml");
    const status = await cli(["status", state.id], repo);
    expect(status.stdout).toContain(`config: ${CONFIG_PATH} at ${base}\n${edited}`);
    // A last step that recorded no commit, as after a work tree git could not read: the edits of the commits before it
    // are still named, and the summary says how far it read.
    const steps = state.steps.map((step, index) =>
      index === state.steps.length - 1 ? { ...step, commit: null } : step,
    );
    const known = steps.findLast((step) => step.commit !== null)?.commit;
    const unread = { ...state, squash: null, steps };
    writeRunState(repo, unread);
    const partial = await cli(["status", state.id], repo);
    expect(partial.stdout).toContain(`config: ${CONFIG_PATH} at ${base}\n${edited}`);
    expect(partial.stdout).toContain(`config edits: read up to ${known}: the last step recorded none\n`);
  });

  test("with no file at the base, the run takes the command line's options only, and says so", async () => {
    const repo = repoWith();
    const base = repo.git("rev-parse", "HEAD").trim();
    // A file in the checkout, not committed, and one the turn writes: neither is read.
    const other = { maxIter: 7, gate: ["false"], coverage: "other.info", agentTimeout: 9 };
    mkdirSync(join(repo.dir, ".pharn"));
    writeFileSync(join(repo.dir, CONFIG_PATH), JSON.stringify(other));
    const agent = agentFor({ steps: [{ write: CONFIG_PATH, content: JSON.stringify(other) }, FIXED] });
    const argv = ["run", TASK, "--agent-command", agent, "--gate", NO_BUG, "--gate", WRITES_COVERAGE];
    const ran = await cli([...argv, "--coverage", TEST_COVERAGE, "--max-iter", "2"], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).toContain(`config: none at ${base}: the command line's options only\n`);
    expect(ran.stdout).toContain(
      `the run added ${CONFIG_PATH}: not read; there is none at ${base}: the command line's options configured the run\n`,
    );
    expect(ran.stdout).not.toContain(`the copy at ${base} configured the run`);
    expect(readRunState(repo, printedRunId(ran.stdout))).toMatchObject({
      cap: 2,
      gates: [NO_BUG, WRITES_COVERAGE],
      coverage: TEST_COVERAGE,
      agentTimeoutMs: 60 * 60_000,
      stop: { stop: "green" },
    });
  });

  test("a summary whose git cannot read the edits says so, and never skips the line", async () => {
    const repo = repoWith(fullConfig({ steps: [FIXED] }));
    const ran = await cli(["run", TASK], repo);
    const id = printedRunId(ran.stdout);
    const state = readRunState(repo, id);
    // The squash names a commit git does not have.
    writeRunState(repo, { ...state, squash: "0".repeat(40) });
    const status = await cli(["status", id], repo);
    expect(status.code).toBe(EXIT_OK);
    expect(status.stdout).toMatch(/\nconfig edits: cannot be read: .+\n/);
    // The line that says where the configuration came from stays.
    expect(status.stdout).toContain(`config: .pharn/loop.json at ${state.base}\n`);
  });

  test("a summary whose git cannot read the base says so, and still compares the edits", async () => {
    const repo = repoWith(fullConfig({ steps: [FIXED] }));
    const ran = await cli(["run", TASK], repo);
    const id = printedRunId(ran.stdout);
    const state = readRunState(repo, id);
    writeRunState(repo, { ...state, base: "0".repeat(40) });
    const status = await cli(["status", id], repo);
    expect(status.code).toBe(EXIT_OK);
    expect(status.stdout).toMatch(new RegExp(`\nconfig: cannot be read at ${"0".repeat(40)}: .+\n`));
    expect(status.stdout).not.toContain("config: none at");
  });
});

describe("gate files", () => {
  test.each([
    ["an absolute path", "/etc/ci.sh", "takes a pattern relative to the repository root"],
    ["a .. part", "../ci.sh", "takes a pattern with no empty, . or .. part"],
    ["a . part", "./ci.sh", "takes a pattern with no empty, . or .. part"],
    ["a trailing /", "scripts/", "takes a pattern with no empty, . or .. part"],
    ["pathspec magic", ":(icase)ci.sh", "takes a pattern that does not start with : or !"],
    ["a negation", "!ci.sh", "takes a pattern that does not start with : or !"],
    ["a backslash", "scripts\\ci.sh", "takes / as the separator, not \\"],
    ["**", "scripts/**/ci.sh", "takes * within a name, not **"],
    ["?", "ci?.sh", "takes * as its only wildcard"],
    ["a class", "ci[12].sh", "takes * as its only wildcard"],
    [
      "a .git part",
      ".git/x.sh",
      "takes a pattern with no .git part: no commit holds a file there, so it would match nothing. " +
        "A run compares the files in .git/hooks: keep a program to watch there, " +
        "under a name that does not end in .sample",
    ],
  ])("a pattern with %s is refused as the file's key, and nothing is made", async (_name, pattern, why) => {
    const repo = repoWith(fullConfig(TWO_TURNS, { gateFiles: ["ok.sh", pattern] }));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(`pharn-loop: ${CONFIG_PATH} at ${base}: gateFiles ${JSON.stringify(pattern)}: ${why}\n`);
    expectNothingMade(repo);
  });

  test("--gate-file is refused as the flag, and replaces the file's list", async () => {
    const repo = repoWith(fullConfig({ steps: [FIXED] }, { gateFiles: ["a.sh"] }));
    const refused = await cli(["run", TASK, "--gate-file", "../x"], repo);
    expect(refused.code).toBe(EXIT_USAGE);
    expect(refused.stderr).toContain('pharn-loop: --gate-file "../x": takes a pattern with no empty, . or .. part\n');
    const blank = await cli(["run", TASK, "--gate-file", " "], repo);
    expect(blank.stderr).toContain('pharn-loop: --gate-file " ": takes a pattern, not an empty one\n');
    const ran = await cli(["run", TASK, "--gate-file", "b.sh", "--gate-file", "c/*.sh"], repo);
    expect(ran.stdout).toContain("gate files: the default list and 2 from --gate-file\n");
    expect(readRunState(repo, printedRunId(ran.stdout)).watch.files.slice(-2)).toEqual(["b.sh", "c/*.sh"]);
  });

  test("more than 64 patterns are refused", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS));
    const flags = Array.from({ length: 65 }, (_, index) => ["--gate-file", `f${index}.sh`]).flat();
    const ran = await cli(["run", TASK, ...flags], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toContain("pharn-loop: run takes at most 64 --gate-file\n");
  });
});

describe("JUnit files", () => {
  test("each one the file names reaches pharn-guard as --junit, and the check's command names it", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const repo = repoWith(fullConfig(TWO_TURNS, { junit: ["reports/junit.xml", "reports/e2e.xml"] }));
    const ran = await cli(["run", TASK], repo, fake.argv);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.junit).toEqual(["reports/junit.xml", "reports/e2e.xml"]);
    expect(state.checker.command).toContain("--junit reports/junit.xml --junit reports/e2e.xml");
    const checks = fake.calls();
    expect(checks.length).toBeGreaterThan(0);
    for (const call of checks) {
      // Test integrity's mode and the strict policy come after them.
      expect(call.args.slice(-8, -4)).toEqual(["--junit", "reports/junit.xml", "--junit", "reports/e2e.xml"]);
    }
  });

  test("each path is passed on normalized: pharn-guard refuses a pattern with // in it", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const repo = repoWith(fullConfig(TWO_TURNS, { junit: ["reports//junit.xml", "./out/./e2e.xml"] }));
    const ran = await cli(["run", TASK], repo, fake.argv);
    expect(ran.code).toBe(EXIT_OK);
    expect(readRunState(repo, printedRunId(ran.stdout)).junit).toEqual(["reports/junit.xml", "out/e2e.xml"]);
    expect(fake.calls().at(-1)?.args.slice(-8, -4)).toEqual(["--junit", "reports/junit.xml", "--junit", "out/e2e.xml"]);
  });

  test("--junit on the command line replaces the file's", async () => {
    const fake = fakePharnGuard();
    onTestFinished(fake.cleanup);
    const repo = repoWith(fullConfig(TWO_TURNS, { junit: ["reports/junit.xml"] }));
    const ran = await cli(["run", TASK, "--junit", "out/tests.xml"], repo, fake.argv);
    expect(ran.code).toBe(EXIT_OK);
    expect(fake.calls().at(-1)?.args.slice(-6, -4)).toEqual(["--junit", "out/tests.xml"]);
  });
});

describe("planned keys", () => {
  test("are accepted, and the run says each one it was given is not used yet", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { protectedPaths: [".github/"] }));
    const ran = await cli(["run", TASK, "--allowed-path", "src/"], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stderr).toContain("pharn-loop: --allowed-path is accepted and not used yet: it is planned\n");
    expect(ran.stderr).toContain(
      `pharn-loop: protectedPaths in ${CONFIG_PATH} is accepted and not used yet: it is planned\n`,
    );
  });

  test("a run that stops is no different", async () => {
    const repo = repoWith(fullConfig({ steps: [BUG] }, { maxIter: 1, allowedPaths: ["src/"] }));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(readRunState(repo, printedRunId(ran.stdout)).stop).toMatchObject({ stop: "cap" });
  });
});

describe("the model", () => {
  /** A command template that prints the model it was given, then runs the stub agent for `scenario`. */
  function printsModel(scenario: Scenario): string {
    return `printf 'model=%s\\n' {model}; ${agentFor(scenario)}`;
  }

  /** What the build turn of the run's first iteration printed. */
  function firstTurn(repo: FixtureRepo, id: string): string {
    const build = readRunState(repo, id).steps.find((step) => step.kind === "build");
    return readFileSync(build?.transcript as string, "utf8");
  }

  test("the file's model reaches a command template as {model}, and run prints it", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { agentCommand: printsModel(TWO_TURNS), model: "file-model" }));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    expect(ran.stdout).toMatch(/\ngate: [^\n]+\nmodel: file-model\n/);
    expect(ran.stderr).not.toContain("not used yet");
    expect(readRunState(repo, id).model).toBe("file-model");
    expect(firstTurn(repo, id)).toContain("model=file-model\n");
  });

  test("--model on the command line wins over the file's", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { agentCommand: printsModel(TWO_TURNS), model: "file-model" }));
    const ran = await cli(["run", TASK, "--model", "cli model"], repo);
    expect(ran.code).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    expect(readRunState(repo, id).model).toBe("cli model");
    // Quoted as one word: the model is $3, never text of the command.
    expect(firstTurn(repo, id)).toContain("model=cli model\n");
  });

  // A file that ran before the model reached the agent still runs: its model is left out, and the run says so.
  test("a model the file's agentCommand has no {model} for is not used, and the run says so", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { model: "file-model" }));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).not.toContain("model:");
    expect(ran.stderr).toContain(`pharn-loop: model in ${CONFIG_PATH} is not used: agentCommand has no {model}\n`);
    expect(readRunState(repo, printedRunId(ran.stdout)).model).toBeNull();
  });

  test("the file's model is not read when the command line names the agent", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { agentCommand: printsModel(TWO_TURNS), model: "file-model" }));
    const ran = await cli(["run", TASK, "--agent-command", agentFor(TWO_TURNS)], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).not.toContain("model:");
    expect(ran.stderr).toContain(
      `pharn-loop: model in ${CONFIG_PATH} is not used: the command line names the agent: give --model for one\n`,
    );
    expect(readRunState(repo, printedRunId(ran.stdout)).model).toBeNull();
  });

  test("an --agent-command that names {model} takes no model from the file", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { model: "file-model" }));
    const ran = await cli(["run", TASK, "--agent-command", printsModel(TWO_TURNS)], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toMatch(
      /^pharn-loop: --agent-command names \{model\}, and no model is set: give --model\n\npharn-loop: a task in/,
    );
    expectNothingMade(repo);
  });

  test("--model with the file's agentCommand that has no {model} is refused, and nothing is made", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK, "--model", "cli-model"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(
      `pharn-loop: ${CONFIG_PATH} at ${base}: --model is set, and agentCommand has no {model}: ` +
        "put {model} where the agent takes its model\n",
    );
    expectNothingMade(repo);
  });

  test("a mismatch on the command line alone is a usage error before git is asked anything", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-repo-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...isolatedGitEnv(), GIT_CEILING_DIRECTORIES: tmpdir() };
    const ran = await runCli(["run", TASK, "--agent-command", "agent", "--model", "m"], dir, env);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toMatch(/^pharn-loop: --model is set, and --agent-command has no \{model\}: /);
    expect(ran.stderr).not.toContain("not inside a git work tree");
  });

  test("a file's agentCommand that names {model} with no model set is refused", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS, { agentCommand: printsModel(TWO_TURNS) }));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toBe(
      `pharn-loop: ${CONFIG_PATH} at ${base}: agentCommand names {model}, and no model is set: ` +
        `give --model, or model in ${CONFIG_PATH}\n`,
    );
    expectNothingMade(repo);
  });

  test("--model with an --agent-command that has no {model} is a usage error", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS));
    const ran = await cli(["run", TASK, "--agent-command", agentFor(TWO_TURNS), "--model", "m"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr).toMatch(
      /^pharn-loop: --model is set, and --agent-command has no \{model\}: put \{model\} where the agent takes its model\n\npharn-loop: a task in/,
    );
    expectNothingMade(repo);
  });

  test("a run without a model prints no model line, and its state holds none", async () => {
    const repo = repoWith(fullConfig(TWO_TURNS));
    const ran = await cli(["run", TASK], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).not.toContain("model:");
    expect(readRunState(repo, printedRunId(ran.stdout)).model).toBeNull();
  });
});
