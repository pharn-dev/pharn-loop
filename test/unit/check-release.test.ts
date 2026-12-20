// What `Release smoke` checks on the published version, without the network: its command line, the provenance the
// registry lists, and the SLSA statement's package, file, repository, workflow, ref and commit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  checkStatement,
  parseCommandLine,
  provenanceUrl,
  purlOf,
  readAttestations,
  repositoryOf,
  SLSA,
  slsaStatement,
} from "../../scripts/check-release.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPOSITORY = "https://github.com/pharn-dev/pharn-loop";
const BYTES = Buffer.from("the tarball release.yml packed");
const HEX = createHash("sha512").update(BYTES).digest("hex");
const INTEGRITY = `sha512-${createHash("sha512").update(BYTES).digest("base64")}`;
const URL = "https://registry.npmjs.org/-/npm/v1/attestations/pharn-loop@0.1.0";

/** A statement shaped like the one npm's provenance holds (read from sigstore@5.0.2 on 2026-12-14). */
function statement(
  change: { name?: string; sha512?: string; repository?: string; path?: string; ref?: string; commit?: string } = {},
) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: change.name ?? "pkg:npm/pharn-loop@0.1.0", digest: { sha512: change.sha512 ?? HEX } }],
    predicateType: SLSA,
    predicate: {
      buildDefinition: {
        buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            ref: change.ref ?? "refs/heads/main",
            repository: change.repository ?? REPOSITORY,
            path: change.path ?? ".github/workflows/release.yml",
          },
        },
        resolvedDependencies: [
          { uri: `git+${REPOSITORY}@refs/heads/main`, digest: { gitCommit: change.commit ?? COMMIT } },
        ],
      },
    },
  };
}

const DIST = { integrity: INTEGRITY, attestations: { url: URL, provenance: { predicateType: SLSA } } };
const EXPECTED = {
  pkg: "pharn-loop",
  version: "0.1.0",
  dist: DIST,
  tarball: { name: "pharn-loop-0.1.0.tgz", bytes: BYTES },
  repository: REPOSITORY,
  commit: COMMIT,
};

describe("parseCommandLine", () => {
  test("reads the version and the options", () => {
    expect(parseCommandLine(["0.1.0", "--tarball", "x.tgz", "--commit", COMMIT, "--package", "pnpm"])).toEqual({
      version: "0.1.0",
      tarball: "x.tgz",
      commit: COMMIT,
      package: "pnpm",
    });
    expect(parseCommandLine(["0.1.0"])).toEqual({
      version: "0.1.0",
      tarball: undefined,
      commit: undefined,
      package: undefined,
    });
  });

  test.each([
    [[]],
    [["0.1"]],
    [["v0.1.0"]],
    [["0.1.0", "0.2.0"]],
    [["0.1.0", "--bogus"]],
    [["0.1.0", "--commit", "abc123"]],
    [["0.1.0", "--commit", COMMIT.toUpperCase()]],
    [["0.1.0", "--tarball", ""]],
    [["0.1.0", "--package", ""]],
    [["0.1.0", "--tarball"]],
  ])("refuses %j", (args) => {
    expect(parseCommandLine(args)).toBeNull();
  });
});

describe("repositoryOf", () => {
  test("drops git+ and .git", () => {
    expect(repositoryOf({ repository: { type: "git", url: `git+${REPOSITORY}.git` } })).toBe(REPOSITORY);
    expect(repositoryOf({ repository: REPOSITORY })).toBe(REPOSITORY);
  });

  test("this package names the repository its provenance must match", () => {
    // npm's provenance needs repository.url to match the GitHub repository the workflow runs in.
    expect(repositoryOf(JSON.parse(readFileSync("package.json", "utf8")))).toBe(REPOSITORY);
  });
});

describe("purlOf", () => {
  test("writes a scope's @ as %40", () => {
    expect(purlOf("pharn-loop", "0.1.0")).toBe("pkg:npm/pharn-loop@0.1.0");
    expect(purlOf("@pharn-dev/pharn", "0.23.0")).toBe("pkg:npm/%40pharn-dev/pharn@0.23.0");
  });
});

describe("provenanceUrl", () => {
  test("is the attestations URL when an SLSA provenance is listed", () => {
    expect(provenanceUrl(DIST, "pharn-loop@0.1.0")).toBe(URL);
  });

  test.each([
    [{ integrity: INTEGRITY }],
    [{ attestations: { url: URL, provenance: { predicateType: "https://slsa.dev/provenance/v0.2" } } }],
    [{ attestations: { provenance: { predicateType: SLSA } } }],
    [null],
  ])("refuses %j", (dist) => {
    expect(() => provenanceUrl(dist, "pharn-loop@0.1.0")).toThrow(`pharn-loop@0.1.0 has no ${SLSA} attestation`);
  });
});

describe("slsaStatement", () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
  const publish = {
    predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
    bundle: { dsseEnvelope: { payload: encode({ predicateType: "publish" }) } },
  };

  test("decodes the SLSA statement, not the publish attestation", () => {
    const answer = {
      attestations: [publish, { predicateType: SLSA, bundle: { dsseEnvelope: { payload: encode(statement()) } } }],
    };
    expect(slsaStatement(answer, URL)).toEqual(statement());
  });

  test("refuses an answer with no SLSA statement", () => {
    expect(() => slsaStatement({ attestations: [publish] }, URL)).toThrow(`${URL} holds no ${SLSA} attestation`);
    expect(() => slsaStatement({}, URL)).toThrow("holds no");
  });
});

