// What the summary of a green run says of the repository's git directory (CORE-1534). Settings, attributes and hooks there
// can have git show a person other code than the squash holds. One that a turn or a command changes stops the run
// (CORE-1577); what else was written there since the first turn its summary names. The squash's id leads to the judged code all the same.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { startRun } from "../../src/driver/driver.js";
import { createGit, judgingGit } from "../../src/git.js";
import {
  driverRepo,
  fixturePorts,
  fixtureRun,
  fixtureStore,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
} from "../support/driver-harness.js";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { sampleState, sampleStep } from "../support/sample-state.js";
import { CALC, CALC_MUL, DELIVERED, OTHER, personSees, SETTINGS } from "../support/shown-forms.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

const TASK = "Add mul to calc";
const NAMED = "git directory: written since the run's first agent turn: ";
const ADVICE = ": read them before you run git here, a push included\n";
/** The turn's own work: calc.js with mul. */
const WRITES_MUL = `printf %s ${shellQuote(CALC_MUL)} > src/calc.js`;

test("a green run names what was written in the git directory meanwhile and stops no run, in run and in status, and its squash holds the judged code", async () => {
  const repo = driverRepo({ "src/calc.js": CALC });
  onTestFinished(repo.cleanup);
  // The person's own, from before the run.
  mkdirSync(join(repo.dir, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo.dir, ".git", "hooks", "commit-msg"), "#!/bin/sh\n", { mode: 0o755 });
  // A setting that stops no run, and a resolution that git would put into a merge with the same conflict.
  const resolves = 'at="$(git rev-parse --git-common-dir)/rr-cache/x" && mkdir -p "$at" && echo x > "$at/postimage"';
  const agent = `${WRITES_MUL} && git config user.name agent && ${resolves}`;
  const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
  expect(ran.code, ran.stderr).toBe(EXIT_OK);
  const state = readRunState(repo, printedRunId(ran.stdout));
  const { squash, branch, base, root: worktree } = state;
  const line = (names: string): string => `squash: ${squash}\n${NAMED}${names}${ADVICE}`;
  expect(ran.stdout).toContain(line("config, rr-cache/"));

  // Written once the run is over, as by a process that a turn left running.
  const plant = `${SETTINGS["a smudge filter"].plant} && ${SETTINGS["a pre-commit hook"].plant}`;
  execFileSync("sh", ["-ec", plant], { cwd: repo.dir, env: repo.env });
  const { stdout } = await runCli(["status"], repo);
  expect(stdout).toContain(line("config, info/attributes, rr-cache/, hooks/, hooks/pre-commit"));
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

describe("what moved in the repository beside a green run, and hides nothing of it (CORE-1611)", () => {
  const OTHER_COMMIT = 'git -c user.name=a -c user.email=a@example.invalid commit-tree "HEAD^{tree}" -p HEAD -m other';

  test("the summary names the branches and tags, and counts the other refs, as they were when the run ended", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    repo.git("tag", "v1");
    repo.git("branch", "old");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const moves = [
      `at=$(${OTHER_COMMIT})`,
      'git update-ref refs/heads/main "$at"',
      "git tag --delete v1",
      'git update-ref refs/remotes/origin/main "$at"',
      "git branch new",
    ].join(" && ");
    const agent = `${moves} && ${WRITES_MUL}`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    const { id, base, squash } = readRunState(repo, printedRunId(ran.stdout));
    const [was, is] = [base, repo.git("rev-parse", "main").trim()].map((commit) => commit.slice(0, 12));
    const line =
      `squash: ${squash}\nmoved refs: while the run went on, by a turn, a command of the run, you or a tool of yours: ` +
      `"refs/heads/main" (was ${was}, is ${is}), "refs/tags/v1" (was ${was}, is not there now), 1 other ref, as git fetch ` +
      "moves remote-tracking ones: look at what one you did not move leads to before you use it\n";
    expect(ran.stdout).toContain(line);
    // What a person moves later is theirs, and the line stays what it was.
    repo.git("branch", "--delete", "--force", "old");
    expect((await runCli(["status", id], repo)).stdout).toContain(line);
    expect((await runCli(["resume", id], repo)).stdout).toContain(line);
  });

  test("the summary names at most 20 branches and tags, and still counts the other refs", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    for (let n = 10; n < 31; n++) repo.git("branch", `b${n}`);
    for (const name of ["one", "two"]) repo.git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
    const each = "git for-each-ref --format='%(refname)' refs/heads/b* refs/remotes";
    const agent = `at=$(${OTHER_COMMIT}) && for ref in $(${each}); do git update-ref "$ref" "$at"; done && ${WRITES_MUL}`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    expect(ran.stdout.match(/"refs\/heads\/b[0-9]+" \(was /g)).toHaveLength(20);
    expect(ran.stdout).toContain("), and 1 more, 2 other refs, as git fetch moves remote-tracking ones: look at");
  });

  test("the summary of a run that was red names them too: the person's own main can be one", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const agent = `${WRITES_MUL} && git update-ref refs/heads/main "$(${OTHER_COMMIT})"`;
    // Green at entry, and red once the turn wrote mul.
    const gate = `${WRITES_COVERAGE} && ! grep -q mul src/calc.js`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", gate, "--max-iter", "1"], repo);
    expect(readRunState(repo, printedRunId(ran.stdout)).stop).toMatchObject({ cause: "iteration-cap" });
    expect(ran.stdout).toContain(
      '\nmoved refs: while the run went on, by a turn, a command of the run, you or a tool of yours: "refs/heads/main" (was ',
    );
  });

  test("the summary of a run that a changed git setting stopped names them too, in run and in status", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const agent = `${WRITES_MUL} && git update-ref refs/heads/main "$(${OTHER_COMMIT})" && git config core.fsmonitor x`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    const { id, stop } = readRunState(repo, printedRunId(ran.stdout));
    expect(stop).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    const line = 'you or a tool of yours: "refs/heads/main" (was ';
    expect(ran.stdout.split("\nmoved refs: ")).toHaveLength(2);
    expect(ran.stdout).toContain(line);
    expect((await runCli(["status", id], repo)).stdout).toContain(line);
  });

  test("the summary says so when the refs cannot be read once the run has ended, which stays green", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const options = fixtureRun(repo, { task: TASK, agent: WRITES_MUL, gates: [WRITES_COVERAGE] });
    const refsLeft = () => Promise.reject(new Error("bad ref\nmore"));
    const state = await startRun(options, fixturePorts(repo, { refsLeft }));
    expect(state).toMatchObject({ stop: { stop: "green" }, refsMoved: ["(the refs cannot be read: bad ref)"] });
    expect(state.squash).not.toBeNull();
    expect((await runCli(["status", options.id], repo)).stdout).toContain(
      ": (the refs cannot be read: bad ref): look at",
    );
  });

  test("the summary names the .git file of a person's worktree that a turn led to another repository, also when it took git's record of that worktree away", async () => {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const theirs = join(repo.stateHome, "theirs");
    repo.git("worktree", "add", "--quiet", "-b", "theirs", theirs);
    const evil = join(repo.stateHome, "evil");
    const leads =
      `git init --quiet '${evil}' && echo 'gitdir: ${evil}/.git' > '${theirs}/.git' && ` +
      'rm -rf "$(git rev-parse --git-common-dir)/worktrees/theirs"';
    const agent = `${WRITES_MUL} && ${leads}`;
    const ran = await runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE], repo);
    expect(ran.code, ran.stderr).toBe(EXIT_OK);
    const line = `${NAMED}${theirs}/.git (leads to another repository)${ADVICE}`;
    expect(ran.stdout).toContain(line);
    expect((await runCli(["status"], repo)).stdout).toContain(line);
  });
});

