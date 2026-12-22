// The pure parts of the gate's sandbox (CORE-1352): the profile sandbox-exec reads, the arguments bubblewrap reads, and
// what run says when the sandbox cannot start. test/fixtures/gate-sandbox.test.ts runs commands in it.
import { describe, expect, test } from "vitest";
import {
  bwrapArguments,
  bwrapArgv,
  directoriesAbove,
  directoryCountProblem,
  findSandbox,
  MAX_PINNED_DIRECTORIES,
  markedArgv,
  pinnedPaths,
  sandboxName,
  sandboxProfile,
  sandboxRefusal,
} from "../../src/gate/sandbox.js";
import { directoriesOf } from "../../src/gate/writes.js";

/** The rules of a profile, one per line, without the two lines every profile starts with. */
function rulesOf(profile: string): string[] {
  const lines = profile.trimEnd().split("\n");
  expect(lines.slice(0, 2)).toEqual(["(version 1)", "(allow default)"]);
  return lines.slice(2);
}

describe("the sandbox-exec profile", () => {
  test("allows everything, and denies renaming, removing or mounting over each directory, whole paths only", () => {
    const rules = rulesOf(sandboxProfile(["/w/root", "/w/root/src", "/w", "/w/root/src/deep"]));
    expect(rules).toEqual(['(deny file-write-unlink file-mount (regex "^/w(|/root|/root/src|/root/src/deep)$"))']);
  });

  test("a lone path is a literal", () => {
    expect(rulesOf(sandboxProfile(["/only"]))).toEqual(['(deny file-write-unlink file-mount (literal "/only"))']);
    expect(rulesOf(sandboxProfile([]))).toEqual([]);
  });

  test("a regular expression's characters, a quote and a backslash in a name are matched as they are", () => {
    const odd = '/w/a"b\\c d.e(f)[g]{h}|i^$*+?';
    const rules = rulesOf(sandboxProfile([odd, "/w/plain"]));
    expect(rules).toEqual([
      '(deny file-write-unlink file-mount (regex "^/w/(a\\"b\\\\\\\\c d\\\\.e\\\\(f\\\\)\\\\[g\\\\]\\\\{h\\\\}\\\\|i\\\\^\\\\$\\\\*\\\\+\\\\?|plain)$"))',
    ]);
  });

  test("no rule's regular expression is longer than sandbox-exec reads, and every path is in one rule", () => {
    const paths = Array.from({ length: 300 }, (_, i) => `/a/b/${"x".repeat(40)}/d${i}`);
    const profile = sandboxProfile(paths);
    const regexes = [...profile.matchAll(/\(regex "(.*)"\)\)$/gm)].map((match) => JSON.parse(`"${match[1]}"`));
    expect(regexes.length).toBeGreaterThan(1);
    for (const regex of regexes) expect(Buffer.byteLength(regex)).toBeLessThanOrEqual(1000);
    const matched = paths.filter((path) => regexes.some((regex) => new RegExp(regex).test(path)));
    expect(matched).toEqual(paths);
    expect(regexes.some((regex) => new RegExp(regex).test("/a/b/d1"))).toBe(false);
  });

  test("a path too long for a regular expression is a literal", () => {
    const long = `/a/${"y".repeat(1010)}`;
    expect(rulesOf(sandboxProfile([long, "/a/z"]))).toEqual([
      `(deny file-write-unlink file-mount (literal "${long}"))`,
      '(deny file-write-unlink file-mount (literal "/a/z"))',
    ]);
  });

  test("a common prefix never ends inside a character of two code units", () => {
    const rules = rulesOf(sandboxProfile(["/w/\u{1F600}a", "/w/\u{1F601}b"]));
    expect(rules).toEqual(['(deny file-write-unlink file-mount (regex "^/w/(\u{1F600}a|\u{1F601}b)$"))']);
  });
});

describe("bubblewrap's arguments", () => {
  test("let the command make no user namespace, bind the host whole, each directory onto itself in order, keep no capability, and go to the directory", () => {
    const notUtf8 = Buffer.from([0x2f, 0x77, 0x2f, 0x63, 0x61, 0x66, 0xff]);
    const args = bwrapArguments([Buffer.from("/w"), notUtf8], "/w");
    expect(args.at(-1)).toBe(0);
    const parts = args.subarray(0, -1).toString("latin1").split("\0");
    expect(parts).toEqual([
      "--unshare-user",
      "--disable-userns",
      "--dev-bind",
      "/",
      "/",
      "--bind",
      "/w",
      "/w",
      "--bind",
      "/w/caf\xff",
      "/w/caf\xff",
      "--cap-drop",
      "ALL",
      "--chdir",
      "/w",
    ]);
  });

  test("are read from a file, and the command follows them on the command line", () => {
    expect(bwrapArgv("/usr/bin/bwrap", "/tmp/a/arguments")).toEqual([
      "/bin/sh",
      "-c",
      'file=$1; shift; exec "$0" --args 9 -- "$@" 9<"$file"',
      "/usr/bin/bwrap",
      "/tmp/a/arguments",
    ]);
  });
});

