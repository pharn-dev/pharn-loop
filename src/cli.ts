import { parseArgs } from "node:util";
import { version } from "./version.js";

/** Where the command line writes. The binary passes process.stdout and process.stderr; tests pass collectors. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Exit codes: 0 done, 2 the command line was not understood. */
export const EXIT_OK = 0;
export const EXIT_USAGE = 2;

// Lists only what is built. A command appears here in the pull request that adds its code and its test.
export const HELP = `pharn-loop: a task in, a green branch out, checked by a gate the agent cannot game.

The loop is not built yet. There is no command besides these options.

Usage:
  pharn-loop --help       Show this help.
  pharn-loop --version    Print the version.

https://github.com/pharn-dev/pharn-loop
`;

/** Runs the command line and returns the exit code. Writes only through io. */
export function main(argv: readonly string[], io: Io): number {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    // The parser's message quotes the argument as typed, so its control characters are escaped first.
    const message = error instanceof Error ? error.message : String(error);
    return usageError(io, escapeControlCharacters(message));
  }
  // An unknown command is an error even next to --help or --version: no command exists yet.
  const [command] = parsed.positionals;
  if (command !== undefined) {
    // Shown as a JSON string. JSON.stringify escapes only C0 controls, so DEL and C1 controls are escaped after it.
    return usageError(io, `unknown command ${escapeControlCharacters(JSON.stringify(command))}`);
  }
  if (parsed.values.version) {
    io.stdout(`${version}\n`);
    return EXIT_OK;
  }
  if (parsed.values.help) {
    io.stdout(HELP);
    return EXIT_OK;
  }
  return usageError(io, "no command given");
}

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

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
    strict: true,
  });
}

function usageError(io: Io, message: string): number {
  io.stderr(`pharn-loop: ${message}\n\n${HELP}`);
  return EXIT_USAGE;
}
