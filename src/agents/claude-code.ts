import { readFileSync } from "node:fs";
import { EXACT } from "../init/semver.js";
import {
  type Adapter,
  type AgentOutput,
  amount,
  asObject,
  jsonObject,
  type OutputReader,
  readAll,
  sum,
  tokenCount,
  type VersionRequirement,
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
//   `claude --help` of 2.1.341, and measured on 2.1.341 and 2.1.346 (measurements/claude-code-mcp.md).
// - Where an organization deploys a `managed-mcp.json` that Claude Code can read and parse, Claude Code exits at
//   startup when given `--strict-mcp-config`, and the file alone decides: the servers of `.mcp.json`, of
//   `~/.claude.json` and of plugins do not start, those the file names do (https://code.claude.com/docs/en/managed-mcp,
//   read on 2026-12-14; measured on Linux with 2.1.341 in measurements/claude-code-mcp.md). There the adapter leaves
//   the flag out. It counts the file as deployed only when it reads as a JSON object whose `mcpServers` is an object,
//   so that Claude Code deploys it too: a file Claude Code would not take keeps the flag, and the session fails at
//   startup instead of starting a repository's servers.
// - `disableAllHooks` runs no hook of the repository, of the user or of a plugin. Without it, `claude -p` runs the hooks
//   of a repository's `.claude/settings.json`, even in a folder never trusted, and a command hook runs outside the Bash
//   sandbox with the user's full access. A turn cannot write that file, but it can edit a script of the repository that
//   a hook runs: the edited script then ran in the same turn or at the start of the next one, before the gate. Given on
//   the command line it wins over the repository's settings, which cannot set it back to `false`. Only managed settings
//   rank higher: the hooks an organization sets there, and those of plugins it force-enables there, still run, and a
//   `false` there would turn every hook back on (read in the documentation, not measured). CLAUDE.md and skills still
//   load, which `--setting-sources user` and `--bare` would leave out. It also stops a custom status line and file
//   suggestion. Read on 2026-12-20 from https://code.claude.com/docs/en/hooks,
//   https://code.claude.com/docs/en/permissions and https://code.claude.com/docs/en/settings-reference, and measured
//   on macOS and Linux (measurements/claude-code-hooks.md).
// - It does not stop the other commands a repository's settings can name: credential helpers such as `apiKeyHelper`, and
//   what the variables of its `env` block make a program run. No narrow setting does: the command line wins over the
//   user's settings too, so an empty `apiKeyHelper` there would turn off the user's own (docs/LIMITS.md, CORE-1351).
// - `--model` names the model of the session when the run asks for one: an alias or a full model name. It overrides the
//   `model` setting and ANTHROPIC_MODEL; a model that an `availableModels` list in managed settings leaves out is
//   replaced at startup, with a warning, and the session runs on the default model. Read on
//   2026-12-15 from https://code.claude.com/docs/en/cli-reference and https://code.claude.com/docs/en/model-config, and
//   checked against `claude --help` of 2.1.346. Without a model the flag is left out and Claude Code picks its own.
// - These settings need Claude Code `CLAUDE_CODE_MIN_VERSION` or later. The settings page
//   (https://code.claude.com/docs/en/settings, read on 2026-12-15) gives that version in its "Exceptions to managed
//   settings precedence" table, on the row for `permissions.blockWritesOutsideWorkingDirectories`: "Requires Claude
//   Code v2.1.314 or later". It gives no version for the sandbox keys. An older version may ignore the write limit and
//   say nothing, so the adapter reads `claude --version` and refuses one: at a run's entry the run stops
//   blocked-at-entry (agent-unsupported) before any step, and a resume or an answer is refused, changing nothing.
//   measurements/claude-code-write-limit.md measured it on macOS: with these settings, 2.1.312 (the last version
//   published before 2.1.314) let the Write tool create a file outside the working directory, and 2.1.314 and 2.1.346
//   refused it. `--version` "Output the version number" (https://code.claude.com/docs/en/cli-reference, read on
//   2026-12-15); the page does not say in what form, and 2.1.346 prints `2.1.346 (Claude Code)`, so the adapter takes
//   the first of its lines that starts with a version. `claude update` "Update to latest version", on the same page.
export const CLAUDE_CODE_SETTINGS = {
  disableAllHooks: true,
  permissions: { blockWritesOutsideWorkingDirectories: true },
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true },
} as const;

export const CLAUDE_CODE_TOOLS = "Read,Edit,Write,Glob,Grep,Bash";

/** The oldest Claude Code the adapter starts: the oldest one whose settings honour the write limit. */
export const CLAUDE_CODE_MIN_VERSION = "2.1.314";

/**
 * The exact version a line `claude --version` printed gives: the version alone, or followed by a part in brackets, such
 * as ` (Claude Code)` in 2.1.346. Whatever follows the bracket is not read, so a changed suffix still gives the version.
 * A line where prose follows the version, such as a notice that a newer one is out, gives none: a newer number in it
 * must not stand for the version installed.
 */
export function claudeVersion(line: string): string | null {
  const match = /^(\S+)(?:$|\s+\()/.exec(line.trim());
  const version = match?.[1] ?? null;
  return version !== null && EXACT.test(version) ? version : null;
}

export const CLAUDE_CODE_VERSION: VersionRequirement = {
  name: "Claude Code",
  argv: ["claude", "--version"],
  parse: claudeVersion,
  minimum: CLAUDE_CODE_MIN_VERSION,
  update: "claude update",
};

/** Where Claude Code looks for an organization's `managed-mcp.json` on each platform the loop runs on. */
export const MANAGED_MCP_PATHS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "/Library/Application Support/ClaudeCode/managed-mcp.json",
  linux: "/etc/claude-code/managed-mcp.json",
};

/** True when `path` holds a managed MCP file Claude Code deploys: a JSON object whose `mcpServers` is an object. */
export function managedMcpDeployed(path: string | null = MANAGED_MCP_PATHS[process.platform] ?? null): boolean {
  if (path === null) return false;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  return asObject(jsonObject(text)?.mcpServers) !== null;
}

/**
 * Claude Code's arguments. `--strict-mcp-config` keeps every MCP server out, unless a managed file already does, and
 * `--model` is given only for a model the run asks for. The settings stay the last argument.
 */
export function claudeArgs(managedMcp: boolean, model: string | null = null): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    CLAUDE_CODE_TOOLS,
    ...(managedMcp ? [] : ["--strict-mcp-config"]),
    ...(model === null ? [] : ["--model", model]),
    "--settings",
    JSON.stringify(CLAUDE_CODE_SETTINGS),
  ];
}

export const claudeCode: Adapter = {
  argv: ({ model }) => ["claude", ...claudeArgs(managedMcpDeployed(), model)],
  reader: claudeReader,
  transcriptStderr: false,
  version: CLAUDE_CODE_VERSION,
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
