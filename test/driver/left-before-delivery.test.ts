// What a step left running is looked for before the driver makes the commit a green run delivers, and before it looks at
// what git shows of that commit (CORE-1534): a process still there could write to the repository between that look and the
// delivery (CORE-1533).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { isAlive } from "../../src/command-ports.js";
import { startRun } from "../../src/driver/driver.js";
import { runRefs } from "../../src/driver/ports.js";
import { createCheckPort } from "../../src/gate/pharn-guard.js";
import { driverRepo, fixturePorts, fixtureRun } from "../support/driver-harness.js";
import { letEndSoon } from "../support/let-end.js";

test("a check that leaves a process which is not told from a person's stops the run before it makes the commit to deliver", async () => {
  letEndSoon();
  const repo = driverRepo();
  onTestFinished(repo.cleanup);
  const [left, script] = ["left", "check.mjs"].map((name) => join(dirname(repo.dir), name)) as [string, string];
  onTestFinished(() => {
    const pid = existsSync(left) ? Number(readFileSync(left, "utf8")) : 0;
    if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  // It passes, at entry too. After the turn it leaves a process, which first takes off what shows whose it is.
  const drops = "ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec sleep 60";
  writeFileSync(
    script,
    `import { spawn, spawnSync } from "node:child_process"; import { writeFileSync } from "node:fs";
    if (process.argv.includes("--version")) console.log("0.0.0");
    else if (spawnSync("git", ["log", "--format=%s"], { encoding: "utf8" }).stdout.includes("(build)")) {
      const child = spawn("/bin/sh", ["-c", ${JSON.stringify(drops)}], { detached: true, stdio: "ignore" });
      writeFileSync(${JSON.stringify(left)}, String(child.pid));
      child.unref();
    }`,
  );
  const ports = fixturePorts(repo, {
    check: createCheckPort(repo.env, [process.execPath, script], join(repo.dir, ".git")),
  });
  const options = fixtureRun(repo);
  const state = await startRun(options, ports);

  expect(state.stop).toMatchObject({ stop: "terminal", cause: "check-error" });
  expect(state.steps.at(-1)).toMatchObject({ kind: "check", iteration: 1, exitCode: null });
  expect(state.steps.at(-1)?.spawnError).toContain("it cannot tell whether the check left these running, ");
  expect(isAlive(Number(readFileSync(left, "utf8")))).toBe(true);
  // No commit was made to deliver, and the branch still holds the turn's own.
  expect(state.squash).toBeNull();
  expect(repo.git("for-each-ref", "--format=%(refname)", runRefs(options.id))).toBe("");
  expect(repo.git("rev-parse", options.branch).trim()).toBe(state.steps.at(-1)?.commit);
}, 60_000);
