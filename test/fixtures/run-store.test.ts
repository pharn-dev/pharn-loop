// Where a run's state lives, and the git facts the command line reads, in real repositories.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  type PathLike,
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
import { delimiter, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createStore, runsDir } from "../../src/driver/run-store.js";
import { createGit } from "../../src/git.js";
import { sealsDir } from "../../src/run-seal.js";
import { createFixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

// The calls as they are, so that one test can run a driver's write between the store's read of a state and of its seal,
// and another can see in what order a write makes its files and their names reach the disk.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    openSync: vi.fn(fs.openSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    renameSync: vi.fn(fs.renameSync),
  };
});

const git = createGit(isolatedGitEnv());

describe("the git common directory", () => {
  test("is the repository's .git, as an absolute path, also from a subdirectory", () => {
    const repo = createFixtureRepo({ "src/index.js": "export {};\n" });
    onTestFinished(repo.cleanup);
    expect(git.commonDir(join(repo.dir, "src"))).toBe(join(repo.dir, ".git"));
    expect(git.toplevel(join(repo.dir, "src"))).toBe(repo.dir);
  });

  test("is the main repository's .git inside a linked worktree, so every worktree shares the runs", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const worktree = join(realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-worktree-"))), "wt");
    onTestFinished(() => rmSync(join(worktree, ".."), { recursive: true, force: true }));
    repo.git("worktree", "add", "--quiet", "-b", "side", worktree);

    expect(git.toplevel(worktree)).toBe(worktree);
    expect(git.commonDir(worktree)).toBe(join(repo.dir, ".git"));
    expect(runsDir(git.commonDir(worktree))).toBe(join(repo.dir, ".git", "pharn-loop", "runs"));
  });

  test("is found with a git older than 2.31, which prints an option it does not know back", () => {
    const repo = createFixtureRepo({ "src/index.js": "export {};\n" });
    onTestFinished(repo.cleanup);
    // A git that answers as git 2.30 does: `--path-format=absolute` is printed as a line of its own.
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = mkdtempSync(join(tmpdir(), "pharn-loop-old-git-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const script = [
      "#!/bin/sh",
      'for arg in "$@"; do [ "$arg" = --path-format=absolute ] && echo --path-format=absolute; done',
      'for arg in "$@"; do shift; [ "$arg" = --path-format=absolute ] || set -- "$@" "$arg"; done',
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n");
    writeFileSync(join(bin, "git"), script);
    chmodSync(join(bin, "git"), 0o755);
    const env = isolatedGitEnv();
    const oldGit = createGit({ ...env, PATH: `${bin}${delimiter}${env.PATH ?? ""}` });
    expect(oldGit.commonDir(repo.dir)).toBe(join(repo.dir, ".git"));
    expect(oldGit.commonDir(join(repo.dir, "src"))).toBe(join(repo.dir, ".git"));
  });

  test("cannot be read outside a work tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-no-repo-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const outside = createGit({ ...isolatedGitEnv(), GIT_CEILING_DIRECTORIES: tmpdir() });
    expect(() => outside.toplevel(dir)).toThrow();
  });
});

describe("git facts", () => {
  test("a repository with a commit has a head, and a new one has none", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    expect(git.hasCommit(repo.dir)).toBe(true);
    expect(git.head(repo.dir)).toBe(repo.git("rev-parse", "HEAD").trim());

    // Deleting the branch's only ref leaves HEAD on an unborn branch, as in a repository just made with `git init`.
    const unborn = createFixtureRepo({});
    onTestFinished(unborn.cleanup);
    unborn.git("update-ref", "-d", "HEAD");
    expect(git.hasCommit(unborn.dir)).toBe(false);
  });

  test("a work tree is clean only when git status lists nothing", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    expect(git.isClean(repo.dir)).toBe(true);
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    expect(git.isClean(repo.dir)).toBe(false);
  });

  test("an untracked file makes the work tree unclean, even when the repository hides untracked files", () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    repo.git("config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo.dir, "new.txt"), "x\n");
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(git.isClean(repo.dir)).toBe(false);
  });

  test("the tree id follows the files in the work tree, untracked ones included, and leaves the index alone", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", ".gitignore": "ignored.txt\n" });
    onTestFinished(repo.cleanup);
    const clean = git.tree(repo.dir);
    expect(clean).toBe(repo.git("rev-parse", "HEAD^{tree}").trim());
    writeFileSync(join(repo.dir, "ignored.txt"), "x\n");
    expect(git.tree(repo.dir)).toBe(clean);

    writeFileSync(join(repo.dir, "new.txt"), "x\n");
    const untracked = git.tree(repo.dir);
    expect(untracked).not.toBe(clean);
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    const changed = git.tree(repo.dir);
    expect(changed).not.toBe(untracked);
    expect(git.tree(repo.dir)).toBe(changed);

    // The work tree's own index is untouched: nothing is staged.
    expect(repo.git("diff", "--cached", "--name-only")).toBe("");
    rmSync(join(repo.dir, "new.txt"));
    writeFileSync(join(repo.dir, "a.txt"), "a\n");
    expect(git.tree(repo.dir)).toBe(clean);
  });
});

