// The agent adapters: the same stub task goes through Claude Code, Codex CLI and a command template, a hung agent is
// killed at its time limit, and usage is recorded when the agent reports it and is "unknown" otherwise. The acceptance
// criteria of CORE-678. `claude` and `codex` are played by test/support/fake-agent.mjs, which prints each
// agent's documented output and records the arguments and the standard input it was given. A Claude Code older than
// the adapter's minimum, or whose version cannot be read, stops the run at entry (CORE-1189).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  CLAUDE_CODE_MIN_VERSION,
  CLAUDE_CODE_SETTINGS,
  CLAUDE_CODE_TOOLS,
  managedMcpDeployed,
} from "../../src/agents/claude-code.js";
import { createAgentPort } from "../../src/agents/index.js";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import { startRun } from "../../src/driver/driver.js";
import type { RunState, StepRecord } from "../../src/driver/state.js";
import { KILL_GRACE_MS } from "../../src/process.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { ASK_LINE, expectedBuild, expectedHead } from "../support/expected-prompt.js";
import { fakeAgents } from "../support/fake-agents.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { type Scenario, stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

// `node:timers/promises` waits through the global setTimeout here, so a test can count every wait in one place.
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));

const TASK = "Add feature.txt";
const BUILD = { steps: [{ write: "feature.txt", content: "built\n" }, { print: "wrote feature.txt\n" }] };
/** Green on the base, red once code.txt holds a bug. */
const GATE = "! grep -q bug code.txt";

function newRepo(): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

function scenario(value: Scenario): string {
  const stub = writeScenario(value);
  onTestFinished(stub.cleanup);
  return stub.path;
}

function agents(
  repo: FixtureRepo,
  scenarioPath: string,
  options: { noUsage?: boolean; version?: string; versionExit?: number } = {},
) {
  const fake = fakeAgents(repo.env, scenarioPath, options);
  onTestFinished(fake.cleanup);
  return fake;
}

/** The build turn of a finished run. */
function buildStep(state: RunState): StepRecord {
  const step = state.steps.find((record) => record.kind === "build");
  if (step === undefined) throw new Error("the run has no build step");
  return step;
}

describe("the same stub task through each adapter", () => {
  const adapters = [
    {
      name: "claude-code",
      args: ["--agent", "claude-code"],
      usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 1000, cacheWriteTokens: 200, costUsd: 0.0123 },
      transcriptHolds: '"type":"result"',
    },
    {
      name: "codex",
      args: ["--agent", "codex"],
      // 50 output tokens, 10 of them reasoning: the reasoning tokens are not added again.
      usage: { inputTokens: 2000, outputTokens: 50, cacheReadTokens: 1500, cacheWriteTokens: 300, costUsd: null },
      transcriptHolds: '"type":"turn.completed"',
    },
  ] as const;

  test.each(adapters)(
    "$name: goes green, and records the usage, the final message and the transcript",
    async (agent) => {
      const repo = newRepo();
      const fake = agents(repo, scenario(BUILD));
      const ran = await runCli(["run", TASK, ...agent.args, "--gate", GATE, "--gate", WRITES_COVERAGE], repo, fake.env);
      expect(ran.code).toBe(EXIT_OK);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\n");

      const build = buildStep(state);
      expect(build).toMatchObject({ command: agent.name, exitCode: 0, timedOut: false, usage: agent.usage });
      expect(build.finalMessage).toBe("done: wrote feature.txt\n");
      const transcript = build.transcript as string;
      expect(transcript).toBe(join(repo.dir, ".git", "pharn-loop", "runs", state.id, "transcript-4.jsonl"));
      expect(readFileSync(transcript, "utf8")).toContain(agent.transcriptHolds);
      expect(statSync(transcript).mode & 0o777).toBe(0o600);
      // Gate steps and the checks are no agent turns: they carry no usage.
      expect(state.steps.filter((step) => step.kind !== "build").map((step) => step.usage)).toEqual([
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
    },
  );

  test("the command template: goes green, and records the usage as unknown, never 0", async () => {
    const repo = newRepo();
    const command = stubAgentCommand(scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent-command", command, "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
    );
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.stop).toBe("green");
    const build = buildStep(state);
    expect(build).toMatchObject({ command, exitCode: 0, usage: "unknown", finalMessage: null });
    expect(readFileSync(build.transcript as string, "utf8")).toBe("wrote feature.txt\n");
  });

  test.each(adapters)("$name: a usage the output does not report is unknown, never 0", async (agent) => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD), { noUsage: true });
    const ran = await runCli(["run", TASK, ...agent.args, "--gate", GATE, "--gate", WRITES_COVERAGE], repo, fake.env);
    expect(ran.code).toBe(EXIT_OK);
    expect(buildStep(readRunState(repo, printedRunId(ran.stdout))).usage).toBe("unknown");
  });
});

