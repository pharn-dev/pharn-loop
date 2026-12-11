import type { Adapter } from "./adapter.js";

// Any other headless agent: a command line run with `sh -c`. `{prompt_file}` stands for the path of the file that holds
// the prompt and `{cwd}` for the run's worktree. They become the shell's positional parameters $1 and $2, so a path is
// never quoted into the command text. A placeholder may be written bare, in double quotes or in single quotes: each
// becomes the parameter quoted as one word where it stands. The prompt is also the command's standard input. The driver
// cannot limit what such an agent reaches, and reads neither a final message nor a usage from it.

export const PLACEHOLDERS = { "{prompt_file}": "1", "{cwd}": "2" } as const;
const NAMES = Object.keys(PLACEHOLDERS) as (keyof typeof PLACEHOLDERS)[];

/** Where the scan is: in single quotes, double quotes, a `$(...)` or a backquoted command, or none of them. */
type Context = "'" | '"' | "$(" | "`";

/**
 * The template with each placeholder replaced by its positional parameter, quoted for where it stands: `"${1}"` bare,
 * `${1}` inside double quotes, and `'"${1}"'` inside single quotes, which closes them around the parameter. A
 * `$(...)` or a backquoted command starts a quoting of its own, as the shell parses it.
 */
export function expandTemplate(template: string): string {
  let expanded = "";
  const contexts: Context[] = [];
  let index = 0;
  while (index < template.length) {
    const top = contexts.at(-1);
    const name = NAMES.find((placeholder) => template.startsWith(placeholder, index));
    if (name !== undefined) {
      const parameter = `\${${PLACEHOLDERS[name]}}`;
      expanded += top === '"' ? parameter : top === "'" ? `'"${parameter}"'` : `"${parameter}"`;
      index += name.length;
      continue;
    }
    const char = template.charAt(index);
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
    } else if (char === ")" && top === "$(") {
      contexts.pop();
    } else if (char === "'" || char === '"') {
      contexts.push(char);
    }
    expanded += template.slice(index, index + length);
    index += length;
  }
  return expanded;
}

export const template: Adapter = {
  argv: ({ command, promptPath, cwd }) => ["sh", "-c", expandTemplate(command), "sh", promptPath, cwd],
  parse: () => ({ finalMessage: null, usage: "unknown" }),
  transcriptStderr: true,
};
