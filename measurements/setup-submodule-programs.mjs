#!/usr/bin/env node
// Which programs that an agent turn can name the setup command's git starts in a later round, and what a round does about
// them (CORE-1375). Each row makes a repository with a submodule `lib`, which has its own submodule `vendor`, and a linked
// worktree in which the setup command has run, as after a run's entry; plants one setting, hook or file as a turn can; and
// then plays the start of the next round twice, in a fresh copy each time:
//
// - "git alone": the work tree is emptied and the commit checked out, and the setup command runs;
// - "a round": the driver's own `checkOutAlone` does that, and the setup command runs in `setupCommandEnv`.
//
// The planted program writes a marker file, which says that it ran. A submodule the turn moved stays checked out, so the
// rows named "moved" are apart. `--cost <repository>` measures instead what making N git directories again takes, each a
// copy of a clone of that repository.
//
// Usage: pnpm build && node measurements/setup-submodule-programs.mjs [part of a row's name]
//        pnpm build && node measurements/setup-submodule-programs.mjs --cost <repository>
// It prints the tables of setup-submodule-programs.md, and exits 1 when a round does otherwise than a row's `now`.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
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

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const { createGit, setupCommandEnv } = await import(join(dist, "git.js"));
const { newRunId } = await import(join(dist, "driver/run-id.js"));
const { renewRepositories } = await import(join(dist, "submodule-repositories.js"));

const top = realpathSync(mkdtempSync(join(tmpdir(), "pharn-loop-programs-")));
process.on("exit", () => rmSync(top, { recursive: true, force: true }));

const env = {
  PATH: process.env.PATH,
  HOME: join(top, "home"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 })
    .toString("latin1")
    .trim();
const ALLOW = ["-c", "protocol.file.allow=always"];

if (process.argv[2] === "--cost") {
  const one = join(top, "one");
  let from = performance.now();
  const took = () => `${((performance.now() - from) / 1000).toFixed(2)} s`;
  git(top, "clone", "--quiet", "--no-checkout", `file://${process.argv[3]}`, one);
  console.log(`one clone over file://: ${took()}`);
  for (const count of [1, 10, 50]) {
    const modules = join(top, `modules-${count}`);
    mkdirSync(modules);
    for (let n = 0; n < count; n += 1) cpSync(join(one, ".git"), join(modules, `s${n}`), { recursive: true });
    from = performance.now();
    renewRepositories({ modules: [modules], repositories: [] }, top, (cwd, args) => `${git(cwd, ...args)}`);
    console.log(`${count} git directories made again: ${took()}`);
  }
  process.exit(0);
}

const UPDATE = "git -c protocol.file.allow=always submodule update --init --quiet";
/** The setup commands, by the name of their column. */
const SETUPS = {
  "update --init": UPDATE,
  "--recursive": `${UPDATE} --recursive`,
  "--force": `${UPDATE} --force`,
  "fetch, then update": `git fetch --quiet . HEAD:refs/setup/seen; ${UPDATE}`,
};

function repository(name, files) {
  const dir = join(top, name);
  mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", name);
  return dir;
}

const vendor = repository("vendor", { "v.txt": "v\n" });
const lib = repository("lib", { "calc.js": "calc\n" });
git(lib, ...ALLOW, "submodule", "add", "--quiet", vendor, "vendor");
git(lib, "commit", "--quiet", "--message", "vendor");

/** Sets `key` in the configuration file of the git directory `at` names in a row's places. */
const set = (at, key, value) => (row) =>
  git(top, "config", "--file", join(row[at], "config"), key, value === undefined ? row.program : value(row));
const hook = (at, name) => (row) => {
  mkdirSync(join(row[at], "hooks"), { recursive: true });
  cpSync(row.program, join(row[at], "hooks", name));
};
/** Gives calc.js of lib `attribute` in lib's git directory. */
const attribute = (text) => (row) => {
  mkdirSync(join(row.lib, "info"), { recursive: true });
  writeFileSync(join(row.lib, "info/attributes"), `calc.js ${text}\n`);
};
/** lib lacks its commit, so the setup command fetches it. */
const emptied = (row) => {
  rmSync(join(row.lib, "objects"), { recursive: true });
  mkdirSync(join(row.lib, "objects/pack"), { recursive: true });
};
/** lib has no git directory, so the setup command clones it. */
const gone = (row) => rmSync(row.lib, { recursive: true });
/** A copy of the git directory `at`, and what `then` does with its place. */
const copied = (at, then) => (row) => {
  row.copy = `${row.program}-copy`;
  cpSync(row[at], row.copy, { recursive: true });
  then(row);
};
const all =
  (...steps) =>
  (row) => {
    for (const step of steps) step(row);
  };

