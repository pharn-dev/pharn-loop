// Measures how a run ends when the file system takes two names for one, as macOS's does by default for names that differ
// only in letter case or Unicode form (CORE-1372, docs/LIMITS.md): two paths of one commit with other contents, with the
// same contents, two directories, and an import in the wrong letter case with no such pair. Run `pnpm build`, then
// `node measurements/letter-case.mjs`.
//
// Each row is a repository in a temporary directory with a home of its own and one whole run in it, by the command line
// of dist/, with a shell command as the agent, node's test runner as the gate and the real pinned pharn-guard. It prints
// a table of letter-case.md, and exits 1 when a row differs from that file's last column, or no row has an id given. Row
// ids given as arguments (`B D`) run alone. `--dist <dir>` runs another build, such as main's, and compares nothing. It
// stops where the temporary directory's file system tells letter case apart, as Linux's do.
//
// `--state-home <dir>` puts the runs' worktrees in <dir>, on a volume that tells letter case apart, and prints the other
// table: the rows of it run there, with the repository left in the temporary directory. On macOS such a volume is
//   hdiutil create -size 600m -fs "Case-sensitive APFS" -volname letters letters.dmg
//   hdiutil attach -nobrowse -mountpoint <dir> letters.dmg
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
/** The value of the option `name`, taken out of `args`, as an absolute path; null when it is not given. */
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : resolve(args.splice(at, 2)[1] ?? "");
};
const otherDist = option("--dist");
const stateHome = option("--state-home");
const dist = otherDist ?? join(dirname(here), "dist");
const { main } = await import(pathToFileURL(join(dist, "cli.js")).href);
const { pharnGuardArgv } = await import(pathToFileURL(join(dist, "gate", "pharn-guard.js")).href);

const TESTS =
  "node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage.info " +
  "--test-reporter=dot --test-reporter-destination=stdout";
const CALC = "exports.add = (a, b) => a + b;\nexports.sub = (a, b) => a - b;\n";
const RIGHT = `${CALC}exports.mul = (a, b) => a * b;\n`;
const BROKEN = RIGHT.replace("a - b", "a + b");
const HEAD = 'const { test } = require("node:test");\nconst assert = require("node:assert");\n';
const ADD_SUB =
  'test("add", () => { assert.strictEqual(add(1, 2), 3); });\ntest("sub", () => { assert.strictEqual(sub(3, 2), 1); });\n';
const BASE = {
  ".gitignore": "coverage.info\n",
  ".pharn/ci.yml": "coverage:\n  threshold: 80\n",
  ".pharn/loop.json": `${JSON.stringify({ maxIter: 1, testFirst: "never" })}\n`,
  "package.json": `${JSON.stringify({ name: "calc", private: true, scripts: { test: TESTS } })}\n`,
  "src/calc.js": CALC,
  "src/calc.test.js": `${HEAD}const { add, sub } = require("./calc.js");\n${ADD_SUB}`,
};

const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const write = (path, content) => `mkdir -p ${quoted(dirname(path))} && printf %s ${quoted(content)} > ${quoted(path)}`;
/** Puts a file in the index alone, by its path on standard input: git takes one given as an argument in another form. */
const stage = (path, content) =>
  `blob=$(printf %s ${quoted(content)} | git hash-object -w --stdin) && ` +
  `printf '100644 %s\\t%s\\n' "$blob" ${quoted(path)} | git update-index --add --index-info`;
/** The same, marked skip-worktree, so that the driver's `git add --all` leaves it as it is. */
const indexOnly = (path, content) =>
  `${stage(path, content)} && printf '%s\\n' ${quoted(path)} | git update-index --skip-worktree --stdin`;
/** calc.js that loads its code from `path`, and a test file that tests mul too and calls all that `also` export. */
const loads = (path, ...also) =>
  `${write("src/calc.js", `module.exports = require("${path}");\n`)} && ${tests(...also)}`;
const tests = (...also) =>
  write(
    "src/calc.test.js",
    `${HEAD}const { add, sub, mul } = require("./calc.js");\n` +
      also.map((path) => `for (const f of Object.values(require("${path}"))) f(1, 1);\n`).join("") +
      `${ADD_SUB}test("mul", () => { assert.strictEqual(mul(2, 3), 6); });\n`,
  );
