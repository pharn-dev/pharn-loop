// Prints the release notes of version X.Y.Z from the changelog: the lines under its `## [X.Y.Z] - YYYY-MM-DD` heading,
// without the blank lines around them. release.yml runs it before anything is installed, and its output becomes the
// GitHub Release's notes. Run it on the release PR before you push.
// It fails unless the first section is `## [Unreleased]` and holds no entry (an entry left there would be in the tag but
// not in the notes), the next section is exactly `## [X.Y.Z] - <date>` with a real calendar date, the version has no
// other heading and its notes are not empty. Exit 0 with the notes on stdout, 1 with one line on stderr, 2 on bad usage.
// The rules are `releaseNotes`, which test/unit/release-notes.test.ts imports. Node built-ins only.
// Run from the repo root: node scripts/release-notes.mjs <X.Y.Z> [changelog]
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A release version: X.Y.Z with no leading zero, no `v` and no pre-release. */
export const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** Whether `text` is a YYYY-MM-DD date that exists in the calendar. */
function isDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/**
 * The notes of `version` in the changelog `text`, without the blank lines around them. Throws an Error that names what
 * it found when the changelog breaks one of the rules above.
 */
export function releaseNotes(text, version) {
  if (!VERSION.test(version)) throw new Error(`${JSON.stringify(version)} is not X.Y.Z`);
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  // The level-2 sections, each as its heading and its index in `lines`.
  const sections = [];
  lines.forEach((line, index) => {
    if (line.startsWith("## ")) sections.push({ heading: line.trimEnd(), index });
  });
  const end = (n) => (n + 1 < sections.length ? sections[n + 1].index : lines.length);

  if (sections[0]?.heading !== "## [Unreleased]") {
    throw new Error(`the first section is ${JSON.stringify(sections[0]?.heading ?? "none")}, not "## [Unreleased]"`);
  }
  const leftOver = lines
    .slice(sections[0].index + 1, end(0))
    .find((line) => line.trim() !== "" && !line.startsWith("### "));
  if (leftOver !== undefined) {
    throw new Error(
      `"## [Unreleased]" still has entries, which would be in the tag but not in the notes: ${JSON.stringify(leftOver)}`,
    );
  }

  const prefix = `## [${version}]`;
  const headings = sections.filter(({ heading }) => heading === prefix || heading.startsWith(`${prefix} `));
  if (headings.length > 1) throw new Error(`${headings.length} sections are headed "${prefix}"`);

  const next = sections[1]?.heading ?? "none";
  const dated = new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - (.+)$`).exec(next);
  if (dated === null) {
    throw new Error(`the section after "## [Unreleased]" is ${JSON.stringify(next)}, not "${prefix} - YYYY-MM-DD"`);
  }
  if (!isDate(dated[1])) throw new Error(`"${next}" does not end with a real date as YYYY-MM-DD`);

  const notes = lines.slice(sections[1].index + 1, end(1));
  while (notes.length > 0 && notes[0].trim() === "") notes.shift();
  while (notes.length > 0 && notes[notes.length - 1].trim() === "") notes.pop();
  if (notes.length === 0) throw new Error(`"${next}" has no notes`);
  return `${notes.join("\n")}\n`;
}

function cli(args) {
  const [version, file = "CHANGELOG.md", ...rest] = args;
  if (version === undefined || rest.length > 0 || !VERSION.test(version)) {
    console.error("usage: node scripts/release-notes.mjs <X.Y.Z> [changelog]");
    return 2;
  }
  try {
    process.stdout.write(releaseNotes(readFileSync(file, "utf8"), version));
    return 0;
  } catch (error) {
    console.error(`release-notes: ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Whether this file is the program node runs, not a module a test imports. */
function isMain() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = cli(process.argv.slice(2));
