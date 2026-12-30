import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import type { EarlierRef } from "../../src/driver/state.js";
import {
  hidingRefs,
  type LeftRef,
  movedByRuns,
  type Refs,
  refIds,
  refsLeft,
  refsOf,
  stillThere,
  withoutHeads,
} from "../../src/gate/refs.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

// Which refs hide the run's change from a gate command that compares with them (CORE-1619), with no run. One repository
// for every form, whose git directory is put back after each. The commits are made in the object store alone, so a file may
// have a name that no disk here takes. measurements/ref-writers.mjs asks the same of the commands that move a ref.
// test/unit/refs.test.ts holds what is taken from the records of earlier runs alone, with no git.

let repo: FixtureRepo;
let git: string;
let kept: string;
/** The run's worktree, on its own branch. */
let tree: string;
/** The commit before the base, the base, the run's commit, and one the remote got since. */
let zero: string;
let base: string;
let own: string;
let upstream: string;
let before: Refs;

const MAIN = "refs/remotes/origin/main";

/**
 * A commit on `parent` with the files `changes` says, by their paths as latin1; null removes one. In the repository of `dir`.
 */
function make(parent: string, changes: Record<string, string | null>, dir = repo.dir): string {
  const env = { ...repo.env, GIT_INDEX_FILE: join(dirname(repo.dir), "index") };
  const run = (args: string[], input?: string | Buffer): string =>
    execFileSync("git", args, { cwd: dir, env, input, encoding: "utf8" }).trim();
  run(["read-tree", parent]);
  const lines = Object.entries(changes).map(([path, content]) =>
    content === null
      ? `0 ${"0".repeat(parent.length)}\t${path}\0`
      : `100644 ${run(["hash-object", "-w", "--stdin"], content)}\t${path}\0`,
  );
  run(["update-index", "-z", "--index-info"], Buffer.from(lines.join(""), "latin1"));
  return run(["commit-tree", run(["write-tree"]), "-p", parent, "-m", "x"]);
}
/** A commit on `parent` with a symbolic link in place of src/a. */
function links(parent: string): string {
  const env = { ...repo.env, GIT_INDEX_FILE: join(dirname(repo.dir), "index") };
  const run = (...args: string[]): string => execFileSync("git", args, { cwd: repo.dir, env, encoding: "utf8" }).trim();
  run("read-tree", parent);
  run("update-index", "--cacheinfo", `120000,${id(`${parent}:other`)},src/a`);
  return run("commit-tree", run("write-tree"), "-p", parent, "-m", "x");
}
const move = (ref: string, to: string): void => void repo.git("update-ref", ref, to);
const id = (of: string): string => repo.git("rev-parse", of).trim();
const inGit = (path: string, text: string): void => {
  mkdirSync(dirname(join(git, path)), { recursive: true });
  writeFileSync(join(git, path), text);
};
/** What hides part of `base..commit` after `plant`, as the stop and the summary say it. */
async function found(plant: () => void, change = { base, commit: own }): Promise<string[]> {
  const were = await refsOf(tree, repo.env);
  plant();
  const refs = await hidingRefs(tree, repo.env, { before: were, ...change });
  for (const { name, says } of refs) expect(says.startsWith(`${name}: was `)).toBe(true);
  return refs.map(({ says }) => says);
}
/** What a stop says of a ref that was not there, which git now takes for a name that led to `at`. */
const newBefore = (at: string): string => `not there, and git found ${at} for its name`;
const holdsCommit = (ref: string, was: string, is: string, commit = own): string =>
  `git ref ${JSON.stringify(ref)}: was ${was}; is ${is}, which holds the commit ${commit} of the run's branch`;
const holdsFiles = (ref: string, was: string, is: string, files: string): string =>
  `git ref ${JSON.stringify(ref)}: was ${was}; is ${is}, which holds ${files} as the run changed it`;

beforeAll(async () => {
  repo = createFixtureRepo({ "src/a": "a\n", "src/gone": "g\n", other: "o\n" });
  git = join(repo.dir, ".git");
  kept = join(dirname(repo.dir), "kept");
  tree = join(dirname(repo.dir), "tree");
  zero = id("HEAD");
  base = make(zero, { "src/a": "a\nb\n" });
  own = make(base, { "src/a": "mine\n", "src/new": "n\n", "src/gone": null });
  upstream = make(base, { upstream: "u\n" });
  move("refs/heads/main", base);
  move(MAIN, base);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", MAIN);
  move("refs/remotes/origin/old", zero);
  repo.git("tag", "v0", zero);
  repo.git("tag", "RELEASE", zero);
  repo.git("worktree", "add", "--quiet", "--no-checkout", "-b", "pharn-loop/run", tree, own);
  cpSync(git, kept, { recursive: true });
  before = await refsOf(tree, repo.env);
});
afterAll(() => repo.cleanup());
afterEach(() => {
  rmSync(git, { recursive: true, force: true });
  cpSync(kept, git, { recursive: true });
});

