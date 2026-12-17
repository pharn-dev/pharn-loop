import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the stub agent script. Start it as `node <STUB_AGENT> <scenario.json>`. */
export const STUB_AGENT = fileURLToPath(new URL("./stub-agent.mjs", import.meta.url));

export type StubStep =
  | { write: string; content: string }
  /** A write to the path whose bytes `writeHex` gives in hex, which need not be UTF-8. */
  | { writeHex: string; content: string }
  | { print: string }
  | { hang: string }
  | { mark: string }
  | { await: string };

export interface Turn {
  steps: StubStep[];
  exit?: number;
}

export type Scenario = Turn | { turns: Turn[] };

/** Writes a scenario outside any fixture repository, so it never shows in the run's git status. */
export function writeScenario(scenario: Scenario): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-scenario-"));
  const path = join(dir, "scenario.json");
  writeFileSync(path, JSON.stringify(scenario));
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** How many times the stub agent has played the scenario at `path`: its number of sessions. */
export function turnsPlayed(path: string): number {
  try {
    return Number.parseInt(readFileSync(`${path}.turn`, "utf8"), 10);
  } catch {
    return 0;
  }
}

/** The shell command that starts the stub agent on the scenario at `path`, for `--agent-command`. */
export function stubAgentCommand(path: string): string {
  return [process.execPath, STUB_AGENT, path].map(shellQuote).join(" ");
}

/** Quotes `text` as one word for sh. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