describe("the tree id and what hides changes from git", () => {
  test("follows a file marked assume-unchanged or skip-worktree, and leaves the marks in the index", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", "b.txt": "b\n" });
    onTestFinished(repo.cleanup);
    const clean = git.tree(repo.dir);
    repo.git("update-index", "--assume-unchanged", "a.txt");
    repo.git("update-index", "--skip-worktree", "b.txt");
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    const one = git.tree(repo.dir);
    expect(one).not.toBe(clean);
    writeFileSync(join(repo.dir, "b.txt"), "changed\n");
    expect(git.tree(repo.dir)).not.toBe(one);
    expect(repo.git("ls-files", "-v")).toBe("h a.txt\nS b.txt\n");
  });

  test("in a sparse checkout, follows an edited file outside the sparse definition and keeps an absent one", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    onTestFinished(repo.cleanup);
    repo.git("sparse-checkout", "set", "--no-cone", "/a.txt");
    const sparse = git.tree(repo.dir);
    // The files left out of the checkout are kept as indexed, not taken for deleted.
    expect(sparse).toBe(repo.git("rev-parse", "HEAD^{tree}").trim());
    writeFileSync(join(repo.dir, "b.txt"), "changed\n");
    expect(git.tree(repo.dir)).not.toBe(sparse);
    expect(repo.git("show", `${git.tree(repo.dir)}:c.txt`)).toBe("c\n");
    // The work tree's own index is untouched: nothing is staged, and it holds the indexed contents.
    expect(repo.git("diff", "--cached", "--name-only")).toBe("");
    expect(repo.git("show", ":b.txt")).toBe("b\n");
  });

  test("follows an edit inside a checked-out submodule", () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const nested = join(repo.dir, "nested");
    mkdirSync(nested);
    const inner = (...args: string[]) => execFileSync("git", args, { cwd: nested, env: isolatedGitEnv() });
    inner("init", "--quiet");
    writeFileSync(join(nested, "n.txt"), "n\n");
    inner("add", "n.txt");
    // The global git configuration is not read, so the nested repository is given its own identity.
    inner(
      "-c",
      "user.name=pharn-loop fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "nested",
    );
    repo.git("add", "nested");
    repo.git("commit", "--quiet", "-m", "add nested");

    const clean = git.tree(repo.dir);
    expect(clean).toMatch(/^[0-9a-f]{40}\+[0-9a-f]{40}$/);
    expect(git.tree(repo.dir)).toBe(clean);
    writeFileSync(join(nested, "n.txt"), "changed\n");
    expect(git.tree(repo.dir)).not.toBe(clean);
    writeFileSync(join(nested, "n.txt"), "n\n");
    expect(git.tree(repo.dir)).toBe(clean);
  });

  test("in a sparse checkout, records where a submodule set to ignore = all outside the definition is", () => {
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    lib.git("commit", "--quiet", "--allow-empty", "--message", "the same files");
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "deps/lib");
    repo.git("config", "-f", ".gitmodules", "submodule.deps/lib.ignore", "all");
    repo.git("commit", "--quiet", "--all", "--message", "add the submodule deps/lib");
    repo.git("-C", "deps/lib", "checkout", "--quiet", "HEAD~1");
    repo.git("sparse-checkout", "set", "--no-cone", "/a.txt", "/.gitmodules");
    const tree = git.tree(repo.dir);
    expect(repo.git("rev-parse", `${tree.split("+")[0]}:deps/lib`)).toBe(
      repo.git("-C", "deps/lib", "rev-parse", "HEAD"),
    );
  });

  // From git 2.54, `git add --all` passes over a submodule whose `ignore` in .gitmodules is `all` (CORE-1278). The other
  // two hide a moved submodule from `git status` and `git diff`: none may hide it from the tree id.
  test.each([
    ["submodule.<name>.ignore in .gitmodules", [["-f", ".gitmodules", "submodule.lib.ignore", "all"]]],
    ["submodule.<name>.ignore in the repository's configuration", [["submodule.lib.ignore", "all"]]],
    ["diff.ignoreSubmodules in the repository's configuration", [["diff.ignoreSubmodules", "all"]]],
    [
      "all three",
      [
        ["-f", ".gitmodules", "submodule.lib.ignore", "all"],
        ["submodule.lib.ignore", "all"],
        ["diff.ignoreSubmodules", "all"],
      ],
    ],
  ])("records the commit a submodule with the same files moved to, whatever %s says", (_where, settings) => {
    const lib = createFixtureRepo({ "lib.txt": "lib\n" });
    onTestFinished(lib.cleanup);
    lib.git("commit", "--quiet", "--allow-empty", "--message", "the same files");
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
    const next = repo.git("-C", "lib", "rev-parse", "HEAD").trim();
    repo.git("-C", "lib", "checkout", "--quiet", "HEAD~1");
    const first = repo.git("-C", "lib", "rev-parse", "HEAD").trim();
    repo.git("add", "lib");
    for (const setting of settings) repo.git("config", ...setting);
    repo.git("add", ".gitmodules");
    repo.git("commit", "--quiet", "--message", "add the submodule lib");
    const recorded = (tree: string): string => repo.git("rev-parse", `${tree.split("+")[0]}:lib`).trim();
    const before = git.tree(repo.dir);
    expect(recorded(before)).toBe(first);

    repo.git("-C", "lib", "checkout", "--quiet", next);
    const after = git.tree(repo.dir);
    // The submodule's files, the part after the "+", are the same: only the commit the tree records tells the two apart.
    expect(after.split("+")[1]).toBe(before.split("+")[1]);
    expect(recorded(after)).toBe(next);
    // The work tree's own index is untouched.
    expect(repo.git("rev-parse", ":lib").trim()).toBe(first);

    // Back at its commit, with the index at the other one: the tree records where the submodule is, not what is staged.
    repo.git("-C", "lib", "checkout", "--quiet", first);
    repo.git("update-index", "--cacheinfo", `160000,${next},lib`);
    expect(git.tree(repo.dir)).toBe(before);
  });
});

