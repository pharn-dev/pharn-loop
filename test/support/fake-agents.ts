import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "./stub-agent-scenario.js";

/** Absolute path of the script that plays `claude` and `codex`. */
export const FAKE_AGENT = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));

/** What a fake agent was given: the arguments, its standard input and its working directory. */
export interface FakeAgentCall {
  name: string;
  argv: string[];
  stdin: string;
  cwd: string;
}

/**
 * A directory with `claude` and `codex` executables that play the stub agent scenario at `scenario`, and the
 * environment `env` with that directory first on PATH. `calls()` reads what each start was given. With `rawMessage`,
 * the final message is what the stub printed, as it is: a test makes the agent reply with questions that way. `after` is
 * a shell command each turn runs once the stub has played it.
 */
export function fakeAgents(
  env: NodeJS.ProcessEnv,
  scenario: string,
  options: {
    noUsage?: boolean;
    rawMessage?: boolean;
    version?: string;
    versionExit?: number;
    after?: string | undefined;
  } = {},
): { env: NodeJS.ProcessEnv; calls: () => FakeAgentCall[]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-fake-agents-"));
  for (const name of ["claude", "codex"]) {
    const path = join(dir, name);
    const node = [process.execPath, FAKE_AGENT, name].map(shellQuote).join(" ");
    const turn =
      options.after === undefined
        ? `exec ${node} "$@"\n`
        : `${node} "$@" || exit\n[ "$1" = --version ] || { ${options.after}; } >&2\n`;
    writeFileSync(path, `#!/bin/sh\n${turn}`);
    chmodSync(path, 0o755);
  }
  const record = join(dir, "calls.jsonl");
  return {
    env: {
      ...env,
      PATH: `${dir}:${env.PATH ?? process.env.PATH ?? ""}`,
      FAKE_AGENT_SCENARIO: scenario,
      FAKE_AGENT_RECORD: record,
      ...(options.noUsage === true && { FAKE_AGENT_NO_USAGE: "1" }),
      ...(options.rawMessage === true && { FAKE_AGENT_RAW_MESSAGE: "1" }),
      ...(options.version !== undefined && { FAKE_AGENT_VERSION: options.version }),
      ...(options.versionExit !== undefined && { FAKE_AGENT_VERSION_EXIT: String(options.versionExit) }),
    },
    calls: () =>
      existsSync(record)
        ? readFileSync(record, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line) as FakeAgentCall)
        : [],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
