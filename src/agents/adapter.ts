import type { Usage } from "../driver/state.js";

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
