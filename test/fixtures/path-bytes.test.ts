// CORE-1270: a path that is not UTF-8, such as `café.txt` written in Latin-1, is given back to git and to the file system
// as git gave its bytes. macOS's APFS refuses such a name (EILSEQ), so a row that needs the file on disk names the
// platform whose file system takes it, Linux, and is skipped elsewhere with `runIf`, so the skip shows in the test
// report. The others hold the path in the index only, and run everywhere.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { ignoredChanges, ignoredGateFiles } from "../../src/gate/watch.js";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const RUN = "20261217T120000000Z-c01270";
const BRANCH = "pharn-loop/latin1-c01270";

/** `name` in Latin-1: its é is the byte 0xE9, which is not UTF-8. */
const latin1 = (name: string): Buffer => Buffer.from(name, "latin1");

/** `dir`, then `name`'s bytes: a path the file system gets as it is. */
const under = (dir: string, name: Buffer): Buffer => Buffer.concat([Buffer.from(`${dir}/`), name]);

/** Runs git in `cwd` with `input` on its standard input and returns its standard output, both as bytes. */
function gitBytes(repo: FixtureRepo, cwd: string, args: string[], input?: Buffer): Buffer {
  return execFileSync("git", args, { cwd, env: repo.env, input, stdio: ["pipe", "pipe", "pipe"] });
}

/** `names`, each followed by a NUL: what `-z --stdin` reads. */
const z = (...names: Buffer[]): Buffer => Buffer.concat(names.flatMap((name) => [name, Buffer.of(0)]));

