// How text from outside (arguments, files, git output) is shown: as text, never as terminal control sequences.

/** Replaces each C0 and C1 control character and DEL with its `\uXXXX` escape, so text from outside is shown as text. */
export function escapeControlCharacters(text: string): string {
  let escaped = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    escaped += isControl ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return escaped;
}

/**
 * `text` as a JSON string, its control characters escaped. JSON.stringify escapes only C0 controls, so DEL and C1
 * controls are escaped after it.
 */
export function shown(text: string): string {
  return escapeControlCharacters(JSON.stringify(text));
}
