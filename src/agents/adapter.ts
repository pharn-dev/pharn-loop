import type { Usage } from "../driver/state.js";
import { isNewer } from "../init/semver.js";
import type { ProcessOutcome } from "../process.js";

// What an adapter is: how to start one headless session of an agent, and how to read its result from what it printed.

export interface AdapterRequest {
  /** The agent as the run names it: for a command template, the template. */
  command: string;
  promptPath: string;
  cwd: string;
  /** The model the run asks for, or null to leave the agent's own choice. */
  model: string | null;
}

/** What an agent's output says of its turn. */
export interface AgentOutput {
  finalMessage: string | null;
  usage: Usage;
}

/**
 * Reads an agent's standard output one JSON event at a time and keeps only what the result needs, so the output of a
 * long session is never held whole.
 */
export interface OutputReader {
  /** One line of the output that is a JSON object. Never throws. */
  event: (event: Record<string, unknown>) => void;
  /** The final message and the usage, from the events read so far. */
  result: () => AgentOutput;
}

export interface Adapter {
  /** The program and its arguments. The prompt is never one of them: it is the standard input, or a file named here. */
  argv: (request: AdapterRequest) => [string, ...string[]];
  /** A reader for one session's standard output, or null for an agent whose output says neither message nor usage. */
  reader: (() => OutputReader) | null;
  /** True when standard error goes to the transcript too: an agent whose standard output is not a structured stream. */
  transcriptStderr: boolean;
  /** The oldest version of the agent the adapter starts, and how to read it; null when the adapter does not check. */
  version: VersionRequirement | null;
}

/** What an adapter needs of its agent's version: the oldest one whose flags and settings it was checked against. */
export interface VersionRequirement {
  /** The agent as messages name it. */
  name: string;
  /** The command that prints the version. It starts no session and calls no model. */
  argv: readonly [string, ...string[]];
  /** The exact version one line the command printed gives, or null when the line gives none. */
  parse: (line: string) => string | null;
  /** The oldest version the adapter starts: an exact version. */
  minimum: string;
  /** The command that updates the agent, named when its version is too old. */
  update: string;
}

/** How long the version command may take. */
export const VERSION_TIMEOUT_MS = 30_000;

/** How many lines of the version command's standard output are read: the version may follow a notice. */
export const VERSION_LINES = 10;

/** The longest line of the version command's standard output that is read, in characters. */
export const VERSION_LINE_CHARS = 1024;

/**
 * How the version command ended, and the first `VERSION_LINES` lines of its standard output: null for a line longer
 * than `VERSION_LINE_CHARS`, which is not kept but counts.
 */
export interface VersionRead {
  outcome: ProcessOutcome;
  lines: readonly (string | null)[];
}

/** The most characters of a line that is not a version that a refusal quotes. */
const QUOTED_CHARS = 100;

/** Why `read` is not a version of the agent the adapter starts, or null when it is: at or above the minimum. */
export function versionProblem(requirement: VersionRequirement, read: VersionRead): string | null {
  const command = JSON.stringify(requirement.argv.join(" "));
  const unreadable = `cannot read ${requirement.name}'s version: `;
  const { outcome } = read;
  if ("spawnError" in outcome) return `${unreadable}${outcome.spawnError}`;
  if (outcome.timedOut) return `${unreadable}${command} was killed at its limit of ${VERSION_TIMEOUT_MS / 1000}s`;
  // A shell exits 127 for a program it cannot find, 126 for one it found and cannot run. The agent's own launcher may
  // exit 127 for a program it starts, such as node, so the first message names both.
  if (outcome.exitCode === 127) {
    return `${unreadable}${command} exited 127: ${requirement.argv[0]}, or a program it starts, was not found`;
  }
  if (outcome.exitCode === 126) {
    return `${unreadable}${command} exited 126: ${requirement.argv[0]} was found and cannot be run`;
  }
  if (outcome.exitCode !== 0) return `${unreadable}${command} exited ${outcome.exitCode}`;
  const [first] = read.lines;
  if (first === undefined) return `${unreadable}${command} printed nothing`;
  // The first line that gives a version: a notice printed before it is passed over.
  const version =
    read.lines.map((line) => (line === null ? null : requirement.parse(line))).find((parsed) => parsed !== null) ??
    null;
  if (version === null) {
    const quoted =
      first === null
        ? `a first line of more than ${VERSION_LINE_CHARS} characters`
        : JSON.stringify(first.slice(0, QUOTED_CHARS));
    return `${unreadable}${command} printed ${quoted}`;
  }
  if (isNewer(requirement.minimum, version)) {
    return (
      `${requirement.name} ${version} is older than ${requirement.minimum}, the oldest version this pharn-loop starts: ` +
      `update it with ${requirement.update}`
    );
  }
  return null;
}

/** `line` as a JSON object, or null when it is not one. */
export function jsonObject(line: string): Record<string, unknown> | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return asObject(value);
}

/** Each line of `text` that is a JSON object, in order. Other lines are skipped. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const object = jsonObject(line);
    if (object !== null) objects.push(object);
  }
  return objects;
}

/** What `reader` makes of `stdout`, an output that is already whole. */
export function readAll(reader: OutputReader, stdout: string): AgentOutput {
  for (const event of jsonLines(stdout)) reader.event(event);
  return reader.result();
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `value` when it is a count of tokens: an integer, 0 or more. */
export function tokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

/** `value` when it is an amount: a finite number, 0 or more. */
export function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** `total` plus `count`, or null once either is not known. */
export function sum(total: number | null, count: number | null): number | null {
  return total === null || count === null ? null : total + count;
}
