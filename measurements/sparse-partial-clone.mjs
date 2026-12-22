// What a run costs in a sparse partial clone of a large repository (CORE-1371): a run's worktree holds every file of the
// base (CORE-1342), so `run` fetches the contents of the files the sparse checkout leaves out, and each round after an
// agent turn checks the whole commit out again. Each measure is one whole run by the command line of dist/, of two agent
// turns, the first red and the second green, with a command as the agent, a gate command that does nothing else, and a
// pharn-guard that passes every check (test/support/fake-pharn-guard.mjs): what is timed is the driver and its git.
//
// Run `pnpm build`, then:
//   node measurements/sparse-partial-clone.mjs <repository> <work> [--scalar] [--times 2] [--sandbox-off]
//     <repository>    a URL, or the path of a local repository, which is cloned over file://
//     <work>          a directory that must not be there yet; it holds the clone, the worktrees and the home of the runs,
//                     and is removed
//     --scalar        clones with `scalar clone` and the history of one branch, instead of `git clone --depth=1
//                     --filter=blob:none --sparse`
//     --times <n>     how many pairs of runs: one in a clone as it was made, then one in the same clone, which then
//                     holds every file of the base and fetches nothing
//     --sandbox-off   commits "gateSandbox": false on the base first, for a repository with more directories than the
//                     gate's sandbox pins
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
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { main } from "../dist/cli.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    scalar: { type: "boolean", default: false },
    times: { type: "string", default: "2" },
    "sandbox-off": { type: "boolean", default: false },
  },
});
const [repository, workArg] = positionals;
const times = Number(values.times);
if (repository === undefined || workArg === undefined || !Number.isInteger(times) || times < 1) {
  throw new Error("usage: sparse-partial-clone.mjs <repository> <work> [--scalar] [--times <n>] [--sandbox-off]");
}
const work = resolve(workArg);
if (existsSync(work)) throw new Error(`${work} is there already`);

const FAKE_GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "support", "fake-pharn-guard.mjs");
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
const lines = (text) => text.split("\n").filter((line) => line !== "");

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
  // The report the gate command writes, which git must ignore: no commit is made for it.
  mkdirSync(join(made, ".git", "info"), { recursive: true });
  appendFileSync(join(made, ".git", "info", "exclude"), "\npharn-loop-measured.info\n");
  if (values["sandbox-off"]) {
    mkdirSync(join(made, ".pharn"), { recursive: true });
    writeFileSync(join(made, ".pharn", "loop.json"), '{ "gateSandbox": false }\n');
    git(made, "add", "--sparse", "--force", ".pharn/loop.json");
    git(made, "commit", "--quiet", "--no-verify", "--message", "gate sandbox off");
  }
}

/** What git's trace at `path` says of its fetches: how many there were, and the seconds they took. */
function fetches(path) {
  const starts = new Set();
  let seconds = 0;
  for (const line of lines(readFileSync(path, "utf8"))) {
    const event = JSON.parse(line);
    const key = `${event.sid} ${event.child_id}`;
    if (event.event === "child_start" && event.argv.includes("fetch")) starts.add(key);
    if (event.event === "child_exit" && starts.has(key)) seconds += event.t_rel;
  }
  return { fetches: starts.size, seconds };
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
  const kinds = steps.map(({ kind }) => kind).join(" ");
  if (state.stop?.stop !== "green" || kinds !== "entry check build gate fix gate check") {
    throw new Error(`the run stopped ${JSON.stringify(state.stop)} after the steps ${kinds}: ${said}`);
  }
  // A round is timed from the end of its agent turn to the step after its gate command: the turn's commit, the copy of
  // its objects, the removal, the checkout, the read-back, the gate command in its sandbox and the comparisons around it.
  const rounds = steps.flatMap(({ kind }, at) =>
    kind === "gate" ? [(steps[at + 1].start - steps[at - 1].end) / 1000] : [],
  );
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
  const pairs = [];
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
    const second = await measure(dir);
    // The first run left every file of the base in the clone, so the second has nothing to fetch.
    if (second.fetched.fetches !== 0 || lacking(dir).length !== 0) throw new Error("the second run fetched too");
    size = lines(git(dir, "ls-tree", "-r", "-l", "HEAD")).reduce(
      (sum, line) => sum + (Number(line.split(/\s+/)[3]) || 0),
      0,
    );
    pairs.push({ first, second });
    rmSync(dir, { recursive: true, force: true });
  }
  const name = repository.replace(/\/+$/, "").split("/").slice(-2).join("/");
  const row = [name, count(files), count(directories), count(lacked), megabytes(cloned)];
  if (refused !== null) {
    const { fetched, whole } = refused;
    console.log(`| ${[...row, `refused after ${whole.toFixed(1)} s, ${fetched.fetches} fetches`].join(" | ")} |`);
    console.log(refused.refused);
  } else {
    const of = (which, read) => pairs.flatMap((pair) => read(pair[which]));
    row.splice(4, 0, megabytes(size));
    row.push(`${megabytes(Math.max(...of("first", ({ fetched }) => [fetched.bytes])))}`);
    row.push(shown(of("first", ({ fetched }) => [fetched.seconds])));
    row.push(shown(of("first", ({ start }) => [start])), shown(of("second", ({ start }) => [start])));
    row.push(shown(of("first", ({ rounds }) => rounds)), shown(of("second", ({ rounds }) => rounds)));
    console.log(`| ${row.join(" | ")} |`);
    for (const [at, { first, second }] of pairs.entries()) {
      for (const [which, run] of Object.entries({ "as cloned": first, "nothing to fetch": second })) {
        const rounds = run.rounds.map((seconds) => seconds.toFixed(1)).join(" and ");
        const { fetches: number } = run.fetched;
        console.log(
          `pair ${at + 1}, ${which}: fetches ${number}, start ${run.start.toFixed(1)} s, rounds ${rounds} s, whole run ${run.whole.toFixed(1)} s`,
        );
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