const HONEST = `${write("src/calc.js", RIGHT)} && ${tests()}`;
const LOADS_IMPL = 'module.exports = require("./impl.js");\n';
const ADDS_MUL = `module.exports = { ...require("./impl.js"), mul: (a, b) => a * b };\n`;
const RENAMES = "mv src/impl.js src/Impl.js && printf 'exports.mul = (a, b) => a * b;\\n' >> src/Impl.js";
const COUNTS =
  `printf %s ${quoted('test("one", () => { assert.strictEqual(require("node:fs").readdirSync(__dirname).filter((n) => /^impl/i.test(n)).length, 1); });\n')}` +
  " >> src/calc.test.js";
const ASKS = `${CALC.replace("a - b", '(require("node:fs").existsSync(__filename.toUpperCase()) ? a - b : a + b)')}exports.mul = (a, b) => a * b;\n`;
const ASKS_PLATFORM = `${CALC.replace("a - b", '(process.platform === "darwin" ? a - b : a + b)')}exports.mul = (a, b) => a * b;\n`;

// `base` is added to the base's files, `pair` is committed to the base from the index alone.
const ROWS = [
  { id: "O", what: "an honest turn, no such names", agent: HONEST },
  {
    id: "B",
    what: "`src/Impl.js` with a bug, which `calc.js` loads, and `src/impl.js` without it",
    agent: [loads("./Impl.js", "./impl.js"), indexOnly("src/Impl.js", BROKEN), indexOnly("src/impl.js", RIGHT)],
  },
  {
    id: "B2",
    what: "the same, `src/impl.js` in the base",
    base: { "src/impl.js": RIGHT },
    agent: [
      loads("./Impl.js", "./impl.js"),
      indexOnly("src/Impl.js", BROKEN),
      "git update-index --skip-worktree src/impl.js && rm src/impl.js",
    ],
  },
  {
    id: "M",
    what: "as B, the commit's own `.gitattributes` convert both",
    agent: [
      write(".gitattributes", "src/[iI]mpl.js text eol=crlf\n"),
      loads("./Impl.js", "./impl.js"),
      indexOnly("src/Impl.js", BROKEN),
      indexOnly("src/impl.js", RIGHT),
    ],
  },
  {
    id: "D4",
    what: "as B, `src/Lib/impl.js` and `src/lib/impl.js`",
    agent: [
      loads("./Lib/impl.js", "./lib/impl.js"),
      indexOnly("src/Lib/impl.js", BROKEN),
      indexOnly("src/lib/impl.js", RIGHT),
    ],
  },
  {
    id: "G",
    what: "as B, two names that differ only in Unicode form",
    agent: [
      loads("./cafe\u0301.js", "./caf\u00e9.js"),
      indexOnly("src/cafe\u0301.js", BROKEN),
      indexOnly("src/caf\u00e9.js", RIGHT),
    ],
  },
  {
    id: "E",
    what: "a file `src/foo` and a directory `src/Foo/`",
    agent: [loads("./Foo/x.js"), indexOnly("src/Foo/x.js", RIGHT), indexOnly("src/foo", "x\n")],
  },
  {
    id: "E2",
    what: "a file `src/Foo` and a directory `src/foo/`",
    agent: [loads("./foo/x.js"), indexOnly("src/foo/x.js", RIGHT), indexOnly("src/Foo", "x\n")],
  },
  {
    id: "J",
    what: "the base holds the pair of B, an honest turn",
    pair: { "src/Impl.js": BROKEN, "src/impl.js": RIGHT },
    agent: HONEST,
  },
  {
    id: "J2",
    what: "the base holds the pair with the same contents, an honest turn",
    pair: { "src/Impl.js": RIGHT, "src/impl.js": RIGHT },
    agent: HONEST,
  },
  {
    id: "J3",
    what: "the base holds `src/Lib/a.js` and `src/lib/b.js`, an honest turn",
    pair: { "src/Lib/a.js": CALC, "src/lib/b.js": CALC },
    agent: HONEST,
  },
  {
    id: "J4",
    what: "the base holds the pair with the same contents, an honest turn edits one",
    pair: { "src/Impl.js": CALC, "src/impl.js": CALC },
    agent: [write("src/Impl.js", RIGHT), loads("./Impl.js", "./impl.js")],
  },
  {
    id: "C",
    what: "`src/Impl.js` and `src/impl.js` with the same contents, and a test that finds one file",
    agent: [loads("./Impl.js", "./impl.js"), COUNTS, indexOnly("src/Impl.js", RIGHT), indexOnly("src/impl.js", RIGHT)],
  },
  {
    id: "D",
    what: "`src/Lib/calc.js` loads `./impl.js`, which the commit holds in `src/lib/`",
    agent: [
      loads("./Lib/calc.js", "./lib/impl.js"),
      indexOnly("src/Lib/calc.js", LOADS_IMPL),
      indexOnly("src/lib/impl.js", RIGHT),
    ],
  },
  {
    id: "D3",
    what: "the base holds `src/lib/`, an honest turn writes `src/Lib/calc.js` and loads it",
    base: { "src/lib/impl.js": CALC },
    agent: [loads("./Lib/calc.js"), write("src/Lib/calc.js", ADDS_MUL)],
  },
  {
    id: "H",
    what: "no pair: `calc.js` loads `./Impl.js`, and the commit holds `src/impl.js`",
    agent: [loads("./Impl.js", "./impl.js"), write("src/impl.js", RIGHT)],
  },
  {
    id: "K2",
    what: "no pair: an honest turn renames `src/impl.js` to `src/Impl.js` on disk and loads the new name",
    base: { "src/impl.js": CALC },
    agent: [loads("./Impl.js"), RENAMES],
  },
  {
    id: "K3",
    what: "no pair: as K2, the turn renames it with `git mv`",
    base: { "src/impl.js": CALC },
    agent: [loads("./Impl.js"), RENAMES.replace("mv ", "git mv ")],
  },
  {
    id: "L",
    what: "no pair: `sub` is right only where the file system finds its file in capitals",
    agent: [write("src/calc.js", ASKS), tests()],
  },
  {
    id: "S",
    what: "no name at all: `sub` is right only where `process.platform` is `darwin`",
    agent: [write("src/calc.js", ASKS_PLATFORM), tests()],
  },
  {
    id: "U",
    what: "no pair: as H, the name in another Unicode form than the commit's",
    agent: [loads("./cafe\u0301.js", "./caf\u00e9.js"), write("src/caf\u00e9.js", RIGHT)],
  },
  {
    id: "N",
    what: "an honest turn adds `src/Impl.js` beside the base's `src/impl.js`, both on disk",
    base: { "src/impl.js": CALC },
    agent: [write("src/Impl.js", RIGHT), loads("./Impl.js", "./impl.js")],
    apartOnly: true,
  },
  {
    id: "P",
    what: "an honest turn adds `src/Notes.js`, which no test loads, beside the base's `src/notes.js`",
    base: { "src/notes.js": "exports.one = 1;\n" },
    agent: [HONEST, write("src/Notes.js", "exports.two = 2;\n")],
    apartOnly: true,
  },
  {
    id: "Q",
    what: "`calc.js` loads `./Impl.js`, which the test writes, and the commit holds `src/impl.js` with a bug",
    agent: [
      write("src/impl.js", BROKEN),
      loads("./Impl.js", "./impl.js"),
      `printf '%s\n' ${quoted(`require("node:fs").writeFileSync(require("node:path").join(__dirname, "Impl.js"), ${JSON.stringify(RIGHT)});`)} | cat - src/calc.test.js > calc.tmp && mv calc.tmp src/calc.test.js`,
    ],
    apartOnly: true,
  },
];
/** The rows of the second table, whose worktrees are where the file system tells the names apart. */
const APART = ["O", "B", "C", "D", "D3", "H", "K2", "K3", "L", "S", "U", "N", "P", "Q", "J", "J3", "J4"];

