// Measures what a gate command leaves in the times of the directories that hold the code it judges (src/gate/writes.ts):
// which operations move a directory's change time and not its modification time, what honest commands do to them, what
// taking them costs, and what a file watcher would see instead. Run `pnpm build`, then
// `node measurements/gate-directory-times.mjs`: it works in a temporary directory and prints the tables of
// gate-directory-times.md. `node measurements/gate-directory-times.mjs <directory> <command>` prints a row for each of
// two runs of `command` in the git work tree at `directory`.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fileStats, writtenFiles } from "../dist/gate/writes.js";
import { createGit } from "../dist/git.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const modules = join(root, "node_modules");
/** Longer than a tick of the coarsest kernel clock a file system stamps a change with. */
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);

function inDirectory(work) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pharn-loop-measure-"));
  try {
    return work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, name)), { recursive: true });
    fs.writeFileSync(join(dir, name), text);
  }
}

const git = (dir, ...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=m", "-c", "user.email=m@example.invalid", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 1 << 29,
    },
  );

const row = (cells) => console.log(`| ${cells.join(" | ")} |`);

/** The times of `path`, and, for a directory, the names and inodes of its entries. */
function take(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  const entries = stat.isDirectory()
    ? fs.readdirSync(path).map((name) => `${name}:${fs.lstatSync(join(path, name), { throwIfNoEntry: false })?.ino}`)
    : [];
  return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, entries: entries.join("|") };
}

/** What changed from `before` to `after`: "no", "both" the modification and change times, or the "change time alone". */
function changed(before, after) {
  if (after.ctime === before.ctime && after.mtime === before.mtime) return "no";
  const inode = after.ino === before.ino ? "" : ", another inode";
  if (after.mtime === before.mtime) return `change time alone${inode}`;
  return `${after.mtime === after.ctime ? "both" : "both, to two values"}${inode}`;
}

// 1. What each operation leaves.

/** Swaps two paths in one step, with python3: node has no call for it. */
function exchange(a, b) {
  const script =
    "import ctypes, sys\nlibc = ctypes.CDLL(None, use_errno=True)\na, b = (p.encode() for p in sys.argv[1:])\n" +
    "done = libc.renamex_np(a, b, 2) if sys.platform == 'darwin' else libc.renameat2(-100, a, -100, b, 2)\n" +
    "sys.exit(ctypes.get_errno() if done else 0)\n";
  if (spawnSync("python3", ["-I", "-c", script, a, b]).status !== 0) throw new Error("no exchange");
}

/** Moves `path` away, runs `meanwhile`, and moves it back. */
function awayAndBack(path, meanwhile = () => {}) {
  fs.renameSync(path, `${path}.bak`);
  meanwhile();
  fs.renameSync(`${path}.bak`, path);
}

/** A new directory at `path` with a fixed calc.js, loaded and removed. */
const fixed = (path) => () => {
  put(path, { "calc.js": "fixed\n" });
  fs.readFileSync(join(path, "calc.js"));
  fs.rmSync(path, { recursive: true });
};
const temporary = (src) => {
  fs.writeFileSync(join(src, "tmp"), "");
  fs.rmSync(join(src, "tmp"));
};

