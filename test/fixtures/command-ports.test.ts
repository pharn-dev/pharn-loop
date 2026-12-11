// The interim agent and gate: a command run with `sh -c`, reported by exit code only.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { createCommandPorts, isAlive, processStart } from "../../src/command-ports.js";
import { startRun } from "../../src/driver/driver.js";
import { newRunId } from "../../src/driver/run-id.js";
import { fixturePorts, readRunLog } from "../support/driver-harness.js";
import { createFixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { waitFor } from "../support/wait.js";

const ports = createCommandPorts(isolatedGitEnv());
/** The built ports, for a process the test can kill: `pnpm test` builds first. */
const BUILT_PORTS = fileURLToPath(new URL("../../dist/command-ports.js", import.meta.url));

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-ports-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(command: string, cwd: string) {
  let output = "";
  const pids: number[] = [];
  return {
    command,
    cwd,
    output: (chunk: string) => {
      output += chunk;
    },
    onStart: (pid: number) => {
      pids.push(pid);
    },
    collected: () => ({ output, pids }),
  };
}

describe("the gate", () => {
  test("reports the exit code, passes both output streams on and reports the process id", async () => {
    const req = request("echo out; echo err >&2; exit 3", scratch());
    expect(await ports.gate.run(req)).toEqual({ exitCode: 3 });
    expect(req.collected().output).toContain("out\n");
    expect(req.collected().output).toContain("err\n");
    expect(req.collected().pids).toHaveLength(1);
  });

  test("runs in its working directory, with no standard input", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "here.txt"), "x");
    expect(await ports.gate.run(request("test -f here.txt", dir))).toEqual({ exitCode: 0 });
    // Standard input is empty: read finds no line and fails.
    expect(await ports.gate.run(request("read -r line", dir))).toEqual({ exitCode: 1 });
  });

  test("a command killed by a signal is reported as a shell would: 128 plus the signal number", async () => {
    expect(await ports.gate.run(request("kill -9 $$", scratch()))).toEqual({ exitCode: 137 });
  });

  test("a working directory that does not exist is a spawn error, with no exit code", async () => {
    const req = request("true", join(scratch(), "missing"));
    const result = await ports.gate.run(req);
    expect(result).toMatchObject({ spawnError: expect.stringContaining("ENOENT") });
    expect(req.collected().pids).toEqual([]);
  });
});

describe("the agent", () => {
  test("reads the prompt file on its standard input", async () => {
    const dir = scratch();
    const promptPath = join(dir, "prompt.txt");
    writeFileSync(promptPath, "the task\nline two\n");
    const req = request("cat", dir);
    expect(await ports.agent.run({ ...req, promptPath })).toEqual({ exitCode: 0 });
    expect(req.collected().output).toBe("the task\nline two\n");
  });
});

