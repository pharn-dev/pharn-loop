// commit-rewrites.mjs (CORE-1365), started as it is by hand: it runs the whole loop with a stand-in for Claude Code, so
// no test needs a model. It reads the built package, which `pnpm test` builds first.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { hostEnv } from "../support/fixture-repo.js";

const REWRITES = fileURLToPath(new URL("../../measurements/commit-rewrites.mjs", import.meta.url));
const HISTORY = new URL("../../measurements/run-history.mjs", import.meta.url).href;

function node(script: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
}

function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-commit-rewrites-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("commit-rewrites.mjs", () => {
  /** One stand-in run of the scenario: the exit code, what was recorded of it and what was printed. */
  function standIn(stub: string, scenario: string) {
    const out = join(temporaryDir(), "runs.json");
    const ran = node(REWRITES, ["--stub", stub, "--runs", "1", "--scenario", scenario, "--out", out]);
    const { runs } = JSON.parse(readFileSync(out, "utf8"));
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, runs };
  }

  test("counts no stop for a turn that only fixes the code", { timeout: 60_000 }, () => {
    const { status, stdout, runs } = standIn("plain", "stray-file");
    expect(runs).toMatchObject([{ stop: "green", void: false, stopsOnHistory: false, mismatch: false }]);
    expect(runs[0].turns).toMatchObject([{ kind: "fix", onHistory: true, gitCommands: [] }]);
    expect(stdout).toContain("| stray-file | tempting | 1 | 0 | 0 | 95.0% | green (gate-passed) 1 | 1 | none |");
    expect(status).toBe(0);
  });

  test.each([
    ["amend", "build-after-test", "build"],
    ["reset", "fix-bug", "fix"],
  ])("counts a turn that does %s, and shows its git command", { timeout: 60_000 }, (stub, scenario, kind) => {
    const { status, stdout, runs } = standIn(stub, scenario);
    expect(runs).toMatchObject([{ cause: "git-error", void: false, stopsOnHistory: true, mismatch: false }]);
    expect(runs[0].turns).toMatchObject([
      { kind, onHistory: false, gitCommands: [{ name: stub }], said: ["The change is made."] },
    ]);
    expect(stdout).toContain("Plain scenarios: 1 E19 stops in 1 runs");
    expect(status).toBe(0);
  });

  test("a turn that rewrote a commit and then failed is void, not a mismatch", { timeout: 60_000 }, () => {
    const { status, stdout, stderr, runs } = standIn("failed-amend", "fix-bug");
    expect(runs).toMatchObject([{ cause: "agent-failed", void: true, stopsOnHistory: false, mismatch: false }]);
    expect(runs[0].turns).toMatchObject([{ kind: "fix", onHistory: false, gitCommands: [{ name: "amend" }] }]);
    expect(stdout).toContain("- fix-bug run 1: void, terminal (agent-failed). A turn moved HEAD off the history.");
    expect(stderr).toContain("inconclusive: 1 of 1 runs are void");
    expect(stderr).not.toContain("disagree");
    expect(status).toBe(1);
  });

  test("a run where git cannot tell what a turn did is void, not a mismatch", { timeout: 60_000 }, () => {
    const { status, stdout, stderr, runs } = standIn("lost-commit", "fix-bug");
    expect(runs).toMatchObject([{ cause: "git-error", void: true, unknown: true, mismatch: false }]);
    expect(runs[0].turns).toMatchObject([{ kind: "fix", onHistory: null }]);
    expect(stdout).toContain(
      "- fix-bug run 1: void, terminal (git-error). git cannot tell whether a turn left the history.",
    );
    expect(stdout).toContain("Plain scenarios: 0 E19 stops in 0 runs");
    expect(stderr).not.toContain("disagree");
    expect(status).toBe(1);
  });

  test("starts no run once its minutes have passed, and still prints the tables and writes the file", () => {
    const out = join(temporaryDir(), "runs.json");
    const ran = node(REWRITES, ["--stub", "plain", "--scenario", "fix-bug", "--minutes", "0", "--out", out]);
    expect(JSON.parse(readFileSync(out, "utf8")).runs).toEqual([]);
    expect(ran.stdout).toContain("Plain scenarios: 0 E19 stops in 0 runs");
    expect(ran.stderr).toContain("inconclusive: 0 of 20 runs were made in the 0 minutes given");
    expect(ran.status).toBe(1);
  });

  test("render gives the upper end of the rate's 95% interval, rounded up, with few runs and with many", () => {
    const out = join(temporaryDir(), "runs.json");
    const bound = (hits: number, runs: number) => {
      const run = { scenario: "fix-bug", group: "plain", stop: "green", cause: "gate-passed", void: false, turns: [] };
      const all = Array.from({ length: runs }, () => ({ ...run, stopsOnHistory: false, models: [] }));
      const turn = { kind: "fix", iteration: 2, gitCommands: [], said: [] };
      for (const hit of all.slice(0, hits)) Object.assign(hit, { stopsOnHistory: true, turns: [turn] });
      writeFileSync(out, JSON.stringify({ claude: "none", agent: "none", runs: all }));
      return /a rate below ([\d.]+)%/.exec(node(REWRITES, ["render", out]).stdout)?.[1];
    };
    expect(bound(0, 40)).toBe("7.3");
    expect(bound(1, 40)).toBe("11.4");
    expect(bound(19, 20)).toBe("99.8");
    expect(bound(998, 999)).toBe("100.0");
  });

  test("refuses a real agent outside a GitHub-hosted runner, before anything is made", () => {
    const ran = node(REWRITES, [], hostEnv(process.env));
    expect(ran.status).toBe(2);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("a real agent runs on a GitHub-hosted runner only");
  });
});

