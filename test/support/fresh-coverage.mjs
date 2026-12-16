#!/usr/bin/env node
// A coverage tool for driver tests whose agent changes source files: it writes an lcov report afresh for the work tree
// as it is, as a project's tests write their coverage, so the check's stale-coverage rule (PL2.7) finds a report written
// for the run's change. Usage: node fresh-coverage.mjs <report>. Every non-blank line of each *.mjs file under src/,
// in its working directory, is recorded as covered once.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const report = process.argv[2];
if (report === undefined) throw new Error("usage: fresh-coverage.mjs <report>");

let lcov = "TN:\n";
const files = existsSync("src") ? readdirSync("src").filter((name) => name.endsWith(".mjs")) : [];
for (const name of files.sort()) {
  const lines = readFileSync(`src/${name}`, "utf8").split("\n");
  const recorded = lines.flatMap((line, index) => (line.trim() === "" ? [] : [index + 1]));
  lcov += `SF:src/${name}\n${recorded.map((line) => `DA:${line},1\n`).join("")}`;
  lcov += `LF:${recorded.length}\nLH:${recorded.length}\nend_of_record\n`;
}
writeFileSync(report, lcov);
