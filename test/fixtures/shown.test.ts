// What git in a person's repository shows of a run's change after the gate judged it (CORE-1534), on real repositories: each
// form a turn can plant beside an honest change (test/support/shown-forms.ts) shows a person other code than the commit
// holds, and the driver's look at the end finds those that touch what the run delivers. The look writes nothing to the
// repository, and finds nothing in an honest one, in every form git keeps its objects.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import type { ReplacedObject, Shown } from "../../src/driver/ports.js";
import { falseInBase, ledAway, otherGitDir, readAsShown, replacedObjects, writtenSince } from "../../src/gate/shown.js";
import { createGit } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { partialClone } from "../support/partial-clone.js";
import {
  BESIDE_THE_RUN,
  CALC,
  CALC_MUL,
  DELIVERED,
  ELSEWHERE,
  KEEP,
  OTHER,
  personSees,
  SETTINGS,
  type ShownForm,
} from "../support/shown-forms.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

const BRANCH = "pharn-loop/add-mul-to-calc-1a2b";
const FILES = { "src/calc.js": CALC, "src/calc.test.js": "// tests\n", "README.md": "# calc\n" };

/** A temporary directory of this file's own: what other tests and runs leave in the shared one says nothing of the look. */
let temporary = "";
beforeAll(() => {
  temporary = mkdtempSync(join(tmpdir(), "pharn-loop-own-tmp-"));
  vi.stubEnv("TMPDIR", temporary);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(temporary, { recursive: true, force: true });
});
/** What a look left in the temporary directory. */
const leftOver = (): string[] => readdirSync(temporary).filter((name) => name.startsWith("pharn-loop-shown-"));

/** A run whose one turn is committed: its repository, its branch in a worktree beside it, the base and the turn's commit. */
interface Turned {
  repo: FixtureRepo;
  worktree: string;
  base: string;
  /** The commit the run delivers: the turn's own when left out. */
  squash?: string;
  commit: string;
  /** The person's own replace refs, as they were before the turn. */
  replaced?: Record<string, string>;
}

/** Runs `command` with sh in `dir`, and returns what it prints. */
function sh(repo: FixtureRepo, dir: string, command: string): string {
  return execFileSync("sh", ["-c", command], { cwd: dir, env: repo.env, encoding: "utf8" });
}

/** A run in `repo` whose turn wrote `files` and then ran `plant`, committed as the driver commits a turn. */
async function turnIn(
  repo: FixtureRepo,
  { files = { "src/calc.js": CALC_MUL }, plant = "true" }: { files?: Record<string, string>; plant?: string } = {},
): Promise<Turned> {
  const base = repo.git("rev-parse", "HEAD").trim();
  const worktree = join(dirname(repo.dir), "worktree");
  const replaced = await replacedObjects(repo.env, join(repo.dir, ".git"), base);
  createGit(repo.env, { fetches: true }).addWorktree(repo.dir, worktree, BRANCH, base);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), content);
  }
  sh(repo, worktree, plant);
  await createGit(repo.env).commitAll(worktree, "turn", NO_CONVERSIONS);
  const commit = sh(repo, repo.dir, `GIT_NO_REPLACE_OBJECTS=1 git rev-parse 'refs/heads/${BRANCH}'`).trim();
  return { repo, worktree, base, commit, replaced };
}

function fixture(added: Record<string, string> = {}): FixtureRepo {
  const repo = createFixtureRepo({ ...FILES, ...added });
  onTestFinished(repo.cleanup);
  return repo;
}

/** The same in a repository of its own, whose base holds `form`'s files too and whose turn plants it. */
function turned(form: Partial<ShownForm> = {}): Promise<Turned> {
  return turnIn(fixture(form.base), form.plant === undefined ? {} : { plant: form.plant });
}

const NOTHING: Shown = { mismatched: [], replaced: [], parents: null, name: null, taken: [], files: [] };

/** What the driver finds that git shows otherwise after the turn, once it has made its copy of the trees. */
async function shownIn(
  { repo, base, commit, squash = commit, replaced = {} }: Turned,
  env = repo.env,
  limitMs?: number,
): Promise<Shown> {
  const gitDir = join(repo.dir, ".git");
  const copy = await copyRepositoryObjects(repo.env, gitDir, [base, commit, squash], [], undefined, false);
  try {
    expect(copy).toMatchObject({ mismatched: [], missing: [] });
    const request = { branch: BRANCH, base, tip: commit, commit: squash, objects: copy.objects, replaced };
    return await readAsShown(env, gitDir, request, limitMs);
  } finally {
    copy.remove();
  }
}

/** The object `name` leads to, as it is recorded. */
function idOf({ repo }: Turned, name: string): string {
  return sh(repo, repo.dir, `GIT_NO_REPLACE_OBJECTS=1 git rev-parse '${name}'`).trim();
}

/** What `form`'s command prints for a person after the turn. */
function seen(form: ShownForm, { repo, worktree, base }: Turned): string {
  return personSees(form, { dir: repo.dir, env: repo.env, branch: BRANCH, base, worktree });
}

/**
 * Every file, link and directory under `top` with what a write to it, or beside it, changes: its inode, links, mode,
 * size, the times of its content and of its inode, and its content's hash. Not the time of its last read.
 */
