// How text from outside (arguments, files, git output) is shown: as text, never as terminal control sequences.

/**
 * True when the character at the start of `char` is a C0 or C1 control character, DEL, a line or paragraph separator, a
 * control that shows what follows in the other direction (U+202A to U+202E, U+2066 to U+2069), or a lone surrogate: a byte
 * of a path that is not UTF-8, as pathText keeps it. Not U+200E, U+200F or U+061C, which honest right-to-left text uses.
 */
function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    (char.length === 1 && code >= 0xd800 && code <= 0xdfff)
  );
}

/** Replaces each character that isControl names with its `\uXXXX` escape, so text from outside is shown as text. */
export function escapeControlCharacters(text: string): string {
  let escaped = "";
  for (const char of text) {
    escaped += isControl(char) ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}` : char;
  }
  return escaped;
}

/**
 * `text` as one line of pharn-loop's own on standard error. A line break in it is escaped too: what git or the system said
 * can hold a name an agent turn chose, or what a program of the turn's printed, and is not to look like a line of ours.
 */
export function ownLine(text: string): string {
  return `pharn-loop: ${escapeControlCharacters(text)}\n`;
}

/** True when `text` holds a character `escapeControlCharacters` escapes. */
export function holdsControlCharacter(text: string): boolean {
  for (const char of text) if (isControl(char)) return true;
  return false;
}

/** `text` as JSON, each character that is not printable ASCII as its escape: two names that look the same are told apart. */
export function shownInAscii(text: string): string {
  const asEscape = (unit: string): string => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return JSON.stringify(text).replace(/[^\x20-\x7e]/g, asEscape);
}

/**
 * `text` as a JSON string, its control characters escaped. JSON.stringify escapes only C0 controls and lone surrogates,
 * so the others are escaped after it.
 */
export function shown(text: string): string {
  return escapeControlCharacters(JSON.stringify(text));
}
