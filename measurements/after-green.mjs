// What git in a person's repository shows of a run's change after a green run, once a turn planted something beside it, what
// a push and a clone then deliver, and what the driver's look at the end costs (CORE-1534).
//
// Run, after `pnpm build`:
//   node measurements/after-green.mjs
//     for each form of test/support/shown-forms.ts, builds a repository with an honest turn beside the form, with no run,
//     and prints a row: what the driver finds, whether the person's command shows other code, and what the squash's commit
//     holds in a remote it is pushed to by its id, in a `git clone` of the directory and in a clone over a transport
//   node measurements/after-green.mjs --cost [--files 1,5000] [--packs 1] [--tree 0] [--midx]
//     builds a repository of max(<tree>, the change) files of 2,500 bytes, whose head changes that many of <files>, for
//     each, in <packs> packs that each hold a file of the tree, with a multi-pack-index over them when asked, and prints
//     the time of the copy of the trees and of the look, each the median of 5
//   node measurements/after-green.mjs --cost --repo <repo> <base> <head>
//     the same row for the change from <base> to <head> of a repository there is, which it writes nothing to, such as the
//     one that `node measurements/object-copy.mjs --generate <dir>` builds
// Everything is built in a new temporary directory, which is removed. No GIT_ variable of the environment reaches git.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { readAsShown, writtenSince } from "../dist/gate/shown.js";
import { createGit } from "../dist/git.js";
import { copyRepositoryObjects } from "../dist/objects.js";
import { BESIDE_THE_RUN, CALC, CALC_MUL, DELIVERED, personSees, SETTINGS } from "../test/support/shown-forms.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    cost: { type: "boolean", default: false },
    files: { type: "string", default: "1,5000" },
    packs: { type: "string", default: "1" },
    tree: { type: "string", default: "0" },
    midx: { type: "boolean", default: false },
  },
});

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
};
for (const who of ["AUTHOR", "COMMITTER"]) {
  env[`GIT_${who}_NAME`] = "measurement";
  env[`GIT_${who}_EMAIL`] = "measurement@example.invalid";
}
const AS_RECORDED = { ...env, GIT_NO_REPLACE_OBJECTS: "1" };
const BRANCH = "pharn-loop/measured-0000";
const top = mkdtempSync(join(tmpdir(), "pharn-loop-after-green-"));
process.on("exit", () => rmSync(top, { recursive: true, force: true }));

const git = (cwd, args, from = env) =>
  execFileSync("git", args, {
    cwd,
    env: from,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "pipe"],
  });

