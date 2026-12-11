import type { Usage } from "../driver/state.js";
import { type Adapter, amount, asObject, jsonLines, tokenCount } from "./adapter.js";

// Claude Code in print mode. Flags read on 2026-12-11 from https://code.claude.com/docs/en/headless,
// https://code.claude.com/docs/en/cli-reference, https://code.claude.com/docs/en/permission-modes and
// https://code.claude.com/docs/en/settings, and checked against `claude --help` of Claude Code 2.1.341.
//
// - `-p` runs one session and exits. The prompt is its standard input, never an argument.
// - `--output-format stream-json --verbose` prints one JSON event per line. The driver keeps them as the transcript, so
//   a session killed at its time limit still leaves one, and the last `result` event holds the final message and the
//   usage.
// - `--permission-mode dontAsk` asks no question: anything that would ask is denied. The tools a coding turn needs are
//   allowed. The settings refuse writes by the file tools outside the working directory, and run every Bash command in
//   Claude Code's sandbox (Seatbelt on macOS, bubblewrap on Linux), which writes only to the working directory and a
//   temporary directory and reaches no network. When the sandbox cannot start, the session fails instead of running
//   commands outside it, and no command may retry outside it.
export const CLAUDE_CODE_SETTINGS = {
  permissions: { blockWritesOutsideWorkingDirectories: true },
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true },
} as const;

export const CLAUDE_CODE_TOOLS = "Read,Edit,Write,Glob,Grep,Bash";

export const claudeCode: Adapter = {
  argv: () => [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    CLAUDE_CODE_TOOLS,
    "--settings",
    JSON.stringify(CLAUDE_CODE_SETTINGS),
  ],
  parse: parseClaudeStream,
  transcriptStderr: false,
};

/**
 * The final message and the usage of a Claude Code stream: from its last `result` event. `input_tokens` counts the input
 * that was not read from the cache; `cache_read_input_tokens` and `cache_creation_input_tokens` count the rest.
 */
export function parseClaudeStream(stdout: string): { finalMessage: string | null; usage: Usage } {
  const result = jsonLines(stdout)
    .filter((event) => event.type === "result")
    .at(-1);
  if (result === undefined) return { finalMessage: null, usage: "unknown" };
  const finalMessage = typeof result.result === "string" ? result.result : null;
  const usage = asObject(result.usage);
  const inputTokens = tokenCount(usage?.input_tokens);
  const outputTokens = tokenCount(usage?.output_tokens);
  if (usage === null || inputTokens === null || outputTokens === null) return { finalMessage, usage: "unknown" };
  return {
    finalMessage,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
      cacheWriteTokens: tokenCount(usage.cache_creation_input_tokens),
      costUsd: amount(result.total_cost_usd),
    },
  };
}
