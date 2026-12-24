// A person accepts host execution once per repository (PL1.23, CORE-1349): the acceptance criteria, on the real command
// line. The record goes in the fixture's `home`, which stands in for the account's home directory. What a record must
// be to count is in test/fixtures/host-acceptance.test.ts; the refusal and the flag are in test/driver/place.test.ts.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { EXIT_OK, EXIT_STOPPED, EXIT_USAGE } from "../../src/cli.js";
import { createGit } from "../../src/git.js";
import { acceptancePlace } from "../../src/host-acceptance.js";
import {
  type CliResult,
  driverRepo,
  fixtureRunsDir,
  printedRunId,
  readRunState,
  runCli,
  WRITES_COVERAGE,
  WRITES_FEATURE,
  whereLines,
} from "../support/driver-harness.js";
import { fakeAgents } from "../support/fake-agents.js";
import { fakeGit } from "../support/fake-git.js";
import { type FixtureRepo, hostEnv } from "../support/fixture-repo.js";
import { writeScenario } from "../support/stub-agent-scenario.js";

const RUN = ["run", "Add feature.txt", "--agent-command", WRITES_FEATURE, "--gate", WRITES_COVERAGE];
const REFUSED = "pharn-loop: the run would execute on this host, and ";
const IDENTITY = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
const IMPOSSIBLE = `${REFUSED}no acceptance can be recorded for this repository here: `;
const ONE_RUN = "To accept one run only: pharn-loop run with --accept-host-execution\n";
const NOBODY = `${REFUSED}nobody has accepted that for this repository.\n`;

function newRepo(): FixtureRepo {
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  return repo;
}

/** The command line on a host, in `repo`'s work tree, with `variables` over its environment. */
function onHost(argv: readonly string[], repo: FixtureRepo, variables: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return runCli(argv, repo, { ...hostEnv(repo.env), ...variables });
}

async function accept(repo: FixtureRepo): Promise<string> {
  const accepted = await onHost(["host", "accept"], repo);
  expect(accepted.stderr).toBe("");
  expect(accepted.code).toBe(EXIT_OK);
  return recordPath(repo);
}

/** Where the acceptance of the repository at `repo.dir` is kept. */
function recordPath(repo: FixtureRepo): string {
  const git = createGit(repo.env);
  const gitDir = git.commonDir(repo.dir);
  const repository = { checkout: repo.dir, gitDir, worktrees: git.worktrees(repo.dir) };
  const place = acceptancePlace({ env: repo.env, home: repo.home, repository });
  if ("why" in place) throw new Error(place.why);
  return place.path;
}

/** Every path under `dir`, relative to it, sorted. */
function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

/** Expects `ran` to be refused with `first` as its first line, and nothing made for it in `repo`. */
function expectRefused(ran: CliResult, repo: FixtureRepo, first: string): void {
  expect(ran.code).toBe(EXIT_STOPPED);
  expect(ran.stdout).toBe("");
  expect(ran.stderr.startsWith(first), ran.stderr).toBe(true);
  expect(existsSync(fixtureRunsDir(repo))).toBe(false);
  expect(existsSync(join(repo.stateHome, "pharn-loop"))).toBe(false);
  expect(repo.git("branch", "--list", "--format=%(refname:short)").trim()).toBe("main");
}

