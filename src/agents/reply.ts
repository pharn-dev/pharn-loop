import { readFileSync } from "node:fs";
import { type Schema, validate } from "../config.js";
import { asObject } from "./adapter.js";

// The reply a build turn may give instead of a change: its whole final message, read as one JSON object valid against
// `schema/pharn-loop-reply.v1.json`. The message is read whole, as `JSON.parse` takes it: white space around the object
// is allowed, and nothing else is. A code fence, a sentence before or after it, or a question in prose is not a reply,
// and nothing is searched for in the text. The driver gets the validated questions and decides from them and git alone.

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
  if (finalMessage === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(finalMessage);
  } catch {
    return null;
  }
  const reply = asObject(value);
  if (reply === null || validate(schema, reply, "").length > 0) return null;
  const { questions } = reply;
  return Array.isArray(questions) ? questions.map(String) : null;
}
