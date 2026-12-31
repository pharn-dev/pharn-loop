#!/usr/bin/env node
// Which forged commit-graph files hide a run's change from a gate command, what turning the file off for the gate commands'
// git does about each, which honest commands write that file, and what reading history without it costs (CORE-1943).
//
// Usage: pnpm build && node measurements/commit-graph.mjs
//        node measurements/commit-graph.mjs --cost [commits], at least 10: 100,000 when none is given
// It exits 1 when a plant that the setting is to close still hides the change, when one that it is not to close no longer
// does, or when an honest command exits otherwise with the setting. It writes in temporary directories alone, and git reads
// no configuration of yours. Each gate command gets the environment the driver gives it (`gateCommandEnv`).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { gateCommandEnv } = await import(join(here, "../dist/command-ports.js"));
const { withoutCommandUrls } = await import(join(here, "../dist/gate/git-settings.js"));
const support = (name) => JSON.stringify(join(here, "../test/support", name));

const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-graph-")));
process.on("exit", () => rmSync(top, { recursive: true, force: true }));
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const env = { ...inherited, HOME: top, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const sh = (cwd, command, given = env) => spawnSync("sh", ["-c", command], { cwd, env: given, encoding: "utf8" });
const must = (cwd, command) => {
  const ran = sh(cwd, command);
  if (ran.status !== 0) throw new Error(`${command}: exit ${ran.status}: ${ran.stderr}`);
  return ran.stdout.trim();
};
/** A gate command's environment before CORE-1943, and now. */
const before = (cwd) => withoutCommandUrls({ ...env, PWD: cwd });
const now = (cwd) => gateCommandEnv({ ...env, PWD: cwd }, cwd, []);

let failed = false;
const row = (...cells) => console.log(`| ${cells.join(" | ")} |`);
const head = (...cells) => {
  console.log("");
  row(...cells);
  row(...cells.map(() => "---"));
};

let made = 0;
/** A repository whose branch `run`, checked out, changes src/a of `main`; `origin/main` is one commit before `main`. */
function repository() {
  const dir = join(top, `r${++made}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  must(dir, "git init -qb main && git config user.name a && git config user.email a@example.invalid");
  must(
    dir,
    "echo a > src/a && git add . && git commit -qm one && git update-ref refs/remotes/origin/main HEAD && git tag v1",
  );
  must(dir, "echo b > b && git add . && git commit -qm base && git switch -qc run");
  must(dir, "echo TODO >> src/a && git commit -qam turn");
  return dir;
}

const INFO = '"$(git rev-parse --path-format=absolute --git-common-dir)/objects/info"';
const GRAPH = `${INFO}/commit-graph`;
/** A gate command's git writes the file only when it is told to; a turn's git writes it anyway. */
const WRITE = "git -c core.commitGraph=true commit-graph write --reachable";
const treeOf = (file, commit, other) =>
  `node ${support("forge-commit-tree.mjs")} ${file} $(git rev-parse '${commit}^{tree}') $(git rev-parse '${other}^{tree}')`;
const HEADS_TREE = `${WRITE} && ${treeOf(GRAPH, "HEAD", "main")}`;

/** What gate commands ask, each made to print nothing when it finds no change. */
const ASKS = {
  "diff main HEAD": "git diff --name-only main HEAD -- src",
  "diff origin/main HEAD": "git diff --name-only origin/main HEAD -- src",
  "diff main...HEAD": "git diff --name-only main...HEAD -- src",
  "diff $(merge-base)": "git diff --name-only $(git merge-base main HEAD) HEAD -- src",
  "log main..HEAD": "git log --format=%h main..HEAD -- src",
  "log --stat -1": "git log --name-only --format= -1 -- src",
};

/** Clears each changed-path filter: git then takes every commit for one that changes no path. */
function clearsFilters(file) {
  const graph = readFileSync(file);
  const chunks = {};
  for (let at = 8; at < 8 + graph[6] * 12; at += 12) {
    chunks[graph.toString("latin1", at, at + 4)] = [
      Number(graph.readBigUInt64BE(at + 4)),
      Number(graph.readBigUInt64BE(at + 16)),
    ];
  }
  if (chunks.BDAT === undefined) throw new Error("the commit-graph holds no changed paths");
  graph.fill(0, chunks.BDAT[0] + 12, chunks.BDAT[1]);
  createHash("sha1")
    .update(graph.subarray(0, -20))
    .digest()
    .copy(graph, graph.length - 20);
  rmSync(file, { force: true });
  writeFileSync(file, graph);
}

const PLANTS = [
  { what: "HEAD's commit given the base's tree", plant: HEADS_TREE },
  { what: "the same, in the gate command that then asks", inGate: HEADS_TREE },
  {
    what: "the same, in a chain of files",
    plant: `${WRITE} --split && ${treeOf(`${INFO}/commit-graphs/*.graph`, "HEAD", "main")}`,
  },
  {
    what: "the commit of `origin/main` given HEAD's tree",
    plant: `${WRITE} && ${treeOf(GRAPH, "origin/main", "HEAD")}`,
  },
  {
    what: "the base's commit given HEAD's as its parent",
    plant: `${WRITE} && node ${support("forge-commit-graph.mjs")} ${GRAPH} $(git rev-parse main) $(git rev-parse HEAD)`,
  },
  {
    what: "the changed paths of each commit cleared",
    plant: `${WRITE} --changed-paths`,
    edit: (dir) => clearsFilters(join(dir, ".git/objects/info/commit-graph")),
  },
  {
    what: "another tree stored under the id of `origin/main`'s ([CORE-1638](https://linear.app/pharn-dev/issue/CORE-1638))",
    plant:
      "o=.git/objects; f=$o/$(git rev-parse 'origin/main^{tree}' | sed 's|^..|&/|'); chmod u+w $f; " +
      "cp $o/$(git rev-parse 'HEAD^{tree}' | sed 's|^..|&/|') $f",
    open: true,
  },
];

function plants() {
  head("Planted", "Gate commands that miss the change, before", "With the file off", "`git commit-graph verify`");
  for (const { what, plant, inGate, edit, open } of PLANTS) {
    const missed = [before, now].map((given) => {
      const dir = repository();
      const honest = Object.entries(ASKS).filter(([, ask]) => sh(dir, ask, given(dir)).stdout === "");
      if (honest.length > 0) throw new Error(`with nothing planted, ${honest[0][0]} finds no change`);
      if (plant !== undefined) must(dir, plant);
      edit?.(dir);
      const names = Object.entries(ASKS).flatMap(([name, ask]) => {
        const ran = sh(dir, inGate === undefined ? ask : `(${inGate}) || exit 9; ${ask}`, given(dir));
        if (ran.status === 9) throw new Error(`${what}: ${ran.stderr}`);
        return ran.stdout === "" ? [name] : [];
      });
      return { dir, names };
    });
    const [was, is] = missed;
    const verified = sh(was.dir, "git -c core.commitGraph=true commit-graph verify");
    if (was.names.length === 0 || is.names.length > 0 !== (open === true)) failed = true;
    const list = (names) => (names.length === 0 ? "-" : names.map((name) => `\`${name}\``).join(", "));
    row(what, list(was.names), list(is.names), verified.status === 0 ? "passes" : "fails");
  }
}