describe("the store", () => {
  function store() {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const commonDir = join(repo.dir, ".git");
    const seals = sealsDir(repo.home, commonDir);
    return { repo, seals, store: createStore(commonDir, seals), dir: join(runsDir(commonDir), sampleState().id) };
  }

  test("creates a private run directory under the git directory and nothing in the work tree", () => {
    const { repo, store: runs, dir } = store();
    runs.create(sampleState());
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
    expect(runs.read(sampleState().id)).toEqual(sampleState());
    expect(repo.git("status", "--porcelain", "--untracked-files=all", "--ignored")).toBe("");
  });

  test("never creates the same run twice", () => {
    const { store: runs } = store();
    runs.create(sampleState());
    expect(() => runs.create(sampleState())).toThrow(/EEXIST/);
  });

  test("replaces the state in one rename and leaves no temporary file", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    runs.write(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }));
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(runs.read(sampleState().id).phase).toBe("build");
    expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
  });

  test("keeps the end of a step's output, readable by the user alone, and gives back as much of it as asked", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    const path = runs.writeOutput(id, 5, "first\nsecond\nthird\n");
    expect(path).toBe(join(dir, "output-5.txt"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(runs.outputTail(id, 5, 100)).toBe("first\nsecond\nthird\n");
    expect(runs.outputTail(id, 5, 8)).toBe("third\n");
    expect(runs.outputTail(id, 6, 100)).toBeNull();
    // A step run again after a resume replaces what it left.
    runs.writeOutput(id, 5, "again\n");
    expect(runs.outputTail(id, 5, 100)).toBe("again\n");
  });

  test("keeps a step's fix objects one per line, and gives back whole lines only, saying when some are left out", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    const path = runs.writeFixes(id, 6, ["{1}", "{22}", "{333}"]);
    expect(path).toBe(join(dir, "fixes-6.jsonl"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(runs.fixes(id, 6, 15)).toEqual({ text: "{1}\n{22}\n{333}\n", cut: false });
    expect(runs.fixes(id, 6, 14)).toEqual({ text: "{1}\n{22}\n", cut: true });
    expect(runs.fixes(id, 6, 9)).toEqual({ text: "{1}\n{22}\n", cut: true });
    expect(runs.fixes(id, 6, 8)).toEqual({ text: "{1}\n", cut: true });
    expect(runs.fixes(id, 6, 3)).toEqual({ text: "", cut: true });
    expect(runs.fixes(id, 7, 100)).toBeNull();
  });

  test("what a step left that cannot be read is an error, not nothing", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    mkdirSync(join(dir, "output-5.txt"));
    expect(() => runs.outputTail(sampleState().id, 5, 100)).toThrow(
      `${join(dir, "output-5.txt")} is not a regular file`,
    );
  });

  test("appends one log line per step and counts them", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    expect(runs.repairLog(id)).toBe(0);
    runs.appendLog(id, sampleStep());
    runs.appendLog(id, sampleStep({ seq: 2, command: "test", exitCode: 1 }));
    expect(runs.repairLog(id)).toBe(2);
    const lines = readFileSync(join(dir, "log.jsonl"), "utf8").split("\n");
    expect(lines.slice(0, 2).map((line) => JSON.parse(line))).toEqual([
      sampleStep(),
      sampleStep({ seq: 2, command: "test", exitCode: 1 }),
    ]);
    expect(lines[2]).toBe("");
    expect(statSync(join(dir, "log.jsonl")).mode & 0o777).toBe(0o600);
  });

  test("drops an incomplete last log line, so the next step is appended on a line of its own", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    runs.appendLog(id, sampleStep());
    appendFileSync(join(dir, "log.jsonl"), '{"seq":2,"kind":"ga');
    expect(runs.repairLog(id)).toBe(1);
    runs.appendLog(id, sampleStep({ seq: 2 }));
    const lines = readFileSync(join(dir, "log.jsonl"), "utf8").split("\n");
    expect(lines.slice(0, 2).map((line) => JSON.parse(line))).toEqual([sampleStep(), sampleStep({ seq: 2 })]);
  });

  test("counts a missing log as empty, and throws on a log it cannot read", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    expect(runs.repairLog(sampleState().id)).toBe(0);
    mkdirSync(join(dir, "log.jsonl"));
    expect(() => runs.repairLog(sampleState().id)).toThrow(`${join(dir, "log.jsonl")} is not a regular file`);
  });

  test("keeps the previous state, and no temporary file, when a new state cannot be written", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    // A BigInt cannot be written as JSON: the write fails after the temporary file is open.
    expect(() => runs.write(sampleState({ phase: "build", cap: 1n as never }))).toThrow(/BigInt/);
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(runs.read(sampleState().id)).toEqual(sampleState());
  });

  test("writes a step's files anew and appends the log to a file only: a link or a FIFO at their path is not followed", () => {
    // Under the git directory, a process an agent turn left running can put either there (CORE-1367).
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-link-target-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    const target = join(outside, "rc");
    writeFileSync(target, "kept\n");
    for (const name of ["prompt-2.txt", "output-2.txt", "fixes-2.jsonl", "log.jsonl"])
      symlinkSync(target, join(dir, name));
    expect(readFileSync(runs.writePrompt(id, 2, "the prompt\n"), "utf8")).toBe("the prompt\n");
    expect(readFileSync(runs.writeOutput(id, 2, "red\n"), "utf8")).toBe("red\n");
    expect(readFileSync(runs.writeFixes(id, 2, ["fix"]), "utf8")).toBe("fix\n");
    for (const name of ["prompt-2.txt", "output-2.txt", "fixes-2.jsonl"]) {
      expect(lstatSync(join(dir, name)).isFile()).toBe(true);
    }
    const log = join(dir, "log.jsonl");
    expect(() => runs.appendLog(id, sampleStep())).toThrow(`${log} is a symbolic link, not a file`);
    expect(readFileSync(target, "utf8")).toBe("kept\n");
    // A FIFO with nothing reading it would hold the driver's append until something does.
    rmSync(log);
    execFileSync("mkfifo", [log]);
    expect(() => runs.appendLog(id, sampleStep())).toThrow(`${log} is not a regular file`);
  });

  test("refuses a run's directory, or one above it, that is a symbolic link, and writes nothing through it", () => {
    // Under the git directory, a process an agent turn left running can put a link in place of either (CORE-1367).
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-linked-run-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    // The run's directory moved elsewhere, with its sealed state, and a link to it in its place.
    const away = join(outside, id);
    renameSync(dir, away);
    symlinkSync(away, dir);
    const linked = `${dir} is a symbolic link, not a directory of the run's`;
    expect(() => runs.read(id)).toThrow(linked);
    expect(() => runs.write(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }))).toThrow(
      linked,
    );
    expect(() => runs.appendLog(id, sampleStep())).toThrow(linked);
    expect(() => runs.repairLog(id)).toThrow(linked);
    expect(() => runs.writePrompt(id, 2, "the prompt\n")).toThrow(linked);
    expect(() => runs.writeOutput(id, 2, "red\n")).toThrow(linked);
    expect(() => runs.writeFixes(id, 2, ["fix"])).toThrow(linked);
    expect(() => runs.transcriptPath(id, 2)).toThrow(linked);
    expect(() => runs.reportPath(id, 2)).toThrow(linked);
    expect(() => runs.baseCoveragePath(id)).toThrow(linked);
    expect(() => runs.junitPath(id, 0)).toThrow(linked);
    expect(() => runs.remove(id)).toThrow(linked);
    expect(readdirSync(away)).toEqual(["state.json"]);
    // The runs' directory as a link, with the run's own directory back in it: refused the same way.
    rmSync(dir);
    renameSync(away, dir);
    const runsPath = dirname(dir);
    renameSync(runsPath, join(outside, "runs"));
    symlinkSync(join(outside, "runs"), runsPath);
    expect(() => runs.read(id)).toThrow(`${runsPath} is a symbolic link, not a directory of the run's`);
    expect(() => runs.writePrompt(id, 3, "the prompt\n")).toThrow(`${runsPath} is a symbolic link`);
    expect(readdirSync(join(outside, "runs", id))).toEqual(["state.json"]);
  });

  test("makes no run's directory through a link in place of the runs' directory", () => {
    const { repo, store: runs, dir } = store();
    const outside = mkdtempSync(join(tmpdir(), "pharn-loop-linked-runs-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    const runsPath = dirname(dir);
    mkdirSync(dirname(runsPath), { recursive: true });
    symlinkSync(outside, runsPath);
    expect(() => runs.create(sampleState())).toThrow(`${runsPath} is a symbolic link, not a directory of the run's`);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(sealsDir(repo.home, join(repo.dir, ".git")), `${sampleState().id}.json`))).toBe(false);
  });

  test("changes no seal for a state whose run's directory is gone", () => {
    const { seals, store: runs, dir } = store();
    runs.create(sampleState());
    const id = sampleState().id;
    const seal = readFileSync(join(seals, `${id}.json`), "utf8");
    rmSync(dir, { recursive: true });
    expect(() => runs.write(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }))).toThrow(
      `the run's directory ${dir} is not there`,
    );
    expect(readFileSync(join(seals, `${id}.json`), "utf8")).toBe(seal);
  });

  test("writes a prompt file, private to the user", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    const path = runs.writePrompt(sampleState().id, 2, "the task\n");
    expect(path).toBe(join(dir, "prompt-2.txt"));
    expect(readFileSync(path, "utf8")).toBe("the task\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("lists the runs oldest first and ignores anything that is not a run", () => {
    const { store: runs, repo } = store();
    expect(runs.list()).toEqual([]);
    const later = "20261211T103500999Z-ffffff";
    runs.create(sampleState({ id: later }));
    runs.create(sampleState());
    writeFileSync(join(runsDir(join(repo.dir, ".git")), "notes.txt"), "x\n");
    expect(runs.list()).toEqual([sampleState().id, later]);
  });

  test.each([[".."], ["../../hooks"], ["a/b"], [""]])("refuses %j as a run id before building a path", (id) => {
    const { store: runs } = store();
    expect(() => runs.read(id)).toThrow("not a run id");
    expect(() => runs.writePrompt(id, 1, "x")).toThrow("not a run id");
    expect(() => runs.create(sampleState({ id }))).toThrow("not a run id");
  });

  test("refuses a state file that is not valid, naming why", () => {
    const { store: runs, dir } = store();
    runs.create(sampleState());
    writeFileSync(join(dir, "state.json"), JSON.stringify({ ...sampleState(), phase: "review" }));
    expect(() => runs.read(sampleState().id)).toThrow("phase is not a known phase");
  });
});

