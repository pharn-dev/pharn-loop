// A task enters the loop as an argument, a file or standard input, with its acceptance criteria: the acceptance
// criteria of PL1.10 (CORE-699), on the real driver. How the task is read and what is a criterion is in
// test/unit/task.test.ts.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE, type Io, main } from "../../src/cli.js";
import { iterationsRef } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import {
  type CliResult,
  driverRepo,
  fixtureRunsDir,
  printedRunId,
  readRunLog,
  readRunState,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import { expectedBuild } from "../support/expected-prompt.js";
import { type FixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";

/** A sentence of the task, searched for after a run. */
const SENTENCE = "The login route answers 429 after five failed logins in one minute.";

const CRITERIA = [
  "429 after five failed logins in a minute",
  "the counter resets after a minute",
  "a log line for each",
];

/** A task with a checklist, a nested item, and a checklist in a code block that is not a criterion. */
const TASK = [
  "# Add a rate limit to the login route",
  "",
  SENTENCE,
  "",
  "## Acceptance criteria",
  "",
  `- [ ] ${CRITERIA[0]}`,
  `  - [ ] ${CRITERIA[1]}`,
  `- [x] ${CRITERIA[2]}`,
  "",
  "The form of a checklist, which is not a criterion here:",
  "",
  "```markdown",
  "- [ ] not a criterion",
  "```",
].join("\n");

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * The options of a run that goes green: the agent writes a file, the gate writes the coverage report. `--coverage` is
 * given, so `runCli` adds nothing after a `--`.
 */
const GREEN = ["--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE, "--coverage", TEST_COVERAGE];

/** A directory outside the fixture repository, removed after the test. */
function outside(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-task-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(): FixtureRepo {
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/** Runs `task` given one of three ways, the way `how` names, and returns the run and its state. */
async function runTask(
  repo: FixtureRepo,
  how: "argument" | "file" | "stdin",
  task: string,
): Promise<{ ran: CliResult; state: RunState }> {
  let ran: CliResult;
  if (how === "argument") {
    ran = await runCli(["run", ...GREEN, "--", task], repo);
  } else if (how === "file") {
    // As an editor may save it: a byte order mark first, a line break last.
    const file = join(outside(), "task.md");
    writeFileSync(file, Buffer.concat([BOM, Buffer.from(`${task}\n`)]));
    ran = await runCli(["run", "--task-file", file, ...GREEN], repo);
  } else {
    // As `echo` or a heredoc gives it: a line break last.
    ran = await runCli(["run", "-", ...GREEN], repo, undefined, undefined, `${task}\n`);
  }
  expect(ran.stderr).toBe("");
  return { ran, state: readRunState(repo, printedRunId(ran.stdout)) };
}

/** The prompt of the run's build turn, as the agent read it. */
function buildPrompt(repo: FixtureRepo, state: RunState): string {
  const build = readRunLog(repo, state.id).find((step) => step.kind === "build");
  if (build === undefined) throw new Error(`run ${state.id} has no build turn`);
  return readFileSync(join(fixtureRunsDir(repo), state.id, `prompt-${build.seq}.txt`), "utf8");
}

/** Every file under `dir`, recursively, `skip` left out at its top. */
function filesUnder(dir: string, skip: string | null): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === skip) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...filesUnder(path, null));
    else files.push(path);
  }
  return files;
}

describe("a task", () => {
  test("gives the same prompt from an argument, a file and standard input", async () => {
    const repo = fixture();
    const runs = [];
    for (const how of ["argument", "file", "stdin"] as const) runs.push(await runTask(repo, how, TASK));

    const prompts = runs.map(({ state }) => buildPrompt(repo, state));
    expect(prompts[1]).toBe(prompts[0]);
    expect(prompts[2]).toBe(prompts[0]);
    for (const { ran, state } of runs) {
      expect(ran.code).toBe(EXIT_OK);
      expect(state.task).toBe(TASK);
      expect(state.criteria).toEqual(CRITERIA);
    }
    // The branch is named from the same text: only the suffix from the run id differs.
    const branches = new Set(runs.map(({ state }) => state.branch.slice(0, -"-a1b2c3".length)));
    expect([...branches]).toEqual(["pharn-loop/add-a-rate-limit-to-the-login"]);
  });

  test("states its checklist items as the acceptance criteria, under the task as it is", async () => {
    const repo = fixture();
    const { state } = await runTask(repo, "file", TASK);

    const prompt = buildPrompt(repo, state);
    expect(prompt).toBe(expectedBuild(state));
    expect(prompt.startsWith(`${TASK}\n\nAcceptance criteria:\n${CRITERIA.map((c) => `- ${c}\n`).join("")}\n`)).toBe(
      true,
    );
    // The item in the code block is in the task above, and not a criterion.
    expect(prompt.split("- [ ] not a criterion")).toHaveLength(2);
    expect(prompt).not.toContain("\n- not a criterion\n");
  });

  test.each(["argument", "file", "stdin"] as const)(
    "given as %s is kept in the run's state, and no file in the work tree or commit holds it",
    async (how) => {
      const repo = fixture();
      const { ran, state } = await runTask(repo, how, TASK);
      expect(ran.code).toBe(EXIT_OK);
      expect(state.squash).not.toBeNull();

      // The run's worktree, its `.git` file aside, and the developer's checkout, its git directory aside.
      const files = [...filesUnder(state.root, ".git"), ...filesUnder(repo.dir, ".git")];
      expect(files.map((file) => file.slice(state.root.length))).toContain("/feature.txt");
      for (const file of files) expect(readFileSync(file, "utf8"), file).not.toContain(SENTENCE);
      expect(repo.git("status", "--porcelain")).toBe("");

      // No commit of the run holds it, the squash or the iterations, in a file or in its message.
      for (const tip of [state.branch, iterationsRef(state.id)]) {
        const history = repo.git("log", "-p", "--format=%B", `${state.base}..${tip}`);
        expect(history).toContain("feature.txt");
        expect(history).not.toContain(SENTENCE);
        expect(history).not.toContain(CRITERIA[0]);
      }

      // It is kept in the run's state under the git directory, and there only.
      expect(readFileSync(join(fixtureRunsDir(repo), state.id, "state.json"), "utf8")).toContain(SENTENCE);
    },
  );

  test.each(["argument", "file", "stdin"] as const)("given as %s reaches no shell", async (how) => {
    const repo = fixture();
    const dir = outside();
    const task = [
      "Change nothing it says:",
      `$(touch ${join(dir, "pwned-1")})`,
      `\`touch ${join(dir, "pwned-2")}\``,
      `; touch ${join(dir, "pwned-3")}`,
      `' && touch ${join(dir, "pwned-4")} #`,
      `{prompt_file} {cwd}`,
    ].join("\n");

    const { ran, state } = await runTask(repo, how, task);

    expect(ran.code).toBe(EXIT_OK);
    expect(state.task).toBe(task);
    for (const place of [dir, repo.dir, state.root, process.cwd()]) {
      expect(
        readdirSync(place).filter((name) => name.startsWith("pwned-")),
        place,
      ).toEqual([]);
    }
    expect(existsSync(join(state.root, "feature.txt"))).toBe(true);
  });
});

describe("a task that is refused", () => {
  test.each([
    [
      ["--task-file", "/nonexistent/pharn-loop/task.md"],
      '--task-file "/nonexistent/pharn-loop/task.md": cannot read it: ENOENT',
    ],
    [["--", "fix\u0000it"], "the task from the argument holds a NUL character"],
    [
      // A task that starts with - goes after --, or the parser takes it for an option.
      ["--", Array.from({ length: 17 }, (_, i) => `- [ ] criterion ${i}`).join("\n")],
      "the task has 17 checklist items: a run takes at most 16 acceptance criteria; split the task",
    ],
  ])("%j is a usage error, and no run is made", async (task, error) => {
    const repo = fixture();
    const ran = await runCli(["run", ...GREEN, ...task], repo);
    expect(ran.code).toBe(EXIT_USAGE);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain(error);
    expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  });

  test("standard input is not read when the run is refused without the task", async () => {
    let read = false;
    const stdin: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => {
        read = true;
        throw new Error("standard input was read");
      },
    };
    let stderr = "";
    const io: Io = {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    };
    const cwd = outside();
    const code = await main(["run", "-", ...GREEN], io, { cwd, env: isolatedGitEnv(), stdin });
    expect(code).toBe(EXIT_STOPPED);
    expect(stderr).toBe(
      `pharn-loop: not inside a git work tree: no git repository at ${realpathSync(cwd)} or above it\n`,
    );
    expect(read).toBe(false);
  });
});
