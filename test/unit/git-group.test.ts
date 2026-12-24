// Which process group the driver kills once a git of its commit has ended (CORE-1379): runProcess runs each of them
// (CORE-1546). `process.kill` is a stand-in here: a kill of the wrong group would end the test runner, and the shell
// pipeline it runs in. So is git, a child process that ends when the test says so.
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ProcessOutcome, runProcess } from "../../src/process.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

/** Shorter than the while the driver waits for the output of a git that has ended to close. */
const LIMIT_MS = 1_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const refused = (code: string): Error => Object.assign(new Error(`kill ${code}`), { code });

/** Stands in for `process.kill`: `code` is what the system refuses with, null for a signal that is sent. */
const standIn = (code: string | null) =>
  vi.spyOn(process, "kill").mockImplementation(() => {
    if (code !== null) throw refused(code);
    return true;
  });

/** Runs a git of a commit whose process id is `pid`, undefined for one that did not start, as src/git.ts does. */
function startGit(pid: number | undefined): { git: EventEmitter; ended: Promise<ProcessOutcome> } {
  const stderr = new PassThrough();
  const git = Object.assign(new EventEmitter(), {
    pid,
    stdout: null,
    stderr,
    stdio: [null, null, stderr, new PassThrough()],
  });
  vi.mocked(spawn).mockReturnValue(git as unknown as ChildProcess);
  const ended = runProcess({
    argv: ["git", "commit"],
    cwd: "/",
    env: {},
    stdin: "ignore",
    stdout: 1,
    output: () => {},
    onStart: () => {},
    ownGroup: true,
    timeoutMs: LIMIT_MS,
  });
  if (pid !== undefined) git.emit("spawn");
  return { git, ended };
}

test("what is left in the group git led is killed", async () => {
  const kill = standIn(null);
  const { git, ended } = startGit(4321);
  expect(kill).not.toHaveBeenCalled();
  git.emit("exit", 0, null);
  expect(kill.mock.calls).toEqual([[-4321, "SIGKILL"]]);
  git.emit("close");
  expect(await ended).toMatchObject({ exitCode: 0, timedOut: false });
});

// The driver goes on once git's output is closed, or a while after git ended, when a process its filter left holds it open.
test.each([
  ["of the same user", null],
  ["of another user", "EPERM"],
])("a later process %s that was given git's id leads a group that is not git's: nothing is killed", async (_, code) => {
  standIn(null);
  const { git, ended } = startGit(4321);
  git.emit("exit", 0, null);
  const later = standIn(code);
  later.mockClear();
  // Past that while, and past the commit's limit.
  await vi.advanceTimersByTimeAsync(2 * LIMIT_MS);
  expect(await ended).toMatchObject({ exitCode: 0, timedOut: false });
  git.emit("close");
  expect(later).not.toHaveBeenCalled();
});

test("a git that did not start, which has no process id, has no group: the driver's own is not killed", async () => {
  const kill = standIn(null);
  const { git, ended } = startGit(undefined);
  git.emit("error", new Error("spawn /bin/sh ENOENT"));
  await vi.advanceTimersByTimeAsync(2 * LIMIT_MS);
  expect(await ended).toMatchObject({ spawnError: "spawn /bin/sh ENOENT" });
  expect(kill).not.toHaveBeenCalled();
});

test("a group nothing is left in is no error", async () => {
  standIn("ESRCH");
  const { git, ended } = startGit(4321);
  git.emit("exit", 0, null);
  git.emit("close");
  expect(await ended).toMatchObject({ exitCode: 0, timedOut: false });
});

// Node takes a signal when it arrives and calls its listeners on a later turn of the event loop: `emit` is that call.
test("a signal that arrives as a process ends, and that Node hands on after it, stops the driver", async () => {
  const kill = standIn(null);
  const { git, ended } = startGit(4321);
  git.emit("exit", 0, null);
  git.emit("close");
  process.emit("SIGTERM", "SIGTERM");
  expect(kill.mock.calls).toEqual([
    [-4321, "SIGKILL"],
    [process.pid, "SIGTERM"],
  ]);
  await ended;
  expect(process.listenerCount("SIGTERM")).toBe(0);
});
