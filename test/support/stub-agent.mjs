#!/usr/bin/env node
// Plays a headless coding agent from a scenario file, so driver tests run the real driver without a model.
// Usage: node stub-agent.mjs <scenario.json>. It runs in its working directory, which the driver sets to the run's
// work tree. Scenario format (see CONTRIBUTING.md, Tests):
//   { "steps": [<step>, ...], "exit": <code> }
//   { "turns": [{ "steps": [<step>, ...], "exit": <code> }, ...] }
// A step is { "write": "<relative path>", "content": "<text>" }, { "writeHex": "<relative path's bytes, in hex>",
// "content": "<text>" }, { "print": "<text>" }, { "hang": "<absolute marker path>" }, { "mark": "<absolute marker path>" }
// or { "await": "<absolute marker path>" }. "writeHex" writes to a path that need not be UTF-8, such as one a Linux file
// system takes and macOS refuses.
// Steps run in order. "exit" defaults to 0. With "turns", the n-th start plays
// the n-th turn, and the last turn repeats after the list ends. Every start that plays is counted in
// <scenario.json>.turn, next to the scenario. A "hang" step writes the marker, holding the stub's process id, and then
// waits until the stub is killed; no later step runs. A "mark" step writes its marker, holding the stub's process id,
// and goes on. An "await" step waits until its marker exists, at most AWAIT_MS, and exits 3 when it does not appear.
// Two stubs that each mark and then await the other's marker are running at the same time once both go on.
// A bad scenario exits 2 before any step runs and is not counted: a file that cannot be read or is not JSON, an
// unknown step, a write path outside the working directory (or, for "writeHex", not hex or holding a NUL), a marker
// path that is not absolute or a bad exit code.
// It sets process.exitCode and returns rather than calling process.exit, so its output is flushed before it ends.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, normalize, resolve, sep } from "node:path";

const EXIT_BAD_SCENARIO = 2;
const EXIT_AWAIT_TIMEOUT = 3;
const AWAIT_MS = 30_000;
const KEYS = ["write", "writeHex", "print", "hang", "mark", "await"];
const HANG = Symbol("hang");

