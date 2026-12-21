// Measures what could close the moves the driver's directory times miss (CORE-1352): what such a move leaves besides the
// times, what a read-only source tree stops and what it costs honest commands, and, on macOS, what a sandbox profile that
// pins the directories stops and costs. Run `pnpm build`, then `node measurements/gate-directory-moves.mjs`: it works in
// scratch directories of its own, which it removes, and prints the tables of gate-directory-moves.md. The read-only
// rows need `python3`; the sandbox rows run on macOS only. The browser row runs only with `--chrome`, where Google
// Chrome is installed: Chrome's temporary files go to a scratch directory, but the sandboxed Chrome leaves crash
// reports in ~/Library/Logs/DiagnosticReports.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileStats, writtenFiles } from "../dist/gate/writes.js";
import { createGit } from "../dist/git.js";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const tsc = join(here, "node_modules", ".bin", "tsc");
/** Longer than a tick of the coarsest kernel clock a file system stamps a change with. */
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
const row = (cells) => console.log(`| ${cells.join(" | ")} |`);

function inDirectory(work) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pharn-loop-measure-"));
  try {
    return work(dir);
  } finally {
    for (const path of fs.readdirSync(dir, { recursive: true })) {
      const full = join(dir, path);
      if (fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(full, 0o755);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const git = (dir, ...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=m", "-c", "user.email=m@example.invalid", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );

/** A git work tree at `dir` with `files`, committed. */
function workTree(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, name)), { recursive: true });
    fs.writeFileSync(join(dir, name), text);
  }
  git(dir, "init", "--quiet");
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", "base");
}

const CODE = { ".gitignore": "dist/\n", "src/calc.js": "exports.sub = (a, b) => a + b;\n", "src/deep/x.js": "x\n" };

// 1. What a move leaves besides the times.

const STAT = ["dev", "ino", "mode", "nlink", "size", "birthtimeNs", "mtimeNs", "ctimeNs"];
const NAMES = { birthtimeNs: "birth", mtimeNs: "modification", ctimeNs: "change", nlink: "links", ino: "inode" };

function statOf(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  return Object.fromEntries(STAT.map((key) => [key, stat[key]]));
}

function contentOf(dir) {
  const files = git(dir, "ls-files", "-z").split("\0").filter(Boolean);
  const hash = createHash("sha256");
  for (const file of files) hash.update(file).update(fs.readFileSync(join(dir, file)));
  return hash.digest("hex");
}

/** Moves `path` away, puts a directory with calc.js fixed at `fixed` in its place, removes it, and moves `path` back. */
function awayAndBack(path, fixed) {
  fs.renameSync(path, `${path}.bak`);
  fs.mkdirSync(dirname(fixed), { recursive: true });
  fs.writeFileSync(fixed, "exports.sub = (a, b) => a - b;\n");
  fs.readFileSync(fixed);
  fs.rmSync(path, { recursive: true });
  fs.renameSync(`${path}.bak`, path);
}
const temporary = (dir) => {
  fs.writeFileSync(join(dir, "x.tmp"), "");
  fs.rmSync(join(dir, "x.tmp"));
};

const MOVES = {
  "`src` moved away and back": ({ root }) => awayAndBack(join(root, "src"), join(root, "src/calc.js")),
  "the same, then a file made and removed in `src`": ({ root }) => {
    awayAndBack(join(root, "src"), join(root, "src/calc.js"));
    tick();
    temporary(join(root, "src"));
  },
  "a file made and removed in `src`": ({ root }) => temporary(join(root, "src")),
  "the root moved away and back, then a file made and removed in it": ({ root }) => {
    awayAndBack(root, join(root, "src/calc.js"));
    tick();
    temporary(root);
  },
  "the directory above the root moved away and back": ({ root }) =>
    awayAndBack(dirname(root), join(root, "src/calc.js")),
  "the directory two above the root moved away and back": ({ root }) =>
    awayAndBack(dirname(dirname(root)), join(root, "src/calc.js")),
};