describe("a command held until its process id is recorded", () => {
  test("never runs when the process id cannot be recorded, and the run rejects with that error", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "pharn-loop-held-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const marker = join(scratch, "ran");
    const { gate } = createCommandPorts(isolatedGitEnv());
    let started = 0;
    const result = gate.run({
      command: `echo ran > ${JSON.stringify(marker)}`,
      cwd: scratch,
      output: () => {},
      onStart: (pid) => {
        started = pid;
        throw new Error("disk full");
      },
    });
    await expect(result).rejects.toThrow("disk full");
    expect(started).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("runs as sh -c with the same process id once it is recorded", async () => {
    const { gate } = createCommandPorts(isolatedGitEnv());
    let started = 0;
    let out = "";
    const result = await gate.run({
      command: 'echo "$$" "$0"; exit 3',
      cwd: tmpdir(),
      output: (chunk) => {
        out += chunk;
      },
      onStart: (pid) => {
        started = pid;
      },
    });
    expect(result).toEqual({ exitCode: 3 });
    expect(out).toBe(`${started} sh\n`);
  });

  test("never runs when the process that started it is killed before recording its id", async () => {
    if (!existsSync(BUILT_PORTS)) {
      throw new Error(`${BUILT_PORTS} is missing: run \`pnpm build\` (\`pnpm test\` does it first)`);
    }
    const dir = scratch();
    const marker = join(dir, "ran");
    const pidFile = join(dir, "pid");
    // A stand-in driver: it starts the command, writes the shell's process id where the test reads it, and blocks in
    // `onStart`, so it never sends "go". The test kills it there with SIGKILL.
    const script = `
      import { renameSync, writeFileSync } from "node:fs";
      const [url, pidFile, command] = process.argv.slice(1);
      const { createCommandPorts } = await import(url);
      createCommandPorts(process.env).gate.run({
        command,
        cwd: process.cwd(),
        output: () => {},
        onStart: (pid) => {
          writeFileSync(pidFile + ".tmp", String(pid));
          renameSync(pidFile + ".tmp", pidFile);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        },
      });
    `;
    const command = `echo ran > ${JSON.stringify(marker)}`;
    const driver = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, pathToFileURL(BUILT_PORTS).href, pidFile, command],
      { cwd: dir, env: isolatedGitEnv(), stdio: "ignore" },
    );
    const exited = once(driver, "exit");
    onTestFinished(() => {
      driver.kill("SIGKILL");
    });
    await waitFor(() => existsSync(pidFile), "the shell's process id");
    const shell = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    // The shell waits for "go", and the command has not run.
    expect(isAlive(shell)).toBe(true);
    expect(existsSync(marker)).toBe(false);

    driver.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    // The shell reads end of file instead of "go", and exits without running the command.
    await waitFor(() => !isAlive(shell), "the shell to exit");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("a step that cannot be spawned", () => {
  test("stops the run terminal as a gate error, and the log records the spawn error", async () => {
    const repo = createFixtureRepo();
    onTestFinished(repo.cleanup);
    const missing = join(scratch(), "gone");
    const id = newRunId();
    const state = await startRun(
      {
        id,
        task: "t",
        base: "b",
        root: missing,
        branch: "pharn-loop/t",
        setup: null,
        agent: "true",
        gates: ["true"],
        cap: 3,
      },
      fixturePorts(repo, { head: () => "b", tree: () => "t" }),
    );
    expect(state.stop).toEqual({ stop: "terminal", cause: "gate-error", step: 'entry gate "true"' });
    const [step] = readRunLog(repo, id);
    expect(step).toMatchObject({ kind: "entry", exitCode: null, spawnError: expect.stringContaining("ENOENT") });
  });
});

describe("isAlive", () => {
  test("is false for the current process, which is never another driver", () => {
    expect(isAlive(process.pid)).toBe(false);
  });

  test("is true for the parent process and false for a pid that does not exist", () => {
    expect(isAlive(process.ppid)).toBe(true);
    expect(isAlive(2 ** 22 + 12345)).toBe(false);
  });

  test("with a start, is true only for the process that started then: a reused process id is not taken for it", () => {
    const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      sleeper.kill("SIGKILL");
    });
    const pid = sleeper.pid as number;
    const start = processStart(pid);
    expect(start).not.toBeNull();
    expect(processStart(pid)).toBe(start);
    expect(isAlive(pid, start)).toBe(true);
    expect(isAlive(pid, "another start")).toBe(false);
  });
});

describe("isAlive and a process that has ended", () => {
  test("is false for a zombie: a process that has ended and that its parent has not reaped", async () => {
    // sh starts a child that exits at once, then becomes `sleep`, which never reaps it.
    const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    onTestFinished(() => {
      parent.kill("SIGKILL");
    });
    let out = "";
    parent.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    await waitFor(() => out.endsWith("\n"), "the child's process id");
    const zombie = Number.parseInt(out, 10);
    await waitFor(() => processStart(zombie) !== null && !isAlive(zombie), "the child to end");
    // The system still knows the id: only its state says the process has ended.
    expect(() => process.kill(zombie, 0)).not.toThrow();
    expect(isAlive(zombie, processStart(zombie))).toBe(false);
  });
});

describe("processStart", () => {
  test("names when a process started, and nothing for a process that does not exist", () => {
    expect(processStart(process.ppid)).not.toBeNull();
    expect(processStart(2 ** 22 + 12345)).toBeNull();
  });
});