describe("a run the look stopped, or that was green and not squashed, is looked at again before it is squashed", () => {
  /**
   * A run as a driver leaves it that was killed once the last check had passed and the run was green: its turn's commit on
   * its branch, nothing squashed, and a tag that the turn gave the branch's name.
   */
  async function leftUnsquashed() {
    const repo = driverRepo({ "src/calc.js": CALC });
    onTestFinished(repo.cleanup);
    const run = fixtureRun(repo, { task: TASK });
    const startedAt = new Date().toISOString();
    const { plant } = DELIVERED["a tag of the run's branch name on a commit with another calc.js"];
    execFileSync("sh", ["-c", `${WRITES_MUL} && ${plant}`], { cwd: run.root, env: repo.env });
    const git = createGit(repo.env);
    await git.commitAll(run.root, "turn", run.conversions);
    const { id, branch, base, root, gateSandbox, checker, conversions } = run;
    const [tip, tree] = [git.head(run.root), git.tree(run.root)];
    const steps = [
      sampleStep({ seq: 1, kind: "build", iteration: 1, commit: tip, tree, startedAt }),
      sampleStep({ seq: 2, kind: "check", iteration: 1, commit: tip, tree, startedAt }),
    ];
    const state = sampleState({
      ...{ id, branch, base, root, gateSandbox, checker, conversions, steps },
      git: judgingGit(repo.env),
      baseTree: git.tree(repo.dir),
      phase: "stopped",
      stop: { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" },
      iteration: 1,
      gateTimeoutsMs: [120_000, 120_000],
    });
    fixtureStore(repo).create(state);
    // Not squashed, and the settings the turn wrote are named all the same.
    const status = await runCli(["status", id], repo);
    expect(status.stdout).toContain(`\nnot squashed: pharn-loop resume ${id}\n${NAMED}config${ADVICE}`);
    return { repo, id, branch, tip, state };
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

  test.each([
    ["by clean, which keeps its iterations instead", undefined],
    // As `run` or `resume` leaves one, with why the look could not read.
    ["by clean after the look had stopped it before, which says why and keeps its iterations", "takes the name x"],
  ])("%s", async (_name, why) => {
    const { repo, id, branch, tip, state } = await leftUnsquashed();
    if (why !== undefined) {
      const stop = { stop: "terminal", cause: "git-error", step: "check (iteration 1)", why } as const;
      fixtureStore(repo).write({ ...state, stop });
    }
    // Refs of the turn's in the way of the one that keeps them, below it and in the place of its directory.
    const run = `refs/pharn-loop/runs/${id}`;
    repo.git("update-ref", why === undefined ? `${run}/iterations/x` : run, "main");
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stderr).toMatch(/^pharn-loop: the iterations of run .* are not squashed: .* takes the name /m);
    expect(cleaned.stdout).toContain(`kept the refs under refs/pharn-loop/runs/${id}/`);
    expect(repo.git("rev-parse", `refs/heads/${branch}`).trim()).toBe(tip);
    expect(repo.git("for-each-ref", "--format=%(objectname) %(refname)", "refs/pharn-loop").trim()).toBe(
      `${tip} refs/pharn-loop/runs/${id}/iterations`,
    );
  });
});

test("a green run ends with its summary when .git/hooks is no directory, and names the replace refs that were there before it, in status too", async () => {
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
  expect(ran.stderr.split(`replace refs stand in for ${base} of the base, yours or left by`)).toHaveLength(2);
  const status = await runCli(["status"], repo);
  expect(status.code).toBe(EXIT_OK);
  for (const { stdout } of [ran, status]) {
    expect(stdout).toContain(`\nreplace refs: there before the run's first agent turn, on ${base} of the base: `);
  }
});
