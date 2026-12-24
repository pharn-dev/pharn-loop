// What the summary of a green run says of the repository's git directory (CORE-1534). A turn can write settings, attributes
// and hooks there that have git show a person other code than the squash holds. They can be a person's own, so the run
// stays green, and its summary names them. The squash's id leads to the judged code all the same.
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { driverRepo, printedRunId, readRunState, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { CALC, CALC_MUL, DELIVERED, OTHER, personSees, SETTINGS } from "../support/shown-forms.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

const TASK = "Add mul to calc";
const NAMED = "git directory: written since the run's first agent turn: ";
const ADVICE = ": read them before you run git here, a push included\n";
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
  const line = `squash: ${squash}\n${NAMED}config, info/attributes, hooks/, hooks/pre-commit${ADVICE}`;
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

describe("a run the look stopped, or that was green and not squashed, is looked at again before it is squashed", () => {
  /** A run whose turn gives a tag the name of the run's branch and leaves that branch, which a person then puts back. */
  async function leftUnsquashed() {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const { plant } = DELIVERED["a tag of the run's branch name on a commit with another calc.js"];
    const agent = `${WRITES_MUL} && (${plant}) && git checkout --quiet --detach`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code).toBe(EXIT_STOPPED);
    const id = printedRunId(ran.stdout);
    // Not squashed, and the settings the turn wrote are named all the same.
    expect(ran.stdout).toContain(`\nnot squashed: pharn-loop resume ${id}\n${NAMED}config${ADVICE}`);
    const { branch, steps } = readRunState(repo, id);
    const tip = steps.at(-1)?.commit ?? "";
    repo.git("update-ref", `refs/heads/${branch}`, tip);
    return { repo, id, branch, tip };
  }

  test("by resume, which stops it, and squashes it once the person put right what the stop names", async () => {
    const { repo, id, branch, tip } = await leftUnsquashed();
    const stopped = await runCli(["resume", id], repo);
    expect(stopped.code).toBe(EXIT_STOPPED);
    expect(stopped.stdout).toMatch(
      /^stop: terminal \(git-error\): check .* takes the name .* not for the run's branch$/m,
    );
    expect(stopped.stdout).toContain(
      `\nnot squashed: put right what the stop names, then pharn-loop resume ${id} looks again\n`,
    );
    expect(readRunState(repo, id).squash).toBeNull();
    expect(repo.git("rev-parse", `refs/heads/${branch}`).trim()).toBe(tip);
    // The squash the look stopped is kept, under a ref that says it is not delivered.
    const candidate = `refs/pharn-loop/runs/${id}/candidate`;
    const undelivered = `\nnot delivered: ${candidate} is the squash that look did not pass: do not push or merge it; `;
    expect(stopped.stdout).toContain(undelivered);
    expect(repo.git("rev-parse", `${candidate}^`)).toBe(repo.git("rev-parse", "main"));

    repo.git("tag", "--delete", branch);
    const again = await runCli(["resume", id], repo);
    expect(again.code, again.stderr).toBe(EXIT_OK);
    expect(again.stdout).not.toContain("had already stopped");
    const { squash, stop } = readRunState(repo, id);
    expect(stop).toEqual({ stop: "green", cause: "gate-passed", step: "gate (iteration 1)" });
    expect(repo.git("rev-parse", `refs/heads/${branch}`).trim()).toBe(squash);
    expect(repo.git("show", `${squash}:src/calc.js`)).toBe(CALC_MUL);
    expect(again.stdout).not.toContain("not delivered:");
    expect(repo.git("for-each-ref", "--format=%(refname)", "refs/pharn-loop")).not.toContain("candidate");
  });

  test("by clean, which keeps its iterations instead", async () => {
    const { repo, id, branch, tip } = await leftUnsquashed();
    // As after a driver killed once the run was green and before it moved a ref: nothing keeps the iterations yet.
    repo.git("update-ref", "-d", `refs/pharn-loop/runs/${id}/iterations`);
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stderr).toMatch(/^pharn-loop: the iterations of run .* are not squashed: .* takes the name /m);
    expect(cleaned.stdout).toContain(`kept the refs under refs/pharn-loop/runs/${id}/`);
    expect(repo.git("rev-parse", `refs/heads/${branch}`).trim()).toBe(tip);
    expect(repo.git("for-each-ref", "--format=%(objectname) %(refname)", "refs/pharn-loop").trim()).toBe(
      `${tip} refs/pharn-loop/runs/${id}/iterations`,
    );
  });
});

test("a green run ends with its summary when .git/hooks is no directory, and names a person's replace refs once", async () => {
  const repo = driverRepo({ "src/calc.js": CALC, "NOTES.md": "# notes\n" });
  onTestFinished(repo.cleanup);
  rmSync(join(repo.dir, ".git", "hooks"), { recursive: true, force: true });
  symlinkSync("/dev/null", join(repo.dir, ".git", "hooks"));
  const tree = repo.git("mktree", "--missing").trim();
  repo.git("replace", "HEAD", repo.git("commit-tree", tree, "-m", "mine").trim());
  const base = repo.git("rev-parse", "HEAD").trim();
  const ran = await runCli(["run", TASK, "--agent-command", WRITES_MUL, "--gate", WRITES_COVERAGE], repo);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  expect(ran.stdout).toContain("\nsquash: ");
  expect(ran.stdout).not.toContain("git directory:");
  expect(ran.stderr.split(`replace refs of yours stand in for ${base} of the base`)).toHaveLength(2);
  expect((await runCli(["status"], repo)).code).toBe(EXIT_OK);
});
