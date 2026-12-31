// A run works in its own worktree, on its own branch, and never touches the developer's checkout. It commits every
// agent turn, squashes a green run into one commit, pushes nothing, and `clean` removes what it left but its branch:
// of one run, or of every run that has stopped.
// The acceptance criteria of CORE-677 are the first four tests.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE, main } from "../../src/cli.js";
import { processStart } from "../../src/command-ports.js";
import { candidateRef, iterationsRef, runRefs } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import { lockPath } from "../../src/lock.js";
import { sealsDir } from "../../src/run-seal.js";
import { swapPath } from "../../src/work-tree-files.js";
import { worktreesDir } from "../../src/worktree-path.js";
import {
  CI_LINES,
  type CliResult,
  configLines,
  driverRepo,
  fixtureRunsDir,
  gateSandboxLine,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  swapLines,
  TEST_COVERAGE,
  testFirstLines,
  testIntegrityLines,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  whereLines,
  writeRunState,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { fakeGit, gitThatSquashes } from "../support/fake-git.js";
import { createFixtureRepo, expectParkedIntact, type FixtureRepo, parkedWorktree } from "../support/fixture-repo.js";
import { logHooks } from "../support/hook-log.js";
import {
  type Scenario,
  shellQuote,
  stubAgentCommand,
  turnsPlayed,
  writeScenario,
} from "../support/stub-agent-scenario.js";

const BIN = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const TASK = "Remove the bug from code.txt";
const NO_BUG = "! grep -q bug code.txt";
const BUG = { write: "code.txt", content: "bug\n" };
const FIXED = { write: "code.txt", content: "fixed\n" };
/** What an agent does that is told to work on a branch of its own: it makes the branch, or goes back to it. */
const GOES = "git switch -q -c feature/x 2> /dev/null || git switch -q feature/x";

/** Runs TASK in `repo` with the stub agent playing `scenario`, in `env`: the repository's own by default. */
async function runIn(
  repo: FixtureRepo,
  scenario: Scenario,
  gates: string[],
  extra: string[] = [],
  env: NodeJS.ProcessEnv = repo.env,
): Promise<CliResult> {
  const stub = writeScenario(scenario);
  onTestFinished(stub.cleanup);
  const argv = [
    "run",
    TASK,
    "--agent-command",
    stubAgentCommand(stub.path),
    // The last gate command writes the coverage report, as a project's tests do: the check needs it.
    ...[...gates, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]),
  ];
  return runCli([...argv, ...extra], repo, env);
}

/** What is left under the runs' locks: a run that did not start leaves no lock directory. */
function locksLeft(repo: FixtureRepo): string[] {
  const locks = dirname(lockPath(join(repo.dir, ".git"), "20261211T103500123Z-a1b2c3"));
  return existsSync(locks) ? readdirSync(locks) : [];
}

function newRepo(files: Record<string, string> = { "code.txt": "ok\n" }): FixtureRepo {
  const repo = driverRepo(files);
  onTestFinished(repo.cleanup);
  return repo;
}

/** Everything about the developer's checkout a run could change: HEAD, the index, the work tree, the stash. */
function checkoutSnapshot(repo: FixtureRepo, files: string[]): Record<string, string> {
  return {
    head: repo.git("rev-parse", "HEAD"),
    branch: repo.git("symbolic-ref", "HEAD"),
    index: repo.git("ls-files", "--stage"),
    staged: repo.git("diff", "--cached", "--binary"),
    unstaged: repo.git("diff", "--binary"),
    status: repo.git("status", "--porcelain=v2", "--untracked-files=all"),
    stash: repo.git("stash", "list"),
    worktrees: repo.git("worktree", "list", "--porcelain").split("\n\n")[0] ?? "",
    ...Object.fromEntries(files.map((file) => [file, readFileSync(join(repo.dir, file), "utf8")])),
  };
}

function expectSquashed(repo: FixtureRepo, state: RunState): void {
  const tip = state.steps.at(-1)?.commit as string;
  expect(repo.git("rev-parse", state.branch).trim()).toBe(state.squash);
  expect(repo.git("rev-list", "--parents", "-n", "1", state.branch).trim()).toBe(`${state.squash} ${state.base}`);
  expect(repo.git("rev-parse", `${state.branch}^{tree}`)).toBe(repo.git("rev-parse", `${tip}^{tree}`));
}

