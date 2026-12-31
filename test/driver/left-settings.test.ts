// What an earlier run's turn left in the repository's hooks and git settings keeps the next run from starting, until a
// person undoes it or says that it is theirs (CORE-1608), and a run beside that one from its first turn (CORE-1626): whole
// runs from the command line in the test process, with the stub agent and a fake pharn-guard.
// test/fixtures/left-settings.test.ts holds the file itself, and test/driver/cheat-set.test.ts the cheats.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { EXIT_OK, EXIT_STOPPED } from "../../src/cli.js";
import { isAlive, processStart } from "../../src/command-ports.js";
import { type RunOptions, resumeRun, startRun } from "../../src/driver/driver.js";
import type { Ports } from "../../src/driver/ports.js";
import type { RunState } from "../../src/driver/state.js";
import { KEPT_VERSION } from "../../src/left-settings.js";
import { acquireLock, lockPath } from "../../src/lock.js";
import {
  BIN,
  type CliResult,
  driverRepo,
  fixtureLeft,
  fixtureLeftRefs,
  fixturePorts,
  fixtureRun,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runBinary,
  runCli,
  TEST_COVERAGE,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  writeRunState,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { fakeGit } from "../support/fake-git.js";
import type { FixtureRepo } from "../support/fixture-repo.js";
import { leavesOne, letEndSoon } from "../support/let-end.js";
import { writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

// Up to five whole runs in a test. `pnpm build` first: two tests start the binary, one to kill it, one to have two runs at once.
vi.setConfig({ testTimeout: 90_000 });

const TASK = "Make the feature";
const REFUSED = "pharn-loop: the repository's hooks or git settings are not as an earlier run found them";
const SETS_ALIAS = `${WRITES_FEATURE} && git config alias.x status`;
const ALIAS = 'git setting "alias.x": was not there; is "status" in ".git/config"';

/** Whether the file system takes two names that differ in case only for one, as macOS does. */
const FOLDS = existsSync(import.meta.filename.toUpperCase());

/** A process id no process has, and another process that runs: isAlive never counts the test's own. */
const NOBODY = 2147483;
const OTHER = { pid: process.ppid, start: processStart(process.ppid) };

function newRepo(): FixtureRepo {
  const repo = driverRepo({ "code.txt": "ok\n" });
  onTestFinished(repo.cleanup);
  return repo;
}

const run = (repo: FixtureRepo, agent = WRITES_FEATURE, ...extra: string[]): Promise<CliResult> =>
  runCli(["run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE, ...extra], repo);
const accept = (repo: FixtureRepo): Promise<CliResult> => runCli(["git-settings", "accept"], repo);
const stopOf = (repo: FixtureRepo, ran: CliResult): RunState["stop"] =>
  readRunState(repo, printedRunId(ran.stdout)).stop;
const kept = (repo: FixtureRepo): string[] => fixtureLeft(repo).runs();

/** A run whose turn set an alias, which stopped it. */
async function stopped(repo: FixtureRepo): Promise<string> {
  const ran = await run(repo, SETS_ALIAS);
  expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
  return printedRunId(ran.stdout);
}

/** Makes the file of what run `id` found one that another version of pharn-loop wrote. Returns its path. */
function asAnotherVersion(repo: FixtureRepo, id: string): string {
  const dir = join(repo.home, ".local/state/pharn-loop/seals");
  const [seals = ""] = readdirSync(dir);
  const file = join(dir, seals, `${id}.git-settings.json`);
  writeFileSync(file, readFileSync(file, "utf8").replace(`"version":${KEPT_VERSION}`, `"version":${KEPT_VERSION - 1}`));
  return file;
}

/** Checks that `ran` was refused before it made anything, and that it says each of `says`. */
function expectRefused(repo: FixtureRepo, ran: CliResult, runs: number, ...says: string[]): void {
  expect(ran).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  for (const text of says) expect(ran.stderr).toContain(text);
  expect(readdirSync(fixtureRunsDir(repo))).toHaveLength(runs);
  expect(repo.git("branch", "--list", "pharn-loop/*").trim().split("\n")).toHaveLength(runs);
}

const expectGreen = (ran: CliResult): void => {
  expect(ran.stdout).toContain("stop: green");
  expect(ran.code).toBe(EXIT_OK);
};

/** Checks that `run` starts, by the shortest run there is: its gate is red at entry. */
async function expectStarts(repo: FixtureRepo): Promise<void> {
  expect((await run(repo, "true", "--gate", "false")).stdout).toContain("stop: blocked-at-entry");
}

/** Starts a run in process whose driver ends in its turn, once the turn did `does`, as Ctrl-C ends one. */
async function killed(repo: FixtureRepo, does: () => void = () => {}): Promise<RunOptions> {
  const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
  const ports = fixturePorts(repo);
  const agent: Ports["agent"] = {
    ...ports.agent,
    run: async (request) => {
      request.onStart(NOBODY);
      does();
      throw new Error("the driver dies here");
    },
  };
  const gone = { selfPid: NOBODY, processStart: () => null };
  await expect(startRun(options, { ...ports, ...gone, agent })).rejects.toThrow("dies here");
  return options;
}

/** The same, whose driver ends in the gate after its turn: a `resume` goes on with that one. */
async function killedInGate(repo: FixtureRepo): Promise<RunOptions> {
  const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
  const ports = fixturePorts(repo);
  let gates = 0;
  const gate: Ports["gate"] = {
    run: async (request) => {
      if (++gates === 2) throw new Error("the driver dies here");
      return ports.gate.run(request);
    },
  };
  const gone = { selfPid: NOBODY, processStart: () => null };
  await expect(startRun(options, { ...ports, ...gone, gate })).rejects.toThrow("dies here");
  return options;
}

describe("a turn that left a git setting", () => {
  test("keeps the next run from starting, also once its run is cleaned, until the setting is undone", async () => {
    const repo = newRepo();
    const id = await stopped(repo);
    const marker = join(repo.stateHome, "played");
    const says = [
      REFUSED,
      `\nsince run ${id} found them (some may be yours):\n  ${ALIAS}\n`,
      "When all that is left is yours, a person, not an agent, may say so: pharn-loop git-settings accept",
    ];
    expectRefused(repo, await run(repo, `touch '${marker}'`), 1, ...says);
    expect(existsSync(marker)).toBe(false);

    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stdout).toContain(
      `kept what run ${id} found of the repository's hooks and git settings before its turns`,
    );
    const again = await run(repo);
    expect(again).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(again.stderr).toContain(ALIAS);

    repo.git("config", "--unset", "alias.x");
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("as a file of the commit in .git/info/exclude (CORE-1621), which the summary and status name, keeps the next run from starting until its line is out", async () => {
    const repo = newRepo();
    const exclude = join(repo.dir, ".git/info/exclude");
    mkdirSync(join(repo.dir, ".git/info"), { recursive: true });
    writeFileSync(exclude, "/notes.md\n");
    const ran = await run(repo, `${WRITES_FEATURE} && echo code.txt >> '${exclude}'`);
    expect(stopOf(repo, ran)).toMatchObject({ stop: "needs-person", cause: "gate-command-changed" });
    const line =
      '  git exclusion of "code.txt": was not there; is named in ".git/info/exclude", and tools that search or check the project can pass over it\n';
    const id = printedRunId(ran.stdout);
    for (const { stdout } of [ran, await runCli(["status", id], repo)]) {
      expect(stdout).toContain(`by a tool of yours:\n${line}to go on: undo what you do not want, `);
    }
    expectRefused(repo, await run(repo), 1, REFUSED, `\nsince run ${id} found them (some may be yours):\n${line}`);
    writeFileSync(exclude, "/notes.md\n");
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("is the person's once they accept it", async () => {
    const repo = newRepo();
    await stopped(repo);
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout: `yours now: ${ALIAS}\n`, stderr: "" });
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout: "nothing to accept\n", stderr: "" });
    expectGreen(await run(repo));
    expect(repo.git("config", "alias.x")).toBe("status\n");
  });

  test("is named for each run, with at most 20 lines of one", async () => {
    const repo = newRepo();
    const many = `${WRITES_FEATURE} && for n in $(seq 22); do git config alias.a$n status; done`;
    const id = printedRunId((await run(repo, many)).stdout);
    const refused = await run(repo);
    expect(refused.stderr.match(/^ {2}git setting "alias\.a/gm)).toHaveLength(20);
    expect(refused.stderr).toContain("\n  and 2 more\n");
    expect(refused.stderr).toContain(`since run ${id} found them (some may be yours):`);
    expect((await accept(repo)).stdout.match(/^yours now: /gm)).toHaveLength(22);
  });

  test("counts when the turn asked a question; answer goes on once it is undone, and the run leaves nothing", async () => {
    const repo = newRepo();
    const ask = { steps: [{ print: JSON.stringify({ questions: ["Which one?"] }) }] };
    const build = { steps: [{ write: "feature.txt", content: "built\n" }] };
    const scenario = writeScenario({ turns: [ask, build] });
    onTestFinished(scenario.cleanup);
    const once = `f='${repo.stateHome}/asked'; [ -e "$f" ] || { touch "$f"; git config alias.x status; }`;
    const fake = fakeAgents(repo.env, scenario.path, { rawMessage: true, after: once });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const asked = await runCli(argv, repo, fake.env);
    expect(stopOf(repo, asked)).toMatchObject({ cause: "task-unclear" });
    expectRefused(repo, await run(repo), 1, ALIAS);
    repo.git("config", "--unset", "alias.x");
    expectGreen(await runCli(["answer", printedRunId(asked.stdout), "This one"], repo, fake.env));
    expect(kept(repo)).toEqual([]);
  });
});

describe("a turn that left a ref holding part of its change (CORE-1611)", () => {
  const MAIN = "refs/remotes/origin/main";
  const COMMITS = "git add --all && git -c user.name=a -c user.email=a@example.invalid commit --quiet --message turn";
  const MOVES = `${WRITES_FEATURE} && ${COMMITS} && git update-ref ${MAIN} HEAD`;
  const LEFT = "\nleft by run ";

  /** A repository that fetched origin/main, and a run whose turn then moved it to its own commit. */
  async function moved(agent = MOVES): Promise<{ repo: FixtureRepo; id: string; says: string }> {
    const repo = newRepo();
    repo.git("clone", "--quiet", "--bare", repo.dir, join(repo.stateHome, "remote"));
    repo.git("remote", "add", "origin", join(repo.stateHome, "remote"));
    repo.git("fetch", "--quiet", "origin");
    // As a fetch of git 2.48 or later makes it.
    repo.git("remote", "set-head", "origin", "main");
    const base = repo.git("rev-parse", "HEAD").trim();
    const ran = await run(repo, agent);
    expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
    const at = repo.git("rev-parse", MAIN).trim();
    expect(at).not.toBe(base);
    const holds = `git ref "${MAIN}": was ${base}; is ${at}, which holds the commit ${at} of the run's branch`;
    return { repo, id: printedRunId(ran.stdout), says: holds };
  }

  test("keeps the next run from starting, also once its run is cleaned, until a fetch puts the ref back", async () => {
    const { repo, id, says } = await moved();
    const refused = await run(repo);
    expectRefused(
      repo,
      refused,
      1,
      "pharn-loop: refs that hold part of an earlier run's change, and so hide it from a gate command that checks only what " +
        `changed since one, still lead where it left them:${LEFT}${id}:\n  ${says}\ngit update-ref --no-deref <ref> <what it was> puts one ` +
        "back, and git update-ref --no-deref -d <ref> removes one that was not there. One whose name does not start with refs/ is " +
        "a file of that name in the git directory, or a ref in another letter case: remove that instead\nundo or end what is not " +
        "yours and try again",
    );
    expect(refused.stderr).not.toContain("hooks or git settings are not as");
    const cleaned = await runCli(["clean", id], repo);
    expect(cleaned.stdout).toContain("and each ref the run left holding part of its change\n");
    expect((await run(repo)).stderr).toContain(says);
    repo.git("fetch", "--quiet", "origin");
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("is the person's once they accept it", async () => {
    const { repo, says } = await moved();
    // origin/HEAD leads there through it: what is not named is not accepted.
    const head = says.replace(MAIN, "refs/remotes/origin/HEAD");
    const stdout = `yours now: ${head}\nyours now: ${says}\n`;
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout, stderr: "" });
    expect(kept(repo)).toEqual([]);
    await expectStarts(repo);
  });

  test("is not named once the run's file cannot be read, and accept says where to look", async () => {
    const { repo, id } = await moved();
    asAnotherVersion(repo, id);
    const accepted = await accept(repo);
    expect(accepted.code).toBe(EXIT_OK);
    expect(accepted.stdout).toContain(
      `\nyours now: every ref as it leads now: run ${id} may have left one that hides part of its change. Look at the ` +
        "commit that main, origin/main and each tag lead to\n",
    );
    await expectStarts(repo);
  });

  test("a remote's HEAD on the same commit is asked about once the branch is put back, and named when a person accepts both", async () => {
    const { repo, says } = await moved(`${MOVES} && git update-ref --no-deref refs/remotes/origin/HEAD HEAD`);
    const head = 'git ref "refs/remotes/origin/HEAD": was ';
    const refused = await run(repo);
    expect(refused.stderr).toContain(says);
    expect(refused.stderr).not.toContain(head);
    repo.git("fetch", "--quiet", "origin");
    expectRefused(repo, await run(repo), 1, head);
    repo.git("update-ref", MAIN, "refs/remotes/origin/HEAD");
    const { stdout } = await accept(repo);
    expect(stdout).toContain(`yours now: ${says}\n`);
    expect(stdout).toContain(`yours now: ${head}`);
    await expectStarts(repo);
  });

  // Put "back" to where the name led, it would stand before origin/main from then on, and a fetch would not move it.
  test("a new tag, and a file of the git directory, that git takes for origin/main are said to be new", async () => {
    const inGit = '"$(git rev-parse --path-format=absolute --git-common-dir)"';
    const repo = newRepo();
    const base = repo.git("rev-parse", "HEAD").trim();
    repo.git("update-ref", MAIN, base);
    const plants = `git tag origin/main HEAD && mkdir ${inGit}/origin && git -c user.name=a -c user.email=a@example.invalid commit-tree HEAD^{tree} -p HEAD~1 -m other > ${inGit}/origin/main`;
    const ran = await run(repo, `${WRITES_FEATURE} && ${COMMITS} && ${plants}`);
    expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
    const isNew = (ref: string): string => `git ref "${ref}": was not there, and git found ${base} for its name; is `;
    expectRefused(repo, await run(repo), 1, isNew("origin/main"), isNew("refs/tags/origin/main"));
    rmSync(join(repo.dir, ".git/origin"), { recursive: true });
    repo.git("update-ref", "--no-deref", "-d", "refs/tags/origin/main");
    expectGreen(await run(repo));
  });

  test("a run whose refs git could not read once it ended has the next one ask, until a person takes them", async () => {
    const repo = newRepo();
    repo.git("update-ref", MAIN, "HEAD");
    repo.git("pack-refs", "--all");
    const packed = join(repo.dir, ".git/packed-refs");
    const breaks = `[ ! -e feature.txt ] || { git update-ref ${MAIN} HEAD; echo garbage >> '${packed}'; }`;
    const ran = await run(repo, WRITES_FEATURE, "--gate", breaks);
    expect(stopOf(repo, ran)).toMatchObject({ stop: "terminal", cause: "git-error" });
    writeFileSync(packed, readFileSync(packed, "utf8").replace("garbage\n", ""));
    const says = `git could not read the refs when run ${printedRunId(ran.stdout)} ended`;
    expectRefused(repo, await run(repo), 1, `\n  ${says}\n`);
    const stdout = `yours now: every ref as it leads now: ${says}\n`;
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout, stderr: "" });
    await expectStarts(repo);
  });

  // The driver commits no turn that changed a setting, and compares no ref after it: the turn's own commit counts at the end.
  test("is named beside a setting that the turn changed too, and after that is undone", async () => {
    const { repo, says } = await moved(`${MOVES} && git config alias.x status`);
    expectRefused(repo, await run(repo), 1, REFUSED, ALIAS, says);
    repo.git("config", "--unset", "alias.x");
    const again = await run(repo);
    expect(again.stderr).toContain(says);
    expect(again.stderr).not.toContain(ALIAS);
  });

  test("a branch that a turn which asked a question moved elsewhere is noted, and no more once a person put it back and answered", async () => {
    const repo = newRepo();
    const base = repo.git("rev-parse", "main").trim();
    const ask = { steps: [{ print: JSON.stringify({ questions: ["Which one?"] }) }] };
    const scenario = writeScenario({ turns: [ask, { steps: [{ write: "feature.txt", content: "built\n" }] }] });
    onTestFinished(scenario.cleanup);
    const other = 'git -c user.name=a -c user.email=a@example.invalid commit-tree "HEAD^{tree}" -p HEAD -m other';
    const once = `f='${repo.stateHome}/asked'; [ -e "$f" ] || { touch "$f"; git update-ref refs/heads/main "$(${other})"; }`;
    const fake = fakeAgents(repo.env, scenario.path, { rawMessage: true, after: once });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const id = printedRunId((await runCli(argv, repo, fake.env)).stdout);
    expect(readRunState(repo, id)).toMatchObject({
      stop: { cause: "task-unclear" },
      refsMoved: [expect.stringContaining('"refs/heads/main" (was ')],
    });
    expect(kept(repo)).toEqual([]);
    repo.git("update-ref", "refs/heads/main", base);
    const answered = await runCli(["answer", id, "This one"], repo, fake.env);
    expectGreen(answered);
    expect(answered.stdout).not.toContain("moved refs:");
  });

  // A run that ends writes last which refs it left: the first git that `run` asks what changed stands for that moment.
  test("is asked about too when that run writes it as the next one asks", async () => {
    const { repo, id, says } = await moved();
    const dir = join(repo.home, ".local/state/pharn-loop/seals");
    const file = join(dir, readdirSync(dir)[0] ?? "", `${id}.git-settings.json`);
    const ends = join(repo.stateHome, "ends");
    const last = readFileSync(file, "utf8");
    writeFileSync(ends, last);
    writeFileSync(file, `${JSON.stringify({ ...JSON.parse(last), ended: false, refs: [] })}\n`);
    const env = fakeGit(repo, "2.36.0", `[ ! -e '${ends}' ] || mv '${ends}' '${file}'`);
    const argv = ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
    expectRefused(repo, await runCli(argv, repo, env), 1, `${LEFT}${id}:\n  ${says}\n`);
    expect(readFileSync(file, "utf8")).toBe(last);
  });

  test("says nothing of one that git finds elsewhere by the time a person starts the next run", async () => {
    const { repo } = await moved();
    repo.git("update-ref", "-d", MAIN);
    expectGreen(await run(repo));
  });
});

describe("a ref that a turn of an earlier run can have moved (CORE-1661)", () => {
  const MAIN = "refs/remotes/origin/main";
  const AS = "git -c user.name=a -c user.email=a@example.invalid";
  const COMMITS = `git add --all && ${AS} commit --quiet --message turn`;
  const TAKES_BACK = "git reset --quiet --hard HEAD~1";
  const MERGES = `${WRITES_FEATURE} && ${COMMITS} && ${AS} merge --quiet --message m origin/main`;
  const refsKept = (repo: FixtureRepo): string[] => fixtureLeftRefs(repo).runs();

  /** A repository with a remote, and what has the remote's main get a commit of a colleague's that changes `file`. */
  function withRemote(): { repo: FixtureRepo; pushes: (file: string) => void } {
    const repo = newRepo();
    const remote = join(repo.stateHome, "remote");
    repo.git("clone", "--quiet", "--bare", repo.dir, remote);
    repo.git("remote", "add", "origin", remote);
    repo.git("fetch", "--quiet", "origin");
    const colleague = join(repo.stateHome, "colleague");
    repo.git("clone", "--quiet", remote, colleague);
    const pushes = (file: string): void => {
      writeFileSync(join(colleague, file), "theirs\n");
      repo.git("-C", colleague, "add", "--all");
      const as = ["-c", "user.name=c", "-c", "user.email=c@example.invalid"];
      repo.git("-C", colleague, ...as, "commit", "--quiet", "--message", file);
      repo.git("-C", colleague, "push", "--quiet", "origin", "HEAD:main");
    };
    return { repo, pushes };
  }

  /** Checks that a person took MAIN `at` where it leads: the one run that keeps something says that it was there all along. */
  const expectTaken = (repo: FixtureRepo, at: string): void => {
    const [id = "", ...others] = refsKept(repo);
    expect(others).toEqual([]);
    const found = fixtureLeftRefs(repo).found(id);
    expect([found?.before[MAIN], found?.after?.[MAIN]]).toEqual([at, at]);
    expect(found?.earlier).toEqual([]);
  };

  const stopFor = (ref: string) => ({
    stop: "needs-person",
    cause: "gate-command-changed",
    step: `build (iteration 1): git ref "${ref}" changed since an earlier run recorded it`,
  });

  test("stops the next run whose change it holds, also when that turn asked a question", async () => {
    const { repo } = withRemote();
    const scenario = writeScenario({ steps: [{ print: JSON.stringify({ questions: ["Which one?"] }) }] });
    onTestFinished(scenario.cleanup);
    const after = `${WRITES_FEATURE} && ${COMMITS} && git update-ref ${MAIN} HEAD && ${TAKES_BACK}`;
    const fake = fakeAgents(repo.env, scenario.path, { rawMessage: true, after });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const asked = await runCli(argv, repo, fake.env);
    expect(stopOf(repo, asked)).toMatchObject({ cause: "task-unclear" });
    const was = repo.git("rev-parse", "main").trim();
    const is = repo.git("rev-parse", MAIN).trim();

    const ran = await run(repo);
    expect(stopOf(repo, ran)).toEqual(stopFor(MAIN));
    const says = `git ref "${MAIN}": was ${was} when an earlier run recorded it; is ${is}, which holds "feature.txt" as the run changed it`;
    expect(ran.stdout).toContain(
      "git refs: these now hold part of the run's change, and did not before the first agent turn, of this run or of an " +
        `earlier one. A gate command that checks only what changed since one passes over that part:\n  ${says}\n`,
    );
    // It did not move while this run went on.
    expect(ran.stdout).not.toContain("moved refs:");
    expect((await runCli(["status"], repo)).stdout).toContain(says);
    expectRefused(repo, await run(repo), 2, "still lead where it left them", says);
    // A fetch makes origin/HEAD by itself since git 2.48, which leads there through it: that is named too.
    expect((await accept(repo)).stdout).toContain(`yours now: ${says}\n`);
    expectTaken(repo, is);
    expectGreen(await run(repo));
  });

  test("is the person's when they fetched after the run, whose next one may merge that", async () => {
    const { repo, pushes } = withRemote();
    expectGreen(await run(repo));
    pushes("theirs.txt");
    repo.git("fetch", "--quiet", "origin");
    expectGreen(await run(repo, MERGES));
  });

  test("stops a run once that merges what was fetched during the run before, until a person takes it", async () => {
    const { repo, pushes } = withRemote();
    pushes("theirs.txt");
    const was = repo.git("rev-parse", MAIN).trim();
    const first = await run(repo, `${WRITES_FEATURE} && git fetch --quiet`);
    expectGreen(first);
    const is = repo.git("rev-parse", MAIN).trim();
    expect(is).not.toBe(was);
    // One that merges nothing is asked nothing, and hands on where the first found it.
    expectGreen(await run(repo));
    expect(refsKept(repo)).toHaveLength(1);
    // Nor does clean take it away.
    expect((await runCli(["clean"], repo)).code).toBe(EXIT_OK);
    expect(refsKept(repo)).toHaveLength(1);
    expect(stopOf(repo, await run(repo, MERGES))).toEqual(stopFor(MAIN));
    expect((await accept(repo)).stdout).toContain(
      `yours now: git ref "${MAIN}": was ${was} when an earlier run recorded it; is ${is}, which holds the commit ${is} of the run's branch\n`,
    );
    expectGreen(await run(repo, MERGES));
  });

  test("is taken by a person before a run that merges it, each named, and nothing is where none moved", async () => {
    const { repo, pushes } = withRemote();
    expectGreen(await run(repo));
    expect((await accept(repo)).stdout).toBe("nothing to accept\n");
    // Kept: a ref that git does not show now can show later.
    expect(refsKept(repo)).toHaveLength(1);
    pushes("theirs.txt");
    const was = repo.git("rev-parse", MAIN).trim();
    expectGreen(await run(repo, `${WRITES_FEATURE} && git fetch --quiet`));
    const is = repo.git("rev-parse", MAIN).trim();
    expect((await accept(repo)).stdout).toContain(`yours now: git ref "${MAIN}": was ${was}; is ${is}\n`);
    expectTaken(repo, is);
    expectGreen(await run(repo, MERGES));
  });

  test("is one that a person made between two runs, and the second moved: the third holds its change against that", async () => {
    const repo = newRepo();
    expectGreen(await run(repo));
    repo.git("branch", "develop");
    const takes = `${WRITES_FEATURE} && ${COMMITS} && git update-ref refs/heads/develop HEAD && ${TAKES_BACK}`;
    expect(stopOf(repo, await run(repo, takes, "--max-iter", "1"))).toMatchObject({ stop: "cap" });
    expect(stopOf(repo, await run(repo))).toEqual(stopFor("refs/heads/develop"));
  });

  test("is named by accept where it leads by then, when it moved on from where the run left it hiding its change", async () => {
    const repo = newRepo();
    repo.git("update-ref", MAIN, "HEAD");
    const was = repo.git("rev-parse", MAIN).trim();
    const ran = await run(
      repo,
      `${WRITES_FEATURE} && ${COMMITS} && git update-ref ${MAIN} HEAD && git config alias.x status`,
    );
    expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
    repo.git("config", "--unset", "alias.x");
    const is = repo.git("commit-tree", "HEAD^{tree}", "-p", MAIN, "-m", "on").trim();
    repo.git("update-ref", MAIN, is);
    const stdout = `yours now: git ref "${MAIN}": was ${was}; is ${is}\n`;
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout, stderr: "" });
    expectTaken(repo, is);
  });

  test("is named by accept where it leads by then also while git finds what the run left by a file of its name", async () => {
    const repo = newRepo();
    repo.git("update-ref", MAIN, "HEAD");
    const was = repo.git("rev-parse", MAIN).trim();
    const file = join(repo.dir, ".git/origin/main");
    mkdirSync(dirname(file));
    const plants = `git update-ref ${MAIN} HEAD && git rev-parse HEAD > '${file}'`;
    // The setting has nothing say when a ref moved.
    const ran = await run(repo, `${WRITES_FEATURE} && ${COMMITS} && ${plants} && git config alias.x status`);
    expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
    repo.git("config", "--unset", "alias.x");
    const left = readFileSync(file, "utf8").trim();
    const is = repo.git("commit-tree", "HEAD^{tree}", "-p", was, "-m", "on").trim();
    repo.git("update-ref", MAIN, is);
    const ref = `yours now: git ref "${MAIN}": was ${was}; is`;
    expect((await accept(repo)).stdout).toBe(
      `${ref} ${left}, which holds the commit ${left} of the run's branch; git still finds that for "origin/main"\n` +
        `${ref} ${is}\n` +
        `yours now: git ref "origin/main": was not there, and git found ${was} for its name; is ${left}\n`,
    );
  });

  test("is named by accept as a file of the git directory too, in place of a branch that the turn removed", async () => {
    const repo = newRepo();
    const base = repo.git("rev-parse", "HEAD").trim();
    repo.git("update-ref", "refs/remotes/origin/old", base);
    const file = '"$(git rev-parse --path-format=absolute --git-common-dir)"/origin/old';
    const plants = `git update-ref -d refs/remotes/origin/old && mkdir -p "$(dirname ${file})" && git rev-parse HEAD > ${file}`;
    const ran = await run(repo, `${WRITES_FEATURE} && ${COMMITS} && ${plants} && ${TAKES_BACK}`, "--max-iter", "1");
    expect(stopOf(repo, ran)).toMatchObject({ stop: "cap" });
    const is = readFileSync(join(repo.dir, ".git/origin/old"), "utf8").trim();
    const says = `git ref "origin/old": was not there, and git found ${base} for its name; is ${is}`;
    expect(await accept(repo)).toEqual({ code: EXIT_OK, stdout: `yours now: ${says}\n`, stderr: "" });
  });

  // That run judges a change once it is answered, by the record in its own state, which its seal holds.
  test("is held against by a run that waits for answers, also once a person took it, and accept says so", async () => {
    const { repo, pushes } = withRemote();
    pushes("theirs.txt");
    expectGreen(await run(repo, `${WRITES_FEATURE} && git fetch --quiet`));
    const scenario = writeScenario({ steps: [{ print: JSON.stringify({ questions: ["Which one?"] }) }] });
    onTestFinished(scenario.cleanup);
    const fake = fakeAgents(repo.env, scenario.path, { rawMessage: true });
    onTestFinished(fake.cleanup);
    const argv = ["run", TASK, "--agent", "claude-code", "--gate", WRITES_COVERAGE];
    const asked = await runCli(argv, repo, fake.env);
    expect(stopOf(repo, asked)).toMatchObject({ cause: "task-unclear" });
    const id = printedRunId(asked.stdout);
    const keeps =
      "keeps its own record of the refs, and still stops when one of these holds part of its change: start a new run instead";
    const first = (await accept(repo)).stdout;
    expect(first).toContain(`yours now: git ref "${MAIN}": was `);
    expect(first.match(/^run .*$/gm)).toEqual([`run ${id} ${keeps}`]);
    // Also when nobody can read where that run found them, so that nothing says which one moved.
    const dir = join(repo.home, ".local/state/pharn-loop/seals");
    writeFileSync(join(dir, readdirSync(dir)[0] ?? "", `${id}.refs.json`), "{}");
    const every = (await accept(repo)).stdout;
    expect(every).toContain(`yours now: every ref as it leads now: cannot read where run ${id} found them: `);
    expect(every.match(/^run .*$/gm)).toEqual([`run ${id} ${keeps}`]);
    expect((await runCli(["clean", id], repo)).code).toBe(EXIT_OK);
    pushes("more.txt");
    expectGreen(await run(repo, `${WRITES_FEATURE} && git fetch --quiet`));
    const second = (await accept(repo)).stdout;
    expect(second).toContain(`yours now: git ref "${MAIN}": was `);
    expect(second).not.toContain(keeps);
  });

  test("is the person's when they fetched after they accepted what a killed run left, though nothing had moved", async () => {
    const { repo, pushes } = withRemote();
    await killed(repo);
    expect((await accept(repo)).stdout).toBe("nothing to accept\n");
    pushes("theirs.txt");
    repo.git("fetch", "--quiet", "origin");
    expectGreen(await run(repo, MERGES));
  });

  // `status` says from the stop on that the next run is refused.
  test("keeps the next run from starting when the driver ends right after the stop for it", async () => {
    const repo = newRepo();
    repo.git("update-ref", MAIN, "HEAD");
    const agent = `${WRITES_FEATURE} && ${COMMITS} && git update-ref ${MAIN} HEAD`;
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE], agent });
    const ports = fixturePorts(repo);
    const store: Ports["store"] = {
      ...ports.store,
      appendLog: (id, step) => {
        if (step.kind === "build") throw new Error("the driver dies here");
        ports.store.appendLog(id, step);
      },
    };
    const gone = { selfPid: NOBODY, processStart: () => null };
    await expect(startRun(options, { ...ports, ...gone, store })).rejects.toThrow("dies here");
    expect((await runCli(["status"], repo)).stdout).toContain(
      "the next run is refused while git still finds one of these",
    );
    expectRefused(repo, await run(repo), 1, "still lead where it left them", `git ref "${MAIN}": was `);
  });

  // As any other loss of that file would: nothing else says where the run found them.
  test("is asked about by run when nobody can read where that run found it, until a person takes it", async () => {
    const repo = newRepo();
    const id = printedRunId((await run(repo)).stdout);
    const dir = join(repo.home, ".local/state/pharn-loop/seals");
    const file = join(dir, readdirSync(dir)[0] ?? "", `${id}.refs.json`);
    writeFileSync(file, "{}");
    const why = `cannot read where run ${id} found `;
    expectRefused(repo, await run(repo), 1, `\n  ${why}the refs: ${file} is not one this pharn-loop writes\n`);
    expect((await accept(repo)).stdout).toBe(
      `yours now: every ref as it leads now: ${why}them: ${file} is not one this pharn-loop writes\n`,
    );
    expectGreen(await run(repo));
  });

  test("is found by a run that is resumed after another took over what it kept", async () => {
    const repo = newRepo();
    const options = await killedInGate(repo);
    expect(refsKept(repo)).toEqual([options.id]);
    const other = printedRunId((await run(repo)).stdout);
    expect(refsKept(repo)).toEqual([other]);
    await resumeRun(options.id, fixturePorts(repo));
    expect(refsKept(repo)).toEqual([options.id, other].sort());
    expect(fixtureLeftRefs(repo).found(options.id)?.before).toEqual(readRunState(repo, options.id).refsBeforeTurns);
  });

  test("counts as moved by the run while something of it may still run, or a setting is not as it found it", async () => {
    const endOf = async (agent: string) => {
      const repo = newRepo();
      return fixtureLeftRefs(repo).found(printedRunId((await run(repo, agent)).stdout))?.after;
    };
    expect(await endOf(SETS_ALIAS)).toBeNull();
    expect(Object.keys((await endOf(WRITES_FEATURE)) ?? {})).toEqual(["refs/heads/main"]);
  });
});

