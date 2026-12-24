// What the gits of one commit of a turn share: one limit (CORE-1546).
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createGit } from "../../src/git.js";
import { runProcess } from "../../src/process.js";
import { createFixtureRepo } from "../support/fixture-repo.js";

vi.mock("../../src/process.js", async (original) => {
  const real = await original<typeof import("../../src/process.js")>();
  return { ...real, runProcess: vi.fn(real.runProcess) };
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
