import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // No test, nor a process one starts, sees the home directory of the account it runs as.
    setupFiles: ["test/support/account-home.mjs"],
    // Tests that start git or a built binary as a process are slower on CI runners than on a laptop.
    testTimeout: 20_000,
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
