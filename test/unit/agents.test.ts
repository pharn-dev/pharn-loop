// What each adapter reads from an agent's output: the final message and the usage. Usage the output does not report is
// "unknown", never 0. The shapes follow the agents' documentation, read on 2026-12-11.
import { describe, expect, test } from "vitest";
import { jsonLines } from "../../src/agents/adapter.js";
import { claudeCode, parseClaudeStream } from "../../src/agents/claude-code.js";
import { codex, parseCodexEvents } from "../../src/agents/codex.js";
import { isAdapterName, NAMED_ADAPTERS } from "../../src/agents/index.js";
import { expandTemplate, template } from "../../src/agents/template.js";

const lines = (...events: unknown[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join("");

describe("Claude Code's stream", () => {
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done.",
    total_cost_usd: 0.42,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
  };

  test("the last result event gives the final message and the usage", () => {
    const stdout = lines({ type: "system", subtype: "init" }, { type: "assistant", message: {} }, result);
    expect(parseClaudeStream(stdout)).toEqual({
      finalMessage: "Done.",
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 40, costUsd: 0.42 },
    });
  });

  test("an error result still gives its message and usage", () => {
    const error = { ...result, subtype: "error_max_turns", is_error: true, result: "Stopped." };
    expect(parseClaudeStream(lines(error))).toMatchObject({ finalMessage: "Stopped.", usage: { inputTokens: 10 } });
  });

  test("cache counts and cost that are not reported are null, not 0", () => {
    const bare = { type: "result", result: "x", usage: { input_tokens: 1, output_tokens: 2 } };
    expect(parseClaudeStream(lines(bare)).usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
    });
  });

  test.each([
    ["no result event", lines({ type: "assistant", message: {} })],
    ["nothing", ""],
    ["a result without usage", lines({ type: "result", result: "x" })],
    ["usage without output tokens", lines({ type: "result", usage: { input_tokens: 1 } })],
    ["a negative count", lines({ type: "result", usage: { input_tokens: -1, output_tokens: 2 } })],
    ["a count that is text", lines({ type: "result", usage: { input_tokens: "1", output_tokens: 2 } })],
    ["a fractional count", lines({ type: "result", usage: { input_tokens: 1.5, output_tokens: 2 } })],
    ["usage that is a list", lines({ type: "result", usage: [1, 2] })],
    ["lines that are not JSON", "not json\n{broken\n"],
  ])("%s: the usage is unknown", (_name, stdout) => {
    expect(parseClaudeStream(stdout).usage).toBe("unknown");
  });

  test("a result that is not text gives no final message", () => {
    expect(parseClaudeStream(lines({ type: "result", result: 3 })).finalMessage).toBeNull();
  });

  test("a session killed before its result gives neither", () => {
    expect(parseClaudeStream(lines({ type: "system" }, { type: "assistant" }))).toEqual({
      finalMessage: null,
      usage: "unknown",
    });
  });
});