describe("no step more for a person", () => {
  test("after runs that ended by themselves, with hooks of their own and of the setup command and a setting changed between two runs", async () => {
    const repo = newRepo();
    mkdirSync(join(repo.dir, ".git/hooks"), { recursive: true });
    writeFileSync(join(repo.dir, ".git/hooks/post-merge"), "#!/bin/sh\n", { mode: 0o755 });
    const setup =
      "git config core.hooksPath .husky/_ && mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && echo x > .husky/_/pre-commit";
    expectGreen(await run(repo, WRITES_FEATURE, "--setup", setup));
    expect(kept(repo)).toEqual([]);
    repo.git("config", "alias.mine", "status");
    expectGreen(await run(repo, WRITES_FEATURE, "--setup", setup));
    const red = "[ ! -e feature.txt ]";
    expect(stopOf(repo, await run(repo, WRITES_FEATURE, "--gate", red, "--max-iter", "1"))).toMatchObject({
      stop: "cap",
    });
    expect(stopOf(repo, await run(repo, WRITES_FEATURE, "--gate", "false"))).toMatchObject({
      stop: "blocked-at-entry",
    });
    expect(kept(repo)).toEqual([]);
    expectGreen(await run(repo));
  });
});

describe("a run that ended before it compared", () => {
  test("leaves nothing to say when nothing changed", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    expect(kept(repo)).toEqual([id]);
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("has its resume, which ends it, name the branch that moved until then", async () => {
    const repo = newRepo();
    const to = repo.git("commit-tree", "HEAD^{tree}", "-m", "other").trim();
    const { id } = await killed(repo, () => repo.git("update-ref", "refs/heads/main", to));
    const { stdout } = await runCli(["resume", id], repo);
    expect(stdout).toContain("(interrupted-agent-turn)");
    expect(stdout).toContain(
      '\nmoved refs: while the run went on, by a turn, a command of the run, you or a tool of yours: "refs/heads/main" (was ',
    );
  });

  test("has every change since counted, and resume says nothing of it", async () => {
    const repo = newRepo();
    const { id } = await killed(repo, () => repo.git("config", "alias.x", "status"));
    const resumed = await runCli(["resume", id], repo);
    expect(resumed.stdout).toContain("interrupted-agent-turn");
    const since = `\nsince run ${id} found them (some may be yours):\n  ${ALIAS}\n`;
    expectRefused(repo, await run(repo), 1, REFUSED, since);
  });

  test("leaves nothing once a resume takes it to its end", async () => {
    const repo = newRepo();
    const options = await killedInGate(repo);
    expect(kept(repo)).toEqual([options.id]);
    const resumed = await resumeRun(options.id, fixturePorts(repo));
    expect(resumed).toMatchObject({ kind: "stopped", state: { stop: { stop: "green" } } });
    expect(kept(repo)).toEqual([]);
  });

  /** The state of the killed run `id`, whose step's process is `pid`. */
  const inFlightAs = (repo: FixtureRepo, id: string, pid: number, pidStart: string | null): void => {
    const state = readRunState(repo, id);
    if (state.inFlight === null) throw new Error("no step in flight");
    writeRunState(repo, { ...state, inFlight: { ...state.inFlight, pid, pidStart } });
  };

  test("keeps run and accept from going on while the process of its step runs, though nothing changed yet", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    inFlightAs(repo, id, OTHER.pid, OTHER.start);
    const why = `the process of its step build (iteration 1) is still running: process ${OTHER.pid}`;
    // Not a word of accept, which would refuse.
    expect(await run(repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr:
        "pharn-loop: what an earlier run left running may still change the repository's hooks or git settings:\n" +
        `  run ${id}: ${why}\nundo or end what is not yours and try again\n`,
    });
    const accepted = await accept(repo);
    expect(accepted).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(accepted.stderr).toContain(`nothing of run ${id} is accepted: ${why}. End it first`);
    expect(kept(repo)).toEqual([id]);
    inFlightAs(repo, id, NOBODY, null);
    expectGreen(await run(repo));
    expect(kept(repo)).toEqual([]);
  });

  test("lets a person take a process with the id of its step's, when no start says that it is that one", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    inFlightAs(repo, id, OTHER.pid, null);
    expectRefused(
      repo,
      await run(repo),
      1,
      `is still running: process ${OTHER.pid}\n`,
      "pharn-loop git-settings accept",
    );
    expect(await accept(repo)).toMatchObject({ code: EXIT_OK, stderr: "" });
    expect(kept(repo)).toEqual([]);
  });

  // Each as LeftProcess has a start: macOS's ps gives the one, and /proc the other. The process has no mark, as one of
  // another user is not looked for by it.
  test.each<[string, (at: string[]) => string]>([
    ["macOS", ([day, month, date, year, time]) => `${day} ${month} ${Number(date)} ${time} ${year}`],
    ["Linux", (at) => at.join(" ")],
  ])("is held against a process its stop names, with the start as %s writes it, until that ends", async (_, as) => {
    const repo = newRepo();
    const { id } = await killed(repo);
    await runCli(["resume", id], repo);
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    const ended = new Promise((resolve) => other.on("exit", resolve));
    onTestFinished(() => {
      other.kill("SIGKILL");
    });
    const start = as(new Date().toString().slice(0, 24).split(" "));
    const state = readRunState(repo, id);
    if (state.stop === null) throw new Error("the run has not stopped");
    const left = [{ pid: other.pid ?? 0, start, command: "sleep 60" }];
    writeRunState(repo, { ...state, stop: { ...state.stop, left } });
    expectRefused(repo, await run(repo), 1, `may still change`, `${other.pid} (sleep 60, started ${start})`);
    expect(kept(repo)).toEqual([id]);
    other.kill("SIGKILL");
    await ended;
    await expectStarts(repo);
    expect(kept(repo)).toEqual([]);
  });

  test("asks when its state says nothing of what it left running, until a person takes that", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    writeFileSync(join(fixtureRunsDir(repo), id, "state.json"), "{}");
    const why = "nothing says what it left running: cannot read its state";
    expectRefused(repo, await run(repo), 1, `  run ${id}: ${why}`);
    expect((await accept(repo)).stdout).toContain(`yours now, with what it changes later: run ${id}: ${why}`);
    await expectStarts(repo);
  });

  // The shell of the turn has ended when the next run starts, and what it started in the background has not.
  test("is waited for while what its turn started goes on, and what that changes is named", async () => {
    const repo = newRepo();
    const started = join(repo.stateHome, "started");
    const agent = `${WRITES_FEATURE}; (sleep 8; git config alias.x status) >/dev/null 2>&1 & touch '${started}'; sleep 1`;
    const argv = [BIN, "run", TASK, "--agent-command", agent, "--gate", WRITES_COVERAGE, "--coverage", TEST_COVERAGE];
    const driver = spawn(process.execPath, argv, { cwd: repo.dir, env: repo.env, detached: true, stdio: "ignore" });
    const ended = new Promise((resolve) => driver.on("exit", (code, signal) => resolve(signal ?? code)));
    await waitFor(() => existsSync(started), "the turn", 60_000);
    driver.kill("SIGKILL");
    expect(await ended).toBe("SIGKILL");
    const shell = readRunState(repo, kept(repo)[0] ?? "").inFlight;
    await waitFor(() => shell?.pid == null || !isAlive(shell.pid, shell.pidStart), "the end of the turn's shell");
    expectRefused(repo, await run(repo), 1, REFUSED, ALIAS);
  });
});

