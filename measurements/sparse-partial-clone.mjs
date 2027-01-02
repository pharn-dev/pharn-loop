// What a run costs in a sparse partial clone of a large repository (CORE-1371), and what happens when a turn in a
// sparse partial clone merges, cherry-picks, reverts, rebases or resets files outside the cone whose contents the clone
// never fetched (CORE-1389). A run's worktree holds every file of the base (CORE-1342), so `run` fetches the contents
// of the files the sparse checkout leaves out, and each round after an agent turn checks the whole commit out again,
// fetching nothing. Each measure is one whole run by the command line of dist/, with a command as the agent, a gate
// command that does nothing else, and a pharn-guard that passes every check (test/support/fake-pharn-guard.mjs).
//
// Run `pnpm build`, then:
//   node measurements/sparse-partial-clone.mjs <repository> <work> [--scalar] [--times 2] [--sandbox-off] [--setup <command>]
//     <repository>    a URL, or the path of a local repository, which is cloned over file://
//     <work>          a directory that must not be there yet; it holds the clone, the worktrees and the home of the runs,
//                     and is removed
//     --scalar        clones with `scalar clone` and the history of one branch, instead of `git clone --depth=1
//                     --filter=blob:none --sparse`
//     --times <n>     how many sets of three runs: one in a clone as it was made, one in the same clone, which then
//                     holds every file of the base and fetches nothing, and one in a full clone of the same commit,
//                     neither sparse nor partial; the last two change places in every other set
//     --sandbox-off   commits "gateSandbox": false on the base first, for a repository with more directories than the
//                     gate's sandbox pins
//     --setup <command>  the runs' setup command. An install that installs nothing, "npm ci --help", shows what `run`
//                     fetches to read the package.json files of the base before it makes the worktree
//
//   node measurements/sparse-partial-clone.mjs --merges [<work>]
//     Runs each row of the CORE-1389 table in a fresh sparse partial clone whose `origin/other`, `origin/ahead` and
//     `HEAD~1` hold files outside the cone (`cone/`) that `run`'s checkout of the base never fetched, prints the table,
//     and exits 1 when any row fetches after the turn or ends otherwise than expected.
//
// It prints the row of sparse-partial-clone.md, then what each run took. A repository `run` refuses is printed with the
// refusal and what was fetched before it. The runs go one at a time. No git configuration of the user or the system is
// read, git asks for no password, and `scalar clone` registers no maintenance: it writes to the home in <work> only.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { main } from "../dist/cli.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    merges: { type: "boolean", default: false },
    scalar: { type: "boolean", default: false },
    times: { type: "string" },
    "sandbox-off": { type: "boolean", default: false },
    setup: { type: "string" },
  },
});
const FAKE_GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "support", "fake-pharn-guard.mjs");
const lines = (text) => text.split("\n").filter((line) => line !== "");

/** Counts `git fetch` child starts in a slice of a GIT_TRACE2_EVENT file. */
function fetchesIn(text) {
  const starts = new Set();
  let seconds = 0;
  let longest = 0;
  for (const line of lines(text)) {
    const event = JSON.parse(line);
    const key = `${event.sid} ${event.child_id}`;
    if (event.event === "child_start" && Array.isArray(event.argv) && event.argv.includes("fetch")) starts.add(key);
    if (event.event === "child_exit" && starts.has(key)) {
      seconds += event.t_rel;
      longest = Math.max(longest, event.t_rel);
    }
  }
  return { fetches: starts.size, seconds, longest };
}

/**
 * Measures whole runs in a sparse partial clone whose agent turn merges, cherry-picks, reverts, rebases or resets files
 * outside the sparse-checkout cone (`cone/`) that the clone never fetched (CORE-1389).
 */
