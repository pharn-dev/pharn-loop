import type { Adapter } from "./adapter.js";

// Any other headless agent: a command line run with `sh -c`. `{prompt_file}` stands for the path of the file that holds
// the prompt, `{cwd}` for the run's worktree and `{model}` for the model the run asks for. They become the shell's
// positional parameters $1, $2 and $3, so a path or a model is never quoted into the command text. A placeholder may be
// written bare, in double quotes or in single quotes: each becomes the parameter quoted as one word where it stands. The
// command line gives a template a model only when it has `{model}`, and refuses a `{model}` without a model; the agent
// port refuses a run whose state says otherwise. So $3 is set exactly when the template uses it. The prompt is also the
// command's standard input. The driver cannot limit what such an agent reaches, and reads neither a final message nor
// a usage from it.

export const PLACEHOLDERS = { "{prompt_file}": "1", "{cwd}": "2", "{model}": "3" } as const;
export type Placeholder = keyof typeof PLACEHOLDERS;
const NAMES = Object.keys(PLACEHOLDERS) as Placeholder[];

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
  return scan(template).expanded;
}

/** True when `template` names `placeholder` outside a comment: where the shell would get its parameter. */
export function namesPlaceholder(template: string, placeholder: Placeholder): boolean {
  return scan(template).names.has(placeholder);
}

/** The template expanded as `expandTemplate` says, and the placeholders it replaced. */
function scan(template: string): { expanded: string; names: Set<Placeholder> } {
  let expanded = "";
  const names = new Set<Placeholder>();
  const contexts: Context[] = [];
  let index = 0;
  // Where the last escaped character ends: an escaped space or `;` is part of a word, so a `#` after it starts none.
  let escapedEnd = -1;
  while (index < template.length) {
    const top = contexts.at(-1);
    const char = template.charAt(index);
    const quoted = top === "'" || top === '"';
    const wordStart = index === 0 || (escapedEnd !== index && BEFORE_A_WORD.includes(template.charAt(index - 1)));
    if (char === "#" && !quoted && wordStart) {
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
      names.add(name);
      index += name.length;
      continue;
    }
    let length = 1;
    if (top === "'") {
      if (char === "'") contexts.pop();
    } else if (char === "\\") {
      length = 2; // An escaped character is taken as it is.
      escapedEnd = index + 2;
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
  return { expanded, names };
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
  // The model is $3 only when the run asks for one: without it the shell gets the two parameters it always got.
  argv: ({ command, promptPath, cwd, model }) => [
    "sh",
    "-c",
    expandTemplate(command),
    "sh",
    promptPath,
    cwd,
    ...(model === null ? [] : [model]),
  ],
  reader: null,
  transcriptStderr: true,
  version: null,
};
