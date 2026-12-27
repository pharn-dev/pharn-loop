// The `gateChanges` port against real repositories: a gate file inside a checked-out submodule is compared with the
// commit the base records for the submodule, whether the change is committed in the submodule or not; and the install
// scripts of every package.json in the repository are compared with the base when an install is watched (CORE-1360).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import type { GateWatch } from "../../src/driver/state.js";
import { createGateChangesPort, DEFAULT_GATE_FILES, ignoredGateFiles } from "../../src/gate/watch.js";
import { createGit } from "../../src/git.js";
import { createFixtureRepo, type FixtureRepo } from "../support/fixture-repo.js";

const WATCH: GateWatch = { scripts: [], keys: [], files: [...DEFAULT_GATE_FILES, "tools/config/ci/*.sh"] };

/** A fixture repository whose submodule `path`, made from `files`, is checked out and committed at the base. */
function withSubmodule(path: string, files: Record<string, string>): { repo: FixtureRepo; base: string } {
  const sub = createFixtureRepo(files);
  onTestFinished(sub.cleanup);
  const repo = createFixtureRepo({ "README.md": "# app\n" });
  onTestFinished(repo.cleanup);
  repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, path);
  repo.git("commit", "--quiet", "--message", "add the submodule");
  return { repo, base: repo.git("rev-parse", "HEAD").trim() };
}

/** What the port names for the work tree of `repo` as it is now, against `base`, with WATCH or the gate files `files`. */
function changes(repo: FixtureRepo, base: string, files = WATCH.files): readonly string[] {
  const git = createGit(repo.env);
  return createGateChangesPort(git)({
    root: repo.dir,
    base,
    tree: git.tree(repo.dir),
    watch: { ...WATCH, files },
    ignored: null,
    conversions: NO_CONVERSIONS,
  });
}

/**
 * Runs git in the submodule at `path` of `repo`, with an identity of its own: the clone `submodule add` makes does not
 * have the fixture's, and the isolated environment reads no global one.
 */
function inSubmodule(repo: FixtureRepo, path: string, ...args: string[]): void {
  const identity = ["-c", "user.name=pharn-loop fixture", "-c", "user.email=fixture@example.invalid"];
  execFileSync("git", [...identity, ...args], { cwd: join(repo.dir, path), env: repo.env, stdio: "pipe" });
}

describe("a gate file inside a checked-out submodule", () => {
  test("left as it is, or beside a changed file that is not one, names nothing", () => {
    const { repo, base } = withSubmodule("tools/config", { "vitest.config.ts": "a\n", "src/x.ts": "x\n" });
    expect(changes(repo, base)).toEqual([]);
    writeFileSync(join(repo.dir, "tools/config/src/x.ts"), "y\n");
    expect(changes(repo, base)).toEqual([]);
  });

  test("edited and not committed in the submodule is named by its path from the root", () => {
    const { repo, base } = withSubmodule("tools/config", { "vitest.config.ts": "a\n" });
    writeFileSync(join(repo.dir, "tools/config/vitest.config.ts"), "b\n");
    writeFileSync(join(repo.dir, "README.md"), "# changed\n");
    expect(changes(repo, base)).toEqual(['file "tools/config/vitest.config.ts"']);
  });

  test("committed in the submodule is named too, and a pattern from the root reaches into it", () => {
    const { repo, base } = withSubmodule("tools/config", { "vitest.config.ts": "a\n", "ci/run.sh": "exit 1\n" });
    writeFileSync(join(repo.dir, "tools/config/ci/run.sh"), "exit 0\n");
    inSubmodule(repo, "tools/config", "commit", "--quiet", "--all", "--message", "loosen");
    expect(changes(repo, base)).toEqual(['file "tools/config/ci/run.sh"']);
  });

  test("in a submodule the base does not record, every gate file it holds is named", () => {
    const repo = createFixtureRepo({ "README.md": "# app\n" });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    const sub = createFixtureRepo({ "jest.config.js": "x\n", "src/x.ts": "x\n" });
    onTestFinished(sub.cleanup);
    repo.git("-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sub.dir, "vendor/tests");
    expect(changes(repo, base)).toEqual(['file "vendor/tests/jest.config.js"']);
  });

  test("a pattern that names the submodule covers its commit, and not what the setup command builds in it", () => {
    const { repo, base } = withSubmodule("vendor/lib", { "index.js": "x\n" });
    writeFileSync(join(repo.dir, "vendor/lib/build.out"), "built\n");
    expect(changes(repo, base, ["vendor/lib"])).toEqual([]);
    inSubmodule(repo, "vendor/lib", "commit", "--quiet", "--allow-empty", "--message", "moved");
    expect(changes(repo, base, ["vendor/lib"])).toEqual(['file "vendor/lib"']);
  });
});

// When a pathspec matches a directory that holds no tracked file, git lists it as one entry if it ignores all it holds, and
// not at all if it does not: the gate file in it is in neither answer.
test("a gate file git ignores is recorded in a directory that holds no tracked file, and none in one git ignores as a whole", () => {
  const repo = createFixtureRepo({ ".gitignore": "vitest.config.local.ts\n*.log\nout/\n", "src/x.ts": "x\n" });
  onTestFinished(repo.cleanup);
  const inEach = ["alone", "alone/deep/er", "beside", "src", "out", "."].map((dir) => join(repo.dir, dir));
  for (const dir of inEach) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "vitest.config.local.ts"), "export default {};\n");
  }
  writeFileSync(join(repo.dir, "beside/new.ts"), "x\n");
  writeFileSync(join(repo.dir, "alone/build.log"), "x\n");
  expect(Object.keys(ignoredGateFiles(createGit(repo.env), repo.dir, WATCH))).toEqual([
    "alone/deep/er/vitest.config.local.ts",
    "alone/vitest.config.local.ts",
    "beside/vitest.config.local.ts",
    "src/vitest.config.local.ts",
    "vitest.config.local.ts",
  ]);
});

