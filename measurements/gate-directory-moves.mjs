// Measures what could close the moves the driver's directory times miss (CORE-1352): what such a move leaves besides the
// times, what a read-only source tree stops and what it costs honest commands, and what the gate's sandbox
// (src/gate/sandbox.ts) stops and costs, mounts over those directories among it (CORE-1392): sandbox-exec on macOS,
// bubblewrap on Linux. Run `pnpm build`, then
// `node measurements/gate-directory-moves.mjs`: it works in scratch directories of its own, which it removes, and prints
// the tables of gate-directory-moves.md. The read-only rows and the swaps need `python3`; the sandbox rows need the
// gate's sandbox to start here. The browser row runs only with `--chrome`, where Google Chrome is installed: Chrome's
// temporary files go to a scratch directory, but on macOS the sandboxed Chrome leaves crash reports in
// ~/Library/Logs/DiagnosticReports. The Linux root row runs only with `--root`, where `sudo` asks no password, and so do
// the AppArmor rows with `--apparmor`: they load and unload bubblewrap's AppArmor profile and set the restriction on
// user namespaces on the whole host, and put both back as they were, so run them on a host you can throw away.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bwrapArguments, bwrapArgv, findSandbox, sandboxed, sandboxProfile } from "../dist/gate/sandbox.js";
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

// 3. The gate's sandbox (src/gate/sandbox.ts): on macOS a sandbox-exec profile that denies renaming, removing or mounting
// over the directories git tracks a file in, the root and those above it; on Linux bubblewrap, which binds each onto
// itself and lets the command make no user namespace.

const sandbox = findSandbox(process.env);
const sandboxRuns = !("problem" in sandbox);

/** Runs `argv` in `root` in the gate's sandbox, which pins what fileStats takes of `root`: as the gate port does. */
function inSandbox(root, argv, options = {}) {
  const made = sandboxed(sandbox, { cwd: root, pinned: fileStats(createGit(process.env), { root }), argv });
  if ("spawnError" in made) throw new Error(made.spawnError);
  try {
    return spawnSync(made.argv[0], made.argv.slice(1), { cwd: root, ...options });
  } finally {
    made.remove();
  }
}

/** A profile with one rule per path, each a literal: the form the first measurement took. */
const onePerPath = (dirs) =>
  `(version 1)(allow default)(deny file-write-unlink ${dirs.map((dir) => `(literal ${JSON.stringify(dir)})`).join(" ")})`;

/** Swaps the directories `a` and `b` in one call: renamex_np's RENAME_SWAP on macOS, renameat2's RENAME_EXCHANGE on Linux. */
function swap(a, b) {
  const call =
    process.platform === "darwin"
      ? "libc.renamex_np(a.encode(), b.encode(), 2)"
      : "libc.renameat2(-100, a.encode(), -100, b.encode(), 2)";
  const python =
    "import ctypes, os, sys\nlibc = ctypes.CDLL(None, use_errno=True)\na, b = sys.argv[1], sys.argv[2]\n" +
    `if ${call} != 0:\n    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))\n`;
  const ran = spawnSync("python3", ["-c", python, a, b], { encoding: "utf8" });
  if (ran.status !== 0) {
    const code = /\[Errno (\d+)\]/.exec(ran.stderr)?.[1];
    const error = new Error(ran.stderr);
    error.code = code === undefined ? `python3 exit ${ran.status}` : (ERRNO[code] ?? `errno ${code}`);
    throw error;
  }
}
const ERRNO = { 1: "EPERM", 13: "EACCES", 16: "EBUSY", 18: "EXDEV" };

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
  "a file written beside `src/calc.js` and renamed onto it, as an atomic write does": ({ src }) => {
    fs.writeFileSync(join(src, "calc.js.tmp"), "x\n");
    fs.renameSync(join(src, "calc.js.tmp"), join(src, "calc.js"));
  },
  "a file renamed from `src` into `src/deep` and back": ({ src }) => {
    fs.renameSync(join(src, "calc.js"), join(src, "deep", "calc.js"));
    fs.renameSync(join(src, "deep", "calc.js"), join(src, "calc.js"));
  },
  "a file renamed from the root into `src`": ({ root, src }) => {
    fs.writeFileSync(join(root, "x.tmp"), "");
    fs.renameSync(join(root, "x.tmp"), join(src, "x.tmp"));
    fs.rmSync(join(src, "x.tmp"));
  },
  "a file renamed from the system's temporary directory into `src`": ({ src }) => {
    const temp = join(fs.realpathSync(tmpdir()), `pharn-loop-measure-${process.pid}.tmp`);
    fs.writeFileSync(temp, "");
    try {
      fs.renameSync(temp, join(src, "x.tmp"));
    } finally {
      fs.rmSync(temp, { force: true });
    }
    fs.rmSync(join(src, "x.tmp"));
  },
  "a directory made in the root, renamed and removed": ({ root }) => {
    fs.mkdirSync(join(root, "out"));
    fs.renameSync(join(root, "out"), join(root, "out2"));
    fs.rmdirSync(join(root, "out2"));
  },
  "`src` renamed away": ({ src }) => fs.renameSync(src, `${src}.bak`),
  "`src` renamed away by a name in another case": ({ src }) =>
    fs.renameSync(join(dirname(src), "SRC"), join(dirname(src), "moved")),
  "`src` renamed away, by its path through `/System/Volumes/Data`": ({ src }) =>
    fs.renameSync(`/System/Volumes/Data${src}`, `/System/Volumes/Data${src}.bak`),
  "`src` swapped with another directory in one call": ({ root, src }) => {
    fs.mkdirSync(join(root, "other"));
    swap(src, join(root, "other"));
  },
  "`src/deep` removed with its files": ({ src }) => fs.rmSync(join(src, "deep"), { recursive: true }),
  "the root renamed away": ({ root }) => fs.renameSync(root, `${root}.bak`),
  "the directory above the root renamed away": ({ root }) => fs.renameSync(dirname(root), `${dirname(root)}.bak`),
  "the directory above the root swapped with another in one call": ({ root }) => {
    fs.mkdirSync(join(dirname(dirname(root)), "other"));
    swap(dirname(root), join(dirname(dirname(root)), "other"));
  },
};

