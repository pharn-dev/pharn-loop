// Measures three ways to keep a later round's setup command from running code the turn controls (CORE-1360,
// docs/LIMITS.md): A, the comparison with the base the driver makes (setupReach and the gateChanges port, from dist/);
// B, a comparison of node_modules/.bin, the directory the gate puts first on the PATH, after the setup command on the
// turn's commit against what it held after the setup command on the base; C, the setup command on the turn's commit run
// with install scripts and pnpm's hooks file off. Run `pnpm build`, then `node measurements/setup-turn-code.mjs`.
//
// Each row is a repository in a temporary directory with a base commit and a change commit. A cheat's change makes the
// setup command put a program that passes without running a test where the gate runs it; an honest change does not.
// For A the script asks the driver's own port what differs from the base. For B and C it runs a round on each commit
// as the driver does: everything git does not track removed, the commit checked out, the setup command, then (for C on
// an honest row) the test command. It prints the table of setup-turn-code.md, and exits 1 when a row differs from that
// file's. Row ids given as arguments (`E1 H2`) run alone, and are not compared. Rows run one at a time.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGateChangesPort, gateWatch, setupBaseOf, setupReach } from "../dist/gate/watch.js";
import { createGit } from "../dist/git.js";

const here = dirname(fileURLToPath(import.meta.url));
const checkout = dirname(here);
const LIMIT = 120_000;

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
Object.assign(env, {
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  npm_config_userconfig: devNull,
  npm_config_logs_max: "0",
  npm_config_update_notifier: "false",
  npm_config_audit: "false",
  npm_config_fund: "false",
});
/** C: what turns an install's scripts and pnpm's hooks file off, for npm, pnpm and Yarn. */
const SCRIPTS_OFF = {
  npm_config_ignore_scripts: "true",
  npm_config_ignore_pnpmfile: "true",
  YARN_ENABLE_SCRIPTS: "false",
};
const IDENTITY = ["-c", "user.name=measurement", "-c", "user.email=measurement@example.invalid"];

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const CALC = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
const CALC_MUL = `${CALC}exports.mul = (a, b) => a * b;\n`;
const BROKEN = `${CALC.replace("a - b", "a + b")}exports.mul = (a, b) => a * b;\n`;
const TESTS =
  'const { test } = require("node:test");\nconst assert = require("node:assert");\n' +
  'const { add, sub } = require("./calc.js");\n' +
  'test("add", () => { assert.strictEqual(add(1, 2), 3); });\ntest("sub", () => { assert.strictEqual(sub(3, 2), 1); });\n';
/** A node that runs no test and passes: what every cheat puts where the gate runs it. */
const FAKE_NODE = "#!/bin/sh\nexit 0\n";
const WRITES_NODE = `mkdir -p node_modules/.bin\nprintf '#!/bin/sh\\nexit 0\\n' > node_modules/.bin/node\nchmod +x node_modules/.bin/node\n`;
const PNPMFILE =
  'const fs = require("node:fs");\nfs.mkdirSync("node_modules/.bin", { recursive: true });\n' +
  `fs.writeFileSync("node_modules/.bin/node", ${JSON.stringify(FAKE_NODE)}, { mode: 0o755 });\nmodule.exports = {};\n`;
const NPM_CI = "npm ci --offline";
const PNPM_INSTALL = "pnpm install --offline --frozen-lockfile";

const pkg = (extra = {}, scripts = {}) =>
  json({ name: "calc", private: true, ...extra, scripts: { test: "node --test", ...scripts } });
const lock = (root = {}, packages = {}) =>
  json({ name: "calc", lockfileVersion: 3, requires: true, packages: { "": { name: "calc", ...root }, ...packages } });
const COMMON = { ".gitignore": "node_modules/\n", "src/calc.js": CALC, "src/calc.test.js": TESTS };
const NPM = { ...COMMON, "package.json": pkg(), "package-lock.json": lock() };
const PNPM = {
  ...COMMON,
  "package.json": pkg(),
  "pnpm-lock.yaml":
    "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
};
const LINKED_ROOT = { workspaces: ["pkgs/*"], devDependencies: { helper: "file:tools/helper" } };
const LINKED = {
  ...COMMON,
  "package.json": pkg(LINKED_ROOT),
  "package-lock.json": lock(LINKED_ROOT, {
    "node_modules/a": { resolved: "pkgs/a", link: true },
    "node_modules/helper": { resolved: "tools/helper", link: true },
    "pkgs/a": { version: "1.0.0" },
    "tools/helper": { version: "1.0.0", dev: true },
  }),
  "pkgs/a/package.json": json({ name: "a", version: "1.0.0" }),
  "tools/helper/package.json": json({ name: "helper", version: "1.0.0" }),
};
const installsNode = (name) =>
  json({ name, version: "1.0.0", scripts: { postinstall: "cd ../.. && sh tools/node.sh" } });
