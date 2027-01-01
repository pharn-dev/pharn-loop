import { closeSync, openSync } from "node:fs";
import type { AgentPort, AgentResult } from "../driver/ports.js";
import { agentEnv } from "../git.js";
import { runStep } from "../process.js";
import {
  type Adapter,
  type AgentOutput,
  jsonObject,
  VERSION_LINE_CHARS,
  VERSION_LINES,
  VERSION_TIMEOUT_MS,
  type VersionRead,
  type VersionRequirement,
  versionProblem,
} from "./adapter.js";
import { claudeCode } from "./claude-code.js";
import { codex } from "./codex.js";
import { projectSettingsProblem } from "./project-settings.js";
import { loadReplySchema, questionsOf, untestableOf } from "./reply.js";
import { namesPlaceholder, template } from "./template.js";

// The agent port: it starts the adapter the run names, in a process group of its own, with the prompt file as standard
// input, the time limit of the turn and its output kept as the transcript. It reads the agent's final message as a reply
// with questions (`reply.ts`) and returns them validated: the driver never parses the message. An adapter with a
// minimum version has its agent's version read by `unsupported`, which refuses an older agent, or one whose version
// cannot be read. The driver asks it before a run's first step and before a resume or an answer goes on; a turn reads
// no version, so a read that fails once mid-run cannot end a run whose agent passed.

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

export function createAgentPort(env: NodeJS.ProcessEnv, main: string | null = null): AgentPort {
  // Read when the port is made, before any turn runs: a package without the file fails there, not after an agent's turn.
  const replySchema = loadReplySchema();
  return {
    unsupported: async ({ adapter: name, cwd, output, beforeTurn }) => {
      const adapter = adapterFor(name);
      if (adapter === null) return unknownAdapter(name);
      // In a linked worktree a CLI can also take project settings from the main checkout.
      const here = projectSettingsProblem(name, cwd);
      if (here !== null) return here;
      if (main !== null && main !== cwd) {
        const there = projectSettingsProblem(name, main);
        if (there !== null) return `in the main checkout, ${there}`;
      }
      return beforeTurn ? null : versionRefusal(adapter, env, cwd, output);
    },
    run: async (request) => {
      const adapter = adapterFor(request.adapter);
      if (adapter === null) return failed(unknownAdapter(request.adapter));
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
      let outcome: Awaited<ReturnType<typeof runStep>>;
      try {
        outcome = await runStep({
          who: "the agent",
          say: request.output,
          argv: adapter.argv({
            command: request.command,
            promptPath: request.promptPath,
            cwd: request.cwd,
            model: request.model,
          }),
          cwd: request.cwd,
          env: agentEnv(env),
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
        });
      } finally {
        closeSync(stdin);
      }
      if ("spawnError" in outcome) return failed(outcome.spawnError);
      const { finalMessage, usage } = reader === null ? NOTHING_READ : reader.result();
      return {
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        finalMessage,
        questions: questionsOf(finalMessage, replySchema),
        untestable: untestableOf(finalMessage, replySchema),
        usage,
        transcriptPath: outcome.transcript,
        // The turn is paid for: how it ended is kept, for a run that goes on once none of it runs any more.
        ...(outcome.left !== undefined && { left: outcome.left }),
      };
    },
  };
}

function unknownAdapter(name: string): string {
  return `unknown agent adapter ${JSON.stringify(name)}`;
}

/** Why the agent `adapter` starts is not one it starts, or null when it is, or when the adapter has no minimum. */
async function versionRefusal(
  adapter: Adapter,
  env: NodeJS.ProcessEnv,
  cwd: string,
  output: (chunk: string) => void,
): Promise<string | null> {
  if (adapter.version === null) return null;
  return versionProblem(adapter.version, await readVersion(adapter.version, env, cwd, output));
}

/**
 * Runs the version command in a process group of its own, with no standard input and a time limit, and keeps the first
 * `VERSION_LINES` lines it printed. Its standard error goes to the run's output. It is no step: its process id is not
 * recorded.
 */
async function readVersion(
  requirement: VersionRequirement,
  env: NodeJS.ProcessEnv,
  cwd: string,
  output: (chunk: string) => void,
): Promise<VersionRead> {
  const lines: (string | null)[] = [];
  const outcome = await runStep({
    who: JSON.stringify(requirement.argv.join(" ")),
    say: output,
    argv: requirement.argv,
    cwd,
    env: agentEnv(env),
    stdin: "ignore",
    output,
    echoStdout: false,
    onStart: () => {},
    onStdoutLine: (printed) => {
      if (lines.length < VERSION_LINES) lines.push(printed);
    },
    // A line too long to keep still counts toward VERSION_LINES: a version past the tenth line is not read.
    onStdoutLineDropped: () => {
      if (lines.length < VERSION_LINES) lines.push(null);
    },
    maxLineChars: VERSION_LINE_CHARS,
    timeoutMs: VERSION_TIMEOUT_MS,
  });
  const { left } = outcome;
  if (left !== undefined) return { outcome: { spawnError: left.why, timedOut: false, transcript: null }, lines };
  return { outcome, lines };
}

/** What a turn says when its output is not read, or it never ran: no final message, and a usage that is not known. */
const NOTHING_READ: AgentOutput = { finalMessage: null, usage: "unknown" };

function failed(spawnError: string): AgentResult {
  return { spawnError, timedOut: false, ...NOTHING_READ, questions: null, untestable: false, transcriptPath: null };
}
