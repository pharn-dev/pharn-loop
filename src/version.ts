import { readFileSync } from "node:fs";

/** The `version` field of a parsed package.json; throws when it is missing or not a string. */
export function readVersion(manifest: unknown): string {
  if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
    const { version } = manifest;
    if (typeof version === "string" && version !== "") return version;
  }
  throw new Error("package.json has no version");
}

/** The exact version of the dev dependency `name` in a parsed package.json; throws when it has none. */
export function readDevVersion(manifest: unknown, name: string): string {
  const { devDependencies } = (manifest ?? {}) as { devDependencies?: Record<string, unknown> };
  const found = devDependencies?.[name];
  if (typeof found === "string" && found !== "") return found;
  throw new Error(`package.json has no dev dependency ${name}`);
}

// package.json sits one level above both src/ and dist/, in the checkout and in the packed tarball, so the version has
// one source.
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as unknown;

export const version: string = readVersion(manifest);

/**
 * The versions of the test tools this package is tested with, which `init --new` writes in a new project: npm publishes a
 * package's dev dependencies in its package.json, so no second place holds them. Read when asked for: no other command
 * needs them.
 */
export function testToolVersions(): { vitest: string; coverageV8: string } {
  return { vitest: readDevVersion(manifest, "vitest"), coverageV8: readDevVersion(manifest, "@vitest/coverage-v8") };
}
