// The release scripts started as release.yml starts them: `node scripts/<name>.mjs ...`. Each runs as a command only
// when it is the program node runs, so a broken check of that would print nothing and exit 0, and a release would go
// out with empty notes. These tests need no network: check-release.mjs is only given a command line it refuses.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";

const RELEASE_NOTES = fileURLToPath(new URL("../../scripts/release-notes.mjs", import.meta.url));
const CHECK_RELEASE = fileURLToPath(new URL("../../scripts/check-release.mjs", import.meta.url));

function node(...args: string[]) {
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

function changelog(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-release-notes-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "CHANGELOG.md");
  writeFileSync(file, text);
  return file;
}

test("release-notes.mjs prints the notes and exits 0", () => {
  const file = changelog("# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-20\n\n- One.\n");
  const result = node(RELEASE_NOTES, "0.1.0", file);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("- One.\n");
  expect(result.stderr).toBe("");
});

test("release-notes.mjs exits 1 with one line naming the file and the reason", () => {
  const file = changelog("# Changelog\n\n## [Unreleased]\n\n- Left over.\n\n## [0.1.0] - 2026-12-20\n\n- One.\n");
  const result = node(RELEASE_NOTES, "0.1.0", file);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    `release-notes: ${file}: "## [Unreleased]" still has entries, which would be in the tag but not in the notes: "- Left over."\n`,
  );
});

test("release-notes.mjs exits 1 when the changelog cannot be read", () => {
  const result = node(RELEASE_NOTES, "0.1.0", join(tmpdir(), "pharn-loop-no-such-changelog.md"));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ENOENT");
});

test.each([[["0.1"]], [["v0.1.0"]], [[]], [["0.1.0", "CHANGELOG.md", "extra"]]])(
  "release-notes.mjs exits 2 on %j",
  (args) => {
    const result = node(RELEASE_NOTES, ...args);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("usage: node scripts/release-notes.mjs <X.Y.Z> [changelog]\n");
  },
);

test.each([[["0.1"]], [["0.1.0", "--bogus"]], [["0.1.0", "--commit", "abc"]]])(
  "check-release.mjs exits 2 on %j, before it reads the network",
  (args) => {
    const result = node(CHECK_RELEASE, ...args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("usage: node scripts/check-release.mjs <X.Y.Z>");
  },
);