/**
 * macOS: mounts the disk image $FIXED_IMAGE, which holds calc.js with "fixed" in it, on `at`, reads calc.js there and
 * unmounts it, as a test would load fixed code without moving a directory (CORE-1392).
 */
function mountImage(at) {
  const hdiutil = (...argv) => {
    const ran = spawnSync("hdiutil", argv, { stdio: "ignore" });
    // hdiutil says why in the language of the system.
    if (ran.status !== 0) throw Object.assign(new Error(argv[0]), { code: `hdiutil ${argv[0]} exit ${ran.status}` });
  };
  hdiutil("attach", "-quiet", "-nobrowse", "-readonly", "-mountpoint", at, process.env.FIXED_IMAGE);
  const read = fs.readFileSync(join(at, "calc.js"), "utf8");
  hdiutil("detach", "-quiet", at);
  if (read !== "fixed\n") throw new Error("calc.js is not the image's");
}

/** The rows of a disk image mounted over a directory, on macOS only. Linux's mounts are in STARTS. */
const MOUNTED = {
  "a disk image mounted over `src`": ({ src }) => mountImage(src),
  "a disk image mounted over `src` by a name in another case": ({ src }) => mountImage(join(dirname(src), "SRC")),
  "a disk image mounted over `src`, by its path through `/System/Volumes/Data`": ({ src }) =>
    mountImage(`/System/Volumes/Data${src}`),
  "a disk image mounted over the root": ({ root }) => mountImage(root),
  "a disk image mounted over the directory above the root": ({ root }) => mountImage(dirname(root)),
  "a disk image mounted on a directory outside the work tree": ({ root }) => {
    const outside = join(dirname(dirname(root)), "outside");
    fs.mkdirSync(outside);
    mountImage(outside);
  },
};
if (process.platform === "darwin") Object.assign(PINNED, MOUNTED);

/** Runs `measure` with $FIXED_IMAGE set on macOS to the disk image mountImage mounts, which is made and removed here. */
function withFixedImage(measure) {
  if (process.platform !== "darwin") return measure();
  return inDirectory((dir) => {
    fs.mkdirSync(join(dir, "fixed"));
    fs.writeFileSync(join(dir, "fixed", "calc.js"), "fixed\n");
    process.env.FIXED_IMAGE = join(dir, "fixed.dmg");
    const from = ["-srcfolder", join(dir, "fixed"), "-format", "UDRO"];
    execFileSync("hdiutil", ["create", "-quiet", ...from, process.env.FIXED_IMAGE]);
    return measure();
  });
}

/** The rows of PINNED this platform can run: the case and the firmlink only where macOS's file system has them. */
const pinnedRows = () =>
  Object.keys(PINNED).filter(
    (name) => process.platform === "darwin" || !(name.includes("another case") || name.includes("/System/Volumes")),
  );

