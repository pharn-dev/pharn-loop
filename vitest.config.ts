import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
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
