import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { EXIT_OK, EXIT_USAGE, escapeControlCharacters, HELP, type Io, main } from "../../src/cli.js";
import { readVersion, version } from "../../src/version.js";

const packageVersion: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

function run(...argv: string[]): { code: number; stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = main(argv, io);
  return { code, stdout, stderr };
}

describe("main", () => {
  test.each([["--version"], ["-v"]])("%s prints the package version", (flag) => {
    expect(run(flag)).toEqual({ code: EXIT_OK, stdout: `${packageVersion}\n`, stderr: "" });
  });

  test.each([["--help"], ["-h"]])("%s prints the help", (flag) => {
    expect(run(flag)).toEqual({ code: EXIT_OK, stdout: HELP, stderr: "" });
  });

  test("the help lists only the options that exist", () => {
    expect(HELP).toContain("--help");
    expect(HELP).toContain("--version");
    expect(HELP).not.toMatch(/pharn-loop (run|init)\b/);
  });

  test("no argument is a usage error", () => {
    const result = run();
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`pharn-loop: no command given\n\n${HELP}`);
  });

  test("an unknown command is a usage error, shown as a JSON string", () => {
    const result = run("deploy\u001b[2J");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('unknown command "deploy\\u001b[2J"');
    expect(result.stderr).not.toContain("\u001b");
  });

  test("an unknown command's DEL and C1 control characters are escaped too", () => {
    const result = run("deploy\u009b2J\u007f");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain('unknown command "deploy\\u009b2J\\u007f"');
    expect(result.stderr).not.toMatch(/[\u007f-\u009f]/);
  });

  test("an unknown option is a usage error", () => {
    const result = run("--nope");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^pharn-loop: Unknown option '--nope'/);
  });

  test.each([
    ["deploy", "--version"],
    ["--version", "deploy"],
    ["--help", "deploy"],
    ["-h", "deploy"],
  ])("an unknown command next to a flag is still a usage error: %s %s", (...argv) => {
    const result = run(...argv);
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('unknown command "deploy"');
  });

  test("an unknown option's control characters are escaped in the message", () => {
    const result = run("--bad\u001b[2J");
    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("--bad\\u001b[2J");
    expect(result.stderr).not.toContain("\u001b");
  });
});

describe("escapeControlCharacters", () => {
  test("escapes C0, DEL and C1 characters and keeps the rest", () => {
    expect(escapeControlCharacters("a\u0000b\nc\u007fd\u009be é")).toBe("a\\u0000b\\u000ac\\u007fd\\u009be é");
  });

  test("leaves ordinary text as it is", () => {
    expect(escapeControlCharacters("Unknown option '--nope'")).toBe("Unknown option '--nope'");
  });
});

describe("readVersion", () => {
  test("version comes from package.json", () => {
    expect(version).toBe(packageVersion);
  });

  test.each([[null], ["0.1.0"], [{}], [{ version: 1 }], [{ version: "" }]])("rejects %j", (manifest) => {
    expect(() => readVersion(manifest)).toThrow("package.json has no version");
  });
});
