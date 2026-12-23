// The git a run is driven with fetches nothing (CORE-1381): git gets an object the repository lacks from the promisor
// remote its configuration names, through a transport that configuration names too, and an agent turn can write both. Each
// case below has git start a program that way, with git as it is here and with one that does not know GIT_NO_LAZY_FETCH.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { newRunId } from "../../src/driver/run-id.js";
import { createGit, gitProgram, gitVersionOf } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

/** An id no repository holds. */
const NOWHERE = "d".repeat(40);

interface Planted {
  repo: FixtureRepo;
  /** The file the planted program makes. */
  ran: string;
  /** The planted program, by its path: it makes `ran` and fails. */
  program: string;
}

/** A repository of one file, a.txt, and a program that leaves a mark when git starts it. */
function planted(): Planted {
  const repo = createFixtureRepo({ "a.txt": "a\n" });
  onTestFinished(repo.cleanup);
  const top = dirname(repo.dir);
  const ran = join(top, "ran");
  const program = join(top, "transport");
  writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
  return { repo, ran, program };
}

/** Removes the object `name` names from the repository at `dir`, where it is a loose one. */
function loses(repo: FixtureRepo, dir: string, name: string): void {
  const id = repo.git("-C", dir, "rev-parse", "--verify", name).trim();
  const objects = repo.git("-C", dir, "rev-parse", "--path-format=absolute", "--git-path", "objects").trim();
  rmSync(join(objects, id.slice(0, 2), id.slice(2)));
}

/**
 * `env` with a git first on its PATH that drops GIT_NO_LAZY_FETCH and runs the git found there: it stands for one older
 * than 2.45.1, back to the oldest the driver runs, which does not know that variable.
 */
function withOlderGit(repo: FixtureRepo): NodeJS.ProcessEnv {
  const bin = join(dirname(repo.dir), "older");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\nunset GIT_NO_LAZY_FETCH\nexec '${gitProgram(repo.env)}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { ...repo.env, PATH: `${bin}${delimiter}${repo.env.PATH}` };
}

/**
 * The settings by which a fetch from the promisor remote `x` starts `program`, by what starts it, and the minor version
 * of the first git 2 that starts it, when that is not every git the driver runs.
 */
const TRANSPORTS: [name: string, settings: (program: string) => Record<string, string>, since?: number][] = [
  ["remote.x.uploadpack", (program) => ({ "remote.x.url": ".", "remote.x.uploadpack": program })],
  ["a remote helper", (program) => ({ "remote.x.url": `ext::${program}`, "protocol.ext.allow": "always" })],
  ["core.sshCommand", (program) => ({ "remote.x.url": "ssh://host.invalid/x", "core.sshCommand": program })],
  [
    // git fetch reads it before it asks whether a transport is allowed.
    "a credential helper, for the proxy of fetch.bundleURI",
    (program) => ({
      "remote.x.url": ".",
      "remote.x.uploadpack": "false",
      "fetch.bundleURI": "http://127.0.0.1:9/bundle",
      "http.proxy": "http://user@127.0.0.1:9",
      "credential.helper": program,
    }),
    40,
  ],
];

/** True when the git of `repo` is 2.`minor` or later. */
function isGitSince(repo: FixtureRepo, minor: number): boolean {
  const [major = 0, own = 0] = (gitVersionOf(repo.git("--version")) ?? "").split(".").map(Number);
  return major > 2 || (major === 2 && own >= minor);
}