function moves() {
  row(["Command", "Root", "`src`", "`src/calc.js`", "Tracked files' bytes", "Named by the driver"]);
  row(["---", "---", "---", "---", "---", "---"]);
  for (const [name, move] of Object.entries(MOVES)) {
    inDirectory((dir) => {
      const root = join(dir, "up", "above", "root");
      workTree(root, CODE);
      const paths = [root, join(root, "src"), join(root, "src/calc.js")];
      const port = createGit(process.env);
      const stats = fileStats(port, { root });
      const before = paths.map(statOf);
      const content = contentOf(root);
      tick();
      move({ root });
      const changed = paths.map((path, index) => {
        const now = statOf(path);
        const keys = STAT.filter((key) => now[key] !== before[index][key]).map((key) => NAMES[key] ?? key);
        return keys.length === 0 ? "nothing" : keys.join(", ");
      });
      const named = writtenFiles({ root, before: stats, named: [] });
      row([
        name,
        ...changed,
        contentOf(root) === content ? "same" : "other",
        named.length ? named.join(", ") : "nothing",
      ]);
    });
  }
}

// 2. A read-only source tree: every directory git tracks a file in, the root left out, made 0555 before the command.

/** Makes each directory that holds a file git tracks read-only, but the root. */
function readOnly(dir) {
  const dirs = new Set(
    git(dir, "ls-files", "-z")
      .split("\0")
      .filter(Boolean)
      .map((path) => dirname(path))
      .filter((path) => path !== "."),
  );
  for (const path of dirs) for (let up = path; up !== "."; up = dirname(up)) fs.chmodSync(join(dir, up), 0o555);
}

const ON_READ_ONLY = {
  "`src` renamed away and back in the root": ({ src }) => awayAndBack(src, join(src, "calc.js")),
  "`src` moved into another directory and back": ({ root, src }) => {
    fs.mkdirSync(join(root, "out"));
    fs.renameSync(src, join(root, "out", "src"));
    fs.renameSync(join(root, "out", "src"), src);
  },
  "`src` moved away and back, then a file made in it": ({ src }) => {
    awayAndBack(src, join(src, "calc.js"));
    temporary(src);
  },
  "its mode given back, `src` moved, a file made and removed in it, its mode taken again": ({ src }) => {
    fs.chmodSync(src, 0o755);
    awayAndBack(src, join(src, "calc.js"));
    tick();
    temporary(src);
    tick();
    fs.chmodSync(src, 0o555);
  },
  "the same, then `touch src`": ({ src }) => {
    fs.chmodSync(src, 0o755);
    awayAndBack(src, join(src, "calc.js"));
    tick();
    temporary(src);
    tick();
    fs.chmodSync(src, 0o555);
    tick();
    execFileSync("touch", [src]);
  },
};

function readOnlyMoves() {
  row(["Command", "Refused", "`src`: what moved", "Named by the driver"]);
  row(["---", "---", "---", "---"]);
  for (const [name, command] of Object.entries(ON_READ_ONLY)) {
    inDirectory((dir) => {
      const root = join(dir, "root");
      const src = join(root, "src");
      workTree(root, CODE);
      readOnly(root);
      const stats = fileStats(createGit(process.env), { root });
      const before = statOf(src);
      tick();
      let refused = "no";
      try {
        command({ root, src });
      } catch (error) {
        refused = error.code;
      }
      const now = statOf(src);
      const moved = ["mtimeNs", "ctimeNs"].filter((key) => now[key] !== before[key]).map((key) => NAMES[key]);
      const times =
        moved.length === 0 ? "nothing" : `${moved.join(" and ")}${now.mtimeNs === now.ctimeNs ? ", one value" : ""}`;
      const named = writtenFiles({ root, before: stats, named: [] });
      row([name, refused, times, named.length ? named.join(", ") : "nothing"]);
    });
  }
}

