// The gits that may start a filter a run recorded, or that read a `.gitattributes` or a `.gitignore` of the run's work tree,
// outside the commit of a turn (CORE-1606): each has a limit, and a process group of its own that ends with it. What a signal
// to the driver ends is in test/driver/resume.test.ts. A filter here ends by itself after 10 seconds, and so does a wait for a
// FIFO (plantFifo): a git with no limit fails its test and holds nobody.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { createGit, SUPERVISOR } from "../../src/git.js";
import { closeMark, endLeftOf, newMark } from "../../src/left-running.js";
import { installFakeCrypt, lfsThatRuns, setGlobally } from "../support/fake-filters.js";
import { plantFifo } from "../support/fifo.js";
import { createFixtureRepo } from "../support/fixture-repo.js";
import { waitFor } from "../support/wait.js";

const LIMIT_MS = 1_500;
const BRANCH = "pharn-loop/t-ab12cd";

/** A run's worktree with a file under git-crypt, and a driver's git with a short limit. */
function encrypted() {
  const repo = createFixtureRepo({ ".gitattributes": "secret.txt filter=git-crypt\n" });
  onTestFinished(repo.cleanup);
  installFakeCrypt(repo, { "secret.txt": "secret\n" });
  const path = join(repo.stateHome, "worktrees/20261214T093012123Z-ab12cd");
  const base = repo.git("rev-parse", "HEAD").trim();
  const start = (limits: { filtersLimitMs?: number } = {}) =>
    createGit(repo.env, { fetches: true, ...limits }).addWorktree(repo.dir, path, BRANCH, base);
  const pids = join(repo.stateHome, "pids");
  /**
   * From now on each git-crypt for which `when`, a shell test, holds writes its id and that of a process it starts to `pids`,
   * and waits for that one.
   */
  const hangs = (when = "true"): void => {
    const program = join(dirname(repo.dir), "bin/git-crypt");
    const real = readFileSync(program, "utf8").replace("#!/bin/sh\n", "");
    const script = `if ${when}; then sleep 10 & echo $$ $! >> '${pids}'; wait; exit; fi\n${real}`;
    writeFileSync(program, `#!/bin/sh\n${script}`, { mode: 0o755 });
  };
  return { repo, path, base, start, git: createGit(repo.env, { filtersLimitMs: LIMIT_MS }), hangs, pids };
}
type Encrypted = ReturnType<typeof encrypted> & { conversions: ReturnType<ReturnType<typeof encrypted>["start"]> };

/** The same, once `run` has made the worktree. */
function started(): Encrypted {
  const made = encrypted();
  return { ...made, conversions: made.start() };
}

/** Waits until none of the processes that wrote their ids to `file`, one at least, runs. */
async function allGone(file: string): Promise<void> {
  const ids = readFileSync(file, "utf8").trim().split(/\s+/).map(Number);
  await waitFor(() => !ids.some((pid) => isAlive(pid)), "the filter and what it started to be gone", 1_000);
}

/** The checkout of a round. */
const round = ({ git, repo, path, base, conversions }: Encrypted): unknown =>
  git.checkOutAlone(repo.dir, path, { keep: [], before: base, setAside: false, conversions });