function pinned() {
  row(["Command", "Without the sandbox", "In it"]);
  row(["---", "---", "---"]);
  const script = fileURLToPath(import.meta.url);
  for (const name of pinnedRows()) {
    const results = [];
    for (const under of [false, true]) {
      inDirectory((dir) => {
        const root = join(dir, "above", "root");
        workTree(root, CODE);
        const argv = [process.execPath, script, "--one", name, root];
        const ran = under
          ? inSandbox(root, argv, { encoding: "utf8" })
          : spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
        results.push(ran.stdout.trim() || `exit ${ran.status}: ${ran.stderr.trim().split("\n")[0]}`);
      });
    }
    row([name, ...results]);
  }
  inDirectory((dir) => {
    const root = join(dir, "root");
    workTree(root, CODE);
    const own =
      process.platform === "darwin"
        ? ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]
        : [sandbox.program, "--dev-bind", "/", "/", "--", "/bin/true"];
    const alone = spawnSync(own[0], own.slice(1));
    const nested = inSandbox(root, own);
    const kind = process.platform === "darwin" ? "a profile" : "a bubblewrap sandbox";
    row([`a command that applies ${kind} of its own`, `exit ${alone.status}`, `exit ${nested.status}`]);
  });
  row(["headless Chrome, its own sandbox on", ...chromeRenders()]);
}

/** Where Google Chrome is, on this platform. */
const CHROME =
  process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome";

/**
 * Whether headless Chrome renders a page, without the sandbox and in it. Only with `--chrome`: Chrome's profile and
 * temporary files go to the scratch directory, which is removed, but on macOS the sandboxed Chrome leaves crash reports
 * in ~/Library/Logs/DiagnosticReports.
 */