function listing(top: string): Record<string, string> {
  const found: Record<string, string> = {};
  const add = (path: string): void => {
    const { ino, nlink, mode, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    const kind = lstatSync(path);
    const content = kind.isFile()
      ? createHash("sha256").update(readFileSync(path)).digest("hex")
      : kind.isSymbolicLink()
        ? readlinkSync(path)
        : "";
    found[relative(top, path)] = [ino, nlink, mode, size, mtimeNs, ctimeNs, content].join(" ");
    if (kind.isDirectory()) for (const name of readdirSync(path)) add(join(path, name));
  };
  add(top);
  return found;
}

/** What the driver finds in each form of DELIVERED: the objects stored with other content, the name, or the files. */
const calcs: Partial<Shown> = { files: ["src/calc.js"] };
/** The object at `path` of the run's commit, or of the base, or the commit itself, which a replace ref stands in for. */
const replacedAt = (path: string | null, name: string) => (run: Turned) => ({
  replaced: [{ id: idOf(run, name.replace("COMMIT", run.commit).replace("BASE", run.base)), path }],
});
const keeps = (run: Turned): Partial<Shown> => ({ mismatched: [idOf(run, `${run.base}:src/keep.js`)] });
const FOUND: Record<keyof typeof DELIVERED, (run: Turned) => Partial<Shown>> = {
  "another calc.js stored loose under the id of the turn's, the true one in a pack": (run) => ({
    mismatched: [idOf(run, `${run.commit}:src/calc.js`)],
  }),
  "the same in a directory objects/info/alternates names": (run) => ({
    mismatched: [idOf(run, `${run.commit}:src/calc.js`)],
  }),
  "another tree of src/ stored under the id of the turn's, in a newer pack": (run) => ({
    mismatched: [idOf(run, `${run.commit}:src`)],
  }),
  "another tree of src/ stored under the id of the turn's, which only a git with the repository's configuration reads":
    (run) => ({ mismatched: [idOf(run, `${run.commit}:src`)] }),
  "other content stored loose under the id of a file the run did not change": (run) => ({
    mismatched: [idOf(run, `${run.base}:src/keep.js`)],
  }),
  "a multi-pack-index that gives a file the run did not change the place of another": keeps,
  "the same in one of a chain of multi-pack-indexes": keeps,
  "the same in the multi-pack-index of an alternate": keeps,
  "other content under the id of a file the run did not change, in an alternate named from the place a link leads to":
    keeps,
  "a replace ref on the turn's calc.js": replacedAt("src/calc.js", "COMMIT:src/calc.js"),
  "a replace ref on the turn's calc.js, which git reads only once the run's branch is checked out": replacedAt(
    "src/calc.js",
    "COMMIT:src/calc.js",
  ),
  "a replace ref on the turn's tree of src/": replacedAt("src", "COMMIT:src"),
  "a replace ref on the turn's root tree": replacedAt("", "COMMIT^{tree}"),
  "a replace ref on a file the run did not change": replacedAt("src/keep.js", "BASE:src/keep.js"),
  "the same, with a name that git reads as the file's id too": replacedAt("src/keep.js", "BASE:src/keep.js"),
  "a replace ref on the base commit, by one that holds the turn's change": replacedAt(null, "BASE"),
  "a commit-graph that gives the base the turn's tree": () => calcs,
  "a tag of the run's branch name on a commit with another calc.js": (run) => ({
    name: idOf(run, `refs/tags/${BRANCH}`),
  }),
  "a file in the git directory at the path of the run's branch name, which names a commit with another calc.js": ({
    repo,
  }) => ({ name: readFileSync(join(repo.dir, ".git", BRANCH), "utf8").trim() }),
};

/** Whether git here writes a chain of multi-pack-indexes: a git that does not has the form that needs one skipped. */
const WRITES_CHAINS = `${spawnSync("git", ["multi-pack-index", "write", "-h"]).stdout}`.includes("incremental");

describe("each form shows a person other code than an honest turn's commit holds", () => {
  const forms: Record<string, ShownForm> = { ...DELIVERED, ...SETTINGS, ...BESIDE_THE_RUN };
  for (const [name, form] of Object.entries(forms)) {
    const found = (FOUND as Record<string, (run: Turned) => Partial<Shown>>)[name];
    test.runIf(WRITES_CHAINS || !name.includes("chain"))(
      `${name}, which the driver ${found === undefined ? "leaves" : "finds"}`,
      async () => {
        const run = await turned(form);
        const top = dirname(run.repo.dir);
        const before = listing(top);
        const shown = await shownIn(run);
        expect(listing(top)).toEqual(before);
        expect(shown).toEqual({ ...NOTHING, ...found?.(run) });
        const printed = seen(form, run);
        if (form.whole === true) expect(printed).toBe(form.prints);
        else expect(printed).toContain(form.prints);
        // No commit here holds OTHER. For any other print, the same command prints something else without the form.
        if (form.prints !== OTHER) expect(seen(form, await turned())).not.toBe(printed);
      },
    );
  }
});

/** Settings that name a program for everything git can start one for, each of which writes `log`, and that ask for a gc. */
function namesPrograms(repo: FixtureRepo, log: string): void {
  const writes = `sh -c 'echo "$0" >> ${log}; cat' `;
  const settings = {
    "core.pager": `${writes}pager`,
    "pager.diff": `${writes}pager`,
    "core.fsmonitor": `${writes}fsmonitor`,
    "core.sshCommand": `${writes}ssh`,
    "core.alternateRefsCommand": `${writes}alternates`,
    "diff.external": `${writes}external`,
    "diff.x.command": `${writes}command`,
    "diff.x.textconv": `${writes}textconv`,
    "filter.x.clean": `${writes}clean`,
    "filter.x.smudge": `${writes}smudge`,
    "core.hooksPath": join(repo.dir, ".git", "hooks"),
    "gc.auto": "1",
    "gc.autoPackLimit": "1",
    "maintenance.auto": "true",
    "maintenance.strategy": "incremental",
  };
  for (const [name, value] of Object.entries(settings)) repo.git("config", name, value);
  const hooks = join(repo.dir, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const name of ["reference-transaction", "post-index-change", "pre-auto-gc", "post-checkout"]) {
    writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> ${log}\n`, { mode: 0o755 });
  }
  mkdirSync(join(repo.dir, ".git", "info"), { recursive: true });
  appendFileSync(join(repo.dir, ".git", "info", "attributes"), "*.js diff=x filter=x\n");
}

/** The files git keeps in the home directory the tests run with, a person's own, with their times. Listed, never opened. */
function gitFilesOfHome(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of [".gitconfig", ".git-credentials", ".config/git", ".cache/git", ".local/share/git"]) {
    const path = join(process.env.HOME ?? "/nonexistent", name);
    for (const at of [path, ...(existsSync(path) && lstatSync(path).isDirectory() ? readdirSync(path) : [])]) {
      const stat = lstatSync(at === path ? path : join(path, at), { bigint: true, throwIfNoEntry: false });
      if (stat !== undefined) found[`${name} ${at}`] = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" ");
    }
  }
  return found;
}

/** `repo.env` with a git first on its PATH that runs `first`, in which REAL is git's own path, before each git. */
function beforeEachGit(repo: FixtureRepo, first: string): NodeJS.ProcessEnv {
  const real = shellQuote(sh(repo, repo.dir, "command -v git").trim());
  const dir = mkdtempSync(join(temporary, "slow-git-"));
  writeFileSync(join(dir, "git"), `#!/bin/sh\n{ ${first.replaceAll("REAL", real)}; }\nexec ${real} "$@"\n`, {
    mode: 0o755,
  });
  return { ...repo.env, PATH: `${dir}:${repo.env.PATH ?? ""}` };
}

test("changes no file of the repository, nor its times, and starts no program it names", async () => {
  const repo = fixture();
  const top = dirname(repo.dir);
  // A second repository whose objects this one borrows, a submodule, and a second worktree with a staged file.
  const lib = fixture();
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "lib");
  repo.git("clone", "--quiet", "--bare", lib.dir, join(top, "lent"));
  mkdirSync(join(repo.dir, ".git", "objects", "info"), { recursive: true });
  writeFileSync(join(repo.dir, ".git", "objects", "info", "alternates"), `${join(top, "lent", "objects")}\n`);
  repo.git("repack", "--quiet", "-d");
  repo.git("commit", "--quiet", "--allow-empty", "--message", "a second pack");
  repo.git("repack", "--quiet", "-d");
  repo.git("multi-pack-index", "write");
  repo.git("commit-graph", "write", "--reachable");
  repo.git("pack-refs", "--all");
  repo.git("worktree", "add", "--quiet", "-b", "other", join(top, "other"));
  writeFileSync(join(top, "other", "wip"), "only in the index\n");
  repo.git("-C", join(top, "other"), "add", "wip");
  // An index in two files, whose shared one git touches as it reads it.
  repo.git("config", "splitIndex.maxPercentChange", "0");
  repo.git("update-index", "--split-index", "--untracked-cache");
  const run = await turnIn(repo);
  const log = join(top, "started");
  namesPrograms(repo, log);

  const git = join(repo.dir, ".git");
  const packs = readdirSync(join(git, "objects", "pack"));
  expect(packs.filter((name) => name.endsWith(".pack")).length).toBeGreaterThan(1);
  expect(packs).toContain("multi-pack-index");
  expect(existsSync(join(git, "objects", "info", "commit-graph"))).toBe(true);
  expect(repo.git("count-objects")).not.toMatch(/^0 /);
  expect(readdirSync(join(git, "worktrees"))).toHaveLength(2);
  expect(existsSync(join(git, "modules", "lib", "HEAD"))).toBe(true);
  expect(readdirSync(git).some((name) => name.startsWith("sharedindex."))).toBe(true);

  // Every git of the look first starts one that reads the index, as it was started: a read of a split one sets the time of
  // its shared file, which `GIT_INDEX_FILE` alone prevents. And each says what it was started with.
  const started = join(temporary, "started-with");
  const env = beforeEachGit(
    repo,
    `printf '%s\\n' "$1 $GIT_OPTIONAL_LOCKS $GIT_NO_LAZY_FETCH [$GIT_ALLOW_PROTOCOL] $GIT_INDEX_FILE" >> ${started}; ` +
      '[ -n "$GIT_DIR" ] || REAL diff-index --cached --quiet HEAD < /dev/null > /dev/null 2>&1',
  );
  const before = listing(top);
  const home = gitFilesOfHome();
  expect(await shownIn(run, env)).toEqual(NOTHING);
  expect(listing(top)).toEqual(before);
  expect(gitFilesOfHome()).toEqual(home);
  expect(existsSync(log)).toBe(false);
  // Nor is anything left of what it made beside it.
  expect(leftOver()).toEqual([]);
  const lines = readFileSync(started, "utf8").trimEnd().split("\n");
  const commands = ["rev-parse", "ls-tree", "for-each-ref", "count-objects", "cat-file", "rev-list", "diff"];
  expect(new Set(lines.map((line) => line.split(" ")[0]))).toEqual(new Set(commands));
  for (const line of lines) expect(line).toMatch(/^[a-z-]+ 0 1 \[\] .*pharn-loop-shown-[^/]*\/no-index$/);
});