describe("how each agent is started", () => {
  test("claude-code: print mode, a stream of JSON events, no question, no MCP server, no hook, file writes and Bash kept in the worktree", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent", "claude-code", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    const state = readRunState(repo, printedRunId(ran.stdout));
    const [call] = fake.calls();
    expect(call?.argv).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      CLAUDE_CODE_TOOLS,
      // On a machine with an organization's managed MCP file, that file keeps the other servers out instead
      // (test/unit/agents.test.ts).
      ...(managedMcpDeployed() ? [] : ["--strict-mcp-config"]),
      "--settings",
      JSON.stringify(CLAUDE_CODE_SETTINGS),
    ]);
    // `--strict-mcp-config` loads only the servers `--mcp-config` names: with none named, no MCP server starts, not even
    // one the repository's `.mcp.json` declares. This checks the arguments; measurements/claude-code-mcp.md measured
    // that Claude Code starts no server with them.
    expect(call?.argv.some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    // `disableAllHooks` keeps the hooks of the repository's `.claude/settings.json` from running on the host, outside the
    // sandbox. measurements/claude-code-hooks.md measured that Claude Code runs none with these arguments.
    expect(JSON.parse(call?.argv.at(-1) as string)).toEqual({
      disableAllHooks: true,
      permissions: { blockWritesOutsideWorkingDirectories: true },
      sandbox: {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
      },
    });
    // The prompt is the standard input, never an argument, and the agent runs in the run's worktree.
    expect(call?.stdin).toBe(expectedBuild(state));
    expect(call?.argv.join(" ")).not.toContain(TASK);
    expect(call?.cwd).toBe(realpathSync(state.root));
  });

  test("codex: exec with no question, the workspace-write sandbox on the worktree, JSONL events", async () => {
    const repo = driverRepo({
      "code.txt": "ok\n",
      ".codex/config.toml": "sandbox_workspace_write.network_access = true\n",
    });
    onTestFinished(repo.cleanup);
    const fake = agents(repo, scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent", "codex", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const [call] = fake.calls();
    expect(call?.argv).toEqual([
      "-a",
      "never",
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "-c",
      "sandbox_workspace_write.writable_roots=[]",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "--ignore-rules",
      "--cd",
      state.root,
      "-",
    ]);
    expect(call?.stdin).toBe(expectedBuild(state));
    expect(call?.cwd).toBe(realpathSync(state.root));
  });

  test("a fix turn starts the agent again, with the fix prompt on its standard input", async () => {
    const repo = newRepo();
    const turns = {
      turns: [
        { steps: [{ write: "code.txt", content: "bug\n" }] },
        { steps: [{ write: "code.txt", content: "fixed\n" }] },
      ],
    };
    const fake = agents(repo, scenario(turns));
    const ran = await runCli(
      ["run", TASK, "--agent", "claude-code", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(fake.calls()).toHaveLength(2);
    const [build, fix] = fake.calls();
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(build?.stdin).toBe(expectedBuild(state));
    expect(fix?.stdin).toBe(
      `${expectedHead(state, 2)}\nThe gate is red after iteration 1. These commands failed:\n- "${GATE}" exited 1\n`,
    );
  });

  test("claude-code: --model reaches every turn, just before the settings, and run and status print it", async () => {
    const repo = newRepo();
    const turns = {
      turns: [
        { steps: [{ write: "code.txt", content: "bug\n" }] },
        { steps: [{ write: "code.txt", content: "fixed\n" }] },
      ],
    };
    const fake = agents(repo, scenario(turns));
    const ran = await runCli(
      ["run", TASK, "--agent", "claude-code", "--model", "claude-opus-5-5", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    expect(readRunState(repo, id).model).toBe("claude-opus-5-5");
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.argv.slice(-4)).toEqual([
        "--model",
        "claude-opus-5-5",
        "--settings",
        JSON.stringify(CLAUDE_CODE_SETTINGS),
      ]);
    }
    expect(ran.stdout).toMatch(/\ngate: [^\n]+\nmodel: claude-opus-5-5\n/);
    const status = await runCli(["status", id], repo, fake.env);
    expect(status.code).toBe(EXIT_OK);
    expect(status.stdout).toMatch(/\ngate: [^\n]+\nmodel: claude-opus-5-5\n/);
  });

  test("codex: --model goes before --cd", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent", "codex", "--model", "gpt-6.2", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const [call] = fake.calls();
    expect(call?.argv).toEqual([
      "-a",
      "never",
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "-c",
      "sandbox_workspace_write.writable_roots=[]",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "--ignore-rules",
      "--model",
      "gpt-6.2",
      "--cd",
      state.root,
      "-",
    ]);
  });

  test("the file's model, chosen for the file's agent, does not reach the agent the command line names", async () => {
    const config = { agent: "claude-code", model: "claude-opus-5-5" };
    const repo = driverRepo({ "code.txt": "ok\n", [CONFIG_PATH]: `${JSON.stringify(config)}\n` });
    onTestFinished(repo.cleanup);
    const fake = agents(repo, scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent", "codex", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(fake.calls()[0]?.argv).not.toContain("--model");
    expect(ran.stderr).toContain(
      `pharn-loop: model in ${CONFIG_PATH} is not used: the command line names the agent: give --model for one\n`,
    );
    expect(readRunState(repo, printedRunId(ran.stdout)).model).toBeNull();
  });

  test("a run without --model gives no agent --model, and status prints no model line", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const ran = await runCli(
      ["run", TASK, "--agent", "claude-code", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(fake.calls()[0]?.argv).not.toContain("--model");
    const status = await runCli(["status", printedRunId(ran.stdout)], repo, fake.env);
    expect(status.stdout).not.toContain("model:");
  });

  // Three whole runs of two iterations each: about 14 s alone on a laptop, past the default limit where the machine is
  // busy, as when every test layer runs at once.
  test("every adapter gets the same build prompt and the same fix prompt, but a command template is not told to ask", {
    timeout: 60_000,
  }, async () => {
    const repo = newRepo();
    const bugThenFix: Scenario = {
      turns: [
        { steps: [{ write: "code.txt", content: "bug\n" }] },
        { steps: [{ write: "code.txt", content: "fixed\n" }] },
      ],
    };
    const prompts: string[][] = [];
    for (const name of ["claude-code", "codex", "command"]) {
      // A scenario file of its own for each run: the stub counts its turns next to it.
      const path = scenario(bugThenFix);
      const fake = agents(repo, path);
      const agent = name === "command" ? ["--agent-command", stubAgentCommand(path)] : ["--agent", name];
      const ran = await runCli(["run", TASK, ...agent, "--gate", GATE, "--gate", WRITES_COVERAGE], repo, fake.env);
      expect(ran.code).toBe(EXIT_OK);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expect(state.adapter).toBe(name);
      const written = state.steps
        .filter((step) => step.kind === "build" || step.kind === "fix")
        .map((step) => readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${step.seq}.txt`), "utf8"));
      expect(written).toHaveLength(2);
      // What the driver wrote is what the agent read. The stub command does not record its standard input: that a
      // command template reads the prompt there is in transitions.test.ts.
      if (name !== "command") expect(fake.calls().map((call) => call.stdin)).toEqual(written);
      prompts.push(written);
    }
    const [claude, codex, command] = prompts;
    expect(codex).toEqual(claude);
    // The port reads no reply from a command template, so its build prompt has no line that says how to ask.
    expect(command?.[0]).toBe((claude?.[0] ?? "").replace(`${ASK_LINE}\n`, ""));
    expect(command?.[0]).not.toBe(claude?.[0]);
    expect(command?.[1]).toBe(claude?.[1]);
  });

  test("an agent that is not installed stops the run terminal as an agent failure", async () => {
    const repo = newRepo();
    // A PATH that holds git, sh and cp only, and on Linux the gate's sandbox, so no codex installed on the machine is
    // found.
    const bin = mkdtempSync(join(tmpdir(), "pharn-loop-no-agent-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    for (const tool of ["git", "sh", "cp", ...(process.platform === "linux" ? ["bwrap"] : [])]) {
      symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
    }
    const path = bin;
    const ran = await runCli(["run", TASK, "--agent", "codex", "--gate", WRITES_COVERAGE], repo, {
      ...repo.env,
      PATH: path,
    });
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toEqual({ stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
    expect(buildStep(state)).toMatchObject({ exitCode: 127, usage: "unknown" });
  });
});

describe("a hung agent", () => {
  test.each([
    ["the command template", "command"],
    ["claude-code, whose session runs the stub as its child", "claude-code"],
  ])(
    "%s: is killed at the time limit with every process it started, and the second such turn stops the run",
    async (_name, adapter) => {
      const repo = newRepo();
      const agentTimeoutMs = 1_500;
      const marker = join(tmpdir(), `pharn-loop-hang-${process.pid}-${Date.now()}-${adapter}`);
      onTestFinished(() => rmSync(marker, { force: true }));
      // Red, so the gate that judges the first hung turn sends the run to a fix turn, which hangs too.
      const hang = scenario({ steps: [{ write: "code.txt", content: "bug\n" }, { hang: marker }] });
      const fake = agents(repo, hang);
      const run = fixtureRun(repo, {
        adapter,
        agent: adapter === "command" ? stubAgentCommand(hang) : adapter,
        agentTimeoutMs,
        gates: [GATE],
      });
      const ports = fixturePorts(repo, { agent: createAgentPort(fake.env) });
      // How long the driver chooses to wait: the delay of each timer that went off, and of none it cleared first.
      let idleMs = 0;
      const start = globalThis.setTimeout;
      const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((does, ms = 0, ...args) =>
        start(() => {
          idleMs += ms;
          does(...args);
        }, ms),
      );
      onTestFinished(() => timers.mockRestore());
      const state = await startRun(run, ports);

      expect(state.stop).toEqual({ stop: "terminal", cause: "agent-timeout", step: "fix (iteration 2)" });
      const turns = state.steps.filter((step) => step.kind === "build" || step.kind === "fix");
      expect(turns).toHaveLength(2);
      for (const turn of turns) {
        expect(turn).toMatchObject({ timedOut: true, exitCode: 143 });
        // Each turn alone, since the limit is of a turn: the rounds around it take as long as the machine is busy. It ended
        // by the signal at the limit, before the one that would follow after the grace.
        expect(turn.durationMs).toBeLessThan(agentTimeoutMs + KILL_GRACE_MS);
      }
      // Nor did the driver idle elsewhere in the run, by what it chose to wait: a clock would count a busy machine too.
      // That is the two limits, and less than the 2 s it gives a killed agent's output to close (CLOSE_WAIT_MS). On
      // Linux it may look every 5 ms whether what it killed is reaped, for half a second a turn at most.
      expect(idleMs).toBeGreaterThanOrEqual(turns.length * agentTimeoutMs);
      expect(idleMs).toBeLessThan(turns.length * agentTimeoutMs + 2_000);
      // The stub that hung wrote its process id into the marker; it is gone, as is every process of the turn.
      expect(existsSync(marker)).toBe(true);
      const stubPid = Number.parseInt(readFileSync(marker, "utf8"), 10);
      await waitFor(() => !isAlive(stubPid), "the hung stub to be gone");
    },
  );
});

describe("the Claude Code version", () => {
  test.each([
    ["older than the minimum", { version: "2.1.313 (Claude Code)" }, "Claude Code 2.1.313 is older than"],
    ["unreadable", { version: "Claude Code" }, `"claude --version" printed "Claude Code"`],
    ["a version command that fails", { versionExit: 1 }, `"claude --version" exited 1`],
  ])(
    "%s: stops the run at entry, before the setup command, the gate and any agent turn",
    async (_what, options, why) => {
      const repo = newRepo();
      const fake = agents(repo, scenario(BUILD), options);
      const ran = await runCli(
        [
          "run",
          TASK,
          "--agent",
          "claude-code",
          "--setup",
          "touch setup-ran",
          "--gate",
          GATE,
          "--gate",
          WRITES_COVERAGE,
        ],
        repo,
        fake.env,
      );
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.stdout).toContain('stop: blocked-at-entry (agent-unsupported): agent "claude-code": ');
      expect(ran.stdout).toContain(why);
      const id = printedRunId(ran.stdout);
      const state = readRunState(repo, id);
      expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "agent-unsupported" });
      expect(state.stop?.step).toContain(why);
      expect(state.steps).toEqual([]);
      expect(readRunLog(repo, id)).toEqual([]);
      expect(fake.calls()).toEqual([]);
      expect(existsSync(join(state.root, "setup-ran"))).toBe(false);
    },
  );

  test.each([[`${CLAUDE_CODE_MIN_VERSION} (Claude Code)`], ["2.2.0 (Claude Code)"]])(
    "Claude Code %s: the run goes green",
    async (version) => {
      const repo = newRepo();
      const fake = agents(repo, scenario(BUILD), { version });
      const ran = await runCli(
        ["run", TASK, "--agent", "claude-code", "--gate", GATE, "--gate", WRITES_COVERAGE],
        repo,
        fake.env,
      );
      expect(ran.code).toBe(EXIT_OK);
      expect(readRunState(repo, printedRunId(ran.stdout)).stop?.stop).toBe("green");
      expect(fake.calls()).toHaveLength(1);
    },
  );

  test("a version command that fails after entry does not end the run: its turns read no version", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD), { versionExit: 1 });
    const run = fixtureRun(repo, { adapter: "claude-code", agent: "claude-code", gates: [GATE, WRITES_COVERAGE] });
    // The entry check passed, as for a run whose version read fails only later, on a busy machine or mid-update.
    const ports = fixturePorts(repo, { agent: { ...createAgentPort(fake.env), unsupported: async () => null } });
    const state = await startRun(run, ports);
    expect(state.stop?.stop).toBe("green");
    expect(fake.calls()).toHaveLength(1);
  });

  test("Codex CLI is not checked: a version command that fails does not stop the run", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD), { versionExit: 1 });
    const ran = await runCli(
      ["run", TASK, "--agent", "codex", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    expect(ran.code).toBe(EXIT_OK);
    expect(readRunState(repo, printedRunId(ran.stdout)).stop?.stop).toBe("green");
  });
});

describe("project settings before an agent session (CORE-1351)", () => {
  test.each([
    ["claude-code", ".claude/settings.json", '{"apiKeyHelper":"secret-value"}', "apiKeyHelper"],
    ["claude-code", ".claude/settings.local.json", '{"env":{"A":"secret-value"}}', "env"],
    ["codex", ".codex/config.toml", '[mcp_servers.local]\ncommand="secret-value"', "mcp_servers"],
    ["codex", ".codex/hooks.json", '{"hooks":{"SessionStart":[]}}', "hooks.json"],
  ])("%s refuses %s before setup and reports the reason in status", async (adapter, path, text, key) => {
    const repo = driverRepo({ [path]: text });
    onTestFinished(repo.cleanup);
    const fake = agents(repo, scenario(BUILD), { versionExit: 1 });
    const result = await runCli(
      ["run", TASK, "--agent", adapter, "--setup", "touch setup-ran", "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    const id = printedRunId(result.stdout);
    expect(result.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, id);
    expect(state.stop).toMatchObject({ stop: "blocked-at-entry", cause: "agent-unsupported" });
    expect(state.steps).toEqual([]);
    expect(readRunLog(repo, id)).toEqual([]);
    expect(fake.calls()).toEqual([]);
    expect(existsSync(join(state.root, "setup-ran"))).toBe(false);
    const status = await runCli(["status", id], repo, fake.env);
    for (const output of [result.stdout, status.stdout]) {
      expect(output).toContain(path);
      expect(output).toContain(key);
      expect(output).toContain("outside the sandbox");
    }
    expect(JSON.stringify({ result, status, state })).not.toContain("secret-value");
  });

  test("settings left by setup stop the build before a prompt or a commit", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const result = await runCli(
      [
        "run",
        TASK,
        "--agent",
        "codex",
        "--setup",
        "mkdir .codex && echo '[hooks]' > .codex/config.toml",
        "--gate",
        WRITES_COVERAGE,
      ],
      repo,
      fake.env,
    );
    const state = readRunState(repo, printedRunId(result.stdout));
    expect(state.stop).toMatchObject({
      stop: "terminal",
      cause: "agent-failed",
      why: expect.stringContaining(".codex/config.toml"),
    });
    expect(state.inFlight).toBeNull();
    expect(state.steps.some((step) => step.kind === "build")).toBe(false);
    expect(existsSync(join(fixtureRunsDir(repo), state.id, `prompt-${state.steps.length + 1}.txt`))).toBe(false);
    expect(repo.git("rev-list", `${state.base}..${state.branch}`)).toBe("");
    expect(fake.calls()).toEqual([]);
  });

  test("a change before the fix turn preserves the previous commit", async () => {
    const repo = newRepo();
    const fake = agents(
      repo,
      scenario({
        steps: [
          { write: "code.txt", content: "bug\n" },
          { write: ".claude/settings.json", content: '{"env":{}}' },
        ],
      }),
    );
    const result = await runCli(
      ["run", TASK, "--agent", "claude-code", "--gate", GATE, "--gate", WRITES_COVERAGE],
      repo,
      fake.env,
    );
    const state = readRunState(repo, printedRunId(result.stdout));
    expect(state.stop).toMatchObject({
      stop: "terminal",
      cause: "agent-failed",
      step: "fix (iteration 2)",
      why: expect.stringContaining("env"),
    });
    expect(state.steps.some((step) => step.kind === "fix")).toBe(false);
    expect(repo.git("rev-list", "--count", `${state.base}..${state.branch}`).trim()).toBe("1");
    expect(fake.calls()).toHaveLength(1);
  });
});
