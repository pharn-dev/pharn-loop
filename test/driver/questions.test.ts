// A build turn can answer with questions when the task is unclear: the acceptance criteria of CORE-791, on the
// real driver. `claude` and `codex` are played by test/support/fake-agent.mjs with `rawMessage`, so the agent's final
// message is what the stub agent prints, as it is. How a reply is read is in test/unit/reply.test.ts, E13 and A1 in
// test/unit/machine.test.ts.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, onTestFinished, test } from "vitest";
import { CLAUDE_CODE_MIN_VERSION } from "../../src/agents/claude-code.js";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE, main } from "../../src/cli.js";
import { iterationsRef } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import { lockPath } from "../../src/lock.js";
import {
  CI_LINES,
  configLines,
  driverRepo,
  fixtureRunsDir,
  gateSandboxLine,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  swapLines,
  testFirstLines,
  testIntegrityLines,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { expectedBuild } from "../support/expected-prompt.js";
import { fakeAgents } from "../support/fake-agents.js";
import { fakePharnGuard } from "../support/fake-pharn-guard.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import {
  type Scenario,
  shellQuote,
  stubAgentCommand,
  type Turn,
  turnsPlayed,
  writeScenario,
} from "../support/stub-agent-scenario.js";

const TASK = "Add a rate limit";
const QUESTIONS = ["Which route?", "Per user or per IP?"];
const REPLY = JSON.stringify({ questions: QUESTIONS });
const ANSWERS = "Only /login, per IP";

/** A build turn that changes no file and replies with the questions. */
const ASK: Turn = { steps: [{ print: `${REPLY}\n` }] };
/** A build turn that writes the change and says so in prose. */
const BUILD: Turn = { steps: [{ write: "feature.txt", content: "built\n" }, { print: "wrote feature.txt\n" }] };

const ADAPTERS = [["claude-code"], ["codex"]] as const;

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

/** `claude` and `codex` playing `scenarioPath`, each with the stub's output as its whole final message. */
function agents(repo: FixtureRepo, scenarioPath: string) {
  const fake = fakeAgents(repo.env, scenarioPath, { rawMessage: true });
  onTestFinished(fake.cleanup);
  return fake;
}

/** Starts a run of TASK with the agent `adapter`, the gate writing the coverage report, and `extra` options. */
async function start(repo: FixtureRepo, env: NodeJS.ProcessEnv, adapter = "claude-code", extra: string[] = []) {
  const ran = await runCli(["run", TASK, "--agent", adapter, "--gate", WRITES_COVERAGE, ...extra], repo, env);
  return { ran, id: printedRunId(ran.stdout) };
}

/** What `run`, `answer` and `status` print about a run that stopped on its questions and takes answers. */
function questionLines(id: string): string {
  return (
    `questions:\n${QUESTIONS.map((question) => `- ${question}\n`).join("")}` +
    `answer, in the background as run: pharn-loop answer ${id} "<answers>" (or --answer-file <file>, or - for standard input)\n`
  );
}

/** The state file's text, to show a refused command changed nothing. */
function stateText(repo: FixtureRepo, id: string): string {
  return readFileSync(join(fixtureRunsDir(repo), id, "state.json"), "utf8");
}

/** The commits on the run's branch after its base. */
function commitsOf(repo: FixtureRepo, state: RunState): string {
  return repo.git("rev-list", `${state.base}..${state.branch}`);
}

describe("AC1: a build turn that replies with questions stops the run needs-person (task-unclear)", () => {
  test.each(ADAPTERS)("%s: no commit, the questions recorded, and run and status print them", async (adapter) => {
    const repo = newRepo();
    const fake = agents(repo, scenario(ASK));
    const { ran, id } = await start(repo, fake.env, adapter);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, id);
    expect(state.stop).toEqual({ stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" });
    expect(state.answers).toBeNull();
    // The turn that asked is not committed: the branch is still the base.
    expect(commitsOf(repo, state)).toBe("");
    const build = state.steps.at(-1);
    expect(build).toMatchObject({ kind: "build", iteration: 1, exitCode: 0, questions: QUESTIONS, commit: state.base });
    // Not committed, so not compared with the base either.
    expect(build?.gateChanges).toBeNull();
    expect(build?.finalMessage).toBe(`${REPLY}\n`);
    expect(readRunLog(repo, id).at(-1)?.questions).toEqual(QUESTIONS);
    // No gate round ran after it.
    expect(state.steps.map((step) => step.kind)).toEqual(["entry", "check", "build"]);

    expect(ran.stdout).toContain(`stop: needs-person (task-unclear): build (iteration 1)\n`);
    expect(ran.stdout.endsWith(questionLines(id))).toBe(true);
    const status = await runCli(["status", id], repo);
    expect(status.code).toBe(EXIT_OK);
    expect(status.stdout.endsWith(`stop: needs-person (task-unclear): build (iteration 1)\n${questionLines(id)}`)).toBe(
      true,
    );
  });

  test("a question's control characters are shown escaped", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ steps: [{ print: JSON.stringify({ questions: ["Clear \u001b[2J it?"] }) }] }));
    const { id } = await start(repo, fake.env);
    const status = await runCli(["status", id], repo);
    expect(status.stdout).toContain("questions:\n- Clear \\u001b[2J it?\n");
    expect(status.stdout).not.toContain("\u001b");
  });
});