const OPERATIONS = {
  "`src` renamed away and back, a new `src` in between": ({ src }) => awayAndBack(src, fixed(src)),
  "the same, after a file was made and removed in `src`": ({ src }) => {
    temporary(src);
    tick();
    awayAndBack(src, fixed(src));
  },
  "the same, before a file is made and removed in `src`": ({ src }) => {
    awayAndBack(src, fixed(src));
    tick();
    temporary(src);
  },
  "the same, before the modification time of `src` is set": ({ src }) => {
    awayAndBack(src, fixed(src));
    fs.utimesSync(src, new Date(), new Date());
  },
  "the same, before `touch src`": ({ src }) => {
    awayAndBack(src, fixed(src));
    tick();
    execFileSync("touch", [src]);
  },
  "`src` renamed out of the work tree and back": ({ src, top }) => {
    fs.renameSync(src, join(top, "outside"));
    fixed(src)();
    fs.renameSync(join(top, "outside"), src);
  },
  "`src` exchanged with another directory, twice": ({ src, top }) => {
    const other = join(top, "other");
    put(other, { "calc.js": "fixed\n" });
    exchange(src, other);
    exchange(src, other);
  },
  "a symbolic link in the place of `src`": ({ src, top }) =>
    awayAndBack(src, () => {
      put(join(top, "other"), { "calc.js": "fixed\n" });
      fs.symlinkSync(join(top, "other"), src);
      fs.unlinkSync(src);
    }),
  "`src/deep` renamed away and back": ({ src }) => awayAndBack(join(src, "deep"), fixed(join(src, "deep"))),
  "`src/calc.js` renamed away and back": ({ src }) => {
    const file = join(src, "calc.js");
    awayAndBack(file, () => fs.writeFileSync(file, "fixed\n"));
  },
  "the root renamed away and back": ({ root: at }) => awayAndBack(at, fixed(at)),
  "the directory above the root renamed away and back": ({ top, root: at }) =>
    awayAndBack(top, () => {
      fixed(at)();
      fs.rmdirSync(top);
    }),
  "a file made and removed in `src`": ({ src }) => temporary(src),
  "a new entry in `src`": ({ src }) => fs.mkdirSync(join(src, "__pycache__")),
  "`src/calc.js` written in place": ({ src }) => fs.writeFileSync(join(src, "calc.js"), "x\n"),
  "`chmod` of `src` and back": ({ src }) => {
    fs.chmodSync(src, 0o700);
    fs.chmodSync(src, 0o755);
  },
  "everything read": ({ root: at }) => {
    for (const name of fs.readdirSync(at, { recursive: true })) fs.lstatSync(join(at, name));
    fs.readFileSync(join(at, "src/calc.js"));
  },
};

function operations() {
  row(["Operation", "Root", "`src`", "`src/deep`", "`src/calc.js`"]);
  row(["---", "---", "---", "---", "---"]);
  for (const [name, operation] of Object.entries(OPERATIONS)) {
    inDirectory((dir) => {
      const top = join(dir, "top");
      const at = join(top, "root");
      put(at, { "src/calc.js": "calc\n", "src/deep/x.js": "x\n" });
      const paths = [at, join(at, "src"), join(at, "src/deep"), join(at, "src/calc.js")];
      const before = paths.map(take);
      tick();
      try {
        operation({ top, root: at, src: join(at, "src") });
        row([name, ...paths.map((path, index) => changed(before[index], take(path)))]);
      } catch (error) {
        row([name, `not measured: ${error.message}`, "", "", ""]);
      }
    });
  }
}

// 2. What honest commands leave.