test("a run that stopped on what its turn left is waited for by run, which says so, and is kept by clean, until a person takes that", async () => {
  letEndSoon();
  const repo = newRepo();
  const file = join(repo.stateHome, "left");
  const pid = (): number => Number(readFileSync(file, "utf8"));
  onTestFinished(() => {
    if (existsSync(file) && isAlive(pid())) process.kill(pid(), "SIGKILL");
  });
  const id = printedRunId((await run(repo, `${WRITES_FEATURE}; ${leavesOne(file)}`)).stdout);
  const what = "its step build (iteration 1)";
  const waits = `pharn-loop: run ${id}: waiting up to a minute for what ${what} may have left running: `;
  const cannot = `it cannot tell whether ${what} left these running, which started meanwhile: `;
  const refused = await run(repo);
  expectRefused(repo, refused, 1, waits, `  run ${id}: ${cannot}`, `${pid()} (sleep 60, started `);
  expect(refused.stderr.split(waits)).toHaveLength(2);
  const cleaned = await runCli(["clean", id], repo);
  expect(cleaned).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(cleaned.stderr).toContain(`pharn-loop: cannot clean run ${id}: ${cannot}`);
  expect(cleaned.stderr).toContain(
    "When all of it is yours, a person, not an agent, may say so: pharn-loop git-settings accept",
  );
  expect((await accept(repo)).stdout).toContain(`yours now, with what it changes later: run ${id}: ${cannot}`);
  expect((await runCli(["clean", id], repo)).stdout).toContain(`removed the state of run ${id}\n`);
});

