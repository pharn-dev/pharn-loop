// The notes release.yml takes from CHANGELOG.md: only from a changelog whose Unreleased section holds no entry and whose
// next section is the version, under a real date.
import { describe, expect, test } from "vitest";
import { releaseNotes } from "../../scripts/release-notes.mjs";

const OLDER = "## [0.0.9] - 2026-11-01\n\n### Added\n\n- An older entry.\n";

function changelog(unreleased: string, heading: string, notes: string): string {
  return `# Changelog\n\nThe format follows Keep a Changelog.\n\n## [Unreleased]\n${unreleased}\n${heading}\n${notes}\n${OLDER}`;
}

const NOTES = "\n### Added\n\n- One.\n- Two,\n  on two lines.\n\n### Fixed\n\n- Three.\n\n";

describe("releaseNotes", () => {
  test("gives the version's section without the blank lines around it, up to the next section", () => {
    expect(releaseNotes(changelog("", "## [0.1.0] - 2026-12-20", NOTES), "0.1.0")).toBe(
      "### Added\n\n- One.\n- Two,\n  on two lines.\n\n### Fixed\n\n- Three.\n",
    );
  });

  test("reads a changelog with CRLF line ends", () => {
    const text = changelog("", "## [0.1.0] - 2026-12-20", NOTES).replaceAll("\n", "\r\n");
    expect(releaseNotes(text, "0.1.0")).toBe("### Added\n\n- One.\n- Two,\n  on two lines.\n\n### Fixed\n\n- Three.\n");
  });

  test("allows empty ### headings under Unreleased", () => {
    const text = changelog("\n### Added\n\n### Changed\n", "## [0.1.0] - 2026-12-20", NOTES);
    expect(releaseNotes(text, "0.1.0")).toContain("- Three.");
  });

  test("refuses an entry left under Unreleased: it would be in the tag but not in the notes", () => {
    const text = changelog("\n### Added\n\n- Merged after the release PR.\n", "## [0.1.0] - 2026-12-20", NOTES);
    expect(() => releaseNotes(text, "0.1.0")).toThrow(
      '"## [Unreleased]" still has entries, which would be in the tag but not in the notes: "- Merged after the release PR."',
    );
  });

  test("refuses a changelog whose first section is not Unreleased", () => {
    expect(() => releaseNotes(`# Changelog\n\n## [0.1.0] - 2026-12-20\n${NOTES}`, "0.1.0")).toThrow(
      'the first section is "## [0.1.0] - 2026-12-20", not "## [Unreleased]"',
    );
    expect(() => releaseNotes("# Changelog\n", "0.1.0")).toThrow('the first section is "none"');
  });

  test("refuses when the section after Unreleased is another version", () => {
    expect(() => releaseNotes(changelog("", "## [0.1.0] - 2026-12-20", NOTES), "0.2.0")).toThrow(
      'the section after "## [Unreleased]" is "## [0.1.0] - 2026-12-20", not "## [0.2.0] - YYYY-MM-DD"',
    );
  });

  test("reads the dots of the version as dots", () => {
    expect(() => releaseNotes(changelog("", "## [0x1x0] - 2026-12-20", NOTES), "0.1.0")).toThrow("the section after");
  });

  test("refuses an undated heading", () => {
    expect(() => releaseNotes(changelog("", "## [0.1.0]", NOTES), "0.1.0")).toThrow("the section after");
  });

  test.each(["YYYY-MM-DD", "2026-02-30", "2026-13-01", "2026-12-1", "26-12-01", "2026-12-20 (draft)"])(
    "refuses the date %j",
    (date) => {
      expect(() => releaseNotes(changelog("", `## [0.1.0] - ${date}`, NOTES), "0.1.0")).toThrow(
        "does not end with a real date as YYYY-MM-DD",
      );
    },
  );

  test("accepts a leap day", () => {
    expect(releaseNotes(changelog("", "## [0.1.0] - 2028-02-29", NOTES), "0.1.0")).toContain("- One.");
  });

  test("refuses a version with two sections", () => {
    const text = `${changelog("", "## [0.1.0] - 2026-12-20", NOTES)}\n## [0.1.0] - 2026-12-19\n\n- Again.\n`;
    expect(() => releaseNotes(text, "0.1.0")).toThrow('2 sections are headed "## [0.1.0]"');
  });

  test("refuses a section with no notes", () => {
    expect(() => releaseNotes(changelog("", "## [0.1.0] - 2026-12-20", "\n\n  \n"), "0.1.0")).toThrow(
      '"## [0.1.0] - 2026-12-20" has no notes',
    );
  });

  test.each(["0.1", "v0.1.0", "0.1.0-rc.1", "01.0.0", "0.1.0 ", ""])("refuses the version %j", (version) => {
    expect(() => releaseNotes(changelog("", "## [0.1.0] - 2026-12-20", NOTES), version)).toThrow("is not X.Y.Z");
  });
});
