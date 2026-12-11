#!/usr/bin/env node
// Plays a headless coding agent from a scenario file, so driver tests run the real driver without a model.
// Usage: node stub-agent.mjs <scenario.json>. It runs in its working directory, which the driver sets to the run's
// work tree. Scenario format (see CONTRIBUTING.md, Tests):
//   { "steps": [{ "write": "<relative path>", "content": "<text>" }, { "print": "<text>" }], "exit": <code> }
// Steps run in order. "exit" defaults to 0. An unknown step or a bad scenario exits 2.
// It sets process.exitCode and returns rather than calling process.exit, so its output is flushed before it ends.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const EXIT_BAD_SCENARIO = 2;

/** Plays the scenario at `scenarioPath` and returns the exit code. */
function play(scenarioPath) {
  if (scenarioPath === undefined) return bad("usage: stub-agent.mjs <scenario.json>");
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  for (const step of scenario.steps ?? []) {
    if (typeof step.write === "string" && typeof step.content === "string") {
      const target = resolve(step.write);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, step.content);
    } else if (typeof step.print === "string") {
      process.stdout.write(step.print);
    } else {
      return bad(`unknown step ${JSON.stringify(step)}`);
    }
  }
  // Only a missing "exit" means 0. A null, which JSON writes for NaN and the infinities, is a bad exit code.
  const exit = scenario.exit === undefined ? 0 : scenario.exit;
  if (!Number.isInteger(exit) || exit < 0 || exit > 255) return bad(`bad exit code ${JSON.stringify(exit)}`);
  return exit;
}

function bad(message) {
  process.stderr.write(`stub-agent: ${message}\n`);
  return EXIT_BAD_SCENARIO;
}

process.exitCode = play(process.argv[2]);