function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** A repository whose base holds `files`, and the run's worktree on its branch. */
function repository(name, files) {
  const dir = join(top, name, "repo");
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  // git's own maintenance, which a commit starts in the background, can lose an object beside a `git repack -d`.
  for (const name of ["maintenance.auto", "gc.auto"]) git(dir, ["config", name, "0"]);
  write(dir, files);
  git(dir, ["add", "--all"]);
  git(dir, ["commit", "--quiet", "--message", "base"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  const worktree = join(top, name, "worktree");
  createGit(env).addWorktree(dir, worktree, BRANCH, base);
  return { dir, worktree, base };
}

/** What the driver finds, and the seconds of the copy it makes for it and of the look. */
async function look(dir, base, commit) {
  const gitDir = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const from = performance.now();
  const copy = await copyRepositoryObjects(env, gitDir, [base, commit], [], undefined, false);
  const copied = performance.now();
  try {
    const request = { branch: BRANCH, base, tip: commit, commit, objects: copy.objects, replaced: {} };
    const shown = await readAsShown(env, gitDir, request);
    return { shown, copy: (copied - from) / 1000, look: (performance.now() - copied) / 1000 };
  } finally {
    copy.remove();
  }
}

/** Whether calc.js of `commit` in the repository at `dir` is the turn's. */
function holds(dir, commit) {
  try {
    return git(dir, ["show", `${commit}:src/calc.js`]) === CALC_MUL ? "judged" : "**other**";
  } catch {
    return "unreadable";
  }
}

/** `does`, or "refused" when git refuses it. */
function delivered(does) {
  try {
    return does();
  } catch {
    return "refused";
  }
}

async function forms() {
  console.log(
    "| Form | The driver | The person's command | Push of the id | `git clone <path>` | `git clone --no-local` |",
  );
  console.log("| --- | --- | --- | --- | --- | --- |");
  let at = 0;
  for (const [name, form] of Object.entries({ ...DELIVERED, ...SETTINGS, ...BESIDE_THE_RUN })) {
    const files = { "src/calc.js": CALC, "src/calc.test.js": "// tests\n", ...form.base };
    const { dir, worktree, base } = repository(`${++at}`, files);
    const started = Date.now();
    write(worktree, { "src/calc.js": CALC_MUL });
    execFileSync("sh", ["-c", form.plant], { cwd: worktree, env, stdio: ["ignore", "ignore", "pipe"] });
    await createGit(env).commitAll(worktree, "turn");
    const commit = git(dir, ["rev-parse", `refs/heads/${BRANCH}`], AS_RECORDED).trim();
    const { shown } = await look(dir, base, commit);
    const written = writtenSince(join(dir, ".git"), started);
    const { mismatched, replaced, name: other, files: changed } = shown;
    let found = "–";
    if (mismatched.length > 0) found = "stops: an object";
    else if (replaced.length > 0) found = "stops: a replace ref";
    else if (other !== null) found = "stops: the name";
    else if (changed.length > 0) found = "stops: a file";
    else if (written.length > 0) found = `names ${written.join(", ")}`;
    const push = delivered(() => {
      const remote = join(top, `${at}`, "pushed");
      git(top, ["init", "--quiet", "--bare", remote]);
      git(dir, ["push", "--quiet", remote, `${commit}:refs/heads/delivered`]);
      return holds(remote, "delivered");
    });
    const clone = (how) =>
      delivered(() => {
        const into = join(top, `${at}`, `cloned${how.length}`);
        git(top, ["clone", "--quiet", "--no-checkout", ...how, dir, into]);
        return holds(into, commit);
      });
    const cloned = [clone([]), clone(["--no-local"])];
    const printed = personSees(form, { dir, env, branch: BRANCH, base, worktree });
    const misled = form.whole === true ? printed === form.prints : printed.includes(form.prints);
    console.log(`| ${name} | ${found} | ${misled ? "**other**" : "judged"} | ${push} | ${cloned.join(" | ")} |`);
  }
}

const median = (times) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(2);

async function cost() {
  console.log("| Files | Changed | Packs | Copy of the trees | The look |\n| ---: | ---: | ---: | ---: | ---: |");
  if (values.repo !== undefined) {
    const [base, head] = positionals.map((name) => git(values.repo, ["rev-parse", `${name}^{commit}`]).trim());
    const packs = Number(/^packs: ([0-9]+)$/m.exec(git(values.repo, ["count-objects", "-v"]))?.[1]);
    console.log(await row(values.repo, base, head, packs));
    return;
  }
  const packs = Number(values.packs);
  for (const changed of values.files.split(",").map(Number)) {
    const count = Math.max(Number(values.tree), changed, 20);
    const files = {};
    const text = (n, of) =>
      `// file ${n} ${of}\n${`export const value${n} = ${n * 7919};\n`.repeat(80)}`.slice(0, 2500);
    for (let n = 0; n < count; n++) files[`src/d${n % 200}/f${n}.js`] = text(n, "base");
    const { dir, worktree } = repository(`cost-${changed}`, files);
    for (let n = 1; n < packs; n++) {
      git(dir, ["repack", "--quiet", "-d"]);
      // Each pack holds a file of the tree.
      write(dir, { [`src/p${n}.js`]: text(n, "pack") });
      git(dir, ["add", "--all"]);
      git(dir, ["commit", "--quiet", "--message", `pack ${n}`]);
    }
    git(dir, ["repack", "--quiet", "-d"]);
    if (values.midx) git(dir, ["multi-pack-index", "write"]);
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    git(worktree, ["reset", "--quiet", "--hard", base]);
    const turn = {};
    for (let n = 0; n < changed; n++) turn[`src/d${n % 200}/f${n}.js`] = text(n, "turn");
    write(worktree, turn);
    await createGit(env).commitAll(worktree, "turn");
    const commit = git(dir, ["rev-parse", `refs/heads/${BRANCH}`]).trim();
    console.log(await row(dir, base, commit, packs));
  }
}

/** The table's row for the change from `base` to `commit` in the repository at `dir`. */
async function row(dir, base, commit, packs) {
  const times = [];
  for (let n = 0; n < 5; n++) times.push(await look(dir, base, commit));
  const finds = ({ shown }) => Object.values(shown).some((found) => found !== null && found.length > 0);
  if (times.some(finds)) throw new Error("not honest");
  const lines = (...args) => git(dir, args).split("\n").length - 1;
  const files = lines("ls-tree", "-r", "--name-only", commit);
  const changed = lines("diff", "--name-only", base, commit);
  const cells = [
    files,
    changed,
    packs,
    `${median(times.map((t) => t.copy))} s`,
    `${median(times.map((t) => t.look))} s`,
  ];
  return `| ${cells.join(" | ")} |`;
}

await (values.cost ? cost() : forms());
