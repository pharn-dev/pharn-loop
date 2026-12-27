// What the gits of one commit of a turn share: one limit, and one hold on the signals that stop the driver (CORE-1546).
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createGit } from "../../src/git.js";
import { type ProcessOutcome, type ProcessSpec, runProcess } from "../../src/process.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

/** Called once each git has ended, before the driver goes on. */
let ended: (spec: ProcessSpec) => void = () => {};

vi.mock("../../src/process.js", async (original) => {
  const real = await original<typeof import("../../src/process.js")>();
  return {
    ...real,
    runProcess: vi.fn(async (spec: ProcessSpec): Promise<ProcessOutcome> => {
      const outcome = await real.runProcess(spec);
      ended(spec);
      return outcome;
    }),
  };
});

beforeEach(() => {
  vi.mocked(runProcess).mockClear();
});

/** A repository whose turn changed a file behind a filter that is not `required`: its commit takes several gits. */
function changed() {
  const repo = createFixtureRepo({ ".gitattributes": "*.key filter=x\n", "a.key": "a\n" });
  onTestFinished(repo.cleanup);
  repo.git("config", "filter.x.clean", "tr a-z A-Z");
  const file = join(repo.dir, "a.key");
  writeFileSync(file, "secret\n");
  utimesSync(file, 1_577_880_000, 1_577_880_000);
  return { repo, git: createGit(repo.env) };
}

test("each git gets what is left of the commit's limit, not a limit of its own", async () => {
  const { repo, git } = changed();
  const limitMs = 3_600_000;
  await git.commitAll(repo.dir, "turn", undefined, undefined, limitMs);

  const limits = vi.mocked(runProcess).mock.calls.map(([spec]) => spec.timeoutMs ?? Number.POSITIVE_INFINITY);
  expect(limits.length).toBeGreaterThan(3);
  expect(limits[0]).toBeLessThanOrEqual(limitMs);
  // A process takes more than a millisecond.
  for (const [at, limit] of limits.entries()) if (at > 0) expect(limit).toBeLessThan(limits[at - 1] ?? 0);
});

test("a signal between two gits stops the driver, and after the last one the driver listens for none", async () => {
  const { repo, git } = changed();
  const listening = process.listenerCount("SIGTERM");
  // The driver's own process goes on: a stand-in takes the signal it sends itself.
  const own: unknown[] = [];
  const kill = process.kill.bind(process);
  const stopped = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== process.pid) return kill(pid, signal);
    own.push(signal);
    return true;
  });
  onTestFinished(() => stopped.mockRestore());
  let gits = 0;
  ended = () => {
    gits += 1;
    // Node hands a signal that arrived as git ended to the listeners there are now.
    if (gits === 2) process.emit("SIGTERM", "SIGTERM");
  };
  onTestFinished(() => {
    ended = () => {};
  });

  await git.commitAll(repo.dir, "turn");

  expect(gits).toBeGreaterThan(3);
  expect(own).toEqual(["SIGTERM"]);
  // The one the commit holds: a git with a hold of its own would get each signal twice, and the second kills at once.
  const holds = new Set(vi.mocked(runProcess).mock.calls.map(([spec]) => spec.signals));
  expect([...holds]).toEqual([expect.objectContaining({ forward: null })]);
  expect(process.listenerCount("SIGTERM")).toBe(listening);
});

test("a signal while the driver reads what the turn left alone removes the index and the objects of that read before the driver stops (CORE-1532)", async () => {
  const { repo, git } = changed();
  const kill = process.kill.bind(process);
  let scratch = "";
  const there: boolean[] = [];
  // The driver's own process goes on: a stand-in takes the signal it sends itself, and says what is there then.
  const stopped = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== process.pid) return kill(pid, signal);
    there.push(existsSync(scratch));
    return true;
  });
  onTestFinished(() => stopped.mockRestore());
  ended = (spec) => {
    const objects = spec.env?.GIT_OBJECT_DIRECTORY;
    if (scratch !== "" || objects === undefined) return;
    scratch = dirname(objects);
    there.push(existsSync(scratch));
    process.emit("SIGTERM", "SIGTERM");
  };
  onTestFinished(() => {
    ended = () => {};
  });

  // A driver that did stop would not go on to this.
  await expect(git.commitAll(repo.dir, "turn")).rejects.toThrow();
  expect(there).toEqual([true, false]);
});

test("a signal while the turn's files are staged puts the index back as the turn left it before the driver stops (CORE-1614)", async () => {
  const { repo, git } = changed();
  const listed = (): string => repo.git("ls-files", "--stage", "-v");
  const before = listed();
  const kill = process.kill.bind(process);
  const seen: string[] = [];
  // The driver's own process goes on: a stand-in takes the signal it sends itself, and says what is staged then.
  const stopped = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid !== process.pid) return kill(pid, signal);
    seen.push(listed());
    return true;
  });
  onTestFinished(() => stopped.mockRestore());
  ended = (spec) => {
    if (seen.length > 0 || !spec.argv.includes("--assume-unchanged")) return;
    seen.push(listed());
    process.emit("SIGTERM", "SIGTERM");
  };
  onTestFinished(() => {
    ended = () => {};
  });

  // A driver that did stop would not go on from this.
  await git.commitAll(repo.dir, "turn").catch(() => {});
  expect(seen[0]).not.toBe(before);
  expect(seen[1]).toBe(before);
});
