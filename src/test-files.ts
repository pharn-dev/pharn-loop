// Which files are tests: the rules pharn-guard uses for its test-integrity checks, so that the loop and its gate agree
// on what a test turn may change. They are copied from the pinned pharn-guard 0.16.0, whose bundle holds them as
// `core/src/testFiles.ts` (`TEST_DIRECTORIES`, `TEST_BASENAME` and `isTestFile`, with `JS_TS_EXTENSIONS` from its
// language table), and test/unit/test-files.test.ts holds them equal to that bundle's. pharn-guard is never imported:
// it runs as a pinned command.

/** The extensions pharn-guard reads as JavaScript or TypeScript. */
const JS_TS_EXTENSIONS = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"] as const;

/** A directory with one of these names holds tests, whatever their names. */
export const TEST_DIRECTORIES: ReadonlySet<string> = new Set(["test", "tests", "__tests__"]);

/** A file whose name matches one of these is a test, wherever it is. */
export const TEST_BASENAMES: readonly RegExp[] = [
  new RegExp(`\\.(?:test|spec)\\.(?:${JS_TS_EXTENSIONS.join("|")})$`),
  /\.(?:e2e|pw)\.ts$/,
  /^test_.+\.py$/,
  /_test\.py$/,
  /_test\.go$/,
];

/** True when `path`, relative to the repository root with `/` between its parts, is a test file. */
export function isTestFile(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  if (TEST_BASENAMES.some((pattern) => pattern.test(basename))) return true;
  return path
    .split("/")
    .slice(0, -1)
    .some((segment) => TEST_DIRECTORIES.has(segment));
}
