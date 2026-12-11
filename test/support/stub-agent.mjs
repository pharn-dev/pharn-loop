#!/usr/bin/env node
// Plays a headless coding agent from a scenario file, so driver tests run the real driver without a model.
// Usage: node stub-agent.mjs <scenario.json>. It runs in its working directory, which the driver sets to the run's
// work tree. Scenario format (see CONTRIBUTING.md, Tests):
//   { "steps": [{ "write": "<relative path>", "content": "<text>" }, { "print": "<text>" }], "exit": <code> }
// Steps run in order. "exit" defaults to 0. A bad scenario exits 2 before any step runs: a file that cannot be read or
// is not JSON, an unknown step, a write path outside the working directory or a bad exit code.
// It sets process.exitCode and returns rather than calling process.exit, so its output is flushed before it ends.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, normalize, resolve, sep } from "node:path";

const EXIT_BAD_SCENARIO = 2;

/** Plays the scenario at `scenarioPath` and returns the exit code. */
function play(scenarioPath) {
  if (scenarioPath === undefined) return bad("usage: stub-agent.mjs <scenario.json>");
  let scenario;
  try {
    scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  } catch (error) {
    return bad(`cannot read the scenario: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(scenario)) return bad("the scenario is not a JSON object");
  const steps = scenario.steps ?? [];
  if (!Array.isArray(steps)) return bad(`"steps" is not a list: ${JSON.stringify(steps)}`);
  // Every step is checked before the first one runs, so a bad scenario leaves the work tree as it was.
  for (const step of steps) {
    const problem = stepProblem(step);
    if (problem !== undefined) return bad(problem);
  }
  // Only a missing "exit" means 0. A null, which JSON writes for NaN and the infinities, is a bad exit code.
  const exit = scenario.exit === undefined ? 0 : scenario.exit;
  if (!Number.isInteger(exit) || exit < 0 || exit > 255) return bad(`bad exit code ${JSON.stringify(exit)}`);

  for (const step of steps) {
    if (typeof step.write === "string" && typeof step.content === "string") {
      const target = resolve(step.write);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, step.content);
    } else {
      process.stdout.write(step.print);
    }
  }
  return exit;
}

/** Returns why `step` cannot run, or undefined when it can. */
function stepProblem(step) {
  if (isObject(step) && typeof step.write === "string" && typeof step.content === "string") {
    const relative = normalize(step.write);
    // A parent-directory component, not a name that starts with two dots: `..config` stays inside the work tree.
    if (isAbsolute(relative) || relative === "." || relative === ".." || relative.startsWith(`..${sep}`)) {
      return `write path outside the working directory ${JSON.stringify(step.write)}`;
    }
    return undefined;
  }
  if (isObject(step) && typeof step.print === "string") return undefined;
  return `unknown step ${JSON.stringify(step)}`;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(message) {
  process.stderr.write(`stub-agent: ${message}\n`);
  return EXIT_BAD_SCENARIO;
}

process.exitCode = play(process.argv[2]);