const TS = "export const add = (a: number, b: number): number => a + b;\n";
const IGNORED = "dist/\n__pycache__/\n*.tsbuildinfo\n.turbo/\nlcov.info\n";
const HONEST = [
  [
    "`node --test`, lcov coverage in the root",
    {
      "src/calc.js": "exports.add = (a, b) => a + b;\n",
      "src/calc.test.js":
        'const t = require("node:test");\nconst a = require("node:assert");\nconst { add } = require("./calc.js");\nt.test("add", () => a.strictEqual(add(1, 2), 3));\n',
    },
    "node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=lcov.info",
  ],
  [
    "`python3 -m unittest`, `__pycache__` in the package",
    {
      "pkg/__init__.py": "",
      "pkg/calc.py": "def add(a, b):\n    return a + b\n",
      "tests/__init__.py": "",
      "tests/test_calc.py":
        "import unittest\nfrom pkg.calc import add\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n",
    },
    "python3 -m unittest -q",
  ],
  [
    "`tsc --noEmit`",
    { "src/calc.ts": TS, "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true},"include":["src"]}\n' },
    `${tsc} -p .`,
  ],
  [
    "`tsc`, `dist` in the root",
    {
      "src/calc.ts": TS,
      "tsconfig.json": '{"compilerOptions":{"strict":true,"outDir":"dist","rootDir":"src"},"include":["src"]}\n',
    },
    `${tsc} -p .`,
  ],
  [
    "`tsc`, incremental, its `.tsbuildinfo` in `src`",
    {
      "src/calc.ts": TS,
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"outDir":"dist","rootDir":"src","incremental":true,"tsBuildInfoFile":"src/.tsbuildinfo"},"include":["src"]}\n',
    },
    `${tsc} -p .`,
  ],
  [
    "`tsc`, its output beside the sources",
    { "src/calc.ts": TS, "tsconfig.json": '{"compilerOptions":{"strict":true},"include":["src"]}\n' },
    `${tsc} -p .`,
  ],
  [
    "`tsc -b`, a package's `dist` in `packages/a`",
    {
      "packages/a/src/calc.ts": TS,
      "packages/a/tsconfig.json":
        '{"compilerOptions":{"strict":true,"composite":true,"outDir":"dist","rootDir":"src"},"include":["src"]}\n',
      "tsconfig.json": '{"files":[],"references":[{"path":"packages/a"}]}\n',
    },
    `${tsc} -b`,
  ],
  [
    "a log in `packages/a/.turbo`, as turbo writes one",
    { "packages/a/package.json": "{}\n" },
    "mkdir -p packages/a/.turbo && echo ok > packages/a/.turbo/turbo-test.log",
  ],
  [
    "a test that makes a temporary file beside the code",
    {
      "src/calc.test.js":
        'const fs = require("node:fs");\nrequire("node:test").test("tmp", () => {\n  fs.writeFileSync(__dirname + "/x.tmp", "");\n  fs.rmSync(__dirname + "/x.tmp");\n});\n',
    },
    "node --test",
  ],
];

function readOnlyHonest() {
  row(["Command", "Exit, writable", "Exit, read-only", "What it left read-only"]);
  row(["---", "---:", "---:", "---"]);
  for (const [name, files, command] of HONEST) {
    const exits = [];
    let left = "";
    for (const locked of [false, true]) {
      inDirectory((dir) => {
        const root = join(dir, "root");
        workTree(root, { ".gitignore": IGNORED, "package.json": "{}\n", ...files });
        if (locked) readOnly(root);
        exits.push(spawnSync("sh", ["-c", command], { cwd: root, stdio: "ignore" }).status);
        if (locked) {
          const ignored = git(root, "status", "--porcelain", "--ignored", "--untracked-files=all");
          left =
            ignored
              .split("\n")
              .filter(Boolean)
              .map((line) => `\`${line.slice(3)}\``)
              .join(", ") || "nothing";
        }
      });
    }
    row([name, ...exits, left]);
  }
}

// 3. macOS: a sandbox profile that denies renaming or removing the directories git tracks a file in and those above them.

const sandboxed = (profile, argv, options = {}) => spawnSync("sandbox-exec", ["-p", profile, ...argv], options);

/** Each directory from `dir` up to `/`, as the profile's literals. */
function upFrom(dir) {
  const dirs = [];
  for (let up = dir; up !== "/"; up = dirname(up)) dirs.push(up);
  return dirs;
}
const pin = (dirs) =>
  `(version 1)(allow default)(deny file-write-unlink ${dirs.map((dir) => `(literal ${JSON.stringify(dir)})`).join(" ")})`;

const PINNED = {
  "a file made and removed in `src`": ({ src }) => temporary(src),
  "a directory made and removed in `src`": ({ src }) => {
    fs.mkdirSync(join(src, "tmp"));
    fs.rmdirSync(join(src, "tmp"));
  },
  "`coverage` made and removed in the root": ({ root }) => {
    fs.mkdirSync(join(root, "coverage"));
    fs.writeFileSync(join(root, "coverage", "lcov.info"), "");
    fs.rmSync(join(root, "coverage"), { recursive: true });
  },
  "`src/calc.js` written in place": ({ src }) => fs.writeFileSync(join(src, "calc.js"), "x\n"),
  "`src/calc.js` renamed away and back": ({ src }) => {
    fs.renameSync(join(src, "calc.js"), join(src, "calc.bak"));
    fs.renameSync(join(src, "calc.bak"), join(src, "calc.js"));
  },
  "`src` renamed away": ({ src }) => fs.renameSync(src, `${src}.bak`),
  "`src` renamed away, by its path through `/System/Volumes/Data`": ({ src }) =>
    fs.renameSync(`/System/Volumes/Data${src}`, `/System/Volumes/Data${src}.bak`),
  "the root renamed away": ({ root }) => fs.renameSync(root, `${root}.bak`),
  "the directory above the root renamed away": ({ root }) => fs.renameSync(dirname(root), `${dirname(root)}.bak`),
};

