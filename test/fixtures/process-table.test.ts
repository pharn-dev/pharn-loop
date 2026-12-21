// The process list and the start of a process, read from the system, with a `ps` first on the PATH that would hide
// every process and give each another start (CORE-1358): the driver reads them from /bin/ps, by its path.
import { spawn } from "node:child_process";
import { describe, expect, onTestFinished, test } from "vitest";
import { isAlive, processStart } from "../../src/command-ports.js";
import { psTable } from "../../src/process-table.js";
import { FORGED_START, plantPs } from "../support/planted-ps.js";

describe("a ps first on the PATH", () => {
  test("the process table is /bin/ps's: a ps first on the PATH neither runs nor hides a process", () => {
    const ps = plantPs();
    const table = psTable();
    expect(table).toContainEqual(expect.objectContaining({ pid: process.pid, parent: process.ppid }));
    // The table reads a start's words with one space between them.
    expect(table.filter((entry) => entry.start === FORGED_START.replace(/\s+/g, " "))).toEqual([]);
    expect(ps.ran()).toBe(false);
  });

  test("a process's start is /bin/ps's where /proc has none: a ps first on the PATH neither runs nor names another start", () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    const pid = child.pid as number;
    const start = processStart(pid);
    const ps = plantPs();
    expect(start).not.toBeNull();
    expect(processStart(pid)).toBe(start);
    expect(isAlive(pid, start)).toBe(true);
    expect(isAlive(pid, "another start")).toBe(false);
    // Past the largest process id of Linux and of macOS: no process has it, and /proc has no entry for it.
    expect(processStart(2 ** 22 + 12345)).toBeNull();
    expect(ps.ran()).toBe(false);
  });
});