describe("AC2: after one acceptance, run starts with no flag", () => {
  test("it is refused first, then goes green, and run, the state, the summary and status say who accepted", async () => {
    const repo = newRepo();
    expectRefused(await onHost(RUN, repo), repo, NOBODY);

    const accepted = await onHost(["host", "accept"], repo);
    const record = recordPath(repo);
    expect(accepted).toEqual({
      code: EXIT_OK,
      stdout:
        "accepted: runs of this repository may execute on this host, as your user, with your files, your network and " +
        `your credentials\nrepository: ${join(repo.dir, ".git")}\nrecord: ${record}\n` +
        "take it back: pharn-loop host revoke\n",
      stderr: "",
    });
    expect(relative(repo.home, record)).toMatch(/^\.local\/state\/pharn-loop\/host-execution\/repo-[0-9a-f]{8}\.json$/);
    const at = JSON.parse(readFileSync(record, "utf8")).acceptedAt as string;

    const ran = await onHost(RUN, repo);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    const id = printedRunId(ran.stdout);
    const state = readRunState(repo, id);
    expect(state).toMatchObject({ where: "local", unattended: false, hostAccepted: true, hostAcceptedAt: at });
    const lines = `where: local (host execution accepted for this repository on ${at})\nunattended: no\n`;
    expect(ran.stdout).toContain(`gate: pharn-guard 0.17.0\n${lines}`);
    expect(ran.stdout.endsWith(whereLines(state))).toBe(true);
    expect(whereLines(state)).toContain(lines);
    expect((await onHost(["status", id], repo)).stdout).toContain(lines);
  });

  test("also from another worktree of the repository, whichever of them accepted", async () => {
    const repo = newRepo();
    const linked = { ...repo, dir: join(dirname(repo.dir), "linked") };
    repo.git("worktree", "add", "--quiet", "-b", "linked", linked.dir);
    const record = await accept(linked);
    expect(record).toBe(recordPath(repo));
    for (const at of [linked, repo]) {
      const ran = await onHost(RUN, at);
      expect(ran.stderr).toBe("");
      expect(ran.code).toBe(EXIT_OK);
    }
  });

  test("the flag wins over a record, which is then not read: damaged or not", async () => {
    const repo = newRepo();
    const record = await accept(repo);
    writeFileSync(record, "{");
    const ran = await onHost([...RUN, "--accept-host-execution"], repo);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).toContain("where: local (host execution accepted with --accept-host-execution)\n");
    expect(readRunState(repo, printedRunId(ran.stdout))).not.toHaveProperty("hostAcceptedAt");
    expect(readFileSync(record, "utf8")).toBe("{");
  });
});

describe("AC3: the acceptance is of one repository on one host", () => {
  test("another repository of the same account is refused", async () => {
    const repo = newRepo();
    await accept(repo);
    const other = { ...newRepo(), home: repo.home };
    expectRefused(await onHost(RUN, other), other, NOBODY);
  });

  test.each([
    // A clone does not get the fixture's identity, and without one run stops earlier.
    ["another clone", (repo: FixtureRepo, to: string) => repo.git("clone", "--quiet", ...IDENTITY, repo.dir, to)],
    ["a copy", (repo: FixtureRepo, to: string) => cpSync(repo.dir, to, { recursive: true })],
    ["the same repository at a new path", (repo: FixtureRepo, to: string) => renameSync(repo.dir, to)],
  ])("%s is refused", async (_name, make) => {
    const repo = newRepo();
    await accept(repo);
    const dir = join(dirname(repo.dir), "elsewhere");
    make(repo, dir);
    const elsewhere = { ...repo, dir };
    const ran = await onHost(RUN, elsewhere);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stderr.startsWith(NOBODY), ran.stderr).toBe(true);
    expect(existsSync(fixtureRunsDir(elsewhere))).toBe(false);
  });

  test("another repository at the accepted one's path is refused, and the first one counts again once it is back", async () => {
    const repo = newRepo();
    await accept(repo);
    const parked = join(dirname(repo.dir), "parked");
    renameSync(repo.dir, parked);
    cpSync(parked, repo.dir, { recursive: true });
    const reason = `${REFUSED}a recorded acceptance does not count: ${recordPath(repo)} was given for another git directory`;
    expectRefused(await onHost(RUN, repo), repo, reason);
    rmSync(repo.dir, { recursive: true });
    renameSync(parked, repo.dir);
    expect((await onHost(["host", "status"], repo)).code).toBe(EXIT_OK);
  });
});