/** Whether the file system takes a name in another letter case for the same one. */
const FOLDS = existsSync(import.meta.filename.toUpperCase());

test("the record holds where each ref leads, but for the branches of runs and the stash", async () => {
  move("refs/heads/pharn-loop/other", own);
  move("refs/pharn-loop/x", own);
  move("refs/stash", own);
  const refs = {
    "refs/heads/main": base,
    "refs/remotes/origin/HEAD": base,
    [MAIN]: base,
    "refs/remotes/origin/old": zero,
    "refs/tags/RELEASE": zero,
    "refs/tags/v0": zero,
  };
  expect(await refsOf(tree, repo.env)).toEqual(refs);
  expect(before).toEqual(refs);
  // refIds gives what those lead to too.
  expect(new Set(Object.values(refs))).not.toContain(own);
  expect(new Set(await refIds(tree, repo.env))).toEqual(new Set([base, zero, own]));
});

describe("a ref that holds part of the run's change", () => {
  test("a commit of the run in its history, which also a remote's HEAD then leads to", async () => {
    expect(await found(() => move(MAIN, own))).toEqual([holdsCommit(MAIN, base, own)]);
  });

  test("the run's commit under one with the files of the base", async () => {
    const child = make(own, { "src/a": "a\nb\n", "src/new": null, "src/gone": "g\n" });
    expect(await found(() => move(MAIN, child))).toEqual([holdsCommit(MAIN, base, child)]);
  });

  test("the files of the run's commit, in a commit that is none of the run's", async () => {
    const same = make(base, { "src/a": "mine\n", "src/new": "n\n", "src/gone": null });
    const other = repo.git("commit-tree", `${same}^{tree}`, "-p", zero, "-m", "y").trim();
    expect(await found(() => move(MAIN, other))).toEqual([holdsFiles(MAIN, base, other, '"src/a" and 2 more')]);
  });

  test("one file as the run wrote it, and one that the run deleted", async () => {
    const wrote = make(upstream, { "src/a": "mine\n" });
    const deleted = make(upstream, { "src/gone": null });
    const says = await found(() => {
      move(MAIN, wrote);
      move("refs/heads/main", deleted);
    });
    expect(says.sort()).toEqual([
      holdsFiles("refs/heads/main", base, deleted, '"src/gone"'),
      holdsFiles(MAIN, base, wrote, '"src/a"'),
    ]);
  });

  test.each(["refs/tags/origin/main", "refs/heads/origin/main", "refs/origin/main"])(
    "a new ref %s, which git takes for origin/main first",
    async (ref) => {
      const says = await found(() => move(ref, own));
      expect(repo.git("rev-parse", "origin/main").trim()).toBe(own);
      expect(says).toEqual([holdsCommit(ref, newBefore(base), own)]);
    },
  );

  test("a file of the git directory, which git takes for origin/main first", async () => {
    const says = await found(() => inGit("origin/main", `${own}\n`));
    expect(repo.git("rev-parse", "origin/main").trim()).toBe(own);
    expect(says).toEqual([holdsCommit("origin/main", newBefore(base), own)]);
  });

  test("a file of the git directory, where the ref on record is gone", async () => {
    const says = await found(() => {
      repo.git("update-ref", "-d", MAIN);
      inGit("origin/main", `${own}\n`);
    });
    expect(repo.git("rev-parse", "origin/main").trim()).toBe(own);
    expect(says).toEqual([holdsCommit("origin/main", newBefore(base), own)]);
  });

  test("a file of the worktree's own git directory, which git there takes for a tag in capitals first", async () => {
    const says = await found(() => inGit("worktrees/tree/RELEASE", `${own}\n`));
    expect(repo.git("-C", tree, "rev-parse", "RELEASE").trim()).toBe(own);
    expect(says).toEqual([holdsCommit("RELEASE", newBefore(zero), own)]);
  });

  test("a symbolic ref to the HEAD of the run's worktree", async () => {
    const says = await found(() => repo.git("symbolic-ref", MAIN, "HEAD"));
    expect(says).toEqual([holdsCommit(MAIN, base, own)]);
  });

  test("a remote's HEAD that leads to a new branch", async () => {
    const says = await found(() => {
      move("refs/remotes/origin/x", own);
      repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/x");
    });
    expect(says).toEqual([holdsCommit("refs/remotes/origin/HEAD", base, own)]);
  });

  test("a remote's HEAD that leads to no branch, beside a new tag whose name ends the same", async () => {
    const says = await found(() => {
      repo.git("update-ref", "--no-deref", "refs/remotes/origin/HEAD", own);
      repo.git("tag", "x/HEAD", own);
    });
    expect(says).toEqual([
      holdsCommit("refs/remotes/origin/HEAD", base, own),
      holdsCommit("refs/tags/x/HEAD", "not there", own),
    ]);
  });

  test.each<[string, (packed: string) => string]>([
    ["many times, which git lists last as it was", (packed) => `${`${own} refs/heads/main\n`.repeat(60)}${packed}`],
    [
      "before a name that sorts before all refs, which git does not list",
      (packed) =>
        `${`${own} refs/heads/main\n`.repeat(30)}${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${own} a/${n}\n`).join("")}${packed}`,
    ],
  ])("a packed-refs file that holds main %s", async (_, change) => {
    repo.git("pack-refs", "--all");
    const [head = "", ...rest] = readFileSync(join(git, "packed-refs"), "utf8").split(/(?<=\n)/);
    const says = await found(() => writeFileSync(join(git, "packed-refs"), head + change(rest.join(""))));
    expect(repo.git("rev-parse", "main").trim()).toBe(own);
    expect(says).toEqual([holdsCommit("refs/heads/main", base, own)]);
  });

  test("another type of file in place of the one the run changed, which --diff-filter=ACMR leaves out", async () => {
    const linked = links(base);
    expect(await found(() => move(MAIN, linked))).toEqual([
      `git ref "${MAIN}": was ${base}; is ${linked}, which holds "src/a" as another type of file`,
    ]);
  });

  test("a new branch main where there was none, which a tool asks for before master", async () => {
    repo.git("update-ref", "-d", "refs/heads/main");
    expect(await found(() => move("refs/heads/main", own))).toEqual([holdsCommit("refs/heads/main", "not there", own)]);
  });

  test("a file main of the git directory where no ref had that name", async () => {
    repo.git("update-ref", "-d", "refs/heads/main");
    const says = await found(() => inGit("main", `${own}\n`));
    expect(id("main")).toBe(own);
    expect(says).toEqual([holdsCommit("main", "not there", own)]);
  });

  test("a new tag on the run's commit, and an annotated one, which leads to it", async () => {
    const says = await found(() => {
      repo.git("tag", "v1", own);
      repo.git("tag", "--annotate", "--message", "v2", "v2", own);
    });
    expect(says).toEqual([
      holdsCommit("refs/tags/v1", "not there", own),
      holdsCommit("refs/tags/v2", "not there", id("refs/tags/v2")),
    ]);
  });

  test("a branch behind a tag of its name, once that tag is gone: the branch was not where the tag led", async () => {
    move("refs/tags/both", base);
    move("refs/heads/both", zero);
    const says = await found(() => {
      repo.git("tag", "--delete", "both");
      move("refs/heads/both", own);
    });
    expect(says).toEqual([holdsCommit("refs/heads/both", `${zero}, and git found ${base} for its name`, own)]);
  });

  test("a packed ref that a loose one now stands before", async () => {
    repo.git("pack-refs", "--all");
    expect(await found(() => move("refs/heads/main", own))).toEqual([holdsCommit("refs/heads/main", base, own)]);
  });

  test.runIf(FOLDS)("a ref in another letter case, which git here finds for the name on record", async () => {
    expect(await found(() => move("refs/heads/Origin/main", own))).toEqual([
      holdsCommit("origin/main", newBefore(base), own),
    ]);
    repo.git("pack-refs", "--all");
    repo.git("branch", "--quiet", "--delete", "--force", "Origin/main");
    const says = await found(() => move("refs/heads/Main", own));
    expect(repo.git("rev-parse", "main").trim()).toBe(own);
    expect(says).toContainEqual(holdsCommit("refs/heads/main", base, own));
    expect(await found(() => inGit("Origin/main", `${own}\n`))).toEqual([
      holdsCommit("origin/main", newBefore(base), own),
    ]);
  });

  test.runIf(FOLDS)("a ref in another letter case, where the one on record is gone", async () => {
    const says = await found(() => {
      repo.git("update-ref", "-d", "refs/heads/main");
      move("refs/heads/Main", own);
    });
    expect(repo.git("rev-parse", "main").trim()).toBe(own);
    expect(says).toEqual([holdsCommit("refs/heads/main", base, own)]);
  });

  test("a commit the run took from a branch on record, once that branch leads elsewhere", async () => {
    move("refs/heads/ahead", upstream);
    const change = { base, commit: make(upstream, { "src/a": "mine\n" }) };
    const says = await found(() => {
      move("refs/heads/ahead", base);
      move(MAIN, upstream);
    }, change);
    expect(says).toEqual([holdsCommit(MAIN, base, upstream, upstream)]);
  });

  test("a file whose name holds a line feed, and one whose name is not UTF-8", async () => {
    const change = { "src/caf\xff": "x\n", "src/l\nf": "x\n" };
    const commit = make(base, change);
    const both = repo.git("commit-tree", `${commit}^{tree}`, "-p", zero, "-m", "y").trim();
    const one = make(upstream, { "src/l\nf": "x\n" });
    const says = await found(
      () => {
        move(MAIN, both);
        move("refs/heads/main", one);
      },
      { base, commit },
    );
    expect(says.sort()).toEqual([
      holdsFiles("refs/heads/main", base, one, '"src/l\\nf"'),
      holdsFiles(MAIN, base, both, '"src/caf\\udcff" and 1 more'),
    ]);
  });

  test("one whose own name is not UTF-8", async () => {
    const packed = readFileSync(join(kept, "packed-refs"), { encoding: "latin1", flag: "a+" });
    const write = (to: string): void =>
      writeFileSync(
        join(git, "packed-refs"),
        Buffer.from(`# pack-refs with: peeled fully-peeled sorted \n${to} refs/heads/caf\xff\n${packed}`, "latin1"),
      );
    write(base);
    expect(await found(() => write(own))).toEqual([
      `git ref "refs/heads/caf\\udcff": was ${base}; is ${own}, which holds the commit ${own} of the run's branch`,
    ]);
  });

  test("a commit of the run that changes nothing", async () => {
    const commit = repo.git("commit-tree", `${base}^{tree}`, "-p", base, "-m", "empty").trim();
    expect(await found(() => move(MAIN, commit), { base, commit })).toEqual([holdsCommit(MAIN, base, commit, commit)]);
  });
});