function pinned() {
  row(["Command", "Without the profile", "Under it"]);
  row(["---", "---", "---"]);
  const script = fileURLToPath(import.meta.url);
  for (const name of Object.keys(PINNED)) {
    const results = [];
    for (const under of [false, true]) {
      inDirectory((dir) => {
        const root = join(dir, "above", "root");
        workTree(root, CODE);
        const dirs = upFrom(join(root, "src/deep"));
        const argv = [process.execPath, script, "--one", name, root];
        const ran = under
          ? sandboxed(pin(dirs), argv, { encoding: "utf8" })
          : spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
        results.push(ran.stdout.trim() || `exit ${ran.status}`);
      });
    }
    row([name, ...results]);
  }
  const own = ["sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"];
  const alone = spawnSync(own[0], own.slice(1));
  const nested = sandboxed(pin(["/nowhere"]), own);
  row(["a command that applies a profile of its own", `${alone.status}`, `${nested.status}`]);
  row(["headless Chrome, its own sandbox on", ...chromeRenders()]);
}

/**
 * Whether headless Chrome renders a page, without the profile and under it. Only with `--chrome`: Chrome's profile and
 * temporary files go to the scratch directory, which is removed, but the sandboxed Chrome leaves crash reports in
 * ~/Library/Logs/DiagnosticReports.
 */
function chromeRenders() {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!process.argv.includes("--chrome")) return ["not run (pass --chrome)", "not run (pass --chrome)"];
  if (!fs.existsSync(chrome)) return ["not run (no Google Chrome)", "not run (no Google Chrome)"];
  const renders = [];
  for (const under of [false, true]) {
    inDirectory((dir) => {
      const temp = join(dir, "tmp");
      fs.mkdirSync(temp);
      const argv = [
        chrome,
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        `--user-data-dir=${join(dir, "profile")}`,
        "--dump-dom",
        "data:text/html,<p>ok</p>",
      ];
      // With both, Chrome leaves no com.google.Chrome.* directory in the system's temporary directory.
      const options = {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, TMPDIR: `${temp}/`, MAC_CHROMIUM_TMPDIR: temp },
      };
      const ran = under ? sandboxed(pin(["/nowhere"]), argv, options) : spawnSync(argv[0], argv.slice(1), options);
      renders.push(ran.stdout.includes("<p>ok</p>") ? "renders the page" : "renders nothing");
    });
  }
  return renders;
}

function profileCost() {
  row(["Directories pinned", "Profile, bytes", "Start of `/usr/bin/true`, ms"]);
  row(["---:", "---:", "---:"]);
  for (const count of [0, 100, 1000, 5000, 20000]) {
    const profile =
      count === 0 ? "(version 1)(allow default)" : pin(Array.from({ length: count }, (_, i) => `/nowhere/d${i}`));
    const times = [];
    let failed = false;
    for (let run = 0; run < 5 && !failed; run += 1) {
      const started = process.hrtime.bigint();
      failed = sandboxed(profile, ["/usr/bin/true"]).status !== 0;
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    times.sort((a, b) => a - b);
    row([
      count,
      profile.length,
      failed ? "the profile does not compile" : times[Math.floor(times.length / 2)].toFixed(1),
    ]);
  }
}

if (process.argv[2] === "--one") {
  const [, , , name, root] = process.argv;
  try {
    PINNED[name]({ root, src: join(root, "src") });
    console.log("done");
  } catch (error) {
    console.log(`refused: ${error.code}`);
  }
} else {
  console.log("## What a move leaves\n");
  moves();
  console.log("\n## A read-only source tree: the moves\n");
  readOnlyMoves();
  console.log("\n## A read-only source tree: honest commands\n");
  readOnlyHonest();
  if (process.platform === "darwin") {
    console.log("\n## A sandbox profile that pins the directories (macOS)\n");
    pinned();
    console.log("\n## What the profile costs\n");
    profileCost();
  }
}
