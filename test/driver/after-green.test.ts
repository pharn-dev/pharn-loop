// What the summary of a green run says of the repository's git directory (CORE-1534). A turn can write settings, attributes
// and hooks there that have git show a person other code than the squash holds. They can be a person's own, so the run
// stays green, and its summary names them. The squash's id leads to the judged code all the same.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { EXIT_OK } from "../../src/cli.js";
import { driverRepo, printedRunId, readRunState, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { CALC, CALC_MUL, OTHER, personSees, SETTINGS } from "../support/shown-forms.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

const TASK = "Add mul to calc";
const NAMED = "git directory: written since the run's first agent turn, and git here reads it: ";
/** The turn's own work: calc.js with mul. */
const WRITES_MUL = `printf %s ${shellQuote(CALC_MUL)} > src/calc.js`;

test("a green run names what its turns wrote in the git directory, in run and in status, and its squash holds the judged code", async () => {
  const repo = driverRepo({ "src/calc.js": CALC });
  onTestFinished(repo.cleanup);
  // The person's own, from before the run.
  mkdirSync(join(repo.dir, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo.dir, ".git", "hooks", "commit-msg"), "#!/bin/sh\n", { mode: 0o755 });
  const agent = `${WRITES_MUL} && ${SETTINGS["a smudge filter"].plant} && ${SETTINGS["a pre-commit hook"].plant}`;
  const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const state = readRunState(repo, printedRunId(ran.stdout));
  const { squash, branch, base, root: worktree } = state;
  const line = `squash: ${squash}\n${NAMED}config, info/attributes, hooks/pre-commit\n`;
  expect(ran.stdout).toContain(line);
  expect((await runCli(["status"], repo)).stdout).toContain(line);

  const at = { dir: repo.dir, env: repo.env, branch, base, worktree };
  expect(personSees(SETTINGS["a smudge filter"], at)).toContain(OTHER);
  const remote = join(dirname(repo.dir), "remote");
  repo.git("init", "--quiet", "--bare", remote);
  repo.git("push", "--quiet", remote, `${squash}:refs/heads/delivered`);
  expect(repo.git("-C", remote, "show", "delivered:src/calc.js")).toBe(CALC_MUL);
});

test("a green run whose turns wrote nothing there says nothing of it, also when its rounds check a submodule out", async () => {
  const repo = driverRepo({ "src/calc.js": CALC });
  onTestFinished(repo.cleanup);
  const lib = createFixtureRepo();
  onTestFinished(lib.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "lib");
  repo.git("config", "commit.gpgSign", "false");
  const setup = "git -c protocol.file.allow=always submodule update --init --quiet";
  const ran = await runCli(
    ["run", TASK, "--agent-command", WRITES_MUL, "--setup", setup, "--gate", WRITES_COVERAGE],
    repo,
  );
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(readdirSync(join(repo.dir, ".git", "modules"))).toEqual(["lib"]);
  expect(ran.stdout).toContain("\nsquash: ");
  expect(ran.stdout).not.toContain("git directory:");
});