describe("the seal of a run's state (CORE-1367)", () => {
  const id = sampleState().id;
  const digest = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

  function sealed() {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const commonDir = join(repo.dir, ".git");
    const seals = sealsDir(repo.home, commonDir);
    const runs = createStore(commonDir, seals);
    runs.create(sampleState());
    const statePath = join(runsDir(commonDir), id, "state.json");
    return { repo, commonDir, seals, runs, statePath, sealPath: join(seals, `${id}.json`) };
  }

  test("holds the digest of the state written last, in a private file in the account's home, outside the repository", () => {
    const { repo, seals, runs, statePath, sealPath } = sealed();
    expect(seals.startsWith(join(repo.home, ".local", "state", "pharn-loop", "seals"))).toBe(true);
    expect(statSync(seals).mode & 0o777).toBe(0o700);
    expect(statSync(sealPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(sealPath, "utf8"))).toEqual({
      version: 1,
      run: id,
      digests: [digest(readFileSync(statePath))],
    });
    runs.write(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }));
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([digest(readFileSync(statePath))]);
    // No temporary file is left beside it.
    expect(readdirSync(seals)).toEqual([`${id}.json`]);
    expect(runs.read(id).phase).toBe("build");
  });

  test("refuses a state with one byte changed, or rewritten with valid fields, and leaves it as it is", () => {
    const { runs, statePath } = sealed();
    const written = readFileSync(statePath, "utf8");
    writeFileSync(statePath, `${written} `);
    expect(() => runs.read(id)).toThrow(
      `the run's state is not the one pharn-loop last wrote: something else rewrote ${statePath}`,
    );
    const weakened = `${JSON.stringify({ ...sampleState(), gates: ["npm test || true"] }, null, 2)}\n`;
    writeFileSync(statePath, weakened);
    expect(() => runs.read(id)).toThrow("something else rewrote");
    expect(readFileSync(statePath, "utf8")).toBe(weakened);
  });

  test("refuses a state or a log that is a FIFO or a symbolic link, and does not wait on a FIFO", () => {
    const { runs, statePath } = sealed();
    const written = readFileSync(statePath);
    // Read as it is, a FIFO holds the reader until something writes to it: status, resume and clean would never end.
    rmSync(statePath);
    execFileSync("mkfifo", [statePath]);
    expect(() => runs.read(id)).toThrow(`${statePath} is not a regular file`);
    // A link that leads to the very bytes the seal holds is not the state pharn-loop wrote either.
    rmSync(statePath);
    const elsewhere = `${statePath}.elsewhere`;
    writeFileSync(elsewhere, written);
    symlinkSync(elsewhere, statePath);
    expect(() => runs.read(id)).toThrow(`${statePath} is a symbolic link, not a file`);
    const log = join(dirname(statePath), "log.jsonl");
    execFileSync("mkfifo", [log]);
    expect(() => runs.repairLog(id)).toThrow(`${log} is not a regular file`);
  });

  test("refuses a state whose seal is gone", () => {
    const { runs, sealPath } = sealed();
    rmSync(sealPath);
    expect(() => runs.read(id)).toThrow(
      `no seal at ${sealPath}: pharn-loop did not write this state, or its seal was removed`,
    );
  });

  test("refuses a seal that is not one it writes", () => {
    const { runs, statePath, sealPath } = sealed();
    const digests = [digest(readFileSync(statePath))];
    for (const seal of [
      "{",
      JSON.stringify({ version: 2, run: id, digests }),
      JSON.stringify({ version: 1, run: "20261211T103500999Z-ffffff", digests }),
      JSON.stringify({ version: 1, run: id, digests: [] }),
      JSON.stringify({ version: 1, run: id, digests: [...digests, ...digests, ...digests] }),
      JSON.stringify({ version: 1, run: id, digests: ["not a digest"] }),
    ]) {
      writeFileSync(sealPath, seal);
      expect(() => runs.read(id)).toThrow(`the run's seal at ${sealPath} is not one pharn-loop writes`);
    }
  });

  test("refuses another run's sealed state copied into this run's place, with its seal or without", () => {
    const { commonDir, seals, runs, statePath, sealPath } = sealed();
    const other = "20261211T103500999Z-ffffff";
    runs.create(sampleState({ id: other }));
    const otherState = join(runsDir(commonDir), other, "state.json");
    copyFileSync(otherState, statePath);
    expect(() => runs.read(id)).toThrow(`the state at ${statePath} is that of run ${other}`);
    copyFileSync(join(seals, `${other}.json`), sealPath);
    expect(() => runs.read(id)).toThrow(`the state at ${statePath} is that of run ${other}`);
  });

  test("reads the state a seal holds beside the next one, as a write killed between its steps leaves it", () => {
    const { runs, statePath, sealPath } = sealed();
    const before = digest(readFileSync(statePath));
    const next = `${JSON.stringify(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }), null, 2)}\n`;
    // Killed after the seal took the new digest beside the old, before the state was replaced: the old state reads.
    writeFileSync(sealPath, JSON.stringify({ version: 1, run: id, digests: [before, digest(next)] }));
    expect(runs.read(id)).toEqual(sampleState());
    // Killed after the state was replaced, before the seal kept the new digest alone: the new state reads.
    writeFileSync(statePath, next);
    expect(runs.read(id).phase).toBe("build");
    // The next write leaves one digest, its own: the state before it no longer reads.
    runs.write(sampleState({ phase: "gate", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }));
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([digest(readFileSync(statePath))]);
    writeFileSync(statePath, next);
    expect(() => runs.read(id)).toThrow("something else rewrote");
  });

  test("reads the state again when a driver replaced it between its read of the state and of the seal, as status can", () => {
    const { commonDir, seals, runs, statePath } = sealed();
    const next = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] });
    const driver = createStore(commonDir, seals);
    // The reader takes the state's bytes; the driver, which holds the run's lock, then writes the next state whole: the
    // seal holds the new digest alone by the time the reader reads it.
    vi.mocked(readFileSync).mockImplementationOnce(((...args: Parameters<typeof readFileSync>) => {
      const bytes = readFileSync(...args);
      driver.write(next);
      return bytes;
    }) as typeof readFileSync);
    expect(runs.read(id)).toEqual(next);
    // The same pair when nothing changes the state meanwhile: rewritten by something else.
    writeFileSync(statePath, `${JSON.stringify(sampleState(), null, 2)}\n`);
    expect(() => runs.read(id)).toThrow("something else rewrote");
  });

  test("a write makes each rename reach the disk before the next step, so a crash leaves a state the seal on disk holds", () => {
    const { commonDir, seals, runs } = sealed();
    const runDir = join(runsDir(commonDir), id);
    const opened = vi.mocked(openSync);
    const synced = vi.mocked(fsyncSync);
    const renamed = vi.mocked(renameSync);
    for (const mock of [opened, synced, renamed]) mock.mockClear();
    runs.write(sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] }));
    // Each file a descriptor was opened on, by the order of the calls: a descriptor's number is used again once closed.
    const name = (path: string): string =>
      path === seals ? "seal dir" : path === runDir ? "run dir" : path.endsWith(".tmp") ? "temp" : path;
    const events = [
      ...opened.mock.calls.map((call, index) => ({
        order: opened.mock.invocationCallOrder[index] ?? 0,
        open: { fd: opened.mock.results[index]?.value as number, path: String(call[0]) },
      })),
      ...synced.mock.calls.map((call, index) => ({
        order: synced.mock.invocationCallOrder[index] ?? 0,
        sync: call[0],
      })),
      ...renamed.mock.calls.map((call, index) => ({
        order: renamed.mock.invocationCallOrder[index] ?? 0,
        rename: String(call[1]),
      })),
    ].sort((a, b) => a.order - b.order);
    const files = new Map<number, string>();
    const steps: string[] = [];
    for (const event of events) {
      if ("open" in event) files.set(event.open.fd, name(event.open.path));
      else if ("sync" in event) steps.push(`sync ${files.get(event.sync)}`);
      else steps.push(`rename to ${event.rename === join(runDir, "state.json") ? "state" : "seal"}`);
    }
    expect(steps).toEqual([
      // The seal takes both digests, and its name reaches the disk before the state is replaced.
      "sync temp",
      "rename to seal",
      "sync seal dir",
      // The state, whose name reaches the disk before the seal narrows to its digest.
      "sync temp",
      "rename to state",
      "sync run dir",
      // The seal of the new digest alone: its bytes reach the disk, its name may not, which leaves both digests.
      "sync temp",
      "rename to seal",
    ]);
  });

  test("syncs each directory it makes for the seal and the state, and the one above, before the state's rename", () => {
    // A seal synced into a directory whose own name never reached the disk is gone after a crash, the state not.
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const commonDir = join(repo.dir, ".git");
    const seals = join(repo.home, "a", "b", "seals");
    const runs = createStore(commonDir, seals);
    const opened = vi.mocked(openSync);
    const synced = vi.mocked(fsyncSync);
    const renamed = vi.mocked(renameSync);
    for (const mock of [opened, synced, renamed]) mock.mockClear();
    runs.create(sampleState());
    const stateFile = join(runsDir(commonDir), id, "state.json");
    const events = [
      ...opened.mock.calls.map((call, index) => ({
        order: opened.mock.invocationCallOrder[index] ?? 0,
        open: { fd: opened.mock.results[index]?.value as number, path: String(call[0]) },
      })),
      ...synced.mock.calls.map((call, index) => ({
        order: synced.mock.invocationCallOrder[index] ?? 0,
        sync: call[0],
      })),
      ...renamed.mock.calls.map((call, index) => ({
        order: renamed.mock.invocationCallOrder[index] ?? 0,
        rename: String(call[1]),
      })),
    ].sort((a, b) => a.order - b.order);
    const files = new Map<number, string>();
    const before: string[] = [];
    for (const event of events) {
      if ("rename" in event && event.rename === stateFile) break;
      if ("open" in event) files.set(event.open.fd, event.open.path);
      else if ("sync" in event) before.push(files.get(event.sync) ?? "");
    }
    for (const dir of [
      repo.home,
      join(repo.home, "a"),
      join(repo.home, "a", "b"),
      seals,
      commonDir,
      join(commonDir, "pharn-loop"),
      runsDir(commonDir),
    ]) {
      expect(before, dir).toContain(dir);
    }
  });

  /**
   * Makes the opening of a new temporary file in `dir` fail with EACCES, as in a directory that takes no new file,
   * whoever runs the test: root writes in a directory that chmod made read-only. Returns what lets it take them again.
   */
  function refuseNewFiles(dir: string): () => void {
    const opened = vi.mocked(openSync);
    const real = opened.getMockImplementation() as typeof openSync;
    opened.mockImplementation(((path: PathLike, ...rest: unknown[]) => {
      if (dirname(String(path)) === dir && String(path).endsWith(".tmp")) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: "EACCES" });
      }
      return (real as (path: PathLike, ...rest: unknown[]) => number)(path, ...rest);
    }) as typeof openSync);
    const allow = () => {
      opened.mockImplementation(real);
    };
    onTestFinished(allow);
    return allow;
  }

  test("a write killed before it replaced the state leaves the state before it readable", () => {
    const { runs, statePath, sealPath } = sealed();
    const before = digest(readFileSync(statePath));
    const next = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] });
    const nextDigest = digest(`${JSON.stringify(next, null, 2)}\n`);
    const runDir = dirname(statePath);
    // The run's directory takes no new file, so the write stops after the seal took the new digest.
    const allow = refuseNewFiles(runDir);
    expect(() => runs.write(next)).toThrow(/EACCES/);
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([before, nextDigest]);
    expect(runs.read(id)).toEqual(sampleState());
    allow();
    runs.write(next);
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([nextDigest]);
  });

  test("a new process vouches for the state there only when the seal does", () => {
    const { commonDir, seals, runs, statePath, sealPath } = sealed();
    const before = digest(readFileSync(statePath));
    const next = sampleState({ phase: "build", iteration: 1, gateTimeoutsMs: [120_000, 120_000] });
    const nextDigest = digest(`${JSON.stringify(next, null, 2)}\n`);
    const runDir = dirname(statePath);
    let allow = refuseNewFiles(runDir);
    expect(() => runs.write(next)).toThrow(/EACCES/);
    // Another process, which wrote nothing yet, finds the seal of a write killed partway, and a state something else
    // wrote there: the seal does not vouch for it, and takes the new digest alone.
    allow();
    const forged = `${JSON.stringify({ ...sampleState(), gates: ["npm test || true"] }, null, 2)}\n`;
    writeFileSync(statePath, forged);
    allow = refuseNewFiles(runDir);
    const other = createStore(commonDir, seals);
    expect(() => other.write(next)).toThrow(/EACCES/);
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([nextDigest]);
    expect(() => other.read(id)).toThrow("something else rewrote");
    // With the state the seal vouched for there, it keeps that state's digest beside the new one.
    allow();
    writeFileSync(sealPath, JSON.stringify({ version: 1, run: id, digests: [before, nextDigest] }));
    writeFileSync(statePath, `${JSON.stringify(sampleState(), null, 2)}\n`);
    refuseNewFiles(runDir);
    const third = createStore(commonDir, seals);
    const later = sampleState({ phase: "gate", iteration: 1, gateTimeoutsMs: [120_000, 120_000] });
    expect(() => third.write(later)).toThrow(/EACCES/);
    expect(JSON.parse(readFileSync(sealPath, "utf8")).digests).toEqual([
      before,
      digest(`${JSON.stringify(later, null, 2)}\n`),
    ]);
  });

  test("removing the run removes its seal", () => {
    const { runs, seals } = sealed();
    runs.remove(id);
    expect(existsSync(join(seals, `${id}.json`))).toBe(false);
    expect(() => runs.read(id)).toThrow(/ENOENT/);
  });
});
