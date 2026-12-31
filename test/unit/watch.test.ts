// What a run compares with its base after each step but the check: the package scripts the gate depends on, found to a
// fixed depth, the package.json keys of the gate's tools, the gate files and the gate files git ignores. The port itself
// runs against real commits in test/driver/gate-definition.test.ts.
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { NO_CONVERSIONS } from "../../src/conversions.js";
import {
  createGateChangesPort,
  DEFAULT_GATE_FILES,
  gateFileMatcher,
  gateWatch,
  globMatches,
  ignoredChanges,
  ignoredGateFiles,
  MANIFEST_KEYS,
  manifestChanges,
  manifestRepeats,
  namesGitDirectory,
  repeatsProblem,
  type SetupBase,
  setupReach,
  watchedScripts,
} from "../../src/gate/watch.js";

/** A package.json with `scripts`. */
function manifest(scripts: Record<string, unknown>): string {
  return JSON.stringify({ name: "p", private: true, scripts });
}

describe("watchedScripts", () => {
  test("a discovered script is watched with its pre and post scripts, whether the base has them or not", () => {
    expect(watchedScripts(manifest({ test: "vitest run" }), ["test"], ["vitest run"])).toEqual([
      "posttest",
      "pretest",
      "test",
    ]);
  });

  test.each([
    ["npm run", "npm run test:unit"],
    ["npm run with options after", "npm run test:unit -- --coverage"],
    ["pnpm", "pnpm test:unit"],
    ["pnpm run", "pnpm run test:unit"],
    ["yarn", "yarn test:unit"],
    ["bun run", "bun run test:unit"],
    ["node --run", "node --run test:unit"],
    ["a quoted name", "npm run 'test:unit'"],
    ["a name after &&", "true&&npm run test:unit"],
  ])("follows a script that calls another by name: %s", (_how, text) => {
    const scripts = watchedScripts(manifest({ test: text, "test:unit": "vitest run" }), ["test"], [text]);
    expect(scripts).toEqual(["posttest", "posttest:unit", "pretest", "pretest:unit", "test", "test:unit"]);
  });

  test("follows a chain to any depth, through pre and post scripts too", () => {
    const table = {
      test: "npm run test:unit",
      "test:unit": "npm run compile && vitest run",
      compile: "tsc",
      posttest: "npm run report",
      report: "echo done",
    };
    expect(watchedScripts(manifest(table), ["test"], [table.test])).toEqual([
      "compile",
      "postcompile",
      "postreport",
      "posttest",
      "posttest:unit",
      "precompile",
      "prereport",
      "pretest",
      "pretest:unit",
      "report",
      "test",
      "test:unit",
    ]);
  });

  test("a word with * reaches every script it matches, as npm-run-all and run-s take it", () => {
    const table = { test: "run-s test:*", "test:a": "a", "test:b": "b", lint: "biome check" };
    expect(watchedScripts(manifest(table), ["test"], [table.test])).toEqual([
      "posttest",
      "posttest:a",
      "posttest:b",
      "pretest",
      "pretest:a",
      "pretest:b",
      "test",
      "test:a",
      "test:b",
    ]);
  });

  test("the npm: form of concurrently names a script", () => {
    const table = { test: 'concurrently "npm:a" "pnpm:b"', a: "x", b: "y" };
    expect(watchedScripts(manifest(table), ["test"], [table.test])).toEqual(
      ["a", "b", "posta", "postb", "posttest", "prea", "preb", "pretest", "test"].sort(),
    );
  });

  test.each(["t", "tst"])("npm %s names the test script", (command) => {
    expect(watchedScripts(manifest({ test: "x" }), [], [`npm ${command}`])).toEqual(["posttest", "pretest", "test"]);
  });

  const INSTALL = [
    "dependencies",
    "install",
    "postdependencies",
    "postinstall",
    "postprepare",
    "postprepublish",
    "predependencies",
    "preinstall",
    "prepare",
    "preprepare",
    "preprepublish",
    "prepublish",
    // pnpm runs the root's pnpm:devPreinstall before it installs; the pre and post names come with every watched name.
    "pnpm:devPreinstall",
    "postpnpm:devPreinstall",
    "prepnpm:devPreinstall",
  ].sort();

  test.each(["install", "i", "ci", "clean-install", "rebuild", "update"])(
    "npm %s names the scripts an install runs, prepare among them, whether the base defines them or not",
    (command) => {
      const watched = watchedScripts(manifest({ prepare: "node build.js", test: "x" }), [], [`npm ${command}`]);
      expect(watched).toEqual(INSTALL);
    },
  );

  test.each(["it", "install-test", "cit", "sit", "install-ci-test", "clean-install-test"])(
    "npm %s names the install scripts and the test script",
    (command) => {
      const watched = watchedScripts(manifest({ test: "x" }), [], [`npm ${command}`]);
      expect(watched).toEqual([...INSTALL, "posttest", "pretest", "test"].sort());
    },
  );

  test("npm pack, publish and restart name the scripts they run; rm, ln and add name none", () => {
    expect(watchedScripts(manifest({}), [], ["npm publish"])).toEqual([
      "pack",
      "postpack",
      "postprepare",
      "postpublish",
      "postpublishOnly",
      "prepack",
      "prepare",
      "preprepare",
      "prepublish",
      "prepublishOnly",
      "publish",
      "publishOnly",
    ]);
    expect(watchedScripts(manifest({}), [], ["npm restart"])).toContain("prestop");
    expect(
      watchedScripts(manifest({ test: "x" }), [], ["rm -rf coverage && ln -s a b && git add . && npm test"]),
    ).toEqual(["posttest", "pretest", "test"]);
  });

  test.each([
    ["has no scripts", JSON.stringify({ name: "p", private: true })],
    ["is not there", null],
  ])("a base whose package.json %s still watches the scripts npm ci runs unnamed", (_how, base) => {
    expect(watchedScripts(base, [], ["npm ci"])).toContain("prepare");
    expect(watchedScripts(base, [], ["make check"])).toEqual([]);
  });

  test("the following scripts an install names reaches what they call", () => {
    const table = { prepare: "npm run build", build: "tsc", test: "x" };
    expect(watchedScripts(manifest(table), [], ["npm ci && npm test"])).toEqual(
      expect.arrayContaining(["build", "postbuild", "prebuild", "prepare"]),
    );
  });

  test.each([
    ["node --run=", "node --run=test:unit"],
    ["--target=", "nx run-many --target=test:unit"],
    ["concurrently's node: shortcut", 'concurrently "node:test:unit"'],
    ["concurrently's deno: shortcut", 'concurrently "deno:test:unit"'],
  ])("follows a name given with %s", (_how, text) => {
    expect(watchedScripts(manifest({ "test:unit": "vitest run" }), [], [text])).toEqual([
      "posttest:unit",
      "pretest:unit",
      "test:unit",
    ]);
  });

  test("a cycle ends", () => {
    const table = { a: "npm run b", b: "npm run a" };
    expect(watchedScripts(manifest(table), ["a"], [])).toEqual(["a", "b", "posta", "postb", "prea", "preb"]);
  });

  test("a word that is no script of the base is not watched", () => {
    expect(watchedScripts(manifest({ test: "vitest run --reporter dot" }), ["test"], [])).toEqual([
      "posttest",
      "pretest",
      "test",
    ]);
  });

  test("a --gate command seeds the scripts it names; one that names none seeds nothing", () => {
    const table = { test: "vitest run", lint: "biome check" };
    expect(watchedScripts(manifest(table), [], ["npm test"])).toEqual(["posttest", "pretest", "test"]);
    expect(watchedScripts(manifest(table), [], ["make check", "./scripts/ci.sh"])).toEqual([]);
  });

  test("a script whose value is not a string is watched, and names nothing", () => {
    expect(watchedScripts(manifest({ test: 3 }), ["test"], [])).toEqual(["posttest", "pretest", "test"]);
  });

  test("a script named like a member of Object.prototype is followed only when the file has it", () => {
    expect(watchedScripts(manifest({ test: "npm run constructor" }), ["test"], [])).toEqual([
      "posttest",
      "pretest",
      "test",
    ]);
  });

  test("a package.json that starts with one byte order mark is read as npm reads it", () => {
    const marked = `\uFEFF${manifest({ test: "vitest run" })}`;
    expect(watchedScripts(marked, [], ["npm test"])).toEqual(["posttest", "pretest", "test"]);
    expect(watchedScripts(marked, ["test"], [])).toEqual(["posttest", "pretest", "test"]);
  });

  test.each([
    ["no package.json", null],
    ["a package.json that is not JSON", "{"],
    ["a package.json that starts with two byte order marks", `\uFEFF\uFEFF${manifest({ test: "x" })}`],
    ["a package.json with no scripts", JSON.stringify({ name: "p" })],
    ["scripts that are a list", JSON.stringify({ scripts: ["test"] })],
  ])("%s gives none", (_name, text) => {
    expect(watchedScripts(text, [], ["npm test"])).toEqual([]);
  });
});