describe.each(TRANSPORTS)("a program the repository names as %s", (_, settings, since = 0) => {
  /** A repository that lacks the content of a.txt, whose promisor remote's fetch starts the program. */
  const lacking = (): Planted => {
    const made = planted();
    made.repo.git("config", "remote.x.promisor", "true");
    for (const [key, value] of Object.entries(settings(made.program))) made.repo.git("config", key, value);
    loses(made.repo, made.repo.dir, "HEAD:a.txt");
    return made;
  };

  test("runs when git may fetch, as in `run` before the first turn", () => {
    const { repo, ran } = lacking();
    expect(() => createGit(repo.env, { fetches: true }).showFile(repo.dir, "HEAD", "a.txt")).toThrow();
    // An older git does not read the setting that starts it.
    expect(existsSync(ran)).toBe(isGitSince(repo, since));
  });

  test("does not run otherwise: the object is missing", () => {
    const { repo, ran } = lacking();
    expect(() => createGit(repo.env).showFile(repo.dir, "HEAD", "a.txt")).toThrow(/cat-file blob/);
    expect(existsSync(ran)).toBe(false);
  });

  test("does not run with a git that does not know GIT_NO_LAZY_FETCH either", () => {
    const { repo, ran } = lacking();
    expect(() => createGit(withOlderGit(repo)).showFile(repo.dir, "HEAD", "a.txt")).toThrow(/cat-file blob/);
    expect(existsSync(ran)).toBe(false);
  });
});

test("a tree id fetches nothing, for attributes the configuration names in an object nothing holds", () => {
  const { repo, ran, program } = planted();
  const tree = repo.git("rev-parse", "HEAD^{tree}").trim();
  const settings = { promisor: "true", url: ".", uploadpack: program };
  for (const [key, value] of Object.entries(settings)) repo.git("config", `remote.x.${key}`, value);
  repo.git("config", "attr.tree", NOWHERE);
  // Written again with the same bytes: git hashes it, and reads its attributes.
  writeFileSync(join(repo.dir, "a.txt"), "a\n");
  expect(createGit(repo.env).tree(repo.dir)).toBe(tree);
  expect(createGit(withOlderGit(repo)).tree(repo.dir)).toBe(tree);
  expect(existsSync(ran)).toBe(false);
});

test("the checkout of a submodule the run moved fetches nothing: an object it lacks fails the round", () => {
  const { repo, ran, program } = planted();
  const lib = createFixtureRepo({ "lib.txt": "lib\n" });
  onTestFinished(lib.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add lib");
  const root = join(dirname(repo.dir), "worktrees", newRunId());
  repo.git("worktree", "add", "--quiet", "--detach", root);
  repo.git("-C", root, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet");
  const inLib = join(root, "lib");
  writeFileSync(join(inLib, "lib.txt"), "moved\n");
  const as = ["-c", "user.name=agent", "-c", "user.email=agent@example.invalid"];
  repo.git("-C", inLib, ...as, "commit", "--quiet", "--all", "--message", "move lib");
  repo.git("-C", root, ...as, "commit", "--quiet", "--all", "--message", "record it");
  repo.git("-C", inLib, "config", "remote.origin.promisor", "true");
  repo.git("-C", inLib, "config", "remote.origin.uploadpack", program);
  loses(repo, inLib, "HEAD:lib.txt");
  const request = { keep: [], before: "HEAD~1", setAside: false };
  for (const env of [repo.env, withOlderGit(repo)]) {
    expect(() => createGit(env).checkOutAlone(join(repo.dir, ".git"), root, request)).toThrow(/read-tree --reset/);
    expect(existsSync(ran)).toBe(false);
  }
});

test("the read of a checked-out submodule's files fetches nothing: a commit it lacks leaves it named (CORE-1368)", () => {
  const { repo, ran, program } = planted();
  const lib = createFixtureRepo({ "lib.txt": "lib\n" });
  onTestFinished(lib.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.dir, "lib");
  repo.git("commit", "--quiet", "--message", "add lib");
  const inLib = join(repo.dir, "lib");
  expect(createGit(repo.env).alteredSubmodules(repo.dir, "HEAD")).toEqual({});
  repo.git("-C", inLib, "config", "remote.origin.promisor", "true");
  repo.git("-C", inLib, "config", "remote.origin.uploadpack", program);
  loses(repo, inLib, "HEAD");
  for (const env of [repo.env, withOlderGit(repo)]) {
    expect(Object.keys(createGit(env).alteredSubmodules(repo.dir, "HEAD"))).toEqual(["lib"]);
    expect(existsSync(ran)).toBe(false);
  }
  // A git that may fetch starts the program: the reads above are ones that would.
  createGit(repo.env, { fetches: true }).alteredSubmodules(repo.dir, "HEAD");
  expect(existsSync(ran)).toBe(true);
});
