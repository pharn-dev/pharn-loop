#!/usr/bin/env node
// Plays a headless coding agent from a scenario file, so driver tests run the real driver without a model.
// Usage: node stub-agent.mjs <scenario.json>. It runs in its working directory, which the driver sets to the run's
// work tree. Scenario format (see CONTRIBUTING.md, Tests):
//   { "steps": [{ "write": "<relative path>", "content": "<text>" }, { "print": "<text>" }], "exit": <code> }
// Steps run in order. "exit" defaults to 0. An unknown step or a bad scenario exits 2.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function fail(message) {
  process.stderr.write(`stub-agent: ${message}\n`);
  process.exit(2);
}

const [scenarioPath] = process.argv.slice(2);
if (scenarioPath === undefined) fail("usage: stub-agent.mjs <scenario.json>");

const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
for (const step of scenario.steps ?? []) {
  if (typeof step.write === "string" && typeof step.content === "string") {
    const target = resolve(step.write);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, step.content);
  } else if (typeof step.print === "string") {
    process.stdout.write(step.print);
  } else {
    fail(`unknown step ${JSON.stringify(step)}`);
  }
}
const exit = scenario.exit ?? 0;
if (!Number.isInteger(exit) || exit < 0 || exit > 255) fail(`bad exit code ${JSON.stringify(exit)}`);
process.exitCode = exit;
