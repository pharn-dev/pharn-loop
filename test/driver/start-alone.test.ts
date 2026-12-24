// `run` starts from the base alone (CORE-1530): what a program that git's configuration names wrote into the new
// worktree, left running or moved there, before the first step.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive } from "../../src/command-ports.js";
import { CONFIG_PATH } from "../../src/config.js";
import {
  driverRepo,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
} from "../support/driver-harness.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { shellQuote } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

/** A test here drives whole runs, a few seconds each where the machine is busy. */
vi.setConfig({ testTimeout: 60_000 });

const ARGV = ["run", "Make the feature", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];

/** A repository whose configuration names a smudge filter of README.md that also runs `starts`. */
function smudging(starts: string): FixtureRepo {
  const repo = driverRepo({
    "README.md": "# fixture\n",
    ".gitignore": `${TEST_COVERAGE}\n.npmrc\n`,
    [CONFIG_PATH]: '{ "testFirst": "never" }\n',
  });
  onTestFinished(repo.cleanup);
  repo.git("config", "filter.x.smudge", `cat; ${starts}`);
  mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
  writeFileSync(join(repo.dir, ".git/info/attributes"), "README.md filter=x\n");
  return repo;
}

/** What every message about such a program ends with. */
const readConfig = (repo: FixtureRepo): string =>
  `git starts programs that its configuration names: read ${join(repo.dir, ".git/config")}\n`;

test("a file such a program writes beside the base, which git ignores, is moved beside the worktree and named, and clean names it too", async () => {
  const repo = smudging("echo script-shell=x > .npmrc");
  // A GIT_DIR relative to the checkout names nothing from the worktree, where the driver's git runs.
  const ran = await runCli(ARGV, repo, { ...repo.env, GIT_DIR: ".git" });
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const id = printedRunId(ran.stdout);
  const { root, ignoredGateFiles } = readRunState(repo, id);
  expect(ran.stderr).toContain(
    `pharn-loop: the new worktree held files beside the base, now in ${root}.left-1; ${readConfig(repo)}`,
  );
  expect(ignoredGateFiles).toEqual({});
  expect(existsSync(join(root, ".npmrc"))).toBe(false);
  expect((await runCli(["clean", id], repo)).stdout).toContain(`kept ${root}.left-1, what run ${id} set aside: `);
  expect(readFileSync(`${root}.left-1/.npmrc`, "utf8")).toBe("script-shell=x\n");
});

test("a process such a program leaves running is killed before the first step, and none of the person's in the same group", async () => {
  const dir = dirname(smudging(":").dir);
  const pidsIn = (name: string): number[] => readFileSync(join(dir, name), "utf8").trim().split("\n").map(Number);
  const starts = (name: string): string =>
    `sleep 60 < /dev/null > /dev/null 2>&1 & echo $! >> ${shellQuote(join(dir, name))}`;
  const repo = smudging(starts("left"));
  const left = (): number[] => pidsIn("left");
  onTestFinished(() => {
    for (const pid of [...left(), ...pidsIn("theirs")]) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  // A job of the shell that starts the run, and one whose parent has ended.
  const ran = await runBinary(ARGV, repo, repo.env, `${starts("theirs")}\n(${starts("theirs")})`);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  // The second checkout does not run the filter: none is started again.
  expect(ran.stderr).toContain(
    `pharn-loop: killed what git left running when it made the worktree, processes: ${left().length}; ${readConfig(repo)}`,
  );
  await waitFor(() => left().every((pid) => !isAlive(pid)), "what the filter left running to be gone");
  expect(pidsIn("theirs").map((pid) => isAlive(pid))).toEqual([true, true]);
});

test.each([
  [[], "no GIT_DIR"],
  [["--setup", "true"], "no GIT_DIR"],
  // The HEAD of the checkout is still the base.
  [[], "a GIT_DIR that names the checkout"],
])(
  "a run whose new worktree's HEAD such a program moved is refused, and leaves its branch alone: %j, with %s",
  async (setup, named) => {
    const repo = smudging(":");
    // A transport runs after the checkout too, which writes HEAD: git starts it to fetch the tree `attr.tree` names.
    const other = repo.git("commit-tree", "-p", "HEAD", "-m", "other", "HEAD^{tree}").trim();
    const transport = join(repo.dir, ".git/transport");
    const moves = `case "$PWD" in */worktrees/*) git update-ref HEAD ${other} ;; esac`;
    writeFileSync(transport, `#!/bin/sh\n${moves}\nexit 1\n`, { mode: 0o755 });
    repo.git("config", "remote.x.promisor", "true");
    repo.git("config", "remote.x.url", ".");
    repo.git("config", "remote.x.uploadpack", transport);
    repo.git("config", "attr.tree", "d".repeat(40));
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await runCli([...ARGV, ...setup], repo, {
      ...repo.env,
      ...(named !== "no GIT_DIR" && { GIT_DIR: join(repo.dir, ".git") }),
    });
    expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(ran.stderr).toContain(
      `pharn-loop: cannot start from the base ${base} alone: HEAD of the new worktree was moved`,
    );
    expect(ran.stderr).toContain(readConfig(repo));
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    // Kept, and said so: it holds a commit that is not the base's.
    expect(repo.git("branch", "--list", "--format=%(objectname)", "pharn-loop/*").trim()).toBe(other);
    expect(ran.stderr).toMatch(/cannot remove the worktree .* and the branch /);
    expect(existsSync(join(repo.dir, ".git/pharn-loop/runs"))).toBe(false);
  },
);