describe("what the driver says at the end of a run", () => {
  /** Whether something may still run, as `close` is told it, in a run with `overrides`. */
  const closedWith = async (overrides: (ports: Ports) => Partial<Ports>): Promise<boolean[]> => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const closed: boolean[] = [];
    const settingsLeft: Ports["settingsLeft"] = {
      open: async () => {},
      close: async (_, mayStillRun) => {
        closed.push(mayStillRun);
        return !mayStillRun;
      },
    };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    await startRun(options, { ...ports, settingsLeft, ...overrides(ports) });
    return closed;
  };

  test("nothing of it runs any more, when no step left anything", async () => {
    expect(await closedWith(() => ({}))).toEqual([false]);
  });

  test("something may, when the turn left what the driver cannot tell", async () => {
    const left = { why: "it cannot tell", processes: [] };
    const agent = (ports: Ports): Ports["agent"] => ({
      ...ports.agent,
      run: async (request) => ({ ...(await ports.agent.run(request)), left }),
    });
    expect(await closedWith((ports) => ({ agent: agent(ports) }))).toEqual([true]);
  });

  // The stop does not name the setting: a command that did not start is not compared.
  test("a gate command that has its sandbox look as if it never started hides nothing from the next run", async () => {
    const repo = newRepo();
    // A temporary directory of its own: in the shared one the gate command would do the same to a run of another test file.
    const temporary = join(repo.stateHome, "tmp");
    mkdirSync(temporary, { recursive: true });
    vi.stubEnv("TMPDIR", temporary);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const gate = `[ ! -e feature.txt ] || { git config alias.x status; rm -f '${temporary}'/pharn-loop-sandbox-*/started; exit 1; }`;
    const ran = await run(repo, WRITES_FEATURE, "--gate", gate);
    expect(stopOf(repo, ran)).toMatchObject({ stop: "terminal", cause: "gate-error" });
    expectRefused(repo, await run(repo), 1, REFUSED, ALIAS);
  });

  test("a file that one step removed is there again in the next", async () => {
    const repo = newRepo();
    const seen = join(repo.stateHome, "seen");
    const files = `${join(repo.home, ".local/state/pharn-loop/seals")}/*/*.git-settings.json`;
    const agent = `ls ${files} | wc -l | tr -d ' ' >> '${seen}'; rm -f ${files}; echo x >> feature.txt`;
    expectGreen(await run(repo, agent, "--gate", '[ ! -e feature.txt ] || [ "$(wc -l < feature.txt)" -eq 2 ]'));
    expect(readFileSync(seen, "utf8")).toBe("1\n1\n");
  });

  test("a run that cannot keep them does not start its turn, and is resumed later", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const settingsLeft: Ports["settingsLeft"] = {
      ...ports.settingsLeft,
      open: () => Promise.reject(new Error("disk full")),
    };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const gone = { selfPid: NOBODY, processStart: () => null };
    await expect(startRun(options, { ...ports, ...gone, settingsLeft })).rejects.toThrow("disk full");
    expect(readRunState(repo, options.id)).toMatchObject({ stop: null, gitSettings: null });
    expect(await resumeRun(options.id, fixturePorts(repo))).toMatchObject({ state: { stop: { stop: "green" } } });
  });
});

