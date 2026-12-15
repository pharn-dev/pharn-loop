import { closeSync, openSync } from "node:fs";
import type { AgentPort, AgentResult } from "../driver/ports.js";
import { runProcess } from "../process.js";
import { type Adapter, type AgentOutput, jsonObject } from "./adapter.js";
import { claudeCode } from "./claude-code.js";
import { codex } from "./codex.js";
import { loadReplySchema, questionsOf } from "./reply.js";
import { namesPlaceholder, template } from "./template.js";

// The agent port: it starts the adapter the run names, in a process group of its own, with the prompt file as standard
// input, the time limit of the turn and its output kept as the transcript. It reads the agent's final message as a reply
// with questions (`reply.ts`) and returns them validated: the driver never parses the message.

/** The adapters `--agent` names. */
export const NAMED_ADAPTERS = { "claude-code": claudeCode, codex } as const satisfies Record<string, Adapter>;
export type AdapterName = keyof typeof NAMED_ADAPTERS;
/** The adapter of `--agent-command`: a command template. */
export const COMMAND_ADAPTER = "command";

export function isAdapterName(value: string): value is AdapterName {
  return Object.hasOwn(NAMED_ADAPTERS, value);
}

function adapterFor(name: string): Adapter | null {
  if (name === COMMAND_ADAPTER) return template;
  return isAdapterName(name) ? NAMED_ADAPTERS[name] : null;
}

/**
 * True when the port reads the final message of the agent `adapter` starts, and so can take a reply with questions from
 * it. A command template's output is not read: its build turn is not told it may ask.
 */
export function readsReplies(adapter: string): boolean {
  const known = adapterFor(adapter);
  return known !== null && known.reader !== null;
}

export function createAgentPort(env: NodeJS.ProcessEnv): AgentPort {
  // Read when the port is made, before any turn runs: a package without the file fails there, not after an agent's turn.
  const replySchema = loadReplySchema();
  return {
    run: async (request) => {
      const adapter = adapterFor(request.adapter);
      if (adapter === null) return failed(`unknown agent adapter ${JSON.stringify(request.adapter)}`);
      // The command line refuses these; a run's state changed since is refused here, outside the driver, which does not
      // read the model's text. An agent's option parser would take a model that starts with - for an option.
      if (request.model !== null && (request.model.trim() === "" || request.model.startsWith("-"))) {
        return failed(`the run's model ${JSON.stringify(request.model)} is blank or starts with -`);
      }
      // A template and a model that do not go together: $3 would be an empty word, or the model would not be passed.
      if (adapter === template && namesPlaceholder(request.command, "{model}") !== (request.model !== null)) {
        return failed(
          request.model === null
            ? "the command template names {model}, and the run has no model"
            : "the run has a model, and the command template has no {model}",
        );
      }
      let stdin: number;
      try {
        stdin = openSync(request.promptPath, "r");
      } catch (error) {
        return failed(`cannot read the prompt: ${error instanceof Error ? error.message : String(error)}`);
      }
      const reader = adapter.reader === null ? null : adapter.reader();
      let started: ReturnType<typeof runProcess>;
      try {
        started = runProcess({
          argv: adapter.argv({
            command: request.command,
            promptPath: request.promptPath,
            cwd: request.cwd,
            model: request.model,
          }),
          cwd: request.cwd,
          env,
          stdin,
          output: request.output,
          onStart: request.onStart,
          transcript: request.transcriptPath,
          transcriptStderr: adapter.transcriptStderr,
          // The output is read one event at a time and never kept whole: a long session prints a great deal.
          onStdoutLine:
            reader === null
              ? null
              : (line) => {
                  const event = jsonObject(line);
                  if (event !== null) reader.event(event);
                },
          timeoutMs: request.timeoutMs,
          ownGroup: true,
        });
      } finally {
        // The process was spawned when runProcess returned, and has its own copy of the descriptor.
        closeSync(stdin);
      }
      const outcome = await started;
      if ("spawnError" in outcome) return failed(outcome.spawnError);
      const { finalMessage, usage } = reader === null ? NOTHING_READ : reader.result();
      return {
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        finalMessage,
        questions: questionsOf(finalMessage, replySchema),
        usage,
        transcriptPath: outcome.transcript,
      };
    },
  };
}

/** What a turn says when its output is not read, or it never ran: no final message, and a usage that is not known. */
const NOTHING_READ: AgentOutput = { finalMessage: null, usage: "unknown" };

function failed(spawnError: string): AgentResult {
  return { spawnError, timedOut: false, ...NOTHING_READ, questions: null, transcriptPath: null };
}
