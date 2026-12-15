import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the fake pharn-guard script. */
export const FAKE_PHARN_GUARD = fileURLToPath(new URL("./fake-pharn-guard.mjs", import.meta.url));

/** A pharn-guard at the pinned version that passes every check and records nothing. */
export const GREEN_PHARN_GUARD: readonly [string, ...string[]] = [process.execPath, FAKE_PHARN_GUARD];

export interface FakePharnGuardScenario {
  /** What `--version` prints; the pin when absent. */
  version?: string;
  /** The exit code of each check, in order; the last one repeats. */
  exits?: number[];
  /** What each check's JSON report holds besides the tool's name, in order; the last one repeats. Nothing when absent. */
  reports?: Record<string, unknown>[];
  /** Sleeps instead of exiting. */
  hang?: boolean;
}

export interface FakePharnGuard {
  /** The program and arguments that start it, for `Context.pharnGuard` or `createCheckPort`. */
  argv: readonly [string, ...string[]];
  /** The checks it ran, in order: their arguments and working directory. */
  calls: () => { args: string[]; cwd: string }[];
  cleanup: () => void;
}

/** A fake pharn-guard playing `scenario`, its files outside any fixture repository. */
export function fakePharnGuard(scenario: FakePharnGuardScenario = {}): FakePharnGuard {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-fake-pharn-guard-"));
  const calls = join(dir, "calls.jsonl");
  const path = join(dir, "scenario.json");
  writeFileSync(path, JSON.stringify({ ...scenario, calls }));
  return {
    argv: [process.execPath, FAKE_PHARN_GUARD, path],
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as { args: string[]; cwd: string })
        : [],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