async function measureMerges(workArg) {
  let work;
  if (workArg === undefined) {
    work = mkdtempSync(join(tmpdir(), "pharn-loop-sparse-merges-"));
  } else {
    work = resolve(workArg);
    if (lstatSync(work, { throwIfNoEntry: false }) !== undefined) throw new Error(`${work} is there already`);
    mkdirSync(work, { recursive: true });
  }

  const rows = [
    // Network available during the turn (as in Claude Code or a command template).
    {
      label: "`git merge --no-edit origin/other`",
      cmd: "git merge --no-edit origin/other",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git merge --no-edit origin/other` (`binary` and `-diff` files outside cone)",
      cmd: "git merge --no-edit origin/other",
      binary: true,
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git merge --no-edit origin/other` (`--sparse-index`, as `scalar clone` sets)",
      cmd: "git merge --no-edit origin/other",
      sparseIndex: true,
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git merge --ff-only origin/ahead`",
      cmd: "git merge --ff-only origin/ahead",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git cherry-pick origin/other`",
      cmd: "git cherry-pick origin/other",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git revert --no-edit HEAD` (restores file deleted at base, from `HEAD~1`)",
      cmd: "git revert --no-edit HEAD",
      turnFetches: 2,
      missing: 0,
      end: "green",
    },
    {
      label: "`git merge --squash origin/other && git commit -m squash`",
      cmd: "git merge --squash origin/other && git commit -m squash",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git cherry-pick -n origin/other && git commit -m pick`",
      cmd: "git cherry-pick -n origin/other && git commit -m pick",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git checkout origin/other -- othercone`",
      cmd: "git checkout origin/other -- othercone",
      turnFetches: 1,
      missing: 0,
      end: "green",
    },
    {
      label: "`git restore --source=origin/other --staged othercone` (absent on disk, not `skip-worktree`)",
      cmd: "git restore --source=origin/other --staged othercone",
      turnFetches: 0,
      missing: 0,
      end: "base-tree",
    },
    {
      label: "`git merge --no-stat --no-edit origin/other`",
      cmd: "git merge --no-stat --no-edit origin/other",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git merge -q --no-edit origin/other`",
      cmd: "git merge -q --no-edit origin/other",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git -c merge.stat=false merge --no-edit origin/other`",
      cmd: "git -c merge.stat=false merge --no-edit origin/other",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git merge -q --ff-only origin/ahead`",
      cmd: "git merge -q --ff-only origin/ahead",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git merge --squash origin/other` (left staged for the driver to commit)",
      cmd: "git merge --squash origin/other",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git cherry-pick -n origin/other` (left staged for the driver to commit)",
      cmd: "git cherry-pick -n origin/other",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git cherry-pick -n origin/other && git commit -q -m pick`",
      cmd: "git cherry-pick -n origin/other && git commit -q -m pick",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git revert -n HEAD` (left staged for the driver to commit)",
      cmd: "git revert -n HEAD",
      turnFetches: 1,
      missing: 1,
      end: "round-missing",
    },
    {
      label: "`git cherry-pick -n origin/other` (clean filter covers file outside cone)",
      cmd: "git cherry-pick -n origin/other",
      cleanFilter: true,
      turnFetches: 0,
      missing: 0,
      end: "not-committed",
    },
    {
      label: "`git merge -q --no-edit origin/other` (adds `package.json` outside cone, install `--setup`)",
      cmd: "git merge -q --no-edit origin/other",
      watchedPackage: true,
      turnFetches: 0,
      missing: 3,
      end: "after-turn-compare",
    },
    {
      label: "`git add -A && git commit -qm turn && git rebase origin/ahead`",
      cmd: "printf 'export const x = 11;\\n' > cone/app.js && git add -A && git commit -qm turn && git rebase origin/ahead",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git reset --hard origin/ahead`",
      cmd: "git reset --hard origin/ahead",
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git reset --soft origin/ahead` (work tree still holds the base)",
      cmd: "git reset --soft origin/ahead",
      turnFetches: 0,
      missing: 0,
      end: "base-tree",
    },
    // Network blocked during the turn (as in Codex CLI's workspace-write sandbox, simulated with GIT_ALLOW_PROTOCOL=).
    {
      label: "`git merge --no-edit origin/other` (no network in turn, agent exits with git's status)",
      cmd: "git merge --no-edit origin/other",
      noNetwork: true,
      turnFetches: 1,
      missing: 2,
      end: "agent-failed",
    },
    {
      label: "`git merge --no-edit origin/other || true` (no network in turn, agent turn exits 0)",
      cmd: "git merge --no-edit origin/other || true",
      noNetwork: true,
      turnFetches: 1,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git cherry-pick origin/other || true` (no network in turn, agent turn exits 0)",
      cmd: "git cherry-pick origin/other || true",
      noNetwork: true,
      turnFetches: 1,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git merge -q --no-edit origin/other` (no network in turn)",
      cmd: "git merge -q --no-edit origin/other",
      noNetwork: true,
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
    {
      label: "`git cherry-pick -n origin/other` (no network in turn, driver commits)",
      cmd: "git cherry-pick -n origin/other",
      noNetwork: true,
      turnFetches: 0,
      missing: 2,
      end: "round-missing",
    },
  ];

  const failures = [];
  console.log(
    "| What the turn runs | Fetches in turn | Fetches after turn | Objects still missing | How the run ends |",
  );
  console.log("| --- | ---: | ---: | ---: | --- |");
  try {
    for (const [index, row] of rows.entries()) {
      const dir = join(work, `case-${index}`);
      mkdirSync(dir, { recursive: true });
      const trace = join(dir, "trace.json");
      const offsets = join(dir, "offsets.json");
      const wrapper = join(dir, "turn.mjs");
      const env = {
        PATH: process.env.PATH,
        TMPDIR: dir,
        HOME: dir,
        XDG_STATE_HOME: join(dir, "state"),
        GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      };
      const filterLine = row.cleanFilter ? '[filter "noop"]\n\tclean = cat\n\tsmudge = cat\n' : "";
      writeFileSync(
        env.GIT_CONFIG_GLOBAL,
        "[user]\n\tname = measurement\n\temail = measurement@example.invalid\n" +
          "[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n" +
          filterLine,
      );
      const runGit = (cwd, ...args) =>
        execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
          cwd,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      const origin = join(dir, "origin");
      mkdirSync(join(origin, "cone"), { recursive: true });
      mkdirSync(join(origin, "outside", "sub"), { recursive: true });
      runGit(dir, "init", "--quiet", "-b", "main", origin);
      writeFileSync(join(origin, ".gitignore"), "pharn-loop-measured.info\n");
      if (row.binary) writeFileSync(join(origin, ".gitattributes"), "*.bin binary\n*.nodiff -diff\n");
      if (row.cleanFilter) writeFileSync(join(origin, ".gitattributes"), "othercone/** filter=noop\n");
      if (row.watchedPackage) writeFileSync(join(origin, "package.json"), '{"name":"root","private":true}\n');
      writeFileSync(join(origin, "cone", "app.js"), "export const x = 1;\n");
      writeFileSync(join(origin, "outside", "sub", "base.js"), "export const b = 1;\n");
      writeFileSync(join(origin, "outside", "gone.js"), "export const gone = 1;\n");
      runGit(origin, "add", ".");
      runGit(origin, "commit", "--quiet", "-m", "init");

      runGit(origin, "checkout", "--quiet", "-b", "other");
      mkdirSync(join(origin, "othercone"), { recursive: true });
      if (row.binary) {
        writeFileSync(join(origin, "othercone", "asset.bin"), Buffer.from([0, 1, 2, 3, 4, 5]));
        writeFileSync(join(origin, "othercone", "data.nodiff"), "unshown\n");
      } else {
        writeFileSync(join(origin, "outside", "sub", "base.js"), "export const b = 2;\n");
        writeFileSync(join(origin, "othercone", "new.js"), "export const n = 3;\n");
      }
      if (row.watchedPackage) {
        writeFileSync(join(origin, "othercone", "package.json"), '{"name":"added","private":true}\n');
      }
      runGit(origin, "add", ".");
      runGit(origin, "commit", "--quiet", "-m", "other");

      runGit(origin, "checkout", "--quiet", "main");
      writeFileSync(join(origin, "cone", "app.js"), "export const x = 10;\n");
      runGit(origin, "rm", "--quiet", "outside/gone.js");
      runGit(origin, "add", ".");
      runGit(origin, "commit", "--quiet", "-m", "base");

      runGit(origin, "checkout", "--quiet", "-b", "ahead");
      mkdirSync(join(origin, "othercone"), { recursive: true });
      writeFileSync(join(origin, "outside", "sub", "base.js"), "export const b = 3;\n");
      writeFileSync(join(origin, "othercone", "ahead.js"), "export const a = 4;\n");
      runGit(origin, "add", ".");
      runGit(origin, "commit", "--quiet", "-m", "ahead");
      runGit(origin, "checkout", "--quiet", "main");

      const clone = join(dir, "clone");
      runGit(dir, "clone", "--quiet", "--filter=blob:none", "--sparse", pathToFileURL(origin).href, clone);
      if (row.sparseIndex) runGit(clone, "sparse-checkout", "init", "--cone", "--sparse-index");
      runGit(clone, "sparse-checkout", "set", "cone");
      runGit(clone, "fetch", "--quiet", "origin", "other:refs/remotes/origin/other", "ahead:refs/remotes/origin/ahead");

      // Wraps the turn command so trace.json's byte offsets before and after the turn separate entry, turn and driver.
      writeFileSync(
        wrapper,
        `import { spawnSync } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
const size = () => (existsSync(${JSON.stringify(trace)}) ? statSync(${JSON.stringify(trace)}).size : 0);
const start = size();
const env = { ...process.env${row.noNetwork ? ', GIT_ALLOW_PROTOCOL: ""' : ""} };
const ran = spawnSync("sh", ["-c", ${JSON.stringify(row.cmd)}], { stdio: "inherit", env });
writeFileSync(${JSON.stringify(offsets)}, JSON.stringify({ start, end: size() }));
process.exit(ran.status ?? 1);
`,
      );

      const lcov = "TN:\\nSF:cone/app.js\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n";
      const gate = `printf '${lcov}' > pharn-loop-measured.info`;
      const command = [
        "run",
        "Bring in the change",
        "--agent-command",
        `${JSON.stringify(process.execPath)} ${JSON.stringify(wrapper)}`,
        "--gate",
        gate,
        "--coverage",
        "pharn-loop-measured.info",
        "--test-first",
        "never",
        "--max-iter",
        "1",
        "--accept-host-execution",
      ];
      if (row.watchedPackage) command.push("--setup", "true || npm ci");

      let stderr = "";
      await main(
        command,
        {
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
          },
        },
        {
          cwd: clone,
          env: { ...env, GIT_TRACE2_EVENT: trace },
          pharnGuard: [process.execPath, FAKE_GUARD],
          home: dir,
          stdin: Readable.from([]),
        },
      );

      const runs = join(clone, ".git", "pharn-loop", "runs");
      const id = existsSync(runs) ? readdirSync(runs).sort().at(-1) : undefined;
      if (id === undefined) {
        failures.push(`${row.label}: run created no state (${stderr.trim()})`);
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const state = JSON.parse(readFileSync(join(runs, id, "state.json"), "utf8"));
      if (!existsSync(offsets) || !existsSync(trace)) {
        failures.push(`${row.label}: turn did not run; stop=${JSON.stringify(state.stop)} (${stderr.trim()})`);
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const rawTrace = readFileSync(trace);
      const { start, end } = JSON.parse(readFileSync(offsets, "utf8"));
      const turnFetches = fetchesIn(rawTrace.subarray(start, end).toString("utf8")).fetches;
      const afterFetches = fetchesIn(rawTrace.subarray(end).toString("utf8")).fetches;
      const missingIds = lines(
        runGit(clone, "rev-list", "--objects", "--no-object-names", "--missing=print", "--no-walk", state.branch),
      ).filter((line) => line.startsWith("?"));

      const stop = state.stop;
      const described = `${stop.stop} (${stop.cause})${stop.step ? `: ${stop.step}` : ""}${stop.why ? ` (${stop.why})` : ""}`;
      let actualEnd = described;
      let shownEnd = `\`${described}\``;
      if (stop.stop === "green" && stop.cause === "gate-passed") {
        actualEnd = "green";
        shownEnd = "`green (gate-passed)`";
      } else if (
        stop.stop === "terminal" &&
        stop.cause === "git-error" &&
        /^(?:gate|setup) ".+" \(iteration 1\): the repository does not hold git's objects .* that the round reads, and a round fetches nothing$/u.test(
          stop.step ?? "",
        ) &&
        missingIds.every((missingId) => (stop.step ?? "").includes(missingId.slice(1)))
      ) {
        actualEnd = "round-missing";
        shownEnd = "`terminal (git-error)` before round 1, naming the missing objects";
      } else if (
        stop.stop === "terminal" &&
        stop.cause === "git-error" &&
        /^build \(iteration 1\): not committed: /u.test(stop.step ?? "")
      ) {
        actualEnd = "not-committed";
        shownEnd = "`terminal (git-error)` at `build (iteration 1): not committed`";
      } else if (
        stop.stop === "terminal" &&
        stop.cause === "git-error" &&
        stop.step === "build (iteration 1)" &&
        /^cannot compare the gate with the base after this step: /u.test(stop.why ?? "")
      ) {
        actualEnd = "after-turn-compare";
        shownEnd = "`terminal (git-error)` after `build (iteration 1)`, reading `package.json`";
      } else if (stop.stop === "terminal" && stop.cause === "agent-failed" && stop.step === "build (iteration 1)") {
        actualEnd = "agent-failed";
        shownEnd = "`terminal (agent-failed)` at `build (iteration 1)` after git's diffstat fetch fails";
      } else if (stop.stop === "cap" && stop.cause === "iteration-cap") {
        actualEnd = "base-tree";
        shownEnd = "commit holds the base's tree; stops `cap (iteration-cap)`";
      }

      console.log(`| ${row.label} | ${turnFetches} | ${afterFetches} | ${missingIds.length} | ${shownEnd} |`);
      if (
        afterFetches !== 0 ||
        turnFetches !== row.turnFetches ||
        missingIds.length !== row.missing ||
        actualEnd !== row.end
      ) {
        failures.push(
          `${row.label}: expected turnFetches=${row.turnFetches} afterFetches=0 missing=${row.missing} end=${row.end}, ` +
            `got turnFetches=${turnFetches} afterFetches=${afterFetches} missing=${missingIds.length} end=${actualEnd} (${stderr.trim()})`,
        );
      }
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exit(1);
  }
}

if (values.merges) {
  if (
    positionals.length > 1 ||
    positionals[0] === "" ||
    values.scalar ||
    values["sandbox-off"] ||
    values.setup !== undefined ||
    values.times !== undefined
  ) {
    throw new Error("usage: sparse-partial-clone.mjs --merges [<work>]");
  }
  await measureMerges(positionals[0]);
  process.exit(0);
}

const [repository, workArg] = positionals;
const times = Number(values.times ?? "2");
if (
  positionals.length !== 2 ||
  repository === undefined ||
  repository === "" ||
  workArg === undefined ||
  workArg === "" ||
  !Number.isInteger(times) ||
  times < 1
) {
  throw new Error(
    "usage: sparse-partial-clone.mjs <repository> <work> [--scalar] [--times <n>] [--sandbox-off] [--setup <command>]",
  );
}
const work = resolve(workArg);
if (lstatSync(work, { throwIfNoEntry: false }) !== undefined) throw new Error(`${work} is there already`);

const url = existsSync(repository) ? pathToFileURL(resolve(repository)).href : repository;
const made = join(work, "made");
const env = {
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  HOME: work,
  XDG_STATE_HOME: join(work, "state"),
  GIT_CONFIG_GLOBAL: join(work, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
const execute = (program, args, cwd = work) =>
  execFileSync(program, args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
// With no fsmonitor, which `scalar clone` turns on: a git call here would start its daemon again.
const git = (cwd, ...args) => execute("git", ["-c", "core.fsmonitor=false", ...args], cwd);

/** The ids of the objects of HEAD's tree that the clone at `dir` lacks. Nothing is fetched for them. */
const lacking = (dir) =>
  lines(git(dir, "rev-list", "--objects", "--no-object-names", "--missing=print", "--no-walk", "HEAD")).filter((line) =>
    line.startsWith("?"),
  );

/** The bytes of the packs of the clone at `dir`, their indexes included. */
const packed = (dir) => {
  const packs = join(dir, ".git", "objects", "pack");
  return readdirSync(packs).reduce((sum, name) => sum + statSync(join(packs, name)).size, 0);
};

/** Seconds as the row shows them: the lowest and the highest of `all`. */
const shown = (all) => {
  const [low, high] = [Math.min(...all), Math.max(...all)].map((seconds) => seconds.toFixed(1));
  return low === high ? `${low} s` : `${low}–${high} s`;
};
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(0)} MB`;
const count = (number) => number.toLocaleString("en");

/** Has git ignore, in the clone at `dir`, the report the gate command writes: no commit is made for it. */
function ignoreReport(dir) {
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  appendFileSync(join(dir, ".git", "info", "exclude"), "\npharn-loop-measured.info\n");
}

/** Clones the repository into `made`, sparse and with no file's contents but those of its top directory. */
function clone() {
  if (values.scalar) {
    // Apple's git keeps scalar beside git's own programs, not on the PATH.
    const beside = join(execute("git", ["--exec-path"]).trim(), "scalar");
    const options = ["--no-maintenance", "--no-src", "--single-branch", "--no-tags"];
    execute(existsSync(beside) ? beside : "scalar", ["clone", ...options, url, made]);
    // Its file monitor: a run turns it off for its own git calls, and nothing is to watch the copies.
    try {
      execute("git", ["fsmonitor--daemon", "stop"], made);
    } catch {
      // None was running.
    }
  } else {
    execute("git", ["clone", "--quiet", "--depth=1", "--filter=blob:none", "--sparse", url, made]);
  }
  ignoreReport(made);
  if (values["sandbox-off"]) {
    mkdirSync(join(made, ".pharn"), { recursive: true });
    writeFileSync(join(made, ".pharn", "loop.json"), '{ "gateSandbox": false }\n');
    git(made, "add", "--sparse", "--force", ".pharn/loop.json");
    git(made, "commit", "--quiet", "--no-verify", "--message", "gate sandbox off");
  }
}

/** Clones HEAD of the clone at `dir`, which holds every file of it, into `full`: neither sparse nor partial. */
function cloneInFull(dir, full) {
  execute("git", ["clone", "--quiet", "--depth=1", "--no-tags", pathToFileURL(dir).href, full]);
  ignoreReport(full);
  const partial = lines(git(full, "config", "--list", "--name-only")).filter((name) =>
    /^(core\.sparsecheckout|remote\..*\.(promisor|partialclonefilter))$/.test(name),
  );
  if (partial.length > 0 || git(full, "rev-parse", "HEAD") !== git(dir, "rev-parse", "HEAD")) {
    throw new Error(`the clone at ${full} is not a full one of the same commit: ${partial.join(", ")}`);
  }
}

/** What git's trace at `path` says of its fetches: how many there were, the seconds they took, and the longest's. */
function fetches(path) {
  return fetchesIn(readFileSync(path, "utf8"));
}

/** One whole run in the clone at `dir`: the fetch, the seconds until its first step, and those of each later round. */
async function measure(dir) {
  const trace = join(work, "trace.json");
  const turn = join(work, "turn");
  rmSync(trace, { force: true });
  rmSync(turn, { force: true });
  const before = packed(dir);
  const agent =
    'if [ -e "$HOME/turn" ]; then rm pharn-loop-red; else touch "$HOME/turn" pharn-loop-red; fi; date >> pharn-loop-turn';
  const lcov = "TN:\\nSF:pharn-loop-turn\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n";
  const gate = `test ! -e pharn-loop-red && printf '${lcov}' > pharn-loop-measured.info`;
  const command = ["run", "Change a file", "--agent-command", agent, "--gate", gate];
  command.push("--coverage", "pharn-loop-measured.info", "--test-first", "never", "--max-iter", "2");
  command.push("--accept-host-execution");
  if (values.setup !== undefined) command.push("--setup", values.setup);
  let said = "";
  const io = { stdout: () => {}, stderr: (text) => (said += text) };
  const started = Date.now();
  await main(command, io, {
    cwd: dir,
    env: { ...env, GIT_TRACE2_EVENT: trace },
    pharnGuard: [process.execPath, FAKE_GUARD],
    home: work,
    stdin: Readable.from([]),
  });
  const whole = (Date.now() - started) / 1000;
  const fetched = { ...fetches(trace), bytes: packed(dir) - before };
  const runs = join(dir, ".git", "pharn-loop", "runs");
  const id = existsSync(runs) ? readdirSync(runs).sort().at(-1) : undefined;
  if (id === undefined) return { fetched, whole, refused: said.trim() };
  const state = JSON.parse(readFileSync(join(runs, id, "state.json"), "utf8"));
  const steps = state.steps.map((step) => ({
    kind: step.kind,
    start: Date.parse(step.startedAt),
    end: Date.parse(step.startedAt) + step.durationMs,
  }));
  const kinds = steps
    .map(({ kind }) => kind)
    .filter((kind) => kind !== "setup")
    .join(" ");
  if (state.stop?.stop !== "green" || kinds !== "entry check build gate fix gate check") {
    throw new Error(`the run stopped ${JSON.stringify(state.stop)} after the steps ${kinds}: ${said}`);
  }
  // A round is timed from the end of its agent turn to the step after its gate command: the turn's commit, the copy of
  // its objects, the removal, the checkout, the read-back, the setup command when there is one, the gate command in its
  // sandbox and the comparisons around them.
  const rounds = steps.flatMap(({ kind }, at) => {
    if (kind !== "gate") return [];
    const turn = steps.slice(0, at).findLast((step) => step.kind !== "setup");
    return [(steps[at + 1].start - turn.end) / 1000];
  });
  // The worktree is gone from the disk before the next run, and with it the run's branch.
  git(dir, "worktree", "remove", "--force", state.root);
  rmSync(runs, { recursive: true, force: true });
  return { fetched, whole, start: (steps[0].start - started) / 1000, rounds };
}

mkdirSync(work, { recursive: true });
try {
  writeFileSync(
    env.GIT_CONFIG_GLOBAL,
    "[user]\n\tname = measurement\n\temail = measurement@example.invalid\n" +
      // For a local repository, whose upload-pack reads this file too.
      "[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n",
  );
  clone();
  const files = lines(git(made, "ls-tree", "-r", "--name-only", "HEAD")).length;
  const directories = lines(git(made, "ls-tree", "-r", "-d", "--name-only", "HEAD")).length;
  const lacked = lacking(made).length;
  const cloned = packed(made);
  const sets = [];
  let refused = null;
  let size = 0;
  for (let at = 0; at < times && refused === null; at++) {
    const dir = join(work, `clone-${at}`);
    cpSync(made, dir, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    const first = await measure(dir);
    if (first.refused !== undefined) {
      refused = first;
      break;
    }
    if (first.fetched.fetches === 0) throw new Error("the first run fetched nothing: there is nothing to measure");
    // The first run left every file of the base in the clone, so the second has nothing to fetch, nor has a full clone.
    const dirFull = join(work, `full-${at}`);
    cloneInFull(dir, dirFull);
    let second;
    let full;
    for (const which of at % 2 === 0 ? ["second", "full"] : ["full", "second"]) {
      if (which === "second") second = await measure(dir);
      else full = await measure(dirFull);
    }
    if (second.fetched.fetches !== 0 || lacking(dir).length !== 0) throw new Error("the second run fetched too");
    if (full.fetched.fetches !== 0) throw new Error("the run in the full clone fetched");
    size = lines(git(dir, "ls-tree", "-r", "-l", "HEAD")).reduce(
      (sum, line) => sum + (Number(line.split(/\s+/)[3]) || 0),
      0,
    );
    sets.push({ first, second, full });
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirFull, { recursive: true, force: true });
  }
  const name = repository.replace(/\/+$/, "").split("/").slice(-2).join("/");
  const row = [name, count(files), count(directories), count(lacked), megabytes(cloned)];
  if (refused !== null) {
    const { fetched, whole } = refused;
    console.log(`| ${[...row, `refused after ${whole.toFixed(1)} s, ${fetched.fetches} fetches`].join(" | ")} |`);
    console.log(refused.refused);
  } else {
    const of = (which, read) => sets.flatMap((set) => read(set[which]));
    row.splice(4, 0, megabytes(size));
    row.push(`${megabytes(Math.max(...of("first", ({ fetched }) => [fetched.bytes])))}`);
    row.push(shown(of("first", ({ fetched }) => [fetched.seconds])));
    row.push(shown(of("first", ({ start }) => [start])), shown(of("second", ({ start }) => [start])));
    row.push(shown(of("full", ({ start }) => [start])));
    row.push(shown(of("first", ({ rounds }) => rounds)), shown(of("second", ({ rounds }) => rounds)));
    row.push(shown(of("full", ({ rounds }) => rounds)));
    console.log(`| ${row.join(" | ")} |`);
    for (const [at, { first, second, full }] of sets.entries()) {
      const runs = { "as cloned": first, "nothing to fetch": second, "full clone": full };
      for (const [which, run] of Object.entries(runs)) {
        const rounds = run.rounds.map((seconds) => seconds.toFixed(1)).join(" and ");
        const { fetches: number, seconds, longest } = run.fetched;
        const took = number === 0 ? "" : ` in ${seconds.toFixed(1)} s, the longest ${longest.toFixed(1)} s`;
        console.log(
          `set ${at + 1}, ${which}: fetches ${number}${took}, start ${run.start.toFixed(1)} s, rounds ${rounds} s, whole run ${run.whole.toFixed(1)} s`,
        );
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