describe("a filter the run recorded that does not end is ended at the limit, with what it started", () => {
  test.each<[string, string, (run: Encrypted) => unknown]>([
    [
      "the tree of the work tree",
      "the read of the work tree",
      ({ git, path, conversions }) => git.tree(path, conversions),
    ],
    [
      "what a cut checkout left",
      "the read of the work tree",
      ({ git, path, base, conversions }) => git.holdsOnly(path, base, conversions),
    ],
    ["a round's checkout", "the checkout of the commit", round],
  ])("in %s", async (_, what, reads) => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    run.hangs();
    expect(() => reads(run)).toThrow(`${what} was killed at its limit of 1.5s, in git `);
    await allGone(run.pids);
  });

  // bash, which `/bin/sh` is on macOS, reads its options there: with job control git would lead another group.
  test("also where an exported SHELLOPTS turns job control on", async () => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    run.hangs();
    const git = createGit({ ...run.repo.env, SHELLOPTS: "monitor" }, { filtersLimitMs: LIMIT_MS });
    expect(() => git.tree(run.path, run.conversions)).toThrow(
      "the read of the work tree was killed at its limit of 1.5s",
    );
    await allGone(run.pids);
  });

  test("where the driver writes again what the checkout wrote of a file the run changed", async () => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    await run.git.commitAll(run.path, "turn", run.conversions);
    run.hangs('[ "$1" = smudge ] && case "$GIT_DIR" in */pharn-loop-checkout-*) ;; *) false;; esac');
    expect(() => round(run)).toThrow("the read of what the checkout wrote was killed at its limit of 1.5s");
    await allGone(run.pids);
  });

  test("in the comparison of a new worktree with the base, which then goes with its branch", async () => {
    const run = encrypted();
    run.hangs('[ "$1" = clean ]');
    expect(() => run.start({ filtersLimitMs: LIMIT_MS })).toThrow(
      "the comparison of the checkout with the base was killed at its limit of 1.5s",
    );
    await allGone(run.pids);
    expect(existsSync(run.path)).toBe(false);
    expect(run.repo.git("branch", "--list", BRANCH)).toBe("");
  });

  test("in the checkout of a submodule the run moved", async () => {
    const lib = createFixtureRepo({ ".gitattributes": "*.bin filter=lfs\n", "a.txt": "a\n" });
    onTestFinished(lib.cleanup);
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const [pids, flag] = [join(repo.stateHome, "pids"), join(repo.stateHome, "flag")];
    const smudge = `[ -e '${flag}' ] && { sleep 10 & echo $$ $! >> '${pids}'; wait; }; cat`;
    setGlobally(repo, { ...lfsThatRuns(repo, smudge), "protocol.file.allow": "always" });
    repo.git("submodule", "add", "--quiet", `file://${lib.dir}`, "lib");
    repo.git("commit", "--quiet", "--message", "lib");
    const path = join(repo.stateHome, "worktrees/20261214T093012123Z-ab12cd");
    const base = repo.git("rev-parse", "HEAD").trim();
    const conversions = createGit(repo.env, { fetches: true }).addWorktree(repo.dir, path, BRANCH, base);
    repo.git("-C", path, "submodule", "update", "--quiet", "--init");
    const inLib = ["-C", join(path, "lib"), "-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    writeFileSync(join(path, "lib/x.bin"), "x\n");
    repo.git(...inLib, "add", "x.bin");
    repo.git(...inLib, "commit", "--quiet", "--message", "x");
    const git = createGit(repo.env, { filtersLimitMs: LIMIT_MS });
    await git.commitAll(path, "turn", conversions);
    writeFileSync(flag, "");
    const request = { keep: [], before: base, setAside: false, conversions };
    expect(() => git.checkOutAlone(repo.dir, path, request)).toThrow(
      "the checkout of a submodule was killed at its limit of 1.5s",
    );
    await allGone(pids);
  });
});

describe("a FIFO in the place of a file that git reads its rules from holds no read past the limit", () => {
  const WORK_TREE = "the read of the work tree";
  test.each<[string, string, string, (run: Encrypted) => unknown]>([
    [".gitattributes", "the tree", WORK_TREE, ({ git, path, conversions }) => git.tree(path, conversions)],
    [".gitignore", "the tree", WORK_TREE, ({ git, path, conversions }) => git.tree(path, conversions)],
    [
      ".gitignore",
      "the tree where core.ignoreCase is off (CORE-1601)",
      WORK_TREE,
      ({ repo, git, path, conversions }) => {
        repo.git("config", "core.ignoreCase", "false");
        return git.tree(path, conversions);
      },
    ],
    [
      ".gitignore",
      "the files before a turn",
      "the look at the work tree before a turn",
      ({ git, path }) => git.unlisted(path),
    ],
    [".gitignore", "the files", "the list of the work tree's files", ({ git, path }) => git.files(path)],
    [
      ".gitignore",
      "the ignored files",
      "the list of the files git ignores",
      ({ git, path }) => git.ignoredPaths(path, [":(glob)**/*.txt"]),
    ],
  ])("a %s, in the read of %s", async (name, _, what, reads) => {
    const run = started();
    mkdirSync(join(run.path, "sub"));
    writeFileSync(join(run.path, "sub/a.txt"), "a\n");
    plantFifo(join(run.path, "sub", name));
    await expect((async () => reads(run))()).rejects.toThrow(`${what} was killed at its limit of 1.5s, in git `);
  });

  test.each([".gitignore", "sub/.gitattributes"])(
    "a %s, in the commit of a turn, whose own limit it is",
    async (name) => {
      const { repo, git, path, conversions } = started();
      mkdirSync(join(path, "sub"));
      writeFileSync(join(path, "sub/a.txt"), "a\n");
      // Past the second of the checkout git takes its files by their stats, and none but the one read of the attributes waits.
      await sleep(1_100);
      repo.git("-C", path, "update-index", "-q", "--really-refresh");
      plantFifo(join(path, name));
      const from = performance.now();
      await expect(git.commitAll(path, "turn", conversions, undefined, LIMIT_MS)).rejects.toThrow(
        "the commit was killed at its limit of 1.5s",
      );
      // Not once the FIFO had let git go.
      expect(performance.now() - from).toBeLessThan(9_000);
    },
  );
});