describe("readAttestations", () => {
  /** A registry that answers `statuses` in turn, then the last one again, on a clock that only the sleep moves. */
  function registry(...statuses: number[]) {
    const seen = { asked: [] as string[], slept: [] as number[], logged: [] as string[] };
    let time = 0;
    const ports = {
      fetch: async (url: string, init: { redirect: "error"; signal: AbortSignal }) => {
        // Without a limit the loop never yields, so the test's own time limit could not end it.
        if (seen.asked.length > 100) throw new Error("asked without an end");
        expect(init).toEqual({ redirect: "error", signal: expect.any(AbortSignal) });
        const status = statuses[seen.asked.length] ?? statuses.at(-1) ?? 500;
        seen.asked.push(url);
        return new Response(JSON.stringify({ attestations: [] }), { status });
      },
      now: () => time,
      sleep: async (ms: number) => {
        seen.slept.push(ms);
        time += ms;
      },
      log: (line: string) => {
        seen.logged.push(line);
      },
    };
    return { seen, ports };
  }

  test("returns the first answer without a wait", async () => {
    const { seen, ports } = registry(200);
    expect(await readAttestations(URL, ports)).toEqual({ attestations: [] });
    expect(seen).toEqual({ asked: [URL], slept: [], logged: [] });
  });

  test("asks again while the registry does not serve them yet", async () => {
    const { seen, ports } = registry(404, 404, 200);
    expect(await readAttestations(URL, ports)).toEqual({ attestations: [] });
    expect(seen.asked).toEqual([URL, URL, URL]);
    expect(seen.slept).toEqual([15_000, 15_000]);
    expect(seen.logged).toEqual([`waiting: ${URL} is HTTP 404`, `waiting: ${URL} is HTTP 404`]);
  });

  test("gives up after 10 minutes of 404", async () => {
    const { seen, ports } = registry(404);
    await expect(readAttestations(URL, ports)).rejects.toThrow(`${URL}: still HTTP 404 after 10 minutes`);
    expect(seen.slept.reduce((sum, ms) => sum + ms, 0)).toBe(600_000);
  });

  test("fails at once on any other status, also after a 404", async () => {
    const first = registry(500);
    await expect(readAttestations(URL, first.ports)).rejects.toThrow(`${URL}: HTTP 500`);
    expect(first.seen.slept).toEqual([]);
    const later = registry(404, 403);
    await expect(readAttestations(URL, later.ports)).rejects.toThrow(`${URL}: HTTP 403`);
    expect(later.seen.slept).toEqual([15_000]);
  });

  test("fails at once when there is no answer", async () => {
    const { seen, ports } = registry(404);
    const fetch = () => Promise.reject(new Error("no network"));
    await expect(readAttestations(URL, { ...ports, fetch })).rejects.toThrow("no network");
    expect(seen.slept).toEqual([]);
  });
});

describe("checkStatement", () => {
  test("passes the package, the file and the build that made it", () => {
    expect(checkStatement(statement(), EXPECTED)).toEqual([
      "the attestation names pkg:npm/pharn-loop@0.1.0",
      "npm serves pharn-loop-0.1.0.tgz, and the attestation names it",
      `the attestation was made by ${REPOSITORY}/.github/workflows/release.yml on main from ${COMMIT}`,
    ]);
  });

  test("checks only the package when given no file and no commit", () => {
    expect(checkStatement(statement(), { pkg: "pharn-loop", version: "0.1.0", dist: DIST })).toEqual([
      "the attestation names pkg:npm/pharn-loop@0.1.0",
    ]);
  });

  test("refuses another package or version", () => {
    expect(() => checkStatement(statement({ name: "pkg:npm/pharn-loop@0.0.9" }), EXPECTED)).toThrow(
      'the attestation names "pkg:npm/pharn-loop@0.0.9", not pkg:npm/pharn-loop@0.1.0',
    );
  });

  test("refuses when npm serves another file than the one packed", () => {
    expect(() => checkStatement(statement(), { ...EXPECTED, dist: { ...DIST, integrity: "sha512-other" } })).toThrow(
      `npm serves sha512-other, not pharn-loop-0.1.0.tgz (${INTEGRITY})`,
    );
  });

  test("refuses an attestation of another file", () => {
    expect(() => checkStatement(statement({ sha512: "00" }), EXPECTED)).toThrow(
      "the attestation names sha512 00, not pharn-loop-0.1.0.tgz",
    );
  });

  test.each([
    [{ repository: "https://github.com/someone/pharn-loop" }],
    [{ path: ".github/workflows/ci.yml" }],
    [{ ref: "refs/heads/feature" }],
    [{ ref: "refs/tags/v0.1.0" }],
    [{ commit: "f".repeat(40) }],
  ])("refuses an attestation made by another build: %j", (change) => {
    expect(() => checkStatement(statement(change), EXPECTED)).toThrow("the attestation was made by");
  });
});
