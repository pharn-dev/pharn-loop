import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  EXIT_OK,
  EXIT_USAGE,
  escapeControlCharacters,
  HELP,
  type Io,
  main,
  OPTIONS,
  onlyCopiesWhy,
} from "../../src/cli.js";
import { holdsControlCharacter } from "../../src/text.js";
import { readVersion, version } from "../../src/version.js";

/** A run id: the command line checks its form before it looks for the run. */
const RUN_ID = "20261211T103500123Z-a1b2c3";

const packageVersion: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

async function run(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = await main(argv, io);
  return { code, stdout, stderr };
}

describe("main", () => {
  test.each([["--version"], ["-v"]])("%s prints the package version", async (flag) => {
    expect(await run(flag)).toEqual({ code: EXIT_OK, stdout: `${packageVersion}\n`, stderr: "" });
  });

  test.each([["--help"], ["-h"]])("%s prints the help", async (flag) => {
    expect(await run(flag)).toEqual({ code: EXIT_OK, stdout: HELP, stderr: "" });
  });

  test("the help lists only the options that exist", () => {
    expect(HELP).toContain("--help");
    expect(HELP).toContain("--version");
    for (const command of ["run", "init", "host", "git-settings", "status", "resume", "answer", "clean"]) {
      expect(HELP).toMatch(new RegExp(`pharn-loop ${command}\\b`));
    }
    expect(HELP).toContain("--setup");
    expect(HELP).toContain("--coverage <report>");
    expect(HELP).toContain("--gate-timeout <minutes>");
    expect(HELP).toContain("--gate-floor <minutes>");
    // Every option the parser takes is in the help: the options of run come from the configuration's keys.
    for (const option of Object.keys(OPTIONS)) expect(HELP).toContain(`--${option}`);
    expect(HELP).toContain(".pharn/loop.json");
    // Only init takes --new. Include the continuation lines of run's usage.
    const usage = HELP.split("\n\n").find((section) => section.startsWith("Usage:"));
    const commands = usage?.split("\n  pharn-loop ").slice(1);
    const withNew = commands?.filter((command) => command.includes("--new"));
    expect(withNew?.map((command) => command.split("\n")[0])).toEqual([
      "init [--agent <agent> ...] [--force | --check | --new]",
    ]);
    expect(HELP).toContain('pharn-loop answer <id> ("<answers>" | --answer-file <file> | -)');
    expect(HELP).toContain("pharn-loop clean [<id>] [--dry-run]");
    expect(HELP).toContain("pharn-loop host (accept | revoke | status)");
    expect(HELP).toContain("pharn-loop git-settings accept");
    // Where the acceptance is kept, and that no file of the repository holds it.
    expect(HELP.replaceAll("\n", " ")).toContain(
      "for this repository with host accept, kept in your home directory and never in the repository, or for one run " +
        "with --accept-host-execution",
    );
    expect(HELP).toContain("needs-person (task-unclear)");
    expect(HELP).toContain("gate-changed-files");
    expect(HELP.replaceAll("\n", " ")).toContain("even when it puts the bytes back before it exits");
    // The CI workflow templates are planned (CORE-708, PL4.4): no --ci until they are built.
    expect(HELP.replaceAll("\n", " ")).toContain("One with a .git part is refused: no commit holds a file there.");
    expect(HELP).not.toContain("--ci");
  });

  test("no argument is a usage error", async () => {
    const result = await run();
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`pharn-loop: no command given\n\n${HELP}`);
  });

  test("an unknown command is a usage error, shown as a JSON string", async () => {
    const result = await run("deploy\u001b[2J");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('unknown command "deploy\\u001b[2J"');
    expect(result.stderr).not.toContain("\u001b");
  });

  test("an unknown command's DEL and C1 control characters are escaped too", async () => {
    const result = await run("deploy\u009b2J\u007f");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain('unknown command "deploy\\u009b2J\\u007f"');
    expect(result.stderr).not.toMatch(/[\u007f-\u009f]/);
  });

  test("an unknown option is a usage error", async () => {
    const result = await run("--nope");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^pharn-loop: Unknown option '--nope'/);
  });

  test.each([
    ["deploy", "--version"],
    ["--version", "deploy"],
    ["--help", "deploy"],
    ["-h", "deploy"],
  ])("an unknown command next to a flag is still a usage error: %s %s", async (...argv) => {
    const result = await run(...argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('unknown command "deploy"');
  });

  test("an unknown option's control characters are escaped in the message", async () => {
    const result = await run("--bad\u001b[2J");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("--bad\\u001b[2J");
    expect(result.stderr).not.toContain("\u001b");
  });
});