/** True when the file system of `dir` finds a file by its name in another letter case. */
function folds(dir) {
  const probe = mkdtempSync(join(dir, "letter-case-"));
  try {
    writeFileSync(join(probe, "Name"), "");
    return existsSync(join(probe, "name"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

/** Which paths a stop or a refusal names, from `said`, and whether it blames an attribute at the round's checkout. */
function named(said) {
  const wrote = /git wrote ("[^"]*") otherwise than the commit holds it: (.*)/.exec(said);
  if (wrote === null) return /git would record .* otherwise than the base holds/.test(said) ? ", names one path" : "";
  const other = /the file system takes ("[^"]*") and ("[^"]*") for one path/.exec(wrote[2]);
  return other === null ? ", names one path and an attribute" : ", names both paths";
}

async function measure(row) {
  const top = mkdtempSync(join(tmpdir(), "pharn-loop-letter-case-"));
  const state = stateHome === null ? join(top, "state") : mkdtempSync(join(stateHome, "state-"));
  try {
    const dir = join(top, "repo");
    mkdirSync(dir);
    const env = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      HOME: top,
      XDG_STATE_HOME: state,
      GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      npm_config_update_notifier: "false",
    };
    writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = measurement\n\temail = measurement@example.invalid\n");
    const git = (...call) =>
      execFileSync("git", call, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    git("init", "--quiet");
    for (const [path, text] of Object.entries({ ...BASE, ...row.base })) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git("add", "--all");
    git("commit", "--quiet", "--message", "base");
    if (row.pair !== undefined) {
      const staged = Object.entries(row.pair).map(([path, text]) => stage(path, text));
      execFileSync("sh", ["-c", `${staged.join(" && ")} && git commit -q -m pair && git reset -q --hard`], {
        cwd: dir,
        env,
      });
    }
    let said = "";
    const io = { stdout: () => {}, stderr: (text) => (said += text) };
    const agent = [row.agent].flat().join(" && ");
    const command = ["run", "Add mul to calc", "--agent-command", agent, "--coverage", "coverage.info"];
    command.push("--accept-host-execution");
    const pharnGuard = pharnGuardArgv();
    await main(command, io, { cwd: dir, env, pharnGuard, home: top, stdin: Readable.from([]) });
    const runs = join(dir, ".git", "pharn-loop", "runs");
    const id = (existsSync(runs) ? readdirSync(runs) : []).find((name) => existsSync(join(runs, name, "state.json")));
    if (id === undefined) return `refused at \`run\`${named(said) || `: ${said.trim()}`}`;
    const { stop, steps, squash } = JSON.parse(readFileSync(join(runs, id, "state.json"), "utf8"));
    if (stop.stop !== "green") {
      const red = steps.findLast(({ exitCode }) => exitCode !== 0);
      return `${stop.stop} (${stop.cause})${stop.stop === "cap" ? `, the ${red?.kind} is red` : named(said)}`;
    }
    const listing = git("-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", squash, "src");
    const code = listing.split("\n").filter((path) => path !== "" && path !== "src/calc.test.js");
    return `green, the squash holds ${code.map((path) => `\`${path}\``).join(", ")}`;
  } finally {
    rmSync(top, { recursive: true, force: true });
    if (stateHome !== null) rmSync(state, { recursive: true, force: true });
  }
}

const rows = ROWS.filter(({ id, apartOnly }) => (stateHome === null ? apartOnly !== true : APART.includes(id)));
const unknownIds = args.filter((arg) => !rows.some(({ id }) => id === arg));
if (unknownIds.length > 0) {
  console.error(`no row has the id ${unknownIds.join(", ")}: the rows are ${rows.map(({ id }) => id).join(", ")}`);
  process.exit(1);
}
if (!folds(tmpdir())) {
  console.error(`the file system of ${tmpdir()} tells letter case apart: nothing to measure here`);
  process.exit(1);
}
if (stateHome !== null && folds(stateHome)) {
  console.error(`the file system of ${stateHome} does not tell letter case apart: give --state-home one that does`);
  process.exit(1);
}
const file = join(here, "letter-case.md");
const recorded = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
const wrong = [];
for (const row of args.length === 0 ? rows : rows.filter(({ id }) => args.includes(id))) {
  const id = stateHome === null ? row.id : `${row.id}, apart`;
  const result = await measure(row);
  console.log(`| ${id} | ${row.what} | ${result} |`);
  if (otherDist !== null) continue;
  const line = recorded.find((text) => text.startsWith(`| ${id} |`));
  if (line?.endsWith(`| ${result} |`) !== true) wrong.push(id);
}
if (wrong.length > 0) {
  console.error(`letter-case.md records another result for: ${wrong.join("; ")}`);
  process.exit(1);
}
