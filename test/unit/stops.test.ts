// The stops and causes are closed lists, and the state validator refuses any value that is not in them.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseState, STATE_VERSION, StateError, validateState } from "../../src/driver/state.js";
import { CAUSES, isCause, isStop, STOPS, stopReason } from "../../src/driver/stops.js";
import { sampleState, sampleStep } from "../support/sample-state.js";

/** The commit of an agent turn, and one a gate command moved HEAD to after it. */
const TURN = "1111111111111111111111111111111111111111";
const MOVED = "2222222222222222222222222222222222222222";
/** A build turn that asked a question and changed no file. */
const ASKED = sampleStep({ kind: "build", iteration: 1, questions: ["Which route?"] });

/** A run stopped after a build turn that left something running, whose stop also holds `more`. */
const left = (more: Record<string, unknown>): Record<string, unknown> => ({
  phase: "stopped",
  stop: { stop: "terminal", cause: "agent-failed", step: "build (iteration 1)", why: "it cannot tell", ...more },
  steps: [sampleStep({ kind: "build", iteration: 1 })],
});

const USAGE = { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0, costUsd: 0.5 };

describe("why a run stopped", () => {
  const stopped = (more: Record<string, unknown>) =>
    sampleState({
      phase: "stopped",
      stop: { stop: "terminal", cause: "git-error", step: "build (iteration 1)", ...more },
      steps: [sampleStep({ kind: "build", iteration: 1 })],
    });

  test("is kept with a git-error, and a state of a run that recorded none is read too (CORE-1659)", () => {
    expect(validateState(stopped({ why: "bad object" })).stop?.why).toBe("bad object");
    expect(validateState(stopped({})).stop?.why).toBeUndefined();
  });

  test("is a text", () => {
    expect(() => validateState(stopped({ why: 1 }))).toThrow(StateError);
  });
});

describe("the closed lists", () => {
  test("the stops are exactly the five of the design", () => {
    expect([...STOPS]).toEqual(["green", "cap", "terminal", "needs-person", "blocked-at-entry"]);
  });

  test("every cause belongs to a stop in the stop list", () => {
    for (const [cause, stop] of Object.entries(CAUSES)) {
      expect(isCause(cause), cause).toBe(true);
      expect(isStop(stop), `${cause} -> ${stop}`).toBe(true);
    }
  });

  test("docs/stops.md has a row for each cause but the green one, under its stop", () => {
    const page = readFileSync(new URL("../../docs/stops.md", import.meta.url), "utf8");
    const rows = page.split(/^## /m).flatMap((section) => {
      const stop = /^`([\w-]+)`/.exec(section)?.[1];
      return [...section.matchAll(/^\| `([\w-]+)` /gm)].flatMap(([, cause]) => (stop ? [`${cause} -> ${stop}`] : []));
    });
    const causes = Object.entries(CAUSES).filter(([, stop]) => stop !== "green");
    expect(rows.sort()).toEqual(causes.map(([cause, stop]) => `${cause} -> ${stop}`).sort());
  });

  test.each([["red"], ["Green"], [""], [null], [1]])("%j is not a stop", (value) => {
    expect(isStop(value)).toBe(false);
  });

  test.each([["agent-hung"], ["toString"], ["__proto__"], [""], [null]])("%j is not a cause", (value) => {
    expect(isCause(value)).toBe(false);
  });

  test("needs-person has a cause for each thing only a person can do", () => {
    const causes = Object.entries(CAUSES).filter(([, stop]) => stop === "needs-person");
    expect(causes.map(([cause]) => cause)).toEqual([
      "review-requested",
      "split-requested",
      "gate-command-changed",
      "gate-changed-files",
      "task-unclear",
      "non-test-change",
      "tests-do-not-detect-change",
      "tests-not-red",
    ]);
    expect(stopReason("review-requested", "s").stop).toBe("needs-person");
    expect(stopReason("task-unclear", "build (iteration 1)").stop).toBe("needs-person");
  });

  test("blocked-at-entry has a cause for each thing that stops a run before any agent turn", () => {
    const causes = Object.entries(CAUSES).filter(([, stop]) => stop === "blocked-at-entry");
    expect(causes.map(([cause]) => cause)).toEqual([
      "base-red",
      "base-unmeasured",
      "coverage-missing",
      "setup-failed",
      "gate-changed-at-entry",
      "gate-changed-files-at-entry",
      "agent-unsupported",
      "no-test-command",
    ]);
  });

  test("terminal has a cause for each error the run cannot go on after", () => {
    const causes = Object.entries(CAUSES).filter(([, stop]) => stop === "terminal");
    expect(causes.map(([cause]) => cause)).toEqual([
      "agent-failed",
      "agent-timeout",
      "gate-error",
      "check-error",
      "git-error",
      "report-error",
      "interrupted-agent-turn",
    ]);
    expect(stopReason("report-error", "gate (iteration 1)").stop).toBe("terminal");
  });

  test("a stop reason takes its stop from the cause", () => {
    expect(stopReason("base-red", "entry gate")).toEqual({
      stop: "blocked-at-entry",
      cause: "base-red",
      step: "entry gate",
    });
  });
});

/** A file of the base that a filter converts, as the state records it. */
const CONVERTED = { filter: "git-crypt", blob: "ab".repeat(20), sha256: "cd".repeat(32), size: 6 };

/** What the refusal of a state of `version` says, whatever the version is now. */
const notNow = (version: number, then = ""): RegExp => new RegExp(`version is ${version}, not ${STATE_VERSION}${then}`);
const LEFT_TO_DO = ": the pharn-loop that started the run can go on with it or clean it, or remove it by hand";

