// The two closed lists of the driver: how a run can stop, and why. A task that adds a stop or a cause adds it here, and
// the state validator refuses any value that is not in them.

/** Every way a run can end. */
export const STOPS = ["green", "cap", "terminal", "needs-person", "blocked-at-entry"] as const;
export type Stop = (typeof STOPS)[number];

/**
 * Every cause a stop can carry, each with the one stop it belongs to. Only causes the driver can produce are listed.
 */
export const CAUSES = {
  "gate-passed": "green",
  "iteration-cap": "cap",
  "base-red": "blocked-at-entry",
  "base-unmeasured": "blocked-at-entry",
  "coverage-missing": "blocked-at-entry",
  "setup-failed": "blocked-at-entry",
  "gate-changed-at-entry": "blocked-at-entry",
  "gate-changed-files-at-entry": "blocked-at-entry",
  "agent-unsupported": "blocked-at-entry",
  "no-test-command": "blocked-at-entry",
  "agent-failed": "terminal",
  "agent-timeout": "terminal",
  "gate-error": "terminal",
  "check-error": "terminal",
  "git-error": "terminal",
  "report-error": "terminal",
  "interrupted-agent-turn": "terminal",
  "review-requested": "needs-person",
  "split-requested": "needs-person",
  "gate-command-changed": "needs-person",
  "gate-changed-files": "needs-person",
  "task-unclear": "needs-person",
  "non-test-change": "needs-person",
  "tests-do-not-detect-change": "needs-person",
  "tests-not-red": "needs-person",
} as const satisfies Record<string, Stop>;
export type Cause = keyof typeof CAUSES;

/** The stop of a run: what ended it, why, and at which step. */
export interface StopReason {
  stop: Stop;
  cause: Cause;
  step: string;
  /** In one line, why the driver could not do or read something, as the port said it: shown, never read. Left out for none. */
  why?: string;
}

const STOP_SET: ReadonlySet<string> = new Set(STOPS);

export function isStop(value: unknown): value is Stop {
  return typeof value === "string" && STOP_SET.has(value);
}

export function isCause(value: unknown): value is Cause {
  return typeof value === "string" && Object.hasOwn(CAUSES, value);
}

/** The stop reason for `cause`, with its stop taken from `CAUSES`. */
export function stopReason(cause: Cause, step: string, why?: string): StopReason {
  return { stop: CAUSES[cause], cause, step, ...(why === undefined ? {} : { why }) };
}
