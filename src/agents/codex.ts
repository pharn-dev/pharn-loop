import { type Adapter, type AgentOutput, asObject, type OutputReader, readAll, sum, tokenCount } from "./adapter.js";

// Codex CLI, non-interactive. Flags read on 2026-12-11 from https://learn.chatgpt.com/docs/non-interactive-mode,
// https://learn.chatgpt.com/docs/developer-commands?surface=cli and https://learn.chatgpt.com/docs/sandboxing (the
// developers.openai.com/codex pages redirect there), and checked against `codex --help` and `codex exec --help` of
// codex-cli 0.170.0.
//
// - `exec` runs one session and exits. `-` reads the prompt from standard input, never from an argument.
// - `-a never` asks no question: a command that fails is returned to the model. It is a flag of `codex`, before `exec`.
// - `--sandbox workspace-write` lets the agent write in the workspace and the temporary directories.
//   `--cd` makes the run's worktree that workspace.
// - `-c sandbox_workspace_write.network_access=false` keeps the network off for sandboxed commands even when a
//   trusted project or the user enables it. See measurements/codex-network.md (CORE-1353). Read on 2027-01-01
//   from the two config references below and https://learn.chatgpt.com/docs/developer-commands?surface=cli
//   (repeatable `-c`). `codex exec --help` of 0.179.0 marks it deprecated but still accepts TOML overrides.
// - `-c sandbox_workspace_write.writable_roots=[]` keeps every other directory read-only: the user's `config.toml` and
//   that of a project they trust, so a file of the repository, could name more of them, the one that holds the person's
//   acceptance of this host (src/host-acceptance.ts) included. Read on 2026-12-20 from
//   https://learn.chatgpt.com/docs/config-file/config-basic ("CLI flags and `--config` overrides" come first) and
//   https://learn.chatgpt.com/docs/config-file/config-reference (the key), and checked against `codex exec --help` of
//   0.170.0 (`-c <key=value>`, the value parsed as TOML) and with `codex exec` of 0.170.0 on macOS: a trusted project's
//   `writable_roots` let a command write outside the workspace, and not with this override.
// - `--ignore-rules` loads no `.rules` file, the user's or the project's: a rule that allows a command runs it outside
//   the sandbox with no question, and those of a trusted project are files of the repository. Read on 2026-12-20 from
//   https://learn.chatgpt.com/docs/agent-configuration/rules (what `allow` does) and
//   https://learn.chatgpt.com/docs/developer-commands?surface=cli (the flag, one of `exec`), and checked with
//   `codex exec` of 0.170.0 on macOS: such a rule let a command write outside the workspace, and not with this flag.
// - Project hooks and MCP servers can start commands outside this sandbox in a trusted project. The agent port
//   refuses them and project plugin and marketplace settings before startup (measurements/agent-settings.md).
// - `--model` (`-m`) names the model of the session when the run asks for one, over the `model` of `config.toml`. Read on
//   2026-12-15 from https://learn.chatgpt.com/docs/developer-commands?surface=cli, and checked against
//   `codex exec --help` of 0.170.0 ("-m, --model <MODEL>  Model the agent should use"). Without a model the flag is left
//   out and Codex takes the one its configuration names.
// - `--json` prints one JSON event per line, kept as the transcript: the last `agent_message` item is the final
//   message, and each `turn.completed` event carries the usage of its turn.
//
// What the usage counts was read on 2026-12-11 in Codex's source at the tag rust-v0.170.0:
// codex-rs/exec/src/exec_events.rs (the fields of `turn.completed`) and codex-rs/codex-api/src/sse/responses.rs (where
// they come from). `cached_input_tokens` and `cache_write_input_tokens` are parts of `input_tokens`, and
// `reasoning_output_tokens` is a part of `output_tokens`: none of them is added to a total here.
export const codex: Adapter = {
  argv: ({ cwd, model }) => [
    "codex",
    "-a",
    "never",
    "exec",
    "--json",
    "--sandbox",
    "workspace-write",
    "-c",
    "sandbox_workspace_write.writable_roots=[]",
    "-c",
    "sandbox_workspace_write.network_access=false",
    "--ignore-rules",
    ...(model === null ? [] : ["--model", model]),
    "--cd",
    cwd,
    "-",
  ],
  reader: codexReader,
  transcriptStderr: false,
  version: null,
};

/**
 * Reads a Codex event stream: it keeps the last agent message and the sums of the `turn.completed` usages. A turn
 * without input or output tokens makes the whole usage unknown, and a turn without a cache count makes that count
 * null: a partial sum is never recorded.
 */
export function codexReader(): OutputReader {
  let finalMessage: string | null = null;
  let input = 0;
  let output = 0;
  let cacheRead: number | null = 0;
  let cacheWrite: number | null = 0;
  let turns = 0;
  let known = true;
  return {
    event: (event) => {
      if (event.type === "item.completed") {
        const item = asObject(event.item);
        if (item?.type === "agent_message" && typeof item.text === "string") finalMessage = item.text;
      } else if (event.type === "turn.completed") {
        turns++;
        const usage = asObject(event.usage);
        const inputTokens = tokenCount(usage?.input_tokens);
        const outputTokens = tokenCount(usage?.output_tokens);
        if (inputTokens === null || outputTokens === null) {
          known = false;
          return;
        }
        input += inputTokens;
        output += outputTokens;
        cacheRead = sum(cacheRead, tokenCount(usage?.cached_input_tokens));
        cacheWrite = sum(cacheWrite, tokenCount(usage?.cache_write_input_tokens));
      }
    },
    result: () => {
      if (!known || turns === 0) return { finalMessage, usage: "unknown" };
      return {
        finalMessage,
        usage: {
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          costUsd: null,
        },
      };
    },
  };
}

/** The final message and the usage of a Codex event stream that is already whole. */
export function parseCodexEvents(stdout: string): AgentOutput {
  return readAll(codexReader(), stdout);
}
