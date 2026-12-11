// Quoting for sh, for the command lines the gate builds itself: never for text from the task or an agent.

/** `word` as one word for sh: as it is when it holds only safe characters, else in single quotes. */
export function shellWord(word: string): string {
  if (word !== "" && /^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}
