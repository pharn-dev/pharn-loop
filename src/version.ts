import { readFileSync } from "node:fs";

/** The `version` field of a parsed package.json; throws when it is missing or not a string. */
export function readVersion(manifest: unknown): string {
  if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
    const { version } = manifest;
    if (typeof version === "string" && version !== "") return version;
  }
  throw new Error("package.json has no version");
}

// package.json sits one level above both src/ and dist/, in the checkout and in the packed tarball, so the version has
// one source.
export const version: string = readVersion(
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as unknown,
);