/** Puts `name` in the index of the work tree at `cwd` with `content`: no file is written, so any name will do. */
function addToIndex(repo: FixtureRepo, cwd: string, name: Buffer, content: string): void {
  const blob = gitBytes(repo, cwd, ["hash-object", "-w", "--stdin"], Buffer.from(content)).toString().trim();
  const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t`), name, Buffer.from("\n")]);
  gitBytes(repo, cwd, ["update-index", "--add", "--index-info"], entry);
}

/** Marks `names` in the index of `cwd` with `mark`, `--assume-unchanged` or `--skip-worktree`, one call per mark. */
function mark(repo: FixtureRepo, cwd: string, option: string, ...names: Buffer[]): void {
  gitBytes(repo, cwd, ["update-index", "-z", option, "--stdin"], z(...names));
}

/** The files `treeish` holds, by their path's Latin-1 reading (one character per byte), with their contents. */
function files(repo: FixtureRepo, treeish: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of gitBytes(repo, repo.dir, ["ls-tree", "-r", "-z", treeish]).toString("latin1").split("\0")) {
    if (entry === "") continue;
    const [info = "", path = ""] = entry.split("\t");
    out[path] = repo.git("cat-file", "blob", info.split(" ")[2] ?? "");
  }
  return out;
}

/** The tag `git ls-files -v` gives each path of the index of `cwd`, by the path's Latin-1 reading. */
function tags(repo: FixtureRepo, cwd: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of gitBytes(repo, cwd, ["ls-files", "-v", "-z"]).toString("latin1").split("\0")) {
    if (entry !== "") out[entry.slice(2)] = entry.slice(0, 1);
  }
  return out;
}

/** A fixture repository with a run's worktree at its base. */
function withWorktree(base: Readonly<Record<string, string>> = { "a.txt": "a\n" }) {
  const repo = createFixtureRepo(base);
  onTestFinished(repo.cleanup);
  const git = createGit(repo.env);
  const path = join(repo.stateHome, "worktrees", RUN);
  git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
  return { repo, git, path };
}

describe("a path that is not UTF-8, held in the index only, on every file system", () => {
  test("marked assume-unchanged, skip-worktree or both, is staged and committed as the same marks on an ASCII name are", async () => {
    const { repo, git, path } = withWorktree();
    for (const name of ["assumed", "skipped", "both"]) {
      addToIndex(repo, path, latin1(`${name}-café.txt`), `${name} latin-1\n`);
      addToIndex(repo, path, latin1(`${name}-cafe.txt`), `${name} ascii\n`);
    }
    const names = (prefix: string) => [latin1(`${prefix}-café.txt`), latin1(`${prefix}-cafe.txt`)];
    // git applies one mark option per call.
    mark(repo, path, "--assume-unchanged", ...names("assumed"), ...names("both"));
    mark(repo, path, "--skip-worktree", ...names("skipped"), ...names("both"));
    expect(tags(repo, path)).toMatchObject({ "both-café.txt": "s", "assumed-café.txt": "h", "skipped-café.txt": "S" });

    const before = git.tree(path);
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");

    // No file is on disk. The assume-unchanged mark is cleared, so the absent file is staged as removed; a skip-worktree
    // file that is absent is outside a sparse checkout and stays as indexed, with its mark. The Latin-1 names and the
    // ASCII ones end the same.
    expect(files(repo, BRANCH)).toEqual({
      "a.txt": "a\n",
      "both-café.txt": "both latin-1\n",
      "both-cafe.txt": "both ascii\n",
      "skipped-café.txt": "skipped latin-1\n",
      "skipped-cafe.txt": "skipped ascii\n",
    });
    expect(tags(repo, path)).toEqual({
      "a.txt": "H",
      "both-café.txt": "S",
      "both-cafe.txt": "S",
      "skipped-café.txt": "S",
      "skipped-cafe.txt": "S",
    });
    expect(before).toBe(repo.git("rev-parse", `${BRANCH}^{tree}`).trim());
    expect(git.isClean(path)).toBe(true);
  });

  test("marked skip-worktree, is not taken for the file named with U+FFFD in place of its byte", async () => {
    const { repo, git, path } = withWorktree();
    addToIndex(repo, path, latin1("café.txt"), "latin-1\n");
    mark(repo, path, "--skip-worktree", latin1("café.txt"));
    // The name the path had once decoded: a file of that name is another file, and is committed as one.
    writeFileSync(join(path, "caf�.txt"), "replacement character\n");

    const before = git.tree(path);
    await git.commitAll(path, "pharn-loop: iteration 1 (build)");

    expect(files(repo, BRANCH)).toEqual({
      "a.txt": "a\n",
      "café.txt": "latin-1\n",
      [Buffer.from("caf�.txt").toString("latin1")]: "replacement character\n",
    });
    expect(tags(repo, path)["café.txt"]).toBe("S");
    expect(before).toBe(repo.git("rev-parse", `${BRANCH}^{tree}`).trim());
  });

  test("a submodule recorded there: gitlinks and changedPaths give its text", () => {
    const { repo, git, path } = withWorktree();
    const base = git.head(path);
    const entry = Buffer.concat([Buffer.from(`160000 ${base}\t`), latin1("sub-café"), Buffer.from("\n")]);
    gitBytes(repo, path, ["update-index", "--add", "--index-info"], entry);
    repo.git("-C", path, "commit", "--quiet", "-m", "a submodule at a Latin-1 path");

    // The byte 0xE9 is the lone surrogate U+DCE9: the text names this path and no other, and JSON shows it escaped.
    expect(git.gitlinks(path, "HEAD")).toEqual([{ path: "sub-caf\udce9", commit: base }]);
    expect(git.changedPaths(path, base, "HEAD", [":(top)"])).toEqual(["sub-caf\udce9"]);
  });
});

/** A case that needs the file on disk, and the one platform whose file system takes its name. */
interface OnDisk {
  name: string;
  platform: NodeJS.Platform;
  check: () => void | Promise<void>;
}

/** True when a row runs on this platform: the one it names. */
function runsHere(row: { platform: NodeJS.Platform }): boolean {
  return row.platform === process.platform;
}

const ON_DISK: OnDisk[] = [
  {
    name: "files marked assume-unchanged, skip-worktree or both and edited are staged and committed with their edits",
    platform: "linux",
    check: async () => {
      const repo = createFixtureRepo({ "a.txt": "a\n" });
      onTestFinished(repo.cleanup);
      for (const name of ["assumed", "skipped", "both"])
        writeFileSync(under(repo.dir, latin1(`${name}-café.txt`)), "v1\n");
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "-m", "latin-1 names");
      const git = createGit(repo.env);
      const path = join(repo.stateHome, "worktrees", RUN);
      git.addWorktree(repo.dir, path, BRANCH, git.head(repo.dir));
      const names = (prefix: string) => latin1(`${prefix}-café.txt`);
      mark(repo, path, "--assume-unchanged", names("assumed"), names("both"));
      mark(repo, path, "--skip-worktree", names("skipped"), names("both"));
      expect(tags(repo, path)).toMatchObject({
        "both-café.txt": "s",
        "assumed-café.txt": "h",
        "skipped-café.txt": "S",
      });
      for (const name of ["assumed", "skipped", "both"]) writeFileSync(under(path, names(name)), `${name} v2\n`);

      const before = git.tree(path);
      await git.commitAll(path, "pharn-loop: iteration 1 (build)");

      expect(files(repo, BRANCH)).toEqual({
        "a.txt": "a\n",
        "assumed-café.txt": "assumed v2\n",
        "both-café.txt": "both v2\n",
        "skipped-café.txt": "skipped v2\n",
      });
      expect(Object.values(tags(repo, path))).toEqual(["H", "H", "H", "H"]);
      expect(before).toBe(repo.git("rev-parse", `${BRANCH}^{tree}`).trim());
      expect(git.isClean(path)).toBe(true);
    },
  },
  {
    name: "a checked-out submodule there stops tree: git cannot be started in it",
    platform: "linux",
    check: () => {
      const { repo, git, path } = withWorktree();
      const entry = Buffer.concat([Buffer.from(`160000 ${git.head(path)}\t`), latin1("sub-café"), Buffer.from("\n")]);
      gitBytes(repo, path, ["update-index", "--add", "--index-info"], entry);
      // Checked out: its .git file points at a repository, at an ASCII path, so git stages the submodule and tree goes
      // on to read its work tree. With an ASCII name, tree gives the submodule's hash after a "+".
      const sub = createFixtureRepo({ "x.txt": "x\n" });
      onTestFinished(sub.cleanup);
      mkdirSync(under(path, latin1("sub-café")));
      writeFileSync(under(path, latin1("sub-café/.git")), `gitdir: ${join(sub.dir, ".git")}\n`);

      expect(() => git.tree(path)).toThrow('git cannot be started in "sub-caf\\udce9": its path is not UTF-8');
    },
  },
  {
    name: "a submodule recorded there and not checked out is read past by tree",
    platform: "linux",
    check: () => {
      const { repo, git, path } = withWorktree();
      const entry = Buffer.concat([Buffer.from(`160000 ${git.head(path)}\t`), latin1("sub-café"), Buffer.from("\n")]);
      gitBytes(repo, path, ["update-index", "--add", "--index-info"], entry);
      repo.git("-C", path, "commit", "--quiet", "-m", "a submodule at a Latin-1 path");
      // An empty directory, as git leaves a submodule it has not checked out.
      mkdirSync(under(path, latin1("sub-café")));

      expect(git.tree(path)).toBe(repo.git("-C", path, "rev-parse", "HEAD^{tree}").trim());
    },
  },
  {
    name: "an ignored gate file there is recorded, and a change to it is one",
    platform: "linux",
    check: () => {
      const repo = createFixtureRepo({ ".gitignore": "vitest.config.local.ts\n" });
      onTestFinished(repo.cleanup);
      mkdirSync(under(repo.dir, latin1("café")));
      const file = under(repo.dir, latin1("café/vitest.config.local.ts"));
      writeFileSync(file, "export default {};\n");
      const git = createGit(repo.env);
      const watch = { files: ["vitest.config.*"] };

      const before = ignoredGateFiles(git, repo.dir, watch);
      writeFileSync(file, "export default { test: { include: [] } };\n");

      expect(Object.keys(before)).toEqual(["caf\udce9/vitest.config.local.ts"]);
      expect(ignoredChanges(before, ignoredGateFiles(git, repo.dir, watch))).toEqual([
        'ignored file "caf\\udce9/vitest.config.local.ts"',
      ]);
    },
  },
];

// Every row is declared on every platform; one of another platform is skipped: macOS's file system refuses the name, so
// none of these cases can happen there.
describe("a path that is not UTF-8, on disk", () => {
  for (const row of ON_DISK) test.runIf(runsHere(row))(row.name, row.check);
});