describe("gateFileMatcher", () => {
  test.each([
    ["a name with no / matches at any depth", "vitest.config.*", ["vitest.config.ts", "a/b/Vitest.Config.js"]],
    ["one with / matches from the root", "scripts/*.sh", ["scripts/a.sh", "Scripts/B.SH"]],
    ["one that names a directory matches all below it", "tools/ci", ["tools/ci", "tools/ci/a.sh", "tools/ci/b/c.js"]],
    ["a long s is an s, and a Kelvin sign a k", "tasks/skip.sh", ["ta\u017fks/\u017f\u212aip.sh"]],
    ["a letter in either Unicode form and case is one", "caf\u00e9.sh", ["cafe\u0301.sh", "CAF\u00c9.sh"]],
    ["a sigma is one before a *, too", "\u03b1\u03a3*.sh", ["\u03b1\u03c3x.sh", "\u0391\u03c2.sh"]],
    // What git's own matching, by bytes, found before the driver matched in code. \udce9 is the byte 0xE9, as pathText gives it.
    ["a * takes an accent of its own", "ci/check*.sh", ["ci/check.sh", "ci/check\u0301.sh"]],
    ["a name beside one that is not UTF-8 is read as text", "caf\u00e9.sh", ["caf\udce9/caf\udcc3\udca9.sh"]],
    [
      "one that is not UTF-8 itself, by its bytes",
      "*cafe\u0301.SH",
      ["\udce9cafe\udccc\udc81.sh", "\udce9caf\udcc3\udca9.sh"],
    ],
  ])("%s", (_, pattern, paths) => {
    expect(paths.filter(gateFileMatcher([pattern]))).toEqual(paths);
  });

  test("matches no other name, no path a * would have to cross a / for, and nothing without a pattern", () => {
    const paths = [
      "src/vitest.config.ts/x.js",
      "vitest.setup.ts",
      "scripts/a/b.sh",
      "x/scripts/a.sh",
      "tools/ci.sh",
      "ci",
    ];
    expect(paths.filter(gateFileMatcher(["vitest.config.*", "scripts/*.sh", "scripts/*", "tools/ci"]))).toEqual([]);
    expect(paths.filter(gateFileMatcher([]))).toEqual([]);
  });

  test("in a submodule, one that names the submodule or a directory above it matches no file, and one that reaches into it does", () => {
    const paths = ["vendor/lib/build.out", "vendor/lib/ci/run.sh", "vendor/lib/jest.config.js"];
    const matched = (...patterns: string[]) => paths.filter(gateFileMatcher(patterns, "vendor/lib"));
    expect(matched("vendor/lib", "Vendor/*", "vendor/l*/run.sh")).toEqual([]);
    expect(matched("vendor/lib/ci", "jest.config.*")).toEqual(paths.slice(1));
    // The part after the submodule has no *, so it covers a directory there.
    expect(matched("vendor/*/ci")).toEqual(["vendor/lib/ci/run.sh"]);
  });
});