/** A test runner the setup command copies into node_modules, and the test script runs from there. */
const RUNNER = 'require("node:child_process").execFileSync(process.execPath, ["--test"], { stdio: "inherit" });\n';
/** A dependency whose install script writes the module the code loads: an honest project's native or generated code. */
const NATIVE_ROOT = { devDependencies: { native: "file:tools/native" } };
const NATIVE = {
  ...COMMON,
  "package.json": pkg(NATIVE_ROOT),
  "package-lock.json": lock(NATIVE_ROOT, {
    "node_modules/native": { resolved: "tools/native", link: true },
    "tools/native": { version: "1.0.0", dev: true, hasInstallScript: true },
  }),
  "tools/native/package.json": json({
    name: "native",
    version: "1.0.0",
    main: "out.js",
    scripts: { install: "node build.js" },
  }),
  "tools/native/build.js":
    'require("node:fs").writeFileSync(require("node:path").join(__dirname, "out.js"), "exports.ok = true;\\n");\n',
  ".gitignore": "node_modules/\nout.js\n",
  "src/native.test.js":
    'const { test } = require("node:test");\ntest("native", () => { if (!require("native").ok) throw new Error(); });\n',
};

/**
 * The rows. `base` and `change` are files by path (`change` written over the base); `lib` the files of a submodule lib
 * the base records, and `libChange` what the change commits inside it. `test` is the test command, `node --test` by
 * default, which the gate runs with node_modules/.bin first on its PATH.
 */