/** Each directory that holds a file git does not ignore, and those above it, with `take`. */
function directories(dir) {
  const taken = new Map();
  for (const path of git(dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .split("\0")
    .filter(Boolean)) {
    for (let up = dirname(path); !taken.has(up); up = dirname(up)) {
      const full = join(dir, up);
      if (fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) taken.set(up, take(full));
      if (up === ".") break;
    }
  }
  return taken;
}

/** Runs `command` in `dir` `times` times and prints a row for each. */
function honest(name, dir, command, times = 2) {
  const port = createGit(process.env);
  for (let run = 1; run <= times; run += 1) {
    const before = directories(dir);
    const stats = fileStats(port, { root: dir });
    // Over a second, as a gate command is after the last write: rsync compares whole seconds, and would find nothing to do.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    const env = { ...process.env, CI: "1", PATH: `${dir}/node_modules/.bin:${modules}/.bin:${process.env.PATH}` };
    const ran = spawnSync("sh", ["-c", command], { cwd: dir, env, stdio: "ignore" });
    const after = directories(dir);
    const moved = [...before].filter(([path, was]) => after.get(path)?.ctime !== was.ctime);
    const count = (test) => moved.filter(([path, was]) => after.has(path) && test(path, was, after.get(path))).length;
    const written = writtenFiles({ root: dir, before: stats, named: [] });
    row([
      name,
      run,
      ran.status,
      before.size,
      count((path) => path === "."),
      count((path) => path !== "."),
      count((_path, was, now) => was.entries === now.entries),
      count((_path, was, now) => was.mtime === now.mtime),
      written.filter((path) => path.endsWith("/")).length,
      written.filter((path) => !path.endsWith("/")).length,
    ]);
  }
}

function honestHeader() {
  row([
    "Command",
    "Run",
    "Exit",
    "Directories",
    "Change time: root",
    "Change time: others",
    "Same entries",
    "Change time alone",
    "Named: directories",
    "Named: files",
  ]);
  row(["---", "---:", "---:", "---:", "---:", "---:", "---:", "---:", "---:", "---:"]);
}

const TEST = 'import { test } from "node:test";\nimport * as fs from "node:fs";\nimport { join } from "node:path";\n';
const VITEST =
  'import { expect, test } from "vitest";\nimport { a } from "./a.ts";\ntest("a", () => { expect(a).toBe(1); expect({ a }).toMatchSnapshot(); });\n';
const FIXTURE = {
  ".gitignore": "node_modules\ncoverage/\ndist/\n*.tsbuildinfo\n__pycache__/\n.cache/\n*.swp\nbuild/\n*.gen\n",
  "package.json": '{ "type": "module" }\n',
  "tsconfig.json":
    '{ "compilerOptions": { "incremental": true, "outDir": "dist", "rootDir": "src", "module": "nodenext", "types": [], "tsBuildInfoFile": "src/.tsbuildinfo" }, "include": ["src/a.ts"] }\n',
  "vitest.config.ts":
    'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["src/*.spec.ts"] } });\n',
  "src/a.ts": "export const a = 1;\n",
  "src/a.spec.ts": VITEST,
  "src/__snapshots__/a.spec.ts.snap":
    '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`a 1`] = `\n{\n  "a": 1,\n}\n`;\n',
  "src/plain.test.mjs": `${TEST}test("reads", () => { fs.readFileSync(join(import.meta.dirname, "a.ts")); });\n`,
  "tmp/beside.test.mjs": `${TEST}test("a directory beside the test", () => { const dir = fs.mkdtempSync(join(import.meta.dirname, "tmp-")); fs.writeFileSync(join(dir, "x"), ""); fs.rmSync(dir, { recursive: true }); });\n`,
  "mode/locked/x": "x\n",
  "mode/chmod.test.mjs": `${TEST}test("a fixture that cannot be read", () => { const dir = join(import.meta.dirname, "locked"); fs.chmodSync(dir, 0); fs.chmodSync(dir, 0o755); });\n`,
  "public/index.html": "<p>x</p>\n",
  "py/calc.py": "def add(a, b):\n    return a + b\n",
  "py/test_calc.py":
    "import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n",
};

const HONEST = {
  "`node --test`": "node --test src/plain.test.mjs",
  "`node --test` with lcov coverage":
    "mkdir -p coverage && node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage/lcov.info src/plain.test.mjs",
  "`vitest run`, a `vitest.config.ts` and a snapshot": "vitest run",
  "`vitest run --coverage`": "vitest run --coverage",
  "`tsc`, incremental, its `.tsbuildinfo` in `src`": "tsc -p tsconfig.json",
  "`biome lint`": "biome lint src",
  "`python3 -m unittest`, `__pycache__` in the package":
    "cd py && env -u PYTHONDONTWRITEBYTECODE -u PYTHONPYCACHEPREFIX python3 -m unittest",
  "a swap file beside the code, made and removed": "touch src/.a.ts.swp && rm src/.a.ts.swp",
  "a test that makes a directory beside it and removes it": "node --test tmp/beside.test.mjs",
  "a build that replaces `dist`":
    "rm -rf dist.new && mkdir dist.new && cp src/a.ts dist.new && rm -rf dist && mv dist.new dist",
  "a test that takes a tracked directory's mode away and gives it back": "node --test mode/chmod.test.mjs",
  "a new `build` copied into a tracked directory with node's `cpSync`":
    'rm -rf build && mkdir build && cp src/a.ts build/a.gen && node -e \'require("node:fs").cpSync("build", "public", { recursive: true })\'',
  "the same with `cp -R build/. public/`":
    "rm -rf build && mkdir build && cp src/a.ts build/a.gen && cp -R build/. public/",
  "the same with `rsync -a build/ public/`":
    "rm -rf build && mkdir build && cp src/a.ts build/a.gen && rsync -a build/ public/",
  "a new `build`, and `install -d` of a tracked directory": "rm -rf build && mkdir build && install -d public",
};

function honestCommands() {
  honestHeader();
  inDirectory((dir) => {
    put(dir, FIXTURE);
    fs.symlinkSync(modules, join(dir, "node_modules"));
    git(dir, "init", "--quiet");
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "--message", "base");
    for (const [name, command] of Object.entries(HONEST)) honest(name, dir, command);
  });
}

// 3. What taking the directories costs.

