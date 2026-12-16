import { readFileSync } from "node:fs";
import { type Schema, validate } from "../config.js";
import { asObject } from "./adapter.js";

// The reply an agent turn may give instead of a change: its whole final message, read as one JSON object valid against
// `schema/pharn-loop-reply.v1.json`. The message is read whole, as `JSON.parse` takes it: white space around the object
// is allowed, and so is one code fence around all of it, ``` or ```json on the first line and ``` on the last, which
// agents put around JSON unasked. Nothing else is: a sentence before or after the object or its fence, a second fence,
// or a question in prose is not a reply, and nothing is searched for in the text. The driver gets the validated
// questions and decides from them and git alone. The test turn's reply is the same object with `untestable: true`: the
// task has no behaviour to test. The schema gained that key without changing what any v1 reply meant, so it stays v1.

/** The reply's schema, shipped with the package next to `dist/`. A breaking change gets a new file (`v2`). */
export const REPLY_SCHEMA_URL = new URL("../../schema/pharn-loop-reply.v1.json", import.meta.url);

let schemaCache: Schema | null = null;

/** The reply's schema, read once. */
export function loadReplySchema(): Schema {
  schemaCache ??= JSON.parse(readFileSync(REPLY_SCHEMA_URL, "utf8")) as Schema;
  return schemaCache;
}

/**
 * The questions of `finalMessage` when the whole message is a valid reply that asks some, else null: no message, text
 * that is not JSON, JSON that is not an object, an object the schema refuses, or one with no `questions` key.
 */
export function questionsOf(finalMessage: string | null, schema: Schema = loadReplySchema()): string[] | null {
  const reply = replyOf(finalMessage, schema);
  const questions = reply?.questions;
  return Array.isArray(questions) ? questions.map(String) : null;
}

/**
 * True when the whole of `finalMessage` is a valid reply that says the task has no behaviour to test: `untestable` is
 * true. False for anything else, as `questionsOf` reads it.
 */
export function untestableOf(finalMessage: string | null, schema: Schema = loadReplySchema()): boolean {
  return replyOf(finalMessage, schema)?.untestable === true;
}

/** The reply `finalMessage` is, valid against `schema`, or null when it is not one. */
function replyOf(finalMessage: string | null, schema: Schema): Record<string, unknown> | null {
  if (finalMessage === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(unfenced(finalMessage));
  } catch {
    return null;
  }
  const reply = asObject(value);
  if (reply === null || validate(schema, reply, "").length > 0) return null;
  return reply;
}

/**
 * The text inside the one code fence that is the whole of `message`, white space around it aside: an opening line of
 * ``` or ```json and a closing line of ```. `message` as it is when it is not exactly that.
 */
export function unfenced(message: string): string {
  const lines = message.trim().split("\n");
  if (lines.length < 3) return message;
  const opening = (lines[0] ?? "").trimEnd();
  const closing = (lines.at(-1) ?? "").trimEnd();
  if ((opening !== "```" && opening !== "```json") || closing !== "```") return message;
  const body = lines.slice(1, -1);
  // A second fence inside is not one fence around one object.
  if (body.some((line) => line.trimStart().startsWith("```"))) return message;
  return body.join("\n");
}
