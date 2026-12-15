#!/usr/bin/env node
// Plays the `claude` or `codex` command line for the adapter tests, so the adapters run without a model. Usage:
// node fake-agent.mjs <claude|codex> <arguments the adapter passed...>. It reads its prompt from standard input, records
// what it was given, plays the stub agent's scenario in its working directory as a child process, and prints that
// agent's documented output: Claude Code's stream-json events or Codex's JSONL events. It exits with the stub's code.
//   FAKE_AGENT_SCENARIO  the stub agent scenario to play
//   FAKE_AGENT_RECORD    a file to which it appends one JSON line: { name, argv, stdin, cwd }
//   FAKE_AGENT_NO_USAGE  when set, the output reports no usage
//   FAKE_AGENT_RAW_MESSAGE  when set, the final message is the stub's standard output as it is, with no "done: " before
//                        it: a reply with questions is the stub printing one
//   FAKE_AGENT_VERSION   what `--version` prints; by default `2.1.346 (Claude Code)` for claude, `codex-cli 0.170.0`
//                        for codex. `--version` reads no standard input, records nothing and plays no scenario.
//   FAKE_AGENT_VERSION_EXIT  the exit code of `--version`; 0 by default
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB_AGENT = fileURLToPath(new URL("./stub-agent.mjs", import.meta.url));
const [name, ...argv] = process.argv.slice(2);
const VERSIONS = { claude: "2.1.346 (Claude Code)", codex: "codex-cli 0.170.0" };

if (argv[0] === "--version") {
  // No process.exit: standard output to a pipe is written asynchronously, and would be cut.
  process.stdout.write(`${process.env.FAKE_AGENT_VERSION ?? VERSIONS[name] ?? ""}\n`);
  process.exitCode = Number(process.env.FAKE_AGENT_VERSION_EXIT ?? 0);
} else {
  play();
}

/** Reads the prompt, records the call and plays the scenario, printing the agent's output. */
function play() {
  const stdin = readFileSync(0, "utf8");
  const record = process.env.FAKE_AGENT_RECORD;
  if (record) appendFileSync(record, `${JSON.stringify({ name, argv, stdin, cwd: process.cwd() })}\n`);

  const stub = spawnSync(process.execPath, [STUB_AGENT, process.env.FAKE_AGENT_SCENARIO ?? ""], {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
  });
  const exitCode = stub.status ?? 1;
  const message = process.env.FAKE_AGENT_RAW_MESSAGE ? stub.stdout : `done: ${stub.stdout}`;
  const withUsage = !process.env.FAKE_AGENT_NO_USAGE;
  const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

  if (name === "claude") {
    print({ type: "system", subtype: "init", session_id: "fake-session" });
    print({ type: "assistant", message: { content: [{ type: "text", text: message }] }, session_id: "fake-session" });
    print({
      type: "result",
      subtype: exitCode === 0 ? "success" : "error_during_execution",
      is_error: exitCode !== 0,
      result: message,
      session_id: "fake-session",
      num_turns: 1,
      total_cost_usd: 0.0123,
      ...(withUsage && {
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 200,
        },
        modelUsage: {
          "fake-model": {
            inputTokens: 120,
            outputTokens: 45,
            cacheReadInputTokens: 1000,
            cacheCreationInputTokens: 200,
            webSearchRequests: 0,
            costUSD: 0.0123,
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      }),
    });
  } else if (name === "codex") {
    print({ type: "thread.started", thread_id: "fake-thread" });
    print({ type: "turn.started" });
    print({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: message } });
    print({
      type: "turn.completed",
      ...(withUsage && {
        usage: {
          input_tokens: 2000,
          cached_input_tokens: 1500,
          cache_write_input_tokens: 300,
          output_tokens: 50,
          reasoning_output_tokens: 10,
        },
      }),
    });
  } else {
    process.stderr.write(`fake-agent: unknown agent ${JSON.stringify(name)}\n`);
    process.exitCode = 2;
  }
  if (process.exitCode === undefined) process.exitCode = exitCode;
}