const FETCH = "fetch, then update";
/** Each row: what is planted, and `now`, what a round does: "-", the setup commands that still start it, or "stops". */
const ROWS = [
  [
    "lib: a smudge filter and its attribute",
    all(
      set("lib", "filter.x.smudge", ({ program }) => `${program} cat`),
      attribute("filter=x"),
    ),
  ],
  [
    "lib: a clean filter and its attribute",
    all(
      set("lib", "filter.x.clean", ({ program }) => `${program} cat`),
      attribute("filter=x"),
    ),
  ],
  ...["post-checkout", "post-index-change", "reference-transaction", "pre-commit"].map((name) => [
    `lib: hooks/${name}`,
    hook("lib", name),
  ]),
  [
    "lib: core.hooksPath",
    copied("lib", (row) => {
      hook("copy", "post-checkout")(row);
      set("lib", "core.hooksPath", ({ copy }) => join(copy, "hooks"))(row);
    }),
  ],
  [
    "lib: hook.x.command (git 2.54)",
    all(
      set("lib", "hook.x.command"),
      set("lib", "hook.x.event", () => "post-checkout"),
    ),
  ],
  ["lib: core.fsmonitor", set("lib", "core.fsmonitor")],
  [
    "lib: core.sshCommand, with an ssh URL and the commit gone",
    all(
      set("lib", "core.sshCommand"),
      set("lib", "remote.origin.url", () => "ssh://host.invalid/x"),
      emptied,
    ),
  ],
  ["lib: remote.origin.uploadpack, with the commit gone", all(set("lib", "remote.origin.uploadpack"), emptied)],
  [
    "lib: an ext:: URL and protocol.ext.allow, with the commit gone",
    all(
      set("lib", "remote.origin.url", ({ program }) => `ext::${program}`),
      set("lib", "protocol.ext.allow", () => "always"),
      emptied,
    ),
  ],
  ["lib: submodule.vendor.update = !<command>", set("lib", "submodule.vendor.update", ({ program }) => `!${program}`)],
  [
    "lib: a commondir that names a copy with a hook",
    copied("lib", (row) => {
      hook("copy", "post-checkout")(row);
      writeFileSync(join(row.lib, "commondir"), `${row.copy}\n`);
    }),
  ],
  [
    "the worktree: a commondir that names a copy with a submodule.lib.update = !<command>",
    copied("common", (row) => {
      set("copy", "submodule.lib.update", ({ program }) => `!${program}`)(row);
      writeFileSync(join(row.worktree, "commondir"), `${row.copy}\n`);
    }),
    "stops",
  ],
  [
    "the repository: submodule.lib.update = !<command>",
    set("common", "submodule.lib.update", (row) => `!${row.program}`),
  ],
  ["the repository: core.fsmonitor", set("common", "core.fsmonitor")],
  [
    "the repository: submodule.lib.gitdir names a copy with a hook (git 2.54)",
    (row) => {
      row.copy = join(row.common, "modules/other");
      cpSync(row.lib, row.copy, { recursive: true });
      hook("copy", "post-checkout")(row);
      set("common", "core.repositoryformatversion", () => "1")(row);
      set("common", "extensions.submodulePathConfig", () => "true")(row);
      set("common", "submodule.lib.gitdir", ({ copy }) => copy)(row);
    },
  ],
  ["the repository: hooks/post-checkout", hook("common", "post-checkout")],
  ["the repository: hooks/post-index-change", hook("common", "post-index-change")],
  ["the repository: hooks/reference-transaction", hook("common", "reference-transaction"), FETCH],
  [
    "the repository: core.sshCommand and an ssh URL of lib, whose git directory is gone",
    all(
      set("common", "core.sshCommand"),
      set("common", "submodule.lib.url", () => "ssh://host.invalid/x"),
      gone,
    ),
  ],
  [
    "the repository: an ext:: URL of lib and protocol.ext.allow, lib's git directory gone",
    all(
      set("common", "submodule.lib.url", ({ program }) => `ext::${program}`),
      set("common", "protocol.ext.allow", () => "always"),
      gone,
    ),
  ],
  [
    "the repository: init.templateDir with a hook, lib's git directory gone",
    (row) => {
      row.template = `${row.program}-template`;
      mkdirSync(row.template);
      hook("template", "post-checkout")(row);
      set("common", "init.templateDir", ({ template }) => template)(row);
      gone(row);
    },
  ],
  ["moved lib: hooks/post-checkout", hook("lib", "post-checkout"), "-", true],
  ["moved lib: core.fsmonitor", set("lib", "core.fsmonitor"), "-", true],
  [
    "moved lib: submodule.vendor.update = !<command>",
    set("lib", "submodule.vendor.update", ({ program }) => `!${program}`),
    "-",
    true,
  ],
];