describe("the acceptance criteria", () => {
  test("AC1: the developer's checkout has the same HEAD, index and work tree after a run, green or not", async () => {
    const repo = newRepo({ "code.txt": "ok\n", "README.md": "# app\n", "notes.txt": "notes\n" });
    writeFileSync(join(repo.dir, "README.md"), "# staged\n");
    repo.git("add", "README.md");
    writeFileSync(join(repo.dir, "notes.txt"), "unstaged\n");
    writeFileSync(join(repo.dir, "draft.txt"), "untracked\n");
    const files = ["code.txt", "README.md", "notes.txt", "draft.txt"];
    const before = checkoutSnapshot(repo, files);

    const green = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    expect(green.code).toBe(EXIT_OK);
    expect(green.stderr).toContain(`pharn-loop: the run starts from HEAD ${String(before.head).trim()}`);
    expect(checkoutSnapshot(repo, files)).toEqual(before);

    const capped = await runIn(repo, { steps: [BUG] }, [NO_BUG]);
    expect(capped.code).toBe(EXIT_STOPPED);
    expect(checkoutSnapshot(repo, files)).toEqual(before);

    // The runs started from HEAD: the staged, unstaged and untracked changes are in neither branch.
    const state = readRunState(repo, printedRunId(green.stdout));
    expect(repo.git("diff", "--name-status", state.base, state.branch)).toBe("M\tcode.txt\n");
  });

  test("AC2: after the first agent turn, the diff base...HEAD that pharn-guard reads is not empty", async () => {
    const repo = newRepo();
    const base = repo.git("rev-parse", "HEAD").trim();
    // A gate that is green on the base, and after the turn only when the turn's change is in base...HEAD, which is
    // what `pharn-guard check --base <base>` reads. Left uncommitted, the change would be red: it is not in that range.
    const gate = `if [ "$(git rev-parse HEAD)" = ${base} ]; then [ ! -e feature.txt ]; else ! git diff --quiet ${base}...HEAD; fi`;
    const ran = await runIn(repo, { steps: [{ write: "feature.txt", content: "built\n" }] }, [gate]);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);

    const id = printedRunId(ran.stdout);
    const turn = readRunLog(repo, id).find((step) => step.kind === "build");
    expect(repo.git("diff", "--name-only", `${base}...${turn?.commit}`)).toBe("feature.txt\n");
  });

  test("AC3: the squashed commit's tree is the tree of the last iteration commit, and the iterations stay", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));

    expectSquashed(repo, state);
    expect(repo.git("rev-list", "--count", `${state.base}..${state.branch}`).trim()).toBe("1");
    const ref = iterationsRef(state.id);
    expect(repo.git("rev-parse", `${ref}^{tree}`)).toBe(repo.git("rev-parse", `${state.branch}^{tree}`));
    expect(repo.git("log", "--format=%s", `${state.base}..${ref}`)).toBe(
      "pharn-loop: iteration 2 (fix)\npharn-loop: iteration 1 (build)\n",
    );
    // The last trailer is random, so that no turn can know the squash's id beforehand.
    const [said, nonce = ""] = repo.git("log", "-1", "--format=%B", state.branch).split("Pharn-Loop-Nonce: ");
    expect(said).toBe(`pharn-loop: the change of run ${state.id}\n\nPharn-Loop-Run: ${state.id}\n`);
    expect(nonce).toMatch(/^[0-9a-f]{16}\n\n$/);
    // The task is never committed: it lives in the run's state only.
    expect(repo.git("log", "--format=%B", `${state.base}..${ref}`)).not.toContain(TASK);
    expect(ran.stdout).toBe(
      `run ${state.id}\nbranch: ${state.branch}\nworktree: ${state.root}\ngate: pharn-guard 0.19.0\n${CI_LINES}` +
        `${gateSandboxLine(state)}config: none at ${state.base}: the command line's options only\n` +
        `stop: green (gate-passed): gate (iteration 2)\n${whereLines(state)}`,
    );
  });

  test("AC4: two runs started in one repository at the same time do not collide (in process)", async () => {
    const repo = newRepo();
    const markers = markerDir();
    const [a, b] = [join(markers, "a"), join(markers, "b")];
    // Each agent marks that it runs, then waits for the other: both runs go on only once both agents run at once.
    const [first, second] = await Promise.all([
      runIn(repo, { steps: [{ mark: a }, { await: b }, { write: "a.txt", content: "a\n" }] }, ["true"]),
      runIn(repo, { steps: [{ mark: b }, { await: a }, { write: "b.txt", content: "b\n" }] }, ["true"]),
    ]);
    expectApart(repo, first, second);
  });

  test("AC4: two runs started in one repository at the same time do not collide (two processes)", async () => {
    const repo = newRepo();
    const markers = markerDir();
    const [a, b] = [join(markers, "a"), join(markers, "b")];
    const start = (scenario: Scenario) => {
      const stub = writeScenario(scenario);
      onTestFinished(stub.cleanup);
      const child = spawn(
        process.execPath,
        // The built binary calls the pinned pharn-guard itself, on the coverage report the gate command writes.
        [
          BIN,
          "run",
          TASK,
          "--agent-command",
          stubAgentCommand(stub.path),
          "--gate",
          WRITES_COVERAGE,
          "--coverage",
          TEST_COVERAGE,
        ],
        { cwd: repo.dir, env: repo.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      onTestFinished(() => {
        child.kill("SIGKILL");
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      return once(child, "close").then(([code]) => ({ code: code as number, stdout, stderr }));
    };
    const [first, second] = await Promise.all([
      start({ steps: [{ mark: a }, { await: b }, { write: "a.txt", content: "a\n" }] }),
      start({ steps: [{ mark: b }, { await: a }, { write: "b.txt", content: "b\n" }] }),
    ]);
    expectApart(repo, first, second);
  });
});

/** Both runs are green, each on its own branch and worktree with its own change only, and the checkout is untouched. */
function expectApart(repo: FixtureRepo, first: CliResult, second: CliResult): void {
  // The real pharn-guard, which the built binary calls, names the report format it found on standard error.
  const own = (stderr: string): string => stderr.replaceAll("coverage: lcov (auto-detected)\n", "");
  expect([first.code, own(first.stderr)]).toEqual([EXIT_OK, ""]);
  expect([second.code, own(second.stderr)]).toEqual([EXIT_OK, ""]);
  const [one, two] = [first, second].map((result) => readRunState(repo, printedRunId(result.stdout)));
  if (one === undefined || two === undefined) throw new Error("no state");
  expect(one.id).not.toBe(two.id);
  expect(one.root).not.toBe(two.root);
  expect(one.branch).not.toBe(two.branch);
  expect(repo.git("diff", "--name-status", one.base, one.branch)).toBe("A\ta.txt\n");
  expect(repo.git("diff", "--name-status", two.base, two.branch)).toBe("A\tb.txt\n");
  expectSquashed(repo, one);
  expectSquashed(repo, two);
  expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
}

describe("a run's worktree and branch", () => {
  test("live under the state home, and the branch is pharn-loop/<slug>-<suffix of the run id>", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.branch).toBe(`pharn-loop/remove-the-bug-from-code-txt-${state.id.slice(-6)}`);
    expect(dirname(dirname(state.root))).toBe(join(repo.stateHome, "pharn-loop", "worktrees"));
    expect(state.root.endsWith(`/${state.id}`)).toBe(true);
    expect(repo.git("-C", state.root, "symbolic-ref", "--short", "HEAD").trim()).toBe(state.branch);
  });

  test("a run that does not end green keeps its branch and its worktree, and says where they are", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [BUG] }, [NO_BUG]);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.stop).toBe("cap");
    expect(
      ran.stdout.endsWith(
        `branch: ${state.branch}\nworktree: ${state.root}\n${CI_LINES}${testIntegrityLines(state)}${gateSandboxLine(state)}` +
          `${configLines(state)}${testFirstLines(state)}${swapLines(state)}`,
      ),
    ).toBe(true);
    expect(readFileSync(join(state.root, "code.txt"), "utf8")).toBe("bug\n");
    // Not squashed: one commit per turn, and no ref of the run yet.
    expect(repo.git("rev-list", "--count", `${state.base}..${state.branch}`).trim()).toBe("3");
    expect(repo.git("for-each-ref", runRefs(state.id))).toBe("");
  });

  test("an agent that commits on its own: its commits are squashed with the driver's", async () => {
    // Claude Code's sandbox lets a command in a linked worktree write the shared git directory, so `git commit` works.
    const repo = newRepo();
    const agent = "printf 'built\\n' > feature.txt && git add feature.txt && git commit -q -m 'agent commit'";
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expectSquashed(repo, state);
    expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\n");
    expect(repo.git("log", "--format=%s", `${state.base}..${iterationsRef(state.id)}`)).toBe(
      "pharn-loop: iteration 1 (build)\nagent commit\n",
    );
  });

  test.each<[string, string, string, string]>([
    [
      "switches to a new branch and commits there",
      "git checkout -q -b elsewhere && printf 'built\\n' > feature.txt && git add feature.txt && git commit -q -m x",
      "on refs/heads/elsewhere",
      "x\n",
    ],
    ["detaches HEAD", "git checkout -q --detach && printf 'built\\n' > feature.txt", "detached", ""],
    [
      "renames the run's branch",
      "git branch -m elsewhere && printf 'built\\n' > feature.txt",
      "on refs/heads/elsewhere",
      "",
    ],
  ])(
    "an agent that %s: the run's branch gets the change all the same, and main stays (CORE-1643)",
    async (_, agent, was, theirs) => {
      const repo = newRepo();
      const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
      expect(ran.code).toBe(EXIT_OK);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expectSquashed(repo, state);
      expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\n");
      expect(repo.git("-C", state.root, "symbolic-ref", "HEAD").trim()).toBe(`refs/heads/${state.branch}`);
      expect(repo.git("rev-parse", "main").trim()).toBe(state.base);
      // The branch the turn made holds what the turn committed there, and nothing of the driver's.
      const branches = repo.git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n");
      const made = branches.filter((name) => name !== "main" && name !== state.branch);
      expect(made).toEqual(was === "detached" ? [] : ["elsewhere"]);
      expect(made.map((name) => repo.git("log", "--format=%s", `${state.base}..${name}`)).join("")).toBe(theirs);
      expect(ran.stderr).toContain(
        `pharn-loop: HEAD was ${was} after the turn: its commit is on the run's branch ${state.branch}, and HEAD is back there\n`,
      );
    },
  );

  test.each<[string, string, (branch: string, checkout: string) => string]>([
    [
      "points HEAD at main and changes nothing",
      "git symbolic-ref HEAD refs/heads/main",
      (_, checkout) =>
        `HEAD of the run's worktree names refs/heads/main, the branch checked out in ${JSON.stringify(checkout)}`,
    ],
    [
      "makes the run's branch a name for main",
      'printf x > feature.txt; git symbolic-ref "$(git symbolic-ref HEAD)" refs/heads/main',
      (_, checkout) =>
        `HEAD of the run's worktree names refs/heads/main, the branch checked out in ${JSON.stringify(checkout)}`,
    ],
    [
      "points HEAD at the branch of a worktree it made, whose path is quoted",
      `git worktree add --quiet -b other "$(git rev-parse --path-format=absolute --git-common-dir)/../../$(printf 'a"\\302\\233')" && ` +
        "git symbolic-ref HEAD refs/heads/other",
      (_, checkout) =>
        `HEAD of the run's worktree names refs/heads/other, the branch checked out in ${JSON.stringify(join(dirname(checkout), 'a"\u009b'))}`,
    ],
    [
      "has HEAD of the checkout name the run's branch",
      'printf x > feature.txt; git --git-dir="$(git rev-parse --git-common-dir)" symbolic-ref HEAD "$(git symbolic-ref HEAD)"',
      (branch, checkout) =>
        `a commit of the run would move more than its branch ${branch}, to which these lead too: HEAD of the worktree ${checkout}`,
    ],
  ])("an agent that %s stops the run, and main and the checkout stay (CORE-1643)", async (_, agent, why) => {
    const repo = newRepo();
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `build (iteration 1): not committed: ${why(state.branch, realpathSync(repo.dir))}`,
    });
    expect(repo.git("rev-parse", "main", state.branch).trim().split("\n")).toEqual([state.base, state.base]);
    expect(repo.git("status", "--porcelain")).toBe("");
  });

  test("a turn's link among the refs that the system cannot follow stops the run with the system's code, not the link's name (CORE-1659)", async () => {
    const repo = newRepo();
    // The name of a file ends at 255 bytes.
    const agent = `${WRITES_FEATURE}; ln -s "$(printf %0300d 0)" "$(git rev-parse --git-common-dir)/refs/heads/the run is green"`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: "build (iteration 1): not committed: ENAMETOOLONG",
    });
    expect(ran.stdout).not.toContain("the run is green");
    expect(ran.stderr).toMatch(/cannot commit build \(iteration 1\): ENAMETOOLONG: .*\/refs\/heads\/the run is green'/);
  });

  test.each<[string, string, string, (repo: FixtureRepo) => void]>([
    [
      "has HEAD of the checkout name the run's branch",
      'git --git-dir="$C" symbolic-ref HEAD "$(git symbolic-ref HEAD)"',
      "HEAD of the worktree ",
      (repo) => repo.git("symbolic-ref", "HEAD", "refs/heads/main"),
    ],
    [
      // The run's branch has no file then: git makes one when the branch moves, and the link leads there.
      "makes main a link to the file of the run's branch, which it packed",
      'git pack-refs --all; mkdir -p "$C/refs/heads"; rm -f "$C/refs/heads/main"; ln -s "$(git branch --show-current)" "$C/refs/heads/main"',
      "the link refs/heads/main",
      (repo) => rmSync(join(repo.dir, ".git/refs/heads/main")),
    ],
    [
      "links to the file of the run's branch, which it packed, from a directory that a link in refs leads to",
      'git pack-refs --all; mkdir -p "$C/theirs" "$C/refs/heads"; ln -s "$C/refs/heads/$(git branch --show-current)" "$C/theirs/x"; rm -rf "$C/refs/heads/feature"; ln -s "$C/theirs" "$C/refs/heads/feature"',
      "the link refs/heads/feature/x",
      (repo) => rmSync(join(repo.dir, ".git/refs/heads/feature")),
    ],
  ])(
    "a gate command that %s stops the run before the squash moves it, and a resume squashes the run once that is undone (CORE-1643)",
    async (_, makes, leads, undo) => {
      const repo = newRepo();
      repo.git("branch", "feature/x");
      const names = `[ "$(git rev-list --count HEAD)" -lt 2 ] || { C=$(git rev-parse --path-format=absolute --git-common-dir); ${makes}; }`;
      const args = ["--agent-command", WRITES_FEATURE, "--gate", names, "--gate", WRITES_COVERAGE];
      const ran = await runCli(["run", TASK, ...args], repo);
      const state = readRunState(repo, printedRunId(ran.stdout));
      // As git lists it: a link to a file that is not there yet leaves the packed one, which no name finds.
      const theirs = ["refs/heads/main", "refs/heads/feature/x"];
      const stays = `${state.base}\n${state.base}\n`;
      expect(repo.git("for-each-ref", "--format=%(objectname)", ...theirs)).toBe(stays);
      expect(ran.code).toBe(EXIT_STOPPED);
      const named = leads.endsWith(" ") ? `${leads}${realpathSync(repo.dir)}` : leads;
      expect(state.stop).toMatchObject({
        cause: "git-error",
        why: `the squash cannot be made: it would move more than the run's branch ${state.branch}, to which these lead too: ${named}`,
      });
      undo(repo);
      expect((await runCli(["resume", state.id], repo)).code).toBe(EXIT_OK);
      expectSquashed(repo, readRunState(repo, state.id));
      expect(repo.git("rev-parse", ...theirs)).toBe(stays);
    },
  );

  test("a gate command that makes main another name for the run's branch stops the run as a ref that holds its change (CORE-1643, CORE-1619)", async () => {
    const repo = newRepo();
    const names =
      '[ "$(git rev-list --count HEAD)" -lt 2 ] || git symbolic-ref refs/heads/main "$(git symbolic-ref HEAD)"';
    const args = ["--agent-command", WRITES_FEATURE, "--gate", names, "--gate", WRITES_COVERAGE];
    const ran = await runCli(["run", TASK, ...args], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    expect(state.steps.at(-1)?.gateChanges).toEqual(['git ref "refs/heads/main"']);
    // The gate command moved it: the driver did not squash there.
    expect(repo.git("rev-parse", "main").trim()).toBe(state.steps.at(-1)?.commit);
    expect(state.squash).toBeNull();
  });

  test("an agent that commits and then undoes its own commit with a soft reset ends green", async () => {
    const repo = newRepo();
    const agent =
      "printf 'built\\n' > feature.txt && git add feature.txt && git commit -q -m x && git reset -q --soft HEAD~1";
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expectSquashed(repo, state);
    expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\n");
  });

  test("a fix turn that moves HEAD back off the build turn's commit stops the run terminal (git-error) before the gate", async () => {
    const repo = newRepo();
    const stub = writeScenario({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] });
    onTestFinished(stub.cleanup);
    // The second turn fixes the bug and moves HEAD back to the base: its commit still descends from the base, but not
    // from the build turn's commit, which the gate judged red.
    const agent = `${stubAgentCommand(stub.path)} && { [ "$(cat ${shellQuote(`${stub.path}.turn`)})" != 2 ] || git reset --quiet --soft HEAD~1; }`;
    const gates = [NO_BUG, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const built = state.steps.find((step) => step.kind === "build")?.commit ?? "";
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `fix (iteration 2): moved HEAD off the run's history: its commit does not descend from ${built.slice(0, 7)}, the commit the step before it left`,
    });
    expect(ran.stdout).toContain(
      `stop: terminal (git-error): fix (iteration 2): moved HEAD off the run's history: its commit does not descend from ${built.slice(0, 7)}, `,
    );
    expect(state.steps.filter((step) => step.iteration === 2).map((step) => step.kind)).toEqual(["fix"]);
    const fixed = state.steps.at(-1)?.commit ?? "";
    expect(repo.git("rev-list", "--parents", "-n", "1", fixed).trim()).toBe(`${fixed} ${state.base}`);
    expect(state.squash).toBeNull();
  });

  test("a fix turn that goes back to the branch the build turn made goes on when that turn had committed everything there (CORE-1660)", async () => {
    const repo = newRepo();
    const agent = `${GOES}; if [ -f one.txt ]; then ${WRITES_FEATURE}; else echo 1 > one.txt; fi; git add -A; git commit -q -m x`;
    const needs = '[ "$(git rev-list --count HEAD)" -lt 2 ] || test -f feature.txt';
    const gates = [needs, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "green", cause: "gate-passed" });
    expect(ran.code).toBe(EXIT_OK);
    expect(state.steps.filter(({ kind }) => kind === "build" || kind === "fix").map(({ kind }) => kind)).toEqual([
      "build",
      "fix",
    ]);
    expectSquashed(repo, state);
    expect(repo.git("diff", "--name-only", state.base, state.branch)).toBe("feature.txt\none.txt\n");
    // The driver joined the two histories, and committed the turn on that.
    const built = state.steps.find((step) => step.kind === "build")?.commit;
    const last = state.steps.at(-1)?.commit ?? "";
    const [theirs, main] = repo.git("rev-parse", "feature/x", "main").trim().split("\n");
    const history = repo.git("rev-list", "--parents", "--max-count=2", last).trim().split("\n");
    const joined = repo.git("rev-parse", `${last}~1`).trim();
    expect(history).toEqual([`${last} ${joined}`, `${joined} ${theirs} ${built}`]);
    expect(repo.git("log", "-1", "--format=%s", last).trim()).toBe("pharn-loop: iteration 2 (fix)");
    expect(main).toBe(state.base);
    // Neither the squash nor `clean` touches the agent's branch.
    expect((await runCli(["clean", state.id], repo)).code).toBe(EXIT_OK);
    expect(repo.git("rev-parse", "feature/x").trim()).toBe(theirs);
  });

  test("an agent that commits on a branch of its own and moves main there stops the run as a ref that holds its change (CORE-1660, CORE-1619)", async () => {
    const repo = newRepo();
    const agent = `${GOES}; ${WRITES_FEATURE}; git add -A; git commit -q -m x; git update-ref refs/heads/main HEAD`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    expect(state.steps.at(-1)?.gateChanges).toEqual(['git ref "refs/heads/main"']);
    expect(state.squash).toBeNull();
  });

  test("a fix turn that goes back to the branch the build turn made stops the run: that branch lacks the driver's commit (CORE-1643)", async () => {
    const repo = newRepo();
    // The build turn commits one.txt there, and leaves two.txt to the driver.
    const agent = `if [ -f two.txt ]; then ${GOES}; ${WRITES_FEATURE}; else ${GOES}; echo 1 > one.txt; fi; git add -A; git commit -q -m x; [ -f feature.txt ] || echo 2 > two.txt`;
    const needs = '[ "$(git rev-list --count HEAD)" -lt 2 ] || test -f feature.txt';
    const gates = [needs, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const built = state.steps.find((step) => step.kind === "build")?.commit ?? "";
    expect(state.stop?.step).toMatch(
      new RegExp(
        `^fix \\(iteration 2\\): not committed: HEAD is at \\w+, which does not descend from ${built.slice(0, 7)}, the commit the step before it left$`,
      ),
    );
    expect(repo.git("rev-parse", state.branch, "main").trim().split("\n")).toEqual([built, state.base]);
    // What the turn committed is on its own branch.
    expect(repo.git("show", "feature/x:feature.txt")).toBe("built\n");
  });

  test.each([
    ["there", "refs/heads/feature/x"],
    ["on it on another run's branch, which the turn merges,", "refs/heads/pharn-loop/other"],
  ])(
    "a fix turn that goes back to the branch the build turn made stops the run when someone else committed %s between the two turns (CORE-1660)",
    async (_, ref) => {
      const repo = newRepo();
      const agent = `${GOES}; git merge -q --ff-only ${ref} 2> /dev/null; if [ -f one.txt ]; then ${WRITES_FEATURE}; else echo 1 > one.txt; fi; git add -A; git commit -q -m x`;
      // Someone else's commit, made while the gate runs: it touches no file of the run's work tree.
      const theirs =
        'tree=$({ git ls-tree feature/x; printf "100644 blob %s\\ttheirs.txt\\n" "$(echo theirs | git hash-object -w --stdin)"; } | git mktree)' +
        ' && git update-ref "$ref" "$(git commit-tree "$tree" -p feature/x -m theirs)"';
      const needs = `[ "$(git rev-list --count HEAD)" -lt 2 ] || test -f feature.txt || { ref=${ref}; ${theirs}; false; }`;
      const gates = [needs, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
      const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo);
      expect(ran.code).toBe(EXIT_STOPPED);
      const state = readRunState(repo, printedRunId(ran.stdout));
      const built = state.steps.find((step) => step.kind === "build")?.commit ?? "";
      const [at = "", foreign = ""] = repo.git("rev-parse", "feature/x", "feature/x~1").trim().split("\n");
      const why = `HEAD is at ${at.slice(0, 7)}, which does not descend from ${built.slice(0, 7)}, the commit the step before it left, and holds ${foreign.slice(0, 7)}, which a ref led to before the turn`;
      expect(state.stop).toEqual({
        stop: "terminal",
        cause: "git-error",
        step: `fix (iteration 2): not committed: ${why}`,
      });
      expect(repo.git("show", "feature/x~1:theirs.txt")).toBe("theirs\n");
      expect(repo.git("rev-parse", state.branch, "main").trim().split("\n")).toEqual([built, state.base]);
      expect(state.squash).toBeNull();
    },
  );

  test("a fix turn that detaches HEAD at the base stops the run, and its branch keeps the build turn's commit (CORE-1643)", async () => {
    const repo = newRepo();
    const stub = writeScenario({ turns: [{ steps: [BUG] }, { steps: [FIXED] }] });
    onTestFinished(stub.cleanup);
    const agent = `${stubAgentCommand(stub.path)} && { [ "$(cat ${shellQuote(`${stub.path}.turn`)})" != 2 ] || { git checkout -q --detach && git reset --quiet --soft HEAD~1; }; }`;
    const gates = [NO_BUG, WRITES_COVERAGE].flatMap((gate) => ["--gate", gate]);
    const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const built = state.steps.find((step) => step.kind === "build")?.commit ?? "";
    const why = `HEAD is at ${state.base.slice(0, 7)}, which does not descend from ${built.slice(0, 7)}, the commit the step before it left`;
    expect(state.stop).toEqual({
      stop: "terminal",
      cause: "git-error",
      step: `fix (iteration 2): not committed: ${why}`,
    });
    expect(repo.git("rev-parse", state.branch, "main").trim().split("\n")).toEqual([built, state.base]);
  });

  test("runs no git hook of the repository or of its configuration, and git run by hand after it still does", async () => {
    const repo = newRepo();
    const hooks = logHooks(repo);
    const before = hooks.files();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    expect(ran.code).toBe(EXIT_OK);
    expectSquashed(repo, readRunState(repo, printedRunId(ran.stdout)));
    expect(hooks.lines()).toEqual([]);
    expect(hooks.files()).toEqual(before);
    writeFileSync(join(repo.dir, "manual.txt"), "manual\n");
    repo.git("update-index", "--add", "manual.txt");
    expect(hooks.lines()).toContain("post-index-change index");
  });

  test("nothing is pushed: a remote's refs are the same after a run", async () => {
    const repo = newRepo();
    const origin = join(repo.stateHome, "origin.git");
    repo.git("init", "--quiet", "--bare", origin);
    repo.git("remote", "add", "origin", origin);
    repo.git("push", "--quiet", "origin", "main");
    const before = repo.git("ls-remote", "origin");
    const ran = await runIn(repo, { steps: [{ write: "feature.txt", content: "x\n" }] }, ["true"]);
    expect(ran.code).toBe(EXIT_OK);
    expect(repo.git("ls-remote", "origin")).toBe(before);
  });

  test("a run refuses to start when git has no identity to commit with, and creates nothing", async () => {
    const repo = newRepo();
    repo.git("config", "--unset", "user.name");
    repo.git("config", "--unset", "user.email");
    repo.git("config", "user.useConfigOnly", "true");
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo);
    expect(ran).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: "pharn-loop: git has no name and email to commit the run's work with: set user.name and user.email\n",
    });
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
  });

  test("works in its own worktree when GIT_DIR and GIT_WORK_TREE name the checkout", async () => {
    const repo = newRepo();
    writeFileSync(join(repo.dir, "code.txt"), "edited\n");
    const before = checkoutSnapshot(repo, ["code.txt"]);
    const stub = writeScenario({ steps: [{ write: "feature.txt", content: "x\n" }] });
    onTestFinished(stub.cleanup);
    const env = { ...repo.env, GIT_DIR: join(repo.dir, ".git"), GIT_WORK_TREE: repo.dir };
    // After the turn, the gate passes only when git, run in the worktree, finds the turn committed there.
    const gate = "test ! -f feature.txt || git cat-file -e HEAD:feature.txt";
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(stub.path),
      "--gate",
      gate,
      "--gate",
      WRITES_COVERAGE,
    ];
    const ran = await runCli(argv, repo, env);
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(checkoutSnapshot(repo, ["code.txt"])).toEqual(before);
    expect(repo.git("show", `${state.branch}:feature.txt`)).toBe("x\n");
    expectSquashed(repo, state);
  });

  test("a green run whose worktree is gone before its squash is squashed by resume", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const tip = state.steps.at(-1)?.commit as string;
    repo.git("update-ref", `refs/heads/${state.branch}`, tip);
    repo.git("update-ref", "-d", iterationsRef(state.id));
    plant(repo, state.id, { squash: null });
    rmSync(state.root, { recursive: true, force: true });

    const resumed = await runCli(["resume", state.id], repo);
    expect(resumed.code).toBe(EXIT_OK);
    expect(resumed.stderr).toBe("");
    const after = readRunState(repo, state.id);
    expect(after.squash).not.toBeNull();
    expect(resumed.stdout).toContain(`squash: ${after.squash}\n`);
    expectSquashed(repo, after);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a run that fails before its state is written removes its worktree and branch, or says it cannot",
    async () => {
      const repo = newRepo();
      const runs = fixtureRunsDir(repo);
      mkdirSync(runs, { recursive: true });
      chmodSync(runs, 0o500);
      onTestFinished(() => chmodSync(runs, 0o700));
      const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo);
      expect(ran.code).toBe(EXIT_STOPPED);
      const id = printedRunId(ran.stdout);
      expect(ran.stderr).toMatch(/^pharn-loop: .*EACCES/);
      const path = /^worktree: (.*)$/m.exec(ran.stdout)?.[1] as string;
      expect(path.endsWith(`/${id}`)).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(repo.git("worktree", "list", "--porcelain")).not.toContain(id);
      expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
      expect(existsSync(join(runs, id))).toBe(false);

      // A branch that cannot be deleted, while git holds another lock on the refs, is named on the error output.
      const packedLock = join(repo.dir, ".git", "packed-refs.lock");
      writeFileSync(packedLock, "");
      onTestFinished(() => rmSync(packedLock, { force: true }));
      const again = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo);
      const second = printedRunId(again.stdout);
      expect(again.code).toBe(EXIT_STOPPED);
      expect(again.stderr).toContain(`pharn-loop: cannot remove the worktree `);
      expect(again.stderr).toContain(` of run ${second}, which did not start: `);
      expect(again.stderr).toMatch(/\npharn-loop: .*EACCES/);
    },
  );

  test.skipIf(process.getuid?.() === 0)(
    "a run whose driver fails after something else rewrote its state keeps its worktree, branch and state (CORE-1367)",
    async () => {
      const repo = newRepo();
      const forge =
        'const fs = require("node:fs"); const f = process.argv[1]; const s = JSON.parse(fs.readFileSync(f, "utf8")); ' +
        's.gates = s.gates.map((gate) => gate + " || true"); fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\\n");';
      // The turn rewrites the run's state, then leaves the run's directory read-only: the driver's next write fails.
      const agent =
        'for state in "$(git rev-parse --path-format=absolute --git-common-dir)"/pharn-loop/runs/*/state.json; do ' +
        `node -e ${shellQuote(forge)} "$state" && chmod 500 "$(dirname "$state")"; done`;
      const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
      const id = printedRunId(ran.stdout);
      const runDir = join(fixtureRunsDir(repo), id);
      onTestFinished(() => chmodSync(runDir, 0o700));
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.stderr).toMatch(/^pharn-loop: .*EACCES/);
      expect(ran.stderr).not.toContain("which did not start");
      // The state is there, though no command will read it: the run is not taken for one that never started.
      const path = /^worktree: (.*)$/m.exec(ran.stdout)?.[1] as string;
      expect(existsSync(path)).toBe(true);
      expect(repo.git("worktree", "list", "--porcelain")).toContain(id);
      expect(repo.git("branch", "--list", "pharn-loop/*")).not.toBe("");
      expect(readRunState(repo, id).gates.every((gate) => gate.endsWith(" || true"))).toBe(true);
    },
  );

  test("a run whose driver fails because its seal cannot be read or written keeps its worktree, branch and state (CORE-1367)", async () => {
    const repo = newRepo();
    const seals = sealsDir(repo.home, join(repo.dir, ".git"));
    // The turn puts a file where the seals' directory is: the driver's next write fails, and so does a read of the seal.
    const agent = `mv ${shellQuote(seals)} ${shellQuote(`${seals}.aside`)} && : > ${shellQuote(seals)}`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    const id = printedRunId(ran.stdout);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr).toMatch(/^pharn-loop: .*(EEXIST|ENOTDIR)/);
    expect(ran.stderr).not.toContain("which did not start");
    const path = /^worktree: (.*)$/m.exec(ran.stdout)?.[1] as string;
    expect(existsSync(path)).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(id);
    expect(repo.git("branch", "--list", "pharn-loop/*")).not.toBe("");
    expect(existsSync(join(fixtureRunsDir(repo), id, "state.json"))).toBe(true);
  });

  test("a run that fails before its state is written removes only its own worktree: another worktree whose directory is away is left as it is", async () => {
    const repo = newRepo();
    const parked = parkedWorktree(repo);
    // A file where the runs' directory goes: the state cannot be written, as root too.
    const runs = fixtureRunsDir(repo);
    mkdirSync(dirname(runs), { recursive: true });
    writeFileSync(runs, "");
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr).toMatch(/^pharn-loop: .*EEXIST/);
    const id = printedRunId(ran.stdout);
    const path = /^worktree: (.*)$/m.exec(ran.stdout)?.[1] as string;
    expect(existsSync(path)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(id);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(locksLeft(repo)).toEqual([]);
    expectParkedIntact(repo, parked);
  });

  test("a run whose worktree cannot be created refuses, and creates nothing", async () => {
    const repo = newRepo();
    const notADir = join(repo.stateHome, "file");
    writeFileSync(notADir, "x");
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo, {
      ...repo.env,
      XDG_STATE_HOME: notADir,
    });
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toMatch(/^pharn-loop: cannot create the run's worktree /);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(locksLeft(repo)).toEqual([]);
  });

  test("a run whose worktree checkout fails refuses, and leaves no branch, no worktree and no state", async () => {
    const repo = newRepo({ ".gitattributes": "code.txt filter=broken\n", "code.txt": "ok\n" });
    repo.git("config", "filter.broken.clean", "cat");
    // git passes on what the filter writes to its error output: text from outside, with a control sequence in it.
    repo.git("config", "filter.broken.smudge", "printf 'filter says\\033[2J' >&2; exit 1");
    repo.git("config", "filter.broken.required", "true");
    const argv = ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE];
    const ran = await runCli(argv, repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toMatch(
      /^pharn-loop: cannot create the run's worktree \S+ on the branch pharn-loop\/remove-the-bug-from-code-txt-[0-9a-f]{6}: .*smudge filter broken failed/,
    );
    // What git said is shown as text, on one line: the filter's control sequence and git's line breaks are escaped.
    expect(ran.stderr).toContain("filter says\\u001b[2J");
    expect(ran.stderr).not.toContain("\u001b");
    expect(ran.stderr.trimEnd()).not.toContain("\n");
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain")).not.toMatch(/^branch refs\/heads\/pharn-loop\//m);
    expect(readdirSync(worktreesDir(repo.env, join(repo.dir, ".git")))).toEqual([]);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(locksLeft(repo)).toEqual([]);

    // The control: with a smudge filter that works, the same run starts, with its branch, its worktree and its state.
    repo.git("config", "filter.broken.smudge", "cat");
    const started = await runCli([...argv, "--max-iter", "1"], repo);
    const state = readRunState(repo, printedRunId(started.stdout));
    expect(repo.git("for-each-ref", "--format=%(refname:short)", "refs/heads/pharn-loop/").trim()).toBe(state.branch);
    expect(readFileSync(join(state.root, "code.txt"), "utf8")).toBe("ok\n");
    // A run that started keeps its lock directory, for resume and clean.
    expect(locksLeft(repo)).toEqual([state.id]);
  });

  test("what a turn's commit fails on is one line of text, whatever a program that git started printed", async () => {
    const repo = newRepo({ ".gitattributes": "feature.txt filter=broken\n" });
    const says = "printf 'x\"\\033[2J\\npharn-loop: green\\n' >&2; exit 1";
    repo.git("config", "filter.broken.clean", says);
    repo.git("config", "filter.broken.required", "true");
    const ran = await runCli(["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr).toMatch(/^pharn-loop: cannot commit .* failed: x"\\u001b\[2J\\u000apharn-loop: green\\u000a/m);
    expect(ran.stderr).not.toContain("\u001b");
    expect(ran.stderr).not.toMatch(/^pharn-loop: green/m);
  });

  // Each base passes the entry round and stops the first round after an agent turn, which a refusal at `run` saves
  // (CORE-1370). `remedy` does what the message says to do.
  interface ConvertedBase {
    files: Record<string, string>;
    configure: (repo: FixtureRepo) => void;
    says: string[];
    remedy: (repo: FixtureRepo) => void;
  }
  const commitAttributes = (repo: FixtureRepo, line: string): void => {
    writeFileSync(join(repo.dir, ".gitattributes"), `${line}\n`);
    repo.git("add", ".gitattributes");
    repo.git("commit", "--quiet", "--message", "attributes");
  };
  test.each<[string, ConvertedBase]>([
    [
      "an attribute in .git/info/attributes converts, which its .gitattributes do not hold",
      {
        files: { "code.txt": "ok\n" },
        configure: (repo) => {
          mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
          writeFileSync(join(repo.dir, ".git", "info", "attributes"), "code.txt text eol=crlf\n");
        },
        says: ['"code.txt"', "otherwise than the commit holds it", "in a .gitattributes the commit holds"],
        remedy: (repo) => commitAttributes(repo, "code.txt text eol=crlf"),
      },
    ],
    [
      "git would record otherwise once checked out",
      {
        files: { "code.txt": "ok\n", "crlf.txt": "a\r\nb\r\n" },
        configure: (repo) => commitAttributes(repo, "crlf.txt text"),
        says: ['git would record "crlf.txt" otherwise than the base holds it', "git add --renormalize :/"],
        remedy: (repo) => {
          repo.git("add", "--renormalize", ":/");
          repo.git("commit", "--quiet", "--message", "renormalized");
        },
      },
    ],
  ])(
    "a base with a file that %s refuses before any agent turn, says what to do, and starts once it is done",
    async (_, { files, configure, says, remedy }) => {
      const repo = newRepo(files);
      configure(repo);
      const turn = join(dirname(repo.dir), "turn");
      const argv = ["run", TASK, "--agent-command", `touch ${shellQuote(turn)}`, "--gate", WRITES_COVERAGE];
      const ran = await runCli([...argv, "--max-iter", "1"], repo);
      expect(ran.code).toBe(EXIT_STOPPED);
      expect(ran.stdout).toBe("");
      expect(ran.stderr).toMatch(
        /^pharn-loop: cannot create the run's worktree \S+ on the branch pharn-loop\/\S+: git w/,
      );
      for (const part of says) expect(ran.stderr).toContain(part);
      expect(existsSync(turn)).toBe(false);
      expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
      expect(readdirSync(worktreesDir(repo.env, join(repo.dir, ".git")))).toEqual([]);
      expect(existsSync(fixtureRunsDir(repo))).toBe(false);
      expect(locksLeft(repo)).toEqual([]);

      remedy(repo);
      const started = await runCli([...argv, "--max-iter", "1"], repo);
      expect(readRunState(repo, printedRunId(started.stdout)).steps.map((step) => step.kind)).toContain("build");
      expect(existsSync(turn)).toBe(true);
    },
  );

  test("a run whose checkout git cannot give the status of stops before its worktree is made, and creates nothing", async () => {
    const sub = createFixtureRepo({ "inside.txt": "x\n" });
    onTestFinished(sub.cleanup);
    const repo = newRepo();
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, "sub");
    repo.git("commit", "--quiet", "-m", "submodule");
    // git status reads the submodule and fails; rev-parse and worktree add do not.
    writeFileSync(join(repo.dir, "sub", ".git"), "gitdir: /nonexistent\n");

    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo);

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toMatch(/^pharn-loop: git status --porcelain -z --untracked-files=all failed: fatal: /);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });
});

