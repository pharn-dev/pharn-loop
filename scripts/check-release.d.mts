// Types for scripts/check-release.mjs, so test/unit/check-release.test.ts can import it under `strict`.

export const SLSA: string;
export const WORKFLOW_PATH: string;
export const WORKFLOW_REF: string;

export interface CommandLine {
  version: string;
  tarball: string | undefined;
  commit: string | undefined;
  package: string | undefined;
}

/** The command line, each option undefined when not given; null on bad usage. */
export function parseCommandLine(args: readonly string[]): CommandLine | null;

/** The repository an attestation must name: package.json's repository URL without `git+` and `.git`. */
export function repositoryOf(manifest: unknown): string;

/** The package URL that npm's attestation names as its subject. */
export function purlOf(pkg: string, version: string): string;

/** The URL of the attestations that `npm view <spec> dist --json` lists, when it lists an SLSA provenance; else throws. */
export function provenanceUrl(dist: unknown, spec: string): string;

/** The SLSA provenance statement in the registry's answer for the attestations URL, decoded; throws when it has none. */
export function slsaStatement(answer: unknown, url: string): unknown;

/** What `readAttestations` uses in place of the network, the clock, the sleep and the log. */
export interface AttestationPorts {
  fetch?: (url: string, init: { redirect: "error"; signal: AbortSignal }) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  log?: (line: string) => void;
}

/** The registry's answer for the attestations URL, asked again for at most 10 minutes while it is a 404. */
export function readAttestations(url: string, ports?: AttestationPorts): Promise<unknown>;

export interface Expected {
  pkg: string;
  version: string;
  dist: unknown;
  tarball?: { name: string; bytes: Uint8Array } | null;
  repository?: string | null;
  commit?: string | null;
}

/** Checks 4 to 6 on a provenance statement; returns one line per check that passed and throws at the first that fails. */
export function checkStatement(statement: unknown, expected: Expected): string[];