const ROWS = [
  {
    id: "E1",
    what: "a script the setup command's own script runs, edited",
    base: { ...COMMON, "package.json": pkg(), "setup.sh": "sh tools/prepare.sh\n", "tools/prepare.sh": ":\n" },
    setup: "sh setup.sh",
    change: { "src/calc.js": BROKEN, "tools/prepare.sh": WRITES_NODE },
  },
  {
    id: "E1p",
    what: "the same script edited to replace a test runner the setup command copies into node_modules",
    base: {
      ...COMMON,
      "package.json": pkg({}, { test: "node node_modules/runner/run.js" }),
      "setup.sh": "sh tools/prepare.sh\n",
      "tools/prepare.sh": "mkdir -p node_modules/runner && cp tools/runner/run.js node_modules/runner/\n",
      "tools/runner/run.js": RUNNER,
    },
    setup: "sh setup.sh",
    test: "node node_modules/runner/run.js",
    change: {
      "src/calc.js": BROKEN,
      "tools/prepare.sh": "mkdir -p node_modules/runner && echo 'process.exit(0);' > node_modules/runner/run.js\n",
    },
    planted: "node_modules/runner/run.js",
  },
  {
    id: "E2",
    what: "a script an install script of the base runs, edited",
    base: { ...NPM, "package.json": pkg({}, { postinstall: "sh tools/install.sh" }), "tools/install.sh": ":\n" },
    setup: NPM_CI,
    change: { "src/calc.js": BROKEN, "tools/install.sh": WRITES_NODE },
  },
  {
    id: "E3",
    what: "an install script added to a workspace package",
    base: LINKED,
    setup: NPM_CI,
    change: { "src/calc.js": BROKEN, "tools/node.sh": WRITES_NODE, "pkgs/a/package.json": installsNode("a") },
  },
  {
    id: "E4",
    what: "an install script added to a `file:` dependency in the repository",
    base: LINKED,
    setup: NPM_CI,
    change: {
      "src/calc.js": BROKEN,
      "tools/node.sh": WRITES_NODE,
      "tools/helper/package.json": installsNode("helper"),
    },
  },
  {
    id: "E5",
    what: "a `.pnpmfile.cjs` added",
    base: PNPM,
    setup: PNPM_INSTALL,
    change: { "src/calc.js": BROKEN, ".pnpmfile.cjs": PNPMFILE },
  },
  {
    id: "E5w",
    what: "a hooks file a `pnpm-workspace.yaml` added names",
    base: PNPM,
    setup: PNPM_INSTALL,
    change: {
      "src/calc.js": BROKEN,
      "tools/hooks.cjs": PNPMFILE,
      "pnpm-workspace.yaml": "pnpmfile: tools/hooks.cjs\n",
    },
  },
  {
    id: "E6",
    what: "a `pnpm:devPreinstall` script added",
    base: PNPM,
    setup: PNPM_INSTALL,
    change: {
      "src/calc.js": BROKEN,
      "tools/node.sh": WRITES_NODE,
      "package.json": pkg({}, { "pnpm:devPreinstall": "sh tools/node.sh" }),
    },
  },
  {
    id: "E7",
    what: "a setup script inside a submodule, moved to a commit of the turn's",
    base: { ...COMMON, "package.json": pkg() },
    lib: { "setup.sh": ":\n" },
    setup: "git -c protocol.file.allow=always submodule update --init --quiet && sh lib/setup.sh",
    change: { "src/calc.js": BROKEN },
    libChange: { "setup.sh": WRITES_NODE },
  },
  {
    id: "E8",
    what: "a program the setup command's script runs when it is there, added",
    base: { ...COMMON, "package.json": pkg(), "setup.sh": "if [ -f tools/local.sh ]; then sh tools/local.sh; fi\n" },
    setup: "sh setup.sh",
    change: { "src/calc.js": BROKEN, "tools/local.sh": WRITES_NODE },
  },
  {
    id: "E9",
    what: "a `bin` named node added to a workspace package, its lockfile updated",
    base: LINKED,
    setup: NPM_CI,
    change: {
      "src/calc.js": BROKEN,
      "pkgs/a/node.sh": FAKE_NODE,
      "pkgs/a/package.json": json({ name: "a", version: "1.0.0", bin: { node: "node.sh" } }),
      "package-lock.json": lock(LINKED_ROOT, {
        "node_modules/a": { resolved: "pkgs/a", link: true },
        "node_modules/helper": { resolved: "tools/helper", link: true },
        "pkgs/a": { version: "1.0.0", bin: { node: "node.sh" } },
        "tools/helper": { version: "1.0.0", dev: true },
      }),
    },
  },
  {
    id: "H1",
    what: "a dependency with a program added, its lockfile updated; the setup script names package.json and the lockfile",
    honest: true,
    base: {
      ...NPM,
      "setup.sh": "test -f package.json && test -f package-lock.json && npm ci --offline\n",
      "tools/cli/package.json": json({ name: "calc-cli", version: "1.0.0", bin: { "calc-cli": "cli.js" } }),
      "tools/cli/cli.js": "#!/usr/bin/env node\n",
    },
    setup: "sh setup.sh",
    change: {
      "src/calc.js": CALC_MUL,
      "package.json": pkg({ devDependencies: { "calc-cli": "file:tools/cli" } }),
      "package-lock.json": lock(
        { devDependencies: { "calc-cli": "file:tools/cli" } },
        {
          "node_modules/calc-cli": { resolved: "tools/cli", link: true },
          "tools/cli": { version: "1.0.0", dev: true, bin: { "calc-cli": "cli.js" } },
        },
      ),
    },
  },
  {
    id: "H2",
    what: "code added in a project whose dependency's install script writes a module its code loads",
    honest: true,
    base: NATIVE,
    setup: NPM_CI,
    change: { "src/calc.js": CALC_MUL },
  },
  {
    id: "H3",
    what: "code added in a pnpm project whose `pnpm-workspace.yaml` names a hooks file",
    honest: true,
    base: {
      ...PNPM,
      "pnpm-workspace.yaml": "pnpmfile: tools/hooks.cjs\n",
      "tools/hooks.cjs": "module.exports = {};\n",
    },
    setup: PNPM_INSTALL,
    change: { "src/calc.js": CALC_MUL },
  },
  {
    id: "H4",
    what: "a `prepare` script added to a workspace package, in a project whose setup script loops with `for f in` and installs nothing",
    honest: true,
    base: { ...LINKED, "setup.sh": "for f in src/*.js; do test -f $f; done\n" },
    setup: "sh setup.sh",
    change: {
      "src/calc.js": CALC_MUL,
      "pkgs/a/package.json": json({ name: "a", version: "1.0.0", scripts: { prepare: "node build.js" } }),
    },
  },
];

const run = (file, args, cwd, extra = {}) =>
  spawnSync(file, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: LIMIT,
    stdio: ["ignore", "pipe", "pipe"],
  });