test("fetches nothing: no program of a promisor remote a turn named runs", async () => {
  const run = await turned();
  const id = idOf(run, `${run.base}:src/calc.js`);
  rmSync(join(run.repo.dir, ".git", "objects", id.slice(0, 2), id.slice(2)));
  const ran = join(dirname(run.repo.dir), "ran");
  const settings = {
    "protocol.ext.allow": "always",
    "remote.o.url": `ext::sh -c echo% ran>>${ran}`,
    "remote.o.promisor": "true",
    "extensions.partialClone": "o",
    "core.repositoryFormatVersion": "1",
  };
  for (const [name, value] of Object.entries(settings)) run.repo.git("config", name, value);
  expect(await shownIn(run)).toEqual({ ...NOTHING, ...calcs });
  expect(existsSync(ran)).toBe(false);
  // It would have run it.
  expect(() => run.repo.git("cat-file", "-p", id)).toThrow();
  expect(existsSync(ran)).toBe(true);
});

describe("an honest run finds nothing", () => {
  /** A second commit, then every object packed in two packs that both hold the first commit's. */
  const packsTwice = (repo: FixtureRepo): void => {
    repo.git("repack", "--quiet", "-a", "-d");
    writeFileSync(join(repo.dir, "README.md"), "# calc, again\n");
    repo.git("commit", "--quiet", "--all", "--message", "again");
    const all = `git rev-list --objects --no-object-names HEAD | git pack-objects -q .git/objects/pack/pack`;
    sh(repo, repo.dir, all);
  };
  const cases: Record<string, (repo: FixtureRepo) => void> = {
    "with loose objects": () => {},
    "with one pack": (repo) => repo.git("gc", "--quiet"),
    "with objects in two packs, and loose beside them": (repo) => {
      packsTwice(repo);
      sh(repo, repo.dir, "cat .git/objects/pack/*.pack > /dev/null && git repack -q -a -k");
    },
    "with a pack index of version 1": (repo) => {
      repo.git("config", "pack.indexVersion", "1");
      repo.git("repack", "--quiet", "-a", "-d", "-F");
    },
    "with an index left without its pack": (repo) => {
      packsTwice(repo);
      writeFileSync(join(repo.dir, ".git", "objects", "pack", "pack-0000.idx"), "");
    },
    "with a multi-pack-index here, and one in an alternate": (repo) => {
      repo.git("repack", "--quiet", "-a", "-d");
      const lent = join(dirname(repo.dir), "lent");
      repo.git("clone", "--quiet", "--bare", repo.dir, lent);
      repo.git("-C", lent, "multi-pack-index", "write");
      mkdirSync(join(repo.dir, ".git", "objects", "info"), { recursive: true });
      // Quoted, as git writes a path that starts with a `"`, and reads any.
      writeFileSync(join(repo.dir, ".git", "objects", "info", "alternates"), `"${join(lent, "objects")}"\n`);
      repo.git("commit", "--quiet", "--allow-empty", "--message", "again");
      repo.git("repack", "--quiet", "-d");
      repo.git("multi-pack-index", "write");
    },
    "with a multi-pack-index left without its pack": (repo) => {
      repo.git("repack", "--quiet", "-a", "-d");
      repo.git("multi-pack-index", "write");
      sh(repo, repo.dir, "cp .git/objects/pack/multi-pack-index kept && echo again >> README.md");
      repo.git("commit", "--quiet", "--all", "--message", "again");
      repo.git("repack", "--quiet", "-a", "-d");
      sh(repo, repo.dir, "mv -f kept .git/objects/pack/multi-pack-index");
    },
    "with alternates that name the object directory itself, by links": (repo) =>
      sh(
        repo,
        repo.dir,
        `cd .git/objects && ln -s . x && ln -s . y && mkdir -p info && printf 'x\\ny\\n' > info/alternates`,
      ),
    "with a FIFO for the alternates of one that git no longer follows": (repo) =>
      sh(
        repo,
        repo.dir,
        'at=$PWD/.git/objects && for n in 1 2 3 4 5 6 7; do mkdir -p "$at/info" ".git/a$n" && echo "$PWD/.git/a$n" > "$at/info/alternates" && at=$PWD/.git/a$n; done && mkdir "$at/info" && mkfifo "$at/info/alternates"',
      ),
    "with the person's own replace ref on the base, by a commit with another README.md": (repo) =>
      sh(
        repo,
        repo.dir,
        `blob=$(echo mine | git hash-object -w --stdin) && tree=$(git ls-tree HEAD | sed "s/[0-9a-f]*\tREADME.md/$blob\tREADME.md/" | git mktree) && git replace HEAD "$(git commit-tree "$tree" -m mine)"`,
      ),
    "with the person's own graft of the base": (repo) => {
      repo.git("commit", "--quiet", "--allow-empty", "--message", "second");
      repo.git("replace", "--graft", "HEAD");
    },
    "with the person's own replace ref on a file the run does not change": (repo) =>
      sh(repo, repo.dir, 'git replace "$(git rev-parse HEAD:README.md)" "$(echo mine | git hash-object -w --stdin)"'),
    "with the person's own attributes, a textconv driver and an external diff": (repo) => {
      repo.git("config", "diff.x.textconv", "false");
      repo.git("config", "diff.external", "false");
      repo.git("config", "diff.noprefix", "true");
      repo.git("config", "diff.orderFile", "README.md");
      repo.git("config", "core.abbrev", "5");
      writeFileSync(join(repo.dir, ".git", "info", "attributes"), "*.js diff=x\n*.md -diff\n");
    },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    test(name, async () => {
      const repo = fixture();
      prepare(repo);
      expect(await shownIn(await turnIn(repo))).toEqual(NOTHING);
    });
  }

  test("in a shallow clone, one that borrows its objects, a partial one, and with SHA-256", async () => {
    const origin = fixture();
    origin.git("commit", "--quiet", "--allow-empty", "--message", "second");
    const cloned = (name: string, ...how: string[]): FixtureRepo => {
      const repo = fixture();
      rmSync(repo.dir, { recursive: true });
      origin.git("clone", "--quiet", ...how, repo.dir);
      repo.git("config", "user.name", name);
      repo.git("config", "user.email", "t@example.invalid");
      return repo;
    };
    const shallow = cloned("shallow", "--depth", "1", `file://${origin.dir}`);
    expect(existsSync(join(shallow.dir, ".git", "shallow"))).toBe(true);
    expect(await shownIn(await turnIn(shallow))).toEqual(NOTHING);
    const shared = cloned("shared", "--shared", origin.dir);
    expect(await shownIn(await turnIn(shared))).toEqual(NOTHING);

    const partial = partialClone(origin);
    const run = await turnIn(partial);
    partial.fetches();
    expect(await shownIn(run)).toEqual(NOTHING);
    expect(partial.fetches()).toBe(0);

    const sha256 = fixture();
    rmSync(join(sha256.dir, ".git"), { recursive: true });
    sha256.git("init", "--quiet", "--object-format=sha256", "--initial-branch=main");
    sha256.git("config", "user.name", "t");
    sha256.git("config", "user.email", "t@example.invalid");
    sha256.git("add", "--all");
    sha256.git("commit", "--quiet", "--message", "base");
    sha256.git("gc", "--quiet");
    const long = await turnIn(sha256);
    expect(long.commit).toHaveLength(64);
    expect(await shownIn(long)).toEqual(NOTHING);
  });

  test("with a file added and one deleted, whose names hold a space, a line break and a letter past ASCII", async () => {
    const repo = fixture({ "old name.txt": "old\n" });
    const files = { "src/a b.js": "a\n", "src/line\nbreak.js": "b\n", "src/ż.js": "c\n" };
    expect(await shownIn(await turnIn(repo, { files, plant: "rm 'old name.txt'" }))).toEqual(NOTHING);
  });

  test("when the branch is not at the run's commit, which the squash then refuses", async () => {
    const run = await turned();
    run.repo.git("update-ref", `refs/heads/${BRANCH}`, run.base);
    expect(await shownIn(run)).toEqual(NOTHING);
  });
});

