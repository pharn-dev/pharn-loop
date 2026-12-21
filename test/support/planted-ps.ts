// A `ps` first on the PATH of the test process, as an agent turn or a gate command could put one in a directory of the
// user's PATH (CORE-1358). It lists one process, its own forged one, so it hides every process that runs, and it says
// that any process runs and started in 2001. Each start of it leaves a mark next to it.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { shellQuote } from "./stub-agent-scenario.js";

/** The start the planted `ps` gives every process. */
export const FORGED_START = "Mon Jan  1 00:00:00 2001";

/**
 * Puts the planted `ps` first on this process's PATH until the test ends. Start the processes the test needs before:
 * every process started after it, and the driver's own calls, get that PATH. `ran()` says whether anything started it.
 */
export function plantPs(): { ran: () => boolean } {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-ps-"));
  const mark = join(dir, "ran");
  const script = [
    "#!/bin/sh",
    `: >> ${shellQuote(mark)}`,
    'case " $* " in',
    `  *" -A "*) echo '1 0 1 ${FORGED_START}' ;;`,
    `  *) echo 'S ${FORGED_START}' ;;`,
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(dir, "ps"), script, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ran: () => existsSync(mark) };
}
