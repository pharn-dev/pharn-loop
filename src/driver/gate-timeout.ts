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

/** The limit of the check that follows the gate commands, in milliseconds. It does not run at entry, so it is fixed. */
export const CHECK_TIMEOUT_MS = 600_000;

/** The limit of a gate command that took `entryMs` milliseconds on the base commit. */
export function gateTimeoutMs(entryMs: number): number {
  const scaled = Math.ceil(Math.max(0, entryMs) * GATE_TIMEOUT_FACTOR);
  return Math.min(MAX_AGENT_TIMEOUT_MS, Math.max(GATE_TIMEOUT_FLOOR_MS, scaled));
}