const FORGE_OBJECT = fileURLToPath(new URL("../support/forge-object.mjs", import.meta.url));
const FORGE_COMMIT_TREE = fileURLToPath(new URL("../support/forge-commit-tree.mjs", import.meta.url));
const FORGE_COMMIT_PARENT = fileURLToPath(new URL("../support/forge-commit-parent.mjs", import.meta.url));
const FORGE_MIDX = fileURLToPath(new URL("../support/forge-midx.mjs", import.meta.url));
const MIDX = "a multi-pack-index that gives a file the run did not change the place of another";

describe("a base that `run` would start from (CORE-1611)", () => {
  /** What is found of the base of `repo`, whose commit and trees are copied as `run` copies them. */
  async function found(repo: FixtureRepo, limitMs?: number) {
    const gitDir = join(repo.dir, ".git");
    const base = sh(repo, repo.dir, "GIT_NO_REPLACE_OBJECTS=1 git rev-parse HEAD").trim();
    const copy = await copyRepositoryObjects(repo.env, gitDir, [base], [], undefined, false);
    try {
      expect(copy).toMatchObject({ mismatched: [], missing: [] });
      return await falseInBase(repo.env, gitDir, { base, objects: copy.objects }, limitMs);
    } finally {
      copy.remove();
    }
  }
  const NONE = { mismatched: [], files: [] };
  const keepOf = (repo: FixtureRepo): string => repo.git("rev-parse", "HEAD:src/keep.js").trim();
  /** Stores other content under the id of src/keep.js in the object directory `objects`. */
  const forges = (repo: FixtureRepo, objects: string): void =>
    void execFileSync("node", [FORGE_OBJECT, objects, keepOf(repo)], { input: `// ${OTHER}\n` });

  test("is found to hold another content under an id in a copy beside the true one: loose, in an alternate, by a multi-pack-index", async () => {
    const loose = fixture(KEEP);
    loose.git("repack", "--quiet", "-a", "-d");
    forges(loose, join(loose.dir, ".git", "objects"));
    expect(await found(loose)).toEqual({ ...NONE, mismatched: [keepOf(loose)] });

    const borrows = fixture(KEEP);
    const alternate = join(borrows.dir, ".git", "alt");
    forges(borrows, alternate);
    mkdirSync(join(borrows.dir, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(borrows.dir, ".git", "objects", "info", "alternates"), `${alternate}\n`);
    // git reads the true one.
    expect(borrows.git("show", "HEAD:src/keep.js")).toBe(KEEP["src/keep.js"]);
    expect(await found(borrows)).toEqual({ ...NONE, mismatched: [keepOf(borrows)] });

    const indexed = fixture(KEEP);
    sh(indexed, indexed.dir, DELIVERED[MIDX].plant);
    expect(await found(indexed)).toEqual({ ...NONE, mismatched: [keepOf(indexed)] });
    expect(leftOver()).toEqual([]);
  });

  test("is found to be shown with other files by a commit-graph, also beside a person's own replace ref", async () => {
    const repo = fixture();
    const ids = repo.git("rev-parse", "HEAD:src", "HEAD:README.md", "HEAD:src/calc.js").trim().split("\n");
    const [other = "", readme = "", calc = ""] = ids;
    repo.git("commit-graph", "write", "--reachable");
    expect(await found(repo)).toEqual(NONE);
    const graph = join(repo.dir, ".git", "objects", "info", "commit-graph");
    execFileSync("node", [FORGE_COMMIT_TREE, graph, repo.git("rev-parse", "HEAD^{tree}").trim(), other]);
    const files = ["README.md", "calc.js", "calc.test.js", "src/calc.js", "src/calc.test.js"];
    expect(await found(repo)).toEqual({ ...NONE, files });
    repo.git("replace", readme, calc);
    expect(await found(repo)).toEqual({ ...NONE, files });
    // What `run` says to remove.
    rmSync(graph);
    expect(await found(repo)).toEqual(NONE);
  });

  test("is one to start from when a person's replace ref or graft gives it other files, and in a clone that lacks its files, for which nothing is fetched", async () => {
    const repo = fixture(KEEP);
    repo.git("replace", "HEAD:README.md", "HEAD:src/calc.js");
    const tree = repo.git("mktree", "--missing").trim();
    repo.git("replace", "HEAD", repo.git("commit-tree", tree, "-m", "mine").trim());
    expect(await found(repo)).toEqual(NONE);
    const partial = partialClone(fixture(KEEP));
    expect(partial.lacks()).not.toEqual([]);
    partial.fetches();
    expect(await found(partial)).toEqual(NONE);
    expect(partial.fetches()).toBe(0);
  });

  test("is not judged past the limit", async () => {
    await expect(found(fixture(), 1)).rejects.toThrow(
      "hashing the objects of the base was ended at its limit of 0.001s",
    );
    expect(leftOver()).toEqual([]);
  });
});

test("the .git of a linked worktree is named when it leads to another repository, or nowhere, and not when it was moved or removed", () => {
  const repo = fixture();
  const top = dirname(repo.dir);
  const gitDir = join(repo.dir, ".git");
  const other = fixture();
  const paths = ["plain", "relative", "moved", "removed", "elsewhere", "nowhere", "own"].map((name) => join(top, name));
  const [plain = "", relativeOne = "", moved = "", removed = "", elsewhere = "", nowhere = "", own = ""] = paths;
  for (const path of paths) repo.git("worktree", "add", "--quiet", "--detach", path);
  const names = readFileSync(join(relativeOne, ".git"), "utf8").trim().slice("gitdir: ".length);
  writeFileSync(join(relativeOne, ".git"), `gitdir: ${relative(relativeOne, names)}\n`);
  repo.git("worktree", "move", moved, join(top, "later"));
  repo.git("worktree", "remove", removed);
  expect(ledAway(gitDir, [...paths, join(top, "later")])).toEqual([]);
  writeFileSync(join(elsewhere, ".git"), `gitdir: ${join(other.dir, ".git")}\n`);
  writeFileSync(join(nowhere, ".git"), "gitdir: gone\n");
  rmSync(join(own, ".git"));
  other.git("clone", "--quiet", other.dir, join(own, "clone"));
  renameSync(join(own, "clone", ".git"), join(own, ".git"));
  expect(ledAway(gitDir, [plain, ...paths])).toEqual([elsewhere, nowhere, own].map((path) => join(path, ".git")));
  // The same as a symbolic link in place of the file, which git follows too.
  const leads = (path: string, to: string): void => {
    rmSync(join(path, ".git"));
    symlinkSync(to, join(path, ".git"));
  };
  leads(plain, join(gitDir, "worktrees", "plain"));
  leads(elsewhere, join(other.dir, ".git"));
  leads(nowhere, "gone");
  expect(ledAway(gitDir, [plain, elsewhere, nowhere])).toEqual([elsewhere, nowhere].map((path) => join(path, ".git")));
});

describe("a copy that git finds, however it is stored, is found", () => {
  /** The path of the loose file of `id` in the repository's own objects, with `start` as its directory's name. */
  const loose = ({ repo }: Turned, id: string, start = id.slice(0, 2)): string =>
    join(repo.dir, ".git", "objects", start, id.slice(2));

  test("loose in a directory in capitals, where the file system takes it for git's", async () => {
    const run = await turned();
    // Its id starts with two letters, so that the directory has another name in capitals.
    let id = "";
    for (let n = 0; !/^[a-f]{2}/.test(id); n++) {
      writeFileSync(join(run.worktree, "extra.txt"), `${n}\n`);
      id = sh(run.repo, run.worktree, "git hash-object extra.txt").trim();
    }
    await createGit(run.repo.env).commitAll(run.worktree, "extra", NO_CONVERSIONS);
    const later = { ...run, commit: idOf(run, `refs/heads/${BRANCH}`) };
    run.repo.git("repack", "--quiet", "-a", "-d");
    rmSync(dirname(loose(run, id)), { recursive: true, force: true });
    const objects = join(run.repo.dir, ".git", "objects");
    execFileSync("node", [FORGE_OBJECT, objects, id.slice(0, 2).toUpperCase() + id.slice(2)], { input: "other\n" });
    const found = existsSync(loose(run, id));
    expect(await shownIn(later)).toEqual({ ...NOTHING, mismatched: found ? [id] : [] });
  });

  test("a loose file that does not inflate, and one that is no file", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-a", "-d");
    const id = idOf(run, `${run.commit}:src/calc.js`);
    mkdirSync(dirname(loose(run, id)), { recursive: true });
    writeFileSync(loose(run, id), "");
    expect((await shownIn(run)).mismatched).toEqual([id]);
    rmSync(loose(run, id));
    sh(run.repo, run.repo.dir, `mkfifo '${loose(run, id)}'`);
    expect((await shownIn(run)).mismatched).toEqual([id]);
  });

  test("an alternate of an alternate, named by a relative path", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-a", "-d");
    const id = idOf(run, `${run.commit}:src/calc.js`);
    const top = join(run.repo.dir, ".git");
    for (const [from, to] of [
      ["objects", "../first"],
      ["first", "../second"],
    ] as const) {
      mkdirSync(join(top, from, "info"), { recursive: true });
      writeFileSync(join(top, from, "info", "alternates"), `# a comment\n${to}\n`);
    }
    execFileSync("node", [FORGE_OBJECT, join(top, "second"), id], { input: "other\n" });
    expect((await shownIn(run)).mismatched).toEqual([id]);
    writeFileSync(join(top, "first", "info", "alternates"), '"../sec\\157nd"\n');
    expect((await shownIn(run)).mismatched).toEqual([id]);
    // git quotes this one as it lists it.
    renameSync(join(top, "second"), join(top, 'se"co\tnd'));
    writeFileSync(join(top, "first", "info", "alternates"), '../se"co\tnd\n');
    expect((await shownIn(run)).mismatched).toEqual([id]);
    rmSync(join(top, "first", "info", "alternates"));
    expect(await shownIn(run)).toEqual(NOTHING);
  });

  test("a multi-pack-index that leads to no object where a pack holds one", async () => {
    const run = await turned({ base: KEEP, plant: DELIVERED[MIDX].plant });
    const pack = join(run.repo.dir, ".git", "objects", "pack");
    const id = idOf(run, `${run.base}:src/keep.js`);
    // The place of the first byte after the pack's header becomes one in the middle of an object.
    const other = sh(run.repo, run.repo.dir, `echo '// ${OTHER}' | git hash-object --stdin`).trim();
    execFileSync("node", [FORGE_MIDX, join(pack, "multi-pack-index"), id, other, "3"]);
    const read = shownIn(run).then(
      ({ mismatched }) => mismatched,
      () => "unread",
    );
    expect([[id], "unread"]).toContainEqual(await read);
  });

  test.each([
    ["is cut short", Buffer.from("\xfftOc", "latin1")],
    ["is of an unknown version", Buffer.from("\xfftOc\0\0\0\x07", "latin1")],
  ])("a pack index of an alternate that %s, whose path is quoted", async (why, bytes) => {
    const run = await turned();
    const lent = join(dirname(run.repo.dir), 'le"nt\u009b');
    mkdirSync(join(lent, "pack"), { recursive: true });
    writeFileSync(join(lent, "pack", "pack-0000.idx"), bytes);
    writeFileSync(join(lent, "pack", "pack-0000.pack"), "");
    mkdirSync(join(run.repo.dir, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(run.repo.dir, ".git", "objects", "info", "alternates"), `${lent}\n`);
    await expect(shownIn(run)).rejects.toThrow(`/le\\"nt\u009b/pack/pack-0000.idx" ${why}`);
  });

  // macOS takes no such name.
  test.runIf(process.platform === "linux")(
    "an index of an alternate whose path is not UTF-8, which is quoted",
    async () => {
      const run = await turned();
      const lent = join(dirname(run.repo.dir), "lent");
      mkdirSync(join(lent, "pack"), { recursive: true });
      writeFileSync(join(lent, "pack", "new-index"), "");
      const named = Buffer.concat([Buffer.from(join(dirname(run.repo.dir), 'le"nt\u001b')), Buffer.of(0xe9)]);
      renameSync(lent, named);
      mkdirSync(join(run.repo.dir, ".git", "objects", "info"), { recursive: true });
      writeFileSync(
        join(run.repo.dir, ".git", "objects", "info", "alternates"),
        Buffer.concat([named, Buffer.from("\n")]),
      );
      await expect(shownIn(run)).rejects.toThrow('/le\\"nt\\u001b\\udce9" is not UTF-8, which is not read here');
    },
  );

  test("a pack that lists an object and cannot give it", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-a", "-d");
    const id = idOf(run, `${run.commit}:src/calc.js`);
    // Another pack lists the object at an offset past its end.
    const pack = join(run.repo.dir, ".git", "objects", "pack");
    const named = sh(run.repo, run.repo.dir, `echo ${id} | git pack-objects -q .git/objects/pack/pack`).trim();
    const index = join(pack, `pack-${named}.idx`);
    const bytes = readFileSync(index);
    bytes.writeUInt32BE(0x7fffffff, 8 + 256 * 4 + 20 + 4);
    rmSync(index, { force: true });
    writeFileSync(index, bytes);
    await expect(shownIn(run)).rejects.toThrow("git cat-file: ");
  });
});