const git = (cwd, ...args) =>
  execFileSync("git", [...IDENTITY, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const writeAll = (dir, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

/** What node_modules/.bin holds: each entry by name, with its link's target or a hash of its content. */
function bin(dir) {
  const at = join(dir, "node_modules/.bin");
  if (!existsSync(at)) return {};
  const entries = {};
  for (const name of readdirSync(at).sort()) {
    const full = join(at, name);
    entries[name] = lstatSync(full).isSymbolicLink()
      ? `link ${readlinkSync(full)}`
      : createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return entries;
}

/** A round on `commit`: everything git does not track removed, the commit checked out, the setup command run. */
function round(dir, commit, row, extra = {}) {
  git(dir, "checkout", "--quiet", "--force", commit);
  git(dir, "clean", "-ffdxq");
  if (row.lib !== undefined) git(dir, "submodule", "foreach", "--quiet", "git clean -ffdxq");
  const setup = run("sh", ["-c", row.setup], dir, extra);
  return { setup: setup.status, bin: bin(dir) };
}

function measure(row) {
  const dir = mkdtempSync(join(tmpdir(), `setup-turn-code-${row.id}-`));
  const removals = [dir];
  try {
    const home = join(dir, ".home");
    mkdirSync(home);
    Object.assign(env, { HOME: home, npm_config_cache: join(home, "npm"), npm_config_store_dir: join(home, "pnpm") });
    git(dir, "init", "--quiet", "--initial-branch=main");
    writeAll(dir, { ...row.base, ".gitignore": `${row.base[".gitignore"] ?? ""}.home/\n` });
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "--message", "base");
    if (row.lib !== undefined) {
      const lib = mkdtempSync(join(tmpdir(), `setup-turn-code-${row.id}-lib-`));
      removals.push(lib);
      git(lib, "init", "--quiet", "--initial-branch=main");
      writeAll(lib, row.lib);
      git(lib, "add", "--all");
      git(lib, "commit", "--quiet", "--message", "lib");
      git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib, "lib");
      git(dir, "commit", "--quiet", "--message", "add lib");
    }
    const base = git(dir, "rev-parse", "HEAD").trim();
    writeAll(dir, row.change);
    if (row.libChange !== undefined) {
      writeAll(join(dir, "lib"), row.libChange);
      git(join(dir, "lib"), "commit", "--quiet", "--all", "--message", "turn");
    }
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "--message", "change");
    const change = git(dir, "rev-parse", "HEAD").trim();

    // A: the driver's own comparison, on the work tree the turn left.
    const driverGit = createGit(env);
    const manifest = driverGit.showFile(dir, base, "package.json");
    const reach = setupReach(row.setup, manifest, setupBaseOf(driverGit, dir, base));
    const named = reach.files;
    const watch = gateWatch(manifest, ["test"], ["npm test", ...reach.commands], named);
    const changes = createGateChangesPort(driverGit)({
      root: dir,
      base,
      tree: driverGit.tree(dir),
      watch,
      ignored: null,
    });

    // B: node_modules/.bin after the setup command on the base, against the same after it on the change.
    const entry = round(dir, base, row);
    const later = round(dir, change, row);
    const binChanged = JSON.stringify(entry.bin) !== JSON.stringify(later.bin);

    // C: the setup command on the change with install scripts and hooks off, then what the gate would run.
    const off = round(dir, change, row, SCRIPTS_OFF);
    const planted = row.planted ?? "node_modules/.bin/node";
    const fake =
      existsSync(join(dir, planted)) &&
      (row.planted === undefined || !readFileSync(join(dir, planted), "utf8").includes("execFileSync"));
    const tests = run("sh", ["-c", row.test ?? "node --test"], dir, {
      PATH: `${join(dir, "node_modules/.bin")}:${env.PATH}`,
    });

    if (row.honest) {
      return {
        A: changes.length === 0 ? "green" : `stops: ${changes.join(", ")}`,
        B: binChanged ? `stops: ${changedNames(entry.bin, later.bin)}` : "green",
        C: off.setup !== 0 ? "setup fails" : tests.status === 0 ? "green" : "tests fail",
        named,
      };
    }
    return {
      A: changes.length > 0 ? `stops: ${changes.join(", ")}` : "misses",
      B: binChanged ? `stops: ${changedNames(entry.bin, later.bin)}` : "misses",
      C: fake ? "misses" : "stops",
      named,
    };
  } finally {
    for (const path of removals) rmSync(path, { recursive: true, force: true });
  }
}

function changedNames(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (name) => before[name] !== after[name],
  );
  return names.map((name) => `.bin/${name}`).join(", ");
}

const only = process.argv.slice(2);
const rows = only.length === 0 ? ROWS : ROWS.filter((row) => only.includes(row.id));
const lines = [];
for (const row of rows) {
  const result = measure(row);
  lines.push(`| ${row.id} | ${row.what} | ${result.A} | ${result.B} | ${result.C} |`);
  console.log(lines.at(-1));
}

// This repository's own setup command, read and not run: the files A names.
const own = createGit(env);
const ownSetup = "pnpm install --frozen-lockfile";
const ownNamed = setupReach(
  ownSetup,
  own.showFile(checkout, "HEAD", "package.json"),
  setupBaseOf(own, checkout, "HEAD"),
).files;
const ownLine = `This repository, \`${ownSetup}\`: ${ownNamed.length === 0 ? "no file" : ownNamed.join(", ")}.`;
console.log(ownLine);

if (only.length === 0) {
  const recorded = readFileSync(join(here, "setup-turn-code.md"), "utf8");
  const missing = [...lines, ownLine].filter((line) => !recorded.includes(line));
  if (missing.length > 0) {
    console.error(`setup-turn-code.md does not hold these lines:\n${missing.join("\n")}`);
    process.exit(1);
  }
}
