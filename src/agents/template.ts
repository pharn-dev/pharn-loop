import type { Adapter } from "./adapter.js";

// Any other headless agent: a command line run with `sh -c`. `{prompt_file}` stands for the path of the file that holds
// the prompt and `{cwd}` for the run's worktree. They become the shell's positional parameters "$1" and "$2", so a path
// is never quoted into the command text. The prompt is also the command's standard input. The driver cannot limit what
// such an agent reaches, and reads neither a final message nor a usage from it.

export const PLACEHOLDERS = { "{prompt_file}": '"$1"', "{cwd}": '"$2"' } as const;

/** The template with each placeholder replaced by its positional parameter. */
export function expandTemplate(template: string): string {
  let expanded = template;
  for (const [placeholder, parameter] of Object.entries(PLACEHOLDERS)) {
    expanded = expanded.replaceAll(placeholder, parameter);
  }
  return expanded;
}

export const template: Adapter = {
  argv: ({ command, promptPath, cwd }) => ["sh", "-c", expandTemplate(command), "sh", promptPath, cwd],
  parse: () => ({ finalMessage: null, usage: "unknown" }),
  transcriptStderr: true,
};