let count = 0;
/** One round after `plant`: whether the setup command `setup` started the planted program, or "stops". */
function round(plant, setup, moves, driver) {
  count += 1;
  const repo = repository(`repo-${count}`, { "a.txt": "a\n" });
  git(repo, ...ALLOW, "submodule", "add", "--quiet", lib, "lib");
  git(repo, "commit", "--quiet", "--message", "lib");
  const root = join(top, `worktrees-${count}`, newRunId());
  git(repo, "worktree", "add", "--quiet", "--detach", root);
  execFileSync("sh", ["-c", `${UPDATE} --recursive`], { cwd: root, env, stdio: "ignore" });
  const before = git(root, "rev-parse", "HEAD");
  if (moves) {
    git(join(root, "lib"), "commit", "--quiet", "--allow-empty", "--message", "moved");
    git(root, "commit", "--quiet", "--all", "--message", "a turn");
  }
  const marker = join(top, `ran-${count}`);
  const program = join(top, `program-${count}`);
  writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\n[ "$1" = cat ] && exec cat\nexit 0\n`);
  chmodSync(program, 0o755);
  const worktree = git(root, "rev-parse", "--absolute-git-dir");
  plant({ program, worktree, lib: join(worktree, "modules/lib"), common: join(repo, ".git") });
  let runs = env;
  if (driver) {
    try {
      createGit(env).checkOutAlone(join(repo, ".git"), root, { keep: [], before, setAside: false });
    } catch {
      return "stops";
    }
    runs = setupCommandEnv(root, env);
  } else {
    for (const name of readdirSync(root)) {
      if (name !== ".git" && !(moves && name === "lib")) rmSync(join(root, name), { recursive: true });
    }
    rmSync(join(worktree, "index"), { force: true });
    git(root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "reset", "--hard", "--quiet");
  }
  rmSync(marker, { force: true });
  spawnSync("sh", ["-c", setup], { cwd: root, env: runs, stdio: "ignore", timeout: 60_000 });
  return existsSync(marker) && readFileSync(marker, "utf8") !== "" ? "runs" : "-";
}

const names = Object.keys(SETUPS);
console.log(execFileSync("git", ["--version"]).toString().trim());
console.log(`\n| Planted in | ${names.join(" | ")} | a round now |`);
console.log(`| --- |${" --- |".repeat(names.length + 1)}`);
let failed = false;
for (const [name, plant, now = "-", moves = false] of ROWS) {
  if (process.argv[2] !== undefined && !name.includes(process.argv[2])) continue;
  const alone = names.map((setup) => round(plant, SETUPS[setup], moves, false));
  const rounds = names.map((setup) => round(plant, SETUPS[setup], moves, true));
  // One end for all four, or each setup command that ended otherwise than "-", with how when it is not "runs".
  const others = names.flatMap((setup, index) =>
    rounds[index] === "-" ? [] : [rounds[index] === "runs" ? setup : `${setup} ${rounds[index]}`],
  );
  const ends = rounds.every((end) => end === "stops") ? "stops" : others.length === 0 ? "-" : others.join(", ");
  if (ends !== now) failed = true;
  console.log(`| ${name} | ${alone.join(" | ")} | ${ends}${ends === now ? "" : `, not ${now}`} |`);
}
process.exitCode = failed ? 1 : 0;