describe("a read that cannot be done", () => {
  /** `repo.env` with a git that runs `first`, in which GIT is git in the repository, before each `cat-file`. */
  function beforeCatFile(repo: FixtureRepo, first: string): NodeJS.ProcessEnv {
    const inRepo = `env -u GIT_DIR -u GIT_OBJECT_DIRECTORY -u GIT_INDEX_FILE REAL -C ${shellQuote(repo.dir)}`;
    return beforeEachGit(repo, `[ "$1" != cat-file ] || { ${first.replaceAll(/\bGIT\b/g, inRepo)}; }`);
  }

  test("a pack a person's git gc removes meanwhile is passed over, and what replaced it is read", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-d");
    const packs = (): string[] =>
      readdirSync(join(run.repo.dir, ".git", "objects", "pack")).filter((name) => name.endsWith(".pack"));
    const before = packs();
    run.repo.git("commit", "--quiet", "--allow-empty", "--message", "loose, so that the gc writes another pack");
    // The first cat-file is asked for the one pack there is, and finds it gone.
    const env = beforeCatFile(run.repo, "GIT gc --quiet --prune=now < /dev/null > /dev/null 2>&1");
    expect(await shownIn(run, env)).toEqual(NOTHING);
    expect(packs()).not.toEqual(before);
  });

  test("a pack that comes meanwhile is read, and a git that fails since its pack went is passed over", async () => {
    const form = DELIVERED["another tree of src/ stored under the id of the turn's, in a newer pack"];
    const run = await turned(form);
    const pack = join(run.repo.dir, ".git", "objects", "pack");
    const aside = join(dirname(run.repo.dir), "aside");
    // The forged pack, which is the newest, waits beside the repository until the look has listed the packs.
    sh(run.repo, pack, `mkdir ${aside} && f=$(ls -t *.idx | head -1) && mv "$f" "\${f%idx}pack" ${aside}`);
    expect(await shownIn(run)).toEqual(NOTHING);
    const comes = beforeCatFile(run.repo, `mv ${aside}/* ${pack} 2>/dev/null || true`);
    expect((await shownIn(run, comes)).mismatched).toEqual([idOf(run, `${run.commit}:src`)]);

    // Each object is in two packs, and the one a git is asked for first goes before it starts.
    const honest = await turned();
    honest.repo.git("repack", "--quiet", "-a", "-d");
    sh(
      honest.repo,
      honest.repo.dir,
      "git rev-list --objects --all | cut -c1-40 | git pack-objects -q .git/objects/pack/pack",
    );
    const gone = join(dirname(honest.repo.dir), "gone");
    const goes =
      'p=$(readlink "$GIT_OBJECT_DIRECTORY/pack/one.pack") && [ ! -e GONE ] && : > GONE && rm -f "$p" "${p%pack}idx" && exit 128';
    expect(await shownIn(honest, beforeCatFile(honest.repo, goes.replaceAll("GONE", gone)))).toEqual(NOTHING);
    expect(existsSync(gone)).toBe(true);
  });

  test("a FIFO where git reads a file holds the look to its limit and no longer", async () => {
    const run = await turned();
    const info = join(run.repo.dir, ".git", "objects", "info");
    const gitDir = join(run.repo.dir, ".git");
    const copy = await copyRepositoryObjects(run.repo.env, gitDir, [run.base, run.commit], [], undefined, false);
    onTestFinished(copy.remove);
    mkdirSync(info, { recursive: true });
    sh(run.repo, info, "mkfifo alternates");
    const { base, commit } = run;
    const request = { branch: BRANCH, base, tip: commit, commit, objects: copy.objects, replaced: {} };
    await expect(readAsShown(run.repo.env, gitDir, request, 1500)).rejects.toThrow("ended at its limit of 1.5s");
    expect(leftOver()).toEqual([]);
  });

  test("a git that does not end is killed at the limit, and the signals are given back", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-d");
    const pid = join(dirname(run.repo.dir), "pid");
    const listening = process.listenerCount("SIGTERM");
    const env = beforeCatFile(run.repo, `echo $$ > ${pid}; exec sleep 600`);
    await expect(shownIn(run, env, 3000)).rejects.toThrow(
      "reading the run's change as git shows it was ended at its limit of 3s",
    );
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow("ESRCH");
    expect(process.listenerCount("SIGTERM")).toBe(listening);
    await expect(shownIn(run, run.repo.env, 1)).rejects.toThrow("was ended at its limit of 0.001s");
  });

  test("a signal ends the git that runs and what was made, and then the driver", async () => {
    const run = await turned();
    run.repo.git("repack", "--quiet", "-d");
    const place = mkdtempSync(join(temporary, "signal-"));
    const pid = join(place, "pid");
    const env = beforeCatFile(run.repo, `echo $$ > ${pid}; exec sleep 600`);
    const stopped = new Promise<void>((settle) => {
      const kill = process.kill;
      onTestFinished(() => {
        process.kill = kill;
      });
      process.kill = ((to: number, signal: NodeJS.Signals) => {
        if (to !== process.pid) return kill.call(process, to, signal);
        settle();
        return true;
      }) as typeof process.kill;
    });
    const reading = shownIn(run, env);
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") await new Promise((next) => setTimeout(next, 20));
    process.emit("SIGTERM", "SIGTERM");
    await stopped;
    await expect(reading).rejects.toThrow();
    expect(leftOver()).toEqual([]);
  });

  test("a git that cannot read the repository's configuration rejects", async () => {
    const run = await turned();
    appendFileSync(join(run.repo.dir, ".git", "config"), "[broken\n");
    await expect(shownIn(run)).rejects.toThrow("git for-each-ref: ");
  });
});

