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
    const message = error instanceof Error ? error.message : String(error);
    return usageError(io, message);
  }
  if (parsed.values.version) {
    io.stdout(`${version}\n`);
    return EXIT_OK;
  }
  if (parsed.values.help) {
    io.stdout(HELP);
    return EXIT_OK;
  }
  const [command] = parsed.positionals;
  if (command !== undefined) {
    // The argument is shown as a JSON string, so control characters in it reach the terminal as text.
    return usageError(io, `unknown command ${JSON.stringify(command)}`);
  }
  return usageError(io, "no command given");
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
