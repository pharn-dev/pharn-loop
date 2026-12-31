// Quoting for sh, for the command lines the gate builds itself: never for text from the task or an agent. Also for a
// command shown to a person to run, such as the push `clean` names, where a path an agent chose is shown as one word.

/** `word` as one word for sh: as it is when it holds only safe characters, else in single quotes. */
export function shellWord(word: string): string {
  if (word !== "" && /^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The characters a word may hold outside quotes: those `shellWord` leaves unquoted. */
const PLAIN = /[\w@%+=:,./-]/;

/** A first word that sets a variable: sh would set it, and a program started by name would be that word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A first word that sh runs itself: a program started by that name is not found, or is another one (`exec vitest run`). */
const RUN_BY_SH: ReadonlySet<string> = new Set([".", "builtin", "command", "eval", "exec", "source", "time"]);

/**
 * The words of `command` when it is one simple command that sh runs as it stands: words of the characters `shellWord`
 * leaves unquoted, in single quotes, in double quotes with nothing sh expands there, or escaped one character at a time
 * outside quotes; null for anything else. A second command (`&&`, `;`, `|`), a redirection, a variable, a command
 * substitution, a glob, a tilde, a comment, a line break outside quotes, an unclosed quote, a first word that sets a
 * variable, one that sh runs itself, such as `exec`, or no word at all: sh would do something a program started with these
 * words would not. It reads the gate's own commands, never text from the task or an agent.
 */
export function simpleWords(command: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let at = 0; at < command.length; at++) {
    const char = command[at] as string;
    if (char === " " || char === "\t") {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (char === "'") {
      const end = command.indexOf("'", at + 1);
      if (end === -1) return null;
      word = (word ?? "") + command.slice(at + 1, end);
      at = end;
      continue;
    }
    if (char === '"') {
      const end = command.indexOf('"', at + 1);
      if (end === -1) return null;
      const inside = command.slice(at + 1, end);
      if (/[\\$`!\n]/.test(inside)) return null;
      word = (word ?? "") + inside;
      at = end;
      continue;
    }
    if (char === "\\") {
      const escaped = command[at + 1];
      if (escaped === undefined || escaped === "\n") return null;
      word = (word ?? "") + escaped;
      at += 1;
      continue;
    }
    if (!PLAIN.test(char)) return null;
    word = (word ?? "") + char;
  }
  if (word !== null) words.push(word);
  if (words.length === 0) return null;
  // An assignment's name is unquoted, so it is read from the command as written: `'A'=b` sets nothing, `A='b c'` does.
  if (ASSIGNMENT.test(command.replace(/^[ \t]+/, ""))) return null;
  if (RUN_BY_SH.has(words[0] as string)) return null;
  return words;
}