describe("usage errors of the commands", () => {
  test.each([
    [["run"], "run needs a task"],
    [["run", "  "], "run needs a task"],
    [["run", "a", "b", "--agent-command", "x", "--gate", "g"], "run takes one task"],
    [["run"], "run needs a task: give it as an argument, with --task-file <file>, or as - to read standard input"],
    [
      ["run", "a", "--task-file", "t.md", "--agent-command", "x"],
      "run takes one task: an argument, --task-file <file> or - for standard input",
    ],
    [
      ["run", "-", "--task-file", "t.md", "--agent-command", "x"],
      "run takes one task: an argument, --task-file <file> or - for standard input",
    ],
    [["run", "--task-file", "a.md", "--task-file", "b.md"], "run takes one --task-file"],
    [["run", "--task-file=", "--agent-command", "x"], "--task-file takes a file, not an empty one"],
    // A task that cannot be read, or has too many criteria, is refused once the repository is known:
    // test/driver/task-input.test.ts.
    [["status", "--task-file", "t.md"], "--task-file is an option of run, not of status"],
    [["clean", "--task-file", "t.md", "--gate", "g"], "--task-file and --gate are options of run, not of clean"],
    [["run", "task", "--agent-command", " ", "--gate", "g"], "--agent-command takes a command, not an empty one"],
    [
      ["run", "task", "--agent", "claude-code", "--agent-command", "x", "--gate", "g"],
      "run takes --agent or --agent-command, not both",
    ],
    [
      ["run", "task", "--agent", "aider", "--gate", "g"],
      '--agent takes one of claude-code, codex, not "aider": for another agent, use --agent-command',
    ],
    [["run", "task", "--agent", "toString", "--gate", "g"], '--agent takes one of claude-code, codex, not "toString"'],
    [
      ["run", "task", "--agent", "codex", "--agent-timeout", "0", "--gate", "g"],
      '--agent-timeout takes a whole number of minutes, 1 to 35791: "0"',
    ],
    [
      ["run", "task", "--agent", "codex", "--agent-timeout", "1.5", "--gate", "g"],
      "--agent-timeout takes a whole number",
    ],
    [["run", "task", "--agent", "codex", "--agent-timeout=-1", "--gate", "g"], "--agent-timeout takes a whole number"],
    [
      ["run", "task", "--agent", "codex", "--agent-timeout", "1000000", "--gate", "g"],
      "--agent-timeout takes a whole number",
    ],
    [
      ["run", "task", "--agent", "codex", "--gate", "g", "--gate-file", "src/.GIT/hooks/*"],
      '--gate-file "src/.GIT/hooks/*": takes a pattern with no .git part',
    ],
    // Not for its empty part, which another spelling would mend.
    [
      ["run", "task", "--agent", "codex", "--gate", "g", "--gate-file", ".git/"],
      '--gate-file ".git/": takes a pattern with no .git part',
    ],
    // Past 2^31 - 1 ms, Node's timer fires after 1 ms: the turn would be killed at once.
    [
      ["run", "task", "--agent", "codex", "--agent-timeout", "35792", "--gate", "g"],
      '--agent-timeout takes a whole number of minutes, 1 to 35791: "35792"',
    ],
    [["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", " "], "run needs --coverage <report>"],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", "a", "--coverage", "b"],
      "run takes one --coverage",
    ],
    [["run", "task", "--agent-command", "x", "--coverage", "c", "--gate", "g", "--gate", ""], "--gate takes a command"],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", "reports/*.xml"],
      '--junit "reports/*.xml": takes one file, not a glob',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", "/tmp/junit.xml"],
      '--junit "/tmp/junit.xml": takes a path relative to the repository root, not an absolute one',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", " "],
      "--junit takes a file, not an empty one",
    ],
    // What pharn-guard 0.19.0 refuses as a JUnit pattern, which would end the run terminal at its first check.
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", "reports\\junit.xml"],
      '--junit "reports\\\\junit.xml": takes / as the separator, not \\',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", "!junit.xml"],
      '--junit "!junit.xml": takes a path that does not start with !',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", `${"r".repeat(1021)}.xml`],
      `--junit "${"r".repeat(1021)}.xml": takes a path of at most 1024 characters`,
    ],
    [
      [
        "run",
        "task",
        "--agent-command",
        "x",
        "--coverage",
        "c",
        ...Array.from({ length: 17 }, (_, index) => ["--junit", `r${index}.xml`]).flat(),
      ],
      "run takes at most 16 --junit",
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--model", " "],
      "--model takes a model, not an empty one",
    ],
    [
      ["run", "task", "--agent-command", "x {model}", "--coverage", "c", "--model=-x"],
      '--model "-x": takes a model that does not start with -',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--model", "m"],
      "--model is set, and --agent-command has no {model}: put {model} where the agent takes its model",
    ],
    [
      ["run", "task", "--agent-command", "x {model}", "--coverage", "c"],
      // The file's model is not read for a template on the command line, so only --model can give one.
      "--agent-command names {model}, and no model is set: give --model\n",
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--allowed-path", ""],
      "--allowed-path takes a path, not an empty one",
    ],
    [
      [
        "run",
        "task",
        "--agent-command",
        "x",
        "--coverage",
        "c",
        ...Array.from({ length: 65 }, (_, index) => ["--protected-path", `p${index}`]).flat(),
      ],
      "run takes at most 64 --protected-path",
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--setup", "a", "--setup", "b"],
      "run takes at most one --setup",
    ],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", "/tmp/lcov.info"],
      '--coverage "/tmp/lcov.info": takes a path relative to the repository root, not an absolute one',
    ],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", "../lcov.info"],
      '--coverage "../lcov.info": takes a path inside the repository',
    ],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", "coverage/"],
      '--coverage "coverage/": takes a file, not a directory',
    ],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage=-x"],
      '--coverage "-x": takes a path that does not start with -',
    ],
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", "coverage/*.info"],
      '--coverage "coverage/*.info": takes one file, not a glob',
    ],
    // The check port writes the strict policy there during the check, and would remove the report with it.
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", ".pharn-loop-policy.json"],
      '--coverage ".pharn-loop-policy.json": takes another file: .pharn-loop-policy.json is where the loop writes its strict test-integrity policy for the check',
    ],
    [
      ["run", "task", "--agent-command", "x", "--coverage", "c", "--junit", "./.Pharn-Loop-Policy.json"],
      '--junit "./.Pharn-Loop-Policy.json": takes another file: .pharn-loop-policy.json is where the loop writes its strict test-integrity policy for the check',
    ],
    // APFS takes ſ (U+017F) for s, and lower case alone leaves it.
    [
      ["run", "task", "--agent-command", "x", "--gate", "g", "--coverage", ".pharn-loop-policy.j\u017fon"],
      '--coverage ".pharn-loop-policy.j\u017fon": takes another file: .pharn-loop-policy.json is where the loop writes its strict test-integrity policy for the check',
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-timeout", "0", "--coverage", "c"],
      '--gate-timeout takes a whole number of minutes, 1 to 35791: "0"',
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-timeout", "35792", "--coverage", "c"],
      "--gate-timeout takes a whole number",
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-floor", "0", "--coverage", "c"],
      '--gate-floor takes a whole number of minutes, 2 to 35791: "0"',
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-floor", "1", "--coverage", "c"],
      '--gate-floor takes a whole number of minutes, 2 to 35791: "1"',
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-floor", "1.5", "--coverage", "c"],
      "--gate-floor takes a whole number",
    ],
    [["run", "task", "--agent", "codex", "--gate-floor", "x", "--coverage", "c"], "--gate-floor takes a whole number"],
    [
      ["run", "task", "--agent", "codex", "--gate-floor", "35792", "--coverage", "c"],
      '--gate-floor takes a whole number of minutes, 2 to 35791: "35792"',
    ],
    [
      ["run", "task", "--agent", "codex", "--gate-floor", "99999999", "--coverage", "c"],
      "--gate-floor takes a whole number",
    ],
    [
      [
        "run",
        "task",
        "--agent-command",
        "x",
        "--coverage",
        "c",
        ...Array.from({ length: 17 }, () => ["--gate", "g"]).flat(),
      ],
      "run takes at most 16 --gate",
    ],
    [["status", "--agent", "x"], "--agent is an option of run, not of status"],
    [["status", "--junit", "j.xml", "--model", "m"], "--junit and --model are options of run, not of status"],
    [
      ["clean", "--allowed-path", "a", "--protected-path", "p", "--gate", "g"],
      "--gate, --allowed-path and --protected-path are options of run, not of clean",
    ],
    [["status", "--agent-command", "x"], "--agent-command is an option of run, not of status"],
    [["status", "--agent-timeout", "1"], "--agent-timeout is an option of run, not of status"],
    [["resume", "--gate", "g"], "--gate is an option of run, not of resume"],
    [["clean", "--setup", "s"], "--setup is an option of run, not of clean"],
    [["resume", "--gate-floor", "5"], "--gate-floor is an option of run, not of resume"],
    [["resume", "--max-iter", "5"], "--max-iter is an option of run, not of resume"],
    [["run", "task", "--agent", "codex", "--agent", "claude-code"], "run takes one --agent"],
    [["run", "task", "--agent", "codex", "--force"], "--force is an option of init, not of run"],
    [["status", "--check", "--gate", "g"], "--gate is an option of run, not of status; --check is an option of init"],
    [["init", "--task-file", "t.md"], "--task-file is an option of run, not of init"],
    [
      ["init", "--agent", "codex", "--gate", "g", "--coverage", "c"],
      "--gate and --coverage are options of run, not of init",
    ],
    [["init", "now"], "init takes no argument"],
    [["init", "--force", "--check"], "init takes --force or --check, not both"],
    [["init", "--new", "--check"], "init takes --new or --check, not both"],
    [["init", "--new", "--force"], "init takes --new or --force, not both"],
    [["run", "task", "--agent", "codex", "--new"], "--new is an option of init, not of run"],
    [["init", "--agent", "cursor"], '--agent takes one of claude-code, codex, not "cursor"'],
    ...["0", "-1", "1.5", "x", "", "03", "101", "1000", " 3"].map((value): [string[], string] => [
      ["run", "task", "--agent", "codex", `--max-iter=${value}`, "--coverage", "c"],
      `--max-iter takes a whole number of agent turns, 1 to 100: ${JSON.stringify(value)}`,
    ]),
    [["git-settings"], "git-settings takes accept"],
    [["git-settings", "revoke"], "git-settings takes accept"],
    [["git-settings", "accept", "x"], "git-settings takes accept"],
    [["clean", "a", "b"], "clean takes at most one run id"],
    [["clean", "../x"], 'not a run id: "../x"'],
    [["clean", "../x", "--dry-run"], 'not a run id: "../x"'],
    [["status", "--dry-run"], "--dry-run is an option of clean, not of status"],
    [["run", "task", "--agent", "codex", "--dry-run"], "--dry-run is an option of clean, not of run"],
    [["status", "a", "b"], "status takes at most one run id"],
    [["status", "../x"], 'not a run id: "../x"'],
    [["resume"], "resume takes one run id"],
    [["resume", "a", "b"], "resume takes one run id"],
    [["resume", "x\u001b[2J"], 'not a run id: "x\\u001b[2J"'],
    [["answer"], "answer takes a run id, then the answers"],
    [["answer", "../x", "Only /login"], 'not a run id: "../x"'],
    [
      ["answer", RUN_ID],
      "answer needs the answers: give them as an argument, with --answer-file <file>, or as - to read standard input",
    ],
    [["answer", RUN_ID, "  "], "answer needs the answers"],
    [["answer", RUN_ID, "a", "b"], "answer takes the answers as one argument: put them in quotes"],
    [
      ["answer", RUN_ID, "a", "--answer-file", "a.md"],
      "answer takes the answers once: an argument, --answer-file <file> or - for standard input",
    ],
    [
      ["answer", RUN_ID, "-", "--answer-file", "a.md"],
      "answer takes the answers once: an argument, --answer-file <file> or - for standard input",
    ],
    [["answer", RUN_ID, "--answer-file", "a.md", "--answer-file", "b.md"], "answer takes one --answer-file"],
    [["answer", RUN_ID, "--answer-file="], "--answer-file takes a file, not an empty one"],
    [["run", "task", "--answer-file", "a.md"], "--answer-file is an option of answer, not of run"],
    [["answer", RUN_ID, "a", "--task-file", "t.md"], "--task-file is an option of run, not of answer"],
  ])("%j: %s", async (argv, message) => {
    const result = await run(...argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`pharn-loop: ${message}`);
    expect(result.stderr).not.toContain("\u001b");
  });

  test.each([["run"], ["init"], ["status"], ["resume"], ["answer"], ["clean"]])(
    "%s --help prints the help",
    async (command) => {
      expect(await run(command, "--help")).toEqual({ code: EXIT_OK, stdout: HELP, stderr: "" });
    },
  );
});

describe("escapeControlCharacters", () => {
  test("escapes C0, DEL and C1 characters and keeps the rest", () => {
    expect(escapeControlCharacters("a\u0000b\nc\u007fd\u009be é")).toBe("a\\u0000b\\u000ac\\u007fd\\u009be é");
  });

  test("leaves ordinary text as it is", () => {
    expect(escapeControlCharacters("Unknown option '--nope'")).toBe("Unknown option '--nope'");
  });
});

describe("onlyCopiesWhy", () => {
  const C = "a".repeat(40);
  const V = "b".repeat(40);
  const BRANCH = "pharn-loop/feature-a1b2c3";
  const ROOT = "/state/worktrees/20261211T103500123Z-a1b2c3";
  const KEPT = "its worktree holds the only copy of a submodule commit its branch records: ";
  const END = "; once a remote-tracking ref of its copy reaches it, clean removes the run";

  test("names the submodule, the commit, and the push and the fetch that keep it", () => {
    const copy = {
      path: "lib",
      commit: C,
      repository: "/r/.git/worktrees/x/modules/lib",
      checkout: "/w/lib",
      remotes: ["origin"],
    };
    expect(onlyCopiesWhy([copy], BRANCH, ROOT)).toBe(
      `${KEPT}lib at ${C} (git -C /w/lib push -- origin ${C}:refs/heads/${BRANCH} && ` +
        `git -C /w/lib fetch -- origin refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH})${END}`,
    );
  });

  test("pushes to the copy's remote by its name, and says how to drop a copy with no remote", () => {
    const upstream = { path: "lib", commit: C, repository: "/r/m/lib", checkout: "/w/lib", remotes: ["upstream"] };
    expect(onlyCopiesWhy([upstream], BRANCH, ROOT)).toBe(
      `${KEPT}lib at ${C} (git -C /w/lib push -- upstream ${C}:refs/heads/${BRANCH} && ` +
        `git -C /w/lib fetch -- upstream refs/heads/${BRANCH}:refs/remotes/upstream/${BRANCH})${END}`,
    );
    const none = { path: "emb", commit: C, repository: "/w/emb/.git", checkout: "/w/emb", remotes: [] };
    expect(onlyCopiesWhy([none], BRANCH, ROOT)).toBe(
      `${KEPT}emb at ${C} (its repository has no remote: git worktree remove --force ${ROOT} drops it)${END}`,
    );
  });

  test("pushes to origin among several remotes, else to the first, and names the others", () => {
    const at = { path: "lib", commit: C, repository: "/r/m/lib", checkout: "/w/lib" };
    const commands = (remote: string) =>
      `git -C /w/lib push -- ${remote} ${C}:refs/heads/${BRANCH} && ` +
      `git -C /w/lib fetch -- ${remote} refs/heads/${BRANCH}:refs/remotes/${remote}/${BRANCH}`;
    expect(onlyCopiesWhy([{ ...at, remotes: ["fork", "mirror", "origin"] }], BRANCH, ROOT)).toBe(
      `${KEPT}lib at ${C} (${commands("origin")}) (or another of its remotes: fork, mirror)${END}`,
    );
    expect(onlyCopiesWhy([{ ...at, remotes: ["fork", "upstream"] }], BRANCH, ROOT)).toBe(
      `${KEPT}lib at ${C} (${commands("fork")}) (or another of its remotes: upstream)${END}`,
    );
  });

  test("puts -- before a remote named like an option, so git reads it as the remote", () => {
    const copy = { path: "lib", commit: C, repository: "/r/m/lib", checkout: "/w/lib", remotes: ["--no-verify", "-x"] };
    expect(onlyCopiesWhy([copy], BRANCH, ROOT)).toBe(
      `${KEPT}lib at ${C} (git -C /w/lib push -- --no-verify ${C}:refs/heads/${BRANCH} && ` +
        `git -C /w/lib fetch -- --no-verify refs/heads/${BRANCH}:refs/remotes/--no-verify/${BRANCH}) ` +
        `(or another of its remotes: -x)${END}`,
    );
  });

  test("names each of several on a branch of its own, and a copy whose checkout is gone by its git directory", () => {
    const lib = { path: "lib", commit: C, repository: "/r/m/lib", checkout: "/w/lib", remotes: ["origin"] };
    const vendor = {
      path: "lib/vendor",
      commit: V,
      repository: "/r/m/lib/modules/vendor",
      checkout: null,
      remotes: ["origin"],
    };
    const at = "git --git-dir=/r/m/lib/modules/vendor --work-tree=/r/m/lib/modules/vendor";
    const ofC = `${BRANCH}-${C.slice(0, 12)}`;
    const ofV = `${BRANCH}-${V.slice(0, 12)}`;
    expect(onlyCopiesWhy([lib, vendor], BRANCH, ROOT)).toBe(
      "its worktree holds the only copy of 2 submodule commits its branch records: " +
        `lib at ${C} (git -C /w/lib push -- origin ${C}:refs/heads/${ofC} && ` +
        `git -C /w/lib fetch -- origin refs/heads/${ofC}:refs/remotes/origin/${ofC}), ` +
        `lib/vendor at ${V} (${at} push -- origin ${V}:refs/heads/${ofV} && ` +
        `${at} fetch -- origin refs/heads/${ofV}:refs/remotes/origin/${ofV}); ` +
        "once a remote-tracking ref of each one's copy reaches its commit, clean removes the run",
    );
  });

  test("gives two copies of one remote two branches", () => {
    const one = { path: "a", commit: C, repository: "/r/m/a", checkout: "/w/a", remotes: ["origin"] };
    const two = { path: "b", commit: V, repository: "/r/m/b", checkout: "/w/b", remotes: ["origin"] };
    const refs = [...onlyCopiesWhy([one, two], BRANCH, ROOT).matchAll(/push -- origin [0-9a-f]+:(\S+)/g)].map(
      (match) => match[1],
    );
    expect(refs).toEqual([`refs/heads/${BRANCH}-aaaaaaaaaaaa`, `refs/heads/${BRANCH}-bbbbbbbbbbbb`]);
  });

  test("quotes every argument for sh", () => {
    const dir = "/w/l ib$(touch x)";
    const copy = { path: "l ib$(touch x)", commit: C, repository: "/r/m/l ib", checkout: dir, remotes: ["my remote"] };
    const why = onlyCopiesWhy([copy], "pharn-loop/a b", ROOT);
    expect(why).toContain(
      `git -C '/w/l ib$(touch x)' push -- 'my remote' '${C}:refs/heads/pharn-loop/a b' && ` +
        `git -C '/w/l ib$(touch x)' fetch -- 'my remote' 'refs/heads/pharn-loop/a b:refs/remotes/my remote/pharn-loop/a b'`,
    );
    const gone = { path: "lib", commit: C, repository: "/r/m/l'ib", checkout: null, remotes: ["o'r", "a b"] };
    expect(onlyCopiesWhy([gone], BRANCH, ROOT)).toContain(
      `(git '--git-dir=/r/m/l'\\''ib' '--work-tree=/r/m/l'\\''ib' push -- 'o'\\''r' ${C}:refs/heads/${BRANCH} && ` +
        `git '--git-dir=/r/m/l'\\''ib' '--work-tree=/r/m/l'\\''ib' fetch -- 'o'\\''r' ` +
        `'refs/heads/${BRANCH}:refs/remotes/o'\\''r/${BRANCH}') (or another of its remotes: 'a b')`,
    );
    const none = onlyCopiesWhy([{ ...copy, remotes: [] }], BRANCH, "/s/w t");
    expect(none).toContain("git worktree remove --force '/s/w t' drops it");
  });

  test("gives no command whose argument holds a control character, and shows it with its escapes", () => {
    // Escaped, a real newline in a path would name another directory: the command is not given whole.
    const checkout = { path: "l\nib", commit: C, repository: "/r/m/l\nib", checkout: "/w/l\nib", remotes: ["origin"] };
    const push = `push -- origin ${C}:refs/heads/${BRANCH}`;
    const fetch = `fetch -- origin refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`;
    const shown = onlyCopiesWhy([checkout], BRANCH, ROOT);
    expect(shown).toBe(
      `${KEPT}l\\u000aib at ${C} (/w/l\\u000aib: its path holds a control character: ` +
        `run \`git ${push}\` and \`git ${fetch}\` inside that repository)${END}`,
    );
    expect(shown).not.toContain("git -C");
    // A git directory whose checkout is gone is read by itself: its core.worktree names a directory that is gone.
    const gone = { ...checkout, checkout: null, remotes: ["origin", "up"] };
    expect(onlyCopiesWhy([gone], BRANCH, ROOT)).toBe(
      `${KEPT}l\\u000aib at ${C} (/r/m/l\\u000aib: its path holds a control character: ` +
        `run \`git --git-dir=. --work-tree=. ${push}\` and \`git --git-dir=. --work-tree=. ${fetch}\` ` +
        `inside that repository) (or another of its remotes: up)${END}`,
    );
    // A copy beside it whose arguments hold none keeps its whole command.
    const plain = { path: "a", commit: V, repository: "/r/m/a", checkout: "/w/a", remotes: ["origin"] };
    const both = onlyCopiesWhy([checkout, plain], BRANCH, ROOT);
    expect(both).toContain(`a at ${V} (git -C /w/a push -- origin ${V}:refs/heads/${BRANCH}-bbbbbbbbbbbb && `);
    expect(both).toContain(`l\\u000aib at ${C} (/w/l\\u000aib: its path holds a control character: run \``);
    // A remote's name, or the branch's, that holds one is said to.
    const remote = { ...plain, remotes: ["o\u0085r"] };
    expect(onlyCopiesWhy([remote], BRANCH, ROOT)).toContain(
      `(/w/a: its remote's name holds a control character: run \`git push -- 'o\\u0085r' `,
    );
    expect(onlyCopiesWhy([plain], "pharn-loop/a\tb", ROOT)).toContain(
      "(/w/a: the branch's name holds a control character: run `git push -- origin ",
    );
    // With no remote, the run's worktree it says to remove is shown, and no command for it.
    const none = onlyCopiesWhy([{ ...plain, remotes: [] }], BRANCH, "/s/w\nt");
    expect(none).toContain(
      "its repository has no remote: removing the run's worktree with git worktree remove --force drops it; " +
        "its path, /s/w\\u000at, holds a control character",
    );
    for (const why of [shown, both, none]) expect(holdsControlCharacter(why)).toBe(false);
  });
});

describe("readVersion", () => {
  test("version comes from package.json", () => {
    expect(version).toBe(packageVersion);
  });

  test.each([[null], ["0.1.0"], [{}], [{ version: 1 }], [{ version: "" }]])("rejects %j", (manifest) => {
    expect(() => readVersion(manifest)).toThrow("package.json has no version");
  });
});