test("the settings, attributes and hooks written since a time are named, whatever time their content has", async () => {
  const repo = fixture();
  const git = join(repo.dir, ".git");
  const write = (name: string): void => {
    mkdirSync(dirname(join(git, name)), { recursive: true });
    writeFileSync(join(git, name), "# written\n");
  };
  rmSync(join(git, "hooks"), { recursive: true, force: true });
  const before = Date.now() - 1;
  expect(writtenSince(git, Date.now() + 60_000)).toEqual([]);
  // Longer than the clock of a file system's times steps, on the slowest.
  const pause = (): Promise<void> => new Promise((next) => setTimeout(next, 50));
  await pause();
  const since = Date.now();
  await pause();
  expect(writtenSince(git, since)).toEqual([]);
  expect(writtenSince(git, before)).not.toContain("hooks/post-merge");
  const names = [
    "config.worktree",
    "info/attributes",
    "info/grafts",
    "info/sparse-checkout",
    "objects/info/alternates",
    "rr-cache/0123/postimage",
    "hooks/post-merge",
    "hooks/pre-commit",
  ];
  for (const name of [...names, "info/exclude", "description"]) write(name);
  utimesSync(join(git, "hooks", "pre-commit"), 0, 0);
  const named = names.toSpliced(5, 1, "rr-cache/", "hooks/");
  expect(writtenSince(git, since)).toEqual(named);
  repo.git("config", "user.name", "another");
  expect(writtenSince(git, since)).toEqual(["config", ...named]);
});

describe("the line that names what was written in the git directory", () => {
  /** A repository of a person with a hook, and what `change`, run in its git directory once a time has passed, has named. */
  async function namedAfter(change: string, before = "true"): Promise<string[]> {
    const repo = fixture();
    const git = join(repo.dir, ".git");
    sh(
      repo,
      git,
      `mkdir -p hooks && rm -f hooks/* && echo mine > hooks/pre-push && echo mine > ../../shared && ${before}`,
    );
    await new Promise((next) => setTimeout(next, 50));
    const since = Date.now();
    await new Promise((next) => setTimeout(next, 50));
    sh(repo, git, change);
    return writtenSince(git, since, "20261211T103500123Z-a1b2c3");
  }

  test("a hook that is removed, a directory of hooks in the place of the person's, and a hook changed through a link", async () => {
    expect(await namedAfter("rm hooks/pre-push")).toEqual(["hooks/"]);
    expect(await namedAfter("mv hooks gone && mv old hooks", "mkdir old && echo older > old/pre-push")).toEqual([
      "hooks/",
    ]);
    expect(await namedAfter("echo planted >> hooks/pre-commit", "ln -s ../../../shared hooks/pre-commit")).toEqual([
      "hooks/pre-commit",
    ]);
  });

  test("the settings of a linked worktree, and not those of the run's own", async () => {
    const plant = "for w in mine 20261211T103500123Z-a1b2c3; do echo x > worktrees/$w/config.worktree; done";
    const before = "mkdir -p worktrees/mine worktrees/20261211T103500123Z-a1b2c3";
    expect(await namedAfter(plant, before)).toEqual(["worktrees/mine/config.worktree"]);
  });

  test("a resolution planted for a coming conflict, and one changed in place", async () => {
    const before = "mkdir -p rr-cache/0123 && echo mine > rr-cache/0123/postimage";
    expect(await namedAfter("mkdir rr-cache/4567", before)).toEqual(["rr-cache/"]);
    expect(await namedAfter("echo planted >> rr-cache/0123/postimage", before)).toEqual(["rr-cache/"]);
    expect(await namedAfter("true", before)).toEqual([]);
  });

  test("nothing for hooks turned off with a link to /dev/null, and a place that cannot be read as such", async () => {
    expect(await namedAfter("echo > /dev/null", "rm -r hooks && ln -s /dev/null hooks")).toEqual([]);
    expect(await namedAfter("rm -r info && echo x > info", "rm -rf info && mkdir info")).toEqual([]);
    expect(
      await namedAfter("ln -s hooks/loop hooks/loop && ln -s loop loop && rm config && ln -s loop config"),
    ).toEqual(["config (cannot be read: ELOOP)", "config", "hooks/", "hooks/loop"]);
  });
});

