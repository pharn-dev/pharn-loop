// What each adapter reads from an agent's output: the final message and the usage. Usage the output does not report is
// "unknown", never 0. The shapes follow the agents' documentation, read on 2026-12-11.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  jsonLines,
  VERSION_LINE_CHARS,
  VERSION_TIMEOUT_MS,
  type VersionRead,
  versionProblem,
} from "../../src/agents/adapter.js";
import {
  CLAUDE_CODE_MIN_VERSION,
  CLAUDE_CODE_SETTINGS,
  CLAUDE_CODE_VERSION,
  claudeArgs,
  claudeCode,
  claudeVersion,
  MANAGED_MCP_PATHS,
  managedMcpDeployed,
  parseClaudeStream,
} from "../../src/agents/claude-code.js";
import { codex, parseCodexEvents } from "../../src/agents/codex.js";
import { isAdapterName, NAMED_ADAPTERS } from "../../src/agents/index.js";
import { expandTemplate, namesPlaceholder, template } from "../../src/agents/template.js";
import { EXACT } from "../../src/init/semver.js";

const lines = (...events: unknown[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join("");

describe("Claude Code's stream", () => {
  const model = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    webSearchRequests: 0,
    costUSD: 0.1,
    contextWindow: 200000,
    maxOutputTokens: 64000,
  });
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done.",
    total_cost_usd: 0.42,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
    modelUsage: { "claude-sonnet-5-5": model(10, 20, 300, 40) },
  };
  // A result whose modelUsage is the given value.
  const withModels = (modelUsage: unknown) => ({ type: "result", result: "x", modelUsage });

  test("the last result event gives the final message and the usage", () => {
    const stdout = lines({ type: "system", subtype: "init" }, { type: "assistant", message: {} }, result);
    expect(parseClaudeStream(stdout)).toEqual({
      finalMessage: "Done.",
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 40, costUsd: 0.42 },
    });
  });

  test("a session with two results records the whole session's usage, from the last result's modelUsage", () => {
    // Shaped like the CORE-682 real run: background tasks resumed the session after its first result. The second
    // result's usage covers only the turn after the first; its modelUsage and its cost cover the whole session.
    const stdout = lines(
      { type: "system", subtype: "init" },
      { type: "assistant", message: {} },
      {
        ...result,
        result: "Waiting for the tests.",
        total_cost_usd: 0.31,
        usage: {
          input_tokens: 30,
          output_tokens: 5046,
          cache_read_input_tokens: 1019104,
          cache_creation_input_tokens: 72551,
        },
        modelUsage: { "claude-sonnet-5-5": model(30, 5046, 1019104, 72551) },
      },
      { type: "system", subtype: "task_notification" },
      { type: "assistant", message: {} },
      {
        ...result,
        result: "All green.",
        total_cost_usd: 0.5024,
        usage: {
          input_tokens: 8,
          output_tokens: 1149,
          cache_read_input_tokens: 265026,
          cache_creation_input_tokens: 5430,
        },
        modelUsage: { "claude-sonnet-5-5": model(38, 6195, 1284130, 77981) },
      },
    );
    expect(parseClaudeStream(stdout)).toEqual({
      finalMessage: "All green.",
      usage: {
        inputTokens: 38,
        outputTokens: 6195,
        cacheReadTokens: 1284130,
        cacheWriteTokens: 77981,
        costUsd: 0.5024,
      },
    });
  });

  test("the counts of every model in modelUsage are summed", () => {
    const stdout = lines({
      ...result,
      modelUsage: { "claude-sonnet-5-5": model(10, 20, 300, 40), "claude-haiku-5-5": model(1, 2, 3, 4) },
    });
    expect(parseClaudeStream(stdout).usage).toEqual({
      inputTokens: 11,
      outputTokens: 22,
      cacheReadTokens: 303,
      cacheWriteTokens: 44,
      costUsd: 0.42,
    });
  });

  test("a modelUsage with no model reports that no tokens were used", () => {
    expect(parseClaudeStream(lines({ ...result, total_cost_usd: 0, modelUsage: {} })).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    });
  });

  test("an error result still gives its message and usage", () => {
    const error = { ...result, subtype: "error_max_turns", is_error: true, result: "Stopped." };
    expect(parseClaudeStream(lines(error))).toMatchObject({ finalMessage: "Stopped.", usage: { inputTokens: 10 } });
  });

  test("cache counts and cost that are not reported are null, not 0", () => {
    const bare = withModels({ m: { inputTokens: 1, outputTokens: 2 } });
    expect(parseClaudeStream(lines(bare)).usage).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
    });
  });

  test("a cache count that one model does not report makes that count null, not a partial sum", () => {
    const stdout = lines(
      withModels({ a: model(1, 1, 1, 1), b: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1 } }),
    );
    expect(parseClaudeStream(stdout).usage).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 2,
      cacheWriteTokens: null,
    });
  });

  test.each([
    ["no result event", lines({ type: "assistant", message: {} })],
    ["nothing", ""],
    ["a result without modelUsage", lines({ type: "result", result: "x" })],
    ["a result with usage but no modelUsage", lines({ ...result, modelUsage: undefined })],
    ["a model without output tokens", lines(withModels({ m: { inputTokens: 1 } }))],
    ["one good model and one without counts", lines(withModels({ a: model(1, 1, 1, 1), b: {} }))],
    ["a model that is not an object", lines(withModels({ m: 3 }))],
    ["a negative count", lines(withModels({ m: { inputTokens: -1, outputTokens: 2 } }))],
    ["a count that is text", lines(withModels({ m: { inputTokens: "1", outputTokens: 2 } }))],
    ["a fractional count", lines(withModels({ m: { inputTokens: 1.5, outputTokens: 2 } }))],
    ["modelUsage that is a list", lines(withModels([model(1, 1, 1, 1)]))],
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

describe("Claude Code's MCP servers", () => {
  // A managed MCP file with `text` in a directory removed after the test.
  const managedFile = (text: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "pharn-loop-managed-mcp-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "managed-mcp.json");
    writeFileSync(path, text);
    return path;
  };

  test("--strict-mcp-config keeps every server out, with no --mcp-config, when no managed file is deployed", () => {
    const args = claudeArgs(false);
    expect(args).toContain("--strict-mcp-config");
    expect(args.some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
  });

  test("a deployed managed file keeps the servers out instead: Claude Code exits on --strict-mcp-config there", () => {
    const args = claudeArgs(true);
    expect(args).not.toContain("--strict-mcp-config");
    expect(args.some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(args).toEqual(claudeArgs(false).filter((arg) => arg !== "--strict-mcp-config"));
  });

  test("the managed file is looked for where Claude Code reads it", () => {
    expect(MANAGED_MCP_PATHS).toEqual({
      darwin: "/Library/Application Support/ClaudeCode/managed-mcp.json",
      linux: "/etc/claude-code/managed-mcp.json",
    });
  });

  test("a managed file counts as deployed only when it is a JSON object whose mcpServers is an object", () => {
    expect(managedMcpDeployed(managedFile('{"mcpServers":{}}'))).toBe(true);
    expect(managedMcpDeployed(managedFile('{\n  "mcpServers": { "a": { "command": "x" } }\n}\n'))).toBe(true);
    expect(managedMcpDeployed(managedFile("{not json"))).toBe(false);
    expect(managedMcpDeployed(managedFile("[]"))).toBe(false);
    expect(managedMcpDeployed(managedFile("{}"))).toBe(false);
    expect(managedMcpDeployed(managedFile('{"mcpServers":[]}'))).toBe(false);
    expect(managedMcpDeployed(join(tmpdir(), "pharn-loop-no-such-dir", "managed-mcp.json"))).toBe(false);
    expect(managedMcpDeployed(null)).toBe(false);
  });

  test("the adapter decides from the file on this machine", () => {
    const argv = claudeCode.argv({ command: "claude-code", promptPath: "/p", cwd: "/w", model: null });
    expect(argv).toEqual(["claude", ...claudeArgs(managedMcpDeployed())]);
  });

  test("--model names the model the run asks for, just before the settings, which stay the last argument", () => {
    for (const managedMcp of [false, true]) {
      const args = claudeArgs(managedMcp, "claude-opus-5-5");
      expect(args.slice(-4)).toEqual([
        "--model",
        "claude-opus-5-5",
        "--settings",
        JSON.stringify(CLAUDE_CODE_SETTINGS),
      ]);
      expect(args.filter((arg) => arg !== "--model" && arg !== "claude-opus-5-5")).toEqual(claudeArgs(managedMcp));
    }
    expect(claudeCode.argv({ command: "claude-code", promptPath: "/p", cwd: "/w", model: "opus" })).toEqual([
      "claude",
      ...claudeArgs(managedMcpDeployed(), "opus"),
    ]);
  });

  test("without a model there is no --model: Claude Code picks its own", () => {
    expect(claudeArgs(false)).not.toContain("--model");
    expect(claudeArgs(false, null)).toEqual(claudeArgs(false));
  });
});

describe("Claude Code's hooks", () => {
  test("every start turns them all off on the command line, where no settings file of the repository can undo it", () => {
    for (const args of [claudeArgs(false), claudeArgs(true), claudeArgs(false, "opus"), claudeArgs(true, "opus")]) {
      // One `--settings`, the last argument: a second one could take its place.
      expect(args.filter((arg) => arg.startsWith("--settings"))).toEqual(["--settings"]);
      expect(args.at(-2)).toBe("--settings");
      expect(JSON.parse(args.at(-1) as string)).toMatchObject({ disableAllHooks: true });
    }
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
      turn({
        input_tokens: 100,
        cached_input_tokens: 60,
        cache_write_input_tokens: 30,
        output_tokens: 7,
        reasoning_output_tokens: 3,
      }),
      message("Last."),
      turn({ input_tokens: 50, cached_input_tokens: 40, cache_write_input_tokens: 5, output_tokens: 5 }),
    );
    // The reasoning tokens are a part of the output tokens, and the cache counts a part of the input: none is added.
    expect(parseCodexEvents(stdout)).toEqual({
      finalMessage: "Last.",
      usage: { inputTokens: 150, outputTokens: 12, cacheReadTokens: 100, cacheWriteTokens: 35, costUsd: null },
    });
  });

  test("reasoning tokens are never added to the output tokens, which already count them", () => {
    const stdout = lines(turn({ input_tokens: 100, output_tokens: 10, reasoning_output_tokens: 5 }));
    expect(parseCodexEvents(stdout).usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  test("cache-write tokens that one turn does not report make that count null, not a partial sum", () => {
    const stdout = lines(
      turn({ input_tokens: 1, cached_input_tokens: 1, cache_write_input_tokens: 1, output_tokens: 1 }),
      turn({ input_tokens: 1, cached_input_tokens: 1, output_tokens: 1 }),
    );
    expect(parseCodexEvents(stdout).usage).toMatchObject({ cacheReadTokens: 2, cacheWriteTokens: null });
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
    [
      "after a subshell in a command substitution in double quotes",
      'agent "$( (cd /; pwd); cat {cwd})"',
      'agent "$( (cd /; pwd); cat "${2}")"',
    ],
    [
      "in double quotes after a subshell in a command substitution",
      'agent "$( (true) ) {cwd}"',
      'agent "$( (true) ) ${2}"',
    ],
    ["after arithmetic in a command substitution", 'agent "$(echo $((1+2)) {cwd})"', 'agent "$(echo $((1+2)) "${2}")"'],
    ["in a subshell", "(cd {cwd} && agent)", '(cd "${2}" && agent)'],
    ["after a parenthesis in double quotes", 'agent "(" {cwd}', 'agent "(" "${2}"'],
    ["after a comment with an apostrophe", "# don't\nagent {prompt_file}", '# don\'t\nagent "${1}"'],
    ["after a comment at the end of a line", "true # it's\nagent '{cwd}'", "true # it's\nagent ''\"${2}\"''"],
    ["after a # inside a word", "agent a#'b' {cwd}", "agent a#'b' \"${2}\""],
    ["after a # in double quotes", 'agent "# it" {cwd}', 'agent "# it" "${2}"'],
    ["after a comment in a backquoted command", "agent `true # it's` {prompt_file}", 'agent `true # it\'s` "${1}"'],
  ])("quotes a placeholder %s as one word", (_where, written, expanded) => {
    expect(expandTemplate(written)).toBe(expanded);
  });

  test.each([
    ["bare", "agent --model {model}", 'agent --model "${3}"'],
    ["in double quotes", 'agent "--model={model}"', 'agent "--model=${3}"'],
    ["in single quotes", "agent '--model={model}'", "agent '--model='\"${3}\"''"],
  ])("quotes {model} %s as one word, the third parameter", (_where, written, expanded) => {
    expect(expandTemplate(written)).toBe(expanded);
  });

  test("leaves a placeholder in a comment as it is", () => {
    expect(expandTemplate("agent # reads {prompt_file}\n")).toBe("agent # reads {prompt_file}\n");
  });

  test("takes a # after an escaped space for part of a word, as sh does, and replaces the placeholder after it", () => {
    expect(expandTemplate("agent label\\ #tag {prompt_file}")).toBe('agent label\\ #tag "${1}"');
  });

  test("tells whether the template names a placeholder where the shell gets it", () => {
    expect(namesPlaceholder("agent {model}", "{model}")).toBe(true);
    expect(namesPlaceholder("agent '{model}'", "{model}")).toBe(true);
    expect(namesPlaceholder('agent "$(echo {model})"', "{model}")).toBe(true);
    expect(namesPlaceholder("agent # uses {model}\n", "{model}")).toBe(false);
    // An escaped space or `;` is part of a word, as sh reads it: the `#` after it starts no comment.
    expect(namesPlaceholder("printf '%s\\n' label\\ #tag {model}", "{model}")).toBe(true);
    expect(namesPlaceholder("agent a\\;#b {model}", "{model}")).toBe(true);
    expect(namesPlaceholder("printf '%s\\n' label #tag {model}", "{model}")).toBe(false);
    expect(namesPlaceholder("agent {MODEL} {models}", "{model}")).toBe(false);
    expect(namesPlaceholder("agent {prompt_file}", "{model}")).toBe(false);
    expect(namesPlaceholder("agent {prompt_file}", "{prompt_file}")).toBe(true);
  });

  test("passes the paths as arguments of sh, never inside the command text", () => {
    expect(template.argv({ command: "agent {prompt_file}", promptPath: "/p/x'y", cwd: "/w", model: null })).toEqual([
      "sh",
      "-c",
      'agent "${1}"',
      "sh",
      "/p/x'y",
      "/w",
    ]);
  });

  test("passes the model as the third argument of sh, only when the run asks for one", () => {
    expect(template.argv({ command: "agent {model}", promptPath: "/p", cwd: "/w", model: "m'; x" })).toEqual([
      "sh",
      "-c",
      'agent "${3}"',
      "sh",
      "/p",
      "/w",
      "m'; x",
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
    const request = { command: "x", promptPath: "/runs/prompt-2.txt", cwd: "/w", model: null };
    for (const adapter of [claudeCode, codex]) {
      expect(adapter.argv(request)).not.toContain(request.promptPath);
    }
  });

  test("Codex gets --model before --cd only when the run asks for a model", () => {
    const request = { command: "codex", promptPath: "/p", cwd: "/w" };
    // No writable directory but the workspace and the temporary ones, whatever the user's or a trusted project's
    // config.toml names, and no rule of theirs, which could run a command outside the sandbox: the acceptance of this
    // host is in no place a turn can write (CORE-1349).
    // Neither config may enable the network for a turn's commands (CORE-1353).
    const limits = [
      "-c",
      "sandbox_workspace_write.writable_roots=[]",
      "-c",
      "sandbox_workspace_write.network_access=false",
      "--ignore-rules",
    ];
    const base = ["codex", "-a", "never", "exec", "--json", "--sandbox", "workspace-write", ...limits];
    expect(codex.argv({ ...request, model: null })).toEqual([...base, "--cd", "/w", "-"]);
    expect(codex.argv({ ...request, model: "gpt-6.2" })).toEqual([...base, "--model", "gpt-6.2", "--cd", "/w", "-"]);
  });
});

describe("the Claude Code version", () => {
  const printed = (...lines: (string | null)[]): VersionRead => ({
    outcome: { exitCode: 0, timedOut: false, transcript: null },
    lines,
  });

  test.each([
    ["2.1.346 (Claude Code)", "2.1.346"],
    ["2.1.346", "2.1.346"],
    ["  2.1.346 (Claude Code)  ", "2.1.346"],
    ["2.1.346 (Claude Code)\r", "2.1.346"],
    ["2.1.314-beta.1 (Claude Code)", "2.1.314-beta.1"],
    // A changed suffix in brackets still gives the version.
    ["2.1.346 (Claude Code, native)", "2.1.346"],
    ["2.1.346 (Claude Code) extra", "2.1.346"],
    ["2.1.346 (Something)", "2.1.346"],
  ])("reads %j as %s", (line, version) => {
    expect(claudeVersion(line)).toBe(version);
  });

  // Prose after the version is not a version line: a notice of a newer version must not stand for the one installed.
  test.each([[""], ["Claude Code"], ["2.1"], ["v2.1.346"], ["2.2.0 is available"], ["2.1.346 [native]"], ["2.1.346,"]])(
    "reads no version in %j",
    (line) => {
      expect(claudeVersion(line)).toBeNull();
    },
  );

  test("the minimum is one exact version, and the adapter's", () => {
    expect(EXACT.test(CLAUDE_CODE_MIN_VERSION)).toBe(true);
    expect(claudeCode.version).toBe(CLAUDE_CODE_VERSION);
    expect(CLAUDE_CODE_VERSION.minimum).toBe(CLAUDE_CODE_MIN_VERSION);
    expect(CLAUDE_CODE_VERSION.argv).toEqual(["claude", "--version"]);
  });

  test("Codex CLI and a command template have no minimum", () => {
    expect(codex.version).toBeNull();
    expect(template.version).toBeNull();
  });

  test.each([["2.1.313"], ["2.1.99"], ["2.0.999"], ["1.9.400"], ["2.1.314-beta.1"]])(
    "refuses %s, below the minimum",
    (version) => {
      expect(versionProblem(CLAUDE_CODE_VERSION, printed(`${version} (Claude Code)`))).toBe(
        `Claude Code ${version} is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest version this pharn-loop starts: ` +
          "update it with claude update",
      );
    },
  );

  test("takes the minimum itself", () => {
    expect(versionProblem(CLAUDE_CODE_VERSION, printed(`${CLAUDE_CODE_MIN_VERSION} (Claude Code)`))).toBeNull();
  });

  test.each([["2.1.315"], ["2.1.1000"], ["2.2.0"], ["3.0.0"], ["2.1.346"]])(
    "takes %s, above the minimum",
    (version) => {
      expect(versionProblem(CLAUDE_CODE_VERSION, printed(`${version} (Claude Code)`))).toBeNull();
    },
  );

  test("takes the version from a later line, after a notice", () => {
    expect(versionProblem(CLAUDE_CODE_VERSION, printed("A notice.", "", "2.1.346 (Claude Code)"))).toBeNull();
    expect(versionProblem(CLAUDE_CODE_VERSION, printed(null, "2.1.346 (Claude Code)"))).toBeNull();
  });

  test("a notice that names a newer version does not hide an older one", () => {
    expect(
      versionProblem(CLAUDE_CODE_VERSION, printed("2.1.400 is available: run claude update", "2.1.300 (Claude Code)")),
    ).toBe(
      `Claude Code 2.1.300 is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest version this pharn-loop starts: ` +
        "update it with claude update",
    );
  });

  const unreadable = "cannot read Claude Code's version: ";
  test.each<[string, VersionRead, string]>([
    [
      "a command that cannot start",
      { outcome: { spawnError: "spawn sh ENOENT", timedOut: false, transcript: null }, lines: [] },
      "spawn sh ENOENT",
    ],
    [
      "a command killed at its limit",
      { outcome: { exitCode: 143, timedOut: true, transcript: null }, lines: [] },
      `"claude --version" was killed at its limit of ${VERSION_TIMEOUT_MS / 1000}s`,
    ],
    [
      "a command that exits 1",
      { outcome: { exitCode: 1, timedOut: false, transcript: null }, lines: ["2.1.346 (Claude Code)"] },
      '"claude --version" exited 1',
    ],
    [
      "a command not found",
      { outcome: { exitCode: 127, timedOut: false, transcript: null }, lines: [] },
      '"claude --version" exited 127: claude, or a program it starts, was not found',
    ],
    [
      "a command that cannot be run",
      { outcome: { exitCode: 126, timedOut: false, transcript: null }, lines: [] },
      '"claude --version" exited 126: claude was found and cannot be run',
    ],
    ["no output", printed(), '"claude --version" printed nothing'],
    ["lines none of which is a version", printed("garbage", "more"), '"claude --version" printed "garbage"'],
    ["output that is not a version", printed("garbage"), '"claude --version" printed "garbage"'],
    ["a long line", printed("x".repeat(500)), `"claude --version" printed "${"x".repeat(100)}"`],
    [
      "a first line too long to keep",
      printed(null, "garbage"),
      `"claude --version" printed a first line of more than ${VERSION_LINE_CHARS} characters`,
    ],
  ])("cannot read the version from %s", (_what, read, why) => {
    expect(versionProblem(CLAUDE_CODE_VERSION, read)).toBe(`${unreadable}${why}`);
  });

  test.each([["docs/quick-start.md"], ["docs/agents.md"], ["docs/LIMITS.md"], ["FEATURES.md"]])(
    "%s names the minimum",
    (path) => {
      const text = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");
      expect(text).toContain(`Claude Code ${CLAUDE_CODE_MIN_VERSION} or later`);
    },
  );
});