describe("validateState", () => {
  test("accepts a running state, one in setup and a stopped one", () => {
    expect(validateState(sampleState())).toEqual(sampleState());
    const settingUp = sampleState({ phase: "setup", setup: "pnpm install" });
    expect(validateState(settingUp)).toEqual(settingUp);
    const squashed = sampleState({
      phase: "stopped",
      stop: { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" },
      squash: "0123456789abcdef0123456789abcdef01234567",
      swap: { kind: "off", why: "no-test-command" },
    });
    expect(validateState(squashed)).toEqual(squashed);
    const stopped = sampleState({
      phase: "stopped",
      steps: [sampleStep(), sampleStep({ seq: 2, exitCode: null, spawnError: "spawn sh ENOENT" })],
      stop: { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" },
      swap: { kind: "off", why: "not-one-command" },
      inFlight: {
        seq: 3,
        kind: "build",
        iteration: 1,
        command: "agent",
        timeoutMs: 60_000,
        pid: 99,
        pidStart: null,
        startedAt: "t",
        workTree: null,
      },
    });
    expect(validateState(stopped)).toEqual(stopped);
  });

  test("accepts the digest of the coverage report the check at entry kept (CORE-1367)", () => {
    const process = { pid: 7, start: "Thu Dec 24 16:57:15 2026", command: "sleep 60" };
    const beside = sampleState(left({ left: [process], goesOn: "gate" }) as Parameters<typeof sampleState>[0]);
    expect(validateState(beside)).toEqual(beside);
    const kept = sampleState({ baseCoverage: "0123456789abcdef".repeat(4) });
    expect(validateState(kept)).toEqual(kept);
  });

  test("accepts the digests of the JUnit reports kept for the swap check, and a run that kept none (CORE-1944)", () => {
    const kept = sampleState({ junit: ["a.xml", "b.xml"], keptJunit: ["0123456789abcdef".repeat(4), null] });
    expect(validateState(kept)).toEqual(kept);
    expect(sampleState()).not.toHaveProperty("keptJunit");
  });

  test("accepts a run started with no PATH, whose state names no git", () => {
    const pathless = sampleState({ git: null });
    expect(validateState(pathless)).toEqual(pathless);
  });

  test("accepts a run stopped at entry because its agent is not supported, with no step", () => {
    const unsupported = sampleState({
      phase: "stopped",
      steps: [],
      stop: {
        stop: "blocked-at-entry",
        cause: "agent-unsupported",
        step: 'agent "claude-code": Claude Code 2.1.313 is older than 2.1.314',
      },
    });
    expect(validateState(unsupported)).toEqual(unsupported);
  });

  test.each([
    ["a stop that is not in the list", { stop: "done", cause: "gate-passed", step: "s" }, /stop\.stop "done"/],
    [
      "a cause that is not in the list",
      { stop: "terminal", cause: "agent-hung", step: "s" },
      /stop\.cause "agent-hung"/,
    ],
    ["a cause of another stop", { stop: "terminal", cause: "gate-passed", step: "s" }, /belongs to the stop green/],
  ])("refuses %s", (_name, stop, message) => {
    expect(() => validateState(sampleState({ phase: "stopped", stop: stop as never }))).toThrow(message);
  });

  const fields = Object.keys(sampleState());
  test.each(fields)("refuses a state without %s", (field) => {
    const state: Record<string, unknown> = { ...sampleState() };
    delete state[field];
    expect(() => validateState(state)).toThrow(StateError);
  });

  test.each([
    ["version 1, from before runs had a worktree", { version: 1 }, notNow(1)],
    ["version 5, from before a step recorded what was red", { version: 5 }, notNow(5)],
    ["version 6, from before a run named JUnit files", { version: 6 }, notNow(6)],
    ["version 7, from before a run kept its task's acceptance criteria", { version: 7 }, notNow(7)],
    ["version 8, from before a build turn could ask questions", { version: 8 }, notNow(8)],
    ["version 9, from before a run kept the model it asks for", { version: 9 }, notNow(9)],
    ["version 10, from before a run could stop on an agent it does not start", { version: 10 }, notNow(10)],
    ["version 11, from before a run compared the gate's definition with its base", { version: 11 }, notNow(11)],
    ["version 12, from before a run recorded where it executes", { version: 12 }, notNow(12)],
    ["version 13, from before the check ran test integrity in block mode with a policy", { version: 13 }, notNow(13)],
    ["version 14, from before a check held the coverage report against the base round's", { version: 14 }, notNow(14)],
    ["version 15, from before a run could write its tests first", { version: 15 }, notNow(15)],
    ["version 16, from before a step recorded the files a gate command changed", { version: 16 }, notNow(16)],
    [
      "version 17, from before a run compared submodules with the commit that records them",
      { version: 17 },
      notNow(17),
    ],
    [
      "version 18, from before a step recorded the files a gate command wrote and put back",
      { version: 18 },
      notNow(18),
    ],
    ["version 19, from before a run could stop on a report it cannot remove", { version: 19 }, notNow(19)],
    ["version 20, from before a run recorded the submodules that are not checked out", { version: 20 }, notNow(20)],
    ["version 21, from before each round started from the commit alone", { version: 21 }, notNow(21)],
    ["version 22, from before a run kept the git it started with", { version: 22 }, notNow(22)],
    ["version 23, from before a run kept the digest of the base round's coverage report", { version: 23 }, notNow(23)],
    ["version 24, from before a run recorded the filters of its base", { version: 24 }, notNow(24)],
    [
      "version 25, from before a run recorded the submodules whose files are not as committed",
      { version: 25 },
      notNow(25),
    ],
    ["version 26, from before a run recorded what a sparse submodule leaves out", { version: 26 }, notNow(26)],
    [
      "version 27, from before a run recorded the submodules where git tracks other files than their commits hold",
      { version: 27 },
      notNow(27),
    ],
    [
      "version 28, from before a run recorded the person's replace refs, which says what to do with the run",
      { version: 28 },
      notNow(28, LEFT_TO_DO),
    ],
    [
      "version 29, from before a run recorded the repository's hooks and git settings",
      { version: 29 },
      notNow(29, LEFT_TO_DO),
    ],
    ["version 30, from before a run recorded what its steps are marked with", { version: 30 }, notNow(30)],
    ["version 31, from before a run recorded where the refs lead", { version: 31 }, notNow(31)],
    ["version 32, from before a run kept which refs moved", { version: 32 }, notNow(32)],
    ["version 33, from before a run recorded what info/exclude names", { version: 33 }, notNow(33)],
    ["version 34, from before a run kept where an earlier run found the refs", { version: 34 }, notNow(34)],
    ["version 35, from before a run ran the swap check", { version: 35 }, notNow(35)],
    [
      "version 36, which can hold a secret argument of a command that a setting names, and says what to do with the run",
      { version: 36 },
      notNow(36, LEFT_TO_DO),
    ],
    ["no mark of its steps", { stepMark: undefined }, /stepMark is not a whole number/],
    ["a mark that is no whole number", { stepMark: 6.5 }, /stepMark is not a whole number/],
    ["a list of processes a step left with none", left({ left: [] }), /stop\.left is not a list of processes/],
    ["a process a step left with no id", left({ left: [{ pid: 0, start: "", command: "" }] }), /stop\.left\[0\]\.pid/],
    ["one with no command", left({ left: [{ pid: 7, start: "" }] }), /stop\.left\[0\]\.command is not a text/],
    ["a stop that goes on at no phase after a turn", left({ goesOn: "check" }), /stop\.goesOn is not a phase/],
    [
      "one that goes on, of a cause that is not the turn's",
      left({ goesOn: "gate", stop: "terminal", cause: "gate-error" }),
      /stop\.goesOn is not a phase/,
    ],
    [
      "one that goes on after a step that is no agent turn",
      { ...left({ goesOn: "gate" }), steps: [sampleStep({ kind: "gate" })] },
      /stop\.goesOn is set, and the last step is not an agent turn/,
    ],
    ["no conversions", { conversions: undefined }, /conversions is not an object/],
    ["conversions with no filters", { conversions: { files: {}, keys: {} } }, /conversions\.filters is not an object/],
    [
      "a filter's setting that is not text",
      { conversions: { filters: { "filter.x.clean": 1 }, files: {}, keys: {} } },
      /conversions\.filters has an entry that is not a setting: "filter\.x\.clean"/,
    ],
    [
      "a filter's setting with a NUL",
      { conversions: { filters: { "filter.x.clean": "a\0b" }, files: {}, keys: {} } },
      /conversions\.filters has an entry that is not a setting/,
    ],
    [
      "a converted file with no path",
      { conversions: { filters: {}, files: { "": CONVERTED }, keys: {} } },
      /conversions\.files has an entry that is not a path: ""/,
    ],
    [
      "a converted file with no filter",
      { conversions: { filters: {}, files: { a: { ...CONVERTED, filter: null } }, keys: {} } },
      /conversions\.files\["a"\]\.filter is not a string/,
    ],
    [
      "a converted file whose blob is not an id",
      { conversions: { filters: {}, files: { a: { ...CONVERTED, blob: "HEAD" } }, keys: {} } },
      /conversions\.files\["a"\]\.blob is not an object id/,
    ],
    [
      "a converted file whose digest is not one",
      { conversions: { filters: {}, files: { a: { ...CONVERTED, sha256: "G".repeat(64) } }, keys: {} } },
      /conversions\.files\["a"\]\.sha256 is not a SHA-256/,
    ],
    [
      "a converted file with a negative size",
      { conversions: { filters: {}, files: { a: { ...CONVERTED, size: -1 } }, keys: {} } },
      /conversions\.files\["a"\]\.size is not an integer >= 0/,
    ],
    [
      "a key whose digest is not one",
      { conversions: { filters: {}, files: {}, keys: { default: "ab" } } },
      /conversions\.keys has an entry that is not a key and a SHA-256: "default"/,
    ],
    ["a relative git", { git: "bin/git" }, /git is not null or an absolute path/],
    ["a git that is not text", { git: 7 }, /git is not null or an absolute path/],
    ["a git with a NUL", { git: "/usr/bin/git\0" }, /git is not null or an absolute path/],
    ["no checker policy", { checker: { version: "0.16.0", command: "c" } }, /checker\.policy is not a string/],
    [
      "a checker policy outside the worktree",
      { checker: { version: "0.16.0", command: "c", policy: "../policy.json" } },
      /checker\.policy is not a path inside the worktree/,
    ],
    [
      "an absolute checker policy",
      { checker: { version: "0.16.0", command: "c", policy: "/tmp/policy.json" } },
      /checker\.policy is not a path inside the worktree/,
    ],
    ["no watch", { watch: undefined }, /watch is not an object/],
    [
      "watched scripts that are not a list",
      { watch: { scripts: "test", keys: [], files: [] } },
      /watch\.scripts is not a list/,
    ],
    ["no watched keys", { watch: { scripts: [], files: [] } }, /watch\.keys is not a list/],
    [
      "watched files that are not a list",
      { watch: { scripts: [], keys: [], files: null } },
      /watch\.files is not a list/,
    ],
    [
      "an empty watched script",
      { watch: { scripts: [""], keys: [], files: [] } },
      /watch\.scripts\[0\] is not a non-empty/,
    ],
    ["an empty watched key", { watch: { scripts: [], keys: [""], files: [] } }, /watch\.keys\[0\] is not a non-empty/],
    [
      "a watched file with a NUL",
      { watch: { scripts: [], keys: [], files: ["a\0b"] } },
      /watch\.files\[0\] is not a non-empty/,
    ],
    ["ignored gate files that are a list", { ignoredGateFiles: [] }, /ignoredGateFiles is not an object/],
    ["an ignored gate file with no hash", { ignoredGateFiles: { "a.json": "" } }, /ignoredGateFiles has an entry/],
    [
      "submodules from before the first turn that are a list",
      { submodulesBeforeTurns: [] },
      /submodulesBeforeTurns is not an object/,
    ],
    [
      "a submodule from before the first turn with no id",
      { submodulesBeforeTurns: { lib: "" } },
      /submodulesBeforeTurns has an entry that is not a path and an id: "lib"/,
    ],
    [
      "a submodule from before the first turn with an empty path",
      { submodulesBeforeTurns: { "": "files:ab12" } },
      /submodulesBeforeTurns has an entry that is not a path and an id: ""/,
    ],
    [
      "altered submodules from before the first turn that are a list",
      { alteredSubmodulesBeforeTurns: [] },
      /alteredSubmodulesBeforeTurns is not an object/,
    ],
    [
      "an altered submodule from before the first turn with no id",
      { alteredSubmodulesBeforeTurns: { lib: "" } },
      /alteredSubmodulesBeforeTurns has an entry that is not a path and an id: "lib"/,
    ],
    [
      "no record of the altered submodules from before the first turn",
      { alteredSubmodulesBeforeTurns: undefined },
      /alteredSubmodulesBeforeTurns is not an object/,
    ],
    ["git settings from before the first turn that are a list", { gitSettings: [] }, /gitSettings is not an object/],
    ["no record of the git settings", { gitSettings: undefined }, /gitSettings is not an object/],
    [
      "a git setting that is no more than a hash",
      { gitSettings: { 'git setting "a.b"': "ab12" } },
      /gitSettings\["git setting \\"a\.b\\""\] is not an object/,
    ],
    [
      "a git setting that says a change no run knows stops none",
      { gitSettings: { x: { hash: "ab12", shows: "", passes: "gone", goes: null } } },
      /gitSettings has an entry that is not a setting: "x"/,
    ],
    [
      "a git setting of which a round removes what no run knows",
      { gitSettings: { x: { hash: "ab12", shows: "", passes: null, goes: "all" } } },
      /gitSettings has an entry that is not a setting: "x"/,
    ],
    [
      "a git setting whose whole name is empty",
      { gitSettings: { x: { hash: "ab12", shows: "", passes: null, goes: null, whole: "" } } },
      /gitSettings has an entry that is not a setting: "x"/,
    ],
    ["no record of the submodules' settings", { submoduleSettings: undefined }, /submoduleSettings is not an object/],
    [
      "submodules' settings of the entry round, which has none",
      { submoduleSettings: { iteration: 0, settings: {} } },
      /submoduleSettings\.iteration/,
    ],
    [
      "submodules' settings that are no settings",
      { submoduleSettings: { iteration: 1, settings: { x: {} } } },
      /submoduleSettings\.settings has an entry that is not a setting: "x"/,
    ],
    ["no word of the changed git settings", { gitSettingChanges: undefined }, /gitSettingChanges is not a list/],
    ["changed git settings that are no list", { gitSettingChanges: {} }, /gitSettingChanges is not a list/],
    [
      "submodules not checked out before the first turn that are a list",
      { notCheckedOutBeforeTurns: [] },
      /notCheckedOutBeforeTurns is not an object/,
    ],
    [
      "a submodule not checked out before the first turn with no id",
      { notCheckedOutBeforeTurns: { lib: "" } },
      /notCheckedOutBeforeTurns has an entry that is not a path and an id: "lib"/,
    ],
    [
      "a submodule not checked out before the first turn with an empty path",
      { notCheckedOutBeforeTurns: { "": "0123" } },
      /notCheckedOutBeforeTurns has an entry that is not a path and an id: ""/,
    ],
    [
      "no record of the submodules not checked out before the first turn",
      { notCheckedOutBeforeTurns: undefined },
      /notCheckedOutBeforeTurns is not an object/,
    ],
    [
      "a stop at entry on a changed gate whose last step is an agent turn",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "build", iteration: 1, gateChanges: ['file "a"'] })],
        stop: { stop: "blocked-at-entry", cause: "gate-changed-at-entry", step: "build (iteration 1): x changed" },
      },
      /the run stopped gate-changed-at-entry, and its last step is not the setup command or an entry command that/,
    ],
    [
      "a stop on a changed gate with no step",
      {
        phase: "stopped",
        steps: [],
        stop: { stop: "needs-person", cause: "gate-command-changed", step: "build (iteration 1): x changed" },
      },
      /the run stopped gate-command-changed, and its last step is not an agent turn or a gate command that changed the gate/,
    ],
    [
      "a stop on a changed gate whose last turn changed nothing",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "build", iteration: 1, gateChanges: [] })],
        stop: { stop: "needs-person", cause: "gate-command-changed", step: "build (iteration 1): x changed" },
      },
      /the run stopped gate-command-changed, and its last step is not an agent turn or a gate command that changed the gate/,
    ],
    [
      "a stop on a changed file whose last step changed none",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "gate", iteration: 1, changedFiles: [] })],
        stop: { stop: "needs-person", cause: "gate-changed-files", step: 'gate "x": "a.js" changed by the command' },
      },
      /the run stopped gate-changed-files, and its last step is not a gate command that changed or wrote a file or moved HEAD/,
    ],
    [
      "a stop on a changed file whose gate command changed none and left HEAD where the step before it did",
      {
        phase: "stopped",
        steps: [
          sampleStep({ kind: "build", iteration: 1, commit: TURN }),
          sampleStep({ seq: 2, kind: "gate", iteration: 1, commit: TURN, changedFiles: [] }),
        ],
        stop: { stop: "needs-person", cause: "gate-changed-files", step: "x" },
      },
      /the run stopped gate-changed-files, and its last step is not a gate command that changed or wrote a file or moved HEAD/,
    ],
    [
      "a stop on a moved HEAD whose gate command was not compared",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "gate", iteration: 1, commit: TURN, changedFiles: null })],
        stop: { stop: "needs-person", cause: "gate-changed-files", step: "x" },
      },
      /the run stopped gate-changed-files, and its last step is not a gate command that changed or wrote a file or moved HEAD/,
    ],
    [
      "a stop on a changed file whose gate command changed none, wrote none and left HEAD",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "gate", iteration: 1, changedFiles: [], writtenFiles: [] })],
        stop: { stop: "needs-person", cause: "gate-changed-files", step: 'gate "x": "a.js" written by the command' },
      },
      /the run stopped gate-changed-files, and its last step is not a gate command that changed or wrote a file or moved HEAD/,
    ],
    [
      "a stop at entry on a changed file whose last step is a gate command after entry",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "gate", iteration: 1, changedFiles: ["a.js"] })],
        stop: { stop: "blocked-at-entry", cause: "gate-changed-files-at-entry", step: "x" },
      },
      /the run stopped gate-changed-files-at-entry, and its last step is not an entry command that changed or wrote a file or moved HEAD/,
    ],
    [
      "a stop on a changed file whose last step is an agent turn",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "build", iteration: 1, changedFiles: null })],
        stop: { stop: "needs-person", cause: "gate-changed-files", step: "x" },
      },
      /the run stopped gate-changed-files, and its last step is not a gate command that changed or wrote a file or moved HEAD/,
    ],
    ["a model that is not text", { model: 3 }, /model is not a string/],
    ["an empty model", { model: "" }, /model is empty/],
    ["answers that are not an object", { answers: "yes" }, /answers is not an object/],
    ["no replies", { replies: undefined }, /replies is not a boolean/],
    ["replies that are text", { replies: "yes" }, /replies is not a boolean/],
    [
      "a stop on an unclear task with no step",
      {
        phase: "stopped",
        steps: [],
        stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
      },
      /the run stopped task-unclear, and its last step is not a build turn that asked questions/,
    ],
    [
      "a stop on an unclear task whose last step asked nothing",
      {
        phase: "stopped",
        steps: [sampleStep({ kind: "build", iteration: 1 })],
        stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
      },
      /the run stopped task-unclear, and its last step is not a build turn that asked questions/,
    ],
    [
      "a stop on an unclear task after a gate step that followed the questions",
      {
        phase: "stopped",
        steps: [ASKED, sampleStep({ seq: 2 })],
        stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
      },
      /the run stopped task-unclear, and its last step is not a build turn that asked questions/,
    ],
    [
      "answers to a question of two lines",
      { answers: { questions: ["Which route?\nAnswers:"], text: "a" }, steps: [ASKED] },
      /answers\.questions\[0\] is not one line/,
    ],
    [
      "answers with no question",
      { answers: { questions: [], text: "a" }, steps: [ASKED] },
      /answers\.questions is not a list of 1 to 5 questions/,
    ],
    [
      "answers with six questions",
      { answers: { questions: ["a", "b", "c", "d", "e", "f"], text: "a" }, steps: [ASKED] },
      /answers\.questions is not a list of 1 to 5 questions/,
    ],
    [
      "answers whose text is not a string",
      { answers: { questions: ["q"], text: 1 }, steps: [ASKED] },
      /answers\.text is not a string/,
    ],
    [
      "answers on a run no step of which asked a question",
      { answers: { questions: ["q"], text: "a" } },
      /answers is set, and no step of the run asked a question/,
    ],
    ["criteria that are not a list", { criteria: "it holds" }, /criteria is not a list/],
    ["a criterion that is not a string", { criteria: ["it holds", 1] }, /criteria\[1\] is not a string/],
    ["junit that is not a list", { junit: "reports/junit.xml" }, /junit is not a list/],
    ["a junit entry that is not a string", { junit: [1] }, /junit\[0\] is not a string/],
    ["an absolute junit path", { junit: ["/tmp/junit.xml"] }, /junit\[0\] is not a relative path/],
    ["a branch that is not a string", { branch: null }, /branch is not a string/],
    ["a setup that is not a string", { setup: 1 }, /setup is not a string/],
    ["the setup phase without a setup", { phase: "setup", setup: null }, /phase is setup/],
    ["a replace ref's object that is not an id", { replacedBeforeTurns: { abc: "" } }, /not two ids: "abc"/],
    ["no word of the refs before the first turn", { refsBeforeTurns: undefined }, /refsBeforeTurns is not an object/],
    ["refs before the first turn that are a list", { refsBeforeTurns: [] }, /refsBeforeTurns is not an object/],
    [
      "a ref's commit that is not an id",
      { refsBeforeTurns: { "refs/heads/main": "main" } },
      /refsBeforeTurns has an entry that is not a ref and an id: "refs\/heads\/main"/,
    ],
    ["no word of the refs an earlier run found elsewhere", { refsEarlier: undefined }, /refsEarlier is not a list/],
    ...[
      { ref: "", names: ["v1"], was: null, led: null },
      { ref: "a\nb", names: ["v1"], was: null, led: null },
      { ref: "refs/tags/v1", was: null, led: null },
      { ref: "refs/tags/v1", names: [], was: null, led: null },
      { ref: "refs/tags/v1", names: [""], was: null, led: null },
      { ref: "refs/tags/v1", names: ["a\nb"], was: null, led: null },
      { ref: "refs/tags/v1", names: ["v1"], was: "main", led: null },
      { ref: "refs/tags/v1", names: ["v1"], was: null },
      { ref: "refs/tags/v1", names: ["v1"], was: null, led: null, inHistory: false },
    ].map((wrong): [string, Record<string, unknown>, RegExp] => [
      `${JSON.stringify(wrong)} for one of those`,
      { refsEarlier: [wrong] },
      /refsEarlier\[0\] is not a ref and where it led/,
    ]),
    ["no word of the refs that hide the change", { refChanges: undefined }, /refChanges is not a list/],
    ["one of those that is no text", { refChanges: [1] }, /refChanges\[0\] is not a (text|string)/],
    ["no word of the refs that moved", { refsMoved: undefined }, /refsMoved is not a list/],
    ["one of those that is no text", { refsMoved: [null] }, /refsMoved\[0\] is not a (text|string)/],
    ["a squash that is not a string", { squash: 1 }, /squash is not a string/],
    ["a squash on a run that has not stopped", { squash: "abc" }, /did not stop green/],
    [
      "a squash on a run that stopped otherwise",
      { phase: "stopped", stop: { stop: "cap", cause: "iteration-cap", step: "s" }, squash: "abc" },
      /did not stop green/,
    ],
    ["an id that is not a run id", { id: "../../x" }, /id is not a run id/],
    ["no gate command", { gates: [] }, /gates is not a non-empty list/],
    ["a gate command that is not a string", { gates: [1] }, /gates\[0\]/],
    ["a kept coverage digest that is not a string", { baseCoverage: 1 }, /baseCoverage is not null or a SHA-256/],
    ["a kept coverage digest too short", { baseCoverage: "ab".repeat(31) }, /baseCoverage is not null or a SHA-256/],
    ["a kept coverage digest in capitals", { baseCoverage: "AB".repeat(32) }, /baseCoverage is not null or a SHA-256/],
    [
      "a kept coverage digest that is not hex",
      { baseCoverage: "g".repeat(64) },
      /baseCoverage is not null or a SHA-256/,
    ],
    [
      "kept JUnit digests that are no list",
      { junit: ["a.xml"], keptJunit: "ab" },
      /keptJunit is not a list as long as/,
    ],
    [
      "fewer kept JUnit digests than reports",
      { junit: ["a.xml"], keptJunit: [] },
      /keptJunit is not a list as long as/,
    ],
    [
      "a kept JUnit digest too short",
      { junit: ["a.xml"], keptJunit: ["ab"] },
      /keptJunit\[0\] is not null or a SHA-256 digest/,
    ],
    ["a cap of 0", { cap: 0 }, /cap is not an integer >= 1/],
    ["an agent time limit of 0", { agentTimeoutMs: 0 }, /agentTimeoutMs is not an integer >= 1/],
    // Past 2^31 - 1 ms a timer fires at once: a resume would kill the turn as it starts.
    [
      "an agent time limit past what a timer waits",
      { agentTimeoutMs: 2_147_483_648 },
      /agentTimeoutMs is not an integer <= 2147483647/,
    ],
    ["an adapter that is not a string", { adapter: null }, /adapter is not a string/],
    ["an unknown phase", { phase: "review" }, /phase is not a known phase/],
    ["a round that is not a list", { round: {} }, /round is not a list/],
    ["a round entry that is a bare exit code, as in version 3", { round: [1] }, /round\[0\] is not an object/],
    [
      "a negative exit code in the round",
      { round: [{ exitCode: -1, timedOut: false, durationMs: 1 }] },
      /round\[0\]\.exitCode/,
    ],
    ["a round entry with no timedOut", { round: [{ exitCode: 0, durationMs: 1 }] }, /round\[0\]\.timedOut/],
    ["a round entry with no duration", { round: [{ exitCode: 0, timedOut: true }] }, /round\[0\]\.durationMs/],
    ["a coverage path that is not a string", { coverage: null }, /coverage is not a string/],
    ["a coverage path that is absolute", { coverage: "/tmp/lcov.info" }, /coverage is not a relative path/],
    ["no checker", { checker: undefined }, /checker is not an object/],
    ["a checker with no version", { checker: { command: "c" } }, /checker\.version is not a string/],
    ["a checker with no command", { checker: { version: "0.16.0" } }, /checker\.command is not a string/],
    ["an entry time limit of 0", { entryTimeoutMs: 0 }, /entryTimeoutMs is not an integer >= 1/],
    ["no gate floor", { gateFloorMs: undefined }, /gateFloorMs is not an integer/],
    ["a gate PATH that is not a list", { gatePath: "node_modules/.bin" }, /gatePath is not a list/],
    ["a gate PATH directory that is not a string", { gatePath: [1] }, /gatePath\[0\] is not a string/],
    ["gate time limits that are not a list", { gateTimeoutsMs: 5 }, /gateTimeoutsMs is not null or a list/],
    [
      "one gate time limit for two gate commands",
      { gateTimeoutsMs: [120_000] },
      /gateTimeoutsMs is not null or a list/,
    ],
    [
      "a gate time limit past what a timer waits",
      { gateTimeoutsMs: [120_000, 2_147_483_648] },
      /gateTimeoutsMs\[1\] is not an integer <= 2147483647/,
    ],
    [
      "a gate round with no measured time limits",
      { phase: "gate", iteration: 1 },
      /phase is gate, and the run has no gate timeouts/,
    ],
    [
      "a check with no measured time limits",
      { phase: "check", iteration: 1 },
      /phase is check, and the run has no gate timeouts/,
    ],
    ["a driver pid of 0", { driverPid: 0 }, /driverPid/],
    ["steps that are not a list", { steps: {} }, /steps is not a list/],
    ["a stopped phase without a stop", { phase: "stopped" }, /phase and stop disagree/],
    ["no testFirst", { testFirst: null }, /testFirst is not an object/],
    [
      "an unknown testFirst mode",
      { testFirst: { mode: "sometimes", command: null, entryTests: null, result: null } },
      /testFirst\.mode/,
    ],
    [
      "a test command past the gate commands",
      { testFirst: { mode: "auto", command: 2, entryTests: 1, result: null } },
      /testFirst\.command is not a gate command/,
    ],
    [
      "a test count with no test command",
      { testFirst: { mode: "auto", command: null, entryTests: 3, result: null } },
      /testFirst\.entryTests is set/,
    ],
    [
      "an unknown reason it is off",
      { testFirst: { mode: "auto", command: null, entryTests: null, result: { kind: "off", why: "tired" } } },
      /testFirst\.result\.why/,
    ],
    [
      "a red result with no red test",
      {
        testFirst: {
          mode: "auto",
          command: 1,
          entryTests: 1,
          result: { kind: "red", assertion: 0, missing: 0, commit: "c" },
        },
      },
      /with no test red/,
    ],
    [
      "a red result with no commit",
      {
        testFirst: {
          mode: "auto",
          command: 1,
          entryTests: 1,
          result: { kind: "red", assertion: 1, missing: 0, commit: null },
        },
      },
      /testFirst\.result\.commit/,
    ],
    [
      "a test-run phase with no test command",
      { phase: "test-run", gateTimeoutsMs: [1, 1] },
      /phase is test-run, and the run found no test command/,
    ],
    [
      "a check-tests phase with no red test turn",
      { phase: "check-tests", iteration: 1, gateTimeoutsMs: [1, 1] },
      /phase is check-tests, and the run has no red test turn/,
    ],
    ["a test turn with no measured time limits", { phase: "test" }, /phase is test, and the run has no gate timeouts/],
    [
      "a non-test-change stop after a build turn",
      {
        phase: "stopped",
        stop: { stop: "needs-person", cause: "non-test-change", step: "s" },
        steps: [sampleStep({ kind: "build", iteration: 1 })],
      },
      /stopped non-test-change after no test turn/,
    ],
    [
      "a non-test-change stop whose test turn changed tests only",
      {
        phase: "stopped",
        stop: { stop: "needs-person", cause: "non-test-change", step: "s" },
        steps: [sampleStep({ kind: "test", nonTests: [] })],
      },
      /changed no file that is not a test/,
    ],
    [
      "a tests-not-red stop after a test turn",
      {
        phase: "stopped",
        stop: { stop: "needs-person", cause: "tests-not-red", step: "s" },
        steps: [sampleStep({ kind: "test" })],
      },
      /stopped tests-not-red after no test turn/,
    ],
  ])("refuses %s", (_name, overrides, message) => {
    expect(() => validateState({ ...sampleState(), ...overrides })).toThrow(message);
  });

  test.each([
    ["an unknown kind", { kind: "review" }, /steps\[0\]\.kind/],
    ["a fractional exit code", { exitCode: 1.5 }, /steps\[0\]\.exitCode/],
    ["a spawn error that is not a string", { spawnError: 1 }, /steps\[0\]\.spawnError/],
    ["a negative duration", { durationMs: -1 }, /steps\[0\]\.durationMs/],
    ["a duration that is not a number", { durationMs: "1" }, /steps\[0\]\.durationMs/],
    ["no commit", { commit: undefined }, /steps\[0\]\.commit/],
    ["a seq of 0", { seq: 0 }, /steps\[0\]\.seq/],
    ["no timedOut", { timedOut: undefined }, /steps\[0\]\.timedOut is not a boolean/],
    ["a usage of 0", { usage: 0 }, /steps\[0\]\.usage is not an object/],
    ["a usage that is another word", { usage: "none" }, /steps\[0\]\.usage is not an object/],
    ["a usage without input tokens", { usage: { ...USAGE, inputTokens: undefined } }, /usage\.inputTokens/],
    ["a negative output count", { usage: { ...USAGE, outputTokens: -1 } }, /usage\.outputTokens/],
    ["a cache count that is text", { usage: { ...USAGE, cacheReadTokens: "1" } }, /usage\.cacheReadTokens/],
    ["a cache write count missing", { usage: { ...USAGE, cacheWriteTokens: undefined } }, /usage\.cacheWriteTokens/],
    ["a negative cost", { usage: { ...USAGE, costUsd: -0.1 } }, /usage\.costUsd is not an amount/],
    ["a cost that is not finite", { usage: { ...USAGE, costUsd: Number.POSITIVE_INFINITY } }, /usage\.costUsd/],
    ["a final message that is not text", { finalMessage: 1 }, /steps\[0\]\.finalMessage/],
    ["a transcript that is not text", { transcript: false }, /steps\[0\]\.transcript/],
    ["a report that is not text", { report: 1 }, /steps\[0\]\.report/],
    ["no report", { report: undefined }, /steps\[0\]\.report/],
    ["no coverageMissing", { coverageMissing: undefined }, /steps\[0\]\.coverageMissing is not a boolean/],
    ["a coverageMissing that is text", { coverageMissing: "no" }, /steps\[0\]\.coverageMissing/],
    ["no coverageStale", { coverageStale: undefined }, /steps\[0\]\.coverageStale is not a boolean/],
    ["a coverageStale that is text", { coverageStale: "no" }, /steps\[0\]\.coverageStale/],
    ["no noChange", { noChange: undefined }, /steps\[0\]\.noChange is not a boolean/],
    ["a noChange that is a number", { noChange: 1 }, /steps\[0\]\.noChange/],
    ["no output", { output: undefined }, /steps\[0\]\.output is not a string/],
    ["an output that is a number", { output: 1 }, /steps\[0\]\.output is not a string/],
    ["no fixes", { fixes: undefined }, /steps\[0\]\.fixes is not a string/],
    ["fixes that are a list", { fixes: [] }, /steps\[0\]\.fixes is not a string/],
    ["no needsPerson", { needsPerson: undefined }, /steps\[0\]\.needsPerson is not a known request/],
    ["a needsPerson not in the list", { needsPerson: "merge" }, /steps\[0\]\.needsPerson is not a known request/],
    ["no questions", { questions: undefined }, /steps\[0\]\.questions is not a list of 1 to 5 questions/],
    ["questions that are text", { questions: "q" }, /steps\[0\]\.questions is not a list/],
    ["an empty list of questions", { kind: "build", questions: [] }, /steps\[0\]\.questions is not a list/],
    ["a question that is not a string", { kind: "build", questions: [1] }, /steps\[0\]\.questions\[0\]/],
    ["a question of two lines", { kind: "build", questions: ["a\nb"] }, /steps\[0\]\.questions\[0\] is not one line/],
    ["a question with a carriage return", { kind: "build", questions: ["a\rb"] }, /questions\[0\] is not one line/],
    ["questions on a gate step", { questions: ["q"] }, /steps\[0\]\.questions is set, and the step is not a build/],
    [
      "questions on a fix turn",
      { kind: "fix", iteration: 2, questions: ["q"] },
      /steps\[0\]\.questions is set, and the step is not a build/,
    ],
    [
      "gate changes on the check",
      { kind: "check", gateChanges: ['file "a"'] },
      /steps\[0\]\.gateChanges is set, and the step is a check/,
    ],
    ["gate changes that are not a list", { kind: "build", gateChanges: "file" }, /steps\[0\]\.gateChanges is not null/],
    [
      "a gate change that is not text",
      { kind: "fix", gateChanges: [1] },
      /steps\[0\]\.gateChanges\[0\] is not a string/,
    ],
    ["a time limit of 0", { timeoutMs: 0 }, /steps\[0\]\.timeoutMs/],
    [
      "test counts that are not counts",
      { kind: "test-run", tests: { tests: 1, failed: -1, assertion: 0, missing: 0 } },
      /steps\[0\]\.tests\.failed/,
    ],
    [
      "more red tests than failures",
      { kind: "test-run", tests: { tests: 3, failed: 1, assertion: 1, missing: 1 } },
      /more red tests than failures/,
    ],
    [
      "more failures than tests",
      { kind: "test-run", tests: { tests: 1, failed: 2, assertion: 0, missing: 0 } },
      /more failures than test cases/,
    ],
    ["untestable that is not a boolean", { untestable: 1 }, /steps\[0\]\.untestable is not a boolean/],
    [
      "untestable on a build turn",
      { kind: "build", untestable: true },
      /untestable is set, and the step is not a test turn/,
    ],
    ["non-tests on a build turn", { kind: "build", nonTests: [] }, /nonTests is set, and the step is not a test turn/],
    ["a non-test that is not text", { kind: "test", nonTests: [1] }, /steps\[0\]\.nonTests\[0\] is not a string/],
    [
      "gate changes on the second check",
      { kind: "check-tests", gateChanges: [] },
      /gateChanges is set, and the step is a check/,
    ],
    ["a time limit that is text", { timeoutMs: "60000" }, /steps\[0\]\.timeoutMs/],
    [
      "changed files on an agent turn",
      { kind: "build", iteration: 1, changedFiles: [] },
      /steps\[0\]\.changedFiles is set, and the step is not a gate command/,
    ],
    [
      "changed files on the setup command",
      { kind: "setup", changedFiles: ["a.js"] },
      /changedFiles is set, and the step is not a gate command/,
    ],
    [
      "changed files on the check",
      { kind: "check", changedFiles: [] },
      /changedFiles is set, and the step is not a gate/,
    ],
    ["changed files that are not a list", { changedFiles: "a.js" }, /steps\[0\]\.changedFiles is not null or a list/],
    ["a changed file that is not text", { changedFiles: [1] }, /steps\[0\]\.changedFiles\[0\] is not a string/],
    ["no changed files field", { changedFiles: undefined }, /steps\[0\]\.changedFiles is not null or a list/],
    [
      "unrecorded submodules that are not a list",
      { kind: "build", iteration: 1, unrecordedSubmodules: "lib" },
      /steps\[0\]\.unrecordedSubmodules is not null or a list/,
    ],
    [
      "an unrecorded submodule that is not text",
      { kind: "fix", iteration: 2, unrecordedSubmodules: [1] },
      /steps\[0\]\.unrecordedSubmodules\[0\] is not a string/,
    ],
    [
      "unrecorded submodules on a gate command",
      { kind: "gate", iteration: 1, unrecordedSubmodules: [] },
      /steps\[0\]\.unrecordedSubmodules is set, and the step is not a build or fix turn/,
    ],
    [
      "unrecorded submodules on the check",
      { kind: "check", iteration: 1, unrecordedSubmodules: ["lib"] },
      /unrecordedSubmodules is set, and the step is not a build or fix turn/,
    ],
    [
      "unrecorded submodules on the test turn",
      { kind: "test", unrecordedSubmodules: [] },
      /unrecordedSubmodules is set, and the step is not a build or fix turn/,
    ],
    [
      "unrecorded submodules on the setup command at entry",
      { kind: "setup", iteration: 0, unrecordedSubmodules: [] },
      /unrecordedSubmodules is set, and the step is not a build or fix turn or a later setup command/,
    ],
    [
      "no unrecorded submodules field",
      { unrecordedSubmodules: undefined },
      /steps\[0\]\.unrecordedSubmodules is not null or a list/,
    ],
    [
      "submodules not checked out that are not a list",
      { kind: "build", iteration: 1, notCheckedOut: "lib" },
      /steps\[0\]\.notCheckedOut is not null or a list/,
    ],
    [
      "a submodule not checked out that is not text",
      { kind: "fix", iteration: 2, notCheckedOut: [1] },
      /steps\[0\]\.notCheckedOut\[0\] is not a string/,
    ],
    [
      "submodules not checked out on the test turn",
      { kind: "test", notCheckedOut: [] },
      /steps\[0\]\.notCheckedOut is set, and the step is not a build or fix turn/,
    ],
    [
      "no field for the submodules not checked out",
      { notCheckedOut: undefined },
      /steps\[0\]\.notCheckedOut is not null or a list/,
    ],
    [
      "written files on an agent turn",
      { kind: "build", iteration: 1, writtenFiles: [] },
      /steps\[0\]\.writtenFiles is set, and the step is not a gate command/,
    ],
    [
      "written files on the setup command",
      { kind: "setup", writtenFiles: ["a.js"] },
      /writtenFiles is set, and the step is not a gate command/,
    ],
    [
      "written files on the check",
      { kind: "check", writtenFiles: [] },
      /writtenFiles is set, and the step is not a gate/,
    ],
    ["written files that are not a list", { writtenFiles: "a.js" }, /steps\[0\]\.writtenFiles is not null or a list/],
    ["a written file that is not text", { writtenFiles: [1] }, /steps\[0\]\.writtenFiles\[0\] is not a string/],
    ["no written files field", { writtenFiles: undefined }, /steps\[0\]\.writtenFiles is not null or a list/],
  ])("refuses a step with %s", (_name, overrides, message) => {
    expect(() => validateState(sampleState({ steps: [{ ...sampleStep(), ...overrides } as never] }))).toThrow(message);
  });

  test.each([
    ["unknown", "unknown"],
    ["reported counts", USAGE],
    ["counts without cache or cost", { ...USAGE, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null }],
  ])("accepts a step whose usage is %s", (_name, usage) => {
    const state = sampleState({ steps: [sampleStep({ kind: "build", iteration: 1, usage: usage as never })] });
    expect(validateState(state)).toEqual(state);
  });

  test("accepts a build turn that asked questions, and a run with the answers to them", () => {
    const stopped = sampleState({
      phase: "stopped",
      steps: [ASKED],
      stop: { stop: "needs-person", cause: "task-unclear", step: "build (iteration 1)" },
    });
    expect(validateState(stopped)).toEqual(stopped);
    const answered = sampleState({ steps: [ASKED], answers: { questions: ["Which route?"], text: "Only /login" } });
    expect(validateState(answered)).toEqual(answered);
  });

  test("accepts a run with the submodules from before its first turn, and turns that left files in them", () => {
    const state = sampleState({
      phase: "stopped",
      // A path named __proto__ is an own entry, as JSON.parse makes it, never the record's prototype.
      submodulesBeforeTurns: JSON.parse('{"lib":"files:ab12","__proto__":"0123+cd34"}'),
      alteredSubmodulesBeforeTurns: { lib: "0123 4567 89ab" },
      gitSettings: {
        'git setting "core.pager"': { hash: "ab12", shows: '"less" in ".git/config"', passes: null, goes: null },
        'git file ".git/more"': { hash: "cd34", shows: "", passes: "added or removed", goes: "file" },
        [`git file ".git/my" (the rest not shown) #${"e".repeat(64)}`]: {
          hash: "ef56",
          shows: "",
          passes: null,
          goes: null,
          whole: 'git file ".git/my tool"',
        },
      },
      submoduleSettings: {
        iteration: 1,
        settings: {
          'git hook of the submodule "lib" "x"': { hash: "ef56", shows: "", passes: "removed", goes: "hook" },
        },
      },
      gitSettingChanges: ['git setting "core.pager": was "less" in ".git/config"; is not there'],
      refsBeforeTurns: { "refs/heads/main": "a".repeat(40), "origin/main": "b".repeat(64) },
      refsEarlier: [
        { ref: "refs/heads/main", names: ["heads/main", "main"], was: "c".repeat(40), led: "c".repeat(40) },
        { ref: "refs/tags/v1", names: ["refs/tags/v1"], was: null, led: null, inHistory: true },
      ],
      refChanges: ['git ref "refs/heads/main": was not there; is x, which holds the commit x of the run\'s branch'],
      refsMoved: ['"refs/heads/main" (was x, is y)', "2 other refs, as git fetch moves remote-tracking ones"],
      steps: [
        sampleStep({ kind: "build", iteration: 1, unrecordedSubmodules: [] }),
        sampleStep({ seq: 2, kind: "setup", iteration: 1, unrecordedSubmodules: ["lib"] }),
        sampleStep({ seq: 3, kind: "fix", iteration: 2, unrecordedSubmodules: ["lib", "lib/vendor"] }),
      ],
      stop: { stop: "cap", cause: "iteration-cap", step: 'fix (iteration 2): the submodules "lib", "lib/vendor" x' },
    });
    const parsed = parseState(JSON.stringify(state));
    expect(parsed).toEqual(state);
    expect(Object.keys(parsed.submodulesBeforeTurns ?? {})).toEqual(["lib", "__proto__"]);
  });

  test("accepts a run with the submodules not checked out before its first turn, and turns that left one so", () => {
    const state = sampleState({
      phase: "stopped",
      notCheckedOutBeforeTurns: JSON.parse('{"lib":"0123","__proto__":"4567"}'),
      steps: [
        sampleStep({ kind: "build", iteration: 1, notCheckedOut: ["lib"] }),
        sampleStep({ seq: 2, kind: "fix", iteration: 2, notCheckedOut: [] }),
      ],
      stop: { stop: "cap", cause: "iteration-cap", step: "fix (iteration 2): x" },
    });
    const parsed = parseState(JSON.stringify(state));
    expect(parsed).toEqual(state);
    expect(Object.keys(parsed.notCheckedOutBeforeTurns ?? {})).toEqual(["lib", "__proto__"]);
  });

  test("accepts a run whose base has files a filter converts", () => {
    const files = JSON.parse(`{"secret.txt":${JSON.stringify(CONVERTED)},"__proto__":${JSON.stringify(CONVERTED)}}`);
    const filters = { "filter.git-crypt.smudge": "git-crypt smudge", "filter.git-crypt.required": "true" };
    const state = sampleState({ conversions: { filters, files, keys: { default: "cd".repeat(32) } } });
    const parsed = parseState(JSON.stringify(state));
    expect(parsed).toEqual(state);
    expect(Object.keys(parsed.conversions.files)).toEqual(["secret.txt", "__proto__"]);
  });

  test("accepts a run stopped on a turn that changed the gate, and a turn that changed nothing of it", () => {
    const turn = sampleStep({ kind: "fix", iteration: 2, gateChanges: ['package.json script "test"'] });
    const stopped = sampleState({
      phase: "stopped",
      watch: { scripts: ["posttest", "pretest", "test"], keys: ["jest"], files: ["vitest.config.*"] },
      ignoredGateFiles: { "vitest.config.local.ts": "ab12" },
      steps: [sampleStep({ kind: "build", iteration: 1, gateChanges: [] }), { ...turn, seq: 2 }],
      stop: { stop: "needs-person", cause: "gate-command-changed", step: "fix (iteration 2): x changed from the base" },
    });
    expect(validateState(stopped)).toEqual(stopped);
  });

  test.each([
    ["a gate command", "gate", "needs-person", "gate-command-changed"],
    ["the test turn", "test", "needs-person", "gate-command-changed"],
    ["the test command after the test turn", "test-run", "needs-person", "gate-command-changed"],
    ["the setup command", "setup", "blocked-at-entry", "gate-changed-at-entry"],
    ["an entry command", "entry", "blocked-at-entry", "gate-changed-at-entry"],
  ] as const)("accepts a run stopped on %s that changed the gate", (_name, kind, stop, cause) => {
    const step = sampleStep({ kind, iteration: kind === "gate" ? 1 : 0, gateChanges: ['file "tsconfig.json"'] });
    const state = sampleState({
      phase: "stopped",
      steps: [step],
      stop: { stop, cause, step: "x changed from the base" },
    });
    expect(validateState(state)).toEqual(state);
  });

  test("accepts a setup command after a turn: its changed files, its stops and its phase, once the gate is measured", () => {
    const setup = sampleStep({
      kind: "setup",
      iteration: 1,
      changedFiles: ["deps.lock"],
      notCheckedOut: ["lib"],
    });
    const red = sampleState({ phase: "fix", iteration: 2, gateTimeoutsMs: [1, 1], setup: "npm ci", steps: [setup] });
    expect(validateState(red)).toEqual(red);
    const changedGate = { ...setup, gateChanges: ['file "tsconfig.json"'], changedFiles: [] };
    const stopped = sampleState({
      phase: "stopped",
      setup: "npm ci",
      steps: [changedGate],
      stop: { stop: "needs-person", cause: "gate-command-changed", step: "x" },
    });
    expect(validateState(stopped)).toEqual(stopped);
    const moved = sampleState({
      phase: "stopped",
      setup: "npm ci",
      steps: [sampleStep({ kind: "setup", iteration: 1, commit: "2".repeat(40), changedFiles: [] })],
      stop: { stop: "needs-person", cause: "gate-changed-files", step: "x" },
    });
    expect(validateState(moved)).toEqual(moved);
    const before = sampleState({ phase: "setup", iteration: 1, setup: "npm ci", gateTimeoutsMs: null });
    expect(() => validateState(before)).toThrow("phase is setup after a turn, and the run has no gate timeouts");
    expect(validateState({ ...before, gateTimeoutsMs: [1, 1] })).toMatchObject({ phase: "setup", iteration: 1 });
  });

  test.each([
    ["a gate command", "gate", "needs-person", "gate-changed-files"],
    ["the test command after the test turn", "test-run", "needs-person", "gate-changed-files"],
    ["an entry command", "entry", "blocked-at-entry", "gate-changed-files-at-entry"],
  ] as const)("accepts a run stopped on %s that changed a file", (_name, kind, stop, cause) => {
    const step = sampleStep({ kind, iteration: kind === "gate" ? 1 : 0, changedFiles: ["a.js"] });
    const state = sampleState({
      phase: "stopped",
      steps: [step],
      stop: { stop, cause, step: '"a.js" changed by the command' },
    });
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    ["a gate command", "gate", "needs-person", "gate-changed-files"],
    ["the test command after the test turn", "test-run", "needs-person", "gate-changed-files"],
    ["an entry command", "entry", "blocked-at-entry", "gate-changed-files-at-entry"],
  ] as const)("accepts a run stopped on %s that wrote a file and put its bytes back", (_name, kind, stop, cause) => {
    const step = sampleStep({ kind, iteration: kind === "gate" ? 1 : 0, changedFiles: [], writtenFiles: ["a.js"] });
    const state = sampleState({
      phase: "stopped",
      steps: [step],
      stop: { stop, cause, step: '"a.js" written by the command' },
    });
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    [
      "an entry command, from the base",
      [sampleStep({ kind: "entry", iteration: 0, commit: TURN, changedFiles: [] })],
      { stop: "blocked-at-entry", cause: "gate-changed-files-at-entry", step: "x: HEAD moved" },
    ],
    [
      "a gate command, from the commit the step before it recorded",
      [
        sampleStep({ kind: "build", iteration: 1, commit: TURN }),
        sampleStep({ seq: 2, kind: "gate", iteration: 1, commit: MOVED, changedFiles: [] }),
      ],
      { stop: "needs-person", cause: "gate-changed-files", step: "x: HEAD moved" },
    ],
  ] as const)("accepts a run stopped on %s that moved HEAD and changed no file", (_name, steps, stop) => {
    const state = sampleState({ phase: "stopped", steps: [...steps], stop: { ...stop } });
    expect(validateState(state)).toEqual(state);
  });

  /** A run stopped report-error after `steps`, before the step that removes the reports. */
  function reportError(steps: ReturnType<typeof sampleStep>[], overrides: Parameters<typeof sampleState>[0] = {}) {
    return sampleState({
      phase: "stopped",
      gateTimeoutsMs: [1, 1],
      steps,
      stop: {
        stop: "terminal",
        cause: "report-error",
        step: 'gate "test" (iteration 1): the coverage report "coverage/lcov.info" cannot be removed: EACCES',
      },
      ...overrides,
    });
  }

  test.each([
    ["no step: the entry round's first command", [], {}],
    [
      "the setup command: the entry round's first command",
      [sampleStep({ kind: "setup", timeoutMs: null })],
      { setup: "npm ci" },
    ],
    ["the test turn: the test command", [sampleStep({ kind: "test", iteration: 1 })], {}],
    ["a build turn: the round's first command", [sampleStep({ kind: "build", iteration: 1 })], {}],
    ["a fix turn: the round's first command", [sampleStep({ kind: "fix", iteration: 2 })], {}],
  ] as const)("accepts a run stopped report-error after %s", (_name, steps, overrides) => {
    const state = reportError([...steps], overrides);
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    ["an entry command", [sampleStep({ kind: "entry" })], {}],
    ["a gate command", [sampleStep({ kind: "gate", iteration: 1 })], {}],
    ["the check", [sampleStep({ kind: "check", iteration: 1 })], {}],
    ["the check of a red test turn", [sampleStep({ kind: "check-tests", iteration: 1 })], {}],
    ["the test command", [sampleStep({ kind: "test-run", iteration: 1 })], {}],
    // With a setup command, the setup command is the entry round's first step, and it removes no report.
    ["no step, with a setup command", [], { setup: "npm ci" }],
    // A test turn that says it cannot test is not followed by the test command.
    ["a test turn that cannot test", [sampleStep({ kind: "test", iteration: 1, untestable: true })], {}],
    // A build turn that asked questions stops the run task-unclear.
    ["a build turn that asked questions", [sampleStep({ kind: "build", iteration: 1, questions: ["q?"] })], {}],
  ] as const)(
    "refuses a run stopped report-error after %s, which no step that removes the reports follows",
    (_name, steps, overrides) => {
      expect(() => validateState(reportError([...steps], overrides))).toThrow(
        /the run stopped report-error, and its last step is not one the first command of a round or the test command follows/,
      );
    },
  );

  /** The run's test command is "test", the second gate command. */
  const RAN_TESTS = { testFirst: { mode: "never", command: 1, entryTests: 1, result: null } } as const;

  test.each([
    ["at entry", sampleStep({ kind: "entry", command: "test" })],
    ["in a round", sampleStep({ kind: "gate", iteration: 1, command: "test" })],
  ])("accepts a run stopped report-error after its test command %s, which passed (CORE-1944)", (_when, step) => {
    const state = reportError([step], RAN_TESTS);
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    ["another gate command", sampleStep({ kind: "gate", iteration: 1, command: "lint" })],
    ["a red test command", sampleStep({ kind: "gate", iteration: 1, command: "test", exitCode: 1 })],
    ["a killed test command", sampleStep({ kind: "gate", iteration: 1, command: "test", timedOut: true })],
    ["the test command after the test turn", sampleStep({ kind: "test-run", iteration: 1, command: "test" })],
  ])("refuses a run stopped report-error after %s", (_which, step) => {
    expect(() => validateState(reportError([step], RAN_TESTS))).toThrow(
      /the run stopped report-error, and its last step is not .*, nor the run's test command itself, passed/,
    );
  });

  test("refuses a run stopped report-error with a step in flight", () => {
    const inFlight = {
      seq: 2,
      kind: "gate" as const,
      iteration: 1,
      command: "test",
      timeoutMs: 60_000,
      pid: null,
      pidStart: null,
      startedAt: "t",
      workTree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    };
    expect(() => validateState(reportError([sampleStep({ kind: "build", iteration: 1 })], { inFlight }))).toThrow(
      /the run stopped report-error, and a step is in flight/,
    );
  });

  test("accepts a run with acceptance criteria", () => {
    const state = sampleState({ criteria: ["429 after five failed logins", "a log line for each"] });
    expect(validateState(state)).toEqual(state);
  });

  test("accepts a red gate step with its output and a red check with its fixes and what it asks of a person", () => {
    const state = sampleState({
      steps: [
        sampleStep({ kind: "gate", iteration: 1, exitCode: 1, output: "/runs/output-1.txt" }),
        sampleStep({ seq: 2, kind: "check", iteration: 1, exitCode: 1, fixes: "/runs/f.jsonl", needsPerson: "split" }),
      ],
    });
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    ["that is not an object", "x", /inFlight is not an object/],
    [
      "with a pid of 0",
      {
        seq: 1,
        kind: "gate",
        iteration: 1,
        command: "c",
        timeoutMs: 60_000,
        pid: 0,
        pidStart: null,
        startedAt: "t",
        workTree: null,
      },
      /inFlight\.pid/,
    ],
  ])("refuses a step in flight %s", (_name, inFlight, message) => {
    expect(() => validateState(sampleState({ inFlight: inFlight as never }))).toThrow(message);
  });

  test.each([[null], [[]], ["state"]])("refuses %j as a state", (value) => {
    expect(() => validateState(value)).toThrow("the state is not an object");
  });
});