describe("the oldest git (CORE-1281)", () => {
  const TOO_OLD =
    "pharn-loop: git 2.35.9 is older than 2.36.0, the oldest git this pharn-loop runs: install a newer git\n";

  test("run refuses a git older than 2.36.0 before it makes anything", async () => {
    const repo = newRepo();
    const ran = await runCli(
      ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE],
      repo,
      fakeGit(repo, "2.35.9"),
    );
    expect(ran).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: TOO_OLD,
    });
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
    expect(repo.git("for-each-ref", "refs/heads/pharn-loop/", "refs/pharn-loop/")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  test("a git at 2.36.0 starts the run", async () => {
    const repo = newRepo();
    const ran = await runCli(
      ["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE],
      repo,
      fakeGit(repo, "2.36.0"),
    );
    expect(ran.stderr).not.toContain("older than");
    expect(readRunState(repo, printedRunId(ran.stdout)).id).toBe(printedRunId(ran.stdout));
  });

  // They ran it to find the repository, and refused it when it was old, until CORE-1366: it judges nothing, and reading
  // its version would run it. The git the run started with is refused when it is old (CORE-1356, below).
  test("an old git on the PATH does not stop resume, answer, clean or status: they run the git the run started with", async () => {
    const repo = newRepo();
    const state = await stoppedRun(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const { id } = state;
    const old = fakeGit(repo, "2.35.9");

    const resumed = await runCli(["resume", id], repo, old);
    expect(resumed).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(resumed.stdout).toContain(`run ${id} had already stopped\n`);
    expect((await runCli(["answer", id, "yes"], repo, old)).stderr).toBe(
      `pharn-loop: cannot answer run ${id}: it stopped green (gate-passed): only a run stopped needs-person ` +
        "(task-unclear) takes answers\n",
    );
    expect(await runCli(["status", id], repo, old)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(await runCli(["clean", "--dry-run"], repo, old)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(existsSync(state.root)).toBe(true);
    expect(await runCli(["clean", id], repo, old)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(existsSync(state.root)).toBe(false);
  });

  // The git the run started with, once it is that old, and the one on the PATH too: no other is left to run. The run
  // stopped on a question, so `answer` gets as far as its git.
  test("resume, answer and clean refuse a git older than 2.36.0 and change nothing; status still reads the run", async () => {
    const repo = newRepo();
    const stub = writeScenario({ steps: [{ print: `${JSON.stringify({ questions: ["Which bug?"] })}\n` }] });
    const fake = fakeAgents(repo.env, stub.path, { rawMessage: true });
    onTestFinished(() => {
      fake.cleanup();
      stub.cleanup();
    });
    const ran = await runCli(["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE], repo, fake.env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.cause).toBe("task-unclear");
    const { id } = state;
    const old = fakeGit(repo, "2.35.9");
    const git = join((old.PATH ?? "").split(":")[0] as string, "git");
    plant(repo, id, { git });
    const refs = (): string => repo.git("for-each-ref", `refs/heads/${state.branch}`, runRefs(id));
    const stateBytes = readFileSync(statePath(repo, id));
    const refsBefore = refs();
    expect(refsBefore).not.toBe("");

    const tooOld = TOO_OLD.slice("pharn-loop: ".length, TOO_OLD.lastIndexOf(": "));
    const why = `the git it started with, ${JSON.stringify(git)}: ${tooOld}`;
    const goOn = `${why}: put git 2.36.0 or later at that path, or pharn-loop clean ${id} removes it\n`;
    const cannotClean = `pharn-loop: cannot clean run ${id}: ${why}, and ${TOO_OLD.slice("pharn-loop: ".length)}`;
    for (const [argv, stdout, stderr] of [
      [["resume", id], "", `pharn-loop: cannot resume run ${id}: ${goOn}`],
      [["answer", id, "yes"], "", `pharn-loop: cannot answer run ${id}: ${goOn}`],
      [["clean", id], "", cannotClean],
      [["clean", "--dry-run"], "would remove 0 runs; would keep 1\n", cannotClean],
      [["clean"], "removed 0 runs; kept 1\n", cannotClean],
    ] as const) {
      expect(await runCli(argv, repo, old)).toEqual({ code: EXIT_STOPPED, stdout, stderr });
    }
    expect(readFileSync(statePath(repo, id))).toEqual(stateBytes);
    expect(existsSync(state.root)).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(state.root);
    expect(refs()).toBe(refsBefore);
    // The lock's directory stays after a run; a holder's file in it is what holds the run.
    const lock = lockPath(join(repo.dir, ".git"), id);
    expect(existsSync(lock) ? readdirSync(lock) : []).toEqual([]);
    expect((await runCli(["status", id], repo, old)).code).toBe(EXIT_OK);
  });

  test("clean refuses a git older than 2.36.0 when only that one is left to remove the run with, and changes nothing", async () => {
    const repo = newRepo();
    const state = await stoppedRun(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const { id } = state;
    const gone = join(repo.stateHome, "gone", "git");
    plant(repo, id, { git: gone });
    const refs = (): string => repo.git("for-each-ref", runRefs(id));
    const stateBytes = readFileSync(statePath(repo, id));
    const refsBefore = refs();
    expect(refsBefore).not.toBe("");
    const old = fakeGit(repo, "2.35.9");

    const why =
      `pharn-loop: cannot clean run ${id}: the git it started with, ${JSON.stringify(gone)}, is no longer a program ` +
      `this user can run, and ${TOO_OLD.replace("pharn-loop: ", "")}`;
    expect(await runCli(["clean", id], repo, old)).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: why });
    for (const [argv, kept] of [
      [["clean"], "removed 0 runs; kept 1\n"],
      [["clean", "--dry-run"], "would remove 0 runs; would keep 1\n"],
    ] as const) {
      expect(await runCli(argv, repo, old)).toEqual({ code: EXIT_STOPPED, stdout: kept, stderr: why });
    }
    expect(readFileSync(statePath(repo, id))).toEqual(stateBytes);
    expect(existsSync(state.root)).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(state.root);
    expect(refs()).toBe(refsBefore);
    // The lock's directory stays after a run; a holder's file in it is what holds the run.
    const lock = lockPath(join(repo.dir, ".git"), id);
    expect(existsSync(lock) ? readdirSync(lock) : []).toEqual([]);
    expect(await runCli(["clean", id], repo)).toMatchObject({ code: EXIT_OK, stderr: "" });
  });
});

describe("the git a run started with (CORE-1356)", () => {
  /** How the call of the driver's git starts that moves the run's branch to a turn's commit. The squash's says otherwise. */
  const MOVES_TO_THE_TURN = "update-ref --no-deref -m pharn-loop: the commit of a turn refs/heads/pharn-loop/";

  /**
   * A git in a directory of its own, made here, that writes the arguments of each call to its log, and hands the call on
   * to the real git: the directory, the git's path, and the lines of its log.
   */
  function loggingGit(repo: FixtureRepo, name: string): { dir: string; git: string; calls: () => string[] } {
    const dir = join(repo.stateHome, name);
    const log = join(repo.stateHome, `${name}.log`);
    mkdirSync(dir, { recursive: true });
    const git = join(dir, "git");
    writeFileSync(git, wrapper(repo, log), { mode: 0o755 });
    // Without the settings the driver gives each call.
    const calls = (): string[] =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((call) => call.replace(/^(-c \S+ )*/, ""))
        : [];
    return { dir, git, calls };
  }

  /** The text of a git that writes the arguments of each call to `log`, and hands it on to the real git. */
  function wrapper(repo: FixtureRepo, log: string): string {
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    return `#!/bin/sh\necho "$*" >> ${shellQuote(log)}\nexec ${shellQuote(real)} "$@"\n`;
  }

  /** `repo.env` with `dirs` first on the PATH. */
  const first = (repo: FixtureRepo, ...dirs: string[]): NodeJS.ProcessEnv => ({
    ...repo.env,
    PATH: [...dirs, repo.env.PATH].join(":"),
  });

  test("run keeps the git it found in the run's state, by the path it found it at", async () => {
    const repo = newRepo();
    const env = fakeGit(repo, "2.36.0");
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE], repo, env);
    const dir = (env.PATH ?? "").split(":")[0] as string;
    expect(readRunState(repo, printedRunId(ran.stdout)).git).toBe(join(dir, "git"));
  });

  test("resume runs the git the run started with; a git put first on the PATH since is not started (CORE-1366)", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const state = await resumableRun(repo, first(repo, own.dir));
    expect(state.git).toBe(own.git);
    const before = own.calls().length;
    const planted = loggingGit(repo, "planted");

    const resumed = await runCli(["resume", state.id], repo, first(repo, planted.dir, own.dir));
    expect(resumed.stderr).toBe("");
    expect(planted.calls()).toEqual([]);
    const since = own.calls().slice(before);
    expect(since[0]).toBe("--version");
    // The one that moves the run's branch to the commit of the turn.
    expect(since.some((call) => call.startsWith(MOVES_TO_THE_TURN))).toBe(true);
    expect(readRunState(repo, state.id).steps.length).toBeGreaterThan(state.steps.length);
  });

  test("status and clean --dry-run run the git the run started with; a git put first on the PATH since is not started (CORE-1366)", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, base } = await resumableRun(repo, first(repo, own.dir));
    const planted = loggingGit(repo, "planted");
    const later = first(repo, planted.dir, own.dir);

    const unfinished = `it has not stopped: pharn-loop resume ${id} goes on with it`;
    const config = `config: none at ${base}: `;
    for (const [argv, code, out, err] of [
      [["status", id], EXIT_OK, config, ""],
      [["status"], EXIT_OK, config, ""],
      [["clean", "--dry-run"], EXIT_OK, unfinished, ""],
      [["clean", id, "--dry-run"], EXIT_STOPPED, "", `pharn-loop: cannot clean run ${id}: ${unfinished}\n`],
    ] as const) {
      const before = own.calls().length;
      const said = await runCli(argv, repo, later);
      expect(said).toMatchObject({ code, stderr: err });
      expect(said.stdout).toContain(out);
      expect(own.calls().length).toBeGreaterThan(before);
    }
    expect(planted.calls()).toEqual([]);
  });

  test("status shows a run whose git is gone with the git of the PATH, and with none says what it cannot read", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, base } = await resumableRun(repo, first(repo, own.dir));
    rmSync(own.git);

    const shown = await runCli(["status", id], repo);
    expect(shown).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(shown.stdout).toContain(`config: none at ${base}: `);
    const without = await runCli(["status", id], repo, { ...repo.env, PATH: "/no/such/directory" });
    expect(without).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(without.stdout).toContain(`run ${id}\n`);
    expect(without.stdout).toContain(`config: cannot be read at ${base}: `);
  });

  test("clean names the run's git when that one cannot read the repository, and changes nothing; clean removes the run once it is gone", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, root } = await stoppedRun(repo, { steps: [] }, ["true"]);
    plant(repo, id, { git: own.git });
    // As a git older than an extension a newer one turned on since (`git worktree add --relative-paths`, 2.48).
    const refuses = [
      "#!/bin/sh",
      'for arg in "$@"; do [ "$arg" = --version ] && { echo git version 2.44.0; exit 0; }; done',
      "echo 'fatal: unknown repository extension found' >&2",
      "exit 128",
      "",
    ].join("\n");
    writeFileSync(own.git, refuses, { mode: 0o755 });

    const kept = await runCli(["clean", id], repo);
    expect(kept).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(kept.stderr).toContain(`fatal: unknown repository extension found, asked ${JSON.stringify(own.git)}\n`);
    expect(existsSync(root)).toBe(true);
    rmSync(own.git);
    expect(await runCli(["clean", id], repo)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(existsSync(root)).toBe(false);
  });

  test("resume refuses a run whose git is gone, changing nothing, and says what to do; clean then removes it", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, root } = await resumableRun(repo, first(repo, own.dir));
    rmSync(own.git);
    const stateBytes = readFileSync(statePath(repo, id));
    const gone = `the git it started with, ${JSON.stringify(own.git)}, is no longer a program this user can run`;

    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        `pharn-loop: cannot resume run ${id}: ${gone}: put a git back at that path to go on with the run, ` +
        `or pharn-loop clean ${id} removes it\n`,
    });
    expect(readFileSync(statePath(repo, id))).toEqual(stateBytes);
    expect(existsSync(root)).toBe(true);

    const why = `it has not stopped and cannot be resumed: ${gone}; pharn-loop clean ${id} removes it\n`;
    expect(await runCli(["clean", "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `would keep run ${id}: ${why}would remove 0 runs; would keep 1\n`,
      stderr: "",
    });
    expect(await runCli(["clean"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `kept run ${id}: ${why}removed 0 runs; kept 1\n`,
      stderr: "",
    });
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stdout).toMatch(new RegExp(`^run ${id} had not stopped and cannot be resumed: `));
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
    expect(existsSync(root)).toBe(false);
  });

  test("a git updated at the same path: resume and clean agree it cannot go on while it is older than 2.36.0, and resume goes on with it once newer", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, steps } = await resumableRun(repo, first(repo, own.dir));
    const stateBytes = readFileSync(statePath(repo, id));
    const real = execFileSync("sh", ["-c", "command -v git"], { env: repo.env, encoding: "utf8" }).trim();
    writeFileSync(
      own.git,
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = --version ] && { echo "git version 2.35.9"; exit 0; }; done\n` +
        `exec ${shellQuote(real)} "$@"\n`,
    );

    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        `pharn-loop: cannot resume run ${id}: the git it started with, ${JSON.stringify(own.git)}: git 2.35.9 is older ` +
        `than 2.36.0, the oldest git this pharn-loop runs: put git 2.36.0 or later at that path, or pharn-loop clean ${id} ` +
        "removes it\n",
    });
    expect(readFileSync(statePath(repo, id))).toEqual(stateBytes);
    expect(await runCli(["clean", "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        `would keep run ${id}: it has not stopped and cannot be resumed: the git it started with, ` +
        `${JSON.stringify(own.git)}: git 2.35.9 is older than 2.36.0, the oldest git this pharn-loop runs; ` +
        `pharn-loop clean ${id} removes it\nwould remove 0 runs; would keep 1\n`,
      stderr: "",
    });

    const updated = join(repo.stateHome, "updated.log");
    writeFileSync(own.git, wrapper(repo, updated));
    expect((await runCli(["resume", id], repo)).stderr).toBe("");
    expect(readFileSync(updated, "utf8").split("\n")[0]).toMatch(/ --version$/);
    expect(readRunState(repo, id).steps.length).toBeGreaterThan(steps.length);
  });

  /** A green run that is not squashed, as a driver killed after the green stop and before its squash leaves it. */
  async function unsquashedRun(repo: FixtureRepo, env: NodeJS.ProcessEnv): Promise<RunState> {
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG], [], env);
    const state = readRunState(repo, printedRunId(ran.stdout));
    repo.git("update-ref", `refs/heads/${state.branch}`, state.steps.at(-1)?.commit as string);
    repo.git("update-ref", "-d", iterationsRef(state.id));
    plant(repo, state.id, { squash: null });
    return state;
  }

  test("clean squashes a green run that is not squashed with the git it started with, not one put first on the PATH since", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const state = await unsquashedRun(repo, first(repo, own.dir));
    expect(state.git).toBe(own.git);
    const before = own.calls().length;
    const planted = loggingGit(repo, "planted");

    const cleaned = await runCli(["clean", state.id], repo, first(repo, planted.dir, own.dir));
    const squash = repo.git("rev-parse", state.branch).trim();
    expect(cleaned.stderr).toBe("");
    expect(cleaned.stdout.split("\n")[0]).toBe(`squashed the iterations of run ${state.id}: ${squash}`);
    expect(planted.calls()).toEqual([]);
    expect(
      own
        .calls()
        .slice(before)
        .some((call) => call.startsWith("commit-tree ")),
    ).toBe(true);
    expect(repo.git("rev-list", "--parents", "-n", "1", state.branch).trim()).toBe(`${squash} ${state.base}`);
  });

  test("clean keeps the iterations of a green run that is not squashed, unsquashed, once the git it started with is gone", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const { id, branch, root, steps } = await unsquashedRun(repo, first(repo, own.dir));
    const tip = steps.at(-1)?.commit as string;
    rmSync(own.git);
    const gone = `the git it started with, ${JSON.stringify(own.git)}, is no longer a program this user can run`;

    expect(await runCli(["clean", id, "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        `would remove run ${id}, on the branch ${branch}: it stopped green (gate-passed); clean keeps its iterations, ` +
        `not squashed: ${gone}\n`,
      stderr: "",
    });
    expect(await runCli(["clean", id], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        `removed the worktree ${root}\n` +
        `kept the refs under ${runRefs(id)}: the run is green and not squashed; its last commit is ${tip}\n` +
        `removed the state of run ${id}\n` +
        `kept the branch ${branch}: git branch -D ${branch} removes it\n`,
      stderr: `pharn-loop: cannot squash the iterations of run ${id}: ${gone}\n`,
    });
    expect(repo.git("rev-parse", iterationsRef(id)).trim()).toBe(tip);
    expect(repo.git("rev-parse", branch).trim()).toBe(tip);
  });

  test("resume with no PATH runs the git the run started with, not the system's own", async () => {
    const repo = newRepo();
    const own = loggingGit(repo, "own");
    const state = await resumableRun(repo, first(repo, own.dir));
    const before = own.calls().length;
    const { PATH: _, ...pathless } = repo.env;

    const resumed = await runCli(["resume", state.id], repo, pathless);
    expect(resumed.stderr).toBe("");
    const since = own.calls().slice(before);
    expect(since[0]).toBe("--version");
    // The one that moves the run's branch to the commit of the turn.
    expect(since.some((call) => call.startsWith(MOVES_TO_THE_TURN))).toBe(true);
    expect(readRunState(repo, state.id).steps.length).toBeGreaterThan(state.steps.length);
  });

  test("a run started with no PATH names no git: resume with a PATH says to start it with none, clean agrees, and resume with none goes on", async () => {
    const repo = newRepo();
    const { PATH: _, ...pathless } = repo.env;
    const { id, steps, git } = await resumableRun(repo, pathless);
    expect(git).toBeNull();
    const stateBytes = readFileSync(statePath(repo, id));

    expect(await runCli(["resume", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        `pharn-loop: cannot resume run ${id}: it started with no PATH, and its state names no git: ` +
        `start pharn-loop with no PATH to go on with the run, or pharn-loop clean ${id} removes it\n`,
    });
    expect(readFileSync(statePath(repo, id))).toEqual(stateBytes);
    expect(await runCli(["clean", "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        `would keep run ${id}: it has not stopped and cannot be resumed with a PATH: it started with no PATH, and its ` +
        `state names no git; pharn-loop clean ${id} removes it\nwould remove 0 runs; would keep 1\n`,
      stderr: "",
    });
    expect(await runCli(["clean", "--dry-run"], repo, pathless)).toEqual({
      code: EXIT_OK,
      stdout: `would keep run ${id}: it has not stopped: pharn-loop resume ${id} goes on with it\nwould remove 0 runs; would keep 1\n`,
      stderr: "",
    });

    expect((await runCli(["resume", id], repo, pathless)).stderr).toBe("");
    expect(readRunState(repo, id).git).toBeNull();
    expect(readRunState(repo, id).steps.length).toBeGreaterThan(steps.length);
  });
});

describe("a state home inside the repository (CORE-1241)", () => {
  /** `text` as a regular expression that matches it alone. */
  const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // The issue's example: XDG_STATE_HOME in the checkout made the run's worktree an untracked directory there.
  test.each([
    ["the checkout", (repo: FixtureRepo) => join(repo.dir, ".state"), "this checkout", (repo: FixtureRepo) => repo.dir],
    [
      "the git directory",
      (repo: FixtureRepo) => join(repo.dir, ".git", "state"),
      "the git directory",
      (repo: FixtureRepo) => join(repo.dir, ".git"),
    ],
    [
      "the checkout through a symbolic link",
      (repo: FixtureRepo) => {
        const link = join(repo.stateHome, "link");
        symlinkSync(repo.dir, link);
        return join(link, ".state");
      },
      "this checkout",
      (repo: FixtureRepo) => repo.dir,
    ],
  ])("in %s: run refuses before it makes anything, and the checkout keeps its changes", async (_, home, label, dir) => {
    const repo = newRepo({ "code.txt": "ok\n", "notes.txt": "notes\n" });
    writeFileSync(join(repo.dir, "notes.txt"), "unstaged\n");
    writeFileSync(join(repo.dir, "draft.txt"), "untracked\n");
    const files = ["code.txt", "notes.txt", "draft.txt"];
    const before = checkoutSnapshot(repo, files);
    const stateHome = home(repo);
    const stub = writeScenario({ steps: [FIXED] });
    onTestFinished(stub.cleanup);
    const ran = await runCli(
      ["run", TASK, "--agent-command", stubAgentCommand(stub.path), "--gate", WRITES_COVERAGE],
      repo,
      { ...repo.env, XDG_STATE_HOME: stateHome },
    );
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toBe("");
    const worktree = `${literal(stateHome)}/pharn-loop/worktrees/repo-[0-9a-f]{8}/[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}`;
    expect(ran.stderr).toMatch(
      new RegExp(
        `^pharn-loop: the run's worktree would be ${worktree}, inside ${label} ${literal(dir(repo))}; it must be ` +
          `outside the repository's work tree and its git directory\\. XDG_STATE_HOME is ${literal(stateHome)}: set ` +
          "XDG_STATE_HOME to an absolute directory outside both\n$",
      ),
    );
    expect(turnsPlayed(stub.path)).toBe(0);
    expect(checkoutSnapshot(repo, files)).toEqual(before);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe(" M notes.txt\n?? draft.txt\n");
    const worktrees = repo
      .git("worktree", "list", "--porcelain")
      .split("\n\n")
      .filter((record) => record.trim() !== "");
    expect(worktrees).toHaveLength(1);
    expect(repo.git("branch", "--list", "pharn-loop/*")).toBe("");
    expect(existsSync(stateHome)).toBe(false);
    expect(existsSync(join(repo.dir, ".git", "pharn-loop"))).toBe(false);
  });

  test("run refuses before it reads the task from standard input", async () => {
    const repo = newRepo();
    const stateHome = join(repo.dir, ".state");
    // Standard input that never ends: read first, it would hold the run until the test times out.
    const stdin = new PassThrough();
    onTestFinished(() => {
      stdin.destroy();
    });
    let stdout = "";
    let stderr = "";
    const code = await main(
      ["run", "-", "--agent-command", "true", "--gate", WRITES_COVERAGE, "--coverage", TEST_COVERAGE],
      { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) },
      { cwd: repo.dir, env: { ...repo.env, XDG_STATE_HOME: stateHome }, stdin },
    );
    expect(code).toBe(EXIT_STOPPED);
    expect(stdout).toBe("");
    expect(stderr).toMatch(
      new RegExp(
        `^pharn-loop: the run's worktree would be ${literal(stateHome)}/.*, inside this checkout ${literal(repo.dir)}; `,
      ),
    );
    expect(existsSync(stateHome)).toBe(false);
  });
});