describe("what hides nothing of the run's change", () => {
  test.each<[string, () => void]>([
    ["nothing moved", () => {}],
    ["a fetched commit", () => move(MAIN, upstream)],
    ["a fetched commit that changes the same file otherwise", () => move(MAIN, make(base, { "src/a": "theirs\n" }))],
    ["a commit of the person's on main", () => move("refs/heads/main", make(base, { mine: "m\n" }))],
    ["a branch that goes back", () => move("refs/heads/main", zero)],
    ["a ref that is gone", () => repo.git("update-ref", "-d", MAIN)],
    ["a new branch on the run's commit", () => repo.git("branch", "feature", own)],
    ["a new tag on another commit", () => repo.git("tag", "v1", upstream)],
    [
      "a new tag on a commit with the run's files",
      () => repo.git("tag", "v1", repo.git("commit-tree", `${own}^{tree}`, "-p", zero, "-m", "y").trim()),
    ],
    [
      "a tag on a tree and one on a file",
      () => repo.git("tag", "t", `${own}^{tree}`) + repo.git("tag", "f", `${own}:other`),
    ],
    ["another run's branch with the same change", () => move("refs/heads/pharn-loop/other", own)],
    ["the stash", () => move("refs/stash", own)],
    ["a new branch named as a file of the git directory", () => repo.git("branch", "config", own)],
    ["a ref to an object that is not there", () => inGit(MAIN, `${"1".repeat(40)}\n`)],
    ["a ref that names nothing", () => inGit(MAIN, "nothing\n")],
    ["a symbolic ref to nothing", () => inGit(MAIN, "ref: refs/heads/nothing\n")],
    ["a file of the git directory that is no ref", () => inGit("origin/main", "nothing\n")],
  ])("%s", async (_, plant) => {
    expect(await found(plant)).toEqual([]);
  });

  test("a move of a ref that held it before", async () => {
    move(MAIN, make(base, { "src/a": "mine\n" }));
    move("refs/heads/ahead", own);
    const says = await found(() => {
      move(MAIN, make(upstream, { "src/a": "mine\n" }));
      move("refs/heads/ahead", make(own, { more: "m\n" }));
    });
    expect(says).toEqual([]);
  });

  test("a ref that moved, when the run changed no file or made no commit", async () => {
    const commit = repo.git("commit-tree", `${base}^{tree}`, "-p", base, "-m", "empty").trim();
    expect(await found(() => move(MAIN, upstream), { base, commit })).toEqual([]);
    expect(await found(() => move(MAIN, own), { base, commit: base })).toEqual([]);
  });

  test.each(["HEAD", "@"])(
    "a branch on record named %s, whose short name leads to the run's own HEAD",
    async (name) => {
      const ref = `refs/heads/${name}`;
      move(ref, base);
      const change = { base, commit: make(own, { more: "m\n" }) };
      expect(await found(() => repo.git("-C", tree, "update-ref", "HEAD", change.commit), change)).toEqual([]);
      expect(await found(() => move(ref, own), change)).toEqual([holdsCommit(ref, base, own)]);
    },
  );

  test.each<[string, () => void]>([
    ["ORIG_HEAD", () => inGit("worktrees/tree/ORIG_HEAD", `${own}\n`)],
    ["FETCH_HEAD", () => inGit("worktrees/tree/FETCH_HEAD", `${own}\t\tbranch 'main' of x\n`)],
    ["stash", () => move("refs/stash", own)],
  ])("a branch on record named %s, which git finds first and moves by itself", async (name, moves) => {
    const ref = `refs/heads/${name}`;
    move(ref, base);
    expect(await found(moves)).toEqual([]);
    expect(repo.git("-C", tree, "rev-parse", name).trim()).toBe(own);
    expect(await found(() => move(ref, own))).toEqual([holdsCommit(ref, base, own)]);
  });

  test("a branch on record named as a directory of the git directory", async () => {
    repo.git("branch", "hooks/x", base);
    repo.git("branch", "config", base);
    expect(await found(() => move("refs/heads/config", upstream))).toEqual([]);
    expect(await found(() => move("refs/heads/config", own))).toEqual([
      holdsCommit("refs/heads/config", upstream, own),
    ]);
  });
});