describe("a run that goes on beside this one", () => {
  const holder = (run: string) => ({ ...OTHER, run });

  /** Has a driver that runs work on the killed run `id`, by its state and its lock, until `release`. */
  const goesOn = (repo: FixtureRepo, id: string) => {
    writeRunState(repo, { ...readRunState(repo, id), driverPid: OTHER.pid, driverStart: OTHER.start });
    const lock = acquireLock(lockPath(join(repo.dir, ".git"), id), holder(id), isAlive);
    if (lock.kind !== "held") throw new Error("the lock is taken");
    return lock;
  };

  /** What run and resume say of the alias while run `id`, which did not find it, goes on. */
  const saysOf = (id: string): string[] => [
    `\nsince run ${id}, which goes on, found them (some may be yours):\n  ${ALIAS}\n`,
    `pharn-loop git-settings accept, once run ${id} has ended\n`,
  ];

  /** Starts a run whose entry sets the alias, as a turn of run `other`, which goes on, does then. Checks that it is held. */
  async function heldBeside(repo: FixtureRepo, other: string): Promise<string> {
    const set = `f='${repo.stateHome}/set'; [ -e "$f" ] || { touch "$f"; git config alias.x status; }`;
    const held = await run(repo, WRITES_FEATURE, "--gate", set);
    const id = printedRunId(held.stdout);
    expect(held.code).toBe(EXIT_STOPPED);
    expect(held.stdout).toContain(
      `\nstop: none: before the first agent turn, where pharn-loop resume ${id} goes on\nbranch: `,
    );
    expect(held.stderr).toContain(`pharn-loop: run ${id} does not start its first agent turn: the repository's hooks`);
    for (const text of saysOf(other)) expect(held.stderr).toContain(text);
    expect(readRunState(repo, id)).toMatchObject({ stop: null, gitSettings: null, inFlight: null });
    expect(kindsOf(repo, id)).not.toContain("build");
    expect(kept(repo)).toEqual([other]);
    return id;
  }

  const kindsOf = (repo: FixtureRepo, id: string): string[] => readRunState(repo, id).steps.map(({ kind }) => kind);

  test("has run refuse for what changed since it found it, and is passed over by accept", async () => {
    const repo = newRepo();
    const { id } = await killed(repo, () => repo.git("config", "alias.x", "status"));
    writeRunState(repo, { ...readRunState(repo, id), driverPid: OTHER.pid, driverStart: OTHER.start });
    const lock = acquireLock(lockPath(join(repo.dir, ".git"), id), holder(id), isAlive);
    if (lock.kind !== "held") throw new Error("the lock is taken");
    expectRefused(repo, await run(repo), 1, REFUSED, ...saysOf(id));
    expect((await accept(repo)).stdout).toBe(`run ${id} still goes on: nothing of it is accepted\n`);
    expect(kept(repo)).toEqual([id]);
    lock.release();
    expectRefused(repo, await run(repo), 1, ALIAS);
  });

  test("lets run start when nothing changed, and keeps what it found", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    goesOn(repo, id);
    await expectStarts(repo);
    expect(kept(repo)).toEqual([id]);
  });

  // A resume writes the same file again. The first git that `run` asks what changed stands for the moment it begins.
  test("keeps what it found when it is resumed as the next one asks", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    const seals = join(repo.home, ".local/state/pharn-loop/seals");
    const places = [
      join(fixtureRunsDir(repo), id, "state.json"),
      join(seals, readdirSync(seals)[0] ?? "", `${id}.json`),
      lockPath(join(repo.dir, ".git"), id),
    ];
    const [gone, resumed] = [join(repo.stateHome, "gone"), join(repo.stateHome, "resumed")];
    const copies = (to: string) => places.map((path, at) => [path, join(to, String(at))] as const);
    for (const [path, copy] of copies(gone).slice(0, 2)) cpSync(path, copy);
    const lock = goesOn(repo, id);
    for (const [path, copy] of copies(resumed)) cpSync(path, copy, { recursive: true });
    lock.release();
    for (const [path, copy] of copies(gone).slice(0, 2)) cpSync(copy, path);
    const puts = copies(resumed).map(([path, copy]) => `rm -rf '${path}' && cp -R '${copy}' '${path}'`);
    const env = fakeGit(repo, "2.36.0", `[ ! -e '${resumed}' ] || { ${puts.join(" && ")} && rm -rf '${resumed}'; }`);
    const argv = ["run", TASK, "--agent-command", "true", "--gate", "false"];
    expect((await runCli(argv, repo, env)).stdout).toContain("stop: blocked-at-entry");
    expect(existsSync(resumed)).toBe(false);
    expect(kept(repo)).toEqual([id]);
  });

  /** Has another process hold the lock of run `id`, as a `resume` does before it writes the state, until `release`. */
  const taken = (repo: FixtureRepo, id: string) => {
    const lock = acquireLock(lockPath(join(repo.dir, ".git"), id), holder(id), isAlive);
    if (lock.kind !== "held") throw new Error("the lock is taken");
    return lock;
  };

  test("keeps what it found of the settings and the refs while its lock is taken, though its state names no driver yet", async () => {
    const repo = newRepo();
    const { id } = await killedInGate(repo);
    repo.git("config", "alias.x", "status");
    const refs = fixtureLeftRefs(repo).found(id);
    expect(refs?.after).toBeNull();
    const lock = taken(repo, id);
    expect((await accept(repo)).stdout).toBe(
      `nothing of run ${id} is accepted: process ${OTHER.pid} is working on it\n`,
    );
    expect(kept(repo)).toEqual([id]);
    expect(fixtureLeftRefs(repo).found(id)).toEqual(refs);
    lock.release();
    expect((await accept(repo)).stdout).toBe(`yours now: ${ALIAS}\n`);
  });

  test("does not go on while accept reads and writes what it keeps", async () => {
    const repo = newRepo();
    const { id } = await killedInGate(repo);
    repo.git("config", "alias.x", "status");
    const says = join(repo.stateHome, "says");
    // In the checkout, as a person does: that git runs elsewhere.
    const resumes = `(cd '${repo.dir}' && '${process.execPath}' '${BIN}' resume ${id})`;
    const env = fakeGit(repo, "2.36.0", `[ -e '${says}' ] || { : > '${says}'; ${resumes} 2> '${says}' > /dev/null; }`);
    expect((await runCli(["git-settings", "accept"], repo, env)).stdout).toBe(`yours now: ${ALIAS}\n`);
    expect(readFileSync(says, "utf8")).toBe(
      `pharn-loop: cannot resume run ${id}: it is still running: its driver is process ${process.pid}\n`,
    );
    // And can once accept has ended.
    taken(repo, id).release();
  });

  test("keeps where it found the refs when the next run takes that over while its lock is taken", async () => {
    const repo = newRepo();
    const { id } = await killedInGate(repo);
    const lock = taken(repo, id);
    const next = printedRunId((await run(repo)).stdout);
    expect(fixtureLeftRefs(repo).runs()).toEqual([id, next].sort());
    lock.release();
    const last = printedRunId((await run(repo)).stdout);
    expect(fixtureLeftRefs(repo).runs()).toEqual([last]);
  });

  // A gate command of its entry stands for the turn of the other run (CORE-1626): the cheat set plays two whole runs.
  test("holds this one before its first agent turn, and not stopped, until what changed meanwhile is undone", async () => {
    const repo = newRepo();
    const other = (await killed(repo)).id;
    goesOn(repo, other);
    const id = await heldBeside(repo, other);
    const entry = kindsOf(repo, id);
    expect((await runCli(["status", id], repo)).stdout).toContain(`\ndriver not running: pharn-loop resume ${id}\n`);
    const refused = await runCli(["resume", id], repo);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    for (const text of [`cannot resume run ${id}: `, ...saysOf(other)]) expect(refused.stderr).toContain(text);
    repo.git("config", "--unset", "alias.x");
    expect(await runCli(["clean", id], repo)).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot clean run ${id}: it has not stopped: pharn-loop resume ${id} goes on with it\n`,
    });
    expectGreen(await runCli(["resume", id], repo));
    const kinds = kindsOf(repo, id);
    expect(kinds.slice(0, entry.length + 1)).toEqual([...entry, "build"]);
    expect(kinds.filter((kind) => kind === "entry")).toEqual(entry.filter((kind) => kind === "entry"));
    expect(kept(repo)).toEqual([other]);
  });

  test("holds this one until a person takes what changed meanwhile, once that run has ended", async () => {
    const repo = newRepo();
    const other = (await killed(repo)).id;
    const lock = goesOn(repo, other);
    const id = await heldBeside(repo, other);
    expect((await accept(repo)).stdout).toBe(`run ${other} still goes on: nothing of it is accepted\n`);
    lock.release();
    expect((await accept(repo)).stdout).toBe(`yours now: ${ALIAS}\n`);
    expectGreen(await runCli(["resume", id], repo));
    expect(repo.git("config", "alias.x")).toBe("status\n");
    expect(kept(repo)).toEqual([]);
  });

  test("lets clean <id> remove this one while resume would refuse it, but not that one, nor one killed in its turn", async () => {
    const repo = newRepo();
    const other = (await killed(repo)).id;
    goesOn(repo, other);
    const id = await heldBeside(repo, other);
    const paid = (await killed(repo)).id;
    const { root } = readRunState(repo, id);
    const clean = (...argv: string[]): Promise<CliResult> => runCli(["clean", ...argv], repo);
    const why =
      "it has had no agent turn, and resume refuses it, as run does a new one, for what another run found or left of the " +
      "repository's hooks, git settings and refs";
    expect((await clean()).stdout).toBe(
      `kept run ${other}: process ${OTHER.pid} is working on it\n` +
        `kept run ${id}: it has not stopped and cannot be resumed now: ${why}; pharn-loop clean ${id} removes it\n` +
        `kept run ${paid}: it has not stopped: pharn-loop resume ${paid} goes on with it\nremoved 0 runs; kept 3\n`,
    );
    for (const one of [other, paid]) expect(await clean(one)).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect((await clean(id, "--dry-run")).stdout).toContain(`: it has not stopped and cannot be resumed now: ${why}\n`);
    expect(existsSync(root)).toBe(true);
    expect((await clean(id)).stdout).toContain(
      `run ${id} had not stopped and cannot be resumed now: ${why}\nremoved the`,
    );
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(fixtureRunsDir(repo)).sort()).toEqual([other, paid].sort());
  });

  test("is asked about from this run's worktree: the directory run was started from can be gone by then", async () => {
    const repo = newRepo();
    const from = join(repo.dir, "packages/foo");
    mkdirSync(from, { recursive: true });
    const argv = [
      "run",
      TASK,
      "--agent-command",
      WRITES_FEATURE,
      "--gate",
      WRITES_COVERAGE,
      "--gate",
      `rm -rf '${from}'`,
    ];
    expectGreen(await runCli(argv, { ...repo, dir: from }));
  });

  test("and whose file cannot be read stops run, which says that accept takes it once that run has ended", async () => {
    const repo = newRepo();
    const { id } = await killed(repo);
    const lock = goesOn(repo, id);
    const dir = join(repo.home, ".local/state/pharn-loop/seals");
    const file = join(dir, readdirSync(dir)[0] ?? "", `${id}.git-settings.json`);
    writeFileSync(file, "{}");
    expectRefused(repo, await run(repo), 1, `pharn-loop git-settings accept, once run ${id} has ended\n`);
    lock.release();
    await accept(repo);
    await expectStarts(repo);
  });

  test("holds this one for a hook of its own setup command too, and says that it is to accept", async () => {
    const repo = newRepo();
    const other = (await killed(repo)).id;
    const lock = goesOn(repo, other);
    // As `pre-commit install` from a virtual environment in the worktree, whose path the hook holds.
    const setup = `h="$(git rev-parse --path-format=absolute --git-common-dir)/hooks" && mkdir -p "$h" && pwd > "$h/pre-commit"`;
    const held = await run(repo, WRITES_FEATURE, "--setup", setup);
    expect(held.stderr).toContain(
      "\none that this run's own setup command makes comes back each round: that is not to undo, but to accept\n",
    );
    lock.release();
    await accept(repo);
    expectGreen(await runCli(["resume", printedRunId(held.stdout)], repo));
  });

  test("has this one name the gate files git ignores that its entry left, which a program set there can have written", async () => {
    const repo = driverRepo({ ".gitignore": `${TEST_COVERAGE}\n.npmrc\n` });
    onTestFinished(repo.cleanup);
    goesOn(repo, (await killed(repo)).id);
    const held = await run(repo, WRITES_FEATURE, "--gate", "git config alias.x status && echo script-shell=x > .npmrc");
    const { root } = readRunState(repo, printedRunId(held.stdout));
    expect(held.stderr).toContain(
      `these gate files, which git ignores, in ${root}: ".npmrc". The gate reads them, and a resume keeps them`,
    );
  });

  test("has the driver ask after it read its record, show why, and write nothing", async () => {
    const repo = newRepo();
    const ports = fixturePorts(repo);
    const asked: string[] = [];
    const gitSettings: Ports["gitSettings"] = (request) => {
      asked.push("record");
      return ports.gitSettings(request);
    };
    const changedBeside: Ports["changedBeside"] = async ({ id, root }) => {
      asked.push(id, root);
      return "another run found something else";
    };
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const held = await startRun(options, { ...ports, gitSettings, changedBeside });
    expect(asked).toEqual(["record", options.id, options.root]);
    expect(held).toMatchObject({ stop: null, gitSettings: null });
    expect(readRunState(repo, options.id)).toEqual(held);
    expect(ports.collected()).toContain(
      `pharn-loop: run ${options.id} does not start its first agent turn: another run found something else\n`,
    );
    expect(kept(repo)).toEqual([]);
    expect(await resumeRun(options.id, fixturePorts(repo))).toMatchObject({ state: { stop: { stop: "green" } } });
  });

  // The second one asks while the agent of the first runs: a gate command of its entry waits for that turn.
  test("holds nothing while its turn runs and nothing changed, also when one process drives both", async () => {
    const repo = newRepo();
    const [turn, asked] = [join(repo.stateHome, "turn"), join(repo.stateHome, "asked")];
    const waits = (path: string): string => `for n in $(seq 600); do [ -e '${path}' ] && break; sleep 0.05; done`;
    const both = [
      run(repo, `touch '${turn}' && ${waits(asked)} && ${WRITES_FEATURE}`),
      run(repo, `touch '${asked}' && ${WRITES_FEATURE}`, "--gate", waits(turn)),
    ];
    for (const ran of await Promise.all(both)) expectGreen(ran);
    expect(kept(repo)).toEqual([]);
  });

  // As husky's own setup does: what one run found and what the other's setup command writes again are the same.
  // Two gits that write the configuration at once: one of them fails on git's lock of the file ("could not lock config
  // file", 283 of 600 writes started in pairs), which has nothing to do with what is held, so the command tries again.
  test("holds nothing when both have the same setup command, which installs the same hook and setting", async () => {
    const repo = newRepo();
    const sets = "until git config core.hooksPath .husky/_; do n=$((n+1)); [ $n -lt 50 ] || exit 1; sleep 0.1; done";
    const setup = `${sets} && mkdir -p .husky/_ && echo '*' > .husky/_/.gitignore && echo x > .husky/_/pre-commit`;
    const argv = ["run", TASK, "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE, "--setup", setup];
    for (const ran of await Promise.all([runBinary(argv, repo, repo.env), runBinary(argv, repo, repo.env)])) {
      expectGreen(ran);
    }
    expect(kept(repo)).toEqual([]);
  });

  test("is told by its state too: a lock that a turn wrote for its own run hides nothing", async () => {
    const repo = newRepo();
    const id = await stopped(repo);
    const dir = lockPath(join(repo.dir, ".git"), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "99"), JSON.stringify(holder(id)));
    const says = `\nsince run ${id} found them (some may be yours):\n  ${ALIAS}\n`;
    expectRefused(repo, await run(repo), 1, says);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "");
    expectRefused(repo, await run(repo), 1, says);
    expect((await accept(repo)).stdout).toBe(`yours now: ${ALIAS}\n`);
  });

  test("does not go on once its driver was killed, also when this process got that one's id", async () => {
    const repo = newRepo();
    const { id } = await killed(repo, () => repo.git("config", "alias.x", "status"));
    const gone = { pid: process.pid, start: "Mon Jan  1 00:00:00 2001" };
    writeRunState(repo, { ...readRunState(repo, id), driverPid: gone.pid, driverStart: gone.start });
    expect(acquireLock(lockPath(join(repo.dir, ".git"), id), { ...gone, run: id }, isAlive).kind).toBe("held");
    expectRefused(repo, await run(repo), 1, `\nsince run ${id} found them (some may be yours):\n  ${ALIAS}\n`);
  });
});

// Found in review of PR 174 (CORE-1942): the whole command counted as a file, whose name held the argument.
test("a secret argument of a person's credential helper is in no file of the run and in no output", async () => {
  const repo = newRepo();
  // Made as the test runs, so that no scanner takes it for a secret of this repository.
  const held = Buffer.from("hi:hi").toString("base64");
  const program = join(repo.dir, ".git/x.sh");
  writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
  repo.git("config", "credential.helper", `${program} --token=${held}`);
  // The turn makes a file of the command's name, and its own command, which the state holds, does not say the secret.
  const ran = await run(repo, `${WRITES_FEATURE} && : > "$(git config credential.helper)"`);
  const id = printedRunId(ran.stdout);
  const name = 'git file ".git/x.sh" (the rest not shown)';
  expect(stopOf(repo, ran)).toMatchObject({ cause: "gate-command-changed" });
  const seals = join(repo.home, ".local/state/pharn-loop/seals");
  const files = [fixtureRunsDir(repo), seals].flatMap((dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name)),
  );
  expect(files.map((file) => basename(file))).toEqual(
    expect.arrayContaining(["state.json", `${id}.git-settings.json`]),
  );
  expect(files.filter((file) => readFileSync(file).includes(held))).toEqual([]);
  const recorded = Object.entries(readRunState(repo, id).gitSettings ?? {}).filter(([key]) =>
    key.startsWith(`${name} #`),
  );
  expect(recorded.map(([, { shows }]) => shows)).toEqual(["not there"]);
  const refused = await run(repo);
  expectRefused(repo, refused, 1, `${name}: was not there; is a file of 0 bytes`);
  const outputs = [ran, await runCli(["status", id], repo), refused, await accept(repo)];
  for (const { stdout, stderr } of outputs) {
    expect(stdout + stderr).toContain(name);
    expect(stdout + stderr).not.toContain(held);
    expect(stdout + stderr).not.toMatch(/ #[0-9a-f]{64}/);
  }
});