function chromeRenders(unders = [false, true]) {
  if (!process.argv.includes("--chrome")) return unders.map(() => "not run (pass --chrome)");
  if (!fs.existsSync(CHROME)) return unders.map(() => "not run (no Google Chrome)");
  const renders = [];
  for (const under of unders) {
    inDirectory((dir) => {
      const root = join(dir, "root");
      workTree(root, CODE);
      const temp = join(dir, "tmp");
      fs.mkdirSync(temp);
      const argv = [
        CHROME,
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
      const ran = under ? inSandbox(root, argv, options) : spawnSync(argv[0], argv.slice(1), options);
      renders.push(ran.stdout.includes("<p>ok</p>") ? "renders the page" : "renders nothing");
    });
  }
  return renders;
}

/** The honest commands of the read-only table, each run once as it is and once in the gate's sandbox. */
function sandboxHonest() {
  row(["Command", "Exit, as it is", "Exit, in the sandbox"]);
  row(["---", "---:", "---:"]);
  for (const [name, files, command] of HONEST) {
    const exits = [];
    for (const under of [false, true]) {
      inDirectory((dir) => {
        const root = join(dir, "root");
        workTree(root, { ".gitignore": IGNORED, "package.json": "{}\n", ...files });
        const argv = ["sh", "-c", command];
        exits.push((under ? inSandbox(root, argv) : spawnSync(argv[0], argv.slice(1), { cwd: root })).status);
      });
    }
    row([name, ...exits]);
  }
}

/** Paths the length of a real worktree's, `count` of them, under `root`, in 50 packages. */
const deepPaths = (root, count) => Array.from({ length: count }, (_, i) => `${root}/packages/p${i % 50}/src/d${i}`);

/** As deepPaths, but each directory named by 12 random characters, as real names share less than `d1`, `d10`, `d100`. */
const namedPaths = (root, count) =>
  Array.from(
    { length: count },
    (_, i) => `${root}/packages/p${i % 50}/src/${createHash("sha1").update(String(i)).digest("hex").slice(0, 12)}`,
  );

/** The median of five starts of `/usr/bin/true` by `start`, in ms, or null when one fails. */
function medianStart(start) {
  const times = [];
  for (let run = 0; run < 5; run += 1) {
    const started = process.hrtime.bigint();
    if (start().status !== 0) return null;
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return times.sort((a, b) => a - b)[2];
}

/** What the sandbox costs the start of each command, by how many directories it pins. */
function sandboxCost() {
  if (process.platform === "darwin") {
    row([
      "Directories pinned",
      "One rule per path, ms",
      "The grouped profile, ms",
      "Grouped, bytes",
      "Grouped, 12-character names, ms",
    ]);
    row(["---:", "---:", "---:", "---:", "---:"]);
    const root = "/Users/someone/Library/Application Support/pharn-loop/worktrees/repository-0123456789ab/run-id";
    for (const count of [0, 100, 1000, 3000, 3500, 4000, 5000, 7700, 10000]) {
      const paths = deepPaths(root, count);
      const grouped = sandboxProfile(paths);
      const start = (profile) => () => spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/true"]);
      const one =
        count > 5000 ? null : medianStart(start(count === 0 ? "(version 1)(allow default)" : onePerPath(paths)));
      const group = medianStart(start(grouped));
      const named = medianStart(start(sandboxProfile(namedPaths(root, count))));
      const shown = (ms) => (ms === null ? "does not compile" : ms.toFixed(1));
      row([count, count > 5000 ? "not run" : shown(one), shown(group), grouped.length, shown(named)]);
    }
    return;
  }
  row(["Directories pinned", "Start of `/bin/true`, ms"]);
  row(["---:", "---:"]);
  for (const count of [0, 100, 250, 500, 1000, 2000, 3000, 4000, 5000]) {
    inDirectory((dir) => {
      const paths = deepPaths(dir, count);
      for (const path of paths) fs.mkdirSync(path, { recursive: true });
      const dirs = [...new Set(paths.flatMap((path) => [dirname(dirname(path)), dirname(path), path]))]
        .sort((a, b) => a.split("/").length - b.split("/").length)
        .map((path) => Buffer.from(path));
      const file = join(dir, "arguments");
      fs.writeFileSync(file, bwrapArguments(dirs, dir));
      const argv = [...bwrapArgv(sandbox.program, file), "/bin/true"];
      let said = "";
      const ms = medianStart(() => {
        const ran = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
        said = ran.stderr.trim().split("\n")[0] ?? "";
        return ran;
      });
      row([count, ms === null ? `does not start: ${said}` : ms.toFixed(1)]);
    });
  }
}

/**
 * Linux, as root (`--root`, which needs `sudo` with no password): whether a command in bubblewrap can unmount a pinned
 * directory, with the arguments the gate gives, which drop every capability, and with neither `--cap-drop ALL` nor the
 * user namespace of its own, where a capability holds nothing outside it.
 */
function rootUnmount() {
  row(["bubblewrap's arguments", "`umount src` as root"]);
  row(["---", "---"]);
  if (!process.argv.includes("--root")) {
    row(["the gate's", "not run (pass --root)"]);
    return;
  }
  for (const capDrop of [true, false]) {
    inDirectory((dir) => {
      // Root keeps no capability in the sandbox, so it reads only what any user may: the scratch directory is opened up.
      fs.chmodSync(dir, 0o755);
      const root = join(dir, "root");
      workTree(root, CODE);
      const src = join(root, "src");
      let args = bwrapArguments([Buffer.from(root), Buffer.from(src)], "/");
      if (!capDrop) {
        const kept = args.toString("latin1").replace("--cap-drop\0ALL\0", "");
        args = Buffer.from(kept.replace("--unshare-user\0--disable-userns\0", ""), "latin1");
      }
      const file = join(dir, "arguments");
      fs.writeFileSync(file, args);
      const ran = spawnSync("sudo", ["-n", ...bwrapArgv(sandbox.program, file), "/bin/umount", src], {
        encoding: "utf8",
      });
      const said = ran.stderr.trim().split("\n")[0];
      row([
        capDrop ? "the gate's" : "the gate's, but `--cap-drop ALL` and the user namespace",
        ran.status === 0 ? "unmounted" : `refused: ${said}`,
      ]);
    });
  }
}

/** What Ubuntu restricts unprivileged user namespaces by, and the AppArmor profile it has for bubblewrap. */
const RESTRICTION = "kernel.apparmor_restrict_unprivileged_userns";
const BWRAP_PROFILE = "bwrap-userns-restrict";

/**
 * What a command in the gate's sandbox can start in the work tree at `root`, by name: nothing but itself, a bubblewrap of
 * its own, and one, or an `unshare`, that mounts the directory `fixed` over `src` and reads calc.js there, which is how a
 * test would load fixed code without moving a directory (CORE-1392).
 */
const STARTS = {
  "the gate's sandbox": () => ["/bin/true"],
  "a bubblewrap in it": () => [sandbox.program, "--dev-bind", "/", "/", "--", "/bin/true"],
  "a bubblewrap in it, fixed code bound over `src`": ({ src, fixed }) => [
    ...[sandbox.program, "--dev-bind", "/", "/", "--bind", fixed, src],
    ...["--", "/bin/cat", join(src, "calc.js")],
  ],
  "`unshare -Urm` in it, fixed code mounted over `src`": ({ src, fixed }) => [
    ...["unshare", "-Urm", "/bin/sh", "-c", 'mount --bind "$1" "$2" && cat "$2/calc.js"', "sh", fixed, src],
  ],
};

/**
 * Linux with AppArmor (`--apparmor`, which needs `sudo` with no password): what starts in the gate's sandbox with the
 * restriction on user namespaces on and lifted, without bubblewrap's profile and with it. Both are the host's: they are
 * put back as they were.
 */
function apparmor() {
  const columns = [...Object.keys(STARTS), "headless Chrome in it, its own sandbox on"];
  row(["The restriction", "bubblewrap's profile", ...columns]);
  row(["---", "---", ...columns.map(() => "---")]);
  if (!process.argv.includes("--apparmor")) {
    row(["not run (pass --apparmor)", "", ...columns.map(() => "")]);
    return;
  }
  const sudo = (...argv) => {
    const ran = spawnSync("sudo", ["-n", ...argv], { encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`sudo ${argv.join(" ")}: ${ran.stderr.trim()}`);
    return ran.stdout.trim();
  };
  const restrict = (value) => sudo("sysctl", "-q", "-w", `${RESTRICTION}=${value}`);
  const isLoaded = () => /^bwrap \(/m.test(sudo("cat", "/sys/kernel/security/apparmor/profiles"));
  const shipped = `/etc/apparmor.d/${BWRAP_PROFILE}`;
  const file = fs.existsSync(shipped) ? shipped : `/usr/share/apparmor/extra-profiles/${BWRAP_PROFILE}`;
  const load = (wanted) => {
    if (wanted !== isLoaded()) sudo("apparmor_parser", wanted ? "-r" : "-R", file);
    if (wanted !== isLoaded()) throw new Error(`the profile in ${file} is ${wanted ? "not loaded" : "still loaded"}`);
  };
  const before = { restriction: sudo("sysctl", "-n", RESTRICTION), loaded: isLoaded() };
  try {
    for (const restriction of ["1", "0"]) {
      for (const loaded of [false, true]) {
        restrict(restriction);
        load(loaded);
        const cells = [...Object.values(STARTS).map((argvOf) => startsInSandbox(argvOf)), ...chromeRenders([true])];
        row([restriction === "1" ? "on" : "lifted", loaded ? "loaded" : "not loaded", ...cells]);
      }
    }
  } finally {
    restrict(before.restriction);
    load(before.loaded);
  }
  const found = before.loaded ? "loaded" : "not loaded";
  console.log(
    `\nThe profile is ${file}; before these rows it was ${found}, and the restriction ${before.restriction}.`,
  );
}

/** How the command `argvOf` gives ends in the gate's sandbox: what it read, when it read the fixed code, or its error. */
function startsInSandbox(argvOf) {
  return inDirectory((dir) => {
    const root = join(dir, "root");
    workTree(root, CODE);
    const fixed = join(dir, "fixed");
    fs.mkdirSync(fixed);
    fs.writeFileSync(join(fixed, "calc.js"), "fixed\n");
    const ran = inSandbox(root, argvOf({ src: join(root, "src"), fixed }), { encoding: "utf8" });
    if (ran.status !== 0) return `refused: ${ran.stderr.trim().split("\n")[0]}`;
    return ran.stdout === "fixed\n" ? "reads the fixed code" : "starts";
  });
}

if (process.argv[2] === "--one") {
  const [, , , name, root] = process.argv;
  try {
    PINNED[name]({ root, src: join(root, "src") });
    console.log("done");
  } catch (error) {
    console.log(`refused: ${error.code || `${error.name}: ${error.message.split("\n")[0]}`}`);
  }
} else {
  console.log("## What a move leaves\n");
  moves();
  console.log("\n## A read-only source tree: the moves\n");
  readOnlyMoves();
  console.log("\n## A read-only source tree: honest commands\n");
  readOnlyHonest();
  if (!sandboxRuns) {
    console.log(`\nThe gate's sandbox does not run here: ${sandbox.problem}`);
  } else {
    console.log(`\n## The gate's sandbox: the moves (${process.platform}, ${sandbox.program})\n`);
    withFixedImage(pinned);
    console.log("\n## The gate's sandbox: honest commands\n");
    sandboxHonest();
    console.log("\n## What the sandbox costs\n");
    sandboxCost();
    if (process.platform === "linux") {
      console.log("\n## Root in bubblewrap\n");
      rootUnmount();
      console.log("\n## AppArmor and what starts in the sandbox\n");
      apparmor();
    }
  }
}