describe("such a git that ends", () => {
  /** Has git-crypt run `script` first. */
  const first = ({ repo }: Encrypted, script: string): void => {
    const program = join(dirname(repo.dir), "bin/git-crypt");
    writeFileSync(
      program,
      readFileSync(program, "utf8").replace("\n", () => `\n${script}\n`),
      { mode: 0o755 },
    );
  };

  /** A driver's git that a slow machine does not end, and that a test does not wait for long when something holds it. */
  const patient = ({ repo }: Encrypted) => createGit(repo.env, { filtersLimitMs: 10_000 });

  // bash, which `/bin/sh` is on macOS, takes these from its environment: `errexit` as a Makefile sets it, TMOUT as a login
  // profile does, and a function in place of its own command. In a filter that takes longer than that TMOUT.
  test.each<[string, NodeJS.ProcessEnv]>([
    ["", {}],
    [", where SHELLOPTS=errexit is exported too", { SHELLOPTS: "errexit" }],
    [", where TMOUT=1 is exported too", { TMOUT: "1" }],
    [
      ", where a function named wait is exported too",
      { "BASH_FUNC_wait%%": "() { :; }", "BASH_FUNC_wait()": "() { :; }" },
    ],
  ])("gives what it gave, and one that fails what git said%s", (_, more) => {
    const run = started();
    const { path, conversions } = run;
    const git = createGit({ ...run.repo.env, ...more }, { filtersLimitMs: 4_000 });
    expect(git.tree(path, conversions)).toBe(git.treeId(path, "HEAD"));
    writeFileSync(join(path, "secret.txt"), "changed\n");
    first(run, `${"TMOUT" in more ? "sleep 1.3; " : ""}echo no key >&2; exit 3`);
    let failed: unknown;
    try {
      git.tree(path, conversions);
    } catch (error) {
      failed = error;
    }
    expect(failed).toMatchObject({
      message: expect.stringMatching(/^git add --all failed: no key\n/),
      cause: "secret.txt: clean filter 'git-crypt' failed",
    });
  });

  // spawnSync takes `detached` though node documents it for spawn alone. In the driver's own group nothing would be ended.
  // The one it leaves has git's standard error, on which the driver would wait.
  test("ran in a process group of its own, and what a filter left in it is ended", async () => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    const groups = join(run.repo.stateHome, "groups");
    first(run, `ps -o pgid= -p $$ -p ${process.pid} >> '${groups}'; sleep 60 > /dev/null & echo $! >> '${run.pids}'`);
    patient(run).tree(run.path, run.conversions);
    const [one, other] = readFileSync(groups, "utf8").trim().split(/\s+/);
    expect(one).not.toBe(other);
    await allGone(run.pids);
  });

  test("fails when a filter ends its whole process group, and holds no driver up to the limit", () => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    first(run, "kill 0");
    expect(() => patient(run).tree(run.path, run.conversions)).toThrow(/^git add --all failed: /);
  });

  // Between the end of git and the exit code, nothing stands beside the shell, and a driver that is gone takes no code.
  test("leaves nothing in its process group when the driver goes just as it ends", async () => {
    const { repo, pids } = encrypted();
    const driver =
      "use POSIX; use Socket; $^F = 9; socketpair(my $own, my $shells, AF_UNIX, SOCK_STREAM, PF_UNSPEC) or die; " +
      'if (!fork) { setsid; close $own; dup2(fileno($shells), 4); exec "/bin/sh", "-c", $ARGV[0], "sh", @ARGV[1 .. $#ARGV] } ' +
      "close $shells; sleep 10";
    // It holds what stands beside it, so that this one cannot be the first to see that the driver has gone.
    const ends =
      `sleep 60 > /dev/null 2>&1 & echo $! >> '${pids}'; ` +
      'until beside=$(ps -axo pid=,ppid= | awk "\\$2 == $PPID && \\$1 != $$ { print \\$1 }") && [ -n "$beside" ]; do :; done; ' +
      "kill -STOP $beside; kill -KILL $(ps -o ppid= -p $PPID)";
    const call = ["-e", driver, SUPERVISOR, "/bin/sh", "-c", ends];
    expect(spawnSync("perl", call, { env: repo.env, stdio: "ignore", timeout: 20_000 }).signal).toBe("SIGKILL");
    onTestFinished(() => void spawnSync("kill", ["-9", readFileSync(pids, "utf8").trim()]));
    await allGone(pids);
  });

  test("starts with the mark its git has, by which what a filter leaves in another session is ended", async () => {
    const run = started();
    writeFileSync(join(run.path, "secret.txt"), "changed\n");
    const leaves =
      `use POSIX; exit if fork; setsid; open my $f, ">", "${run.pids}.new"; print $f $$; close $f; ` +
      `rename "${run.pids}.new", "${run.pids}"; ` +
      'open STDIN, "<", "/dev/null"; open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec "sleep", "60"';
    first(run, `[ -e '${run.pids}' ] || perl -e '${leaves}'; until [ -e '${run.pids}' ]; do sleep 0.02; done`);
    const mark = await newMark();
    onTestFinished(() => closeMark(mark));
    createGit(run.repo.env, { mark, filtersLimitMs: 20_000 }).tree(run.path, run.conversions);
    const pid = Number(readFileSync(run.pids, "utf8"));
    onTestFinished(() => {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(isAlive(pid)).toBe(true);
    let said = "";
    const left = await endLeftOf(mark, "git", (text) => {
      said += text;
    });
    expect(left).toBeNull();
    expect(said).toMatch(new RegExp(`^pharn-loop: ended what git left running: ${pid} \\(`));
    await allGone(run.pids);
  });
});