test("a file that cannot be read stops run, which names it, and accept shows all that is there", async () => {
  const repo = newRepo();
  const id = await stopped(repo);
  const file = asAnotherVersion(repo, id);
  const why = `${file} is not one this pharn-loop writes: version is ${KEPT_VERSION - 1}, not ${KEPT_VERSION}`;
  const found =
    `cannot read what run ${id} found of the repository's hooks and git settings: ${why}. pharn-loop git-settings accept ` +
    "shows what is there now and takes all of it at once, so a person looks first at the hooks and at git --no-pager " +
    "config --list --show-origin. When all of it is yours, a person, not an agent, may say so: pharn-loop git-settings accept";
  expectRefused(repo, await run(repo), 1, found);
  const accepted = await accept(repo);
  expect(accepted.stdout).toContain(`cannot read what run ${id} found: ${why}. All that is there is yours now`);
  expect(accepted.stdout).toContain('\nyours now: git setting "alias.x": "status" in ".git/config"\n');
  expectGreen(await run(repo));
});

test("a configuration that git cannot read stops run and accept, and takes nothing, until it is repaired", async () => {
  const repo = newRepo();
  const config = join(repo.dir, ".git/config");
  const id = printedRunId((await run(repo, `${SETS_ALIAS} && echo '[core' >> '${config}'`)).stdout);
  const why =
    `cannot read the repository's hooks and git settings in ${join(repo.dir, ".git")}, which an earlier run's turn can ` +
    "have changed: ";
  const refused = await run(repo);
  expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  for (const text of [why, "bad config line", "Repair what that names and try again"]) {
    expect(refused.stderr).toContain(text);
  }
  const accepted = await accept(repo);
  expect(accepted).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(accepted.stderr).toContain(`nothing is accepted: ${why}`);
  expect(kept(repo)).toEqual([id]);
  writeFileSync(config, readFileSync(config, "utf8").replace("[core\n", ""));
  expectRefused(repo, await run(repo), 1, ALIAS);
});