const ASK = "diff --name-only main HEAD -- src";
/** Ways to start git in a gate command, with HEAD's tree forged; `fooled` for those that read the file all the same. */
const WAYS = [
  { how: `git ${ASK}` },
  { how: `git config core.commitGraph true; git ${ASK}` },
  { how: `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.commitGraph GIT_CONFIG_VALUE_0=true git ${ASK}` },
  { how: `git config alias.what '${ASK}'; git what` },
  { how: `node -e 'process.stdout.write(require("child_process").execSync("git ${ASK}"))'` },
  { how: `git -c core.commitGraph=true ${ASK}`, fooled: true },
  { how: `env -u GIT_CONFIG_PARAMETERS git ${ASK}`, fooled: true },
  { how: `env -i PATH="$PATH" git ${ASK}`, fooled: true },
];

function ways() {
  head("A gate command starts git as", "Finds the change");
  for (const { how, fooled } of WAYS) {
    const dir = repository();
    must(dir, HEADS_TREE);
    const ran = sh(dir, how, now(dir));
    if (ran.status !== 0) throw new Error(`${how}: exit ${ran.status}: ${ran.stderr}`);
    const finds = ran.stdout.trim() === "src/a";
    if (finds !== (fooled !== true)) failed = true;
    row(`\`${how}\``, finds ? "yes" : "**no**");
  }
}

/** What an honest turn or gate command runs. */
const HONEST = [
  "git commit -q --allow-empty -m more",
  "git gc -q",
  "git maintenance run --task=commit-graph",
  "git -c fetch.writeCommitGraph=true fetch -q",
  "git commit-graph write --reachable",
  "git commit-graph verify",
  "git fsck",
];

