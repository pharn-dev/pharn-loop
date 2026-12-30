// Plays pharn-guard for driver tests, so a run's check needs no coverage report. Started as
// `node fake-pharn-guard.mjs [<scenario.json>] <pharn-guard arguments>`. Without a scenario it is a green pharn-guard at
// the pinned version that records nothing. A scenario is
//   { "version": "0.17.0", "exits": [1, 0], "reports": [{...}], "calls": "/abs/calls.jsonl", "hang": false,
//     "swap": { "report": {...} | "text", "exit": 0, "hang": false, "tree": false, "run": false } }
// `--version` prints `version` (default the pin). Every other call appends {args, cwd, env} as one JSON line to `calls`,
// with the RUNNER_TEMP, PATH and GIT_DIR it was started with. A check prints a JSON report, the next of `reports` (the last one
// repeats) or one that says nothing, and exits with the next of `exits` (the last one repeats); `hang` sleeps instead of
// exiting. Only checks count for `reports` and `exits`.
// The swap check, `test ... --swap-report <path> ...`, plays `swap` instead: it writes `report` to that path, as JSON or,
// when it is a string, as that text; without one, a report that the run changed no test, against the base the call names.
// `report: null` writes none. It exits with `exit` (default 0). `tree` first makes a worktree of HEAD under RUNNER_TEMP, as
// pharn-guard makes its base tree there, and `hang` then sleeps, so that a test can kill it and look for what it left.
// `run`, with `tree`, runs the command after `--` in that tree, with PYTHONPATH added to the environment, as pharn-guard
// does for pytest.
// It sets process.exitCode rather than calling process.exit, so its output is flushed before it ends: on macOS a write
// to a pipe is asynchronous.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PIN = "0.17.0";
const argv = process.argv.slice(2);
const scenarioPath = argv[0]?.endsWith(".json") ? argv.shift() : undefined;
const scenario = scenarioPath === undefined ? {} : JSON.parse(readFileSync(scenarioPath, "utf8"));

/** The value after `flag` in the arguments, or undefined. */
function flagValue(flag) {
  const at = argv.indexOf(flag);
  return at === -1 ? undefined : argv[at + 1];
}

/** Plays the swap check and returns its exit code, or undefined when it hangs. */
function playSwap() {
  const swap = scenario.swap ?? {};
  if (swap.tree === true) {
    const parent = join(process.env.RUNNER_TEMP ?? "/nonexistent", "pharn-guard-swap-fake");
    mkdirSync(parent, { recursive: true });
    execFileSync("git", ["worktree", "add", "--detach", "--quiet", join(parent, "base"), "HEAD"], { stdio: "ignore" });
    if (swap.run === true) {
      const [program, ...args] = argv.slice(argv.indexOf("--") + 1);
      spawnSync(program, args, {
        cwd: join(parent, "base"),
        env: { ...process.env, PYTHONPATH: "/added" },
        stdio: "inherit",
      });
    }
  }
  if (swap.hang === true) {
    setInterval(() => {}, 1_000);
    return undefined;
  }
  const path = flagValue("--swap-report");
  const report =
    swap.report === undefined
      ? {
          result: "not-applicable",
          mode: "base-only",
          base: flagValue("--swap-base"),
          reason: "no-changed-test",
          lockfileChanged: false,
          cases: [],
          truncated: false,
        }
      : swap.report;
  if (path !== undefined && report !== null) {
    writeFileSync(path, typeof report === "string" ? report : `${JSON.stringify(report)}\n`);
  }
  return swap.exit ?? 0;
}

/** Plays one call and returns its exit code, or undefined when it hangs. */
function play() {
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(`${scenario.version ?? PIN}\n`);
    return 0;
  }
  let call = 0;
  if (scenario.calls !== undefined) {
    if (existsSync(scenario.calls)) {
      call = readFileSync(scenario.calls, "utf8")
        .split("\n")
        .filter(Boolean)
        .filter((line) => JSON.parse(line).args[0] !== "test").length;
    }
    const { RUNNER_TEMP = null, PATH = null, GIT_DIR = null } = process.env;
    const env = { RUNNER_TEMP, PATH, GIT_DIR };
    appendFileSync(scenario.calls, `${JSON.stringify({ args: argv, cwd: process.cwd(), env })}\n`);
  }
  if (argv[0] === "test") return playSwap();
  if (scenario.hang === true) {
    setInterval(() => {}, 1_000);
    return undefined;
  }
  const exits = scenario.exits ?? [0];
  const reports = scenario.reports ?? [{}];
  const report = reports[Math.min(call, reports.length - 1)];
  // As the real one: pharn-guard 0.17.0 writes `tool.name` "pharn-guard" in its report.
  const tool = { name: "pharn-guard", version: PIN };
  process.stdout.write(`${JSON.stringify({ ...report, tool, fake: true, call: call + 1 })}\n`);
  return exits[Math.min(call, exits.length - 1)];
}

process.exitCode = play();
