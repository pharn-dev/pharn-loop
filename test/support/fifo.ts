import { execFileSync, spawn } from "node:child_process";
import { onTestFinished } from "vitest";

/**
 * Makes a FIFO at `path`, for the test that calls it: who opens it to read waits. After 10 seconds each reader is let go,
 * so that a read of the driver with no limit fails the test and does not hold its runner, in whose process it waits.
 */
export function plantFifo(path: string): void {
  execFileSync("mkfifo", [path]);
  letGoOf(path);
}

/**
 * Lets go who waits for the FIFO at `path`, as plantFifo does, once `seconds` have passed: for one that is made meanwhile.
 * They count from this call, so give more of them to a test whose command does other work before it opens the FIFO. Opened for
 * both, it lets a writer go too, such as a git that writes a reflog, and waits for nobody; the pause lets a reader see its end.
 */
export function letGoOf(path: string, seconds = 10): void {
  const letsGo = 'sleep "$2"; while [ -p "$1" ]; do sleep 0.1 <> "$1"; sleep 0.1; done';
  const child = spawn("/bin/sh", ["-c", letsGo, "sh", path, String(seconds)], { stdio: "ignore", detached: true });
  child.unref();
  onTestFinished(() => {
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      // The FIFO is gone, and it ended.
    }
  });
}