describe("AC2: answer adds a person's answers to the run's state and runs the build turn again", () => {
  test.each(ADAPTERS)(
    "%s: the next build prompt holds the questions and the answers, and the run goes green",
    async (adapter) => {
      const repo = newRepo();
      const scenarioPath = scenario({ turns: [ASK, BUILD] });
      const fake = agents(repo, scenarioPath);
      const { id } = await start(repo, fake.env, adapter);

      const answered = await runCli(["answer", id, ANSWERS], repo, fake.env);
      expect(answered.code).toBe(EXIT_OK);
      const state = readRunState(repo, id);
      expect(state.stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
      expect(state.answers).toEqual({ questions: QUESTIONS, text: ANSWERS });
      expect(answered.stdout).toBe(
        `stop: green (gate-passed): gate (iteration 1)\nbranch: ${state.branch}\nworktree: ${state.root}\n${CI_LINES}squash: ${state.squash}\n` +
          testIntegrityLines(state) +
          gateSandboxLine(state) +
          configLines(state) +
          testFirstLines(state) +
          swapLines(state),
      );

      const calls = fake.calls();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.stdin).toBe(expectedBuild(state));
      expect(calls[1]?.stdin).toContain(
        `${TASK}\n\nQuestions:\n- Which route?\n- Per user or per IP?\nAnswers:\n${ANSWERS}\n\n`,
      );
      // The turn that asked is not an iteration: the build turn after the answers is iteration 1 again.
      expect(state.steps.map((step) => `${step.kind} ${step.iteration}`)).toEqual([
        "entry 0",
        "check 0",
        "build 1",
        "build 1",
        "gate 1",
        "check 1",
      ]);
      expect(turnsPlayed(scenarioPath)).toBe(2);
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\n");
    },
  );

  test.each([
    ["--answer-file", "file"],
    ["-", "stdin"],
  ] as const)("the answers can come from %s, read as a task is", async (_how, from) => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
    const { id } = await start(repo, fake.env);
    let answered: Awaited<ReturnType<typeof runCli>>;
    if (from === "file") {
      writeFileSync(join(repo.dir, "answers.md"), Buffer.from(`﻿${ANSWERS}\r\n`));
      answered = await runCli(["answer", id, "--answer-file", "answers.md"], repo, fake.env);
    } else {
      answered = await runCli(["answer", id, "-"], repo, fake.env, undefined, `${ANSWERS}\n`);
    }
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id).answers).toEqual({ questions: QUESTIONS, text: ANSWERS });
  });

  test("answers that cannot be read are a usage error, and the run is unchanged", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(ASK));
    const { id } = await start(repo, fake.env);
    const before = stateText(repo, id);
    const missing = await runCli(["answer", id, "--answer-file", "nope.md"], repo, fake.env);
    expect(missing.code).toBe(EXIT_USAGE);
    expect(missing.stderr).toContain('pharn-loop: --answer-file "nope.md": cannot read it');
    const blank = await runCli(["answer", id, "-"], repo, fake.env, undefined, "\n\n");
    expect(blank.code).toBe(EXIT_USAGE);
    expect(blank.stderr).toContain("pharn-loop: answer needs the answers: standard input holds none");
    expect(stateText(repo, id)).toBe(before);
  });

  test("the questions and the answers reach no commit: neither the squash nor the iterations", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
    const { id } = await start(repo, fake.env);
    expect((await runCli(["answer", id, ANSWERS], repo, fake.env)).code).toBe(EXIT_OK);
    const state = readRunState(repo, id);
    for (const tip of [state.branch, iterationsRef(id)]) {
      const log = repo.git("log", "-p", `${state.base}..${tip}`);
      expect(log).not.toBe("");
      for (const text of [...QUESTIONS, ANSWERS, "Answers:"]) expect(log).not.toContain(text);
    }
  });
});

