import { randomBytes } from "node:crypto";

// A run id is `YYYYMMDDTHHMMSSmmmZ-<6 hex>`: the UTC start time to the millisecond, then a random suffix. Ids sort in
// start order, so the latest run is the largest id. Every id is checked before a path is built from it.

const LENGTH = 26;
const DASH = 19;

/** A new run id for a run starting at `now`. */
export function newRunId(now: Date = new Date()): string {
  // 2026-12-11T10:35:00.123Z -> 20261211T103500123Z
  const stamp = now.toISOString().replaceAll("-", "").replaceAll(":", "").replaceAll(".", "");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/** True when `value` has the exact shape of a run id. Checked by character code, so no id can name another path. */
export function isRunId(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== LENGTH) return false;
  for (let index = 0; index < LENGTH; index++) {
    const code = value.charCodeAt(index);
    if (!charFits(index, code)) return false;
  }
  return true;
}

function charFits(index: number, code: number): boolean {
  if (index === 8) return code === 0x54; // T
  if (index === DASH - 1) return code === 0x5a; // Z
  if (index === DASH) return code === 0x2d; // -
  if (index > DASH) return isDigit(code) || (code >= 0x61 && code <= 0x66); // a-f
  return isDigit(code);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}
