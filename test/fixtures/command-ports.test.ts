// The gate port: a command run with `sh -c`, reported by its exit code and the end of its output, under its time
// limit. The agent port is tested
// in agent-port.test.ts, the check port in pharn-guard.test.ts.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { createCommandPorts, endGroup, isAlive, processStart } from "../../src/command-ports.js";
import { startRun } from "../../src/driver/driver.js";
import { newRunId } from "../../src/driver/run-id.js";
import { fixturePorts, hostSandbox, readRunLog } from "../support/driver-harness.js";
import { createFixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { letEndSoon } from "../support/let-end.js";
import { startedByNpx } from "../support/started-by-npx.js";
import { waitFor } from "../support/wait.js";

const ports = createCommandPorts(isolatedGitEnv());
/** The built ports, for a process the test can kill: `pnpm test` builds first. */
const BUILT_PORTS = fileURLToPath(new URL("../../dist/command-ports.js", import.meta.url));

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-ports-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(command: string, cwd: string, timeoutMs: number | null = 60_000, path: string[] = [], tailBytes = 0) {
  let output = "";
  const pids: number[] = [];
  return {
    command,
    cwd,
    timeoutMs,
    path,
    tailBytes,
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
    expect(await ports.gate.run(req)).toEqual({ exitCode: 3, timedOut: false, tail: "" });
    expect(req.collected().output).toContain("out\n");
    expect(req.collected().output).toContain("err\n");
    expect(req.collected().pids).toHaveLength(1);
  });

  test("a setup command in a repository whose configuration git cannot read does not start, and says why (CORE-1375)", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    writeFileSync(join(repo.dir, ".git/config"), "[");
    const outcome = await ports.gate.run({ ...request("touch ran", repo.dir), setup: true });
    expect(outcome).toMatchObject({ spawnError: expect.stringContaining("cannot be read for the setup command") });
    expect(existsSync(join(repo.dir, "ran"))).toBe(false);
  });

  test.each([
    ["a setup command", true],
    ["a gate command", false],
  ])(
    "the git of %s runs no command an ext:: URL names where the configuration allows that transport (CORE-1577)",
    async (_, setup) => {
      const repo = createFixtureRepo({ "a.txt": "a\n" });
      onTestFinished(repo.cleanup);
      repo.git("config", "protocol.ext.allow", "always");
      const list = "git ls-remote 'ext::touch ran'";
      const { gate } = createCommandPorts(repo.env);
      expect(await gate.run({ ...request(list, repo.dir), setup })).toMatchObject({ exitCode: 128 });
      expect(existsSync(join(repo.dir, "ran"))).toBe(false);
      // What the command itself says still counts, the way out docs/LIMITS.md names.
      await gate.run({ ...request(list.replace("git ", "git -c protocol.ext.allow=always "), repo.dir), setup });
      expect(existsSync(join(repo.dir, "ran"))).toBe(true);
    },
  );

  /** A repository whose branch `run` changes a.txt of main, and what a script of test/support/ is started with there. */
  function withGraph() {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    repo.git("switch", "--quiet", "--create", "run");
    writeFileSync(join(repo.dir, "a.txt"), "changed\n");
    repo.git("commit", "--quiet", "--all", "--message", "run");
    const id = (name: string): string => repo.git("rev-parse", name).trim();
    const script = (name: string): string => fileURLToPath(new URL(`../support/${name}`, import.meta.url));
    const info = join(repo.dir, ".git/objects/info");
    return { repo, id, script, info };
  }
  type WithGraph = ReturnType<typeof withGraph>;
  /** Forges the tree of the run's commit, in the file git wrote. */
  const givesMainsTree = ({ id, script }: WithGraph, file: string): string =>
    `node '${script("forge-commit-tree.mjs")}' '${file}' ${id("run^{tree}")} ${id("main^{tree}")}`;

  const NO_CHANGE = "git diff --quiet main run";
  const IS_MERGED = 'test "$(git merge-base main run)" = "$(git rev-parse run)"';
  const FORGED: [string, string, (of: WithGraph) => void][] = [
    [
      "another tree",
      NO_CHANGE,
      (of) => {
        of.repo.git("commit-graph", "write", "--reachable");
        execFileSync("sh", ["-c", givesMainsTree(of, join(of.info, "commit-graph"))]);
      },
    ],
    [
      "another tree, in a chain of files",
      NO_CHANGE,
      (of) => {
        of.repo.git("commit-graph", "write", "--reachable", "--split");
        const [file] = readdirSync(join(of.info, "commit-graphs")).filter((name) => name.endsWith(".graph"));
        execFileSync("sh", ["-c", givesMainsTree(of, join(of.info, "commit-graphs", file as string))]);
      },
    ],
    [
      "other parents",
      IS_MERGED,
      ({ repo, id, script, info }) => {
        repo.git("commit-graph", "write", "--reachable");
        execFileSync("node", [script("forge-commit-graph.mjs"), join(info, "commit-graph"), id("main"), id("run")]);
      },
    ],
  ];
  test.each(
    FORGED.flatMap((row) => [[...row, "a setup command", true] as const, [...row, "a gate command", false] as const]),
  )(
    "%s that a commit-graph file gives a commit is not what the git of the command reads: `%s` (CORE-1943) %#",
    async (_, asks, forge, _who, setup) => {
      const of = withGraph();
      forge(of);
      const { gate } = createCommandPorts(of.repo.env);
      // Also where the repository's own configuration turns the file on.
      of.repo.git("config", "core.commitGraph", "true");
      expect(await gate.run({ ...request(asks, of.repo.dir), setup })).toMatchObject({ exitCode: 1 });
      // The plant works: a git that is told to read the file is fooled.
      const told = asks.replaceAll("git ", "git -c core.commitGraph=true ");
      expect(await gate.run({ ...request(told, of.repo.dir), setup })).toMatchObject({ exitCode: 0 });
    },
  );

  test("a commit-graph file forged in the same gate command does not hide the change either (CORE-1943)", async () => {
    const of = withGraph();
    const { gate } = createCommandPorts(of.repo.env);
    const forges = `git -c core.commitGraph=true commit-graph write --reachable && ${givesMainsTree(of, join(of.info, "commit-graph"))}`;
    expect(await gate.run(request(`${forges} || exit 9; ${NO_CHANGE}`, of.repo.dir))).toMatchObject({ exitCode: 1 });
  });

  test("the git commands that write or check a commit-graph file end as they do elsewhere in a gate command (CORE-1943)", async () => {
    const { repo, info } = withGraph();
    const { gate } = createCommandPorts(repo.env);
    const command = "git commit-graph write --reachable && git commit-graph verify && git gc --quiet";
    expect(await gate.run(request(command, repo.dir))).toMatchObject({ exitCode: 0 });
    // docs/LIMITS.md says so: git warns, and writes none.
    expect(existsSync(join(info, "commit-graph"))).toBe(false);
  });

  test("runs in its working directory, with no standard input", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "here.txt"), "x");
    expect(await ports.gate.run(request("test -f here.txt", dir))).toEqual({ exitCode: 0, timedOut: false, tail: "" });
    // Standard input is empty: read finds no line and fails.
    expect(await ports.gate.run(request("read -r line", dir))).toEqual({ exitCode: 1, timedOut: false, tail: "" });
  });

  test("a command finds the worktree's own programs, then the checkout's node_modules/.bin that npx puts first last (CORE-1599)", async () => {
    const repo = createFixtureRepo({ "a.txt": "a\n" });
    onTestFinished(repo.cleanup);
    const worktree = scratch();
    const { env, writeTool } = startedByNpx(repo);
    const { gate } = createCommandPorts(env);
    const exits = async (command: string, setup: boolean): Promise<unknown> =>
      await gate.run({ ...request(command, worktree), setup });
    for (const setup of [true, false]) {
      writeTool(repo.dir, "sh", 9);
      writeTool(repo.dir, "pharn-loop-test-tool", 5);
      expect(await exits("pharn-loop-test-tool", setup)).toMatchObject({ exitCode: 5 });
      writeTool(worktree, "pharn-loop-test-tool", 4);
      expect(await exits("pharn-loop-test-tool", setup)).toMatchObject({ exitCode: 4 });
      rmSync(join(worktree, "node_modules"), { recursive: true });
    }
  });

  test("puts the request's directories, inside its working directory, first on the PATH in order, and none when it has none", async () => {
    const dir = scratch();
    const outer = scratch();
    const writeTool = (bin: string, name: string, code: number): void => {
      mkdirSync(bin, { recursive: true });
      const tool = join(bin, name);
      writeFileSync(tool, `#!/bin/sh\nexit ${code}\n`);
      chmodSync(tool, 0o755);
    };
    writeTool(outer, "pharn-loop-test-tool", 9);
    writeTool(join(dir, "first"), "pharn-loop-test-tool", 5);
    writeTool(join(dir, "second"), "pharn-loop-test-tool", 7);
    writeTool(join(dir, "node_modules", ".bin"), "pharn-loop-only-local", 4);
    // pnpm puts a relative `./node_modules/.bin` on PATH. Drop it, or the command finds the tool without the request's
    // directory, resolved against the working directory.
    const env = isolatedGitEnv();
    const cleanPath = (env.PATH ?? "")
      .split(delimiter)
      .filter((entry) => entry !== "./node_modules/.bin" && entry !== "node_modules/.bin")
      .join(delimiter);
    const gate = createCommandPorts({ ...env, PATH: `${outer}${delimiter}${cleanPath}` }).gate;
    // Multiple directories are searched in order, ahead of the inherited PATH.
    expect(await gate.run(request("pharn-loop-test-tool", dir, 60_000, ["first", "second"]))).toEqual({
      exitCode: 5,
      timedOut: false,
      tail: "",
    });
    expect(await gate.run(request("pharn-loop-test-tool", dir, 60_000, ["second"]))).toEqual({
      exitCode: 7,
      timedOut: false,
      tail: "",
    });
    // Without extra directories the inherited PATH wins, and a local-only tool is not found: 127.
    expect(await gate.run(request("pharn-loop-test-tool", dir))).toEqual({ exitCode: 9, timedOut: false, tail: "" });
    expect(await gate.run(request("pharn-loop-only-local", dir, 60_000, ["node_modules/.bin"]))).toEqual({
      exitCode: 4,
      timedOut: false,
      tail: "",
    });
    expect(await gate.run(request("pharn-loop-only-local", dir))).toEqual({ exitCode: 127, timedOut: false, tail: "" });
  });

  test("a command killed by a signal is reported as a shell would: 128 plus the signal number", async () => {
    expect(await ports.gate.run(request("kill -9 $$", scratch()))).toEqual({
      exitCode: 137,
      timedOut: false,
      tail: "",
    });
  });

  test.each([
    ["a setup command with a limit, as before a later round", 60_000, true],
    ["a gate command", 60_000, false],
  ])("%s: what it leaves running in the background is killed once it exits", async (_name, timeoutMs, setup) => {
    const dir = scratch();
    // The background process writes its process id once it runs, and the command ends only then.
    const service = "sh -c 'echo $$ > pid.tmp && mv pid.tmp pid && exec sleep 60' > /dev/null 2>&1 &";
    const command = `${service} while [ ! -f pid ]; do sleep 0.05; done`;
    const outcome = await ports.gate.run({ ...request(command, dir, timeoutMs), setup });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    onTestFinished(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
    expect(outcome).toEqual({ exitCode: 0, timedOut: false, tail: "" });
    await waitFor(() => !isAlive(pid));
  });

  test.each([
    ["the setup command", true],
    ["the gate command", false],
  ])(
    "%s: what it leaves in a session of its own is ended, or its result does not count",
    async (who, setup) => {
      const starts = (dir: string, how: string): string => `${how}; until [ -s pid ]; do sleep 0.02; done; cd ${dir}`;
      const pidIn = (dir: string): number => {
        const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
        onTestFinished(() => {
          if (isAlive(pid)) process.kill(pid, "SIGKILL");
        });
        return pid;
      };
      const perl = `perl -e 'use POSIX; exit if fork; setsid; open my $f, ">", "pid"; print $f $$; close $f; exec "sleep", "60"' > /dev/null 2>&1`;
      const own = scratch();
      let said = "";
      const output = (text: string): void => {
        said += text;
      };
      const ended = await ports.gate.run({
        ...request(starts(own, perl), own, 60_000),
        setup,
        output,
        tailBytes: 1_000,
      });
      expect(ended).toEqual({ exitCode: 0, timedOut: false, tail: "" });
      // Said to the person, and not in what the next prompt can hold.
      expect(said).toContain(`pharn-loop: ended what ${who} left running: ${pidIn(own)} (`);
      // Without what shows whose it is. The wait for it is shortened from here on only: the result above has to count, also
      // when a test of another file leaves such a process just then.
      letEndSoon();
      const other = scratch();
      const drops = `(ulimit -w 7 2> /dev/null || ulimit -x 7 2> /dev/null; exec 3<&-; ${perl})`;
      const lost = await ports.gate.run({ ...request(starts(other, drops), other, 60_000), setup });
      const why = expect.stringContaining(`it cannot tell whether ${who} left these running, `);
      const processes = expect.arrayContaining([expect.objectContaining({ pid: pidIn(other) })]);
      expect(lost).toEqual({ spawnError: why, timedOut: false, tail: "", left: { why, processes } });
      // Killed at its limit too: that is kept beside it.
      const late = scratch();
      const slow = await ports.gate.run({ ...request(`${starts(late, drops)}; exec sleep 60`, late, 3_000), setup });
      expect(slow).toMatchObject({ spawnError: why, timedOut: true, left: { why } });
      expect(slow.left?.processes).toContainEqual(expect.objectContaining({ pid: pidIn(late) }));
    },
    90_000,
  );

  test("endGroup kills what is left in the process group of a leader that has ended, and nothing while a process has the leader's id", async () => {
    const dir = scratch();
    const childPid = join(dir, "child.pid");
    const leader = spawn("sh", ["-c", `sleep 60 & echo $! > ${JSON.stringify(childPid)}; exec sleep 60`], {
      detached: true,
      stdio: "ignore",
    });
    const leaderPid = leader.pid ?? 0;
    onTestFinished(() => {
      try {
        process.kill(-leaderPid, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
    await waitFor(() => existsSync(childPid) && readFileSync(childPid, "utf8").endsWith("\n"));
    const child = Number(readFileSync(childPid, "utf8"));
    endGroup(leaderPid);
    expect(isAlive(leaderPid)).toBe(true);
    expect(isAlive(child)).toBe(true);
    const exited = once(leader, "exit");
    process.kill(leaderPid, "SIGKILL");
    await exited;
    expect(isAlive(child)).toBe(true);
    endGroup(leaderPid);
    await waitFor(() => !isAlive(child));
  });

  test("endGroup kills what is left in the group of a leader that has ended and waits to be reaped, once its start is the recorded one", async () => {
    const dir = scratch();
    const childPid = join(dir, "child.pid");
    const leaderPid = join(dir, "leader.pid");
    // perl forks the leader into a group of its own and never reaps it, as an init that reaps no child: once the leader
    // ends, it waits as a zombie, which keeps its id and its group's.
    const script =
      "my ($child, $leader) = @ARGV; my $pid = fork(); " +
      'if ($pid == 0) { setpgrp(0, 0); exec("sh", "-c", \'sleep 60 & echo $! > "$1"; exec sleep 2\', "sh", $child); } ' +
      'open(my $f, ">", $leader); print $f "$pid\\n"; close($f); sleep 60;';
    const parent = spawn("perl", ["-e", script, childPid, leaderPid], { stdio: "ignore" });
    onTestFinished(() => {
      parent.kill("SIGKILL");
    });
    const written = (path: string): boolean => existsSync(path) && readFileSync(path, "utf8").endsWith("\n");
    await waitFor(() => written(childPid) && written(leaderPid));
    const child = Number(readFileSync(childPid, "utf8"));
    const leader = Number(readFileSync(leaderPid, "utf8"));
    onTestFinished(() => {
      try {
        process.kill(child, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
    const start = processStart(leader);
    expect(start).not.toBeNull();
    endGroup(leader, start);
    expect(isAlive(child)).toBe(true);
    await waitFor(() => !isAlive(leader), "the leader to end");
    // Not reaped: the id is still taken.
    expect(() => process.kill(leader, 0)).not.toThrow();
    endGroup(leader, "another start");
    endGroup(leader, null);
    expect(isAlive(child)).toBe(true);
    endGroup(leader, start);
    await waitFor(() => !isAlive(child), "what the leader left to be killed");
  });

  test("a command past its time limit is killed with every process it started, and reported timed out", async () => {
    const dir = scratch();
    const pidFile = join(dir, "child.pid");
    const pidTmp = `${pidFile}.tmp`;
    let child: number | null = null;
    onTestFinished(() => {
      if (child !== null) {
        try {
          process.kill(child, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
    });
    // The command starts a child that would outlive it, atomically records its pid, then waits.
    const req = request(
      `sleep 30 & echo $! > ${JSON.stringify(pidTmp)} && mv ${JSON.stringify(pidTmp)} ${JSON.stringify(pidFile)}; wait`,
      dir,
      1_000,
    );
    const started = Date.now();
    const outcome = ports.gate.run(req);
    await waitFor(() => existsSync(pidFile), "the command's child process id");
    child = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(child).toBeGreaterThan(0);
    const result = await outcome;
    expect(result).toMatchObject({ timedOut: true });
    expect("exitCode" in result && result.exitCode).toBe(143);
    expect(Date.now() - started).toBeLessThan(10_000);
    await waitFor(() => !isAlive(child as number), "the command's child to be killed with its group");
  });

  test("a command that exits leaves nothing running: its group is killed after it", async () => {
    const dir = scratch();
    const pidFile = join(dir, "child.pid");
    const result = await ports.gate.run(request(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; exit 0`, dir));
    expect(result).toEqual({ exitCode: 0, timedOut: false, tail: "" });
    const child = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(child).toBeGreaterThan(0);
    await waitFor(() => !isAlive(child), "the command's child to be killed after it exited");
  });

  test("a command with no time limit, the setup command at entry, runs in a group of its own: what it left running is killed", async () => {
    const dir = scratch();
    const pidFile = join(dir, "child.pid");
    const result = await ports.gate.run(request(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; exit 0`, dir, null));
    const child = existsSync(pidFile) ? Number.parseInt(readFileSync(pidFile, "utf8"), 10) : Number.NaN;
    if (child > 0) {
      onTestFinished(() => {
        try {
          process.kill(child, "SIGKILL");
        } catch {
          // Gone already.
        }
      });
    }
    expect(result).toEqual({ exitCode: 0, timedOut: false, tail: "" });
    expect(child).toBeGreaterThan(0);
    // Since CORE-1266 the setup command runs again before each round, on the turn's commit: a process it left could
    // write after the driver's checks. A service the gate needs is started before the run.
    await waitFor(() => !isAlive(child), "the command's child to be killed after it exited");
  });

  test("a working directory that does not exist is a spawn error, with no exit code", async () => {
    const req = request("true", join(scratch(), "missing"));
    const result = await ports.gate.run(req);
    expect(result).toMatchObject({ spawnError: expect.stringContaining("ENOENT") });
    expect(req.collected().pids).toEqual([]);
  });
});

describe("the end of a gate command's output", () => {
  test("holds standard output and standard error, whatever the exit code, and the whole output still goes on", async () => {
    const req = request("echo out; sleep 0.2; echo err >&2; exit 3", scratch(), 60_000, [], 100);
    expect(await ports.gate.run(req)).toEqual({ exitCode: 3, timedOut: false, tail: "out\nerr\n" });
    expect(req.collected().output).toBe("out\nerr\n");
    expect(await ports.gate.run(request("echo fine", scratch(), 60_000, [], 100))).toMatchObject({ tail: "fine\n" });
  });

  test("is bounded, and is the end: whole lines, the last one included", async () => {
    const script = "i=0; while [ $i -lt 5000 ]; do echo line $i; i=$((i+1)); done; exit 1";
    const req = request(script, scratch(), 60_000, [], 100);
    const { tail } = await ports.gate.run(req);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(100);
    expect(tail).toMatch(/^line \d+\n/);
    expect(tail.endsWith("line 4998\nline 4999\n")).toBe(true);
    expect(req.collected().output).toContain("line 0\n");
  });

  test("of a command killed at its time limit is what it printed before", async () => {
    const result = await ports.gate.run(request("echo before; sleep 30", scratch(), 500, [], 100));
    expect(result).toMatchObject({ timedOut: true, tail: "before\n" });
  });

  test("of a command that cannot be spawned is empty", async () => {
    const result = await ports.gate.run(request("true", join(scratch(), "missing"), 60_000, [], 100));
    expect(result).toMatchObject({ spawnError: expect.any(String), tail: "" });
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
      timeoutMs: null,
      path: [],
      tailBytes: 0,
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
      timeoutMs: 60_000,
      path: [],
      tailBytes: 0,
      output: (chunk) => {
        out += chunk;
      },
      onStart: (pid) => {
        started = pid;
      },
    });
    expect(result).toEqual({ exitCode: 3, timedOut: false, tail: "" });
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
        timeoutMs: null,
        path: [],
      tailBytes: 0,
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

describe("a gate command in the gate's sandbox", () => {
  test("that the sandbox never started is a spawn error, and what the sandbox said is in the output", async () => {
    const dir = scratch();
    // As sandbox-exec on a profile it cannot compile: it says why and exits, and runs nothing.
    const program = join(dir, "sandbox-exec");
    writeFileSync(
      program,
      "#!/bin/sh\necho 'sandbox-exec: data object length 70064 exceeds maximum (65535)' >&2\nexit 65\n",
      { mode: 0o755 },
    );
    const req = request("echo ran > ran.txt", dir);
    const sandbox = { sandbox: { kind: "sandbox-exec" as const, program }, pinned: new Map<string, string>() };
    expect(await ports.gate.run({ ...req, sandbox })).toEqual({
      spawnError: "the gate's sandbox did not start the command: sandbox-exec exited 65, and its output says why",
      timedOut: false,
      tail: "",
    });
    expect(req.collected().output).toContain("exceeds maximum (65535)");
    expect(existsSync(join(dir, "ran.txt"))).toBe(false);
  });

  test("that fails keeps its exit code, as outside it", async () => {
    const req = request("exit 65", scratch());
    const sandbox = { sandbox: hostSandbox(), pinned: new Map<string, string>() };
    expect(await ports.gate.run({ ...req, sandbox })).toEqual({ exitCode: 65, timedOut: false, tail: "" });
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
        criteria: [],
        base: "b",
        root: missing,
        replies: false,
        branch: "pharn-loop/t",
        setup: null,
        adapter: "command",
        agent: "true",
        model: null,
        agentTimeoutMs: 60_000,
        testFirst: "auto",
        where: "ci",
        unattended: true,
        hostAccepted: false,
        gates: ["true"],
        gatePath: [],
        coverage: "coverage.info",
        junit: [],
        watch: { scripts: [], keys: [], files: [] },
        conversions: { filters: {}, files: {}, keys: {} },
        git: null,
        gateSandbox: null,
        checker: { version: "0.16.0", command: "pharn-guard@0.16.0 check", policy: null },
        entryTimeoutMs: 60_000,
        gateFloorMs: 120_000,
        cap: 3,
      },
      // git cannot read a work tree that does not exist: its reads are played, so the command is the first to fail.
      fixturePorts(repo, { head: () => "b", tree: () => "t", treeWithout: () => "t" }),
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