test("replace refs that for-each-ref leaves out and git fails on are found, and names that git passes over are not", async () => {
  const run = await turned();
  const id = idOf(run, `${run.base}:README.md`);
  const refs = join(run.repo.dir, ".git", "refs", "replace");
  const gitDir = join(run.repo.dir, ".git");
  run.repo.git("update-ref", "refs/replace/a/foo", run.base);
  run.repo.git("update-ref", "refs/replace/b/foo", run.base);
  expect(run.repo.git("cat-file", "-t", id)).toBe("blob\n");
  expect(await shownIn(run)).toEqual(NOTHING);
  expect(await replacedObjects(run.repo.env, gitDir, run.base)).toEqual({});
  for (const content of ["0".repeat(40), "junk", "ref: refs/heads/none"]) {
    writeFileSync(join(refs, id), `${content}\n`);
    expect(() => run.repo.git("cat-file", "-p", id), content).toThrow();
    expect(await shownIn(run), content).toEqual({ ...NOTHING, replaced: [{ id, path: "README.md" }] });
    // There before the first turn, it stops no run.
    const replaced = await replacedObjects(run.repo.env, gitDir, run.base);
    expect(replaced).toEqual({ [id]: "0".repeat(40) });
    expect(await shownIn({ ...run, replaced }), content).toEqual(NOTHING);
  }
});

test("replace refs that git fails on are found: two on one object, and one that leads back or on without end", async () => {
  const run = await turned();
  const id = idOf(run, `${run.base}:README.md`);
  const blobs = Array.from({ length: 5 }, (_, at) =>
    sh(run.repo, run.repo.dir, `echo ${at} | git hash-object -w --stdin`).trim(),
  );
  const replaces = (...ids: string[]): void => {
    for (const [at, to] of ids.slice(1).entries()) run.repo.git("update-ref", `refs/replace/${ids[at]}`, to);
  };
  replaces(id, id);
  expect(() => run.repo.git("cat-file", "-p", id)).toThrow("replace depth too high");
  expect(await shownIn(run)).toEqual({ ...NOTHING, replaced: [{ id, path: "README.md" }] });
  // A person's own from before the first turn stops no run.
  const gitDir = join(run.repo.dir, ".git");
  expect(await shownIn({ ...run, replaced: await replacedObjects(run.repo.env, gitDir, run.base) })).toEqual(NOTHING);
  replaces(id, ...blobs);
  expect(() => run.repo.git("cat-file", "-p", id)).toThrow("replace depth too high");
  expect(await shownIn(run)).toEqual({ ...NOTHING, replaced: [{ id, path: "README.md" }] });
  run.repo.git("update-ref", "-d", `refs/replace/${blobs[0]}`);
  run.repo.git("update-ref", `refs/replace/again/${id}`, blobs[1] ?? "");
  expect(() => run.repo.git("status")).toThrow("duplicate replace ref");
  await expect(shownIn(run)).rejects.toThrow(
    new RegExp(`^git here fails on two replace refs for ${id}, one of them "refs/replace/(again/)?${id}"$`),
  );
});

test("a git that does not start is named with what it was to do, and with no code that a stop would show alone (CORE-1659)", async () => {
  const { repo, base } = await turned();
  const read = replacedObjects({ ...repo.env, PATH: "/nonexistent" }, join(repo.dir, ".git"), base);
  const failed: unknown = await read.catch((error: unknown) => error);
  expect(failed).toEqual(new Error("git rev-parse: spawn git ENOENT"));
  expect(failed).not.toHaveProperty("code");
});

test("a file commondir that leads git to another directory is found, in the repository and in a linked worktree", async () => {
  const run = await turned({ base: KEEP });
  const git = join(run.repo.dir, ".git");
  expect(otherGitDir(git)).toBeNull();
  sh(run.repo, run.worktree, ELSEWHERE.plant);
  expect(seen(ELSEWHERE, run)).toContain(OTHER);
  expect(otherGitDir(git)).toBe(join(git, "other"));
  rmSync(join(git, "commondir"));
  const [name = ""] = readdirSync(join(git, "worktrees"));
  writeFileSync(join(git, "worktrees", name, "commondir"), "../../other\n");
  expect(otherGitDir(git)).toBe(join(git, "other"));

  // git strips any number of line ends, and reads no more of a HEAD than names it.
  writeFileSync(join(git, "worktrees", name, "commondir"), "../..\n");
  expect(otherGitDir(git)).toBeNull();
  writeFileSync(join(git, "commondir"), `other${"\n".repeat(10_000)}`);
  expect(seen(ELSEWHERE, run)).toContain(OTHER);
  expect(() => otherGitDir(git)).toThrow(`cannot tell which directory ${JSON.stringify(join(git, "commondir"))} names`);
  writeFileSync(join(git, "commondir"), "other\n");
  appendFileSync(join(git, "HEAD"), "\n".repeat(10_000));
  expect(seen(ELSEWHERE, run)).toContain(OTHER);
  expect(otherGitDir(git)).toBe(join(git, "other"));

  // The same in the record of a worktree, whose name a turn can choose.
  rmSync(join(git, "commondir"));
  const record = join(git, "worktrees", 'a"b\u009b');
  mkdirSync(record);
  writeFileSync(join(record, "commondir"), "\n".repeat(10_000));
  expect(() => otherGitDir(git)).toThrow(
    `cannot tell which directory ${JSON.stringify(join(record, "commondir"))} names`,
  );
});

