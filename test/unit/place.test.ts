// Where a run executes and whether it is unattended (PL2.5, CORE-687): one value each, fixed at entry from the driver's
// own environment. These tests hold what the check reads and what it does not; the driver tests in
// test/driver/place.test.ts hold what `run` does with it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { PLACES, placeProblem, StateError, validateState } from "../../src/driver/state.js";
import { ACTIONS_VARIABLE, hostRefusal, placeLines, placementOf, RUNNER_VARIABLE } from "../../src/place.js";
import { sampleState } from "../support/sample-state.js";
import { codeOnly, withoutComments } from "../support/source-scan.js";

const GITHUB_HOSTED = { [ACTIONS_VARIABLE]: "true", [RUNNER_VARIABLE]: "github-hosted" };

describe("placementOf", () => {
  test("reads a GitHub-hosted runner as ci, which is unattended", () => {
    expect(placementOf(GITHUB_HOSTED)).toEqual({ where: "ci", unattended: true });
  });

  test.each([
    ["no variable", {}],
    // CI=true is what people and tools set on a host for their own reasons (`CI=true npm test`): it is not read.
    ["CI=true alone", { CI: "true" }],
    ["CI=true with a self-hosted runner", { CI: "true", [ACTIONS_VARIABLE]: "true", [RUNNER_VARIABLE]: "self-hosted" }],
    ["GITHUB_ACTIONS=true with no runner environment", { [ACTIONS_VARIABLE]: "true" }],
    ["a github-hosted runner environment without GITHUB_ACTIONS", { [RUNNER_VARIABLE]: "github-hosted" }],
    ["GITHUB_ACTIONS that is not exactly true", { [ACTIONS_VARIABLE]: "TRUE", [RUNNER_VARIABLE]: "github-hosted" }],
    [
      "a runner environment that is not exactly github-hosted",
      { [ACTIONS_VARIABLE]: "true", [RUNNER_VARIABLE]: "github-hosted " },
    ],
    [
      "the variables of other CI services",
      { GITLAB_CI: "true", CIRCLECI: "true", BUILDKITE: "true", CODESPACES: "true" },
    ],
  ])("reads %s as local, attended", (_name, env) => {
    expect(placementOf(env)).toEqual({ where: "local", unattended: false });
  });

  test("never reads hosted: only the hosted entry (PL16.1) will set it", () => {
    for (const env of [GITHUB_HOSTED, {}, { PHARN_HOSTED: "1", PHARN_PLACE: "hosted", WHERE: "hosted" }]) {
      expect(placementOf(env).where).not.toBe("hosted");
    }
    expect(PLACES).toContain("hosted");
  });
});

describe("hostRefusal", () => {
  test("refuses a local run without the flag, and says what the gate does not see and how to go on", () => {
    const refusal = hostRefusal({ where: "local", unattended: false }, false);
    expect(refusal).toContain("the run would execute on this host");
    expect(refusal).toContain("your files, your network and your credentials, and the gate sees none of that");
    expect(refusal).toContain("--accept-host-execution");
    // The skill's agent reads it in the run's log: the flag is the person's to give, not the agent's.
    expect(refusal).toContain("an agent that reads this tells its user, and does not give the flag on its own");
  });

  test("lets a local run with the flag start, and a run in a CI job with or without it", () => {
    expect(hostRefusal({ where: "local", unattended: false }, true)).toBeNull();
    expect(hostRefusal({ where: "ci", unattended: true }, false)).toBeNull();
    expect(hostRefusal({ where: "ci", unattended: true }, true)).toBeNull();
  });
});

test("placeLines says where the run executes, whether the host was accepted, and whether it is unattended", () => {
  expect(placeLines({ where: "local", unattended: false, hostAccepted: true })).toBe(
    "where: local (host execution accepted)\nunattended: no\n",
  );
  expect(placeLines({ where: "ci", unattended: true, hostAccepted: false })).toBe("where: ci\nunattended: yes\n");
  expect(placeLines({ where: "hosted", unattended: true, hostAccepted: false })).toBe(
    "where: hosted\nunattended: yes\n",
  );
});

describe("the run state holds the place", () => {
  test.each([
    { where: "ci", unattended: true, hostAccepted: false },
    { where: "hosted", unattended: true, hostAccepted: false },
    { where: "local", unattended: false, hostAccepted: true },
    // A later entry, a queue, may start an unattended run on a host: it too needs the acceptance.
    { where: "local", unattended: true, hostAccepted: true },
  ] as const)("accepts %o", (place) => {
    expect(validateState(sampleState(place))).toMatchObject(place);
  });

  test.each([
    [{ where: "hosted", unattended: false, hostAccepted: false }, "where is hosted, and the run is not unattended"],
    [{ where: "ci", unattended: false, hostAccepted: false }, "where is ci, and the run is not unattended"],
    [{ where: "local", unattended: false, hostAccepted: false }, "where is local, and host execution was not accepted"],
    [{ where: "ci", unattended: true, hostAccepted: true }, "where is ci, and host execution is recorded as accepted"],
  ] as const)("refuses %o", (place, message) => {
    expect(placeProblem(place.where, place.unattended, place.hostAccepted)).toBe(message);
    expect(() => validateState(sampleState(place))).toThrow(new StateError(message));
  });

  test.each([
    [{ where: "laptop" }, "where is not a known place"],
    [{ where: undefined }, "where is not a known place"],
    [{ unattended: "yes" }, "unattended is not a boolean"],
    [{ hostAccepted: null }, "hostAccepted is not a boolean"],
  ])("refuses a state whose field is %o", (fields, message) => {
    expect(() => validateState({ ...sampleState(), ...fields })).toThrow(new StateError(message));
  });
});

// Nothing but src/place.ts reads the variables, and it reads them from the environment it is given: no file, and not
// CI. The driver core reads no environment at all.
describe("what decides the place", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const sources = (dir: string): { path: string; text: string; code: string }[] =>
    readdirSync(join(src, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      if (!entry.name.endsWith(".ts")) return [];
      const source = readFileSync(join(src, path), "utf8");
      // Strings kept, for the names of the variables; and with strings emptied, for code that reads the environment.
      return [{ path, text: withoutComments(source), code: codeOnly(source) }];
    });
  const files = sources(".");

  test("only src/place.ts names the variables", () => {
    const naming = files.filter(({ text }) => text.includes(ACTIONS_VARIABLE) || text.includes(RUNNER_VARIABLE));
    expect(naming.map(({ path }) => path)).toEqual(["place.ts"]);
  });

  test("src/place.ts imports no module and reads no file, and never reads CI", () => {
    const text = withoutComments(readFileSync(join(src, "place.ts"), "utf8"));
    expect(text).not.toMatch(/\bimport\s+(?!type\b)/);
    expect(text).not.toContain("process.env");
    expect(text).not.toMatch(/env\[\s*"CI"\s*\]|env\.CI\b|"CI"/);
  });

  test("the driver core reads no environment", () => {
    for (const { path, code } of files.filter(({ path }) => path.startsWith("driver"))) {
      expect(code, path).not.toContain("process.env");
    }
  });
});
