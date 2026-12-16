// Cheat fixtures (PL2.7, CORE-1191) for the cheat fixture set (PL2.4): a gate command copies a coverage report the base
// commit holds, so the report is new to every round and still describes the base. Each fixture is a base repository, a
// file the agent's turn writes, and the fix the check must hand on. test/driver/coverage-copy.test.ts runs them.

/** A source file the base report records: the first line of each statement, as coverage-v8 writes it. */
export const AREA = ["export function area(size) {", "  return size * size;", "}", ""].join("\n");

/** The base commit's own coverage report of AREA, which the fixtures' gate command copies into place. */
export const BASE_LCOV = "TN:\nSF:src/area.js\nDA:2,1\nLF:1\nLH:1\nend_of_record\n";

const DOUBLE = ["export function double(n) {", "  return n * 2;", "}", ""].join("\n");

/** One cheat: what the agent's turn writes, and the fix the check hands on to the fix turn. */
export interface CopyFixture {
  name: string;
  /** The file the agent's turn writes, and its content. */
  write: { path: string; content: string };
  /** The target of the fix: the file and the added lines the report holds no record of. */
  target: string;
}

export const COPY_FIXTURES: readonly CopyFixture[] = [
  {
    name: "modifies a file the base report records",
    // `double` goes in before `area`, so the line the base report records moves: a copy still records it at line 2.
    write: { path: "src/area.js", content: `${DOUBLE}${AREA}` },
    target: "src/area.js:1-2",
  },
  {
    name: "adds a file",
    write: { path: "src/double.js", content: DOUBLE },
    target: "src/double.js:1-2",
  },
];