/** Plays the scenario at `scenarioPath` and returns the exit code, or HANG. */
function play(scenarioPath) {
  if (scenarioPath === undefined) return bad("usage: stub-agent.mjs <scenario.json>");
  let scenario;
  try {
    scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
  } catch (error) {
    return bad(`cannot read the scenario: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(scenario)) return bad("the scenario is not a JSON object");
  let turns = [scenario];
  if (scenario.turns !== undefined) {
    if (scenario.steps !== undefined || scenario.exit !== undefined) {
      return bad('a scenario has "turns", or "steps" and "exit", not both');
    }
    if (!Array.isArray(scenario.turns) || scenario.turns.length === 0) {
      return bad(`"turns" is not a non-empty list: ${JSON.stringify(scenario.turns)}`);
    }
    turns = scenario.turns;
  }
  // Every turn is checked before anything runs, so a bad scenario leaves the work tree as it was.
  for (const turn of turns) {
    const problem = turnProblem(turn);
    if (problem !== undefined) return bad(problem);
  }

  const counter = `${scenarioPath}.turn`;
  const played = readCount(counter);
  writeFileSync(counter, `${played + 1}\n`);
  const turn = turns[Math.min(played, turns.length - 1)];

  for (const step of turn.steps ?? []) {
    if (typeof step.write === "string") {
      const target = resolve(step.write);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, step.content);
    } else if (typeof step.writeHex === "string") {
      const target = Buffer.from(step.writeHex, "hex");
      const slash = target.lastIndexOf("/");
      if (slash > 0) mkdirSync(target.subarray(0, slash), { recursive: true });
      writeFileSync(target, step.content);
    } else if (typeof step.hang === "string") {
      writeFileSync(step.hang, `${process.pid}\n`);
      return HANG;
    } else if (typeof step.mark === "string") {
      writeFileSync(step.mark, `${process.pid}\n`);
    } else if (typeof step.await === "string") {
      if (!awaitFile(step.await)) {
        process.stderr.write(`stub-agent: ${step.await} did not appear within ${AWAIT_MS} ms\n`);
        return EXIT_AWAIT_TIMEOUT;
      }
    } else {
      process.stdout.write(step.print);
    }
  }
  // Only a missing "exit" means 0.
  return turn.exit === undefined ? 0 : turn.exit;
}

/** Returns why `turn` cannot be played, or undefined when it can. */
function turnProblem(turn) {
  if (!isObject(turn)) return `a turn is not a JSON object: ${JSON.stringify(turn)}`;
  const steps = turn.steps ?? [];
  if (!Array.isArray(steps)) return `"steps" is not a list: ${JSON.stringify(steps)}`;
  for (const step of steps) {
    const problem = stepProblem(step);
    if (problem !== undefined) return problem;
  }
  // A null, which JSON writes for NaN and the infinities, is a bad exit code.
  const exit = turn.exit === undefined ? 0 : turn.exit;
  if (!Number.isInteger(exit) || exit < 0 || exit > 255) return `bad exit code ${JSON.stringify(exit)}`;
  return undefined;
}

/** Returns why `step` cannot run, or undefined when it can. */
function stepProblem(step) {
  // A step is one action: validation and play pick it the same way only when there is one to pick.
  if (isObject(step) && KEYS.filter((key) => key in step).length > 1) {
    return `a step has more than one of ${KEYS.map((key) => JSON.stringify(key)).join(", ")}: ${JSON.stringify(step)}`;
  }
  if (isObject(step) && typeof step.write === "string" && typeof step.content === "string") {
    const relative = normalize(step.write);
    // A parent-directory component, not a name that starts with two dots: `..config` stays inside the work tree.
    if (isAbsolute(relative) || relative === "." || relative === ".." || relative.startsWith(`..${sep}`)) {
      return `write path outside the working directory ${JSON.stringify(step.write)}`;
    }
    return undefined;
  }
  if (isObject(step) && typeof step.writeHex === "string" && typeof step.content === "string") {
    if (!/^(?:[0-9a-f]{2})+$/i.test(step.writeHex)) return `writeHex path not in hex ${JSON.stringify(step.writeHex)}`;
    // Each byte as one character, so a `/` or a `.` of the path is one of the string's.
    const relative = normalize(Buffer.from(step.writeHex, "hex").toString("latin1"));
    if (
      relative.includes("\0") ||
      isAbsolute(relative) ||
      relative === "." ||
      relative === ".." ||
      relative.startsWith("../")
    ) {
      return `writeHex path outside the working directory, or holding a NUL ${JSON.stringify(step.writeHex)}`;
    }
    return undefined;
  }
  if (isObject(step) && typeof step.print === "string") return undefined;
  if (isObject(step) && typeof step.hang === "string") {
    // The marker goes outside the work tree, so it never shows in the run's git status.
    return isAbsolute(step.hang) ? undefined : `hang marker path is not absolute ${JSON.stringify(step.hang)}`;
  }
  for (const key of ["mark", "await"]) {
    if (isObject(step) && typeof step[key] === "string") {
      return isAbsolute(step[key]) ? undefined : `${key} marker path is not absolute ${JSON.stringify(step[key])}`;
    }
  }
  return `unknown step ${JSON.stringify(step)}`;
}

/** Waits until `path` exists, for at most AWAIT_MS. True when it appeared. Sleeps without a timer, so play stays sync. */
function awaitFile(path) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + AWAIT_MS;
  while (!existsSync(path)) {
    if (Date.now() > deadline) return false;
    Atomics.wait(pause, 0, 0, 10);
  }
  return true;
}

/** The number in the turn counter file, 0 when there is none yet. */
function readCount(path) {
  try {
    return Number.parseInt(readFileSync(path, "utf8"), 10) || 0;
  } catch {
    return 0;
  }
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(message) {
  process.stderr.write(`stub-agent: ${message}\n`);
  return EXIT_BAD_SCENARIO;
}

const result = play(process.argv[2]);
// A hanging stub keeps the event loop busy until it is killed.
if (result === HANG) setInterval(() => {}, 1 << 30);
else process.exitCode = result;