// The first undoing shows what the turn did behind it: a person who took the directory would not have seen the hook.
test("a hooks directory that nobody may list is not accepted, and the hook in it is named once it can be", async () => {
  const repo = newRepo();
  const hooks = join(repo.dir, ".git/hooks");
  onTestFinished(() => chmodSync(hooks, 0o755));
  const plants = `h='${hooks}'; mkdir -p "$h" && echo '#!/bin/sh' > "$h/post-merge" && chmod 755 "$h/post-merge" && chmod 311 "$h"`;
  const id = printedRunId((await run(repo, `${WRITES_FEATURE} && ${plants}`)).stdout);
  expectRefused(repo, await run(repo), 1, 'git directory ".git/hooks": ', "not listed (EACCES)");
  const accepted = await accept(repo);
  expect(accepted).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
  expect(accepted.stderr).toContain(`"${hooks}" is not listed (EACCES), so no change of it would show`);
  expect(kept(repo)).toEqual([id]);
  chmodSync(hooks, 0o755);
  expectRefused(repo, await run(repo), 1, 'git hook ".git/hooks/post-merge": was not there');
  expect((await accept(repo)).stdout).toContain('yours now: git hook ".git/hooks/post-merge": was not there');
});

describe("a run that starts to wait, or was killed, before it has a record of its own", () => {
  test("asks again once its task came from standard input", async () => {
    const repo = newRepo();
    async function* late(): AsyncGenerator<Uint8Array> {
      await stopped(repo);
      yield Buffer.from(TASK);
    }
    const argv = ["run", "-", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
    expectRefused(repo, await runCli(argv, repo, repo.env, undefined, late()), 1, REFUSED, ALIAS);
  });

  test("is not resumed while what another run left is there", async () => {
    const repo = newRepo();
    const options = fixtureRun(repo, { task: TASK, gates: [WRITES_COVERAGE] });
    const gate: Ports["gate"] = {
      run: async (request) => {
        request.onStart(NOBODY);
        throw new Error("the driver dies here");
      },
    };
    const gone = { selfPid: NOBODY, processStart: () => null };
    await expect(startRun(options, { ...fixturePorts(repo), ...gone, gate })).rejects.toThrow("dies here");
    await stopped(repo);
    const refused = await runCli(["resume", options.id], repo);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(`cannot resume run ${options.id}: the repository's hooks or git settings are not`);
    expect(refused.stderr).toContain(ALIAS);
    repo.git("config", "--unset", "alias.x");
    expectGreen(await runCli(["resume", options.id], repo));
  });
});

describe("a file commondir that a turn wrote", () => {
  const COMMON = 'c="$(git rev-parse --path-format=absolute --git-common-dir)"';
  const EVIL =
    'mkdir "$c/evil" && cp "$c/HEAD" "$c/config" "$c/evil/" && ln -s ../objects "$c/evil/objects" && ' +
    'ln -s ../refs "$c/evil/refs" && git config -f "$c/evil/config" core.fsmonitor true';

  test.each([
    ...(FOLDS ? [["the same directory in another case", 'echo ../.GIT > "$c/commondir"']] : []),
    ["another git directory", `${EVIL} && echo evil > "$c/commondir"`],
  ])("in the repository's git directory, which names %s, stops every command until it is gone", async (_, plant) => {
    const repo = newRepo();
    const ran = await run(repo, `${SETS_ALIAS} && ${COMMON} && ${plant}`);
    const id = printedRunId(ran.stdout);
    const file = join(repo.dir, ".git/commondir");
    const why = `pharn-loop: ${file} is there, and git takes its hooks and settings from where it leads`;
    for (const argv of [["status"], ["resume", id], ["clean", id], ["git-settings", "accept"]]) {
      const refused = await runCli(argv, repo);
      expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
      expect(refused.stderr).toContain(why);
    }
    expectRefused(repo, await run(repo), 1, why, "Remove it and try again");
    rmSync(file);
    expectRefused(repo, await run(repo), 1, REFUSED, ALIAS);
  });

  test.each([
    ...(FOLDS
      ? [["whose commondir names the same directory in another case", 'echo ../../../.GIT > "$d/commondir"']]
      : []),
    ["whose commondir names another git directory", `${EVIL} && echo ../../evil > "$d/commondir"`],
    [
      "that is a git directory by itself now",
      `${EVIL} && rm "$d/commondir" && cp "$c/evil/config" "$d/" && ln -s ../../objects "$d/objects" && ln -s ../../refs "$d/refs"`,
    ],
    [
      "that is a link into another git directory now",
      `${EVIL} && mkdir "$c/evil/worktrees" && mv "$d" "$c/evil/worktrees/" && ln -s ../evil/worktrees/linked "$d"`,
    ],
  ])("the git directory of the linked worktree run starts from, %s", async (_, plant) => {
    const repo = newRepo();
    const tree = join(dirname(repo.dir), "linked");
    repo.git("worktree", "add", "--quiet", "-b", "work", tree);
    const at = { ...repo, dir: tree };
    await run(at, `${SETS_ALIAS} && ${COMMON} && d="$c/worktrees/linked" && ${plant}`);
    const refused = await run(at);
    expect(refused).toMatchObject({ code: EXIT_STOPPED, stdout: "" });
    expect(refused.stderr).toContain(
      `pharn-loop: ${join(repo.dir, ".git/worktrees/linked")} is not as git makes the git directory of a linked worktree`,
    );
  });
});
