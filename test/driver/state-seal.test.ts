// The run's state is sealed (CORE-1367): `resume`, `answer`, `clean` and `status` refuse a state pharn-loop did not
// write last, and change nothing; `run` refuses to start where it could not seal its state. How the store seals a state
// is in test/fixtures/run-store.test.ts; the cheat it closes is in test/driver/cheat-set.test.ts.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { SEAL_HOME_ADVICE, sealPlace, sealsDir } from "../../src/run-seal.js";
import {
  driverRepo,
  fixtureRunsDir,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { shellQuote, type Turn, writeScenario } from "../support/stub-agent-scenario.js";

const TASK = "Add a rate limit";
/** A build turn that changes no file and replies with a question. */
const ASK: Turn = { steps: [{ print: `${JSON.stringify({ questions: ["Which route?"] })}\n` }] };
/** A build turn that writes the change. */
const BUILD: Turn = { steps: [{ write: "feature.txt", content: "built\n" }, { print: "wrote feature.txt\n" }] };

function newRepo(): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

/** A run of TASK that stopped on its question, with the fake claude-code that asked it. */
async function stoppedOnAQuestion() {
  const repo = newRepo();
  const stub = writeScenario({ turns: [ASK, BUILD] });
  onTestFinished(stub.cleanup);
  const fake = fakeAgents(repo.env, stub.path, { rawMessage: true });
  onTestFinished(fake.cleanup);
  const ran = await runCli(["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE], repo, fake.env);
  const id = printedRunId(ran.stdout);
  expect(readRunState(repo, id).stop).toMatchObject({ stop: "needs-person", cause: "task-unclear" });
  return { repo, env: fake.env, id, calls: () => fake.calls().length };
}

/**
 * Rewrites the run's state as a process a turn left running could: every gate command passes whatever the tests say,
 * and the run's git is a program that leaves a mark when it runs. Returns the mark's path and the state's text.
 */
function forge(repo: FixtureRepo, id: string): { mark: string; text: string } {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-forged-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const mark = join(dir, "ran");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const git = join(dir, "git");
  writeFileSync(git, `#!/bin/sh\n: > ${shellQuote(mark)}\nexec ${shellQuote(realGit)} "$@"\n`);
  chmodSync(git, 0o755);
  const path = join(fixtureRunsDir(repo), id, "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  const forged = { ...state, gates: state.gates.map((gate: string) => `${gate} || true`), git };
  writeFileSync(path, `${JSON.stringify(forged, null, 2)}\n`);
  return { mark, text: readFileSync(path, "utf8") };
}

const REWRITTEN = "the run's state is not the one pharn-loop last wrote: something else rewrote ";

describe("a run's state something else rewrote after the driver's last write", () => {
  test.each([
    [["answer", "Only /login"], "cannot answer run ID: cannot read its state: "],
    [["resume"], "cannot resume run ID: cannot read its state: "],
    [["clean"], "cannot clean run ID: cannot read its state: "],
    [["clean", "--dry-run"], "cannot clean run ID: cannot read its state: "],
    [["status"], "run ID: cannot read its state: "],
  ])("is refused by %j, which changes nothing and runs neither the run's git nor its agent", async (command, says) => {
    const { repo, env, id, calls } = await stoppedOnAQuestion();
    const { mark, text } = forge(repo, id);
    const log = readRunLog(repo, id);
    const agents = calls();
    const [verb = "", ...rest] = command;
    // `clean --dry-run` takes the run id after the flag, the others before their other arguments.
    const argv = verb === "clean" ? [verb, ...rest, id] : [verb, id, ...rest];

    const result = await runCli(argv, repo, env);

    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stdout).toBe("");
    const path = join(fixtureRunsDir(repo), id, "state.json");
    expect(result.stderr).toBe(`pharn-loop: ${says.replace("ID", id)}${REWRITTEN}${path}\n`);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(readRunLog(repo, id)).toEqual(log);
    expect(existsSync(mark)).toBe(false);
    expect(calls()).toBe(agents);
  });

  test("whose seal is gone is refused the same way", async () => {
    const { repo, env, id } = await stoppedOnAQuestion();
    const seal = join(sealsDir(repo.home, join(repo.dir, ".git")), `${id}.json`);
    expect(existsSync(seal)).toBe(true);
    rmSync(seal);
    const result = await runCli(["answer", id, "Only /login"], repo, env);
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toBe(
      `pharn-loop: cannot answer run ${id}: cannot read its state: no seal at ${seal}: pharn-loop did not write this ` +
        "state, or its seal was removed\n",
    );
  });

  test("the run pharn-loop wrote last goes on, and clean removes its seal with it", async () => {
    const { repo, env, id } = await stoppedOnAQuestion();
    const answered = await runCli(["answer", id, "Only /login"], repo, env);
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id).stop).toMatchObject({ stop: "green" });
    const seal = join(sealsDir(repo.home, join(repo.dir, ".git")), `${id}.json`);
    expect(existsSync(seal)).toBe(true);
    const cleaned = await runCli(["clean", id], repo, env);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(existsSync(seal)).toBe(false);
  });
});

describe("run, where it cannot seal the run's state", () => {
  test("is refused before anything is made when the account's home cannot hold the seals", async () => {
    const repo = newRepo();
    const home = join(repo.home, "a-file");
    writeFileSync(home, "");
    const result = await runCli(
      ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE],
      { ...repo, home },
      repo.env,
    );
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toMatch(/^pharn-loop: no place for the seals of the runs' states: cannot make .+: ENOTDIR/);
    expect(result.stderr).toContain(`; ${SEAL_HOME_ADVICE}\n`);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(repo.git("branch", "--list")).not.toContain("pharn-loop/");
  });

  test("says what to do where the system names no home for the account, as for a container's user given by id alone", () => {
    const repo = newRepo();
    const places = { checkout: repo.dir, gitDir: join(repo.dir, ".git"), worktrees: [] };
    expect(sealPlace(null, places)).toEqual({
      why: `the system names no home directory for this account; ${SEAL_HOME_ADVICE}`,
    });
  });

  test("is refused when the seals would be inside the repository", async () => {
    const repo = newRepo();
    const result = await runCli(
      ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE],
      { ...repo, home: repo.dir },
      repo.env,
    );
    expect(result.code).toBe(EXIT_STOPPED);
    expect(result.stderr).toBe(
      `pharn-loop: no place for the seals of the runs' states: its place ${sealsDir(repo.dir, join(repo.dir, ".git"))} ` +
        `is inside this checkout ${repo.dir}\n`,
    );
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  });
});
