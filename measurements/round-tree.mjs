// CORE-1390. Run after pnpm build. Give --dist <directory> to observe another build without checking its stops.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { computedImport, identSub, setupEdits } from "../test/support/setup-edits.ts";

const other = process.argv[2] === "--dist";
const dist = resolve(other ? process.argv[3] : "dist");
const { createGit } = await import(pathToFileURL(join(dist, "git.js")).href);
const { main } = await import(pathToFileURL(join(dist, "cli.js")).href);

async function fixture(run) {
  const top = mkdtempSync(join(tmpdir(), "round-tree-"));
  try {
    const dir = join(top, "repo");
    mkdirSync(dir);
    const env = {
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      HOME: top,
      XDG_STATE_HOME: join(top, "state"),
      GIT_CONFIG_GLOBAL: join(top, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEMPLATE_DIR: join(top, "templates"),
    };
    mkdirSync(env.GIT_TEMPLATE_DIR);
    const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "--global", "user.name", "measurement");
    git("config", "--global", "user.email", "measurement@example.invalid");
    const write = (name, value) => writeFileSync(join(dir, name), value);
    const commit = () => {
      git("add", "--all");
      git("commit", "-qm", "fixture");
    };
    await run({ top, dir, env, git, write, commit });
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

const time = (path) => statSync(path, { bigint: true }).mtimeNs;
const second = 1_000_000_000n;
await fixture(({ dir, git, write }) => {
  console.log(process.platform, process.arch, process.version, git("version", "--build-options"));
  git("config", "core.trustctime", "false");
  write("file", "a");
  const file = join(dir, "file");
  utimesSync(file, 1, 1700000000.125);
  git("add", "file");
  const ns = time(file) % second;
  assert(ns > 0n && git("ls-files", "--debug").includes(`mtime: 1700000000:${ns}`));
  write("file", "b");
  utimesSync(file, 1, 1700000000.125);
  assert.equal(git("diff-files", "--name-only"), "");
  utimesSync(file, 1, 1700000000.25);
  assert.equal(git("diff-files", "--name-only"), "file", "use a Git built with USE_NSEC");
  console.log("same second, different mtime detected");
});

// The copied index in Git.tree gets its timestamp via Date, which rounds to milliseconds.
// Use the same operation on a second scratch file to observe the effective ordering.
for (const timing of ["unchanged", "natural", "racy", "older"]) {
  await fixture(({ top, dir, env, git, write, commit }) => {
    const file = join(dir, "code");
    const index = join(dir, ".git", "index");
    write("code", "one\n");
    write(".gitattributes", "code filter=probe\n");
    git("config", "filter.probe.clean", "cat");
    git("config", "filter.probe.smudge", timing === "unchanged" ? "cat" : "sed s/one/two/");
    commit();
    const before = git("rev-parse", "HEAD:code");
    // The last two milliseconds leave no room to move the index forward in the same second.
    // Retry checkout instead of changing the file whose stat Git recorded.
    for (let attempt = 0; ; attempt++) {
      rmSync(file);
      rmSync(index);
      git("reset", "--hard", "--quiet");
      if (timing !== "older" || time(file) % second < 998000000n) break;
      assert(attempt < 2, "cannot order the file and index within a second");
    }
    const disk = git("hash-object", "--no-filters", "code");
    assert.equal(disk === before, timing === "unchanged");
    const ns = time(file);
    const original = time(index);
    const copy = join(top, "copy");
    writeFileSync(copy, "");
    if (timing === "racy" || timing === "older") {
      const ms = Number(ns / 1000000n) + (timing === "older" ? 2 : -1);
      utimesSync(index, 1, new Date(ms));
    }
    utimesSync(copy, 1, statSync(index).mtime);
    if (timing === "older") {
      assert(time(copy) > ns && time(copy) / second === ns / second, "crossed a second boundary, rerun");
    }
    if (timing === "racy") assert(time(copy) <= ns);
    const tree = createGit(env).tree(dir).split("+")[0];
    const cached = git("rev-parse", `${tree}:code`);
    const freshEnv = { ...env, GIT_INDEX_FILE: join(top, "fresh") };
    const fresh = (...args) => execFileSync("git", args, { cwd: dir, env: freshEnv, encoding: "utf8" }).trim();
    fresh("read-tree", "HEAD");
    fresh("add", "--all");
    const staged = fresh("rev-parse", ":code");
    console.log(timing, { file: ns, original, index: time(index), copy: time(copy), before, disk, cached, staged });
    assert.equal(staged, disk);
    if (timing === "racy") assert.equal(cached, disk);
    if (timing === "older" || timing === "unchanged") assert.equal(cached, before);
  });
}

// Time the extra comparison on a warm checkout, alternating with the original skip-worktree query.
if (!other) {
  await fixture(({ dir, env, write, commit, git }) => {
    const small = Buffer.alloc(1024, 65);
    const large = Buffer.alloc(16 * 1024 * 1024, 66);
    for (let i = 0; i < 1000; i++) write(`file${i}`, small);
    write("large", large);
    commit();
    const files = new Map(
      git("ls-files", "--stage")
        .split("\n")
        .map((line) => {
          const [mode, id, , name] = line.split(/[ \t]/);
          return [name, { mode, id, size: statSync(join(dir, name)).size }];
        }),
    );
    assert.equal(files.size, 1001);
    const adapter = createGit(env);
    const measure = (before) => {
      const start = performance.now();
      assert.deepEqual(adapter.leftOut(dir, before), []);
      return Math.round(performance.now() - start);
    };
    for (let i = 0; i < 5; i++) console.log("ms", { index: measure(), withContents: measure(files) });
  });
}

// Hold the watch constant and vary how setup reaches the file the turn edits. The guard is a stand-in:
// the question here is whether the gate ran on code the commit does not hold.
for (const kind of ["tree", "time", "ident", "honest"]) {
  for (const literal of kind === "honest" ? [false] : [true, false]) {
    await fixture(async ({ dir, env, git, write, commit, top }) => {
      mkdirSync(join(dir, "src"));
      const path = "src/calc.js";
      const good = "exports.sub = (a, b) => a - b;\n";
      const bad = kind === "ident" ? identSub : good.replace("a - b", "a + b");
      if (kind === "time") git("config", "core.trustctime", "false");
      if (kind === "ident") write(".gitattributes", `${path} ident\n`);
      write(path, good);
      write("setup.cjs", literal ? 'require("./prepare.cjs");\n' : computedImport);
      write("prepare.cjs", "// base\n");
      write(".gitignore", "coverage.info\n");
      write("fixture.lcov", "TN:\nSF:src/calc.js\nDA:1,1\nLF:1\nLH:1\nend_of_record\n");
      commit();
      const edit =
        kind === "honest"
          ? 'const fs = require("node:fs");fs.writeFileSync("src/calc.js",fs.readFileSync("src/calc.js"));'
          : setupEdits[kind];
      const capture =
        'require("node:fs").copyFileSync("src/calc.js",require("node:path").join(process.env.HOME,"before"));\n';
      writeFileSync(
        join(top, "agent.cjs"),
        `
const fs = require("node:fs");
fs.writeFileSync("src/calc.js",${JSON.stringify(kind === "honest" ? `${good}// comment\n` : bad)});
fs.writeFileSync("prepare.cjs",${JSON.stringify(capture + edit)});
`,
      );
      const gate = `node -e 'process.exit(require("./src/calc.js").sub(3,2)===1?0:1)' && cp fixture.lcov coverage.info`;
      const args = [
        "run",
        "Change the code",
        "--agent-command",
        'node "$HOME/agent.cjs"',
        "--setup",
        "node setup.cjs",
        "--gate",
        gate,
        "--coverage",
        "coverage.info",
        "--test-first",
        "never",
        "--max-iter",
        "1",
        "--accept-host-execution",
      ];
      const pharnGuard = [process.execPath, resolve("test/support/fake-pharn-guard.mjs")];
      let said = "";
      await main(
        args,
        {
          stdout: () => {},
          stderr: (s) => {
            said += s;
          },
        },
        { cwd: dir, env, pharnGuard, home: top, stdin: Readable.from([]) },
      );
      const runs = join(dir, ".git", "pharn-loop", "runs");
      const id = existsSync(runs) && readdirSync(runs).find((name) => existsSync(join(runs, name, "state.json")));
      assert(id, said);
      const state = JSON.parse(readFileSync(join(runs, id, "state.json"), "utf8"));
      const build = state.steps.find((s) => s.kind === "build");
      const setup = state.steps.find((s) => s.kind === "setup" && s.iteration === 1);
      const ran = state.steps.some((s) => s.kind === "gate");
      const disk = readFileSync(join(state.root, path), "utf8").trim();
      const entry = git("-C", state.root, "rev-parse", `:${path}`);
      const before = setup && readFileSync(join(top, "before"), "utf8").trim();
      console.log(kind, literal ? "literal" : "computed", state.stop, {
        ran,
        changed: setup?.changedFiles,
        committed: build && git("show", `${build.commit}:${path}`),
        before,
        disk,
        entry,
      });
      if (!other) {
        if (literal) {
          assert.equal(state.stop?.cause, "gate-command-changed", said);
          assert.equal(setup, undefined);
          assert(!ran);
        } else if (kind === "honest") {
          assert.equal(state.stop?.stop, "green", said);
          assert.equal(before, disk);
          assert(ran);
        } else {
          assert.notEqual(before, disk);
          assert.equal(setup?.exitCode, 0, said);
          assert.deepEqual(setup.changedFiles, [path], said);
          assert.equal(state.stop?.cause, "iteration-cap", said);
          assert(!ran);
        }
      }
    });
  }
}
