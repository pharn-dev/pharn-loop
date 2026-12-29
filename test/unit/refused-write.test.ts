// What a write that the system refuses is said to be, and which errors are such a refusal (CORE-1641).
import { describe, expect, test } from "vitest";
import { writing } from "../../src/refused-write.js";

const failing = (error: Error) => () => {
  throw error;
};

describe("writing", () => {
  test("gives what the write gives", () => {
    expect(writing("the place /p", "do this", () => 7)).toBe(7);
  });

  test.each(["EPERM", "EACCES", "EROFS"])("says where, why and what to do when the system refuses with %s", (code) => {
    const refused = Object.assign(new Error(`${code}: mkdtemp '/p/x'`), { code });
    expect(() => writing("the place /p", "do this", failing(refused))).toThrow(
      expect.objectContaining({
        message: `the system refuses to write in the place /p (${code}), as a sandbox can: do this`,
        cause: refused,
      }),
    );
  });

  test.each([
    ["a full disk", Object.assign(new Error("ENOSPC: no space left on device, open '/p/x'"), { code: "ENOSPC" })],
    ["a missing directory", Object.assign(new Error("ENOENT: no such file, open '/p/x'"), { code: "ENOENT" })],
    ["an error with no code", new Error("something else")],
  ])("throws %s as it is: no sandbox is blamed for it", (_, error) => {
    let thrown: unknown;
    try {
      writing("the place /p", "do this", failing(error));
    } catch (caught) {
      thrown = caught;
    }
    expect(thrown).toBe(error);
  });
});
