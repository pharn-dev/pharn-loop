import type { Usage } from "../driver/state.js";
import { type Adapter, asObject, jsonLines, tokenCount } from "./adapter.js";

// Codex CLI, non-interactive. Flags read on 2026-12-11 from https://learn.chatgpt.com/docs/non-interactive-mode,
// https://learn.chatgpt.com/docs/developer-commands?surface=cli and https://learn.chatgpt.com/docs/sandboxing (the
// developers.openai.com/codex pages redirect there), and checked against `codex --help` and `codex exec --help` of
// codex-cli 0.170.0.
//
// - `exec` runs one session and exits. `-` reads the prompt from standard input, never from an argument.
// - `-a never` asks no question: a command that fails is returned to the model. It is a flag of `codex`, before `exec`.
// - `--sandbox workspace-write` lets the agent write in the workspace (and the temporary directories) and keeps the
//   network off; `--cd` makes the run's worktree that workspace.
// - `--json` prints one JSON event per line, kept as the transcript: the last `agent_message` item is the final
//   message, and each `turn.completed` event carries the usage of its turn.
export const codex: Adapter = {
  argv: ({ cwd }) => ["codex", "-a", "never", "exec", "--json", "--sandbox", "workspace-write", "--cd", cwd, "-"],
  parse: parseCodexEvents,
  transcriptStderr: false,
};

/**
 * The final message and the usage of a Codex event stream. The usage is the sum over its `turn.completed` events.
 * Codex counts the cached input inside `input_tokens`, and the reasoning tokens apart from `output_tokens`; they are
 * added to the output here. A turn without input or output tokens makes the whole usage unknown.
 */
export function parseCodexEvents(stdout: string): { finalMessage: string | null; usage: Usage } {
  let finalMessage: string | null = null;
  let input = 0;
  let output = 0;
  let cached: number | null = 0;
  let turns = 0;
  let known = true;
  for (const event of jsonLines(stdout)) {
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
        continue;
      }
      input += inputTokens;
      output += outputTokens + (tokenCount(usage?.reasoning_output_tokens) ?? 0);
      const cachedTokens = tokenCount(usage?.cached_input_tokens);
      cached = cached === null || cachedTokens === null ? null : cached + cachedTokens;
    }
  }
  if (!known || turns === 0) return { finalMessage, usage: "unknown" };
  return {
    finalMessage,
    usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cached, cacheWriteTokens: null, costUsd: null },
  };
}
