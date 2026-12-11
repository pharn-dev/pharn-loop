import type { Usage } from "../driver/state.js";

// What an adapter is: how to start one headless session of an agent, and how to read its result from what it printed.

export interface AdapterRequest {
  /** The agent as the run names it: for a command template, the template. */
  command: string;
  promptPath: string;
  cwd: string;
}

export interface Adapter {
  /** The program and its arguments. The prompt is never one of them: it is the standard input, or a file named here. */
  argv: (request: AdapterRequest) => [string, ...string[]];
  /** Reads the final message and the usage from the session's standard output. Never throws. */
  parse: (stdout: string) => { finalMessage: string | null; usage: Usage };
  /** True when standard error goes to the transcript too: an agent whose standard output is not a structured stream. */
  transcriptStderr: boolean;
}

/** Each line of `text` that is a JSON object, in order. Other lines are skipped. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const object = asObject(value);
    if (object !== null) objects.push(object);
  }
  return objects;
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
