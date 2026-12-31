import { MAX_AGENT_TIMEOUT_MS } from "./state.js";

// The time limit of a gate command, taken from how long it took on the base commit at entry. A fixed limit of 540 s
// stopped 17 of 36 measured pharn-oss runs on a test suite that needed about that long (pharn-oss
// `.dev/measurements/loop-baseline-2026-11-11.md:17-18`): a limit taken from the project's own duration does not have
// that failure. The factor leaves room for a machine busy with other runs and for the tests a run adds; the floor keeps
// a short command from being killed by a slow start: a command that took 20 s at entry gets 120 s. Both values were
// chosen, not measured (docs/LIMITS.md).

/** How many times its entry duration a gate command may take. */
export const GATE_TIMEOUT_FACTOR = 4;

/** The shortest limit of a gate command, in milliseconds. */
export const GATE_TIMEOUT_FLOOR_MS = 120_000;

/** The limit of the check, at entry and after each green round, in milliseconds. It is fixed: nothing measures it. */
export const CHECK_TIMEOUT_MS = 600_000;

/**
 * The limit of a gate command that took `entryMs` milliseconds on the base commit, and at least `floorMs`: the run's
 * `--gate-floor`, which can only lengthen a limit, for a command whose base duration is no guide (a cache hit there).
 */
export function gateTimeoutMs(entryMs: number, floorMs: number = GATE_TIMEOUT_FLOOR_MS): number {
  const scaled = Math.ceil(Math.max(0, entryMs) * GATE_TIMEOUT_FACTOR);
  return Math.min(MAX_AGENT_TIMEOUT_MS, Math.max(GATE_TIMEOUT_FLOOR_MS, floorMs, scaled));
}

/**
 * The limits of the swap check, from `baseMs`, the test command's limit measured at entry: the base run of the changed
 * tests gets that limit, as the test command does after entry, and the step that runs the swap check gets it and the
 * check's own limit on top, for the base tree the check makes, links and removes. The swap check thus stays inside the
 * limits the entry round measured.
 */
export function swapTimeoutsMs(baseMs: number): { base: number; step: number } {
  return { base: baseMs, step: Math.min(MAX_AGENT_TIMEOUT_MS, baseMs + CHECK_TIMEOUT_MS) };
}