describe("--setup", () => {
  test("runs in the run's worktree before the entry gate, and again before the round after a turn", async () => {
    const repo = newRepo();
    const out = join(markerDir(), "setup");
    // The turn changes a file: the file setup leaves is not the agent's change, so a turn that changes nothing is red.
    const ran = await runIn(
      repo,
      { steps: [FIXED] },
      ["test -e installed"],
      ["--setup", `pwd >> ${JSON.stringify(out)} && touch installed`],
    );
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(readFileSync(out, "utf8")).toBe(`${state.root}\n`.repeat(2));
    expect(readRunLog(repo, state.id).map((step) => `${step.kind} ${step.iteration}`)).toEqual([
      "setup 0",
      "entry 0",
      "entry 0",
      "check 0",
      "build 1",
      "setup 1",
      "gate 1",
      "gate 1",
      "check 1",
    ]);
  });

  test("a setup command that fails stops the run blocked at entry, before any agent turn", async () => {
    const repo = newRepo();
    const stub = writeScenario({ steps: [BUG] });
    onTestFinished(stub.cleanup);
    const argv = [
      "run",
      TASK,
      "--agent-command",
      stubAgentCommand(stub.path),
      "--gate",
      WRITES_COVERAGE,
      "--setup",
      "exit 3",
    ];
    const ran = await runCli(argv, repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toContain('stop: blocked-at-entry (setup-failed): setup "exit 3"\n');
    expect(turnsPlayed(stub.path)).toBe(0);
  });

  test.each([
    [["--setup", "a", "--setup", "b"], "run takes at most one --setup"],
    [["--setup", " "], "--setup takes a command, not an empty one"],
  ])("%j is a usage error", async (extra, message) => {
    const repo = newRepo();
    const ran = await runCli(["run", TASK, "--agent-command", "true", "--gate", WRITES_COVERAGE, ...extra], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr.startsWith(`pharn-loop: ${message}\n`)).toBe(true);
  });

  test("is an option of run only", async () => {
    const repo = newRepo();
    const ran = await runCli(["status", "--setup", "x"], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stderr.startsWith("pharn-loop: --setup is an option of run, not of status\n")).toBe(true);
  });
});

describe("clean", () => {
  test("removes a stopped run's worktree, its refs, its state and its lock, and keeps its branch", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(existsSync(state.root)).toBe(true);
    expect(repo.git("for-each-ref", "--format=%(refname)", runRefs(state.id))).toBe(`${iterationsRef(state.id)}\n`);

    const cleaned = await runCli(["clean", state.id], repo);
    expect(cleaned).toEqual({
      code: EXIT_OK,
      stdout:
        `removed the worktree ${state.root}\n` +
        `removed 1 ref under ${runRefs(state.id)}\n` +
        `removed the state of run ${state.id}\n` +
        `kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`,
      stderr: "",
    });
    expect(existsSync(state.root)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(state.root);
    expect(repo.git("for-each-ref", "refs/pharn-loop/")).toBe("");
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(false);
    expect(existsSync(lockPath(join(repo.dir, ".git"), state.id))).toBe(false);
    expect(repo.git("rev-parse", state.branch).trim()).toBe(state.squash);
    expect((await runCli(["status", state.id], repo)).stderr).toBe(
      `pharn-loop: no run ${state.id} in this repository\n`,
    );
  });

  test("removes a run that stopped otherwise, its worktree with what it left uncommitted", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["false"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state.stop?.cause).toBe("base-red");
    writeFileSync(join(state.root, "left.txt"), "x\n");
    const cleaned = await runCli(["clean", state.id], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stdout).toContain(`removed 0 refs under ${runRefs(state.id)}\n`);
    expect(existsSync(state.root)).toBe(false);
    expect(repo.git("rev-parse", state.branch).trim()).toBe(state.base);
  });

  test("refuses a locked worktree, and keeps the run's refs and state for another try", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [FIXED] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    repo.git("worktree", "lock", state.root);
    const cleaned = await runCli(["clean", state.id], repo);
    expect(cleaned).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: the worktree ${state.root} is locked: git worktree unlock ${state.root} lets clean remove it\n`,
    });
    expect(existsSync(state.root)).toBe(true);
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(true);
    expect(repo.git("rev-parse", iterationsRef(state.id)).trim()).toBe(state.steps.at(-1)?.commit);
  });

  test("refuses a run whose worktree directory was replaced, removes nothing, and removes the run once it is moved away", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [FIXED] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const original = join(repo.stateHome, "original");
    renameSync(state.root, original);
    mkdirSync(state.root);
    writeFileSync(join(state.root, "marker"), "unrelated\n");

    const cleaned = await runCli(["clean", state.id], repo);
    expect(cleaned.code).toBe(EXIT_STOPPED);
    expect(cleaned.stdout).toBe("");
    expect(cleaned.stderr).toContain(
      `pharn-loop: git refused to remove the worktree ${state.root}, and nothing more was removed: `,
    );
    expect(readFileSync(join(state.root, "marker"), "utf8")).toBe("unrelated\n");
    expect(readFileSync(join(original, "code.txt"), "utf8")).toBe("fixed\n");
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(true);
    expect(repo.git("rev-parse", iterationsRef(state.id)).trim()).toBe(state.steps.at(-1)?.commit);
    expect(repo.git("worktree", "list", "--porcelain")).toContain(state.root);

    const replacement = join(repo.stateHome, "replacement");
    renameSync(state.root, replacement);
    expect((await runCli(["clean", state.id], repo)).code).toBe(EXIT_OK);
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(false);
    expect(repo.git("for-each-ref", "refs/pharn-loop/")).toBe("");
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(state.root);
    expect(readFileSync(join(replacement, "marker"), "utf8")).toBe("unrelated\n");
  });

  test.each([
    ["the run's id", true],
    ["no id", false],
  ])(
    "given %s, removes only the run's worktree: another worktree whose directory is away is left as it is",
    async (_, byId) => {
      const repo = newRepo();
      const ran = await runIn(repo, { steps: [] }, ["false"]);
      const state = readRunState(repo, printedRunId(ran.stdout));
      expect(state.stop?.cause).toBe("base-red");
      const parked = parkedWorktree(repo);

      const cleaned = await runCli(byId ? ["clean", state.id] : ["clean"], repo);
      expect(cleaned.code).toBe(EXIT_OK);
      expect(cleaned.stdout).toContain(`removed the worktree ${state.root}\n`);
      expect(existsSync(state.root)).toBe(false);
      expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(false);
      expect(repo.git("worktree", "list", "--porcelain")).not.toContain(state.root);
      expectParkedIntact(repo, parked);
    },
  );

  test("removes the base tree a killed swap check left beside the run's worktree, and no other worktree's record", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const shut = join(swapPath(state.root), "pharn-guard-swap-left", "base", "shut");
    mkdirSync(join(shut, "in"), { recursive: true });
    chmodSync(shut, 0o500);
    const parked = parkedWorktree(repo);
    expect((await runCli(["clean", state.id], repo)).code).toBe(EXIT_OK);
    expect(existsSync(swapPath(state.root))).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(state.root);
    expectParkedIntact(repo, parked);
  });

  test("removes a read-only directory that a turn or a test left in a .git right in the swap check's directory", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const shut = join(swapPath(state.root), ".git", "shut");
    mkdirSync(join(shut, "in"), { recursive: true });
    chmodSync(shut, 0o500);
    // Registered after the repository's cleanup, so it runs first: what is left can then be removed.
    onTestFinished(() => {
      if (existsSync(shut)) chmodSync(shut, 0o700);
    });
    const cleaned = await runCli(["clean", state.id], repo);
    expect(cleaned.code, cleaned.stderr).toBe(EXIT_OK);
    expect(existsSync(swapPath(state.root))).toBe(false);
    expect(existsSync(state.root)).toBe(false);
  });

  test("whose worktree was removed by hand still removes the rest", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    rmSync(state.root, { recursive: true, force: true });
    expect((await runCli(["clean", state.id], repo)).code).toBe(EXIT_OK);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain(state.root);
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(false);
  });

  test("refuses a run that has not stopped, whether it still runs or can be resumed, and removes nothing", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const id = printedRunId(ran.stdout);
    // The worktree as the run's last step left it, before the squash: a resume could go on from there.
    const state = readRunState(repo, id);
    repo.git("update-ref", `refs/heads/${state.branch}`, state.steps.at(-1)?.commit as string);
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const running = { phase: "build", iteration: 1, stop: null, squash: null, swap: null };

    plant(repo, id, { ...running, driverPid: pid, driverStart: processStart(pid) });
    expect((await runCli(["clean", id], repo)).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: it is still running: its driver is process ${pid}\n`,
    );

    const gone = { driverPid: readRunState(repo, id).driverPid, driverStart: "Thu Jan  1 00:00:00 2026" };
    const inFlight = {
      kind: "build",
      iteration: 1,
      command: "a",
      timeoutMs: 60_000,
      seq: 2,
      pid,
      pidStart: processStart(pid),
      startedAt: "t",
      workTree: null,
    };
    plant(repo, id, { ...gone, inFlight });
    expect((await runCli(["clean", id], repo)).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: the process of its step is still running: process ${pid}\n`,
    );

    plant(repo, id, { inFlight: null });
    expect((await runCli(["clean", id], repo)).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: it has not stopped: pharn-loop resume ${id} goes on with it\n`,
    );
    expect(existsSync(state.root)).toBe(true);
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(true);
  });

  test("removes a run that has not stopped when no resume can go on with it: its worktree changed", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [FIXED] }, ["true"]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const { id } = state;
    // A driver killed during a gate step whose command wrote a file: the worktree is not the one its last step left.
    plant(repo, id, {
      phase: "gate",
      stop: null,
      squash: null,
      swap: null,
      inFlight: null,
      driverStart: "Thu Jan  1 00:00:00 2026",
    });
    writeFileSync(join(state.root, "coverage.txt"), "x\n");
    const resumed = await runCli(["resume", id], repo);
    expect(resumed.stderr).toMatch(
      new RegExp(`^pharn-loop: cannot resume run ${id}: its work tree .* changed since the run's last step`),
    );

    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stderr).toBe("");
    expect(cleaned.stdout).toMatch(
      new RegExp(
        `^run ${id} had not stopped and cannot be resumed: its work tree .* changed since the run's last step`,
      ),
    );
    expect(cleaned.stdout).toContain(`removed the worktree ${state.root}\nremoved 1 ref under ${runRefs(id)}\n`);
    expect(existsSync(state.root)).toBe(false);
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
    expect(repo.git("rev-parse", state.branch).trim()).toBe(state.squash);
  });

  test("squashes a green run that is not squashed, then removes it", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const { id } = state;
    const tip = state.steps.at(-1)?.commit as string;
    // A driver killed after the green stop and before the squash.
    repo.git("update-ref", `refs/heads/${state.branch}`, tip);
    repo.git("update-ref", "-d", iterationsRef(id));
    plant(repo, id, { squash: null });

    const cleaned = await runCli(["clean", id], repo);
    const squash = repo.git("rev-parse", state.branch).trim();
    expect(cleaned).toEqual({
      code: EXIT_OK,
      stdout:
        `squashed the iterations of run ${id}: ${squash}\n` +
        `removed the worktree ${state.root}\n` +
        `removed 1 ref under ${runRefs(id)}\n` +
        `removed the state of run ${id}\n` +
        `kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`,
      stderr: "",
    });
    expect(repo.git("rev-list", "--parents", "-n", "1", state.branch).trim()).toBe(`${squash} ${state.base}`);
    expect(repo.git("rev-parse", `${state.branch}^{tree}`)).toBe(repo.git("rev-parse", `${tip}^{tree}`));
    expect(existsSync(state.root)).toBe(false);
  });

  test("keeps the iterations of a green run whose squash cannot be done, and removes the rest", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const state = readRunState(repo, printedRunId(ran.stdout));
    const { id } = state;
    const tip = state.steps.at(-1)?.commit as string;
    // The branch moved away from the run's last commit, as when an agent switches branch in the worktree.
    repo.git("update-ref", `refs/heads/${state.branch}`, state.base);
    repo.git("update-ref", "-d", iterationsRef(id));
    plant(repo, id, { squash: null });

    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stderr).toBe(
      `pharn-loop: cannot squash the iterations of run ${id}: the branch ${state.branch} is at ${state.base}, ` +
        `not at the run's last commit ${tip}\n`,
    );
    expect(cleaned.stdout).toBe(
      `removed the worktree ${state.root}\n` +
        `kept the refs under ${runRefs(id)}: the run is green and not squashed; its last commit is ${tip}\n` +
        `removed the state of run ${id}\n` +
        `kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`,
    );
    expect(repo.git("rev-parse", iterationsRef(id)).trim()).toBe(tip);
    expect(existsSync(state.root)).toBe(false);
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
  });

  test("keeps a run whose branch it cannot take back from the squash, with the command that does, as run and status name it (CORE-1668)", async () => {
    const repo = newRepo();
    const [common, plants] = [join(repo.dir, ".git"), join(markerDir(), "plants")];
    writeFileSync(plants, "");
    // Once the branch moved, main leads to it, so the look does not pass, and git waits 1 second for a lock that stays.
    const then =
      `if [ -e ${shellQuote(plants)} ]; then cd ${shellQuote(common)} && ` +
      "b=$(git for-each-ref --format='%(refname)' refs/heads/pharn-loop) && " +
      'git symbolic-ref refs/heads/main "$b" && : > "$b.lock"; fi';
    const ran = await runIn(repo, { steps: [FIXED] }, ["true"], [], gitThatSquashes(repo, then));
    const { id, branch, base, steps, root } = readRunState(repo, printedRunId(ran.stdout));
    const [own, tip] = [`refs/heads/${branch}`, steps.at(-1)?.commit as string];
    const at = (): string => repo.git("rev-parse", own).trim();
    const puts = (): string[] => ["update-ref", "--no-deref", own, tip, at()];
    const left = (): string =>
      `the run's branch is at the squash ${at()}, and something else may have moved with it: ` +
      `put it back with \`git ${puts().join(" ")}\``;
    const putBack = (): void => {
      rmSync(join(common, `${own}.lock`));
      repo.git(...puts());
      repo.git("update-ref", "--no-deref", "refs/heads/main", base);
      expect(at()).toBe(tip);
    };
    const status = async (): Promise<string> => (await runCli(["status", id], repo)).stdout;

    expect(ran.code).toBe(EXIT_STOPPED);
    expect(at()).not.toBe(tip);
    expect(ran.stderr).toContain(
      `\`git ${puts().join(" ")}\` puts it back: run it before pharn-loop resume or pharn-loop clean, which do not look again\n`,
    );
    const line = `\nnot squashed: ${left()}, then pharn-loop resume ${id}\n`;
    expect(ran.stdout).toContain(line);
    expect(await status()).toContain(line);
    putBack();
    expect(await status()).toContain(`\nnot squashed: pharn-loop resume ${id}\n`);

    const all = await runCli(["clean"], repo);
    expect(at()).not.toBe(tip);
    expect(all).toMatchObject({
      code: EXIT_OK,
      stdout: `kept run ${id}: ${left()}, then clean removes the run\nremoved 0 runs; kept 1\n`,
    });
    putBack();

    const one = await runCli(["clean", id], repo);
    expect(at()).not.toBe(tip);
    expect(one).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(
      one.stderr.endsWith(`\npharn-loop: cannot clean run ${id}: ${left()}, then clean removes the run\n`),
      one.stderr,
    ).toBe(true);
    expect(existsSync(root)).toBe(true);
    expect(readRunState(repo, id)).toMatchObject({ squash: null, stop: { stop: "green" } });
    expect(repo.git("rev-parse", candidateRef(id), iterationsRef(id)).trim().split("\n")).toEqual([at(), tip]);

    rmSync(plants);
    putBack();
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(cleaned.stdout).toContain(`squashed the iterations of run ${id}: ${at()}\n`);
    expect(existsSync(root)).toBe(false);
  });

  test("refuses while another process holds the run's lock, a state it cannot read, and from inside the worktree", async () => {
    const repo = newRepo();
    const ran = await runIn(repo, { steps: [] }, ["true"]);
    const id = printedRunId(ran.stdout);
    const state = readRunState(repo, id);

    expect((await runCli(["clean", id], { ...repo, dir: state.root })).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: this directory is in its worktree; run clean from another checkout\n`,
    );
    // A directory whose name starts with two dots is still inside the worktree.
    const dotted = join(state.root, "..cache");
    mkdirSync(dotted);
    expect((await runCli(["clean", id], { ...repo, dir: dotted })).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: this directory is in its worktree; run clean from another checkout\n`,
    );
    rmSync(dotted, { recursive: true });

    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const lock = lockPath(join(repo.dir, ".git"), id);
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "1"), JSON.stringify({ pid, start: processStart(pid), run: id }));
    expect((await runCli(["clean", id], repo)).stderr).toBe(
      `pharn-loop: cannot clean run ${id}: process ${pid} is working on it\n`,
    );
    rmSync(lock, { recursive: true });

    writeFileSync(join(fixtureRunsDir(repo), id, "state.json"), "{");
    expect((await runCli(["clean", id], repo)).stderr).toMatch(
      new RegExp(`^pharn-loop: cannot clean run ${id}: cannot read its state: not JSON: `),
    );
    expect(existsSync(state.root)).toBe(true);
  });

  test("without an id, removes every stopped run and leaves the running and the resumable run untouched", async () => {
    const repo = newRepo();
    const green = await stoppedRun(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const red = await stoppedRun(repo, { steps: [] }, ["false"]);
    expect(red.stop?.cause).toBe("base-red");
    const resumable = await resumableRun(repo);
    const running = await resumableRun(repo);
    const pid = sleeper();
    plant(repo, running.id, { driverPid: pid, driverStart: processStart(pid) });
    const kept = [resumable, running];
    const before = kept.map(({ id }) => readFileSync(statePath(repo, id), "utf8"));

    const cleaned = await runCli(["clean"], repo);
    expect(cleaned).toEqual({
      code: EXIT_OK,
      stdout:
        removedLines(green, 1) +
        removedLines(red, 0) +
        `kept run ${resumable.id}: it has not stopped: pharn-loop resume ${resumable.id} goes on with it\n` +
        `kept run ${running.id}: it is still running: its driver is process ${pid}\n` +
        "removed 2 runs; kept 2\n",
      stderr: "",
    });
    for (const { id, root } of [green, red]) {
      expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
      expect(existsSync(root)).toBe(false);
      expect((await runCli(["status", id], repo)).stderr).toBe(`pharn-loop: no run ${id} in this repository\n`);
    }
    expect((await runCli(["status"], repo)).stdout).toContain(running.id);
    expect(kept.map(({ id }) => readFileSync(statePath(repo, id), "utf8"))).toEqual(before);
    for (const { root } of kept) expect(existsSync(root)).toBe(true);
  });

  test("without an id, keeps a stopped run whose lock another process holds", async () => {
    const repo = newRepo();
    const state = await stoppedRun(repo, { steps: [] }, ["false"]);
    const pid = holdLock(repo, state.id);
    expect(await runCli(["clean"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `kept run ${state.id}: process ${pid} is working on it\nremoved 0 runs; kept 1\n`,
      stderr: "",
    });
    expect(existsSync(join(fixtureRunsDir(repo), state.id))).toBe(true);
    expect(existsSync(state.root)).toBe(true);
  });

  test("without an id, keeps a run that has not stopped and that no resume can go on with, and names what removes it", async () => {
    const repo = newRepo();
    const state = await unresumableRun(repo);
    const { id } = state;
    const cleaned = await runCli(["clean"], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stderr).toBe("");
    expect(cleaned.stdout).toMatch(
      new RegExp(
        `^kept run ${id}: it has not stopped and cannot be resumed: its work tree .* changed since the run's last ` +
          `step.*; pharn-loop clean ${id} removes it\nremoved 0 runs; kept 1\n$`,
      ),
    );
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(true);
    expect((await runCli(["clean", id], repo)).code).toBe(EXIT_OK);
    expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(false);
  });

  test("without an id, goes on past the runs it cannot remove or read, names each, and exits 1", async () => {
    const repo = newRepo();
    const locked = await stoppedRun(repo, { steps: [FIXED] }, ["true"]);
    const unreadable = await stoppedRun(repo, { steps: [] }, ["false"]);
    const plain = await stoppedRun(repo, { steps: [] }, ["false"]);
    const here = await stoppedRun(repo, { steps: [] }, ["false"]);
    repo.git("worktree", "lock", locked.root);
    writeFileSync(statePath(repo, unreadable.id), "{");

    const cleaned = await runCli(["clean"], { ...repo, dir: here.root });
    expect(cleaned.code).toBe(EXIT_STOPPED);
    expect(cleaned.stdout).toBe(`${removedLines(plain, 0)}removed 1 run; kept 3\n`);
    const errors = cleaned.stderr.split("\n");
    expect(errors[0]).toBe(
      `pharn-loop: cannot clean run ${locked.id}: the worktree ${locked.root} is locked: ` +
        `git worktree unlock ${locked.root} lets clean remove it`,
    );
    expect(errors[1]).toMatch(
      new RegExp(`^pharn-loop: cannot clean run ${unreadable.id}: cannot read its state: not JSON: `),
    );
    expect(errors.slice(2)).toEqual([
      `pharn-loop: cannot clean run ${here.id}: this directory is in its worktree; run clean from another checkout`,
      "",
    ]);
    for (const { id } of [locked, unreadable, here]) expect(existsSync(join(fixtureRunsDir(repo), id))).toBe(true);
    expect(repo.git("rev-parse", iterationsRef(locked.id)).trim()).toBe(locked.steps.at(-1)?.commit);
    expect(existsSync(join(fixtureRunsDir(repo), plain.id))).toBe(false);
  });

  test("without an id and with no run, removes nothing", async () => {
    expect(await runCli(["clean"], newRepo())).toEqual({
      code: EXIT_OK,
      stdout: "removed 0 runs; kept 0\n",
      stderr: "",
    });
  });

  test("--dry-run says what clean removes and keeps, and changes no ref, worktree, state or lock", async () => {
    const repo = newRepo();
    const squashed = await stoppedRun(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    const unsquashed = await stoppedRun(repo, { turns: [{ steps: [BUG] }, { steps: [FIXED] }] }, [NO_BUG]);
    repo.git("update-ref", `refs/heads/${unsquashed.branch}`, unsquashed.steps.at(-1)?.commit as string);
    repo.git("update-ref", "-d", iterationsRef(unsquashed.id));
    plant(repo, unsquashed.id, { squash: null });
    const resumable = await resumableRun(repo);
    const before = snapshot(repo);

    expect(await runCli(["clean", "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        `would remove run ${squashed.id}, on the branch ${squashed.branch}: it stopped green (gate-passed)\n` +
        `would remove run ${unsquashed.id}, on the branch ${unsquashed.branch}: it stopped green (gate-passed); ` +
        "clean squashes its iterations first\n" +
        `would keep run ${resumable.id}: it has not stopped: pharn-loop resume ${resumable.id} goes on with it\n` +
        "would remove 2 runs; would keep 1\n",
      stderr: "",
    });
    expect(snapshot(repo)).toEqual(before);

    const cleaned = await runCli(["clean"], repo);
    expect(cleaned.code).toBe(EXIT_OK);
    expect(cleaned.stdout).toMatch(/removed 2 runs; kept 1\n$/);
    expect(existsSync(join(fixtureRunsDir(repo), squashed.id))).toBe(false);
    expect(existsSync(join(fixtureRunsDir(repo), unsquashed.id))).toBe(false);
    expect(existsSync(join(fixtureRunsDir(repo), resumable.id))).toBe(true);
  });

  test("<id> --dry-run says whether clean <id> removes the run, and changes no ref, worktree, state or lock", async () => {
    const repo = newRepo();
    const stopped = await stoppedRun(repo, { steps: [] }, ["false"]);
    const resumable = await resumableRun(repo);
    const busy = await stoppedRun(repo, { steps: [] }, ["false"]);
    const pid = holdLock(repo, busy.id);
    const unresumable = await unresumableRun(repo);
    const before = snapshot(repo);

    expect(await runCli(["clean", stopped.id, "--dry-run"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `would remove run ${stopped.id}, on the branch ${stopped.branch}: it stopped blocked-at-entry (base-red)\n`,
      stderr: "",
    });
    expect(await runCli(["clean", resumable.id, "--dry-run"], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        `pharn-loop: cannot clean run ${resumable.id}: it has not stopped: ` +
        `pharn-loop resume ${resumable.id} goes on with it\n`,
    });
    expect(await runCli(["clean", busy.id, "--dry-run"], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot clean run ${busy.id}: process ${pid} is working on it\n`,
    });
    const would = await runCli(["clean", unresumable.id, "--dry-run"], repo);
    expect(would.code).toBe(EXIT_OK);
    expect(would.stdout).toMatch(
      new RegExp(
        `^would remove run ${unresumable.id}, on the branch ${unresumable.branch}: it has not stopped and cannot be ` +
          "resumed: its work tree .* changed since the run's last step.*\n$",
      ),
    );
    expect(snapshot(repo)).toEqual(before);
  });

  test.each([
    [["clean", "a", "b"], EXIT_USAGE, "clean takes at most one run id"],
    [["clean", "../x"], EXIT_USAGE, 'not a run id: "../x"'],
    [["clean", "../x", "--dry-run"], EXIT_USAGE, 'not a run id: "../x"'],
    [["clean", "20261211T103500123Z-a1b2c3"], EXIT_STOPPED, "no run 20261211T103500123Z-a1b2c3 in this repository"],
  ])("%j fails: %s", async (argv, code, message) => {
    const repo = newRepo();
    const ran = await runCli(argv, repo);
    expect(ran.code).toBe(code);
    expect(ran.stderr.startsWith(`pharn-loop: ${message}\n`)).toBe(true);
  });
});

function markerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-marker-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Overwrites fields of a run's state, as a driver still running or killed would have left it. */
function plant(repo: FixtureRepo, id: string, fields: Record<string, unknown>): void {
  writeRunState(repo, { ...readRunState(repo, id), ...fields } as RunState);
}

function statePath(repo: FixtureRepo, id: string): string {
  return join(fixtureRunsDir(repo), id, "state.json");
}

/** A run of TASK in `repo` that has stopped. */
async function stoppedRun(repo: FixtureRepo, scenario: Scenario, gates: string[]): Promise<RunState> {
  const state = readRunState(repo, printedRunId((await runIn(repo, scenario, gates)).stdout));
  expect(state.stop).not.toBeNull();
  return state;
}

/**
 * A run whose driver was killed in its build step, as its last step left the worktree: a resume goes on with it. It is
 * started in `env`: the repository's own by default.
 */
async function resumableRun(repo: FixtureRepo, env: NodeJS.ProcessEnv = repo.env): Promise<RunState> {
  const state = readRunState(repo, printedRunId((await runIn(repo, { steps: [] }, ["true"], [], env)).stdout));
  repo.git("update-ref", `refs/heads/${state.branch}`, state.steps.at(-1)?.commit as string);
  plant(repo, state.id, {
    phase: "build",
    iteration: 1,
    stop: null,
    squash: null,
    swap: null,
    inFlight: null,
    driverStart: "Thu Jan  1 00:00:00 2026",
  });
  return state;
}

/** A run whose driver was killed during a gate step that wrote a file: no resume can go on with it. */
async function unresumableRun(repo: FixtureRepo): Promise<RunState> {
  const state = readRunState(repo, printedRunId((await runIn(repo, { steps: [FIXED] }, ["true"])).stdout));
  plant(repo, state.id, {
    phase: "gate",
    stop: null,
    squash: null,
    swap: null,
    inFlight: null,
    driverStart: "Thu Jan  1 00:00:00 2026",
  });
  writeFileSync(join(state.root, "coverage.txt"), "x\n");
  return state;
}

/** The lines `clean` prints for a stopped run it removes, whose refs were `refs` many. */
function removedLines(state: RunState, refs: number): string {
  return (
    `removed the worktree ${state.root}\n` +
    `removed ${refs} ${refs === 1 ? "ref" : "refs"} under ${runRefs(state.id)}\n` +
    `removed the state of run ${state.id}\n` +
    `kept the branch ${state.branch}: git branch -D ${state.branch} removes it\n`
  );
}

/** A process that lives for the test. */
function sleeper(): number {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return child.pid as number;
}

/** Has a live process other than this one hold run `id`'s lock, and returns its process id. */
function holdLock(repo: FixtureRepo, id: string): number {
  const pid = sleeper();
  const lock = lockPath(join(repo.dir, ".git"), id);
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "1"), JSON.stringify({ pid, start: processStart(pid), run: id }));
  return pid;
}

/** Everything `clean` could change: the refs, the worktrees, and every file and directory under the run states and locks. */
function snapshot(repo: FixtureRepo): Record<string, string> {
  const files: Record<string, string> = {
    refs: repo.git("for-each-ref"),
    worktrees: repo.git("worktree", "list", "--porcelain"),
  };
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        files[`${prefix}${name}/`] = "";
        walk(path, `${prefix}${name}/`);
      } else {
        files[`${prefix}${name}`] = readFileSync(path, "utf8");
      }
    }
  };
  walk(join(repo.dir, ".git", "pharn-loop"), "");
  return files;
}
