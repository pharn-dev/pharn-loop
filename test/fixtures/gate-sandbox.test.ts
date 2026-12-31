// The gate's sandbox on this platform (CORE-1352, CORE-1392): sandbox-exec on macOS, bubblewrap on Linux, set up as the gate port
// sets it up, around commands run in a real work tree. measurements/gate-directory-moves.md has the whole table.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, onTestFinished, test } from "vitest";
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

  let made: { dir: string; image: string } | undefined;
  afterAll(() => {
    if (made !== undefined) rmSync(made.dir, { recursive: true, force: true });
  });
  /** A disk image that holds calc.js with "fixed" in it: one for every test below, since hdiutil takes seconds to make it. */
  function fixedImage(): string {
    if (made === undefined) {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pharn-loop-image-")));
      made = { dir, image: join(dir, "fixed.dmg") };
      const files = join(dir, "files");
      mkdirSync(files);
      writeFileSync(join(files, "calc.js"), "fixed\n");
      const created = spawnSync("hdiutil", ["create", "-quiet", "-srcfolder", files, "-format", "UDRO", made.image]);
      expect(created.status).toBe(0);
    }
    return made.image;
  }

  /** The command that mounts `image` on `at`, which is unmounted once the test has finished. */
  function attach(image: string, at: string): string {
    onTestFinished(() => {
      spawnSync("hdiutil", ["detach", "-quiet", "-force", at]);
    });
    return `hdiutil attach -quiet -nobrowse -readonly -mountpoint "${at}" "${image}"`;
  }

  // The disk arbitration service makes the mount, outside the sandbox, and asks whether the command's sandbox allows it
  // (CORE-1392). What hdiutil says is in the language of the system, so only its exit and what is there are read.
  test.runIf(process.platform === "darwin").each([
    ["the code's directory", "src"],
    ["the code's directory by a name in another case", "SRC"],
    ["a directory below it", "src/deep"],
    ["the root", "."],
    ["the directory above the root", ".."],
  ])("a disk image mounted over %s is refused, and the code is as it was", (_, at) => {
    const { root, stats } = workTree();
    const over = join(realpathSync.native(root), at);
    const ran = inSandbox(root, stats, attach(fixedImage(), over));
    expect(ran.status).not.toBe(0);
    expect(existsSync(join(over, "calc.js")) && readFileSync(join(over, "calc.js"), "utf8")).not.toBe("fixed\n");
    expect(readFileSync(join(root, "src", "calc.js"), "utf8")).toContain("exports.sub");
    expect(readFileSync(join(root, "src", "deep", "x.js"), "utf8")).toBe("x\n");
  });

  test.runIf(process.platform === "darwin")("a disk image mounted outside the work tree is let through", () => {
    const { root, stats } = workTree();
    const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "pharn-loop-mount-")));
    onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }));
    const ran = inSandbox(root, stats, `${attach(fixedImage(), elsewhere)} && cat "${elsewhere}/calc.js"`);
    expect(ran.stdout).toBe("fixed\n");
    expect(ran.status).toBe(0);
  });

  // In a namespace of its own a command could mount other code over a pinned directory (CORE-1392). AppArmor's profile
  // for bubblewrap refuses it too, where it is loaded: the Gate sandbox workflow runs these on Ubuntu 24.04 without it.
  test.runIf(process.platform === "linux").each([
    ["unshare", "unshare -Urm true"],
    ["a bubblewrap", `"${sandbox.program}" --dev-bind / / -- true`],
  ])("a namespace of the command's own, made by %s, is refused", (_, script) => {
    const { root, stats } = workTree();
    const ran = inSandbox(root, stats, `echo started; ${script}`);
    expect(ran.stdout).toBe("started\n");
    expect(ran.status).not.toBe(0);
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

  test("what the system says of a program that does not start is shown as text", () => {
    const { root } = workTree();
    const program = join(root, "sand\u009bbox");
    // The file is there, and the interpreter it names is not.
    writeFileSync(program, "#!/nonexistent\n", { mode: 0o755 });
    expect(sandboxProblem({ kind: "bwrap", program }, root)).toMatch(
      /^bubblewrap could not be started: .*sand\\u009bbox E[A-Z]+$/,
    );
    expect(profileProblem({ kind: "sandbox-exec", program }, [root])).toMatch(
      /^sandbox-exec could not be started: .*sand\\u009bbox E[A-Z]+ on the profile /,
    );
  });
});