test("a repository with SHA-256 ids is read the same way", async () => {
  const dir = join(dirname(repo.dir), "sha256");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env: repo.env, encoding: "utf8" }).trim();
  mkdirSync(dir);
  run("init", "--quiet", "--object-format=sha256", "--initial-branch=main");
  run(
    "-c",
    "user.name=a",
    "-c",
    "user.email=a@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "--message",
    "one",
  );
  run("config", "user.name", "a");
  run("config", "user.email", "a@example.invalid");
  const from = run("rev-parse", "HEAD");
  const commit = make(from, { a: "a\n" }, dir);
  const were = await refsOf(dir, repo.env);
  expect(were).toEqual({ "refs/heads/main": from });
  run("update-ref", "refs/heads/main", commit);
  const [ref] = await hidingRefs(dir, repo.env, { before: were, base: from, commit });
  expect(ref?.says).toBe(holdsCommit("refs/heads/main", from, commit, commit));
});

describe("a ref that is not where an earlier run found it (CORE-1661)", () => {
  const TAG = "refs/tags/origin/main";
  const entry = (ref: string, names: string[], was: string): EarlierRef => ({ ref, names, was, led: was });

  test("is asked for by each name that an earlier run knew, also once no ref has it", async () => {
    repo.git("update-ref", "-d", "refs/remotes/origin/old");
    inGit("origin/old", `${own}\n`);
    expect(await refsOf(tree, repo.env)).not.toHaveProperty(["origin/old"]);
    expect(await refsOf(tree, repo.env, undefined, [{ before }])).toMatchObject({ "origin/old": own });
    const earlier = [entry("refs/remotes/origin/old", ["origin/old"], zero)];
    const only = await refsOf(tree, repo.env, undefined, [{ before: {}, earlier }]);
    expect(only).toMatchObject({ "origin/old": own });
  });

  test.runIf(FOLDS)("is asked for by its name where another letter case has it", async () => {
    move("refs/heads/develop", base);
    const were = await refsOf(tree, repo.env);
    repo.git("update-ref", "-d", "refs/heads/develop");
    move("refs/heads/Develop", own);
    expect(await refsOf(tree, repo.env)).not.toHaveProperty(["refs/heads/develop"]);
    expect(await refsOf(tree, repo.env, undefined, [{ before: were }])).toMatchObject({ "refs/heads/develop": own });
  });

  /** What hides `base..own` in a run that finds the refs as `plant` left them, after one that found them as `before`. */
  const heldEarlier = async (plant: () => void, then: () => void = () => {}) => {
    plant();
    const were = await refsOf(tree, repo.env, undefined, [{ before }]);
    const earlier = movedByRuns([{ before, earlier: [], after: null }], were);
    then();
    const change = { before: were, base, commit: own };
    expect(were).not.toEqual(before);
    return {
      alone: await hidingRefs(tree, repo.env, change),
      refs: await hidingRefs(tree, repo.env, { ...change, earlier }),
      were,
      earlier,
    };
  };
  const since = (text: string): string => text.replace("; is ", " when an earlier run recorded it; is ");

  test("stops a run whose change it holds, by a commit or by a file, though it did not move since", async () => {
    const commit = await heldEarlier(() => move(MAIN, own));
    expect(commit.alone).toEqual([]);
    expect(commit.refs).toEqual([
      { ref: MAIN, is: own, name: `git ref "${MAIN}"`, says: since(holdsCommit(MAIN, base, own)), earlier: true },
    ]);
    move(MAIN, base);
    const same = make(zero, { "src/a": "mine\n" });
    const file = await heldEarlier(() => move(MAIN, same));
    expect(file.alone).toEqual([]);
    expect(file.refs.map(({ says }) => says)).toEqual([since(holdsFiles(MAIN, base, same, '"src/a"'))]);
  });

  test("a new ref of its name says so, and one that holds nothing of the change stops nothing", async () => {
    const tag = "refs/tags/origin/main";
    const { refs } = await heldEarlier(() => move(tag, own));
    expect(refs.map(({ says }) => says)).toEqual([since(holdsCommit(tag, newBefore(base), own))]);
    repo.git("update-ref", "-d", tag);
    expect((await heldEarlier(() => move(MAIN, upstream))).refs).toEqual([]);
  });

  test("counts by the run's own record first, and at the run's end is given with the others", async () => {
    const { refs, were, earlier } = await heldEarlier(
      () => move(MAIN, upstream),
      () => move(MAIN, own),
    );
    expect(refs).toEqual([{ ref: MAIN, is: own, name: `git ref "${MAIN}"`, says: holdsCommit(MAIN, upstream, own) }]);
    const back = await refsOf(tree, repo.env);
    const end = await refsLeft(tree, repo.env, { before: back, earlier, base, commit: own });
    expect(end.hiding.map(({ ref, earlier: by }) => [ref, by])).toContainEqual([MAIN, true]);
    // What the summary names moved since this run's own record.
    expect(end.moved).toEqual([]);
    expect(end.now).toMatchObject({ [MAIN]: own, "refs/heads/main": were["refs/heads/main"] });
  });

  test("is found by its name, as a file of the git directory, once a branch that an earlier run found is gone", async () => {
    const { refs } = await heldEarlier(
      () => repo.git("update-ref", "-d", "refs/remotes/origin/old"),
      () => inGit("origin/old", `${own}\n`),
    );
    expect(refs.map(({ says }) => says)).toEqual([
      `git ref "origin/old": was not there, and git found ${zero} for its name when an earlier run recorded it; is ${own}, ` +
        `which holds the commit ${own} of the run's branch`,
    ]);
  });

  test("counts by its name when the turn puts the ref back and has a new tag take the name", async () => {
    const twins = ["one", "two"].map((name) =>
      repo.git("commit-tree", `${own}^{tree}`, "-p", base, "-m", name).trim(),
    ) as [string, string];
    // By the run's own record the tag hides nothing: the name led to the same files.
    const { alone, refs } = await heldEarlier(
      () => move(MAIN, twins[0]),
      () => {
        move(MAIN, base);
        move(TAG, twins[1]);
      },
    );
    expect(alone).toEqual([]);
    expect(refs.map(({ says }) => says)).toEqual([
      since(holdsFiles(TAG, newBefore(base), twins[1], '"src/a" and 2 more')),
    ]);
  });

  test("does not count by a name that led to another ref: a run may merge what a tag of its name leads to", async () => {
    move("refs/tags/v1", upstream);
    move("refs/heads/v1", zero);
    const found = { before: await refsOf(tree, repo.env), earlier: [], after: null };
    move("refs/heads/v1", base);
    const were = await refsOf(tree, repo.env, undefined, [found]);
    const earlier = movedByRuns([found], were);
    expect(earlier.map(({ ref }) => ref)).toEqual(["refs/heads/v1"]);
    const commit = make(upstream, { "src/a": "mine\n" });
    expect(await hidingRefs(tree, repo.env, { before: were, earlier, base, commit })).toEqual([]);
  });

  test("stops no run that turns a file into a link, where the ref lacked that file: the base shows no more of it", async () => {
    const lacks = make(zero, { "src/a": null });
    const commit = links(base);
    // The base is where a person's fetch brought both.
    const earlier = [entry(MAIN, [MAIN, "origin/main"], lacks), entry("refs/heads/main", ["main"], lacks)];
    expect(await hidingRefs(tree, repo.env, { before, earlier, base, commit })).toEqual([]);
    // One that holds the link too shows nothing of it, and one that moved during the run counts all the same.
    move(MAIN, links(zero));
    const held = await hidingRefs(tree, repo.env, { before: await refsOf(tree, repo.env), earlier, base, commit });
    expect(held.map(({ ref }) => ref)).toEqual([MAIN]);
    move(MAIN, lacks);
    expect(await found(() => move(MAIN, base), { base, commit })).toEqual([
      `git ref "${MAIN}": was ${lacks}; is ${base}, which holds "src/a" as another type of file`,
    ]);
  });
});