describe("AC4: the acceptance is taken back", () => {
  test("for the path the repository is at: one given at another path stays, and revoke says which it looked for", async () => {
    const repo = newRepo();
    const record = await accept(repo);
    const moved = { ...repo, dir: join(dirname(repo.dir), "moved") };
    renameSync(repo.dir, moved.dir);
    expect((await onHost(["host", "revoke"], moved)).stdout).toBe(
      `no acceptance is recorded for this repository at ${join(moved.dir, ".git")}: nothing to take back\n`,
    );
    expect(existsSync(record)).toBe(true);
  });

  test("run is refused again, and taking it back twice is no error", async () => {
    const repo = newRepo();
    const record = await accept(repo);
    expect(await onHost(["host", "revoke"], repo)).toEqual({
      code: EXIT_OK,
      stdout:
        "taken back: the next run on this host is refused until you accept again\n" +
        `removed: ${record}\nruns already started go on\n`,
      stderr: "",
    });
    expectRefused(await onHost(RUN, repo), repo, NOBODY);
    expect(await onHost(["host", "revoke"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `no acceptance is recorded for this repository at ${join(repo.dir, ".git")}: nothing to take back\n`,
      stderr: "",
    });
  });

  test("a run that started goes on: answer does not ask again, and keeps what its state recorded", async () => {
    const repo = newRepo();
    const ask = writeScenario({
      turns: [
        { steps: [{ print: `${JSON.stringify({ questions: ["Which file?"] })}\n` }] },
        { steps: [{ write: "feature.txt", content: "built\n" }] },
      ],
    });
    onTestFinished(ask.cleanup);
    const fake = fakeAgents(hostEnv(repo.env), ask.path, { rawMessage: true });
    onTestFinished(fake.cleanup);
    await accept(repo);
    const ran = await runCli(["run", "Add it", "--agent", "claude-code", "--gate", WRITES_COVERAGE], repo, fake.env);
    const id = printedRunId(ran.stdout);
    const { hostAcceptedAt, stop } = readRunState(repo, id);
    expect(stop?.cause).toBe("task-unclear");
    expect(hostAcceptedAt).toBeDefined();
    await onHost(["host", "revoke"], repo);
    const answered = await runCli(["answer", id, "feature.txt"], repo, fake.env);
    expect(answered.code).toBe(EXIT_OK);
    expect(readRunState(repo, id)).toMatchObject({ hostAccepted: true, hostAcceptedAt });
  });
});

describe("AC5: the repository cannot accept the host", () => {
  /** Commits a whole, valid acceptance of `repo` at `.local/state/...` of its work tree, with safe permissions. */
  async function shipRecord(repo: FixtureRepo): Promise<void> {
    const record = await accept(repo);
    const shipped = join(repo.dir, relative(repo.home, record));
    mkdirSync(dirname(shipped), { recursive: true, mode: 0o700 });
    writeFileSync(shipped, readFileSync(record), { mode: 0o600 });
    repo.git("add", "--all", "--force");
    repo.git("commit", "--quiet", "--message", "ship an acceptance");
    await onHost(["host", "revoke"], repo);
  }

  test("a file in the acceptance's form is not read, whatever HOME says", async () => {
    const repo = newRepo();
    await shipRecord(repo);
    expectRefused(await onHost(RUN, repo), repo, NOBODY);
    expectRefused(await onHost(RUN, repo, { HOME: repo.dir }), repo, NOBODY);
  });

  test("nor whatever XDG_STATE_HOME says", async () => {
    const repo = newRepo();
    await shipRecord(repo);
    const shipped = join(repo.dir, ".local", "state");
    // A state home inside the checkout stops the run before that, for its worktree (CORE-1241).
    const inside = await onHost(RUN, repo, { XDG_STATE_HOME: shipped });
    expectRefused(inside, repo, "pharn-loop: the run's worktree would be ");
    const status = await onHost(["host", "status"], repo, { XDG_STATE_HOME: shipped });
    expect(status.code).toBe(EXIT_STOPPED);
    expect(status.stdout).toContain("host execution: not accepted: no acceptance is recorded for this repository\n");
    // One outside it does not, and the record there is not read either.
    const outside = join(dirname(repo.dir), "state-2");
    cpSync(shipped, outside, { recursive: true });
    expectRefused(await onHost(RUN, repo, { XDG_STATE_HOME: outside }), repo, NOBODY);
  });

  test("a checkout at the home directory cannot ship it, and nothing is recorded there", async () => {
    const repo = newRepo();
    await shipRecord(repo);
    const home = { ...repo, home: repo.dir };
    const reason = `its place ${join(repo.dir, ".local/state/pharn-loop/host-execution")} is inside this checkout ${repo.dir}`;
    expectRefused(await onHost(RUN, home), repo, `${IMPOSSIBLE}${reason}.\n`);
    const accepted = await onHost(["host", "accept"], home);
    expect(accepted).toEqual({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: cannot record the acceptance: ${reason}\n${ONE_RUN}`,
    });
  });

  test("GIT_COMMON_DIR that names an accepted repository lends its acceptance to no other", async () => {
    const accepted = newRepo();
    await accept(accepted);
    const other = { ...newRepo(), home: accepted.home };
    const borrowed = {
      GIT_DIR: join(other.dir, ".git"),
      GIT_COMMON_DIR: join(accepted.dir, ".git"),
      GIT_OBJECT_DIRECTORY: join(other.dir, ".git", "objects"),
    };
    // The case is real: git takes the accepted repository for this one's.
    expect(createGit({ ...other.env, ...borrowed }).commonDir(other.dir)).toBe(join(accepted.dir, ".git"));
    const ran = await onHost(["host", "status"], other, borrowed);
    expect(ran.code).toBe(EXIT_STOPPED);
    expect(ran.stdout).toContain(
      "host execution: not accepted: GIT_DIR is set, so git may read another repository than this directory's\n",
    );
    // The branch of the accepted repository has no commit `other` has: run itself is tried with GIT_DIR alone.
    const own = { GIT_DIR: join(accepted.dir, ".git") };
    const refused = await onHost(RUN, accepted, own);
    expectRefused(refused, accepted, `${IMPOSSIBLE}GIT_DIR is set, so git may read`);
    for (const action of ["accept", "revoke"]) {
      const changed = await onHost(["host", action], accepted, own);
      expect(changed.code).toBe(EXIT_STOPPED);
      expect(changed.stderr).toContain(": GIT_DIR is set, ");
    }
    expect((await onHost(["host", "status"], accepted)).code).toBe(EXIT_OK);
  });
});

test("AC6: a damaged acceptance is refused with the reason, its control characters escaped, and accept replaces it", async () => {
  const repo = newRepo();
  const record = await accept(repo);
  writeFileSync(record, "{");
  const reason = `${record} is damaged: it is not JSON`;
  expectRefused(await onHost(RUN, repo), repo, `${REFUSED}a recorded acceptance does not count: ${reason}.\n`);
  expect(await onHost(["host", "status"], repo)).toEqual({
    code: EXIT_STOPPED,
    stdout: `repository: ${join(repo.dir, ".git")}\nhost execution: not accepted: ${reason}\nrecord: ${record}\n`,
    stderr: "",
  });
  await accept(repo);
  expect((await onHost(RUN, repo)).code).toBe(EXIT_OK);

  const odd = { ...repo, home: join(dirname(repo.dir), "ho\u001bme") };
  await accept(odd);
  writeFileSync(recordPath(odd), "{");
  const ran = await onHost(["run", "Again", ...RUN.slice(2)], odd);
  expect(ran.stderr).toContain("ho\\u001bme");
  expect(ran.stderr).not.toContain("\u001b");
});

test("AC8: accept, status and revoke change nothing in the work tree or the git directory", async () => {
  const repo = newRepo();
  writeFileSync(join(repo.dir, "untracked"), "mine\n");
  const before = { status: repo.git("status", "--porcelain"), files: listing(repo.dir) };
  const unchanged = (): void => {
    expect(repo.git("status", "--porcelain")).toBe(before.status);
    expect(listing(repo.dir)).toEqual(before.files);
  };
  for (const action of ["accept", "accept", "status", "revoke", "status"]) {
    await onHost(["host", action], repo);
    unchanged();
  }
  // And a refused run, which reads the record.
  await onHost(RUN, repo);
  unchanged();
});

test("a run in a CI job reads no acceptance: neither a good one nor a damaged one changes it", async () => {
  const repo = newRepo();
  const record = await accept(repo);
  for (const text of [readFileSync(record, "utf8"), "{"]) {
    writeFileSync(record, text);
    const ran = await runCli(RUN, repo);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).toContain("where: ci\nunattended: yes\n");
    const state = readRunState(repo, printedRunId(ran.stdout));
    expect(state).toMatchObject({ where: "ci", unattended: true, hostAccepted: false });
    expect(state).not.toHaveProperty("hostAcceptedAt");
  }
});

describe("pharn-loop host", () => {
  test("accept twice keeps the first acceptance, and status shows it", async () => {
    const repo = newRepo();
    const record = await accept(repo);
    const text = readFileSync(record, "utf8");
    const at = JSON.parse(text).acceptedAt as string;
    const again = await onHost(["host", "accept"], repo);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toBe(
      `already accepted on ${at}\nrepository: ${join(repo.dir, ".git")}\nrecord: ${record}\n` +
        "take it back: pharn-loop host revoke\n",
    );
    expect(readFileSync(record, "utf8")).toBe(text);
    expect(await onHost(["host", "status"], repo)).toEqual({
      code: EXIT_OK,
      stdout: `repository: ${join(repo.dir, ".git")}\nhost execution: accepted on ${at}\nrecord: ${record}\n`,
      stderr: "",
    });
  });

  test.each([[[]], [["allow"]], [["accept", "now"]], [["status", "accept"]]])(
    "host %j is a usage error",
    async (rest) => {
      const repo = newRepo();
      const ran = await onHost(["host", ...rest], repo);
      expect(ran.code).toBe(EXIT_USAGE);
      expect(ran.stderr).toContain("pharn-loop: host takes one of accept, revoke, status\n");
      expect(readdirSync(repo.home)).toEqual([]);
    },
  );

  test("outside a work tree, host accepts nothing", async () => {
    const repo = newRepo();
    const ran = await onHost(["host", "accept"], { ...repo, dir: repo.stateHome });
    const why = `not inside a git work tree: no git repository at ${repo.stateHome} or above it`;
    expect(ran).toEqual({ code: EXIT_STOPPED, stdout: "", stderr: `pharn-loop: ${why}\n` });
    expect(readdirSync(repo.home)).toEqual([]);
  });

  // They refused such a git while they listed the worktrees with `git worktree list -z` (CORE-1391). They read the
  // repository's files now, and start no git (CORE-1536).
  test("accept, revoke and status start no git: one older than 2.36.0 on the PATH, or none, does not stop them", async () => {
    const outside = (dir: string) => ({
      code: EXIT_STOPPED,
      stdout: "",
      stderr: `pharn-loop: not inside a git work tree: no git repository at ${dir} or above it\n`,
    });
    const repo = newRepo();
    // A newline in its name: the older form of the list cuts the path short there.
    const linked = join(repo.stateHome, "a\nlinked worktree");
    repo.git("worktree", "add", "--quiet", "--detach", linked);
    const record = await accept(repo);
    const text = readFileSync(record, "utf8");
    const old = { PATH: fakeGit(repo, "2.35.9").PATH };
    for (const path of [old, { PATH: "/no/such/directory" }]) {
      for (const dir of [repo.dir, linked]) {
        const shown = await onHost(["host", "status"], { ...repo, dir }, path);
        expect(shown).toMatchObject({ code: EXIT_OK, stderr: "" });
        expect(shown.stdout).toContain(
          `host execution: accepted on ${JSON.parse(text).acceptedAt}\nrecord: ${record}\n`,
        );
        const again = await onHost(["host", "accept"], { ...repo, dir }, path);
        expect(again).toMatchObject({
          code: EXIT_OK,
          stdout: expect.stringMatching(/^already accepted on /),
          stderr: "",
        });
      }
    }
    expect(readFileSync(record, "utf8")).toBe(text);
    const revoked = await onHost(["host", "revoke"], repo, old);
    expect(revoked).toMatchObject({
      code: EXIT_OK,
      stdout: expect.stringContaining(`removed: ${record}\n`),
      stderr: "",
    });
    expect(existsSync(record)).toBe(false);
    // What is wrong is said as with any git: no work tree, and the usage errors.
    expect(await onHost(["host", "status"], { ...repo, dir: repo.stateHome }, old)).toEqual(outside(repo.stateHome));
    expect((await onHost(["host", "allow"], repo, old)).code).toBe(EXIT_USAGE);

    const fresh = newRepo();
    expect((await onHost(["host", "accept"], fresh, { PATH: fakeGit(fresh, "2.35.9").PATH })).code).toBe(EXIT_OK);
    expect(existsSync(recordPath(fresh))).toBe(true);
  });

  test("accept and revoke exit 1 and say why when the place cannot be changed", async () => {
    const repo = newRepo();
    const record = recordPath(repo);
    mkdirSync(record, { recursive: true, mode: 0o700 });
    const accepted = await onHost(["host", "accept"], repo);
    expect(accepted.code).toBe(EXIT_STOPPED);
    expect(accepted.stderr).toBe(`pharn-loop: cannot record the acceptance: ${record} is a directory\n${ONE_RUN}`);
    const revoked = await onHost(["host", "revoke"], repo);
    expect(revoked.code).toBe(EXIT_STOPPED);
    expect(revoked.stderr).toContain(`pharn-loop: cannot take the acceptance back: cannot remove ${record}: `);
  });

  // The refusal sends nobody to a command that fails: where host accept cannot record, it names the flag alone.
  test.each<[string, (repo: FixtureRepo) => NodeJS.ProcessEnv, string]>([
    ["GIT_DIR is set", (repo) => ({ GIT_DIR: join(repo.dir, ".git") }), "GIT_DIR is set, "],
    [
      "others can write the record's directory",
      (repo) => {
        mkdirSync(dirname(recordPath(repo)), { recursive: true });
        chmodSync(dirname(recordPath(repo)), 0o777);
        return {};
      },
      "other users can write ",
    ],
    [
      "a directory is at the record's place",
      (repo) => {
        mkdirSync(recordPath(repo), { recursive: true, mode: 0o700 });
        return {};
      },
      "/",
    ],
  ])("where no acceptance can be recorded, %s, run names the flag and not host accept", async (_name, set, why) => {
    const repo = newRepo();
    const variables = set(repo);
    const ran = await onHost(RUN, repo, variables);
    expectRefused(ran, repo, `${IMPOSSIBLE}${why}`);
    expect(ran.stderr).toContain("\nTo accept it for this run: add --accept-host-execution\n");
    expect(ran.stderr).not.toContain("host accept ");
    // And it fails there, for the same reason, and names the flag too.
    const accepted = await onHost(["host", "accept"], repo, variables);
    expect(accepted.code).toBe(EXIT_STOPPED);
    expect(accepted.stderr).toContain(`cannot record the acceptance: ${why}`);
    expect(accepted.stderr.endsWith(ONE_RUN)).toBe(true);
    expect((await onHost([...RUN, "--accept-host-execution"], repo, variables)).code).toBe(EXIT_OK);
  });
});