describe("AC3: a clear task costs one session before the gate", () => {
  test.each(ADAPTERS)("%s: one agent turn, then the gate", async (adapter) => {
    const repo = newRepo();
    const scenarioPath = scenario(BUILD);
    const fake = agents(repo, scenarioPath);
    const { ran, id } = await start(repo, fake.env, adapter);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, id);
    const firstGate = state.steps.findIndex((step) => step.kind === "gate");
    const turnsBefore = state.steps.slice(0, firstGate).filter((step) => step.kind === "build" || step.kind === "fix");
    expect(turnsBefore).toHaveLength(1);
    expect(turnsPlayed(scenarioPath)).toBe(1);
    expect(state.steps.every((step) => step.questions === null)).toBe(true);
    expect(ran.stdout).not.toContain("questions:");
  });
});

describe("what is not a turn that asked", () => {
  test("questions with a change: the turn is committed and judged, and its questions are dropped", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ steps: [{ write: "feature.txt", content: "built\n" }, { print: REPLY }] }));
    const { ran, id } = await start(repo, fake.env);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, id);
    expect(state.stop?.cause).toBe("gate-passed");
    const build = state.steps.find((step) => step.kind === "build");
    expect(build).toMatchObject({ finalMessage: REPLY, questions: null });
    expect(ran.stdout).not.toContain("questions:");
  });

  test("questions from a turn that failed: the run stops terminal (agent-failed)", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ steps: [{ print: REPLY }], exit: 1 }));
    const { id } = await start(repo, fake.env);
    const state = readRunState(repo, id);
    expect(state.stop).toEqual({ stop: "terminal", cause: "agent-failed", step: "build (iteration 1)" });
    expect(state.steps.at(-1)?.questions).toBeNull();
  });

  test("questions from a fix turn are not read: it is committed and the gate judges it", async () => {
    const repo = newRepo();
    const bug: Turn = { steps: [{ write: "code.txt", content: "bug\n" }] };
    const fake = agents(repo, scenario({ turns: [bug, ASK] }));
    const ran = await runCli(
      [
        "run",
        TASK,
        "--agent",
        "claude-code",
        "--gate",
        "! grep -q bug code.txt",
        "--gate",
        WRITES_COVERAGE,
        "--max-iter",
        "2",
      ],
      repo,
      fake.env,
    );
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.cause).toBe("iteration-cap");
    const fix = state.steps.find((step) => step.kind === "fix");
    expect(fix).toMatchObject({ exitCode: 0, finalMessage: `${REPLY}\n`, questions: null });
    expect(commitsOf(repo, state).trim().split("\n")).toHaveLength(2);
    expect(state.steps.filter((step) => step.kind === "gate" && step.iteration === 2)).toHaveLength(2);
  });

  test("a command template's output is not read: the same reply is a turn that left no change", async () => {
    const repo = newRepo();
    const command = stubAgentCommand(scenario(ASK));
    const ran = await runCli(
      ["run", TASK, "--agent-command", command, "--gate", WRITES_COVERAGE, "--max-iter", "1"],
      repo,
    );
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toEqual({
      stop: "cap",
      cause: "iteration-cap",
      step: "build (iteration 1): the run's commits hold no change from the base",
    });
    expect(state.steps.at(-1)).toMatchObject({ kind: "build", finalMessage: null, questions: null });
    // Nor is it told it may ask: a reply it gave would be lost, and the turn red.
    expect(state.replies).toBe(false);
    const seq = state.steps.at(-1)?.seq;
    const prompt = readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${seq}.txt`), "utf8");
    expect(prompt).toBe(expectedBuild(state));
    expect(prompt).not.toContain('{"questions"');
  });
});

describe("answer refuses", () => {
  test("a second round: a run that asks again after its answers stops, and takes no more answers", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(ASK));
    const { id } = await start(repo, fake.env);
    const again = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(again.code).toBe(EXIT_STOPPED);
    expect(again.stdout).toContain("stop: needs-person (task-unclear): build (iteration 1)\n");
    expect(again.stdout).toContain(
      "it asked again after its answers: a run takes one round of questions; start a new run with a clearer task\n",
    );
    expect(again.stdout).not.toContain("pharn-loop answer");
    const state = readRunState(repo, id);
    expect(state.steps.filter((step) => step.questions !== null)).toHaveLength(2);
    expect(commitsOf(repo, state)).toBe("");

    const before = stateText(repo, id);
    const refused = await runCli(["answer", id, "more"], repo, fake.env);
    expect(refused.code).toBe(EXIT_STOPPED);
    expect(refused.stderr).toBe(
      `pharn-loop: cannot answer run ${id}: it asked again after its answers: one round of questions per run; ` +
        "start a new run with a clearer task\n",
    );
    expect(stateText(repo, id)).toBe(before);
    expect(fake.calls()).toHaveLength(2);
  });

  // Root writes in any directory; CI runners are not root.
  test.skipIf(process.getuid?.() === 0)(
    "a run whose lock cannot be written, and says why: no turn is paid for, and it goes on once it can (CORE-1641)",
    async () => {
      const repo = newRepo();
      const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
      const { id } = await start(repo, fake.env);
      const before = stateText(repo, id);
      const lock = lockPath(join(repo.dir, ".git"), id);
      mkdirSync(lock, { recursive: true });
      chmodSync(lock, 0o555);
      onTestFinished(() => chmodSync(lock, 0o755));
      expect(await runCli(["answer", id, ANSWERS], repo, fake.env)).toEqual({
        code: EXIT_STOPPED,
        stdout: "",
        stderr: `pharn-loop: the system refuses to write in the run's lock directory ${lock} (EACCES), because of the owner and mode of that directory or of one above it, or as a sandbox can: run this command outside that one. With no sandbox here, the owner and mode are for a person to change\n`,
      });
      expect(stateText(repo, id)).toBe(before);
      expect(fake.calls()).toHaveLength(1);
      chmodSync(lock, 0o755);
      expect((await runCli(["answer", id, ANSWERS], repo, fake.env)).code).toBe(EXIT_OK);
    },
  );

  test("a run whose work tree changed since the turn that asked", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
    const { id } = await start(repo, fake.env);
    const state = readRunState(repo, id);
    writeFileSync(join(state.root, "stray.txt"), "not the run's\n");
    const before = stateText(repo, id);
    const refused = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(refused.code).toBe(EXIT_STOPPED);
    expect(refused.stderr).toContain(`pharn-loop: cannot answer run ${id}: its work tree ${state.root} changed`);
    expect(stateText(repo, id)).toBe(before);
    expect(fake.calls()).toHaveLength(1);
  });

  test("a run whose repository got a hook since the turn that asked, by that turn or by a person: no turn is paid for, and it goes on once the hook is gone (CORE-1577)", async () => {
    const repo = newRepo();
    const scenarioPath = scenario({ turns: [ASK, BUILD] });
    const fake = agents(repo, scenarioPath);
    const { id } = await start(repo, fake.env);
    const hook = join(repo.dir, ".git/hooks/pre-commit");
    mkdirSync(join(repo.dir, ".git/hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
    const before = stateText(repo, id);
    const refused = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(refused.code).toBe(EXIT_STOPPED);
    expect(refused.stderr).toContain(
      `cannot answer run ${id}: the repository's hooks or git settings changed since the run recorded them: ` +
        'git hook ".git/hooks/pre-commit": was not there; is a file of 10 bytes, sha256 ',
    );
    expect(refused.stderr).toContain(
      "Undo the change and try again, or start a new run, which asks first about what a turn changed",
    );
    expect(stateText(repo, id)).toBe(before);
    expect(turnsPlayed(scenarioPath)).toBe(1);
    rmSync(hook);
    const answered = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(answered.code).toBe(EXIT_OK);
    expect(turnsPlayed(scenarioPath)).toBe(2);
  });

  test("project settings in the main checkout refuse an answer without taking it (CORE-1351)", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
    const { id } = await start(repo, fake.env);
    const before = stateText(repo, id);
    const dir = join(repo.dir, ".claude");
    mkdirSync(dir);
    const path = join(dir, "settings.local.json");
    writeFileSync(path, '{"apiKeyHelper":"private"}');
    const result = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toContain("settings.local.json");
    expect(result.stderr).not.toContain("private");
    expect(stateText(repo, id)).toBe(before);
    expect(fake.calls()).toHaveLength(1);
    rmSync(path);
    expect((await runCli(["answer", id, ANSWERS], repo, fake.env)).code).toBe(EXIT_OK);
  });

  test("an older Claude Code on the PATH: nothing changes, and the answers are taken once it is updated", async () => {
    const repo = newRepo();
    const path = scenario({ turns: [ASK, BUILD] });
    const fake = agents(repo, path);
    const older = fakeAgents(repo.env, path, { rawMessage: true, version: "2.1.313 (Claude Code)" });
    onTestFinished(older.cleanup);
    const { id } = await start(repo, fake.env);
    const before = stateText(repo, id);
    const refused = await runCli(["answer", id, ANSWERS], repo, older.env);
    expect(refused.code).toBe(EXIT_STOPPED);
    expect(refused.stderr).toBe(
      `pharn-loop: cannot answer run ${id}: agent "claude-code": Claude Code 2.1.313 is older than ` +
        `${CLAUDE_CODE_MIN_VERSION}, the oldest version this pharn-loop starts: update it with claude update\n`,
    );
    expect(stateText(repo, id)).toBe(before);
    expect(readRunState(repo, id).answers).toBeNull();
    expect(older.calls()).toEqual([]);

    const answered = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id)).toMatchObject({ answers: { text: ANSWERS }, stop: { stop: "green" } });
    expect(fake.calls()).toHaveLength(2);
  });

  // A process finds git once for each PATH: the same directories by another name stand for a later process (CORE-1356).
  test("the git the run started with is gone: nothing changes, and the answers are taken once it is back", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario({ turns: [ASK, BUILD] }));
    const dir = join(repo.stateHome, "git-bin");
    mkdirSync(dir);
    const git = join(dir, "git");
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    writeFileSync(git, `#!/bin/sh\nexec ${shellQuote(real)} "$@"\n`, { mode: 0o755 });
    const { id } = await start(repo, { ...fake.env, PATH: `${dir}:${fake.env.PATH}` });
    expect(readRunState(repo, id).git).toBe(git);
    renameSync(git, `${git}.away`);
    const before = stateText(repo, id);
    const later = { ...fake.env, PATH: `${dir}/:${fake.env.PATH}` };

    const refused = await runCli(["answer", id, ANSWERS], repo, later);
    expect(refused).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        `pharn-loop: cannot answer run ${id}: the git it started with, ${JSON.stringify(git)}, is no longer a program ` +
        `this user can run: put a git back at that path to go on with the run, or pharn-loop clean ${id} removes it\n`,
    });
    expect(stateText(repo, id)).toBe(before);
    expect(fake.calls()).toHaveLength(1);

    renameSync(`${git}.away`, git);
    const answered = await runCli(["answer", id, ANSWERS], repo, later);
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id)).toMatchObject({ git, answers: { text: ANSWERS }, stop: { stop: "green" } });
    expect(fake.calls()).toHaveLength(2);
  });

  test("a run that did not stop on questions, and one that is not there", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const { id } = await start(repo, fake.env);
    const before = stateText(repo, id);
    const green = await runCli(["answer", id, ANSWERS], repo, fake.env);
    expect(green.code).toBe(EXIT_STOPPED);
    expect(green.stderr).toBe(
      `pharn-loop: cannot answer run ${id}: it stopped green (gate-passed): only a run stopped needs-person ` +
        "(task-unclear) takes answers\n",
    );
    expect(stateText(repo, id)).toBe(before);
    const other = "20261211T103500123Z-a1b2c3";
    const missing = await runCli(["answer", other, ANSWERS], repo, fake.env);
    expect(missing).toMatchObject({ code: EXIT_STOPPED, stderr: `pharn-loop: no run ${other} in this repository\n` });
  });

  test("a run that takes no answers before it reads standard input, and before it checks pharn-guard", async () => {
    const repo = newRepo();
    const fake = agents(repo, scenario(BUILD));
    const { id } = await start(repo, fake.env);
    const before = stateText(repo, id);
    // Standard input that never ends, and a pharn-guard of another version: either would decide first if read first.
    const stdin = new PassThrough();
    onTestFinished(() => {
      stdin.destroy();
    });
    const other = fakePharnGuard({ version: "0.0.1" });
    onTestFinished(other.cleanup);
    let stderr = "";
    const code = await main(
      ["answer", id, "-"],
      { stdout: () => {}, stderr: (text) => (stderr += text) },
      { cwd: repo.dir, env: fake.env, pharnGuard: other.argv, home: repo.home, stdin },
    );
    expect(code).toBe(EXIT_STOPPED);
    expect(stderr).toBe(
      `pharn-loop: cannot answer run ${id}: it stopped green (gate-passed): only a run stopped needs-person ` +
        "(task-unclear) takes answers\n",
    );
    expect(stateText(repo, id)).toBe(before);
  });
});