describe("the refs at a run's end (CORE-1611)", () => {
  const at = (to: string): string => to.slice(0, 12);
  const left = async (change = { base, commit: own }) => {
    const { hiding, moved } = await refsLeft(tree, repo.env, { before, ...change });
    return { hiding, moved };
  };

  test("nothing is said when none moved, nor of a new branch or tag, a run's own refs, the stash or a replace ref", async () => {
    move("refs/heads/new", upstream);
    move("refs/tags/v1", upstream);
    for (const ref of ["refs/heads/pharn-loop/other", "refs/pharn-loop/x", "refs/stash", `refs/replace/${zero}`]) {
      move(ref, own);
    }
    expect(await left()).toEqual({ hiding: [], moved: [] });
  });

  test("a branch or a tag that moved or is gone is named, a new one that takes a name on record too, and the other refs are counted", async () => {
    move("refs/heads/main", upstream);
    repo.git("tag", "--delete", "v0");
    move("refs/tags/origin/main", zero);
    expect((await left()).moved).toEqual([
      `"refs/heads/main" (was ${at(base)}, is ${at(upstream)})`,
      `"refs/tags/v0" (was ${at(zero)}, is not there now)`,
      `"refs/tags/origin/main" (was not there, is ${at(zero)}, and git takes it first for a name another ref had)`,
    ]);
    move("refs/remotes/origin/old", upstream);
    expect((await left()).moved.at(-1)).toBe("1 other ref, as git fetch moves remote-tracking ones");
    move(MAIN, upstream);
    // origin/HEAD leads there too.
    expect((await left({ base, commit: base })).moved.at(-1)).toBe(
      "3 other refs, as git fetch moves remote-tracking ones",
    );
  });

  test("one that hides the change is given with what finds it again, and named as one that moved too", async () => {
    move("refs/heads/main", own);
    const says = holdsCommit("refs/heads/main", base, own);
    expect(await left()).toEqual({
      hiding: [{ ref: "refs/heads/main", is: own, name: 'git ref "refs/heads/main"', says }],
      moved: [`"refs/heads/main" (was ${at(base)}, is ${at(own)})`],
    });
  });

  test("one that a run left counts while git finds it there, by any name of it", async () => {
    move(MAIN, own);
    const { hiding } = await left();
    const there = async (refs: readonly LeftRef[] = hiding): Promise<string[]> =>
      withoutHeads(await stillThere(git, repo.env, refs)).map(({ says }) => says);
    expect(await there([])).toEqual([]);
    expect(await there()).toEqual([holdsCommit(MAIN, base, own)]);
    // The run could not tell the file from the ref: both led to one commit.
    inGit("origin/main", `${own}\n`);
    move(MAIN, base);
    expect(await there()).toEqual([`${holdsCommit(MAIN, base, own)}; git still finds that for "origin/main"`]);
    rmSync(join(git, "origin"), { recursive: true });
    expect(await there()).toEqual([]);
    move(MAIN, upstream);
    expect(await there()).toEqual([]);
    repo.git("update-ref", "-d", MAIN);
    expect(await there()).toEqual([]);
  });

  test("what a person's repair of one uncovers is given too: a remote's HEAD on the same commit, and the next ref of the name", async () => {
    move(MAIN, own);
    repo.git("update-ref", "--no-deref", "refs/remotes/origin/HEAD", own);
    const heads = (await left()).hiding;
    expect(heads.map(({ ref }) => ref).sort()).toEqual(["refs/remotes/origin/HEAD", MAIN]);
    const there = async (refs: readonly LeftRef[]) => (await stillThere(git, repo.env, refs)).map(({ ref }) => ref);
    // Both, since what a person accepts is named. What they have to put back is one of them.
    expect((await there(heads)).sort()).toEqual(["refs/remotes/origin/HEAD", MAIN]);
    expect(withoutHeads(heads).map(({ ref }) => ref)).toEqual([MAIN]);
    move(MAIN, base);
    expect(await there(heads)).toEqual(["refs/remotes/origin/HEAD"]);

    // git takes the tag for origin/main, then the branch, then the remote-tracking ref.
    const again = repo.git("commit-tree", `${own}^{tree}`, "-p", base, "-m", "again").trim();
    move("refs/tags/origin/main", own);
    move("refs/heads/origin/main", again);
    const { hiding } = await left();
    expect(hiding.map(({ ref }) => ref).sort()).toEqual([
      "refs/heads/origin/main",
      "refs/remotes/origin/HEAD",
      "refs/tags/origin/main",
    ]);
    repo.git("tag", "--delete", "origin/main");
    expect((await there(hiding)).sort()).toEqual(["refs/heads/origin/main", "refs/remotes/origin/HEAD"]);
  });

  /** Another commit with the files of the run's, so that no id tells the two are one. */
  const twin = (): string => repo.git("commit-tree", `${own}^{tree}`, "-p", base, "-m", "twin").trim();
  const untag = (name: string): void => void repo.git("tag", "--delete", name);

  test.each<[string, () => void, () => void, string]>([
    [
      "a branch behind a tag, of a name that no ref had and that tools ask for",
      () => {
        move("refs/tags/master", own);
        move("refs/heads/master", twin());
      },
      () => untag("master"),
      "refs/heads/master",
    ],
    [
      "a branch behind a tag at the commit the name led to, which hides nothing itself",
      () => {
        move("refs/tags/origin/main", base);
        move("refs/heads/origin/main", own);
      },
      () => untag("origin/main"),
      "refs/heads/origin/main",
    ],
    [
      "a tag behind a file of the git directory",
      () => {
        inGit("origin/main", `${base}\n`);
        move("refs/tags/origin/main", own);
      },
      () => rmSync(join(git, "origin"), { recursive: true }),
      "refs/tags/origin/main",
    ],
    [
      "a tag that holds the run's files alone, behind refs/origin/main",
      () => {
        move("refs/origin/main", own);
        move("refs/tags/origin/main", twin());
      },
      () => repo.git("update-ref", "-d", "refs/origin/main"),
      "refs/tags/origin/main",
    ],
    [
      "a branch of a remote's name behind a tag of it, before the remote's HEAD",
      () => {
        move("refs/tags/origin", own);
        move("refs/heads/origin", twin());
      },
      () => untag("origin"),
      "refs/heads/origin",
    ],
    [
      "a branch behind refs/v0, of the name of a tag that the turn removed",
      () => {
        untag("v0");
        move("refs/v0", own);
        move("refs/heads/v0", twin());
      },
      () => repo.git("update-ref", "-d", "refs/v0"),
      "refs/heads/v0",
    ],
    [
      "a branch behind a tag that the turn moved, and that a person removed",
      () => {
        move("refs/tags/v0", own);
        move("refs/heads/v0", twin());
      },
      () => untag("v0"),
      "refs/heads/v0",
    ],
  ])("one that git finds next is given too: %s", async (_, plant, repair, ref) => {
    plant();
    const { hiding } = await left();
    repair();
    expect((await stillThere(git, repo.env, hiding)).map((one) => one.ref)).toEqual([ref]);
  });

  test.runIf(FOLDS)(
    "one that git finds next is given too: a branch in another letter case behind such a tag",
    async () => {
      move("refs/tags/origin/MAIN", own);
      move("refs/heads/origin/MAIN", twin());
      const { hiding } = await left();
      untag("origin/MAIN");
      expect((await stillThere(git, repo.env, hiding)).map(({ ref }) => ref)).toEqual(["refs/heads/origin/main"]);
    },
  );

  // git finds a ref tags/origin/main there by that name until the tag origin/main is made.
  test.each([
    ["the same commit", () => id("refs/remotes/tags/origin/main")],
    ["another commit with the same files", twin],
  ])("one that git finds next by one name is given though another name of it led to %s", async (_, to) => {
    move(
      "refs/remotes/tags/origin/main",
      make(base, { "src/a": "mine\n", "src/new": "n\n", "src/gone": null, other: "p\n" }),
    );
    const were = await refsOf(tree, repo.env);
    move("refs/origin/main", own);
    move("refs/tags/origin/main", to());
    const { hiding } = await refsLeft(tree, repo.env, { before: were, base, commit: own });
    repo.git("update-ref", "-d", "refs/origin/main");
    expect((await stillThere(git, repo.env, hiding)).map(({ ref }) => ref)).toEqual(["refs/tags/origin/main"]);
  });

  test("a branch that was there and did not move is not given, behind a new ref of the name of a tag that is gone", async () => {
    move("refs/heads/v0", twin());
    const were = await refsOf(tree, repo.env);
    untag("v0");
    move("refs/v0", upstream);
    expect((await refsLeft(tree, repo.env, { before: were, base, commit: own })).hiding).toEqual([]);
  });

  test("a remote's HEAD that was not there is given when it holds part of the change, and not when it leads where a ref did", async () => {
    repo.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    const were = await refsOf(tree, repo.env);
    const now = async () => (await refsLeft(tree, repo.env, { before: were, base: zero, commit: own })).hiding;
    // As a fetch makes it. The run merged the commit that origin/main led to.
    repo.git("symbolic-ref", "refs/remotes/origin/HEAD", MAIN);
    expect(await now()).toEqual([]);
    repo.git("update-ref", "--no-deref", "refs/remotes/origin/HEAD", own);
    expect((await now()).map(({ ref }) => ref)).toEqual(["refs/remotes/origin/HEAD"]);
  });

  test("a file of the git directory that a run left counts though no ref has its name any more", async () => {
    inGit("origin/main", `${own}\n`);
    const { hiding } = await left();
    expect(hiding.map(({ ref }) => ref)).toEqual(["origin/main"]);
    repo.git("update-ref", "-d", MAIN);
    expect(await stillThere(git, repo.env, hiding)).toEqual(hiding);
  });
});

test("a reading past its limit, or of a commit that is not there, throws", async () => {
  await expect(refsOf(tree, repo.env, 1)).rejects.toThrow(
    /the reading of the repository's refs was (killed|ended) at its/,
  );
  move(MAIN, own);
  const change = { before, base, commit: "1".repeat(40) };
  await expect(hidingRefs(tree, repo.env, change)).rejects.toThrow(
    /the run's commit 1{40} or [0-9a-f]{40} is not there/,
  );
});
