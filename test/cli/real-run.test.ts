// What real-run.mjs writes of the run's own history (CORE-1365), started as the Real run workflow starts it, on a run of
// the stub agent. It reads the built package, which `pnpm test` builds first.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { driverRepo, fixtureRunsDir, printedRunId, runCli, WRITES_COVERAGE } from "../support/driver-harness.js";
import { stubAgentCommand, writeScenario } from "../support/stub-agent-scenario.js";

const REAL_RUN = fileURLToPath(new URL("../../measurements/real-run.mjs", import.meta.url));
const TASK = "Build the feature";

function node(script: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
}

function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-real-run-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A run of two agent turns, the first red at the gate, the second followed by `after` in the work tree. */
async function twoTurns(after: string) {
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const turn = (content: string) => ({ steps: [{ write: "feature.txt", content }] });
  const { path, cleanup } = writeScenario({ turns: [turn("bug\n"), turn("built\n")] });
  onTestFinished(cleanup);
  const agent = `${stubAgentCommand(path)} && { [ "$(cat '${path}.turn')" != 2 ] || { ${after}; }; }`;
  const gates = ["--gate", WRITES_COVERAGE, "--gate", "test ! -f feature.txt || grep -q built feature.txt"];
  const ran = await runCli(["run", TASK, "--agent-command", agent, ...gates], repo, repo.env);
  return { repo, state: join(fixtureRunsDir(repo), printedRunId(ran.stdout), "state.json") };
}

describe("real-run.mjs", { timeout: 60_000 }, () => {
  /** What `collect` writes of the run, and the row of its table that names E19. */
  async function collected(after: string) {
    const { repo } = await twoTurns(after);
    const out = join(temporaryDir(), "record.json");
    const sha256 = createHash("sha256").update(TASK, "utf8").digest("hex");
    const args = ["collect", "--repo", repo.dir, "--repository", "a/b", "--task-sha256", sha256, "--out", out];
    const ran = node(REAL_RUN, [...args, "--loop-commit", "0".repeat(40)], repo.env);
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
    const row = ran.stdout.split("\n").find((line) => line.includes("(E19)"));
    return { record: JSON.parse(readFileSync(out, "utf8")), row, out };
  }

  test("collect counts a turn that amended the commit of the turn before it", async () => {
    const { record, row } = await collected("git add --all && git commit --quiet --amend --no-edit");
    expect(record.recordVersion).toBe(3);
    expect(record.result).toMatchObject({ stop: "terminal", cause: "git-error" });
    expect(record.history).toMatchObject({
      turns: [
        { kind: "build", iteration: 1, afterTurn: false, onHistory: true },
        { kind: "fix", iteration: 2, afterTurn: true, onHistory: false },
      ],
      offHistory: 1,
      gitWrites: "not read",
    });
    expect(row).toBe("| Turns off the run's history (E19) | 1 of 2 (1 after an earlier turn) |");
  });

  test("collect counts none in an honest run, and render says an earlier record does not hold it", async () => {
    const { record, row, out } = await collected("true");
    expect(record.result.stop).toBe("green");
    expect(record.history.offHistory).toBe(0);
    expect(row).toBe("| Turns off the run's history (E19) | 0 of 2 (1 after an earlier turn) |");
    const { history: _, ...earlier } = record;
    writeFileSync(out, JSON.stringify({ ...earlier, recordVersion: 2 }));
    expect(node(REAL_RUN, ["render", out]).stdout).toContain("| Turns off the run's history (E19) | not recorded |");
  });

  test("history reads the state of another version, and a commit the clone does not hold is not known", async () => {
    const { repo, state } = await twoTurns("git reset --quiet --soft HEAD~1");
    const file = join(temporaryDir(), "state.json");
    const raw = { ...JSON.parse(readFileSync(state, "utf8")), version: 1 };
    writeFileSync(file, JSON.stringify(raw));
    const lines = () => node(REAL_RUN, ["history", "--repo", repo.dir, "--state", file]).stdout.split("\n");
    expect(lines()).toEqual([
      "build (iteration 1), the first to commit: on the run's history",
      "fix (iteration 2), after an earlier turn: off the run's history",
      "",
    ]);
    for (const step of raw.steps) if (step.kind === "build") step.commit = "0".repeat(40);
    writeFileSync(file, JSON.stringify(raw));
    expect(lines()[0]).toMatch(/^build \(iteration 1\), the first to commit: not known: /);
  });
});
