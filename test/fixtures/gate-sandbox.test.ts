// The gate's sandbox on this platform (CORE-1352): sandbox-exec on macOS, bubblewrap on Linux, set up as the gate port
// sets it up, around commands run in a real work tree. measurements/gate-directory-moves.md has the whole table.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { FileStats } from "../../src/driver/ports.js";
import {
  MAX_PINNED_DIRECTORIES,
  pinnedDirectories,
  pinnedPaths,
  profileProblem,
  type Sandboxed,
  sandboxed,
  sandboxProblem,
} from "../../src/gate/sandbox.js";
import { fileStats } from "../../src/gate/writes.js";
import { createGit } from "../../src/git.js";
import { hostSandbox } from "../support/driver-harness.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

const sandbox = hostSandbox();
/** What a refused rename says: macOS's sandbox refuses it, and on Linux the directory is a mount point. */
const REFUSED = process.platform === "darwin" ? "Operation not permitted" : "Device or resource busy";

/** A work tree with src/calc.js and src/deep/x.js committed, and the stats the driver takes before a gate command. */
function workTree(): { root: string; stats: FileStats } {
  const repo = createFixtureRepo({ "src/calc.js": "exports.sub = (a, b) => a - b;\n", "src/deep/x.js": "x\n" });
  onTestFinished(repo.cleanup);
  return { root: repo.dir, stats: fileStats(createGit(repo.env), { root: repo.dir }) };
}

/** Runs `script` with sh in `root`, in the sandbox that pins what `stats` names, and removes what it set up. */
function inSandbox(root: string, stats: FileStats, script: string) {
  const made = sandboxed(sandbox, { cwd: root, pinned: stats, argv: ["sh", "-c", script] });
  if ("spawnError" in made) throw new Error(made.spawnError);
  try {
    return spawnSync(made.argv[0], made.argv.slice(1), { cwd: root, encoding: "utf8" });
  } finally {
    made.remove();
  }
}

describe(`the gate's sandbox on ${process.platform}`, () => {
  test("starts here", () => {
    const { root } = workTree();
    expect(sandboxProblem(sandbox, root)).toBeNull();
  });

  test("a file or a directory made, renamed and removed beside the code, and a report in the root, are let through", () => {
    const { root, stats } = workTree();
    const ran = inSandbox(
      root,
      stats,
      "set -e; echo x > src/x.tmp; mv src/x.tmp src/y.tmp; rm src/y.tmp; mkdir src/tmp; rmdir src/tmp; " +
        "mv src/calc.js src/calc.bak; mv src/calc.bak src/calc.js; mkdir coverage; echo r > coverage/lcov.info; " +
        "rm -r coverage; echo x > src/calc.js.tmp; mv src/calc.js.tmp src/calc.js",
    );
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
  });

  test.each([
    ["src moved away", "mv src src.bak"],
    ["a directory below it moved away", "mv src/deep src/deep.bak"],
    ["a directory below it removed with its files", "rm -r src/deep"],
    ["the root moved away", 'cd .. && mv "$OLDPWD" "$OLDPWD.bak"'],
    ["the directory above the root moved away", 'above=$(dirname "$PWD") && cd / && mv "$above" "$above.bak"'],
  ])("%s is refused, and no directory moves", (_, script) => {
    const { root, stats } = workTree();
    const ran = inSandbox(root, stats, script);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain(REFUSED);
    // A file in it may go: its own stat names it.
    expect(existsSync(join(root, "src", "deep"))).toBe(true);
  });

  test("pins every directory above the root, the root, and each directory the stats name that is there, those above first", () => {
    const { root, stats } = workTree();
    const real = realpathSync.native(root);
    const above: string[] = [];
    for (let up = dirname(real); up !== "/"; up = dirname(up)) above.unshift(up);
    const gone = new Map([...stats, ["gone/", "absent"]]);
    expect(pinnedDirectories(root, gone).map(String)).toEqual([
      ...above,
      real,
      join(real, "src"),
      join(real, "src", "deep"),
    ]);
  });

  test("a command that needs more directories pinned than the sandbox pins does not start", () => {
    const { root, stats } = workTree();
    const many = new Map(stats);
    for (let i = 0; i < MAX_PINNED_DIRECTORIES[sandbox.kind]; i += 1) {
      mkdirSync(join(root, "many", `d${i}`), { recursive: true });
      many.set(`many/d${i}/`, "1:1");
    }
    const made: Sandboxed = sandboxed(sandbox, { cwd: root, pinned: many, argv: ["true"] });
    expect(made).toEqual({
      spawnError: expect.stringMatching(
        new RegExp(
          `^the gate's sandbox pins at most ${MAX_PINNED_DIRECTORIES[sandbox.kind]} directories, and this command needs \\d+; `,
        ),
      ),
    });
  });

  test("what it pins is in a file of its own until the command has ended", () => {
    const { root, stats } = workTree();
    const made = sandboxed(sandbox, { cwd: root, pinned: stats, argv: ["true"] });
    if ("spawnError" in made) throw new Error(made.spawnError);
    const file = made.argv.find((arg) => arg.includes("pharn-loop-sandbox-")) as string;
    expect(existsSync(file)).toBe(true);
    made.remove();
    expect(existsSync(dirname(file))).toBe(false);
  });

  test("marks that it started the command, once the command has ended", () => {
    const { root, stats } = workTree();
    const made = sandboxed(sandbox, { cwd: root, pinned: stats, argv: ["true"] });
    if ("spawnError" in made) throw new Error(made.spawnError);
    onTestFinished(made.remove);
    expect(made.started()).toBe(false);
    const ran = spawnSync(made.argv[0], made.argv.slice(1), { cwd: root });
    expect(ran.status).toBe(0);
    expect(made.started()).toBe(true);
  });

  test("on macOS, a profile sandbox-exec cannot compile is named, which depends on the names, not on the count alone", () => {
    const { root } = workTree();
    const real = realpathSync.native(root);
    expect(profileProblem(sandbox, pinnedPaths(real, ["src", "src/deep"]))).toBeNull();
    // 4,000 directories with names of 12 random characters: under MAX_PINNED_DIRECTORIES, yet past what compiles.
    const names = Array.from(
      { length: 4000 },
      (_, i) => `packages/p${i % 50}/src/${createHash("sha1").update(String(i)).digest("hex").slice(0, 12)}`,
    );
    const problem = profileProblem(sandbox, pinnedPaths(real, names));
    if (sandbox.kind === "bwrap") {
      // bubblewrap's limit is the count alone.
      expect(problem).toBeNull();
      return;
    }
    expect(names.length).toBeLessThan(MAX_PINNED_DIRECTORIES["sandbox-exec"]);
    expect(problem).toMatch(
      /^sandbox-exec exited 65 on the profile that pins the \d+ directories of the base, its root and those above it: "sandbox-exec: data object length \d+ exceeds maximum \(65535\)"$/,
    );
  });

  test("a sandbox whose program is gone cannot start", () => {
    const { root } = workTree();
    const gone = { ...sandbox, program: join(root, "no-such-program") };
    expect(sandboxProblem(gone, root)).toBe(`${JSON.stringify(gone.program)} is no longer a program this user can run`);
  });
});