describe("parseState", () => {
  test("reads a state written as JSON", () => {
    expect(parseState(JSON.stringify(sampleState()))).toEqual(sampleState());
  });

  test("refuses text that is not JSON", () => {
    expect(() => parseState("{")).toThrow(/^not JSON: /);
  });
});

describe("validateState: the swap check", () => {
  const GREEN = { stop: "green", cause: "gate-passed", step: "gate (iteration 1)" } as const;
  const OUTCOMES = { "assertion-failed": 1, "exception-failed": 0, passed: 2, "cannot-run": 0, indeterminate: 0 };
  /** A summary of a swap report, with `fields` replaced. */
  function summary(fields: Record<string, unknown> = {}) {
    return {
      result: "proof",
      reason: null,
      runner: "vitest",
      lockfileChanged: false,
      outcomes: { ...OUTCOMES },
      truncated: false,
      ...fields,
    } as const;
  }
  const SWAP_STEP = sampleStep({ kind: "swap", iteration: 1, command: "test", swap: summary() as never });
  /** A run stopped green after its swap check ended with `swap`. */
  function greenWith(swap: unknown) {
    return { phase: "stopped", stop: GREEN, steps: [SWAP_STEP], swap } as never;
  }

  test.each<[string, object]>([
    ["green, with the swap check off", greenWith({ kind: "off", why: "no-test-command" })],
    ["green, with the swap check off for a file in a filter", greenWith({ kind: "off", why: "filtered-file" })],
    ["green, with a proof", greenWith({ kind: "checked", ...summary() })],
    [
      "green, with no-proof and its reason",
      greenWith({ kind: "checked", ...summary({ result: "no-proof", reason: "cannot-run" }) }),
    ],
    [
      "stopped for a person on tests-do-not-detect-change after the swap check",
      {
        phase: "stopped",
        stop: { stop: "needs-person", cause: "tests-do-not-detect-change", step: "s" },
        steps: [SWAP_STEP],
        swap: { kind: "checked", ...summary({ result: "tests-do-not-detect-change" }) },
      },
    ],
    [
      "stopped by the look at what git shows after its swap check",
      {
        phase: "stopped",
        stop: { stop: "terminal", cause: "git-error", step: "s" },
        steps: [SWAP_STEP],
        swap: { kind: "checked", ...summary() },
      },
    ],
    ...(["gate-command-changed", "gate-changed-files"] as const).map(
      (cause): [string, object] =>
        [
          `stopped ${cause} by the swap check, with no result settled`,
          {
            phase: "stopped",
            stop: { stop: "needs-person", cause, step: "s" },
            steps: [{ ...SWAP_STEP, gateChanges: ['file "a"'], changedFiles: ["b"], writtenFiles: [] }],
          },
        ] satisfies [string, object],
    ),
    [
      "at the swap check",
      {
        phase: "swap",
        iteration: 1,
        gateTimeoutsMs: [1, 1],
        testFirst: { mode: "never", command: 1, entryTests: 2, result: null },
      },
    ],
  ])("accepts a run %s", (_name, overrides) => {
    const state = { ...sampleState(), ...(overrides as object) };
    expect(validateState(state)).toEqual(state);
  });

  test.each([
    ["green with no swap settled", { phase: "stopped", stop: GREEN }, /its swap check is not settled/],
    [
      "a swap settled on a run that has not stopped",
      { swap: { kind: "off", why: "no-test-command" } },
      /swap is set, and the run has not passed its last check/,
    ],
    ["a swap of an unknown kind", greenWith({ kind: "maybe" }), /swap\.kind is not off or checked/],
    ["a swap off for an unknown reason", greenWith({ kind: "off", why: "busy" }), /swap\.why is not a known reason/],
    ["an unknown result", greenWith({ kind: "checked", ...summary({ result: "pass" }) }), /swap\.result is not/],
    [
      "a reason with a proof",
      greenWith({ kind: "checked", ...summary({ reason: "cannot-run" }) }),
      /swap\.reason is set, and the result proof has none/,
    ],
    [
      "no reason with no-proof",
      greenWith({ kind: "checked", ...summary({ result: "no-proof" }) }),
      /swap\.reason is not a swap check reason/,
    ],
    ["an unknown runner", greenWith({ kind: "checked", ...summary({ runner: "mocha" }) }), /swap\.runner/],
    [
      "a negative count",
      greenWith({ kind: "checked", ...summary({ outcomes: { ...OUTCOMES, passed: -1 } }) }),
      /swap\.outcomes\.passed is not an integer >= 0/,
    ],
    [
      "an unknown outcome",
      greenWith({ kind: "checked", ...summary({ outcomes: { ...OUTCOMES, skipped: 1 } }) }),
      /swap\.outcomes has an unknown outcome "skipped"/,
    ],
    [
      "a lockfileChanged that is not a boolean",
      greenWith({ kind: "checked", ...summary({ lockfileChanged: 1 }) }),
      /lockfileChanged/,
    ],
    [
      "green with tests-do-not-detect-change",
      greenWith({ kind: "checked", ...summary({ result: "tests-do-not-detect-change" }) }),
      /tests-do-not-detect-change and a stop on it after the swap check do not go together/,
    ],
    [
      "a stop on tests-do-not-detect-change after the swap check with another result",
      {
        phase: "stopped",
        stop: { stop: "needs-person", cause: "tests-do-not-detect-change", step: "s" },
        steps: [SWAP_STEP],
        swap: { kind: "checked", ...summary() },
      },
      /do not go together/,
    ],
    [
      "the swap check with no test command",
      { phase: "swap", iteration: 1, gateTimeoutsMs: [1, 1] },
      /phase is swap, and the run found no test command/,
    ],
    [
      "the swap check with no measured time limits",
      { phase: "swap", iteration: 1, testFirst: { mode: "never", command: 1, entryTests: 2, result: null } },
      /phase is swap, and the run has no gate timeouts/,
    ],
    [
      "a swap summary on a step that is not the swap check",
      { steps: [sampleStep({ kind: "check", swap: summary() as never })] },
      /steps\[0\]\.swap is set, and the step is not the swap check/,
    ],
    [
      "a swap settled on a run that stopped in the swap check",
      {
        phase: "stopped",
        stop: { stop: "terminal", cause: "check-error", step: "s" },
        steps: [SWAP_STEP],
        swap: { kind: "checked", ...summary() },
      },
      /swap is set, and the run has not passed its last check/,
    ],
    [
      "a step with no swap field",
      { steps: [{ ...sampleStep(), swap: undefined }] },
      /steps\[0\]\.swap is not an object/,
    ],
  ])("refuses %s", (_name, overrides, message) => {
    expect(() => validateState({ ...sampleState(), ...(overrides as object) })).toThrow(message);
  });
});
