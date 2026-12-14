// Types for scripts/release-notes.mjs, so test/unit/release-notes.test.ts can import it under `strict`.

/** A release version: X.Y.Z with no leading zero, no `v` and no pre-release. */
export const VERSION: RegExp;

/** The notes of `version` in the changelog `text`; throws an Error that names what it found when a rule is broken. */
export function releaseNotes(text: string, version: string): string;
