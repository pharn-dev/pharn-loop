// Plays pharn-guard for driver tests, so a run's check needs no coverage report. Started as
// `node fake-pharn-guard.mjs [<scenario.json>] <pharn-guard arguments>`. Without a scenario it is a green pharn-guard at
// the pinned version that records nothing. A scenario is
//   { "version": "0.15.0", "exits": [1, 0], "reports": [{...}], "calls": "/abs/calls.jsonl", "hang": false }
// `--version` prints `version` (default the pin). Every other call appends {args, cwd} as one JSON line to `calls`,
// prints a JSON report, the next of `reports` (the last one repeats) or one that says nothing, and exits with the next of
// `exits` (the last one repeats); `hang` sleeps instead of exiting.
// It sets process.exitCode rather than calling process.exit, so its output is flushed before it ends: on macOS a write
// to a pipe is asynchronous.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const PIN = "0.15.0";
const argv = process.argv.slice(2);
const scenarioPath = argv[0]?.endsWith(".json") ? argv.shift() : undefined;
const scenario = scenarioPath === undefined ? {} : JSON.parse(readFileSync(scenarioPath, "utf8"));

/** Plays one call and returns its exit code, or undefined when it hangs. */
function play() {
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(`${scenario.version ?? PIN}\n`);
    return 0;
  }
  let call = 0;
  if (scenario.calls !== undefined) {
    if (existsSync(scenario.calls)) call = readFileSync(scenario.calls, "utf8").split("\n").filter(Boolean).length;
    appendFileSync(scenario.calls, `${JSON.stringify({ args: argv, cwd: process.cwd() })}\n`);
  }
  if (scenario.hang === true) {
    setInterval(() => {}, 1_000);
    return undefined;
  }
  const exits = scenario.exits ?? [0];
  const reports = scenario.reports ?? [{}];
  const report = reports[Math.min(call, reports.length - 1)];
  // As the real one: pharn-guard 0.15.0 still writes `tool.name` "pharn-gate" in its report.
  const tool = { name: "pharn-gate", version: PIN };
  process.stdout.write(`${JSON.stringify({ ...report, tool, fake: true, call: call + 1 })}\n`);
  return exits[Math.min(call, exits.length - 1)];
}

process.exitCode = play();