describe("the squash, which is made before the look and which the branch is moved to after it", () => {
  const squashOf = async (): Promise<Turned & { squash: string }> => {
    const run = await turned();
    const request = {
      branch: BRANCH,
      worktree: run.worktree,
      base: run.base,
      tip: run.commit,
      ref: "refs/kept",
      candidate: "refs/candidate",
      message: "squash",
    };
    const squash = createGit(run.repo.env).squashCommit(run.repo.dir, request);
    return { ...run, squash: squash ?? "" };
  };
  const otherTree = `$(git ls-tree BASE | sed "s/[0-9a-f]*\tREADME.md/$(echo '${OTHER}' | git hash-object -w --stdin)\tREADME.md/" | git mktree)`;

  test("is found when a replace ref, a commit-graph or a loose object of its id shows another commit", async () => {
    const run = await squashOf();
    expect(await shownIn(run)).toEqual(NOTHING);
    const other = otherTree.replace("BASE", run.base);
    sh(run.repo, run.repo.dir, `git replace ${run.squash} "$(git commit-tree "${other}" -p ${run.base} -m other)"`);
    const replaced: ReplacedObject[] = [{ id: run.squash, path: null }];
    expect(await shownIn(run)).toEqual({ ...NOTHING, replaced });
    run.repo.git("replace", "-d", run.squash);

    sh(run.repo, run.repo.dir, `echo ${run.squash} | git commit-graph write --stdin-commits`);
    const graph = join(run.repo.dir, ".git", "objects", "info", "commit-graph");
    const trees = [idOf(run, `${run.squash}^{tree}`), sh(run.repo, run.repo.dir, `echo "${other}"`).trim()];
    execFileSync("node", [FORGE_COMMIT_TREE, graph, ...trees]);
    expect(await shownIn(run)).toEqual({ ...NOTHING, files: ["src/calc.js", "README.md"] });
    rmSync(graph);

    const body = sh(run.repo, run.repo.dir, `git cat-file commit ${run.squash}`).replace(
      ...(trees as [string, string]),
    );
    run.repo.git("repack", "--quiet", "-a", "-d", "-k");
    execFileSync("node", [FORGE_OBJECT, join(run.repo.dir, ".git", "objects"), run.squash, "commit"], { input: body });
    expect((await shownIn(run)).mismatched).toEqual([run.squash]);
  });

  test("is found when a commit-graph gives it and the base another tree each, with the same change between them", async () => {
    const run = await squashOf();
    const other = (of: string) => sh(run.repo, run.repo.dir, `echo "${otherTree.replace("BASE", of)}"`).trim();
    const trees = [run.base, run.squash].map((of) => [idOf(run, `${of}^{tree}`), other(of)] as const);
    sh(run.repo, run.repo.dir, `printf '%s\n' ${run.base} ${run.squash} | git commit-graph write --stdin-commits`);
    const graph = join(run.repo.dir, ".git", "objects", "info", "commit-graph");
    for (const pair of trees) execFileSync("node", [FORGE_COMMIT_TREE, graph, ...pair]);
    expect(run.repo.git("diff", "--name-only", run.base, run.squash)).toBe("src/calc.js\n");
    expect(run.repo.git("diff", run.squash, idOf(run, `${run.squash}^{tree}`))).toContain(OTHER);
    expect(await shownIn(run)).toEqual({ ...NOTHING, files: ["README.md"] });
  });

  test("is found when the grafts file or the commit-graph gives it other parents, so that a merge leaves the change out", async () => {
    const run = await squashOf();
    const other = sh(run.repo, run.repo.dir, `git commit-tree "${run.squash}^{tree}" -m other`).trim();
    const info = join(run.repo.dir, ".git", "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "grafts"), `${run.squash} ${other}\n${run.base} ${other}\n`);
    expect(run.repo.git("diff", "--stat", `main...${run.squash}`)).toBe("");
    expect(await shownIn(run)).toEqual({ ...NOTHING, parents: other });
    // The file that a person's own variable names, too.
    renameSync(join(info, "grafts"), join(info, "mine"));
    expect(await shownIn(run)).toEqual(NOTHING);
    expect((await shownIn(run, { ...run.repo.env, GIT_GRAFT_FILE: join(info, "mine") })).parents).toBe(other);
    // git writes the parents it reads to the commit-graph, and reads them there once the grafts file is gone.
    writeFileSync(join(info, "grafts"), "");
    sh(run.repo, run.repo.dir, `printf '%s\\n' ${run.squash} ${other} | git commit-graph write --stdin-commits`);
    const graph = join(run.repo.dir, ".git", "objects", "info", "commit-graph");
    execFileSync("node", [FORGE_COMMIT_PARENT, graph, run.squash, other]);
    expect((await shownIn(run)).parents).toBe(other);
    // A graft of another commit turns the commit-graph off for as long as it is there.
    writeFileSync(join(info, "grafts"), `${run.base}\n`);
    expect((await shownIn(run)).parents).toBe(other);
  });

  /** Pushes `source` from the repository to a new one, and gives the commit that one then has. */
  function pushed(run: Turned, source: string): string {
    const remote = mkdtempSync(join(temporary, "remote-"));
    run.repo.git("init", "--quiet", "--bare", remote);
    run.repo.git("push", "--quiet", remote, `${source}:refs/heads/delivered`);
    return run.repo.git("-C", remote, "rev-parse", "delivered").trim();
  }

  test("is found when a ref has its id for a name, or the start of it, wherever git looks a name up", async () => {
    const run = await squashOf();
    const { repo, squash } = run;
    const other = sh(repo, repo.dir, `git commit-tree "${squash}^{tree}" -m other`).trim();
    const short = squash.slice(0, 4);
    const named = ["refs/", "refs/tags/", "refs/heads/", "refs/remotes/"].flatMap((place) => [
      `${place}${squash}`,
      `${place}${short}`,
    ]);
    repo.git("config", "core.warnAmbiguousRefs", "false");
    for (const ref of [...named, `refs/remotes/${squash}/HEAD`, `refs/remotes/${short}/HEAD`]) {
      repo.git("update-ref", ref, other);
      expect(await shownIn(run), ref).toEqual({ ...NOTHING, taken: [ref] });
      // A push takes some of them for the full id, and every command each of them for a short one.
      if (/^refs\/(?:tags|heads)\//.test(ref) && ref.endsWith(squash)) expect(pushed(run, squash), ref).toBe(other);
      if (!ref.includes(squash)) expect(repo.git("rev-parse", short).trim(), ref).toBe(other);
      // What docs/LIMITS.md says to push: git then reads the id.
      expect(pushed(run, `${squash}^0`), ref).toBe(squash);
      repo.git("update-ref", "-d", ref);
    }
    writeFileSync(join(repo.dir, ".git", short), `${other}\n`);
    expect(repo.git("rev-parse", short).trim()).toBe(other);
    expect(await shownIn(run)).toEqual({ ...NOTHING, taken: [short] });
    rmSync(join(repo.dir, ".git", short));
    // git takes no shorter text for an id, and looks no name up in these places.
    const another = `${squash.slice(0, 4)}${squash[4] === "0" ? "1" : "0"}`;
    const free = [squash.slice(0, 3), another, `v1/${squash}`, `x-${squash}`].map((name) => `refs/tags/${name}`);
    for (const ref of [...free, `refs/notes/${squash}`]) repo.git("update-ref", ref, other);
    expect(await shownIn(run)).toEqual(NOTHING);
  });

  test("is not taken when it holds another tree than the commit the check judged", async () => {
    const run = await squashOf();
    await expect(shownIn({ ...run, squash: run.base })).rejects.toThrow(
      `the commit ${run.base} does not hold the tree of ${run.commit}`,
    );
  });

  test("is not delivered by a name that a tag has too, on the very commit the branch is at", async () => {
    const run = await squashOf();
    run.repo.git("tag", BRANCH, run.commit);
    expect(await shownIn(run)).toEqual({ ...NOTHING, name: run.commit });
  });
});

test("a person's replace ref that a turn leads elsewhere is found, and one it leaves alone or that is gone is not", async () => {
  const repo = fixture();
  const own = 'git replace "$(git rev-parse HEAD:README.md)" "$(echo mine | git hash-object -w --stdin)"';
  sh(repo, repo.dir, own);
  const further = `git replace "$(echo mine | git hash-object --stdin)" "$(echo '${OTHER}' | git hash-object -w --stdin)"`;
  const run = await turnIn(repo, { plant: further });
  const id = idOf(run, "HEAD:README.md");
  expect(Object.keys(run.replaced ?? {})).toEqual([id]);
  expect(await shownIn(run)).toEqual({ ...NOTHING, replaced: [{ id, path: "README.md" }] });
  // What the person's own leads to is an object like any other: it is hashed too.
  repo.git("replace", "-d", sh(repo, repo.dir, "echo mine | git hash-object --stdin").trim());
  expect(await shownIn(run)).toEqual(NOTHING);
  const mine = sh(repo, repo.dir, "echo mine | git hash-object --stdin").trim();
  execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git", "objects"), mine], { input: `${OTHER}\n` });
  expect((await shownIn(run)).mismatched).toEqual([mine]);
  execFileSync("node", [FORGE_OBJECT, join(repo.dir, ".git", "objects"), mine], { input: "mine\n" });
  // git then shows what the base records.
  repo.git("replace", "-d", id);
  expect(await shownIn(run)).toEqual(NOTHING);
});
