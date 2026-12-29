import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Starts the cheat fixture set first. It is the longest file by far, and with no times from an earlier run, as in CI,
 * vitest starts the largest files first: the set is small, since its rows are in files of their own (CORE-1920), and
 * would start late and run on alone at the end.
 */
class CheatSetFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const isSet = (file: TestSpecification): boolean => file.moduleId.endsWith("/test/driver/cheat-set.test.ts");
    return [...sorted.filter(isSet), ...sorted.filter((file) => !isSet(file))];
  }
}

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    sequence: { sequencer: CheatSetFirst },
    // No test, nor a process one starts, sees the home directory of the account it runs as.
    setupFiles: ["test/support/account-home.mjs"],
    // Tests that start git or a built binary as a process are slower on CI runners than on a laptop. With 20 seconds, two
    // tests of whole runs in `test/driver/config.test.ts` were cut off on macOS on 27 December 2026, a different one on
    // #142 and on #143, while five pull requests ran at once; each passed elsewhere. `start-alone.test.ts` had 60 already.
    testTimeout: 60_000,
    // A hook that plays a run is as slow as a test. Vitest's own limit is 10 seconds.
    hookTimeout: 60_000,
    // A JUnit file for pharn-guard's `junit-paths` and for the loop's swap check.
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // lcov is the format pharn-guard reads (`coverage-file: coverage/lcov.info`).
      reporter: ["text-summary", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