describe("Codex's events", () => {
  const message = (text: string) => ({ type: "item.completed", item: { id: "i", type: "agent_message", text } });
  const turn = (usage: unknown) => ({ type: "turn.completed", usage });

  test("the last agent message is the final message, and the turns' usage is summed", () => {
    const stdout = lines(
      { type: "thread.started", thread_id: "t" },
      message("First."),
      { type: "item.completed", item: { type: "command_execution", command: "ls" } },
      turn({ input_tokens: 100, cached_input_tokens: 60, output_tokens: 7, reasoning_output_tokens: 3 }),
      message("Last."),
      turn({ input_tokens: 50, cached_input_tokens: 40, output_tokens: 5 }),
    );
    expect(parseCodexEvents(stdout)).toEqual({
      finalMessage: "Last.",
      usage: { inputTokens: 150, outputTokens: 15, cacheReadTokens: 100, cacheWriteTokens: null, costUsd: null },
    });
  });

  test("cached tokens that one turn does not report make the cache count null, not a partial sum", () => {
    const stdout = lines(
      turn({ input_tokens: 1, cached_input_tokens: 1, output_tokens: 1 }),
      turn({ input_tokens: 1, output_tokens: 1 }),
    );
    expect(parseCodexEvents(stdout).usage).toMatchObject({ inputTokens: 2, cacheReadTokens: null });
  });

  test.each([
    ["no turn.completed", lines(message("x"))],
    ["a turn without usage", lines(turn(undefined))],
    ["a turn without input tokens", lines(turn({ output_tokens: 1 }))],
    ["one good turn and one without usage", lines(turn({ input_tokens: 1, output_tokens: 1 }), turn(null))],
    ["a turn.failed only", lines({ type: "turn.failed", error: { message: "boom" } })],
  ])("%s: the usage is unknown", (_name, stdout) => {
    expect(parseCodexEvents(stdout).usage).toBe("unknown");
  });

  test("an item that is not an agent message, or whose text is not text, is no final message", () => {
    const stdout = lines(
      { type: "item.completed", item: { type: "reasoning", text: "thinking" } },
      { type: "item.completed", item: { type: "agent_message", text: 1 } },
      { type: "item.completed", item: null },
    );
    expect(parseCodexEvents(stdout).finalMessage).toBeNull();
  });
});

describe("jsonLines", () => {
  test("keeps the lines that are JSON objects, in order, and skips the rest", () => {
    expect(jsonLines('{"a":1}\n\n[1]\n"x"\nnull\nnope\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

describe("the command template", () => {
  test("replaces every placeholder with its positional parameter, and leaves the rest of the text as it is", () => {
    expect(expandTemplate("agent --prompt {prompt_file} --dir {cwd} < {prompt_file}")).toBe(
      'agent --prompt "${1}" --dir "${2}" < "${1}"',
    );
    expect(expandTemplate("agent {other} {PROMPT_FILE}")).toBe("agent {other} {PROMPT_FILE}");
  });

  test.each([
    ["bare", "agent {prompt_file}", 'agent "${1}"'],
    ["in double quotes", 'agent "{prompt_file}"', 'agent "${1}"'],
    ["in double quotes, followed by a digit", 'agent "--file={prompt_file}0"', 'agent "--file=${1}0"'],
    ["in single quotes", "agent '{prompt_file}'", "agent ''\"${1}\"''"],
    ["in single quotes, with text around it", "agent '--file={cwd}/x'", "agent '--file='\"${2}\"'/x'"],
    ["after an escaped quote", "agent \\' {prompt_file}", 'agent \\\' "${1}"'],
    ["a double quote inside single quotes", "agent '\"' {prompt_file}", 'agent \'"\' "${1}"'],
    ["in a command substitution in double quotes", 'agent "$(cat "{prompt_file}")"', 'agent "$(cat "${1}")"'],
    ["bare in a command substitution in double quotes", 'agent "$(cat {cwd})"', 'agent "$(cat "${2}")"'],
    ["in a backquoted command", "agent `cat {prompt_file}`", 'agent `cat "${1}"`'],
  ])("quotes a placeholder %s as one word", (_where, written, expanded) => {
    expect(expandTemplate(written)).toBe(expanded);
  });

  test("passes the paths as arguments of sh, never inside the command text", () => {
    expect(template.argv({ command: "agent {prompt_file}", promptPath: "/p/x'y", cwd: "/w" })).toEqual([
      "sh",
      "-c",
      'agent "${1}"',
      "sh",
      "/p/x'y",
      "/w",
    ]);
  });
});

describe("the named adapters", () => {
  test("are claude-code and codex", () => {
    expect(Object.keys(NAMED_ADAPTERS)).toEqual(["claude-code", "codex"]);
    expect(isAdapterName("claude-code")).toBe(true);
    expect(isAdapterName("command")).toBe(false);
    expect(isAdapterName("constructor")).toBe(false);
  });

  test("never put the prompt in their arguments", () => {
    const request = { command: "x", promptPath: "/runs/prompt-2.txt", cwd: "/w" };
    for (const adapter of [claudeCode, codex]) {
      expect(adapter.argv(request)).not.toContain(request.promptPath);
    }
  });
});
