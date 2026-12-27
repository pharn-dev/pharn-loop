// The process runner and the agent port, with real processes: a turn past its time limit is killed with its children
// and grandchildren, what a turn leaves running is killed when it exits, the prompt reaches the agent as a file or its
// standard input and never as an argument, and the transcript is private to the user. The Claude Code adapter reads
// the agent's version with the fake `claude` (test/support/fake-agent.mjs) and refuses one that is older or unreadable.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { VERSION_LINE_CHARS, VERSION_LINES } from "../../src/agents/adapter.js";
import { CLAUDE_CODE_MIN_VERSION } from "../../src/agents/claude-code.js";
import { COMMAND_ADAPTER, createAgentPort } from "../../src/agents/index.js";
import { isAlive } from "../../src/command-ports.js";
import type { AgentRequest } from "../../src/driver/ports.js";
import { runProcess } from "../../src/process.js";
import { fakeAgents } from "../support/fake-agents.js";
import { createFixtureRepo, isolatedGitEnv } from "../support/fixture-repo.js";
import { plantPs } from "../support/planted-ps.js";
import { startedByNpx } from "../support/started-by-npx.js";
import { writeScenario } from "../support/stub-agent-scenario.js";
import { waitFor } from "../support/wait.js";

function scratch(name = "pharn-loop-agent-port-"): string {
  const dir = mkdtempSync(join(tmpdir(), name));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The process ids a script wrote, one per file, once every file exists. */
async function pids(dir: string, names: string[]): Promise<number[]> {
  const read = (name: string): number => Number.parseInt(readFileSync(join(dir, name), "utf8"), 10);
  await waitFor(() => names.every((name) => !Number.isNaN(safe(() => read(name)))), `the process ids ${names}`);
  return names.map(read);
}

function safe(read: () => number): number {
  try {
    return read();
  } catch {
    return Number.NaN;
  }
}

/** A process that starts a child, which starts a grandchild; each writes its process id to a file in $1 and waits. */
const TREE = [
  "sh",
  "-c",
  'echo $$ > "$1/leader"; sh -c \'echo $$ > "$1/child"; sleep 60 & echo $! > "$1/grandchild"; wait\' sh "$1" & wait',
  "sh",
] as const;

describe("the process runner", () => {
  test("kills the whole process group at the time limit: the process, its child and its grandchild", async () => {
    const dir = scratch();
    let leader = 0;
    const outcome = runProcess({
      argv: [...TREE, dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: (pid) => {
        leader = pid;
      },
      timeoutMs: 1_000,
      ownGroup: true,
    });
    const [written, child, grandchild] = await pids(dir, ["leader", "child", "grandchild"]);
    expect(written).toBe(leader);
    const result = await outcome;
    expect(result).toMatchObject({ exitCode: 143, timedOut: true });
    for (const pid of [leader, child, grandchild] as number[]) {
      await waitFor(() => !isAlive(pid), `process ${pid} to be gone`);
    }
  });

  test("kills a group that ignores SIGTERM with SIGKILL once the grace has passed", async () => {
    const dir = scratch();
    const started = performance.now();
    const outcome = runProcess({
      argv: ["sh", "-c", `trap '' TERM; sleep 60 & echo $! > "$1/child"; wait`, "sh", dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: () => {},
      timeoutMs: 200,
      graceMs: 300,
      ownGroup: true,
    });
    const [child] = await pids(dir, ["child"]);
    const result = await outcome;
    expect(result).toMatchObject({ exitCode: 137, timedOut: true });
    expect(performance.now() - started).toBeGreaterThanOrEqual(500);
    await waitFor(() => !isAlive(child as number), "the child that ignored SIGTERM to be gone");
  });

  // An agent may start its commands in a session of their own: the run goes on after a killed turn, so they must not.
  test.each([
    ["that ends at SIGTERM", ""],
    ["that ignores SIGTERM", "trap '' TERM; "],
  ])("kills at the time limit a process outside the group %s, and its child", async (_name, trap) => {
    const dir = scratch();
    const script = `${trap}echo $$ > "$1/escaped"; sh -c '${trap === "" ? "" : 'trap "" TERM; '}echo $$ > "$1/inner"; while :; do sleep 1; done' sh "$1" & while :; do sleep 1; done`;
    const starts = `require("node:child_process").spawn("sh", ["-c", process.argv[2], "sh", process.argv[1]], { detached: true, stdio: "ignore" });
      setInterval(() => {}, 1000);`;
    let leader = 0;
    const outcome = runProcess({
      argv: [process.execPath, "-e", starts, dir, script],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: (pid) => {
        leader = pid;
      },
      timeoutMs: 1_000,
      ownGroup: true,
    });
    const found = (await pids(dir, ["escaped", "inner"])) as number[];
    onTestFinished(() => {
      for (const pid of found) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(await outcome).toMatchObject({ exitCode: 143, timedOut: true });
    for (const pid of [leader, ...found]) await waitFor(() => !isAlive(pid), `process ${pid} to be gone`);
  });

  // The list of processes is /bin/ps's where there is no /proc, as on macOS: a `ps` an agent turn put first on the
  // PATH would list none of them, and the process outside the group would outlive the time limit (CORE-1358).
  test("kills at the time limit a process outside the group that a ps first on the PATH would hide", async () => {
    const dir = scratch();
    const ps = plantPs();
    const script = `echo $$ > "$1/escaped"; sh -c 'echo $$ > "$1/inner"; while :; do sleep 1; done' sh "$1" & while :; do sleep 1; done`;
    const starts = `require("node:child_process").spawn("sh", ["-c", process.argv[2], "sh", process.argv[1]], { detached: true, stdio: "ignore" });
      setInterval(() => {}, 1000);`;
    let leader = 0;
    const outcome = runProcess({
      argv: [process.execPath, "-e", starts, dir, script],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: (pid) => {
        leader = pid;
      },
      timeoutMs: 1_000,
      ownGroup: true,
    });
    const found = (await pids(dir, ["escaped", "inner"])) as number[];
    onTestFinished(() => {
      for (const pid of found) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(await outcome).toMatchObject({ exitCode: 143, timedOut: true });
    for (const pid of [leader, ...found]) await waitFor(() => !isAlive(pid), `process ${pid} to be gone`);
    expect(ps.ran()).toBe(false);
  });

  test("kills what a process left running in its group once it exits, and ends without waiting for it", async () => {
    const dir = scratch();
    const started = performance.now();
    let output = "";
    const result = await runProcess({
      argv: ["sh", "-c", 'sleep 60 & echo $! > "$1/left"; echo done', "sh", dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: (chunk) => {
        output += chunk;
      },
      onStart: () => {},
      timeoutMs: 60_000,
      ownGroup: true,
    });
    // The outcome holds no output: it went to `output` as it arrived.
    expect(result).toEqual({ exitCode: 0, timedOut: false, transcript: null });
    expect(output).toBe("done\n");
    expect(performance.now() - started).toBeLessThan(5_000);
    const [left] = await pids(dir, ["left"]);
    await waitFor(() => !isAlive(left as number), "the process it left running to be gone");
  });

  test("lets go of the output of a process that left the group, a while after the turn exits", async () => {
    const dir = scratch();
    // A grandchild in a session of its own keeps standard output open: the group kill does not reach it.
    const escaping = `const c = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
      c.unref();
      require("node:fs").writeFileSync(process.argv[1] + "/escaped", String(c.pid));`;
    const result = await runProcess({
      argv: [process.execPath, "-e", escaping, dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: () => {},
      ownGroup: true,
    });
    const [escaped] = await pids(dir, ["escaped"]);
    onTestFinished(() => {
      try {
        process.kill(escaped as number, "SIGKILL");
      } catch {
        // Gone.
      }
    });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(isAlive(escaped as number)).toBe(true);
  });

  test("a process that exits in time is not timed out while its output is let go of past the limit", async () => {
    const dir = scratch();
    // The process exits at once; a grandchild in a session of its own holds standard output open past the limit.
    const escaping = `const c = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
      c.unref();
      require("node:fs").writeFileSync(process.argv[1] + "/escaped", String(c.pid));`;
    const result = await runProcess({
      argv: [process.execPath, "-e", escaping, dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: () => {},
      timeoutMs: 500,
      ownGroup: true,
    });
    const [escaped] = await pids(dir, ["escaped"]);
    onTestFinished(() => {
      try {
        process.kill(escaped as number, "SIGKILL");
      } catch {
        // Gone.
      }
    });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  test("copies standard output to a transcript of mode 0600, and standard error only when asked", async () => {
    const dir = scratch();
    const run = (transcript: string, transcriptStderr: boolean) =>
      runProcess({
        argv: ["sh", "-c", "echo out; echo err >&2"],
        cwd: dir,
        env: isolatedGitEnv(),
        stdin: "ignore",
        output: () => {},
        onStart: () => {},
        transcript,
        transcriptStderr,
        ownGroup: true,
      });
    const outOnly = join(dir, "out.jsonl");
    expect(await run(outOnly, false)).toMatchObject({ exitCode: 0, transcript: outOnly });
    expect(readFileSync(outOnly, "utf8")).toBe("out\n");
    expect(statSync(outOnly).mode & 0o777).toBe(0o600);
    const both = join(dir, "both.txt");
    await run(both, true);
    expect(readFileSync(both, "utf8").split("\n").sort()).toEqual(["", "err", "out"]);
  });

  describe("standard output read by line", () => {
    const linesOf = async (script: string, maxLineChars?: number): Promise<string[]> => {
      const dir = scratch();
      const lines: string[] = [];
      const result = await runProcess({
        argv: [process.execPath, "-e", script],
        cwd: dir,
        env: isolatedGitEnv(),
        stdin: "ignore",
        output: () => {},
        onStart: () => {},
        onStdoutLine: (line) => lines.push(line),
        ...(maxLineChars !== undefined && { maxLineChars }),
      });
      expect(result).toEqual({ exitCode: 0, timedOut: false, transcript: null });
      return lines;
    };

    test("each line arrives whole, however the output was cut into writes, and so does a last line with no newline", async () => {
      // Three writes that end in the middle of a line, a while apart, so they arrive as separate chunks.
      const script = `const write = (text) => new Promise((done) => process.stdout.write(text, () => setTimeout(done, 50)));
        (async () => { await write('{"a":'); await write('1}\\n{"b"'); await write(':2}\\n\\nlast'); })();`;
      expect(await linesOf(script)).toEqual(['{"a":1}', '{"b":2}', "", "last"]);
    });

    test("a line of several megabytes arrives whole", async () => {
      const lines = await linesOf(`process.stdout.write("x".repeat(3_000_000) + "\\nend\\n")`);
      expect(lines.map((line) => line.length)).toEqual([3_000_000, 3]);
    });

    test("a dropped line is reported in its place among the lines", async () => {
      const dir = scratch();
      const seen: string[] = [];
      await runProcess({
        argv: [process.execPath, "-e", `process.stdout.write("a\\n" + "x".repeat(50) + "\\nb\\n" + "y".repeat(50))`],
        cwd: dir,
        env: isolatedGitEnv(),
        stdin: "ignore",
        output: () => {},
        onStart: () => {},
        onStdoutLine: (line) => seen.push(line),
        maxLineChars: 10,
        onStdoutLineDropped: () => seen.push("<dropped>"),
      });
      expect(seen).toEqual(["a", "<dropped>", "b", "<dropped>"]);
    });

    test("a line past the limit is dropped whole, and the lines after it still arrive", async () => {
      const script = `process.stdout.write("short\\n" + "x".repeat(5_000) + "\\nexactly-10\\nafter\\n" + "y".repeat(5_000))`;
      expect(await linesOf(script, 10)).toEqual(["short", "exactly-10", "after"]);
    });
  });

  test("a process with no line reader may print megabytes with no newline: nothing is kept", async () => {
    const dir = scratch();
    let seen = 0;
    const result = await runProcess({
      argv: [process.execPath, "-e", `process.stdout.write("x".repeat(8_000_000))`],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: (chunk) => {
        seen += chunk.length;
      },
      onStart: () => {},
    });
    expect(result).toEqual({ exitCode: 0, timedOut: false, transcript: null });
    expect(seen).toBe(8_000_000);
  });

  test("writes the transcript to a new file: a link or a FIFO at its path is replaced, never followed or opened", async () => {
    // Under the git directory, a process an agent turn left running can put either there (CORE-1367).
    const dir = scratch();
    const target = join(dir, "elsewhere");
    writeFileSync(target, "kept\n");
    const linked = join(dir, "linked.jsonl");
    symlinkSync(target, linked);
    const fifo = join(dir, "fifo.jsonl");
    execFileSync("mkfifo", [fifo]);
    for (const transcript of [linked, fifo]) {
      const result = await runProcess({
        argv: ["sh", "-c", "echo out"],
        cwd: dir,
        env: isolatedGitEnv(),
        stdin: "ignore",
        output: () => {},
        onStart: () => {},
        transcript,
        ownGroup: true,
      });
      expect(result).toMatchObject({ exitCode: 0, transcript });
      expect(lstatSync(transcript).isFile()).toBe(true);
      expect(readFileSync(transcript, "utf8")).toBe("out\n");
    }
    expect(readFileSync(target, "utf8")).toBe("kept\n");
  });

  test("a transcript that cannot be written is a spawn error, and nothing runs", async () => {
    const dir = scratch();
    let started = false;
    const result = await runProcess({
      argv: ["sh", "-c", `touch "$1/ran"`, "sh", dir],
      cwd: dir,
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: () => {
        started = true;
      },
      transcript: join(dir, "missing", "transcript.jsonl"),
      ownGroup: true,
    });
    expect(result).toMatchObject({
      spawnError: expect.stringContaining("cannot write the transcript"),
      timedOut: false,
    });
    expect(started).toBe(false);
  });
  test("a process that cannot be spawned leaves no empty transcript file behind", async () => {
    const dir = scratch();
    const transcript = join(dir, "transcript.jsonl");
    const result = await runProcess({
      argv: ["/no/such/program"],
      // No process starts in a directory that is not there.
      cwd: join(dir, "gone"),
      env: isolatedGitEnv(),
      stdin: "ignore",
      output: () => {},
      onStart: () => {},
      transcript,
      ownGroup: true,
    });
    expect(result).toEqual({
      spawnError: expect.stringContaining("ENOENT"),
      timedOut: false,
      transcript: null,
    });
    expect(existsSync(transcript)).toBe(false);
  });
});

describe("the agent port", () => {
  const port = createAgentPort(isolatedGitEnv());

  function request(dir: string, overrides: Partial<AgentRequest>): AgentRequest & { out: () => string } {
    let out = "";
    return {
      adapter: COMMAND_ADAPTER,
      model: null,
      command: "cat",
      cwd: dir,
      promptPath: join(dir, "prompt.txt"),
      transcriptPath: join(dir, "transcript.txt"),
      timeoutMs: 60_000,
      output: (chunk) => {
        out += chunk;
      },
      onStart: () => {},
      out: () => out,
      ...overrides,
    };
  }

  test("a command template reads the prompt on its standard input; its usage is unknown and it has no final message", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\nline two\n");
    const req = request(dir, {});
    expect(await port.run(req)).toEqual({
      exitCode: 0,
      timedOut: false,
      finalMessage: null,
      questions: null,
      untestable: false,
      usage: "unknown",
      transcriptPath: join(dir, "transcript.txt"),
    });
    expect(req.out()).toBe("the task\nline two\n");
    expect(readFileSync(join(dir, "transcript.txt"), "utf8")).toBe("the task\nline two\n");
  });

  test("{prompt_file} and {cwd} reach the command as they are, whatever characters the paths hold", async () => {
    const dir = join(scratch(), `it's a "dir" $HOME \`x\``);
    mkdirSync(dir);
    const promptPath = join(dir, "the prompt; rm -rf $HOME.txt");
    writeFileSync(promptPath, "the task\n");
    const req = request(dir, { promptPath, command: "printf '%s\\n' {prompt_file} {cwd}; cat {prompt_file}" });
    expect(await port.run(req)).toMatchObject({ exitCode: 0 });
    expect(req.out()).toBe(`${promptPath}\n${dir}\nthe task\n`);
  });

  test("{prompt_file} and {cwd} reach the command as one word each, bare, in double quotes or in single quotes", async () => {
    const dir = join(scratch(), "a dir with spaces and * '\"");
    mkdirSync(dir);
    const promptPath = join(dir, "the prompt.txt");
    writeFileSync(promptPath, "the task\n");
    const forms = [
      "printf '[%s]\\n' {prompt_file} {cwd}",
      `printf '[%s]\\n' "{prompt_file}" "{cwd}"`,
      "printf '[%s]\\n' '{prompt_file}' '{cwd}'",
      `printf '[%s]\\n' "$(printf %s "{prompt_file}")" "$(printf %s {cwd})"`,
      // A subshell inside a command substitution: its `)` does not end the substitution.
      `printf '[%s]\\n' "$( (true); printf %s {prompt_file})" "$( (true); printf %s "{cwd}")"`,
      // A comment with an apostrophe opens no quote.
      `# don't take this for a quote\nprintf '[%s]\\n' {prompt_file} {cwd} # nor this one's`,
    ];
    for (const command of forms) {
      const req = request(dir, { promptPath, command });
      expect(await port.run(req), command).toMatchObject({ exitCode: 0 });
      expect(req.out(), command).toBe(`[${promptPath}]\n[${dir}]\n`);
    }
  });

  test("an unknown adapter and a prompt that cannot be read are spawn errors, with the usage unknown", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\n");
    const unknown = await port.run(request(dir, { adapter: "aider" }));
    expect(unknown).toEqual({
      spawnError: 'unknown agent adapter "aider"',
      timedOut: false,
      finalMessage: null,
      questions: null,
      untestable: false,
      usage: "unknown",
      transcriptPath: null,
    });
    const unreadable = await port.run(request(dir, { promptPath: join(dir, "missing.txt") }));
    expect(unreadable).toMatchObject({
      spawnError: expect.stringContaining("cannot read the prompt"),
      usage: "unknown",
    });
  });

  test("a command template and a model that do not go together are spawn errors: no turn starts", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\n");
    const marker = join(dir, "started");
    const noModel = await port.run(request(dir, { command: `touch ${marker} {model}`, model: null }));
    expect(noModel).toEqual({
      spawnError: "the command template names {model}, and the run has no model",
      timedOut: false,
      finalMessage: null,
      questions: null,
      untestable: false,
      usage: "unknown",
      transcriptPath: null,
    });
    const unpassed = await port.run(request(dir, { command: `touch ${marker}`, model: "m" }));
    expect(unpassed).toMatchObject({
      spawnError: "the run has a model, and the command template has no {model}",
      usage: "unknown",
    });
    expect(existsSync(marker)).toBe(false);
  });

  test.each([
    ["starts with -", "-x"],
    ["is blank", " "],
  ])("a model that %s is a spawn error, as the command line refuses it", async (_what, model) => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\n");
    const marker = join(dir, "started");
    expect(await port.run(request(dir, { command: `touch ${marker} {model}`, model }))).toMatchObject({
      spawnError: `the run's model ${JSON.stringify(model)} is blank or starts with -`,
      usage: "unknown",
    });
    expect(existsSync(marker)).toBe(false);
  });

  test("a turn past its time limit is reported as timed out", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\n");
    expect(await port.run(request(dir, { command: "sleep 60", timeoutMs: 200 }))).toMatchObject({
      exitCode: 143,
      timedOut: true,
      usage: "unknown",
    });
  });
});

// A turn can write the run's worktree from inside the agent's own sandbox, and one with no sandbox the checkout, whose
// node_modules/.bin npx puts first (CORE-1599).
test("an agent and the read of its version start one program: none of the run's worktree, and one of the checkout last", async () => {
  const repo = createFixtureRepo({ "a.txt": "a\n" });
  onTestFinished(repo.cleanup);
  const worktree = scratch();
  writeFileSync(join(worktree, "prompt.txt"), "");
  const npx = startedByNpx(repo);
  const { writeTool } = npx;
  // pnpm exec puts the first entry there, and an empty one is the working directory: both lead into the worktree.
  const first = `./node_modules/.bin::${join(repo.dir, "node_modules/.bin")}`;
  const env = { ...npx.env, PATH: `${first}:${npx.env.PATH}` };
  const turn = async (command: string, from = env, adapter = COMMAND_ADAPTER): Promise<unknown> =>
    await createAgentPort(from).run({
      adapter,
      model: null,
      command,
      cwd: worktree,
      promptPath: join(worktree, "prompt.txt"),
      transcriptPath: join(worktree, "transcript.txt"),
      timeoutMs: 60_000,
      output: () => {},
      onStart: () => {},
    });
  writeTool(repo.dir, "sh", 9);
  writeTool(repo.dir, "pharn-loop-test-tool", 5);
  expect(await turn("pharn-loop-test-tool")).toMatchObject({ exitCode: 5 });
  writeTool(worktree, "pharn-loop-test-tool", 4);
  expect(await turn("pharn-loop-test-tool")).toMatchObject({ exitCode: 5 });

  // Each planted one exits otherwise than the fake `claude` and `codex` do, which come before any of this machine.
  const stub = writeScenario({ steps: [] });
  onTestFinished(stub.cleanup);
  const agents = fakeAgents(env, stub.path, { version: `${CLAUDE_CODE_MIN_VERSION} (Claude Code)` });
  onTestFinished(agents.cleanup);
  const elsewhere = { ...agents.env, PATH: `${first}:${agents.env.PATH}` };
  const onlyHere = { ...env, PATH: `${first}:/usr/bin:/bin` };
  for (const [name, adapter] of [
    ["claude", "claude-code"],
    ["codex", "codex"],
  ] as const) {
    writeTool(repo.dir, name, 9);
    writeTool(worktree, name, 4);
    expect(await turn("", elsewhere, adapter)).toMatchObject({ exitCode: 0 });
    // Where only the checkout has one, that one, and not the worktree's.
    expect(await turn("", onlyHere, adapter)).toMatchObject({ exitCode: 9 });
  }
  expect(agents.calls().map(({ name }) => name)).toEqual(["claude", "codex"]);
  const version = { adapter: "claude-code", cwd: worktree, output: () => {} };
  expect(await createAgentPort(elsewhere).unsupported(version)).toBeNull();
  expect(await createAgentPort(onlyHere).unsupported(version)).toContain("exited 9");
});

describe("the agent's version", () => {
  /** The fake `claude` and `codex`, whose `--version` prints `version` and exits `versionExit`. */
  function fake(options: { version?: string; versionExit?: number }) {
    const agents = fakeAgents(isolatedGitEnv(), "", options);
    onTestFinished(agents.cleanup);
    return agents;
  }

  function unsupported(env: NodeJS.ProcessEnv, adapter: string, out: string[] = []): Promise<string | null> {
    return createAgentPort(env).unsupported({ adapter, cwd: scratch(), output: (chunk) => out.push(chunk) });
  }

  test("Claude Code older than the minimum is refused, naming both versions", async () => {
    const { env, calls } = fake({ version: "2.1.313 (Claude Code)" });
    expect(await unsupported(env, "claude-code")).toBe(
      `Claude Code 2.1.313 is older than ${CLAUDE_CODE_MIN_VERSION}, the oldest version this pharn-loop starts: ` +
        "update it with claude update",
    );
    expect(calls()).toEqual([]);
  });

  test.each([[`${CLAUDE_CODE_MIN_VERSION} (Claude Code)`], ["2.1.346 (Claude Code)"], ["3.0.0"]])(
    "Claude Code %s is taken",
    async (version) => {
      expect(await unsupported(fake({ version }).env, "claude-code")).toBeNull();
    },
  );

  test("a version command that fails, or prints no version, is refused", async () => {
    expect(await unsupported(fake({ versionExit: 1 }).env, "claude-code")).toBe(
      `cannot read Claude Code's version: "claude --version" exited 1`,
    );
    expect(await unsupported(fake({ version: "not a version" }).env, "claude-code")).toBe(
      `cannot read Claude Code's version: "claude --version" printed "not a version"`,
    );
  });

  test("a claude that is not on the PATH is refused", async () => {
    const out: string[] = [];
    const env = { ...isolatedGitEnv(), PATH: `${scratch()}:/bin` };
    expect(await unsupported(env, "claude-code", out)).toBe(
      `cannot read Claude Code's version: "claude --version" exited 127: claude, or a program it starts, was not found`,
    );
    // The shell's own complaint goes to the run's output.
    expect(out.join("")).toContain("claude");
  });

  test("an unknown adapter is refused as a turn would be", async () => {
    expect(await unsupported(isolatedGitEnv(), "aider")).toBe('unknown agent adapter "aider"');
  });

  test.each([["codex"], [COMMAND_ADAPTER]])("%s has no minimum: no version is read", async (adapter) => {
    expect(await unsupported(fake({ versionExit: 1 }).env, adapter)).toBeNull();
  });

  test("a version printed after a notice line is taken", async () => {
    expect(await unsupported(fake({ version: "A notice.\n2.1.346 (Claude Code)" }).env, "claude-code")).toBeNull();
  });

  test("a line too long to keep counts toward the lines read: a version on the eleventh line is not read", async () => {
    const long = "x".repeat(VERSION_LINE_CHARS + 1);
    expect(await unsupported(fake({ version: `${long}\n2.1.346 (Claude Code)` }).env, "claude-code")).toBeNull();
    const tenLong = Array.from({ length: VERSION_LINES }, () => long).join("\n");
    expect(await unsupported(fake({ version: `${tenLong}\n2.1.346 (Claude Code)` }).env, "claude-code")).toBe(
      `cannot read Claude Code's version: "claude --version" printed a first line of more than ${VERSION_LINE_CHARS} characters`,
    );
  });

  // The driver asks `unsupported` at entry and before a resume or an answer goes on. A turn reads no version, so a read
  // that fails once mid-run cannot end a run whose agent passed.
  test("a turn reads no version: a failing version command does not keep the agent from starting", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "prompt.txt"), "the task\n");
    const { env, calls } = fake({ versionExit: 1 });
    let started = false;
    const result = await createAgentPort(env).run({
      adapter: "claude-code",
      model: null,
      command: "claude-code",
      cwd: dir,
      promptPath: join(dir, "prompt.txt"),
      transcriptPath: join(dir, "transcript.jsonl"),
      timeoutMs: 60_000,
      output: () => {},
      onStart: () => {
        started = true;
      },
    });
    expect(result).not.toHaveProperty("spawnError");
    expect(started).toBe(true);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.stdin).toBe("the task\n");
    expect(existsSync(join(dir, "transcript.jsonl"))).toBe(true);
  });
});
