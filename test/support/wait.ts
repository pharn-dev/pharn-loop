import { setTimeout as sleep } from "node:timers/promises";

/** Polls `condition` every 20 ms until it is true. Fails after `timeoutMs`, naming `what` it waited for. */
export async function waitFor(condition: () => boolean, what = "the condition", timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(20);
  }
}
