// Running gate commands discovered from a Node project's package.json: pre and post scripts run in order and stop at
// the first failure, and the project's node_modules/.bin is first on the PATH through the gate port.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createCommandPorts } from "../../src/command-ports.js";
import { DISCOVERED_PATH, discoverGates } from "../../src/gate/discover.js";

const manifest = (scripts: unknown): string => JSON.stringify({ name: "p", scripts });

/** Runs `command` as the gate port does, with sh -c, in `cwd`; returns its exit code and standard output. */
function run(command: string, cwd: string): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync("sh", ["-c", command], { cwd, encoding: "utf8" }) };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { code: failed.status, out: failed.stdout };
  }
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pharn-loop-discover-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("running discovered gate commands", () => {
  test("a script with pre and post scripts runs them around it, each in its own sh, stopping at the first that fails", () => {
    const found = discoverGates(manifest({ pretest: "echo 'pre'", test: "echo it", posttest: "echo post" }));
    if ("error" in found) throw new Error(found.error);
    expect(run(found.gates[0]?.command ?? "", scratch())).toEqual({ code: 0, out: "pre\nit\npost\n" });
    const failing = discoverGates(manifest({ pretest: "exit 3", test: "echo it" }));
    if ("error" in failing) throw new Error(failing.error);
    expect(run(failing.gates[0]?.command ?? "", scratch())).toEqual({ code: 3, out: "" });
  });

  test("finds the project's own tools first on the PATH, ahead of existing PATH, through the gate port", async () => {
    const dir = scratch();
    const globalBin = scratch();
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "pharn-loop-tool"), "#!/bin/sh\necho local tool\n", {
      mode: 0o755,
    });
    writeFileSync(join(globalBin, "pharn-loop-tool"), "#!/bin/sh\necho global tool\n", { mode: 0o755 });
    const cleanPath = (process.env.PATH ?? "")
      .split(delimiter)
      .filter((entry) => entry !== "./node_modules/.bin" && entry !== "node_modules/.bin")
      .join(delimiter);
    const env = { ...process.env, PATH: `${globalBin}${delimiter}${cleanPath}` };
    const found = discoverGates(manifest({ lint: "pharn-loop-tool" }));
    if ("error" in found) throw new Error(found.error);
    const runWith = async (path: readonly string[]) => {
      let out = "";
      const result = await createCommandPorts(env).gate.run({
        command: found.gates[0]?.command ?? "",
        cwd: dir,
        timeoutMs: 60_000,
        path,
        tailBytes: 0,
        output: (chunk) => {
          out += chunk;
        },
        onStart: () => {},
      });
      return { result, out };
    };
    expect(await runWith(DISCOVERED_PATH)).toEqual({
      result: { exitCode: 0, timedOut: false, tail: "" },
      out: "local tool\n",
    });
    expect(await runWith([])).toEqual({ result: { exitCode: 0, timedOut: false, tail: "" }, out: "global tool\n" });
  });
});
