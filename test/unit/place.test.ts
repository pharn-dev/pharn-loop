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

const ACCEPTED_AT = "2026-12-20T16:01:02.345Z";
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
  const local = { where: "local", unattended: false } as const;
  const nobody = { kind: "none", why: null } as const;

  test("refuses a local run without the flag, and says what the gate does not see and how to go on", () => {
    const refusal = hostRefusal(local, nobody);
    expect(refusal).toContain("the run would execute on this host, and nobody has accepted that for this repository.");
    expect(refusal).toContain("your files, your network and your credentials. The gate sees none of that.");
    expect(refusal).toContain("once: pharn-loop host accept (pharn-loop host revoke takes it back)");
    expect(refusal).toContain("for this run only: add --accept-host-execution");
    // The skill's agent reads it in the run's log: the yes is the person's to give, not the agent's.
    expect(refusal).toContain("an agent that reads this asks its user first, and accepts only after their yes.");
  });

  test("says why a recorded acceptance does not count", () => {
    expect(hostRefusal(local, { kind: "none", why: "it is damaged" })).toContain(
      "the run would execute on this host, and a recorded acceptance does not count: it is damaged.\n",
    );
  });

  test("names the flag, and not host accept, where no acceptance can be recorded", () => {
    const refusal = hostRefusal(local, { kind: "impossible", why: "GIT_DIR is set" });
    expect(refusal).toContain(
      "the run would execute on this host, and no acceptance can be recorded for this repository here: GIT_DIR is set.\n",
    );
    expect(refusal).toContain("\nTo accept it for this run: add --accept-host-execution\n");
    expect(refusal).not.toContain("host accept ");
    expect(refusal).toContain("an agent that reads this asks its user first, and accepts only after their yes.");
  });

  test("lets a local run with the flag start, and a run in a CI job with or without it", () => {
    expect(hostRefusal({ where: "local", unattended: false }, { kind: "flag" })).toBeNull();
    expect(hostRefusal({ where: "ci", unattended: true }, nobody)).toBeNull();
    expect(hostRefusal({ where: "ci", unattended: true }, { kind: "flag" })).toBeNull();
  });

  test("lets a local run with a recorded acceptance start", () => {
    expect(hostRefusal(local, { kind: "recorded", at: ACCEPTED_AT })).toBeNull();
  });
});

test("placeLines says where the run executes, whether the host was accepted, and whether it is unattended", () => {
  const accepted = { where: "local", unattended: false, hostAccepted: true } as const;
  expect(placeLines(accepted)).toBe(
    "where: local (host execution accepted with --accept-host-execution)\nunattended: no\n",
  );
  expect(placeLines({ ...accepted, hostAcceptedAt: ACCEPTED_AT })).toBe(
    `where: local (host execution accepted for this repository on ${ACCEPTED_AT})\nunattended: no\n`,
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
    { where: "local", unattended: false, hostAccepted: true, hostAcceptedAt: ACCEPTED_AT },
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

  // pharn-loop 0.2.0 wrote version 20 without the field: only the flag existed then, and such a run goes on.
  test("reads a state without hostAcceptedAt as one the flag started", () => {
    const state = validateState(sampleState({ where: "local", unattended: false, hostAccepted: true }));
    expect(state).not.toHaveProperty("hostAcceptedAt");
    expect(placeLines(state)).toContain("accepted with --accept-host-execution");
  });

  test.each([
    { where: "ci", unattended: true, hostAccepted: false, hostAcceptedAt: ACCEPTED_AT },
    { where: "hosted", unattended: true, hostAccepted: false, hostAcceptedAt: ACCEPTED_AT },
  ] as const)("refuses the time of an acceptance in %o, which none started", (place) => {
    const message = "hostAcceptedAt is set, and host execution was not accepted";
    expect(placeProblem(place.where, place.unattended, place.hostAccepted, place.hostAcceptedAt)).toBe(message);
    expect(() => validateState(sampleState(place))).toThrow(new StateError(message));
  });

  test.each([
    [{ hostAcceptedAt: null }, "hostAcceptedAt is not a time"],
    [{ hostAcceptedAt: "" }, "hostAcceptedAt is not a time"],
    [{ hostAcceptedAt: "2026-12-20" }, "hostAcceptedAt is not a time"],
    [{ hostAcceptedAt: `${ACCEPTED_AT}\n` }, "hostAcceptedAt is not a time"],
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