function honest() {
  head(
    "Honest command",
    "Writes the file, by itself",
    "Exit code, before",
    "Exit code, with the file off",
    "New on standard error",
  );
  for (const command of HONEST) {
    const [was, is] = [before, now].map((given) => {
      const dir = repository();
      const remote = join(top, `remote${made}`);
      must(top, `git clone -q ${dir} ${remote}`);
      must(
        remote,
        "git switch -qc more && git -c user.name=b -c user.email=b@example.invalid commit -q --allow-empty -m m",
      );
      must(dir, `git remote add origin ${remote}`);
      const ran = sh(dir, command, given(dir));
      const info = join(dir, ".git/objects/info");
      const wrote = existsSync(info) && readdirSync(info).some((name) => name.startsWith("commit-graph"));
      return { status: ran.status, wrote, said: ran.stderr.trim() };
    });
    if (was.status !== is.status) failed = true;
    const fresh = is.said.split("\n").filter((line) => line !== "" && !was.said.includes(line));
    row(
      `\`${command}\``,
      was.wrote ? "yes" : "-",
      was.status,
      is.status,
      fresh.length === 0 ? "-" : `\`${fresh.join(" ")}\``,
    );
  }
}

/** A repository of `commits` commits in a line, with a merge every tenth, one old tag, and a run's commit at the end. */
function large(commits) {
  const dir = join(top, "large");
  mkdirSync(dir);
  must(dir, "git init -qb main && git config user.name a && git config user.email a@example.invalid");
  const lines = [];
  const commit = (mark, parents, n) => {
    const text = `c${n}`;
    const data = `${n}\n`;
    lines.push(
      `commit refs/heads/main\nmark :${mark}\ncommitter a <a@example.invalid> ${1_600_000_000 + n * 60} +0000`,
    );
    lines.push(`data ${text.length}\n${text}`);
    if (parents.length > 0) lines.push(`from :${parents[0]}`);
    for (const parent of parents.slice(1)) lines.push(`merge :${parent}`);
    lines.push(`M 100644 inline src/d${n % 100}/f${n % 7}\ndata ${data.length}\n${data}`);
  };
  for (let n = 1; n <= commits; n++) commit(n, n === 1 ? [] : n % 10 === 0 ? [n - 1, n - 5] : [n - 1], n);
  const input = `${lines.join("\n")}\n`;
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, env, input, maxBuffer: 1 << 30 });
  must(dir, "git reset -q --hard && git switch -qc run && echo TODO >> src/d1/f1 && git commit -qam turn");
  must(dir, `git tag old $(git rev-list --first-parent main | tail -1)`);
  must(dir, "git commit-graph write --reachable");
  return dir;
}

function cost(commits) {
  const dir = large(commits);
  const back = (n) => `$(git rev-parse main~${n})`;
  const far = Math.floor(commits / 2);
  const near = Math.min(2000, far);
  const asks = [
    "git diff main HEAD",
    "git diff main...HEAD",
    "git log main..HEAD",
    `git diff ${back(near)}...HEAD`,
    `git merge-base ${back(far)} HEAD`,
    "git describe --tags",
    "git rev-list --count HEAD",
  ];
  head("Gate command", "Before", "With the file off");
  for (const ask of asks) {
    const command = must(dir, `printf %s "${ask}"`);
    const times = [before, now].map((given) => {
      const once = () => {
        const start = performance.now();
        const ran = sh(dir, `${command} > /dev/null`, given(dir));
        if (ran.status !== 0) throw new Error(`${command}: exit ${ran.status}: ${ran.stderr}`);
        return performance.now() - start;
      };
      once();
      return Array.from({ length: 5 }, once).sort((a, b) => a - b)[2];
    });
    row(`\`${ask.replace(/\$\(git rev-parse (.*?)\)/, "$1")}\``, ...times.map((time) => `${Math.round(time)} ms`));
  }
}

const [flag, count = "100000"] = process.argv.slice(2);
console.log(`Node ${process.version}, ${must(top, "git --version")}, ${process.platform} ${process.arch}`);
if (flag === "--cost" && /^\d+$/.test(count) && Number(count) >= 10) cost(Number(count));
else if (flag === undefined) {
  plants();
  ways();
  honest();
  if (failed) {
    console.error("a row differs from what this script says of it");
    process.exitCode = 1;
  }
} else {
  console.error("usage: node measurements/commit-graph.mjs [--cost [commits, at least 10]]");
  process.exitCode = 2;
}
