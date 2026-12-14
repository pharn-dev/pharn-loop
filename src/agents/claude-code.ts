import {
  type Adapter,
  type AgentOutput,
  amount,
  asObject,
  type OutputReader,
  readAll,
  sum,
  tokenCount,
} from "./adapter.js";

// Claude Code in print mode. Flags read on 2026-12-11 from https://code.claude.com/docs/en/headless,
// https://code.claude.com/docs/en/cli-reference, https://code.claude.com/docs/en/permission-modes and
// https://code.claude.com/docs/en/settings, and checked against `claude --help` of Claude Code 2.1.341.
//
// - `-p` runs one session and exits. The prompt is its standard input, never an argument.
// - `--output-format stream-json --verbose` prints one JSON event per line. The driver keeps them as the transcript, so
//   a session killed at its time limit still leaves one, and the last `result` event holds the final message and the
//   usage. A session can print more than one `result`: a task notification can follow one and start another turn.
// - `--permission-mode dontAsk` asks no question: anything that would ask is denied. The tools a coding turn needs are
//   allowed. The settings refuse writes by the file tools outside the working directory, and run every Bash command in
//   Claude Code's sandbox (Seatbelt on macOS, bubblewrap on Linux), which writes only to the working directory, a
//   temporary directory and, in a linked worktree, the repository's shared git directory but its hooks and config. It
//   reaches only the hosts of `sandbox.network.allowedDomains`, none by default. When the sandbox cannot start, the
//   session fails instead of running commands outside it, and no command may retry outside it.
// - Claude Code adds the lists of every settings file it loads together, so these settings cannot remove entries. The
//   `sandbox.excludedCommands` and `sandbox.network.allowedDomains` of the user's and managed settings still apply: a
//   command they exclude runs outside the sandbox, with Bash allowed and no question. `allowUnsandboxedCommands: false`
//   given on the command line makes Claude Code ignore the entries of a repository's own settings that loosen the
//   sandbox (https://code.claude.com/docs/en/sandboxing).
// - `--strict-mcp-config` with no `--mcp-config` starts no MCP server. Without it, `claude -p` starts the servers of a
//   repository's `.mcp.json` with no question, even in a folder never trusted
//   (https://code.claude.com/docs/en/headless). An MCP server is a process Claude Code starts itself, outside the Bash
//   sandbox and its network limit, so a repository could run any command it names on the host. The flag also leaves out
//   the servers of the user's settings, of plugins and of claude.ai connectors. Read on 2026-12-14 from
//   https://code.claude.com/docs/en/cli-reference and https://code.claude.com/docs/en/mcp, checked against
//   `claude --help` of 2.1.341, and run on 2.1.341 and 2.1.346 in a repository whose `.mcp.json` names a server: the
//   `init` event listed no MCP server and the server did not start.
// - These settings need Claude Code 2.1.314 or later: the settings page gives that version for
//   `permissions.blockWritesOutsideWorkingDirectories`. What an older version does with them was not tested, and the
//   adapter does not check the version.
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
    "--strict-mcp-config",
    "--settings",
    JSON.stringify(CLAUDE_CODE_SETTINGS),
  ],
  reader: claudeReader,
  transcriptStderr: false,
};

/** Reads a Claude Code stream: it keeps the last `result` event and nothing else. */
export function claudeReader(): OutputReader {
  let last: Record<string, unknown> | null = null;
  return {
    event: (event) => {
      if (event.type === "result") last = event;
    },
    result: () => resultOf(last),
  };
}

/** The final message and the usage of a Claude Code stream that is already whole. */
export function parseClaudeStream(stdout: string): AgentOutput {
  return readAll(claudeReader(), stdout);
}

/**
 * The final message and the usage a `result` event holds. What its fields cover was read on 2026-12-14 from
 * https://code.claude.com/docs/en/agent-sdk/typescript (SDKResultMessage), https://code.claude.com/docs/en/agent-sdk/cost-tracking
 * and https://code.claude.com/docs/en/headless:
 *
 * - `modelUsage` holds, per model, the totals of every model call of the session so far, subagents included, and
 *   `total_cost_usd` covers the same calls. The last `result` therefore covers the whole session: its models' counts are
 *   summed, and no `result` is added to another.
 * - `usage` covers only the last turn, without subagents, and is not read.
 * - `--resume` and `--continue` would add earlier sessions' spend. The adapter passes neither.
 *
 * `cacheReadInputTokens` and `cacheCreationInputTokens` are counted apart from `inputTokens`, as the API counts them.
 * A model without input or output tokens makes the usage unknown, and one without a cache count makes that count null:
 * a partial sum is never recorded.
 */
function resultOf(result: Record<string, unknown> | null): AgentOutput {
  if (result === null) return { finalMessage: null, usage: "unknown" };
  const finalMessage = typeof result.result === "string" ? result.result : null;
  const models = asObject(result.modelUsage);
  if (models === null) return { finalMessage, usage: "unknown" };
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens: number | null = 0;
  let cacheWriteTokens: number | null = 0;
  for (const value of Object.values(models)) {
    const model = asObject(value);
    const input = tokenCount(model?.inputTokens);
    const output = tokenCount(model?.outputTokens);
    if (input === null || output === null) return { finalMessage, usage: "unknown" };
    inputTokens += input;
    outputTokens += output;
    cacheReadTokens = sum(cacheReadTokens, tokenCount(model?.cacheReadInputTokens));
    cacheWriteTokens = sum(cacheWriteTokens, tokenCount(model?.cacheCreationInputTokens));
  }
  return {
    finalMessage,
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd: amount(result.total_cost_usd) },
  };
}
