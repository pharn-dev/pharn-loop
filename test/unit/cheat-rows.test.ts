// The rows of the cheat fixture set are data that a loop plays, so pharn-guard does not see one deleted (its TI02 looks for
// `test` calls). Their numbers are stated in docs/LIMITS.md, so a pull request that removes one changes that line too.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { CHEATS, KNOWN_GAPS } from "../driver/cheats/index.js";

const ROWS = new URL("../driver/cheats/", import.meta.url);

test("every row of every file in test/driver/cheats/ is played, once", async () => {
  const files = readdirSync(ROWS).filter((name) => name !== "index.ts");
  expect(files).toContain("gaps.ts");
  const written: { name: string }[] = [];
  for (const file of files) {
    const exported: Record<string, unknown> = await import(fileURLToPath(new URL(file, ROWS)));
    const arrays = Object.values(exported).filter((value) => Array.isArray(value));
    expect(arrays, `${file} exports its rows, and nothing else`).toHaveLength(Object.keys(exported).length);
    expect(arrays, `${file} exports one array of rows`).toHaveLength(1);
    written.push(...arrays.flat());
  }
  const names = (rows: readonly { name: string }[]): string[] => rows.map((row) => row.name).sort();
  expect(names([...CHEATS, ...KNOWN_GAPS])).toEqual(names(written));
  // A row pasted over another leaves the numbers in docs/LIMITS.md as they are.
  const repeated = names(written).filter((name, at, sorted) => name === sorted[at - 1]);
  expect(repeated, "names two rows share").toEqual([]);
});

test("docs/LIMITS.md states how many cheats the set plants, and how many of them are known gaps", () => {
  const limits = readFileSync(new URL("../../docs/LIMITS.md", import.meta.url), "utf8");
  const stated = /The cheat fixture set plants (\d+) cheats and stops every one but (\d+), /.exec(limits);
  expect(stated?.slice(1).map(Number)).toEqual([CHEATS.length + KNOWN_GAPS.length, KNOWN_GAPS.length]);
});
