import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the stub agent script. Start it as `node <STUB_AGENT> <scenario.json>`. */
export const STUB_AGENT = fileURLToPath(new URL("./stub-agent.mjs", import.meta.url));

export type StubStep = { write: string; content: string } | { print: string };

export interface Scenario {
  steps: StubStep[];
  exit?: number;
}

/** Writes a scenario outside any fixture repository, so it never shows in the run's git status. */
export function writeScenario(scenario: Scenario): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-scenario-"));
  const path = join(dir, "scenario.json");
  writeFileSync(path, JSON.stringify(scenario));
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