describe("the command in the sandbox", () => {
  test("is started by a shell that first marks that the sandbox started it", () => {
    expect(markedArgv("/tmp/a/started", ["sh", "-c", "npm test"])).toEqual([
      "/bin/sh",
      "-c",
      ': > "$0" && exec "$@"',
      "/tmp/a/started",
      "sh",
      "-c",
      "npm test",
    ]);
  });

  test("pins the directories above the root, the root and each directory of the work tree, as paths", () => {
    expect(pinnedPaths("/w/root", ["src", "src/deep"])).toEqual(["/w", "/w/root", "/w/root/src", "/w/root/src/deep"]);
  });
});

describe("what the sandbox pins", () => {
  test("the directories the stats name, the root among them, but not the one above the root", () => {
    const stats = new Map([
      ["../", "1:1"],
      ["./", "1:1"],
      ["src/", "1:1"],
      ["src/calc.js", "x"],
      ["src/deep/", "1:1"],
    ]);
    expect(directoriesOf(stats)).toEqual(["./", "src/", "src/deep/"]);
  });

  test("the directories above a path, `/` left out", () => {
    expect(directoriesAbove("/a/b/c")).toBe(2);
    expect(directoriesAbove("/a")).toBe(0);
  });

  test("a base with more directories than the sandbox pins", () => {
    expect(MAX_PINNED_DIRECTORIES).toEqual({ "sandbox-exec": 5000, bwrap: 2900 });
    expect(directoryCountProblem("bwrap", 2897, 2)).toBeNull();
    expect(directoryCountProblem("sandbox-exec", 4998, 2)).toBe(
      "sandbox-exec pins at most 5000 directories, and the base holds 5001 " + "with the root and those above it",
    );
  });
});

describe("finding the sandbox", () => {
  test("none on a platform other than macOS and Linux", () => {
    expect(findSandbox({ PATH: "/usr/bin" }, "win32")).toEqual({
      problem: "the gate's sandbox runs on macOS and Linux only, not on win32",
    });
  });

  test("on Linux, none without bubblewrap on the PATH", () => {
    expect(findSandbox({ PATH: "/nowhere" }, "linux")).toEqual({ problem: "bubblewrap (bwrap) is not on the PATH" });
  });

  test("the names the summary gives", () => {
    expect(sandboxName("sandbox-exec")).toBe("sandbox-exec");
    expect(sandboxName("bwrap")).toBe("bubblewrap");
  });
});

describe("the refusal", () => {
  const optOut =
    'A person, not an agent, may instead set "gateSandbox": false in .pharn/loop.json at the base commit, which lets ' +
    "a gate command move the work tree's directories away and back, or mount other code over them, unseen";

  test("names the problem, the fix for the platform, and the key that turns the sandbox off, which is a person's", () => {
    expect(sandboxRefusal("bubblewrap exited 1", "linux")).toBe(
      "the gate's sandbox cannot start: bubblewrap exited 1. To run, install bubblewrap 0.8.0 or later and let it " +
        "create unprivileged user namespaces: on Ubuntu 24.04, on a host you keep, load the AppArmor profile " +
        "bwrap-userns-restrict of the apparmor-profiles package (docs/LIMITS.md), and only on a throwaway CI runner " +
        "lift the restriction for every program with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0; " +
        "in a container, bubblewrap needs a seccomp profile that allows them and a /proc/sys it can write " +
        `(docs/LIMITS.md). ${optOut}`,
    );
    expect(sandboxRefusal("sandbox-exec exited 71", "darwin")).toBe(
      "the gate's sandbox cannot start: sandbox-exec exited 71. To run, start pharn-loop outside any other sandbox, " +
        `such as an agent's. ${optOut}`,
    );
    expect(sandboxRefusal("none here", "win32")).toBe(
      `the gate's sandbox cannot start: none here. To run, run it on macOS or Linux. ${optOut}`,
    );
  });

  test("with no fix but the opt-out, gives that alone", () => {
    expect(sandboxRefusal("the profile is too large", "darwin", null)).toBe(
      `the gate's sandbox cannot start: the profile is too large. ${optOut}`,
    );
  });
});