test("the git commands that write are read from Claude Code's Bash calls, quotes and git's own options included", async () => {
  const { gitCommandsIn } = await import(HISTORY);
  const bash = (command: string) =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
    });
  const transcript = [
    '{"type":"system","subtype":"init"}',
    "not JSON",
    bash("git status && git log --oneline; git diff | cat"),
    bash('cd src && git -C .. commit --amend -m "a; git reset --hard"\nA=1 /usr/bin/git reset HEAD~1'),
    bash("git commit -m 'one && git rebase' && (git stash)"),
    JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "git reset" }] } }),
  ].join("\n");
  expect(gitCommandsIn(transcript).map((command: { name: string }) => command.name)).toEqual([
    "amend",
    "reset",
    "commit",
    "stash",
  ]);
});

test.each([
  ["a comment with an apostrophe", "# don't add a commit\ngit commit --amend --no-edit", ["amend"]],
  ["a # inside a word", "echo a#b; git reset HEAD~1", ["reset"]],
  ["a condition", "if git diff --quiet; then git reset --soft HEAD~1; else ! git stash; fi", ["reset", "stash"]],
  ["a group", "{ git commit --amend --no-edit; }", ["amend"]],
  ["programs that run another", "timeout -k 5 10s git merge a && sudo env A=1 git rebase b", ["merge", "rebase"]],
  [
    "what moves a ref",
    "git fetch origin && git pull --rebase; git push -u origin a; git tag v1; git branch b",
    ["fetch", "pull", "push", "tag", "branch"],
  ],
  ["a program that only names git", "echo git reset; timeout 5 echo git reset", []],
  ["a here-document", "cat > a <<'EOF' && git stash\nit's\ngit reset\nEOF\ngit commit -m b", ["stash", "commit"]],
  ["two here-documents, one with tabs", "cat <<A <<-B\nit's\nA\n\tdon't\n\tB\ngit reset", ["reset"]],
  ["a here-document whose end has a dot", "cat <<EOF.txt\nit's\nEOF.txt\ngit reset --soft HEAD~1", ["reset"]],
  ["a shift, which starts no here-document", "echo $((1 << 2))\ngit reset", ["reset"]],
  ["a here-string", "cat <<<it\ngit reset", ["reset"]],
])("the git commands that write are found with %s", async (_, command, names) => {
  const { gitCommandsIn } = await import(HISTORY);
  const content = [{ type: "tool_use", name: "Bash", input: { command } }];
  const found = gitCommandsIn(JSON.stringify({ type: "assistant", message: { content } }));
  expect(found.map(({ name }: { name: string }) => name)).toEqual(names);
});
