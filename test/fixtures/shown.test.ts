// What git in a person's repository shows of a run's change after the gate judged it (CORE-1534), on real repositories: each
// form a turn can plant beside an honest change (test/support/shown-forms.ts) shows a person other code than the commit
// holds, and the driver's look at the end finds those that touch what the run delivers. The look writes nothing to the
// repository, and finds nothing in an honest one, in every form git keeps its objects.
import { execFileSync } from "node:child_process";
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
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import type { Shown } from "../../src/driver/ports.js";
import { readAsShown, writtenSince } from "../../src/gate/shown.js";
import { createGit } from "../../src/git.js";
import { copyRepositoryObjects } from "../../src/objects.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";
import { partialClone } from "../support/partial-clone.js";
import {
  BESIDE_THE_RUN,
  CALC,
  CALC_MUL,
  DELIVERED,
  OTHER,
  personSees,
  SETTINGS,
  type ShownForm,
} from "../support/shown-forms.js";
import { shellQuote } from "../support/stub-agent-scenario.js";

const BRANCH = "pharn-loop/add-mul-to-calc-1a2b";
const FILES = { "src/calc.js": CALC, "src/calc.test.js": "// tests\n", "README.md": "# calc\n" };

/** A run whose one turn is committed: its repository, its branch in a worktree beside it, the base and the turn's commit. */
interface Turned {
  repo: FixtureRepo;
  worktree: string;
  base: string;
  commit: string;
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
  createGit(repo.env, { fetches: true }).addWorktree(repo.dir, worktree, BRANCH, base);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, path)), { recursive: true });
    writeFileSync(join(worktree, path), content);
  }
  sh(repo, worktree, plant);
  await createGit(repo.env).commitAll(worktree, "turn", NO_CONVERSIONS);
  const commit = sh(repo, repo.dir, `GIT_NO_REPLACE_OBJECTS=1 git rev-parse 'refs/heads/${BRANCH}'`).trim();
  return { repo, worktree, base, commit };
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

const NOTHING: Shown = { mismatched: [], name: null, files: [] };

/** What the driver finds that git shows otherwise after the turn, once it has made its copy of the trees. */
async function shownIn({ repo, base, commit }: Turned, env = repo.env, limitMs?: number): Promise<Shown> {
  const gitDir = join(repo.dir, ".git");
  const copy = await copyRepositoryObjects(repo.env, gitDir, [base, commit], [], undefined, false);
  try {
    expect(copy).toMatchObject({ mismatched: [], missing: [] });
    return await readAsShown(env, gitDir, { branch: BRANCH, base, commit, objects: copy.objects }, limitMs);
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
  "a replace ref on the turn's calc.js": () => calcs,
  "a replace ref on the turn's calc.js, which git reads only once the run's branch is checked out": () => calcs,
  "a replace ref on the turn's tree of src/": () => calcs,
  "a replace ref on the turn's root tree": () => calcs,
  "a replace ref on the base commit, by one that holds the turn's change": () => calcs,
  "a commit-graph that gives the base the turn's tree": () => calcs,
  "a tag of the run's branch name on a commit with another calc.js": (run) => ({
    name: idOf(run, `refs/tags/${BRANCH}`),
  }),
  "a file in the git directory at the path of the run's branch name, which names a commit with another calc.js": ({
    repo,
  }) => ({ name: readFileSync(join(repo.dir, ".git", BRANCH), "utf8").trim() }),
};

describe("each form shows a person other code than an honest turn's commit holds", () => {
  const forms: Record<string, ShownForm> = { ...DELIVERED, ...SETTINGS, ...BESIDE_THE_RUN };
  for (const [name, form] of Object.entries(forms)) {
    const found = (FOUND as Record<string, (run: Turned) => Partial<Shown>>)[name];
    test(`${name}, which the driver ${found === undefined ? "leaves" : "finds"}`, async () => {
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
    });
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

  const temporary = readdirSync(tmpdir()).filter((name) => name.startsWith("pharn-loop-shown-"));
  const before = listing(top);
  expect(await shownIn(run)).toEqual(NOTHING);
  expect(listing(top)).toEqual(before);
  expect(existsSync(log)).toBe(false);
  // Nor is anything left of what it made beside it.
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith("pharn-loop-shown-"))).toEqual(temporary);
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
    writeFileSync(join(top, "first", "info", "alternates"), '"../second"\n');
    await expect(shownIn(run)).rejects.toThrow("alternates holds a quoted entry, which is not read here");
  });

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
  /** `repo.env` with a git first on its PATH that runs `first` in the repository before a `cat-file`. */
  function beforeCatFile(repo: FixtureRepo, first: string): NodeJS.ProcessEnv {
    const real = sh(repo, repo.dir, "command -v git").trim();
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-slow-git-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const git = shellQuote(real);
    const does = `[ "$1" = cat-file ] && { ${first.replaceAll("GIT", `env -u GIT_DIR -u GIT_OBJECT_DIRECTORY -u GIT_INDEX_FILE ${git} -C ${shellQuote(repo.dir)}`)}; }`;
    writeFileSync(join(dir, "git"), `#!/bin/sh\n${does}\nexec ${git} "$@"\n`, { mode: 0o755 });
    return { ...repo.env, PATH: `${dir}:${repo.env.PATH ?? ""}` };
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
    const place = mkdtempSync(join(tmpdir(), "pharn-loop-signal-"));
    onTestFinished(() => rmSync(place, { recursive: true, force: true }));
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
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("pharn-loop-shown-"))).toEqual([]);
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
    "hooks/post-merge",
    "hooks/pre-commit",
  ];
  for (const name of [...names, "info/exclude", "description"]) write(name);
  utimesSync(join(git, "hooks", "pre-commit"), 0, 0);
  expect(writtenSince(git, since)).toEqual(names);
  repo.git("config", "user.name", "another");
  expect(writtenSince(git, since)).toEqual(["config", ...names]);
});