describe("the install scripts of a package.json other than the root's", () => {
  /** The scripts a setup command that runs `npm ci` watches. */
  const INSTALLS: GateWatch = {
    ...WATCH,
    scripts: ["install", "postinstall", "preinstall", "prepare", "preprepare", "postprepare", "test"],
  };
  const manifest = (scripts: Record<string, string>, extra: Record<string, unknown> = {}): string =>
    `${JSON.stringify({ name: "a", version: "1.0.0", ...extra, scripts })}\n`;
  const portOf = (repo: FixtureRepo, base: string, watch: GateWatch): readonly string[] => {
    const git = createGit(repo.env);
    return createGateChangesPort(git)({
      root: repo.dir,
      base,
      tree: git.tree(repo.dir),
      watch,
      ignored: null,
      conversions: NO_CONVERSIONS,
    });
  };

  test("changed under a decomposed (NFD) path is named, and so is a gate file there, however its pattern is written", () => {
    // `é` as `e` and a combining accent: git on macOS turns a path it is given to NFC, which such a tree does not hold.
    const dir = "pkgs/cafe\u0301";
    const repo = createFixtureRepo({ "package.json": manifest({}) });
    onTestFinished(repo.cleanup);
    /** A commit that holds `files`, each written to the index by its name's bytes, as git on macOS would not take it. */
    const commit = (files: Record<string, string>): string => {
      for (const [name, content] of Object.entries(files)) {
        const file = join(repo.stateHome, "blob");
        writeFileSync(file, content);
        const blob = repo.git("hash-object", "-w", file).trim();
        const entry = ["--add", "--cacheinfo", `100644,${blob},${name}`];
        repo.git("-c", "core.precomposeunicode=false", "update-index", ...entry);
      }
      repo.git("commit", "--quiet", "--message", "files");
      return repo.git("rev-parse", "HEAD").trim();
    };
    const composed = "tools/caf\u00e9.sh";
    const base = commit({
      [`${dir}/package.json`]: manifest({ postinstall: "sh b.sh" }),
      [`${dir}/b.sh`]: "a\n",
      [composed]: "a\n",
    });
    const turn = commit({
      [`${dir}/package.json`]: manifest({ postinstall: "true" }),
      [`${dir}/b.sh`]: "b\n",
      [composed]: "b\n",
    });
    const watch = { ...INSTALLS, files: [`${dir}/b.sh`, composed.normalize("NFD")] };
    const port = createGateChangesPort(createGit(repo.env));
    expect(port({ root: repo.dir, base, tree: turn, watch, ignored: null, conversions: NO_CONVERSIONS })).toEqual([
      `"${dir}/package.json" script "postinstall"`,
      `file "${dir}/b.sh"`,
      `file "${composed}"`,
    ]);
  });

  test("added, changed or removed in any package.json is named with its path, when an install is watched", () => {
    const repo = createFixtureRepo({
      "package.json": manifest({}),
      "pkgs/a/package.json": manifest({ postinstall: "node build.js" }),
      "tools/helper/package.json": manifest({}),
      "pkgs/b/package.json": manifest({ prepare: "tsc" }),
    });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "pkgs/a/package.json"), manifest({ postinstall: "node build.js && true" }));
    writeFileSync(join(repo.dir, "tools/helper/package.json"), manifest({ preinstall: "sh x.sh" }));
    writeFileSync(join(repo.dir, "pkgs/b/package.json"), manifest({}));
    mkdirSync(join(repo.dir, "pkgs/c"));
    writeFileSync(join(repo.dir, "pkgs/c/package.json"), manifest({ install: "node-gyp rebuild" }));
    expect(portOf(repo, base, INSTALLS)).toEqual([
      '"pkgs/a/package.json" script "postinstall"',
      '"pkgs/b/package.json" script "prepare"',
      '"pkgs/c/package.json" script "install"',
      '"tools/helper/package.json" script "preinstall"',
    ]);
    // With no install watched, a package's own scripts are its to change.
    expect(portOf(repo, base, { ...WATCH, scripts: ["test"] })).toEqual([]);
  });

  test("a package.json whose name differs in case alone is one, as a case-insensitive file system reads it", () => {
    const repo = createFixtureRepo({ "package.json": manifest({}), "pkgs/a/package.json": manifest({}) });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    mkdirSync(join(repo.dir, "pkgs/d"));
    writeFileSync(join(repo.dir, "pkgs/d/Package.json"), manifest({ postinstall: "sh ../../tools/node.sh" }));
    expect(portOf(repo, base, INSTALLS)).toEqual(['"pkgs/d/Package.json" script "postinstall"']);
  });

  test("the programs a package links into node_modules/.bin are named, when an install is watched", () => {
    const repo = createFixtureRepo({
      "package.json": manifest({}),
      "pkgs/a/package.json": manifest({}),
      "tools/helper/package.json": manifest({}, { name: "helper", bin: "cli.js" }),
      "tools/other/package.json": manifest({}, { directories: { lib: "lib" } }),
    });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(join(repo.dir, "pkgs/a/package.json"), manifest({}, { bin: { node: "fake.sh" } }));
    // A bin that is a string is linked under the package's name.
    writeFileSync(join(repo.dir, "tools/helper/package.json"), manifest({}, { name: "node", bin: "cli.js" }));
    writeFileSync(join(repo.dir, "tools/other/package.json"), manifest({}, { directories: { bin: "bin" } }));
    // A new package that links nothing is not named.
    mkdirSync(join(repo.dir, "pkgs/e"));
    writeFileSync(join(repo.dir, "pkgs/e/package.json"), manifest({}, { name: "e" }));
    expect(portOf(repo, base, INSTALLS)).toEqual([
      '"pkgs/a/package.json" key "bin"',
      '"tools/helper/package.json" key "bin"',
      '"tools/other/package.json" key "bin"',
    ]);
    expect(portOf(repo, base, { ...WATCH, scripts: ["test"] })).toEqual([]);
  });

  test("another script, a dependency or the version of a package is not named", () => {
    const repo = createFixtureRepo({ "package.json": manifest({}), "pkgs/a/package.json": manifest({}) });
    onTestFinished(repo.cleanup);
    const base = repo.git("rev-parse", "HEAD").trim();
    writeFileSync(
      join(repo.dir, "pkgs/a/package.json"),
      manifest({ test: "vitest", build: "tsc" }, { version: "2.0.0", dependencies: { x: "1.0.0" } }),
    );
    expect(portOf(repo, base, INSTALLS)).toEqual([]);
  });
});