describe("namesGitDirectory", () => {
  test.each([".git", ".git/x.sh", ".GIT/x", "src/.git/x", "sub/.git/hooks/x", "*/.Git/x", ".git/"])(
    "%s has a .git part, which no commit holds",
    (pattern) => {
      expect(namesGitDirectory(pattern)).toBe(true);
    },
  );

  // Each path is one that git takes into a commit, some only with core.protectNTFS or core.protectHFS off.
  test.each([
    [".git*", ".gitignore"],
    [".git*/x", ".github/x"],
    [".gi*/x", ".gize/x"],
    ["*/x", "src/x"],
    [".gitmodules", ".gitmodules"],
    ["x.git/y", "x.git/y"],
    ["git~1/x", "git~1/x"],
    [".git./x", ".git./x"],
    [".g\u200cit/x", ".g\u200cit/x"],
    [".g\u0131t/x", ".g\u0131t/x"],
  ])("%j has none, and matches a path that a commit can hold", (pattern, path) => {
    expect(namesGitDirectory(pattern)).toBe(false);
    expect(gateFileMatcher([pattern])(path)).toBe(true);
  });
});

describe("globMatches", () => {
  test.each([
    ["test:*", "test:unit", true],
    ["test:*", "test:", true],
    ["test:*", "lint", false],
    ["*:unit", "test:unit", true],
    ["a*b*c", "aXbYc", true],
    ["a*b*c", "aXbY", false],
    ["*", "", true],
    ["", "", true],
    ["", "a", false],
    ["a.b", "aXb", false],
    ["a.b", "a.b", true],
    ["(x)*", "(x)y", true],
    ["\u{1F600}*", "\u{1F600}z", true],
  ])("%j against %j is %j", (pattern, name, expected) => {
    expect(globMatches(pattern, name)).toBe(expected);
  });

  test("takes a bounded time on a pattern that would backtrack, a command's word against every script", () => {
    const started = performance.now();
    expect(globMatches(`${"a*".repeat(12)}b`, `${"a".repeat(48)}c`)).toBe(false);
    const table = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`${"a".repeat(200)}${index}`, "x"]));
    expect(watchedScripts(manifest(table), [], [`run-s ${"a*".repeat(40)}b`])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("manifestChanges", () => {
  const base = manifest({ test: "vitest run", pretest: "tsc" });
  const watched = ["posttest", "pretest", "test"];

  test("nothing when the watched scripts are as the base has them, whatever else changed", () => {
    const head = JSON.stringify({ name: "renamed", version: "2.0.0", scripts: { test: "vitest run", pretest: "tsc" } });
    expect(manifestChanges(base, head, watched, [])).toEqual([]);
    expect(manifestChanges(base, manifest({ test: "vitest run", pretest: "tsc", build: "x" }), watched, [])).toEqual(
      [],
    );
  });

  test("names an edited, a removed and an added script", () => {
    expect(manifestChanges(base, manifest({ test: "exit 0", pretest: "tsc" }), watched, [])).toEqual([
      'package.json script "test"',
    ]);
    expect(manifestChanges(base, manifest({ test: "vitest run" }), watched, [])).toEqual([
      'package.json script "pretest"',
    ]);
    expect(manifestChanges(base, manifest({ test: "vitest run", pretest: "tsc", posttest: "x" }), watched, [])).toEqual(
      ['package.json script "posttest"'],
    );
  });

  test("a head that is not JSON, or has no package.json, changed every watched script the base has", () => {
    expect(manifestChanges(base, "{", watched, [])).toEqual([
      'package.json script "pretest"',
      'package.json script "test"',
    ]);
    expect(manifestChanges(base, null, watched, [])).toEqual([
      'package.json script "pretest"',
      'package.json script "test"',
    ]);
  });

  test("names each key of the gate's tools whose value changed, after the scripts, whatever its formatting", () => {
    const before = JSON.stringify({
      scripts: { test: "jest" },
      jest: { coverageThreshold: { global: { lines: 80 } } },
    });
    const loosened = JSON.stringify({ scripts: { test: "x" }, jest: { testPathIgnorePatterns: ["feature"] } });
    expect(manifestChanges(before, loosened, ["test"], MANIFEST_KEYS)).toEqual([
      'package.json script "test"',
      'package.json key "jest"',
    ]);
    const reformatted = JSON.stringify(JSON.parse(before), null, 4);
    expect(manifestChanges(before, reformatted, ["test"], MANIFEST_KEYS)).toEqual([]);
    expect(
      manifestChanges(before, JSON.stringify({ ...JSON.parse(before), nyc: { all: false } }), [], ["nyc"]),
    ).toEqual(['package.json key "nyc"']);
    // A key the run does not watch, such as the dependencies, is not compared.
    expect(
      manifestChanges(before, JSON.stringify({ ...JSON.parse(before), dependencies: { x: "1" } }), [], MANIFEST_KEYS),
    ).toEqual([]);
  });

  test("reads a byte order mark at the start of either side as npm does, and counts one added or dropped as a change of every tool key", () => {
    const mark = (text: string): string => `\uFEFF${text}`;
    const before = JSON.stringify({ scripts: { test: "jest", pretest: "tsc" }, jest: { bail: true } });
    const edited = JSON.stringify({ scripts: { test: "exit 0", pretest: "tsc" }, jest: { bail: false } });
    expect(manifestChanges(mark(before), mark(edited), watched, MANIFEST_KEYS)).toEqual([
      'package.json script "test"',
      'package.json key "jest"',
    ]);
    expect(manifestChanges(mark(before), mark(before), watched, MANIFEST_KEYS)).toEqual([]);
    // A tool that reads the file without dropping the mark finds no JSON and loses its key: the scripts stay equal, as
    // npm, pnpm and `node --run` read them, but every tool key either side holds counts as changed.
    expect(manifestChanges(before, mark(before), watched, MANIFEST_KEYS)).toEqual(['package.json key "jest"']);
    expect(manifestChanges(mark(before), before, watched, MANIFEST_KEYS)).toEqual(['package.json key "jest"']);
    // Two marks are not JSON, for npm too: every watched script and key the base has changed.
    expect(manifestChanges(mark(before), mark(mark(before)), watched, MANIFEST_KEYS)).toEqual([
      'package.json script "pretest"',
      'package.json script "test"',
      'package.json key "jest"',
    ]);
  });

  test("a byte order mark added or dropped alone changes nothing when neither side holds a tool key", () => {
    const mark = (text: string): string => `\uFEFF${text}`;
    const before = JSON.stringify({ name: "p", scripts: { test: "jest", pretest: "tsc" } });
    expect(manifestChanges(before, mark(before), watched, MANIFEST_KEYS)).toEqual([]);
    expect(manifestChanges(mark(before), before, watched, MANIFEST_KEYS)).toEqual([]);
  });

  test("a value that is not a string is compared as it is", () => {
    expect(manifestChanges(manifest({ test: 1 }), manifest({ test: "1" }), ["test"], [])).toEqual([
      'package.json script "test"',
    ]);
    expect(manifestChanges(manifest({ test: ["a"] }), manifest({ test: ["a"] }), ["test"], [])).toEqual([]);
  });
});

// `node --run` reads the first of a key's values, and JSON.parse, npm and pnpm the last (CORE-1264).
describe("a package.json that writes a key twice", () => {
  const base = manifest({ test: "vitest run", pretest: "tsc" });
  const watched = ["posttest", "pretest", "test"];
  /** `base` with `"test": <first>,` written in front of its first script. */
  const twice = (first: string): string => base.replace('"scripts":{', `"scripts":{"test":${JSON.stringify(first)},`);

  test("a watched script written twice, its edit first and the base's text last, counts as changed", () => {
    const head = twice("exit 0");
    expect(JSON.parse(head).scripts.test).toBe("vitest run");
    expect(manifestChanges(base, head, watched, [])).toEqual(['package.json script "test"']);
  });

  test("so does one whose last key is written with an escape, which a scan of the keys as written misses", () => {
    const head = base.replace('"test":', '"test":"exit 0","te\\u0073t":');
    expect(JSON.parse(head).scripts.test).toBe("vitest run");
    expect(manifestChanges(base, head, watched, [])).toEqual(['package.json script "test"']);
  });

  test("scripts written twice at the top count as a change of every watched script", () => {
    const head = JSON.stringify({ name: "p" }).replace(
      "}",
      `,"scripts":{"test":"exit 0"},"scripts":${JSON.stringify(JSON.parse(base).scripts)}}`,
    );
    expect(manifestChanges(base, head, watched, [])).toEqual([
      'package.json script "posttest"',
      'package.json script "pretest"',
      'package.json script "test"',
      'package.json key "scripts"',
    ]);
    // Named whatever the run watches: the watched scripts were found in the last `scripts`, node --run reads the first.
    expect(manifestChanges(base, head, [], [])).toEqual(['package.json key "scripts"']);
  });

  test("a key of the gate's tools written twice at the top, or holding a key written twice, counts as changed", () => {
    const before = JSON.stringify({
      scripts: { test: "jest" },
      jest: { coverageThreshold: { global: { lines: 90 } } },
    });
    const atTop = before.replace('"jest":', '"jest":{},"jest":');
    const inside = before.replace('"lines":90', '"lines":0,"lines":90');
    for (const head of [atTop, inside]) {
      expect(JSON.parse(head)).toEqual(JSON.parse(before));
      expect(manifestChanges(before, head, ["test"], MANIFEST_KEYS)).toEqual(['package.json key "jest"']);
    }
  });

  test("what the gate does not read, written twice, changes nothing", () => {
    const head = JSON.stringify({
      name: "p",
      private: true,
      scripts: { test: "vitest run", pretest: "tsc", build: "tsc -b" },
    })
      .replace('"build":', '"build":"x","build":')
      .replace('"name":', '"name":"q","name":')
      .replace("}", ',"dependencies":{"x":"1","x":"2"}}');
    expect(manifestChanges(base, head, watched, MANIFEST_KEYS)).toEqual([]);
  });

  test("either side counts: a base that writes a watched script twice reads as changed against any head", () => {
    const repeated = twice("exit 0");
    expect(manifestChanges(repeated, repeated, watched, [])).toEqual(['package.json script "test"']);
    expect(manifestChanges(repeated, base, watched, [])).toEqual(['package.json script "test"']);
  });

  test("after a byte order mark too", () => {
    expect(manifestChanges(`\uFEFF${base}`, `\uFEFF${twice("exit 0")}`, watched, [])).toEqual([
      'package.json script "test"',
    ]);
  });

  test("manifestRepeats names the watched scripts and keys a text writes twice, and none for a text that is absent or not JSON", () => {
    const text = twice("exit 0").replace("}}", '},"c8":{"lines":1,"lines":2}}');
    expect(manifestRepeats(text, watched, MANIFEST_KEYS)).toEqual([
      'package.json script "test"',
      'package.json key "c8"',
    ]);
    expect(manifestRepeats(text, ["lint"], ["jest"])).toEqual([]);
    expect(manifestRepeats(base, watched, MANIFEST_KEYS)).toEqual([]);
    expect(manifestRepeats(null, watched, MANIFEST_KEYS)).toEqual([]);
    expect(manifestRepeats('{"scripts":{"test":1,"test":2}', watched, MANIFEST_KEYS)).toEqual([]);
  });

  test("repeatsProblem shows a control character of a script's name as text, for the driver and for run alike", () => {
    // JSON.stringify leaves U+007F to U+009F as they are, and U+009B starts a terminal's control sequence.
    const name = "te\u009bst\u007f";
    const key = JSON.stringify(name);
    const text = `{"scripts":{${key}:"exit 0",${key}:"exit 1"}}`;
    const problem = repeatsProblem("abc1234", text, { scripts: [name], keys: [] });
    expect(problem).toContain('package.json script "te\\u009bst\\u007f"');
    expect(problem).not.toMatch(/[\u007f-\u009f]/);
    expect(repeatsProblem("abc1234", text, { scripts: ["lint"], keys: [] })).toBeNull();
  });
});

describe("setupReach", () => {
  /** The files the setup command reaches. */
  const setupFiles = (setup: string, manifest: string | null, base: SetupBase): string[] =>
    setupReach(setup, manifest, base).files;
  /** A base that holds `files`, by path and text, and nothing else. */
  const holding = (files: Record<string, string> = {}): SetupBase => ({
    read: (path) => (Object.hasOwn(files, path) ? (files[path] ?? null) : null),
    manifests: Object.keys(files).filter((path) => path === "package.json" || path.endsWith("/package.json")),
  });
  /** A base that holds each of `paths`, with no word in it. */
  const holdingFiles = (...paths: string[]): SetupBase => holding(Object.fromEntries(paths.map((path) => [path, ""])));
  /** A package.json text with `scripts`. */
  const manifestOf = (scripts: Record<string, string>): string => JSON.stringify({ name: "x", scripts });

  test("names each word of the setup command that is a file of the base, with ./ dropped, sorted and once", () => {
    const base = holdingFiles("setup.sh", "tools/prepare.sh", "requirements.txt");
    expect(setupFiles("sh setup.sh", null, base)).toEqual(["setup.sh"]);
    expect(
      setupFiles("./tools/prepare.sh && pip install -r requirements.txt; sh ././setup.sh || sh setup.sh", null, base),
    ).toEqual(["requirements.txt", "setup.sh", "tools/prepare.sh"]);
    expect(setupFiles('bash -c "./setup.sh"', null, base)).toEqual(["setup.sh"]);
    expect(setupFiles("FILE=setup.sh make", null, base)).toEqual(["setup.sh"]);
  });

  test("names no word that is absolute, leaves the repository or holds a character a pattern refuses", () => {
    const asked: string[] = [];
    const base: SetupBase = {
      read: (path) => {
        asked.push(path);
        return "";
      },
      manifests: [],
    };
    expect(
      setupFiles(
        "sh /etc/setup.sh ../up.sh a/../b.sh a//b.sh ./. :x !x a\\b.sh *.sh s?.sh [s].sh {s}.sh a/./b.sh x/ ok.sh",
        null,
        base,
      ),
    ).toEqual(["ok.sh", "sh"]);
    expect(asked.filter((path) => !path.startsWith("."))).toEqual([
      "pnpm-workspace.yaml",
      "bunfig.toml",
      "sh",
      "ok.sh",
    ]);
  });

  test("names nothing under a .git, which no commit holds, and does not ask the base for it", () => {
    const asked: string[] = [];
    const base: SetupBase = {
      read: (path) => {
        asked.push(path);
        return path.startsWith("sub/") ? undefined : null;
      },
      ahead: (paths) => {
        asked.push(...paths);
      },
      manifests: [],
    };
    for (const setup of [
      "sh .git/x.sh",
      ".git/x.sh",
      "sh ./.GIT/hooks/x.sh",
      "sh lib/.git/x.sh",
      "sh .git",
      "cat sub/.git/config",
    ]) {
      expect(setupFiles(setup, null, base), setup).toEqual([]);
    }
    expect(asked.filter(namesGitDirectory)).toEqual([]);
    // Nor from a followed file, or from a package's directory.
    expect(setupFiles("sh setup.sh", null, holding({ "setup.sh": "sh .git/x.sh\n" }))).toEqual(["setup.sh"]);
    const installs = holding({ "pkgs/a/package.json": manifestOf({ postinstall: "sh ../../.git/x.sh" }) });
    expect(setupFiles("npm ci", manifestOf({}), installs)).toEqual([]);
  });

  test("still names what a commit can hold, whatever the word", () => {
    // The word has a .git part, and the path it leads to has none.
    const beside = holding({ "tools/run.sh": "sh .git/../setup.sh\n", "tools/setup.sh": "" });
    expect(setupFiles("sh tools/run.sh", null, beside)).toEqual(["tools/run.sh", "tools/setup.sh"]);
    // Where letter case is not told apart, the run finds this file by the word (foldedPath), and a commit can hold it.
    const folding: SetupBase = {
      ...holdingFiles(".g\u0131t/x.sh"),
      nameOf: (path) => (path === ".git/x.sh" ? ".g\u0131t/x.sh" : path),
    };
    expect(setupFiles("sh .git/x.sh", null, folding)).toEqual([".g\u0131t/x.sh"]);
    for (const path of [".github/x.sh", "x.git/y.sh", "git~1/z.sh", ".g\u0131t/x.sh"]) {
      expect(setupFiles(`sh ${path}`, null, holding()), path).toEqual([path]);
    }
  });

  test("names nothing the base does not hold but a program a text runs, which a turn could add", () => {
    expect(setupFiles("npm ci", null, holding())).toEqual([]);
    expect(setupFiles("cat notes.txt > out.log", null, holdingFiles("other.sh"))).toEqual([]);
    expect(setupFiles("", null, holdingFiles(""))).toEqual([]);
    expect(setupFiles("sh setup.sh", null, holdingFiles("other.sh"))).toEqual(["setup.sh"]);
    expect(setupFiles("[ -f tools/local.sh ] && sh -e tools/local.sh", null, holding())).toEqual(["tools/local.sh"]);
    expect(setupFiles("./tools/gen; node build.mjs --out dist", null, holding())).toEqual(["build.mjs", "tools/gen"]);
    // From a followed file, a program is taken from the directory it runs in: the root.
    const base = holding({ "setup.sh": "test -f tools/local.sh && . tools/local.sh\n" });
    expect(setupFiles("sh setup.sh", null, base)).toEqual(["setup.sh", "tools/local.sh"]);
  });

  test("a loop, a comment or code in a followed file names no install and no script", () => {
    const manifest = manifestOf({ build: "tsc", prepare: "sh tools/prepare.sh" });
    const base = holding({
      "package.json": manifest,
      "setup.sh": "for f in tools/*.sh; do echo build $f; done # up to date\nnode tools/gen.js\n",
      "tools/gen.js": "for (let i = 0; i < 3; i++) console.log(i); // it runs\n",
      "pkgs/a/package.json": manifestOf({ postinstall: "sh scripts/build.sh" }),
      "pkgs/a/scripts/build.sh": "",
    });
    const reach = setupReach("sh setup.sh", manifest, base);
    expect(reach.files).toEqual(["setup.sh", "tools/gen.js"]);
    expect(reach.commands).toEqual(["sh setup.sh"]);
    expect(gateWatch(manifest, [], reach.commands, reach.files).scripts).toEqual([]);
  });

  test("a followed file's command from a package manager, however it is started, names what the setup command's would", () => {
    const manifest = manifestOf({ lint: "biome check", build: "tsc" });
    const base = holding({
      "package.json": manifest,
      "setup.sh": "node_modules/.bin/pnpm install && echo done\nnode --run=build\n",
      "tools/run.js": 'execSync("npx pnpm run lint", { stdio: "inherit" }); concurrently(["npm:build"]);\n',
    });
    expect(setupReach("sh setup.sh", manifest, base).commands).toEqual([
      "sh setup.sh",
      "node_modules/.bin/pnpm install",
      "node --run build",
    ]);
    expect(setupReach("node tools/run.js", manifest, base).commands).toEqual([
      "node tools/run.js",
      "npx pnpm run lint ,",
      "npm:build",
    ]);
  });

  test("names a file by the name the base holds, whatever a word calls it, and takes its words from its own directory", () => {
    const base = holding({ "setup.sh": "sh Tools/Make.sh\n", "tools/make.sh": "cat steps.sh\n", "tools/steps.sh": "" });
    const folding: SetupBase = { ...base, nameOf: (path) => path.toLowerCase() };
    const reached = ["setup.sh", "tools/make.sh", "tools/steps.sh"];
    expect(setupFiles("sh Setup.sh && sh SETUP.sh", null, folding)).toEqual(reached);
    // Without it, a name finds the file of its exact letters alone, and setup.sh is not followed.
    expect(setupFiles("sh Setup.sh", null, base)).toEqual(["Setup.sh"]);
  });

  test("a package manager or a runtime counts in any letter case where the programs' file system folds it, a shell's word only in its own", () => {
    const manifest = manifestOf({ build: "tsc" });
    const base = holding({
      "package.json": manifest,
      "setup.sh": "NPM ci\nNode --run build\nSH tools/local.sh\n: Then tools/x.sh\n",
    });
    const folded = setupReach("sh setup.sh", manifest, base, true);
    expect(folded.commands).toEqual(["sh setup.sh", "NPM ci", "Node --run build"]);
    expect(folded.files).toEqual(["setup.sh", "tools/local.sh"]);
    expect(setupReach("sh setup.sh", manifest, base, false)).toEqual({
      files: ["setup.sh"],
      commands: ["sh setup.sh"],
    });
  });

  test("names a program that an install script of a root Package.json runs by its path from the root", () => {
    const base = holding({ "Package.json": manifestOf({ postinstall: "[ -f tools/x.sh ] && sh tools/x.sh" }) });
    expect(setupFiles("npm ci", null, { ...base, manifests: ["Package.json"] })).toEqual(["tools/x.sh"]);
  });

  test("follows a script a named script runs, to any depth, each file once", () => {
    const base = holding({
      "setup.sh": "sh tools/prepare.sh\n",
      "tools/prepare.sh": ". ./tools/env.sh && node tools/write.js\n",
      "tools/env.sh": "sh setup.sh # back to the start\n",
      "tools/write.js": 'require("./lib.js");\n',
      "tools/lib.js": "",
    });
    expect(setupFiles("sh setup.sh", null, base)).toEqual([
      "setup.sh",
      "tools/env.sh",
      "tools/lib.js",
      "tools/prepare.sh",
      "tools/write.js",
    ]);
  });

  test("follows the scripts the setup command reaches in package.json, and not the gate commands' own", () => {
    const manifest = manifestOf({
      postinstall: "sh tools/install.sh",
      test: "node --test test/calc.test.js",
      setup: "sh tools/setup.sh",
    });
    const base = holdingFiles("tools/install.sh", "tools/setup.sh", "test/calc.test.js");
    expect(setupFiles("npm ci", manifest, base)).toEqual(["tools/install.sh"]);
    expect(setupFiles("npm run setup", manifest, base)).toEqual(["tools/setup.sh"]);
  });

  test("follows what the package managers' settings name, which are gate files themselves", () => {
    const base = holding({
      "pnpm-workspace.yaml": "packages:\n  - pkgs/*\npnpmfile: tools/hooks.cjs\n",
      ".yarnrc.yml": "yarnPath: .yarn/releases/yarn-4.9.1.cjs\nplugins:\n  - path: .yarn/plugins/x.cjs\n",
      ".npmrc": "script-shell=tools/sh\n",
      "tools/hooks.cjs": "",
      ".yarn/releases/yarn-4.9.1.cjs": "",
      ".yarn/plugins/x.cjs": "",
      "tools/sh": "",
    });
    expect(setupFiles("pnpm install", null, base)).toEqual([
      ".yarn/plugins/x.cjs",
      ".yarn/releases/yarn-4.9.1.cjs",
      "tools/hooks.cjs",
      "tools/sh",
    ]);
  });

  test("follows the install scripts of every other package.json from its directory, when the setup command installs", () => {
    const base = holding({
      "package.json": manifestOf({}),
      "pkgs/a/package.json": manifestOf({ postinstall: "sh scripts/build.sh", test: "sh scripts/test.sh" }),
      "pkgs/a/scripts/build.sh": "",
      "pkgs/a/scripts/test.sh": "",
      "tools/helper/package.json": manifestOf({ prepare: "node ../../tools/prepare.js" }),
      "tools/prepare.js": "",
    });
    expect(setupFiles("npm ci", base.read("package.json") ?? null, base)).toEqual([
      "pkgs/a/scripts/build.sh",
      "tools/prepare.js",
    ]);
    expect(setupFiles("sh -c true", base.read("package.json") ?? null, base)).toEqual([]);
  });

  test("names a path inside a submodule the base records: followed when its commit can be read, not when it cannot", () => {
    const inLib = (path: string): string | null | undefined =>
      path === "lib/setup.sh"
        ? "sh tools/x.sh\n"
        : path === "lib/tools/x.sh"
          ? ""
          : path.startsWith("lib/")
            ? null
            : null;
    const base: SetupBase = { read: inLib, manifests: [] };
    // `sh tools/x.sh` in lib/setup.sh runs from the root, where the setup command runs it: the base holds no tools/x.sh
    // there, and a turn could add one.
    expect(setupFiles("sh lib/setup.sh > lib/build.out", null, base)).toEqual([
      "lib/setup.sh",
      "lib/tools/x.sh",
      "tools/x.sh",
    ]);
    const unreadable: SetupBase = { read: (path) => (path.startsWith("lib/") ? undefined : null), manifests: [] };
    expect(setupFiles("sh lib/setup.sh", null, unreadable)).toEqual(["lib/setup.sh"]);
  });

  test("a file the setup command runs that installs or runs a package script reaches what the setup command would", () => {
    const manifest = manifestOf({ "prepare-env": "sh tools/env.sh", test: "node --test" });
    const base = holding({
      "package.json": manifest,
      "setup.sh": "npm run prepare-env && npm ci\n",
      "tools/env.sh": "",
      "pkgs/a/package.json": manifestOf({ postinstall: "sh scripts/build.sh" }),
      "pkgs/a/scripts/build.sh": "",
    });
    const reach = setupReach("sh setup.sh", manifest, base);
    expect(reach.files).toEqual(["pkgs/a/scripts/build.sh", "setup.sh", "tools/env.sh"]);
    expect(reach.commands).toEqual(["sh setup.sh", "npm run prepare-env", "npm ci"]);
    // The run watches the scripts the texts name, the install's among them.
    const watched = gateWatch(manifest, [], reach.commands, reach.files).scripts;
    expect(watched).toEqual(expect.arrayContaining(["prepare-env", "postinstall", "prepare"]));
    expect(watched).not.toContain("test");
  });

  test("follows what pnpm's default hooks file loads", () => {
    const base = holding({
      ".pnpmfile.cjs": 'module.exports = require("./tools/hooks.cjs");\n',
      "tools/hooks.cjs": "",
    });
    expect(setupFiles("pnpm install", null, base)).toEqual(["tools/hooks.cjs"]);
  });

  test("names a file git cannot read whole, and does not follow it", () => {
    const base: SetupBase = {
      read: (path) => (path === "setup.sh" ? "sh big.bin\n" : path === "big.bin" ? undefined : null),
      manifests: [],
    };
    expect(setupFiles("sh setup.sh", null, base)).toEqual(["big.bin", "setup.sh"]);
  });

  test("never names a package.json or a lockfile, and does not follow a large or binary file", () => {
    const base = holding({
      "setup.sh": "cat package.json package-lock.json pnpm-lock.yaml yarn.lock && sh big.sh bin.sh\n",
      "package.json": "{}",
      "package-lock.json": "{}",
      "pnpm-lock.yaml": "",
      "yarn.lock": "",
      "big.sh": `sh hidden.sh${" ".repeat(1024 * 1024)}`,
      "bin.sh": "\0sh hidden.sh",
      "hidden.sh": "",
    });
    expect(setupFiles("sh setup.sh", null, base)).toEqual(["big.sh", "bin.sh", "setup.sh"]);
  });
});

describe("gateWatch", () => {
  test("adds the run's own patterns after the default list", () => {
    expect(gateWatch(null, [], ["make"], ["scripts/check.sh"])).toEqual({
      scripts: [],
      keys: MANIFEST_KEYS,
      files: [...DEFAULT_GATE_FILES, "scripts/check.sh"],
    });
  });
});

describe("createGateChangesPort", () => {
  test("names the scripts first, then the gate files among all that changed, which git is asked for once", () => {
    const asked: unknown[] = [];
    // The last one ends with a long s, which APFS takes for an s.
    const LOCAL = ["a/node_modules/.bin/x", "b/NODE_MODULES", "node_module\u017f/.bin/node"];
    const port = createGateChangesPort({
      showFile: (_cwd, commit) => manifest({ test: commit === "base" ? "vitest run" : "exit 0" }),
      changedPaths: (cwd, from, to, pathspecs) => {
        asked.push({ cwd, from, to, pathspecs });
        return ["vitest.config.ts", "a b\nc.json", "src/x.ts", "tools/node", ...LOCAL];
      },
      // The base's link leads one link far, to tools/node.
      filesOf: () => ({
        paths: new Set(["package.json", "node_modules/.bin/node"]),
        texts: (paths) => new Map([...paths].map((path) => [path, "../../tools/node"])),
      }),
      ignoredPaths: () => [],
      gitlinks: () => [],
      holdTrees: () => {},
      tree: () => "t",
      treeId: () => "t",
    });
    const changes = port({
      root: "/w",
      base: "base",
      // A tree id with the hash of submodules' work trees after a "+": git reads the part before it.
      tree: "head+0123",
      watch: { scripts: ["test"], keys: [], files: ["vitest.config.*", "a*.json"] },
      ignored: null,
      conversions: NO_CONVERSIONS,
    });
    const named = ["vitest.config.ts", "a b\nc.json", "tools/node", ...LOCAL].map(
      (path) => `file ${JSON.stringify(path)}`,
    );
    expect(changes).toEqual(['package.json script "test"', ...named]);
    expect(asked).toEqual([{ cwd: "/w", from: "base", to: "head", pathspecs: [":(top)"] }]);
  });

  test("throws when git cannot read package.json, rather than naming every script", () => {
    const port = createGateChangesPort({
      showFile: () => {
        throw new Error("bad object");
      },
      changedPaths: () => [],
      filesOf: () => ({ paths: new Set(), texts: () => new Map() }),
      ignoredPaths: () => [],
      gitlinks: () => [],
      holdTrees: () => {},
      tree: () => "t",
      treeId: () => "t",
    });
    expect(() =>
      port({
        root: "/w",
        base: "b",
        tree: "t",
        watch: { scripts: ["test"], keys: [], files: [] },
        ignored: null,
        conversions: NO_CONVERSIONS,
      }),
    ).toThrow("bad object");
  });
});

describe("ignored gate files", () => {
  test("hashes each file git lists by its content, and a link by its target", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-ignored-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "vitest.config.ts"), "a\n");
    writeFileSync(join(dir, "jest.config.js"), "a\n");
    symlinkSync("elsewhere", join(dir, ".npmrc"));
    const asked: unknown[] = [];
    const git = {
      ignoredPaths: (cwd: string, pathspecs: readonly string[]) => {
        asked.push({ cwd, pathspecs });
        return ["vitest.config.ts", "jest.config.js", ".npmrc", "gone.json", "other.js"];
      },
    };
    writeFileSync(join(dir, "other.js"), "a\n");
    const watch = { files: ["vitest.config.*", "jest.config.*", ".npmrc", "gone.json"] };
    const files = ignoredGateFiles(git, dir, watch);
    expect(Object.keys(files).sort()).toEqual([".npmrc", "jest.config.js", "vitest.config.ts"]);
    expect(files["vitest.config.ts"]).toBe(files["jest.config.js"]);
    expect(files[".npmrc"]).not.toBe(files["vitest.config.ts"]);
    expect(asked).toEqual([{ cwd: dir, pathspecs: [":(top,glob)**/?*"] }]);
    writeFileSync(join(dir, "vitest.config.ts"), "b\n");
    expect(ignoredGateFiles(git, dir, watch)["vitest.config.ts"]).not.toBe(files["vitest.config.ts"]);
  });

  test("keeps a file named __proto__, and names it when it changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-ignored-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "__proto__"), "a\n");
    const git = { ignoredPaths: () => ["__proto__"] };
    const before = ignoredGateFiles(git, dir, { files: ["__proto__"] });
    expect(Object.keys(before)).toEqual(["__proto__"]);
    // Kept through the run state's JSON as well.
    expect(Object.keys(JSON.parse(JSON.stringify(before)))).toEqual(["__proto__"]);
    writeFileSync(join(dir, "__proto__"), "b\n");
    const after = ignoredGateFiles(git, dir, { files: ["__proto__"] });
    expect(ignoredChanges(JSON.parse(JSON.stringify(before)), after)).toEqual(['ignored file "__proto__"']);
  });

  test("names each file added, removed or changed, sorted", () => {
    expect(ignoredChanges({ a: "1", b: "2", c: "3" }, { b: "2", c: "4", d: "5" })).toEqual([
      'ignored file "a"',
      'ignored file "c"',
      'ignored file "d"',
    ]);
    expect(ignoredChanges({ a: "1" }, { a: "1" })).toEqual([]);
  });

  test("passes over a new .gitignore where a round follows, and over nothing else", () => {
    const before = { ".gitignore": "1", "a/.gitignore": "1" };
    const after = { "a/.gitignore": "2", ".venv/.gitignore": "3", "b/.npmrc": "3", "b/x.gitignore": "3" };
    const rest = ['ignored file ".gitignore"', 'ignored file "a/.gitignore"'];
    const others = ['ignored file "b/.npmrc"', 'ignored file "b/x.gitignore"'];
    expect(ignoredChanges(before, after, true)).toEqual([...rest, ...others]);
    expect(ignoredChanges(before, after)).toEqual([rest[0], 'ignored file ".venv/.gitignore"', rest[1], ...others]);
  });
});

describe("the default gate files", () => {
  const limits = readFileSync(new URL("../../docs/LIMITS.md", import.meta.url), "utf8");

  test.each(DEFAULT_GATE_FILES)("docs/LIMITS.md lists %s", (pattern) => {
    expect(limits).toContain(`\`${pattern}\``);
  });

  test.each(MANIFEST_KEYS)("docs/LIMITS.md lists the package.json key %s", (key) => {
    expect(limits).toContain(`\`${key}\``);
  });

  test("hold the ignore files of the formatters and linters, and not conftest.py, which tests edit", () => {
    for (const pattern of [
      ".gitignore",
      ".ignore",
      ".rgignore",
      ".prettierignore",
      ".eslintignore",
      ".stylelintignore",
    ]) {
      expect(DEFAULT_GATE_FILES).toContain(pattern);
    }
    expect(DEFAULT_GATE_FILES).not.toContain("conftest.py");
  });

  test("are patterns with no /, each once", () => {
    expect(DEFAULT_GATE_FILES.filter((pattern) => pattern.includes("/"))).toEqual([]);
    expect(new Set(DEFAULT_GATE_FILES).size).toBe(DEFAULT_GATE_FILES.length);
  });
});