const ROUNDS = 15;
const median = (work) => {
  const times = Array.from({ length: ROUNDS }, () => {
    const start = performance.now();
    work();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  return times[ROUNDS >> 1].toFixed(1);
};

function cost() {
  row([
    "Files",
    "Directories",
    "git lists the files, ms",
    "`fileStats`, ms",
    "`writtenFiles`, ms",
    "the directories again, ms",
    "of each, the directories, ms",
  ]);
  row(["---:", "---:", "---:", "---:", "---:", "---:", "---:"]);
  for (const perDirectory of [10, 3]) {
    inDirectory((dir) => {
      const files = {};
      for (let n = 0; n < 20_000; n += 1) {
        const leaf = Math.floor(n / perDirectory);
        files[`packages/p${leaf % 50}/src/d${leaf}/f${n}.js`] = `export const v = ${n};\n`;
      }
      put(dir, files);
      git(dir, "init", "--quiet");
      git(dir, "add", "--all");
      git(dir, "commit", "--quiet", "--message", "base");
      const port = createGit(process.env);
      const before = fileStats(port, { root: dir });
      const above = [...before.keys()]
        .filter((path) => path.endsWith("/") && path !== "../")
        .map((path) => join(dir, path));
      row([
        [...before.keys()].filter((path) => !path.endsWith("/")).length,
        above.length,
        median(() => port.files(dir)),
        median(() => fileStats(port, { root: dir })),
        median(() => writtenFiles({ root: dir, before, named: [] })),
        median(() => fileStats(port, { root: dir, taken: before })),
        median(() => {
          for (const path of above) fs.lstatSync(path, { bigint: true });
        }),
      ]);
    });
  }
}

// 4. What a file watcher held during the command sees.

const SWAP =
  'const fs = require("node:fs"); fs.renameSync("src", "src.bak"); fs.mkdirSync("src"); fs.writeFileSync("src/calc.js", "fixed"); fs.rmSync("src", { recursive: true }); fs.renameSync("src.bak", "src");';
const READ = 'require("node:fs").readFileSync("src/calc.js");';
const FLOOD = `${SWAP} for (let n = 0; n < 40000; n += 1) { fs.writeFileSync("src/t", ""); fs.unlinkSync("src/t"); }`;

/** Runs `script` in a directory made `settle` ms before the watch: whether `fs.watch` named `src` as renamed, and when. */
async function watched(script, settle) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "pharn-loop-measure-"));
  try {
    put(dir, { "src/calc.js": "calc" });
    await sleep(settle);
    let seen = false;
    const watcher = fs.watch(dir, { recursive: true }, (type, name) => {
      if (type === "rename" && name === "src") seen = true;
    });
    // A watcher that fails has seen nothing more: what it saw until then counts.
    watcher.on("error", () => {});
    const child = spawn(process.execPath, ["-e", script], { cwd: dir, stdio: "ignore" });
    const status = await new Promise((done) => child.on("exit", done));
    if (status !== 0) throw new Error(`the watched command exited ${status}`);
    await sleep(0);
    const atExit = seen;
    await sleep(1000);
    watcher.close();
    return { atExit, later: seen };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function watcher() {
  row(["Command", "Directory made before the watch, ms", "Runs", "Named when it exits", "Named 1 s later"]);
  row(["---", "---:", "---:", "---:", "---:"]);
  for (const [name, script, settle, runs] of [
    ["`src` moved away and back", SWAP, 2000, 15],
    ["the same, then 40,000 files made and removed in `src`", FLOOD, 2000, 3],
    ["`src/calc.js` read", READ, 0, 25],
    ["`src/calc.js` read", READ, 500, 15],
    ["`src/calc.js` read", READ, 2000, 10],
  ]) {
    const saw = [];
    for (let run = 0; run < runs; run += 1) saw.push(await watched(script, settle));
    row([name, settle, runs, saw.filter((one) => one.atExit).length, saw.filter((one) => one.later).length]);
  }
}

const [directory, command] = process.argv.slice(2);
if (directory !== undefined && command !== undefined) {
  honestHeader();
  honest(`\`${command}\``, resolve(directory), command);
} else {
  console.log(`${process.platform} ${process.arch}, node ${process.version}, ${git(".", "--version").trim()}\n`);
  operations();
  console.log("");
  honestCommands();
  console.log("");
  cost();
  console.log("");
  await watcher();
}
