import type { Adapter } from "./adapter.js";

// Any other headless agent: a command line run with `sh -c`. `{prompt_file}` stands for the path of the file that holds
// the prompt and `{cwd}` for the run's worktree. They become the shell's positional parameters $1 and $2, so a path is
// never quoted into the command text. A placeholder may be written bare, in double quotes or in single quotes: each
// becomes the parameter quoted as one word where it stands. The prompt is also the command's standard input. The driver
// cannot limit what such an agent reaches, and reads neither a final message nor a usage from it.

export const PLACEHOLDERS = { "{prompt_file}": "1", "{cwd}": "2" } as const;
const NAMES = Object.keys(PLACEHOLDERS) as (keyof typeof PLACEHOLDERS)[];

/** Where the scan is: in single quotes, double quotes, a `$(...)`, a `(...)` or a backquoted command, or none of them. */
type Context = "'" | '"' | "$(" | "(" | "`";

/** The characters after which a `#` starts a word, and so a comment. */
const BEFORE_A_WORD = " \t\n;&|()";

/**
 * The template with each placeholder replaced by its positional parameter, quoted for where it stands: `"${1}"` bare,
 * `${1}` inside double quotes, and `'"${1}"'` inside single quotes, which closes them around the parameter. A
 * `$(...)` or a backquoted command starts a quoting of its own, as the shell parses it. A `(...)` outside quotes is
 * counted, so that its `)` does not end a `$(...)` around it, and a comment is copied as it is to the end of its line.
 * The scan is not a shell parser: docs/LIMITS.md says what it does not follow.
 */
export function expandTemplate(template: string): string {
  let expanded = "";
  const contexts: Context[] = [];
  let index = 0;
  while (index < template.length) {
    const top = contexts.at(-1);
    const char = template.charAt(index);
    const quoted = top === "'" || top === '"';
    if (char === "#" && !quoted && (index === 0 || BEFORE_A_WORD.includes(template.charAt(index - 1)))) {
      // A comment: an apostrophe in it opens no quote, and a placeholder in it is not a path to pass.
      const end = commentEnd(template, index, top === "`");
      expanded += template.slice(index, end);
      index = end;
      continue;
    }
    const name = NAMES.find((placeholder) => template.startsWith(placeholder, index));
    if (name !== undefined) {
      const parameter = `\${${PLACEHOLDERS[name]}}`;
      expanded += top === '"' ? parameter : top === "'" ? `'"${parameter}"'` : `"${parameter}"`;
      index += name.length;
      continue;
    }
    let length = 1;
    if (top === "'") {
      if (char === "'") contexts.pop();
    } else if (char === "\\") {
      length = 2; // An escaped character is taken as it is.
    } else if (template.startsWith("$(", index)) {
      contexts.push("$(");
      length = 2;
    } else if (char === "`") {
      if (top === "`") contexts.pop();
      else contexts.push("`");
    } else if (top === '"') {
      if (char === '"') contexts.pop();
    } else if (char === "(") {
      contexts.push("(");
    } else if (char === ")" && (top === "$(" || top === "(")) {
      contexts.pop();
    } else if (char === "'" || char === '"') {
      contexts.push(char);
    }
    expanded += template.slice(index, index + length);
    index += length;
  }
  return expanded;
}

/** Where the comment that starts at `start` ends: at the end of its line, or at the backquote that closes its command. */
function commentEnd(template: string, start: number, inBackquotes: boolean): number {
  let end = start;
  while (end < template.length) {
    const char = template.charAt(end);
    if (char === "\n" || (inBackquotes && char === "`")) break;
    end++;
  }
  return end;
}

export const template: Adapter = {
  argv: ({ command, promptPath, cwd }) => ["sh", "-c", expandTemplate(command), "sh", promptPath, cwd],
  reader: null,
  transcriptStderr: true,
};
