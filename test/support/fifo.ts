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

/** Lets go each reader of the FIFO at `path`, as plantFifo does, once 10 seconds have passed: for one that is made meanwhile. */
export function letGoOf(path: string): void {
  const letsGo = 'sleep 10; while [ -p "$1" ]; do : > "$1"; done';
  const child = spawn("/bin/sh", ["-c", letsGo, "sh", path], { stdio: "ignore", detached: true });
  child.unref();
  onTestFinished(() => {
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch {
      // The FIFO is gone, and it ended.
    }
  });
}
